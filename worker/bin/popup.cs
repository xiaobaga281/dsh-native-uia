// Gain-layer helper for independent popup windows (for example the WeChat emoji panel) that the
// official CUA window list does not expose. It only enumerates top-level windows owned by the
// authorized process, captures one popup's client area, and clicks it: window-message clicks by
// default, or real system mouse input when explicitly asked (system mode, pointerMode foreground).
// Source coordinates are physical pixels: the process opts into Per-Monitor-V2 DPI awareness so
// its rects align with computer_screen / screen-capture.ps1 output.
//
// Two entry points share the same primitives:
//   popup.exe list <anchorHwnd> | capture <hwnd> [maxDim] | click <hwnd> <x> <y> [count] [--system]
//   popup.exe --daemon        (line protocol: LIST|CAP|CLICK|QUIT, one JSON line per request)
// The daemon exists purely for latency: a one-shot launch costs ~35 ms of process + CLR + GDI+
// startup per call, which dominated list/click round trips. It keeps no state between requests
// other than warm DPI/GDI state, so a stale window handle can never leak across calls.
using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Forms;

class PopupTool {
  delegate bool EnumProc(IntPtr h, IntPtr l);

  [StructLayout(LayoutKind.Sequential)]
  struct RECT { public int Left, Top, Right, Bottom; }
  [StructLayout(LayoutKind.Sequential)]
  struct POINT { public int X, Y; }

  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] static extern bool IsWindow(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] static extern bool GetClientRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] static extern bool ClientToScreen(IntPtr h, ref POINT p);
  [DllImport("user32.dll")] static extern uint GetDpiForWindow(IntPtr h);
  [DllImport("user32.dll")] static extern int GetWindowThreadProcessId(IntPtr h, out int pid);
  [DllImport("user32.dll")] static extern IntPtr SetProcessDpiAwarenessContext(IntPtr ctx);
  [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder sb, int n);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder sb, int n);
  [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr h, uint cmd);
  [DllImport("user32.dll")] static extern IntPtr SendMessage(IntPtr h, uint msg, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] static extern bool PostMessage(IntPtr h, uint msg, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] static extern bool GetCursorPos(out POINT p);
  [DllImport("user32.dll")] static extern void mouse_event(uint flags, uint dx, uint dy, uint data, UIntPtr extra);
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] static extern bool BringWindowToTop(IntPtr h);
  [DllImport("user32.dll")] static extern bool PrintWindow(IntPtr h, IntPtr hdc, uint flags);
  [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(POINT p);
  [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr h, uint flags);
  [DllImport("user32.dll")] static extern int GetSystemMetrics(int index);
  // Default Windows timer resolution is 15.6 ms, so Thread.Sleep(8) actually sleeps ~16 ms and a
  // short "did the panel close?" poll would cost ~95 ms instead of ~48 ms. Raising the resolution
  // for the lifetime of this short-lived helper makes the sleeps mean what they say.
  [DllImport("winmm.dll")] static extern uint timeBeginPeriod(uint ms);
  [DllImport("winmm.dll")] static extern uint timeEndPeriod(uint ms);

  static readonly Encoding Utf8 = new UTF8Encoding(false);
  const uint WM_MOUSEMOVE = 0x0200;
  const uint WM_LBUTTONDOWN = 0x0201;
  const uint WM_LBUTTONUP = 0x0202;
  const uint PW_RENDERFULLCONTENT = 2;

  static string J(string s) {
    if (s == null) return "";
    var sb = new StringBuilder(s.Length + 8);
    foreach (char c in s) {
      if (c == '"') sb.Append("\\\"");
      else if (c == '\\') sb.Append("\\\\");
      else if (c == '\n') sb.Append("\\n");
      else if (c == '\r') sb.Append("\\r");
      else if (c == '\t') sb.Append("\\t");
      else if (c < ' ') sb.Append("\\u" + ((int)c).ToString("x4"));
      else sb.Append(c);
    }
    return sb.ToString();
  }

  /** Machine-readable failure: `code` lets the tool layer map a failure to actionable guidance. */
  static string Err(string msg, string code) {
    return "{\"ok\":false,\"error\":\"" + J(msg) + "\",\"code\":\"" + J(code) + "\"}";
  }

  static void Fail(string msg) {
    Console.WriteLine("{\"ok\":false,\"error\":\"" + J(msg) + "\"}");
  }

  static IntPtr ParseHwnd(string raw) {
    long v;
    if (!long.TryParse(raw, out v) || v <= 0) return IntPtr.Zero;
    return new IntPtr(v);
  }

  static int PidOf(IntPtr h) {
    int pid = 0;
    if (h != IntPtr.Zero) GetWindowThreadProcessId(h, out pid);
    return pid;
  }

  static void MakeDpiAware() {
    try { SetProcessDpiAwarenessContext(new IntPtr(-4)); }
    catch { try { SetProcessDPIAware(); } catch { } }
  }

  static string ListWindows(string rawAnchor) {
    IntPtr anchor = ParseHwnd(rawAnchor);
    if (anchor == IntPtr.Zero || !IsWindow(anchor)) return Err("invalid anchor window", "NO_WINDOW");
    int pid = PidOf(anchor);
    if (pid <= 0) return Err("anchor has no process", "NO_WINDOW");
    var items = new List<string>();
    EnumWindows((h, l) => {
      if (PidOf(h) != pid || !IsWindowVisible(h)) return true;
      RECT wr, cr;
      if (!GetWindowRect(h, out wr)) return true;
      GetClientRect(h, out cr);
      POINT co = new POINT();
      ClientToScreen(h, ref co);
      var cn = new StringBuilder(256);
      var tx = new StringBuilder(512);
      GetClassName(h, cn, 256);
      GetWindowText(h, tx, 512);
      uint dpi = 96;
      try { dpi = GetDpiForWindow(h); } catch { }
      if (dpi == 0) dpi = 96;
      items.Add(
        "{\"hwnd\":\"" + h.ToInt64() + "\"," +
        "\"title\":\"" + J(tx.ToString()) + "\"," +
        "\"class\":\"" + J(cn.ToString()) + "\"," +
        "\"rect\":{\"x\":" + wr.Left + ",\"y\":" + wr.Top + ",\"w\":" + (wr.Right - wr.Left) + ",\"h\":" + (wr.Bottom - wr.Top) + "}," +
        "\"client\":{\"x\":" + co.X + ",\"y\":" + co.Y + ",\"w\":" + (cr.Right - cr.Left) + ",\"h\":" + (cr.Bottom - cr.Top) + "}," +
        "\"dpi\":" + dpi + ",\"owner\":\"" + GetWindow(h, 4).ToInt64() + "\"}");
      return true;
    }, IntPtr.Zero);
    return "{\"ok\":true,\"pid\":" + pid + ",\"anchor\":\"" + anchor.ToInt64() + "\",\"windows\":[" + string.Join(",", items.ToArray()) + "]}";
  }

  static string Capture(string rawHwnd, int maxDim) {
    IntPtr h = ParseHwnd(rawHwnd);
    if (h == IntPtr.Zero || !IsWindow(h)) return Err("popup window is not valid (it may have closed)", "NO_WINDOW");
    if (!IsWindowVisible(h)) return Err("popup window is not visible (it may have closed)", "NOT_VISIBLE");
    RECT cr;
    if (!GetClientRect(h, out cr)) return Err("GetClientRect failed", "GEOMETRY");
    int w = cr.Right - cr.Left, ht = cr.Bottom - cr.Top;
    if (w <= 0 || ht <= 0) return Err("popup client area is empty", "GEOMETRY");
    POINT o = new POINT();
    ClientToScreen(h, ref o);
    if (maxDim < 256) maxDim = 256;
    if (maxDim > 7680) maxDim = 7680;
    try {
      using (var full = new Bitmap(w, ht, PixelFormat.Format32bppArgb)) {
        // Two capture strategies, picked by an actual occlusion test rather than a guess:
        //   - unobstructed popup -> CopyFromScreen (fast, exact desktop pixels);
        //   - covered / partly off-screen popup -> PrintWindow(PW_RENDERFULLCONTENT), which renders
        //     the window itself so foreign windows never leak into the OCR coordinates.
        // PrintWindow costs ~3x more on large windows, so it is not used when it is not needed.
        bool covered = IsCoveredOrOffscreen(h, o, w, ht);
        string source = covered && TryPrintWindow(h, full, w, ht) ? "printwindow" : "screen";
        if (source == "screen") {
          using (var g = Graphics.FromImage(full)) {
            g.CopyFromScreen(o.X, o.Y, 0, 0, new Size(w, ht), CopyPixelOperation.SourceCopy);
          }
        }
        // PrintWindow can only render what the window manager composited, so a popup that extends
        // past the virtual desktop comes back partly blank. Report that instead of letting the model
        // trust clipped pixels as if they were the whole panel.
        bool clipped = ExtendsBeyondDesktop(o, w, ht);
        int tw = w, th = ht;
        double k = Math.Min(1.0, (double)maxDim / Math.Max(w, ht));
        byte[] png;
        if (k < 1.0) {
          tw = Math.Max(1, (int)Math.Round(w * k));
          th = Math.Max(1, (int)Math.Round(ht * k));
          using (var scaled = new Bitmap(tw, th, PixelFormat.Format32bppArgb)) {
            using (var sg = Graphics.FromImage(scaled)) {
              // Bicubic costs ~45 ms on a 2.4 MP window while bilinear costs ~8 ms; a mild
              // downscale (>= 0.75x) keeps OCR rows identical, so only deep downscales pay for it.
              sg.InterpolationMode = k >= 0.75 ? InterpolationMode.HighQualityBilinear : InterpolationMode.HighQualityBicubic;
              sg.PixelOffsetMode = PixelOffsetMode.Half;
              sg.DrawImage(full, 0, 0, tw, th);
            }
            png = EncodePng(scaled);
          }
        } else {
          png = EncodePng(full);
        }
        uint dpi = 96;
        try { dpi = GetDpiForWindow(h); } catch { }
        return "{\"ok\":true,\"width\":" + w + ",\"height\":" + ht +
          ",\"imageWidth\":" + tw + ",\"imageHeight\":" + th +
          ",\"scale\":" + (k < 1.0 ? (tw / (double)w).ToString("0.####", System.Globalization.CultureInfo.InvariantCulture) : "1") +
          ",\"origin\":{\"x\":" + o.X + ",\"y\":" + o.Y + "},\"dpi\":" + dpi +
          ",\"source\":\"" + source + "\"" +
          ",\"clipped\":" + (clipped ? "true" : "false") +
          ",\"pngBase64\":\"" + Convert.ToBase64String(png) + "\"}";
      }
    } catch (Exception e) {
      return Err(e.GetType().Name + ": " + e.Message, "CAPTURE");
    }
  }

  static bool TryPrintWindow(IntPtr h, Bitmap bmp, int w, int ht) {
    try {
      using (var g = Graphics.FromImage(bmp)) {
        g.Clear(Color.Transparent);
        IntPtr hdc = g.GetHdc();
        bool ok;
        try { ok = PrintWindow(h, hdc, PW_RENDERFULLCONTENT); }
        finally { g.ReleaseHdc(hdc); }
        if (!ok) return false;
      }
      return !LooksBlank(bmp);
    } catch {
      return false;
    }
  }

  /**
   * Cheap occlusion probe: if any sampled client point resolves to a top-level window other than
   * this popup, or the rectangle leaves the virtual desktop, the desktop composite would contain
   * foreign or black pixels, so the slower self-rendering path is required.
   */
  static bool IsCoveredOrOffscreen(IntPtr h, POINT origin, int w, int ht) {
    if (ExtendsBeyondDesktop(origin, w, ht)) return true;
    int[] fx = { 1, 1, 2, 1, 0 };
    int[] fy = { 1, 2, 1, 0, 1 };
    for (int i = 0; i < fx.Length; i++) {
      var pt = new POINT();
      pt.X = origin.X + (w * fx[i]) / 3;
      pt.Y = origin.Y + (ht * fy[i]) / 3;
      IntPtr at = WindowFromPoint(pt);
      if (at == IntPtr.Zero) return true;
      IntPtr root = GetAncestor(at, 2);
      if (root != h) return true;
    }
    return false;
  }

  static void VirtualDesktop(out int vx, out int vy, out int vw, out int vh) {
    vx = GetSystemMetrics(76); vy = GetSystemMetrics(77); vw = GetSystemMetrics(78); vh = GetSystemMetrics(79);
    if (vw <= 0 || vh <= 0) { vx = 0; vy = 0; vw = GetSystemMetrics(0); vh = GetSystemMetrics(1); }
  }

  static bool ExtendsBeyondDesktop(POINT origin, int w, int ht) {
    int vx, vy, vw, vh;
    VirtualDesktop(out vx, out vy, out vw, out vh);
    return origin.X < vx || origin.Y < vy || origin.X + w > vx + vw || origin.Y + ht > vy + vh;
  }

  /**
   * A refused PrintWindow still reports success with an all-transparent/black bitmap, which would
   * silently turn every OCR row and click coordinate into garbage. Sample a coarse grid and require
   * a few distinct opaque colors before trusting the frame.
   */
  static bool LooksBlank(Bitmap bmp) {
    int stepX = Math.Max(1, bmp.Width / 48), stepY = Math.Max(1, bmp.Height / 48);
    var seen = new HashSet<int>();
    int opaque = 0, total = 0;
    for (int y = 0; y < bmp.Height; y += stepY) {
      for (int x = 0; x < bmp.Width; x += stepX) {
        Color c = bmp.GetPixel(x, y);
        total++;
        if (c.A > 8) opaque++;
        seen.Add(c.ToArgb());
      }
    }
    return total == 0 || opaque < total / 10 || seen.Count < 4;
  }

  // The helper returns base64 to Node, which owns the capture directory and its retention. This
  // also avoids GDI+ Image.Save(string) profile-dependent failures on redirected TEMP folders.
  static byte[] EncodePng(Bitmap bmp) {
    using (var ms = new MemoryStream()) {
      bmp.Save(ms, ImageFormat.Png);
      return ms.ToArray();
    }
  }

  static string Click(string rawHwnd, int x, int y, int count, bool system) {
    // Windows' default 15.6 ms timer granularity would turn the short post-click poll into ~95 ms
    // of dead time. Raise the resolution only for the duration of this click and always restore it:
    // a resident helper that held 1 ms resolution while idle would waste power system-wide.
    bool raised = false;
    try { raised = timeBeginPeriod(1) == 0; } catch { }
    try {
      return ClickInner(rawHwnd, x, y, count, system);
    } finally {
      if (raised) { try { timeEndPeriod(1); } catch { } }
    }
  }

  static string ClickInner(string rawHwnd, int x, int y, int count, bool system) {
    IntPtr h = ParseHwnd(rawHwnd);
    if (h == IntPtr.Zero || !IsWindow(h)) return Err("popup window is not valid (it may have closed)", "NO_WINDOW");
    if (!IsWindowVisible(h)) return Err("popup window is not visible (it may have closed)", "NOT_VISIBLE");
    RECT cr;
    if (!GetClientRect(h, out cr)) return Err("GetClientRect failed", "GEOMETRY");
    int w = cr.Right - cr.Left, ht = cr.Bottom - cr.Top;
    if (x < 0 || y < 0 || x >= w || y >= ht) {
      return Err("point (" + x + "," + y + ") is outside popup client " + w + "x" + ht, "OUT_OF_BOUNDS");
    }
    if (count < 1) count = 1;
    if (count > 2) count = 2;
    POINT o = new POINT();
    ClientToScreen(h, ref o);
    int gx = o.X + x, gy = o.Y + y;
    bool activated = false;
    string mode = "message";
    if (system) {
      mode = "system";
      // Real input lands wherever the point currently is, so a click while another application is
      // in front would silently hit the wrong window. Mirror official CUA foreground behavior:
      // bring this process's window forward once, then refuse instead of guessing if it fails.
      int pid = PidOf(h);
      if (PidOf(GetForegroundWindow()) != pid) {
        try { BringWindowToTop(h); SetForegroundWindow(h); } catch { }
        activated = true;
        for (int i = 0; i < 12 && PidOf(GetForegroundWindow()) != pid; i++) Thread.Sleep(20);
        if (PidOf(GetForegroundWindow()) != pid) {
          return Err("目标应用不在前台，真实鼠标点击会落到其他窗口上；已尝试置前但被系统拒绝。请先用官方 cua 的 app.activate() 把该应用切到前台再调用本工具", "NOT_FOREGROUND");
        }
      }
      SetCursorPos(gx, gy);
      POINT now = new POINT();
      GetCursorPos(out now);
      if (now.X != gx || now.Y != gy) {
        return Err("系统光标没有移动到目标点（通常说明本助手进程完整性级别过低，被 UIPI 拦下）；请确认御屏把 popup.exe 部署到 %USERPROFILE%\\.dsh\\native-uia\\bin 后再试", "CURSOR_BLOCKED");
      }
      Thread.Sleep(120);
      for (int i = 0; i < count; i++) {
        mouse_event(0x0002, 0, 0, 0, UIntPtr.Zero);
        Thread.Sleep(60);
        mouse_event(0x0004, 0, 0, 0, UIntPtr.Zero);
        if (i + 1 < count) Thread.Sleep(90);
      }
    } else {
      IntPtr lp = new IntPtr(((y & 0xFFFF) << 16) | (x & 0xFFFF));
      // Posted, not sent: `SendMessage` is synchronous, so a target that is busy (or never pumps its
      // message loop) would block this resident helper — and every queued request behind it — until
      // the tool timeout killed the daemon mid-click. Posted messages keep their order in the target
      // queue, which is all a click needs, and can never wedge the helper.
      // Move first so hover-sensitive custom controls track the pointer, then press/release.
      PostMessage(h, WM_MOUSEMOVE, IntPtr.Zero, lp);
      for (int i = 0; i < count; i++) {
        PostMessage(h, WM_LBUTTONDOWN, new IntPtr(1), lp);
        PostMessage(h, WM_LBUTTONUP, IntPtr.Zero, lp);
        if (i + 1 < count) Thread.Sleep(40);
      }
    }
    // Cheap accuracy signal: most popups (emoji/menu panels) close when the click registered, so a
    // bounded poll tells the model whether it worked without spending another tool round trip.
    // 6 x 8 ms keeps the worst case at ~48 ms — small enough not to dominate a click, long enough
    // for a Qt panel to tear down after the message loop processes the press.
    bool closed = false;
    for (int i = 0; i < 6; i++) {
      if (!IsWindowVisible(h)) { closed = true; break; }
      Thread.Sleep(8);
    }
    return "{\"ok\":true,\"hwnd\":\"" + h.ToInt64() + "\",\"x\":" + x + ",\"y\":" + y +
      ",\"count\":" + count + ",\"mode\":\"" + mode + "\"" +
      ",\"global\":{\"x\":" + gx + ",\"y\":" + gy + "}" +
      ",\"activated\":" + (activated ? "true" : "false") +
      ",\"closed\":" + (closed ? "true" : "false") + "}";
  }

  /** One JSON line per protocol line; unknown/bad lines answer with an ARGS error and keep going. */
  static string Handle(string line) {
    string[] parts = line.Split('|');
    string cmd = parts[0].Trim().ToUpperInvariant();
    if (cmd == "LIST" && parts.Length >= 2) return ListWindows(parts[1].Trim());
    if (cmd == "CAP" && parts.Length >= 2) {
      int md = 1440;
      if (parts.Length >= 3) int.TryParse(parts[2].Trim(), out md);
      return Capture(parts[1].Trim(), md);
    }
    if (cmd == "CLICK" && parts.Length >= 5) {
      int x, y, count = 1;
      if (!int.TryParse(parts[2].Trim(), out x) || !int.TryParse(parts[3].Trim(), out y)) return Err("x/y must be integers", "ARGS");
      if (!int.TryParse(parts[4].Trim(), out count)) count = 1;
      bool system = parts.Length >= 6 && parts[5].Trim().Equals("system", StringComparison.OrdinalIgnoreCase);
      return Click(parts[1].Trim(), x, y, count, system);
    }
    return Err("bad protocol line: " + line.Substring(0, Math.Min(60, line.Length)), "ARGS");
  }

  static int RunDaemon() {
    Console.InputEncoding = Utf8;
    // Warm the GDI+ and DPI state once so the first request does not pay for it.
    try { using (var warm = new Bitmap(2, 2)) { } } catch { }
    Console.WriteLine("{\"ok\":true,\"ready\":true}");
    Console.Out.Flush();
    string line;
    while ((line = Console.In.ReadLine()) != null) {
      if (line.Length > 0 && line[0] == '\uFEFF') line = line.Substring(1);
      line = line.Trim();
      if (line.Length == 0) continue;
      if (line == "QUIT") break;
      string res;
      try { res = Handle(line); }
      catch (Exception e) { res = Err(e.GetType().Name + ": " + e.Message, "EXCEPTION"); }
      Console.WriteLine(res);
      Console.Out.Flush();
    }
    return 0;
  }

  static int Main(string[] args) {
    Console.OutputEncoding = Utf8;
    MakeDpiAware();
    if (args.Length == 0) {
      Fail("usage: popup.exe list <anchorHwnd> | capture <hwnd> [maxDim] | click <hwnd> <x> <y> [count] [--system] | --daemon");
      return 1;
    }
    if (args[0] == "--daemon") return RunDaemon();
    string cmd = args[0].ToLowerInvariant();
    string res;
    if (cmd == "list" && args.Length >= 2) res = ListWindows(args[1]);
    else if (cmd == "capture" && args.Length >= 2) {
      int md = 1440;
      if (args.Length >= 3) int.TryParse(args[2], out md);
      res = Capture(args[1], md);
    } else if (cmd == "click" && args.Length >= 4) {
      int x = 0, y = 0, count = 1;
      if (!int.TryParse(args[2], out x) || !int.TryParse(args[3], out y)) res = Err("x/y must be integers", "ARGS");
      else {
        if (args.Length >= 5) int.TryParse(args[4], out count);
        bool system = false;
        for (int i = 5; i < args.Length; i++) if (args[i] == "--system") system = true;
        res = Click(args[1], x, y, count, system);
      }
    } else {
      res = Err("bad arguments", "ARGS");
    }
    Console.WriteLine(res);
    return 0;
  }
}
