// Test-only host for the unchanged production PointerHost assembly. No input-desktop switch.
// Hold its WPF dispatcher outside Dispatcher.Run while its real JSONL/input lanes execute.
using System;
using System.Collections;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Threading;

static class PointerDispatcherGateTest {
  [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] static extern IntPtr GetThreadDesktop(uint thread);
  [DllImport("user32.dll")] static extern IntPtr OpenInputDesktop(uint flags, bool inherit, uint access);
  [DllImport("user32.dll")] static extern bool CloseDesktop(IntPtr desktop);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  static extern bool GetUserObjectInformation(IntPtr handle, int index, StringBuilder name, int bytes, out uint needed);
  [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr awareness);

  static string DesktopName(IntPtr handle) {
    var name = new StringBuilder(260); uint needed;
    if (handle == IntPtr.Zero || !GetUserObjectInformation(handle, 2, name, 520, out needed))
      throw new InvalidOperationException("Cannot attest test desktop");
    return name.ToString();
  }

  static void RequirePrivate() {
    string expected = Environment.GetEnvironmentVariable("YUPING_QA_EXPECTED_DESKTOP");
    IntPtr input = OpenInputDesktop(0, false, 1);
    try {
      string active = DesktopName(input);
      if (expected == null || !expected.StartsWith("YuPingRelease_", StringComparison.Ordinal) ||
          DesktopName(GetThreadDesktop(GetCurrentThreadId())) != expected || active == expected ||
          active != Environment.GetEnvironmentVariable("YUPING_QA_EXPECTED_INPUT_DESKTOP"))
        throw new InvalidOperationException("Inactive isolated desktop required; no fallback");
    } finally { if (input != IntPtr.Zero) CloseDesktop(input); }
  }

  [STAThread]
  static int Main(string[] args) {
    try {
      RequirePrivate();
      if (args.Length != 2 || !Path.IsPathRooted(args[0]) || !Path.IsPathRooted(args[1]))
        throw new ArgumentException("Requires helper assembly and release-file absolute paths");
      try { SetProcessDpiAwarenessContext(new IntPtr(-4)); } catch { }
      Assembly image = Assembly.LoadFrom(args[0]);
      Type wire = image.GetType("Wire", true), hostType = image.GetType("PointerHost", true);
      var writer = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false)) { AutoFlush = true };
      wire.GetMethod("Init").Invoke(null, new object[] { writer });
      Dispatcher ui = Dispatcher.CurrentDispatcher;
      object host = Activator.CreateInstance(hostType, new object[] { ui, null });
      hostType.GetMethod("StartReader").Invoke(host, new object[] {
        new StreamReader(Console.OpenStandardInput(), new UTF8Encoding(false))
      });
      Stopwatch deadline = Stopwatch.StartNew();
      while (!File.Exists(args[1])) {
        if (deadline.ElapsedMilliseconds > 15000) throw new TimeoutException("Dispatcher gate not released");
        Thread.Sleep(5);
      }
      RequirePrivate();
      ui.BeginInvoke(DispatcherPriority.ContextIdle, new Action(delegate {
        const BindingFlags fields = BindingFlags.Instance | BindingFlags.NonPublic;
        object overlay = hostType.GetField("overlay", fields).GetValue(host);
        Type overlayType = overlay.GetType();
        var windows = (IDictionary)overlayType.GetField("windows", fields).GetValue(overlay);
        var slots = new List<string>();
        foreach (object window in windows.Values) {
          var bound = (IDictionary)window.GetType().GetField("Slots").GetValue(window);
          foreach (string key in bound.Keys) slots.Add(key);
        }

        // Exercise the production token guard in the same private WPF lane.
        // An older cleanup must leave a newer pointer slot intact; its own token removes it.
        object firstWindow = null;
        foreach (object window in windows.Values) { firstWindow = window; break; }
        long hwnd = (long)firstWindow.GetType().GetField("Hwnd").GetValue(firstWindow);
        overlayType.GetMethod("Gesture").Invoke(overlay, new object[] {
          true, "token-check", hwnd, 0, 12, 12, "click", 1, 5000, 0, 0, 0, false, 9001L
        });
        overlayType.GetMethod("CancelGesture").Invoke(overlay, new object[] { "token-check", 9000L });
        var tokenSlots = (IDictionary)firstWindow.GetType().GetField("Slots").GetValue(firstWindow);
        bool staleCleanupPreservesNewerSlot = tokenSlots.Contains("p:token-check");
        overlayType.GetMethod("CancelGesture").Invoke(overlay, new object[] { "token-check", 9001L });
        bool matchingCleanupRemovesItsSlot = !tokenSlots.Contains("p:token-check");
        var observation = new Dictionary<string, object> {
          { "windows", windows.Count }, { "slots", slots },
          { "spares", overlayType.GetField("prepared", fields).GetValue(overlay) == null ? 0 : 1 },
          { "staleCleanupPreservesNewerSlot", staleCleanupPreservesNewerSlot },
          { "matchingCleanupRemovesItsSlot", matchingCleanupRemovesItsSlot }
        };
        string json = (string)wire.GetMethod("Serialize").Invoke(null, new object[] { observation });
        File.WriteAllText(args[1] + ".observed.json", json, new UTF8Encoding(false));
      }));
      Dispatcher.Run();
      return 0;
    } catch (Exception error) {
      Console.Error.WriteLine(error);
      return 1;
    }
  }
}
