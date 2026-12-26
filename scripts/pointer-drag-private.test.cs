// The isolated desktop is never switched to or used for physical input.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.IO.Pipes;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Forms;

static class DragPrivateTest {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct STARTUPINFO {
    public int cb;
    public string reserved, desktop, title;
    public int x, y, width, height, xChars, yChars, fill, flags;
    public short showWindow, cbReserved2;
    public IntPtr reserved2, stdin, stdout, stderr;
  }
  [StructLayout(LayoutKind.Sequential)]
  struct PROCESS_INFORMATION { public IntPtr process, thread; public uint pid, tid; }

  [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern IntPtr CreateDesktop(string name, IntPtr device, IntPtr devmode, uint flags, uint access, IntPtr attributes);
  [DllImport("user32.dll")] static extern bool CloseDesktop(IntPtr desktop);
  [DllImport("user32.dll", SetLastError = true)] static extern IntPtr SetParent(IntPtr child, IntPtr parent);
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr awareness);
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern bool CreateProcess(string application, StringBuilder cmd, IntPtr procAttrs, IntPtr threadAttrs, bool inherit, uint flags,
    IntPtr environment, string cwd, ref STARTUPINFO info, out PROCESS_INFORMATION process);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
  [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr handle, uint ms);
  [DllImport("kernel32.dll")] static extern bool TerminateProcess(IntPtr handle, uint code);
  [StructLayout(LayoutKind.Sequential)] struct RECT { public int left, top, right, bottom; }

  static void Check(bool ok, string detail) {
    if (!ok) throw new InvalidOperationException(detail + " / win32=" + Marshal.GetLastWin32Error());
  }

  sealed class Fixture {
    public Form Window;
    public Probe Target;
    public Panel Other;
    public int Downs, Ups, Moves, LateMoves;
    public bool Changed;
    public Action OnThreshold;
    public Exception Error;
    public int X, Y;

    public void Open() {
      Window = new Form {
        Width = 600, Height = 400, Text = "Yuping private drag fixture", ShowInTaskbar = false,
        StartPosition = FormStartPosition.Manual, Location = new Point(-15000, -15000)
      };
      Other = new Panel { Size = new Size(100, 100), Location = new Point(440, 220) };
      var first = new Panel { Size = new Size(400, 200), Location = new Point(20, 20) };
      Target = new Probe(this) { Size = new Size(300, 140), Location = new Point(10, 10) };
      first.Controls.Add(Target);
      Window.Controls.Add(first);
      Window.Controls.Add(Other);
      Window.Show();
      RECT box;
      Check(GetWindowRect(Window.Handle, out box), "fixture rect");
      Point origin = Target.PointToScreen(new Point(25, 45));
      X = origin.X - box.left; Y = origin.Y - box.top;
      Window.Paint += delegate {};
    }
  }

  sealed class Probe : Panel {
    readonly Fixture f;
    public Probe(Fixture fixture) { f = fixture; }
    protected override void WndProc(ref Message m) {
      // Consume synthetic gestures so no control action or physical capture occurs.
      if (m.Msg == 0x0201) { ++f.Downs; return; }
      if (m.Msg == 0x0202) { ++f.Ups; return; }
      if (m.Msg == 0x0200) {
        if ((m.WParam.ToInt64() & 1) != 0) {
          ++f.Moves;
          if (f.Changed) ++f.LateMoves;
          if (f.Moves == 3 && f.OnThreshold != null) {
            try { f.OnThreshold(); f.Changed = true; }
            catch (Exception e) { f.Error = e; }
          }
        }
        return;
      }
      base.WndProc(ref m);
    }
  }

