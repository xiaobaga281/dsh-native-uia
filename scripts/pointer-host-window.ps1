# 临时 WinForms 测试窗口 for scripts/pointer-host.test.mjs
# 每个窗口记录收到的鼠标消息（WndProc 级）与控件事件到 -LogPath（TSV）：
#   <epoch_ms>\tmsg\t<control>\t<hexMsg>\t<x>\t<y>\t<wParam>
#   <epoch_ms>\tevent\tclick|check|text\t<detail>
# 并在 Shown 后写 -InfoPath（JSON：hwnd/pid/rect/控件中心屏幕物理像素坐标）。
# 进程为 Per-Monitor-V2 DPI aware，所以所有坐标都是物理像素，与 pointerhost 的 GetWindowRect 对齐。
# 用 -StopFile 指定的哨兵文件让窗口自行关闭（测试 finally 里写该文件）。
param(
  [string]$Title = 'DSH Pointer Test',
  [Parameter(Mandatory=$true)][string]$LogPath,
  [Parameter(Mandatory=$true)][string]$InfoPath,
  [int]$X = 80,
  [int]$Y = 80,
  [int]$Width = 640,
  [int]$Height = 440,
  [string]$StopFile = '',
  [string]$TitleFile = '',
  [switch]$HoverFixture,
  [switch]$DpiUnaware
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

$csharp = @'
using System;
using System.Diagnostics;
using System.Drawing;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Windows.Forms;

namespace DshPointerTest {
  public static class Log {
    static readonly object Gate = new object();
    static StreamWriter W;
    static readonly Stopwatch Clock = Stopwatch.StartNew();
    static readonly DateTime Epoch = new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc);
    static readonly long Base = (long)(DateTime.UtcNow - Epoch).TotalMilliseconds;
    public static void Open(string path) {
      W = new StreamWriter(new FileStream(path, FileMode.Create, FileAccess.Write, FileShare.ReadWrite), new UTF8Encoding(false));
      W.AutoFlush = true;
    }
    public static double NowMs() { return Base + Clock.Elapsed.TotalMilliseconds; }
    public static void Line(string kind, params string[] cols) {
      lock (Gate) {
        if (W == null) return;
        var sb = new StringBuilder();
        sb.Append(NowMs().ToString("F3", CultureInfo.InvariantCulture));
        sb.Append('\t').Append(kind);
        foreach (string c in cols) sb.Append('\t').Append((c ?? "").Replace("\t", " ").Replace("\r", " ").Replace("\n", " "));
        W.WriteLine(sb.ToString());
      }
    }
    public static void Close() { lock (Gate) { try { if (W != null) { W.Dispose(); W = null; } } catch { } } }
  }

  static class Native {
    [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L, T, R, B; }
    [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X, Y; }
    [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out RECT r);
    [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr v);
    [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
    [DllImport("user32.dll")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr value);
    [DllImport("user32.dll")] public static extern uint GetDpiForWindow(IntPtr hwnd);
    [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr hwnd, int attribute, out RECT rect, int bytes);
    [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
    [DllImport("user32.dll")] static extern IntPtr GetThreadDesktop(uint tid);
    [DllImport("user32.dll")] static extern IntPtr OpenInputDesktop(uint flags, bool inherit, uint access);
    [DllImport("user32.dll")] static extern bool CloseDesktop(IntPtr desktop);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    static extern bool GetUserObjectInformation(IntPtr desktop, int index, StringBuilder name, int bytes, out uint need);
    static string DesktopName(IntPtr desktop) {
      var text = new StringBuilder(260); uint need;
      if (desktop == IntPtr.Zero || !GetUserObjectInformation(desktop, 2, text, text.Capacity * 2, out need))
        throw new InvalidOperationException("Could not verify fixture desktop");
      return text.ToString();
    }
    public static void RequireIsolatedFixture() {
      string expected = Environment.GetEnvironmentVariable("YUPING_QA_EXPECTED_DESKTOP");
      if (String.IsNullOrEmpty(expected)) return;
      string inputName = Environment.GetEnvironmentVariable("YUPING_QA_EXPECTED_INPUT_DESKTOP");
      string assigned = DesktopName(GetThreadDesktop(GetCurrentThreadId()));
      var input = OpenInputDesktop(0, false, 1);
      try {
        string current = DesktopName(input);
        if (!expected.StartsWith("YuPingRelease_", StringComparison.Ordinal) ||
            !String.Equals(assigned, expected, StringComparison.OrdinalIgnoreCase) ||
            String.Equals(assigned, current, StringComparison.OrdinalIgnoreCase) ||
            !String.Equals(inputName, current, StringComparison.OrdinalIgnoreCase))
          throw new InvalidOperationException("Refusing to create a fixture outside the verified inactive desktop");
      } finally { if (input != IntPtr.Zero) CloseDesktop(input); }
    }
    public static void SetDpiMode(bool unaware) {
      if (unaware) {
        if (SetThreadDpiAwarenessContext(new IntPtr(-1)) == IntPtr.Zero)
          throw new InvalidOperationException("Could not set fixture DPI awareness");
        return;
      }
      try { if (!SetProcessDpiAwarenessContext(new IntPtr(-4))) SetProcessDPIAware(); }
      catch { try { SetProcessDPIAware(); } catch { } }
    }
    public static RECT Rect(IntPtr h) {
      var context = SetThreadDpiAwarenessContext(new IntPtr(-4));
      try { RECT rect; GetWindowRect(h, out rect); return rect; }
      finally { if (context != IntPtr.Zero) SetThreadDpiAwarenessContext(context); }
    }
    public static RECT Frame(IntPtr h) {
      RECT rect;
      if (DwmGetWindowAttribute(h, 9, out rect, Marshal.SizeOf(typeof(RECT))) != 0)
        throw new InvalidOperationException("No physical DWM frame");
      return rect;
    }
  }

  static class MsgLog {
    public static void Maybe(Control c, ref Message m) {
      int msg = m.Msg;
      if ((msg < 0x0200 || msg > 0x0209) && msg != 0x020A && msg != 0x020E && msg != 0x02A1) return;
      long lp = m.LParam.ToInt64();
      short x = (short)(lp & 0xFFFF);
      short y = (short)((lp >> 16) & 0xFFFF);
      Log.Line("msg", c.Name ?? "", "0x" + msg.ToString("X4"), x.ToString(), y.ToString(), m.WParam.ToInt64().ToString());
    }
  }

  public class MsgForm : Form {
    protected override void WndProc(ref Message m) { MsgLog.Maybe(this, ref m); base.WndProc(ref m); }
  }
  public class MsgButton : Button {
    protected override void WndProc(ref Message m) {
      if (m.Msg == 0x00F3) Log.Line("event", m.WParam == IntPtr.Zero ? "release" : "press", Name);
      MsgLog.Maybe(this, ref m);
      base.WndProc(ref m);
    }
  }
  public class MsgCheckBox : CheckBox {
    protected override void WndProc(ref Message m) { MsgLog.Maybe(this, ref m); base.WndProc(ref m); }
  }
  public class MsgTextBox : TextBox {
    protected override void WndProc(ref Message m) { MsgLog.Maybe(this, ref m); base.WndProc(ref m); }
  }
  sealed class HoverPopup : Form {
    protected override bool ShowWithoutActivation { get { return true; } }
    protected override CreateParams CreateParams {
      get { var param = base.CreateParams; param.ExStyle |= 0x08000000; return param; }
    }
  }

  public static class Runner {
    static string BuildInfo(Form form) {
      Native.RECT wr = Native.Rect(form.Handle);
      var sb = new StringBuilder();
      sb.Append("{\"hwnd\":\"").Append(form.Handle.ToInt64()).Append("\",\"pid\":").Append(Process.GetCurrentProcess().Id);
      sb.Append(",\"rect\":{\"x\":").Append(wr.L).Append(",\"y\":").Append(wr.T).Append(",\"w\":").Append(wr.R - wr.L).Append(",\"h\":").Append(wr.B - wr.T).Append("}");
      if (form.Controls["btnHover"] != null) {
        Native.RECT frame = Native.Frame(form.Handle);
        sb.Append(",\"dpi\":").Append(Native.GetDpiForWindow(form.Handle)).Append(",\"frame\":[")
          .Append(frame.L).Append(',').Append(frame.T).Append(',').Append(frame.R).Append(',').Append(frame.B).Append(']');
      }
      sb.Append(",\"controls\":{");
      bool first = true;
      string[] names = new string[] { "btnClick", "chkState", "txtInput", "btnHover" };
      foreach (string nm in names) {
        Control c = form.Controls[nm];
        if (c == null) continue;
        Point p = c.PointToScreen(new Point(c.Width / 2, c.Height / 2));
        if (nm == "btnHover") {
          Native.RECT rect = Native.Rect(c.Handle);
          p = new Point((rect.L + rect.R) / 2, (rect.T + rect.B) / 2);
        }
        if (!first) sb.Append(",");
        first = false;
        sb.Append("\"").Append(nm).Append("\":{\"sx\":").Append(p.X).Append(",\"sy\":").Append(p.Y);
        sb.Append(",\"w\":").Append(c.Width).Append(",\"h\":").Append(c.Height).Append("}");
      }
      sb.Append("}}");
      return sb.ToString();
    }

    public static int Run(string title, string logPath, string infoPath, int x, int y, int width, int height, string stopFile, string titleFile, bool hoverFixture, bool dpiUnaware) {
      // The fixture itself verifies isolation before creating a single window.
      Native.RequireIsolatedFixture();
      Native.SetDpiMode(dpiUnaware);
      Log.Open(logPath);
      Application.EnableVisualStyles();
      Application.SetCompatibleTextRenderingDefault(false);

      var form = new MsgForm();
      form.Name = "form";
      form.Text = title;
      form.AutoScaleMode = AutoScaleMode.None;
      form.StartPosition = FormStartPosition.Manual;
      form.Bounds = new Rectangle(x, y, width, height);
      form.BackColor = Color.White;
      form.Font = new Font("Microsoft YaHei UI", 11F);
      form.ShowInTaskbar = false;

      var btn = new MsgButton();
      btn.Name = "btnClick"; btn.Text = "点击按钮";
      btn.Bounds = new Rectangle(30, 30, 240, 64);
      btn.Click += delegate { Log.Line("event", "click", "btnClick"); };
      // Button.Click is the business action. The helper must not treat posted WM_LBUTTON*
      // receipts as success when WinForms leaves its internal pressed state empty.
      btn.MouseDown += delegate { Log.Line("event", "down", "btnClick"); };
      btn.MouseUp += delegate { Log.Line("event", "up", "btnClick"); };
      form.Controls.Add(btn);

      var chk = new MsgCheckBox();
      chk.Name = "chkState"; chk.Text = "复选框"; chk.Checked = true;
      chk.Bounds = new Rectangle(30, 120, 260, 44);
      chk.CheckedChanged += delegate { Log.Line("event", "check", chk.Checked ? "true" : "false"); };
      chk.MouseDown += delegate { Log.Line("event", "down", "chkState"); };
      chk.MouseUp += delegate { Log.Line("event", "up", "chkState"); };
      form.Controls.Add(chk);

      var txt = new MsgTextBox();
      txt.Name = "txtInput"; txt.Text = "";
      txt.Bounds = new Rectangle(30, 190, 320, 40);
      txt.TextChanged += delegate { Log.Line("event", "text", txt.Text); };
      form.Controls.Add(txt);

      if (hoverFixture) {
        var button = new MsgButton { Name = "btnHover", Text = "Hover target", Bounds = new Rectangle(30, 247, 240, 42) };
        var popup = new HoverPopup { Text = "Hover popup", StartPosition = FormStartPosition.Manual,
          FormBorderStyle = FormBorderStyle.FixedToolWindow, ClientSize = new Size(168, 48), ShowInTaskbar = false };
        popup.Controls.Add(new Label { Text = "Hover received", AutoSize = true, Location = new Point(8, 8) });
        popup.Shown += delegate { Log.Line("event", "hover-popup", popup.Handle.ToInt64().ToString(CultureInfo.InvariantCulture)); };
        button.MouseHover += delegate {
          Log.Line("event", "hover", "btnHover");
          if (popup.Visible) return;
          popup.Location = button.PointToScreen(new Point(button.Width, 0));
          popup.Show(form);
        };
        form.Controls.Add(button);
        form.FormClosed += delegate { popup.Dispose(); };
      }

      Action<string> writeInfo = delegate(string suffix) {
        try { File.WriteAllText(infoPath + suffix, BuildInfo(form), new UTF8Encoding(false)); } catch { }
      };
      form.Shown += delegate {
        writeInfo("");
        // DPI 缩放在窗口显示后才完全落定：等几个 timer tick 后写最终 rect 并落下 .ready 标记。
        var readyTimer = new System.Windows.Forms.Timer();
        readyTimer.Interval = 150;
        int ticks = 0;
        readyTimer.Tick += delegate {
          ticks++;
          if (ticks >= 3) {
            readyTimer.Stop();
            writeInfo("");
            try { File.WriteAllText(infoPath + ".ready", "ready"); } catch { }
          }
        };
        readyTimer.Start();
      };

      if (!string.IsNullOrEmpty(stopFile)) {
        var timer = new System.Windows.Forms.Timer();
        timer.Interval = 100;
        timer.Tick += delegate { if (File.Exists(stopFile)) { timer.Stop(); form.Close(); } };
        timer.Start();
      }
      if (!string.IsNullOrEmpty(titleFile)) {
        var captionTimer = new System.Windows.Forms.Timer();
        captionTimer.Interval = 50;
        captionTimer.Tick += delegate {
          try {
            if (!File.Exists(titleFile)) return;
            string command = File.ReadAllText(titleFile, Encoding.UTF8);
            File.Delete(titleFile);
            if (command == "#hideButton" || command == "#showButton") {
              btn.Visible = command == "#showButton";
              Log.Line("event", "fixture", btn.Visible ? "shown" : "hidden");
            } else {
              form.Text = command;
              if (hoverFixture) Log.Line("event", "title", form.Text);
            }
          } catch { /* tolerate a write in progress; retry next tick */ }
        };
        form.FormClosed += delegate { captionTimer.Dispose(); };
        captionTimer.Start();
      }
      Application.Run(form);
      Log.Close();
      return 0;
    }
  }
}
'@

Add-Type -TypeDefinition $csharp -ReferencedAssemblies System.Windows.Forms, System.Drawing
$rc = [DshPointerTest.Runner]::Run($Title, $LogPath, $InfoPath, $X, $Y, $Width, $Height, $StopFile, $TitleFile, $HoverFixture.IsPresent, $DpiUnaware.IsPresent)
exit $rc