  sealed class Host : IDisposable {
    readonly AnonymousPipeServerStream input, output, errors;
    readonly StreamWriter writer;
    readonly StreamReader reader, errReader;
    readonly Task<string> stderr;
    readonly PROCESS_INFORMATION process;
    readonly JavaScriptSerializer json = new JavaScriptSerializer();
    int next;
    static IntPtr Handle(AnonymousPipeServerStream pipe) { return new IntPtr(long.Parse(pipe.GetClientHandleAsString())); }
    public uint Pid { get { return process.pid; } }
    public Host(string desktop, string exe, string args = "") {
      input = new AnonymousPipeServerStream(PipeDirection.Out, HandleInheritability.Inheritable);
      output = new AnonymousPipeServerStream(PipeDirection.In, HandleInheritability.Inheritable);
      errors = new AnonymousPipeServerStream(PipeDirection.In, HandleInheritability.Inheritable);
      var si = new STARTUPINFO { desktop = desktop, flags = 0x100, stdin = Handle(input), stdout = Handle(output), stderr = Handle(errors) };
      si.cb = Marshal.SizeOf(si);
      Check(CreateProcess(exe, new StringBuilder("\"" + exe + "\"" + args), IntPtr.Zero, IntPtr.Zero, true, 0x08000000, IntPtr.Zero,
        Path.GetDirectoryName(exe), ref si, out process), "failed launching pointerhost on private desktop");
      input.DisposeLocalCopyOfClientHandle(); output.DisposeLocalCopyOfClientHandle(); errors.DisposeLocalCopyOfClientHandle();
      writer = new StreamWriter(input, new UTF8Encoding(false)) { AutoFlush = true };
      reader = new StreamReader(output, new UTF8Encoding(false));
      errReader = new StreamReader(errors, new UTF8Encoding(false));
      stderr = errReader.ReadToEndAsync();
    }
    public Dictionary<string, object> Call(string method, params object[] kvs) {
      var request = new Dictionary<string, object> { { "id", ++next }, { "op", method } };
      for (int i = 0; i < kvs.Length; i += 2) request.Add((string)kvs[i], kvs[i+1]);
      writer.WriteLine(json.Serialize(request));
      var line = reader.ReadLineAsync();
      Check(line.Wait(6000), "no reply for " + method);
      string body = line.Result;
      Check(body != null, "closed pipe for " + method + (stderr.IsCompleted ? ": " + stderr.Result : ""));
      var reply = json.Deserialize<Dictionary<string, object>>(body);
      Check(Convert.ToInt32(reply["id"]) == next, "reply id mismatch");
      return reply;
    }
    public void Dispose() {
      try { writer.Dispose(); }
      finally {
        if (WaitForSingleObject(process.process, 3000) != 0) {
          TerminateProcess(process.process, 3); WaitForSingleObject(process.process, 1000);
        }
        CloseHandle(process.thread); CloseHandle(process.process);
        reader.Dispose(); errReader.Dispose();
      }
    }
  }

  [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] static extern IntPtr GetThreadDesktop(uint thread);
  [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern bool GetUserObjectInformation(IntPtr instance, int index, StringBuilder name, int bytes, out int required);

  static void ValidateSnapshotGuards(Fixture f, Assembly image) {
    // Reflect into the shipped binary only for immutable snapshot mutation. No input is posted.
    var host = image.GetType("PointerHost", true);
    var itemType = image.GetType("WorkItem", true);
    var pointerType = image.GetType("PointerState", true);
    var rectType = image.GetType("Native+RECT", true);
    const BindingFlags flags = BindingFlags.Static | BindingFlags.NonPublic;
    var item = Activator.CreateInstance(itemType);
    var pointer = Activator.CreateInstance(pointerType);
    pointerType.GetField("Hwnd").SetValue(pointer, f.Window.Handle.ToInt64());
    pointerType.GetField("Pid").SetValue(pointer, Process.GetCurrentProcess().Id);
    pointerType.GetField("ThreadId").SetValue(pointer, (int)GetCurrentThreadId());
    pointerType.GetField("ClassAtom").SetValue(pointer, GetClassLong(f.Window.Handle, -32));
    itemType.GetField("Pointer").SetValue(item, pointer);
    itemType.GetField("X").SetValue(item, f.X); itemType.GetField("Y").SetValue(item, f.Y);
    itemType.GetField("ExpectedTitle").SetValue(item, f.Window.Text);
    RECT bounds;
    Check(GetWindowRect(f.Window.Handle, out bounds), "guard fixture rect");
    object wr = Activator.CreateInstance(rectType);
    rectType.GetField("Left").SetValue(wr, bounds.left); rectType.GetField("Top").SetValue(wr, bounds.top);
    rectType.GetField("Right").SetValue(wr, bounds.right); rectType.GetField("Bottom").SetValue(wr, bounds.bottom);
    object[] inputs = { item, wr, null };
    var failure = host.GetMethod("CaptureMouseTarget", flags).Invoke(null, inputs);
    Check(failure == null, "guard fixture snapshot error " + failure);
    var state = inputs[2];
    var contextCheck = host.GetMethod("MouseTargetChanged", flags);
    var pointCheck = host.GetMethod("TryDragPoint", flags);
    var rootDpi = state.GetType().GetField("RootDpi");
    uint dpi = (uint)rootDpi.GetValue(state);
    rootDpi.SetValue(state, dpi + 1u);
    Check((string)contextCheck.Invoke(null, new[] {state,(object)true}) == "dpi", "mismatched DPI snapshot must fail");
    rootDpi.SetValue(state, dpi);
    var origin = state.GetType().GetField("ClientOrigin");
    object xy = origin.GetValue(state);
    Check((bool)pointCheck.Invoke(null, new[] {state,(object)f.X,f.Y,IntPtr.Zero}), "original conversion must succeed");
    Check(!(bool)pointCheck.Invoke(null, new[] {state,(object)(f.X + short.MaxValue + 5),f.Y,IntPtr.Zero}), "packed signed mouse coordinates must not wrap");
    var x = xy.GetType().GetField("X");
    x.SetValue(xy, (int)x.GetValue(xy) + 1);
    origin.SetValue(state, xy);
    Check(!(bool)pointCheck.Invoke(null, new[] {state,(object)f.X,f.Y,IntPtr.Zero}), "mismatched translation must fail");
  }

  [DllImport("user32.dll", EntryPoint = "GetClassLongW", ExactSpelling = true)]
  static extern uint GetClassLong(IntPtr hwnd, int index);

  static void FixtureMain(string desktopName, string helperPath) {
    var current = new StringBuilder(256);
    int needed;
    Check(GetUserObjectInformation(GetThreadDesktop(GetCurrentThreadId()), 2, current, 512, out needed) &&
      current.ToString() == desktopName, "fixture not on expected private desktop");
    try { SetProcessDpiAwarenessContext(new IntPtr(-4)); } catch {}
    var json = new JavaScriptSerializer();
    var f = new Fixture();
    Application.EnableVisualStyles();
    Application.SetCompatibleTextRenderingDefault(false);
    f.Open();
    var reader = new Thread(delegate() {
      try {
        string line;
        while ((line = Console.ReadLine()) != null) {
          var request = json.Deserialize<Dictionary<string, object>>(line);
          var reply = new Dictionary<string, object> {{"id",request["id"]},{"ok",true}};
          f.Window.Invoke(new Action(delegate {
            string method = (string)request["op"];
            if (method == "configure") {
              string name = (string)request["scenario"];
              f.Window.Text = "Yuping private drag " + name;
              f.Downs = f.Ups = f.Moves = f.LateMoves = 0; f.Changed = false; f.OnThreshold = null;
              if (name == "geometry-root") f.OnThreshold = delegate { f.Window.Left += 42; };
              if (name == "geometry-child") f.OnThreshold = delegate { f.Target.Width -= 24; };
              if (name == "title") f.OnThreshold = delegate { f.Window.Text += " - changed"; };
              if (name == "reparent") f.OnThreshold = delegate { Check(SetParent(f.Target.Handle, f.Other.Handle) != IntPtr.Zero, "fixture reparent"); };
              reply["hwnd"] = f.Window.Handle.ToInt64().ToString();
              reply["title"] = f.Window.Text; reply["x"] = f.X; reply["y"] = f.Y;
              reply["pid"] = Process.GetCurrentProcess().Id;
            } else if (method == "snapshot-guards") {
              ValidateSnapshotGuards(f, Assembly.LoadFrom(helperPath));
            } else if (method == "observations") {
              if (f.Error != null) throw f.Error;
              reply["downs"] = f.Downs; reply["ups"] = f.Ups; reply["moves"] = f.Moves;
              reply["changed"] = f.Changed; reply["lateMoves"] = f.LateMoves;
            } else throw new InvalidOperationException("fixture method unavailable: " + method);
          }));
          Console.WriteLine(json.Serialize(reply));
        }
      } finally { f.Window.BeginInvoke(new Action(f.Window.Close)); }
    });
    reader.IsBackground = true; reader.Start();
    Application.Run(f.Window);
  }

  [STAThread]
  static void Main(string[] args) {
    try {
      if (args.Length == 3 && args[0] == "--fixture") FixtureMain(args[1], args[2]);
      else Run(args);
    } catch (Exception e) {
      Console.Error.WriteLine(e.ToString());
      Environment.ExitCode = 1;
    }
  }

  static void Run(string[] args) {
    Check(args.Length == 1 && File.Exists(args[0]), "requires absolute path to built pointerhost");
    string desktopName = "YupingDragQA-" + Guid.NewGuid().ToString("N");
    IntPtr desktop = CreateDesktop(desktopName, IntPtr.Zero, IntPtr.Zero, 0, 0x01ff, IntPtr.Zero);
    Check(desktop != IntPtr.Zero, "create test desktop (no fallback)");
    try {
      using (var fixture = new Host(desktopName, Process.GetCurrentProcess().MainModule.FileName, " --fixture " + desktopName + " \"" + Path.GetFullPath(args[0]) + "\""))
      using (var host = new Host(desktopName, Path.GetFullPath(args[0]))) {
        Check((bool)host.Call("hello", "protocol", 1)["ok"], "hello");
        Check((bool)fixture.Call("snapshot-guards")["ok"], "DPI and conversion snapshot guards");
        Console.WriteLine("PASS synthetic DPI change, translation change, and signed coordinate bounds");
        string[] names = { "stable", "geometry-root", "geometry-child", "title", "reparent" };
        foreach (string name in names) {
          var setup = fixture.Call("configure", "scenario", name);
          Check(Convert.ToInt64(setup["pid"]) == fixture.Pid, "owned fixture target only");
          var created = host.Call("pointer.create", "pointerId", name, "hwnd", setup["hwnd"], "colorIndex", 0);
          Check((bool)created["ok"] && Convert.ToInt64(created["pid"]) == fixture.Pid, "create " + name);
          int x = (int)setup["x"], y = (int)setup["y"];
          var result = host.Call("pointer.drag", "pointerId", name, "fromX", x, "fromY", y, "toX", x + 190, "toY", y,
            "durationMs", 750, "expectedTitle", setup["title"], "animate", false);
          string error = new JavaScriptSerializer().Serialize(result);
          var counts = fixture.Call("observations");
          int downs = (int)counts["downs"], ups = (int)counts["ups"], moves = (int)counts["moves"], late = (int)counts["lateMoves"];
          Check(downs == 1, "one mouse-down on original test child: " + name + " " + error);
          if (name == "stable") {
            Check((bool)result["ok"] && !(bool)result["partial"] && (bool)result["releasePosted"] && ups == 1 && moves > 20,
              "stable path not completed: " + error);
          } else {
            Check(!(bool)result["ok"] && (string)result["code"] == "WINDOW_CHANGED" && (bool)result["partial"] &&
              (string)result["dragStage"] == "move" && (bool)counts["changed"], "no partial native stop: " + name + " " + error);
            string reason = (string)result["finishReason"];
            Check(reason == (name.StartsWith("geometry-") ? "geometry" : name == "reparent" ? "identity" : "title"), "unexpected reason: " + error);
            bool release = name != "reparent";
            Check((bool)result["releasePosted"] == release && ups == (release ? 1 : 0), "unsafe/missing cleanup: " + name + " " + error);
            Check(moves < 15 && late <= 4, "continued move dispatch: " + name + " moves=" + moves + " late=" + late);
          }
          host.Call("pointer.close", "pointerId", name);
          Console.WriteLine("PASS " + name + " (" + moves + " moves, " + ups + " release, " + late + " late moves)");
        }
      }
    } finally { CloseDesktop(desktop); }
  }
}
