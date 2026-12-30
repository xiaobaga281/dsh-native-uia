// Gain-layer helper for independent popup windows (for example the WeChat emoji panel) that the
// official CUA window list does not expose. It only enumerates top-level windows owned by the
// authorized process, captures one popup's client area, and clicks it: window-message clicks by
// default, or real system mouse input when explicitly asked (system mode, pointerMode foreground).
// Source coordinates are physical pixels: the process opts into Per-Monitor-V2 DPI awareness so
// its rects align with computer_screen / screen-capture.ps1 output.
//
// Two entry points share the same primitives:
//   popup.exe list <anchorHwnd> | capture-bound <hwnd> <maxDim> <pid> <snapshot-sha256> | move-bound <hwnd> <x> <y> <message|system> <snapshot-sha256> | click-bound <hwnd> <x> <y> <count> <message|system> <snapshot-sha256> [button [waitClose]] | scroll-bound <hwnd> <x> <y> <dx> <dy> <message|system> <snapshot-sha256>
//   popup.exe --daemon        (line protocol: LIST|CAP_BOUND|MOVE_BOUND|CLICK_BOUND|SCROLL_BOUND|QUIT, one JSON line per request)
// The daemon exists purely for latency: a one-shot launch costs ~35 ms of process + CLR + GDI+
// startup per call, which dominated list/click round trips. It keeps no state between requests
// other than warm DPI/GDI state. Bound capture checks the current target before/after reading.
using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.Globalization;
using System.Security.Cryptography;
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
  [DllImport("user32.dll")] static extern bool EnumDisplayMonitors(IntPtr hdc, IntPtr lprcClip, MonitorEnumProc lpfnEnum, IntPtr dwData);
  delegate bool MonitorEnumProc(IntPtr hMonitor, IntPtr hdcMonitor, ref RECT lprcMonitor, IntPtr dwData);
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct MONITORINFOEX {
    public int cbSize; public RECT rcMonitor; public RECT rcWork; public uint dwFlags;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string szDevice;
  }
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern bool GetMonitorInfo(IntPtr hMonitor, ref MONITORINFOEX info);
  [DllImport("shcore.dll")] static extern int GetDpiForMonitor(IntPtr hmonitor, int dpiType, out uint dpiX, out uint dpiY);
  [DllImport("user32.dll")] static extern bool IsWindow(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] static extern bool GetClientRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] static extern bool ClientToScreen(IntPtr h, ref POINT p);
  [DllImport("user32.dll")] static extern bool ScreenToClient(IntPtr h, ref POINT p);
  [DllImport("user32.dll")] static extern IntPtr ChildWindowFromPointEx(IntPtr parent, POINT pt, uint flags);
  [DllImport("user32.dll")] static extern uint GetDpiForWindow(IntPtr h);
  [DllImport("user32.dll")] static extern int GetWindowThreadProcessId(IntPtr h, out int pid);
  [DllImport("user32.dll")] static extern IntPtr SetProcessDpiAwarenessContext(IntPtr ctx);
  [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder sb, int n);
  [DllImport("kernel32.dll", EntryPoint = "SetLastError")] static extern void ClearLastError(uint error);
  [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern int GetWindowText(IntPtr h, StringBuilder sb, int n);
  [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr h, uint cmd);
  [DllImport("user32.dll")] static extern IntPtr SendMessage(IntPtr h, uint msg, IntPtr w, IntPtr l);
  [DllImport("user32.dll", SetLastError = true)] static extern bool PostMessage(IntPtr h, uint msg, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] static extern bool GetCursorPos(out POINT p);
  [StructLayout(LayoutKind.Sequential)] struct MOUSEINPUT {
    public int X, Y; public uint Data, Flags, Time; public UIntPtr Extra;
  }
  [StructLayout(LayoutKind.Sequential)] struct INPUT { public uint Type; public MOUSEINPUT Mouse; }
  [DllImport("user32.dll", SetLastError = true)]
  static extern uint SendInput(uint count, INPUT[] inputs, int size);
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern bool PrintWindow(IntPtr h, IntPtr hdc, uint flags);
  [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(POINT p);
  [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr h, uint flags);
  [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr parent, EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] static extern IntPtr GetParent(IntPtr h);
  [DllImport("user32.dll")] static extern int GetSystemMetrics(int index);
  // Default Windows timer resolution is 15.6 ms, so Thread.Sleep(8) actually sleeps ~16 ms and a
  // short "did the panel close?" poll would cost ~95 ms instead of ~48 ms. Raising the resolution
  // for the lifetime of this short-lived helper makes the sleeps mean what they say.
  [DllImport("winmm.dll")] static extern uint timeBeginPeriod(uint ms);
  [DllImport("winmm.dll")] static extern uint timeEndPeriod(uint ms);

  static readonly Encoding Utf8 = new UTF8Encoding(false);
  const uint WM_MOUSEMOVE = 0x0200;
  const uint WM_MOUSEHOVER = 0x02A1;
  const uint WM_LBUTTONDOWN = 0x0201;
  const uint WM_LBUTTONUP = 0x0202;
  const uint WM_LBUTTONDBLCLK = 0x0203;
  const uint WM_RBUTTONDOWN = 0x0204;
  const uint WM_RBUTTONUP = 0x0205;
  const uint WM_RBUTTONDBLCLK = 0x0206;
  const uint WM_MBUTTONDOWN = 0x0207;
  const uint WM_MBUTTONUP = 0x0208;
  const uint WM_MBUTTONDBLCLK = 0x0209;
  const uint WM_MOUSEWHEEL = 0x020A;
  const uint WM_MOUSEHWHEEL = 0x020E;
  const int MK_SHIFT = 0x0004;
  const int MK_CONTROL = 0x0008;
  const uint BM_CLICK = 0x00F5;
  const int WHEEL_DELTA = 120;
  const uint CWP_SKIPINVISIBLE = 0x0001;
  const uint CWP_SKIPDISABLED = 0x0002;
  const uint CWP_SKIPTRANSPARENT = 0x0004;
  const uint PW_CLIENTONLY = 1;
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

  static IntPtr RootWindow(IntPtr h) {
    if (h == IntPtr.Zero) return IntPtr.Zero;
    IntPtr root = GetAncestor(h, 2);
    return root == IntPtr.Zero ? IntPtr.Zero : root;
  }

  /** True when h is ancestor itself or a child/descendant of it. Never follows top-level owner links. */
  static bool IsSameOrDescendant(IntPtr h, IntPtr ancestor) {
    if (h == IntPtr.Zero || ancestor == IntPtr.Zero) return false;
    for (int i = 0; i < 64; i++) {
      if (h == ancestor) return true;
      if (h == RootWindow(h)) return false;
      h = GetAncestor(h, 1);
      if (h == IntPtr.Zero) return false;
    }
    return false;
  }

  /** True when a child surface is partly or fully clipped by any ancestor's client area. */
  static bool IsClippedByAncestors(IntPtr h, POINT origin, int w, int ht) {
    IntPtr root = RootWindow(h);
    if (root == IntPtr.Zero || h == root) return false;
    int left = origin.X, top = origin.Y, right = origin.X + w, bottom = origin.Y + ht;
    for (IntPtr cur = GetAncestor(h, 1); cur != IntPtr.Zero; cur = GetAncestor(cur, 1)) {
      RECT cr; POINT co = new POINT();
      if (!GetClientRect(cur, out cr) || !ClientToScreen(cur, ref co)) return true;
      left = Math.Max(left, co.X); top = Math.Max(top, co.Y);
      right = Math.Min(right, co.X + cr.Right); bottom = Math.Min(bottom, co.Y + cr.Bottom);
      if (right <= left || bottom <= top) return true;
      if (cur == root) break;
    }
    return left != origin.X || top != origin.Y || right != origin.X + w || bottom != origin.Y + ht;
  }

  // An empty title is legitimate; a failed/truncated title read cannot identify a write target.
  static bool ReadLabels(IntPtr h, out string klass, out string title) {
    klass = title = null;
    var cn = new StringBuilder(257);
    int nc = GetClassName(h, cn, cn.Capacity);
    if (nc <= 0 || nc >= cn.Capacity - 1) return false;
    var tx = new StringBuilder(8193);
    ClearLastError(0);
    int nt = GetWindowText(h, tx, tx.Capacity);
    if ((nt == 0 && Marshal.GetLastWin32Error() != 0) || nt >= tx.Capacity - 1) return false;
    klass = cn.ToString(); title = tx.ToString();
    return true;
  }

  static string N(long n) { return n.ToString(CultureInfo.InvariantCulture); }

  static bool BoundTarget(IntPtr h, int pid, string binding) {
    RECT cr; POINT origin = new POINT();
    string klass, title;
    IntPtr root = RootWindow(h);
    if (!IsWindow(h) || !IsWindowVisible(h) || root == IntPtr.Zero || (root != h && PidOf(root) != pid) || pid <= 0 || PidOf(h) != pid
        || !GetClientRect(h, out cr) || !ClientToScreen(h, ref origin) || !ReadLabels(h, out klass, out title)) return false;
    string state = string.Join(((char)0).ToString(), new string[] {
      N(h.ToInt64()), N(pid), klass, title, N(origin.X), N(origin.Y), N(cr.Right - cr.Left), N(cr.Bottom - cr.Top)
    });
    using (var hash = SHA256.Create()) {
      string actual = BitConverter.ToString(hash.ComputeHash(Utf8.GetBytes(state))).Replace("-", "").ToLowerInvariant();
      return string.Equals(actual, binding, StringComparison.Ordinal) && PidOf(h) == pid;
    }
  }

  static string ListWindows(string rawAnchor) {
    IntPtr anchor = ParseHwnd(rawAnchor);
    if (anchor == IntPtr.Zero || !IsWindow(anchor)) return Err("invalid anchor window", "NO_WINDOW");
    int pid = PidOf(anchor);
    if (pid <= 0) return Err("anchor has no process", "NO_WINDOW");
    var items = new List<string>();
    var tops = new List<IntPtr>();
    var seen = new HashSet<long>();
    EnumWindows((h, l) => {
      if (PidOf(h) != pid || !IsWindowVisible(h) || !seen.Add(h.ToInt64())) return true;
      RECT wr, cr;
      POINT co = new POINT(); string cn, tx;
      if (!GetWindowRect(h, out wr) || !GetClientRect(h, out cr) || !ClientToScreen(h, ref co)
          || !ReadLabels(h, out cn, out tx) || PidOf(h) != pid || RootWindow(h) != h) return true;
      tops.Add(h);
      items.Add(ItemJson(h, cn, tx, wr, cr, co, DpiOf(h), "top", IntPtr.Zero, h));
      return true;
    }, IntPtr.Zero);
    // Also expose visible child windows (for example self-drawn render surfaces or in-window
    // overlays) of those same-process top-level windows. Generic HWND structure only: no class
    // name, title, or app-specific filter. Bound the list by client area so classic dialogs with
    // many small controls do not drown the result.
    var children = new List<KeyValuePair<long, string>>();
    var childSeen = new HashSet<long>();
    foreach (IntPtr top in tops) {
      IntPtr expectedRoot = top;
      EnumChildWindows(top, (c, l) => {
        if (c == IntPtr.Zero || PidOf(c) != pid || !IsWindowVisible(c) || RootWindow(c) != expectedRoot) return true;
        if (seen.Contains(c.ToInt64()) || !childSeen.Add(c.ToInt64())) return true;
        RECT wr, cr; POINT co = new POINT(); string cn, tx;
        if (!GetWindowRect(c, out wr) || !GetClientRect(c, out cr) || !ClientToScreen(c, ref co)
            || !ReadLabels(c, out cn, out tx) || PidOf(c) != pid) return true;
        int cw = cr.Right - cr.Left, ch = cr.Bottom - cr.Top;
        if (cw <= 0 || ch <= 0) return true;
        string json = ItemJson(c, cn, tx, wr, cr, co, DpiOf(c), "child", GetAncestor(c, 1), expectedRoot);
        children.Add(new KeyValuePair<long, string>((long)cw * ch, json));
        return true;
      }, IntPtr.Zero);
    }
    children.Sort((a, b) => b.Key.CompareTo(a.Key));
    const int MaxChildSurfaces = 64;
    for (int i = 0; i < children.Count && i < MaxChildSurfaces; i++) items.Add(children[i].Value);
    return "{\"ok\":true,\"pid\":" + pid + ",\"anchor\":\"" + anchor.ToInt64() + "\",\"windows\":[" + string.Join(",", items.ToArray()) + "]}";
  }

  static string InspectWindow(string rawAnchor, string rawTarget) {
    IntPtr anchor = ParseHwnd(rawAnchor);
    IntPtr h = ParseHwnd(rawTarget);
    if (anchor == IntPtr.Zero || !IsWindow(anchor)) return Err("invalid anchor window", "NO_WINDOW");
    int pid = PidOf(anchor);
    if (pid <= 0) return Err("anchor has no process", "NO_WINDOW");
    if (h == IntPtr.Zero || !IsWindow(h) || PidOf(h) != pid || !IsWindowVisible(h)) {
      return Err("popup window is not visible or does not belong to anchor process", "NO_WINDOW");
    }
    IntPtr root = RootWindow(h);
    if (root == IntPtr.Zero || PidOf(root) != pid) return Err("popup root is invalid", "NO_WINDOW");
    RECT wr, cr; POINT co = new POINT(); string cn, tx;
    if (!GetWindowRect(h, out wr) || !GetClientRect(h, out cr) || !ClientToScreen(h, ref co)
        || !ReadLabels(h, out cn, out tx) || PidOf(h) != pid) {
      return Err("popup geometry or metadata unavailable", "GEOMETRY");
    }
    int cw = cr.Right - cr.Left, ch = cr.Bottom - cr.Top;
    if (cw <= 0 || ch <= 0) return Err("popup client area is empty", "GEOMETRY");
    bool isChild = root != h;
    string json = ItemJson(h, cn, tx, wr, cr, co, DpiOf(h), isChild ? "child" : "top", isChild ? GetAncestor(h, 1) : IntPtr.Zero, root);
    return "{\"ok\":true,\"pid\":" + pid + ",\"anchor\":\"" + anchor.ToInt64() + "\",\"window\":" + json + "}";
  }

  static uint DpiOf(IntPtr h) {
    uint dpi = 96;
    try { dpi = GetDpiForWindow(h); } catch { }
    return dpi == 0 ? 96 : dpi;
  }

  static string ItemJson(IntPtr h, string cn, string tx, RECT wr, RECT cr, POINT co, uint dpi,
      string surface, IntPtr parent, IntPtr root) {
    return "{\"hwnd\":\"" + h.ToInt64() + "\"," +
      "\"title\":\"" + J(tx) + "\"," +
      "\"class\":\"" + J(cn) + "\"," +
      "\"rect\":{\"x\":" + wr.Left + ",\"y\":" + wr.Top + ",\"w\":" + (wr.Right - wr.Left) + ",\"h\":" + (wr.Bottom - wr.Top) + "}," +
      "\"client\":{\"x\":" + co.X + ",\"y\":" + co.Y + ",\"w\":" + (cr.Right - cr.Left) + ",\"h\":" + (cr.Bottom - cr.Top) + "}," +
      "\"dpi\":" + dpi + ",\"owner\":\"" + GetWindow(h, 4).ToInt64() + "\"," +
      "\"surface\":\"" + surface + "\",\"parent\":\"" + parent.ToInt64() + "\",\"root\":\"" + root.ToInt64() + "\"}";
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
    if (!ClientToScreen(h, ref o)) return Err("ClientToScreen failed", "GEOMETRY");
    bool childSurface = RootWindow(h) != h;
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
        // Child surfaces are rendered through PrintWindow first so a parent/sibling clip cannot
        // leak foreign pixels into the crop; top-level popups keep the cheaper occlusion-only path.
        string source = (covered || childSurface) && TryPrintWindow(h, full, w, ht) ? "printwindow" : "screen";
        if (source == "screen") {
          using (var g = Graphics.FromImage(full)) {
            g.CopyFromScreen(o.X, o.Y, 0, 0, new Size(w, ht), CopyPixelOperation.SourceCopy);
          }
        }
        // PrintWindow can only render what the window manager composited, so a popup that extends
        // past the virtual desktop comes back partly blank. Report that instead of letting the model
        // trust clipped pixels as if they were the whole panel.
        bool clipped = ExtendsBeyondDesktop(o, w, ht);
        bool clippedByAncestors = IsClippedByAncestors(h, o, w, ht);
        bool uncovered = !covered && !IsCoveredOrOffscreen(h, o, w, ht);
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
        if (dpi == 0) dpi = 96;
        return "{\"ok\":true,\"width\":" + w + ",\"height\":" + ht +
          ",\"imageWidth\":" + tw + ",\"imageHeight\":" + th +
          ",\"scale\":" + (k < 1.0 ? (tw / (double)w).ToString("0.####", System.Globalization.CultureInfo.InvariantCulture) : "1") +
          ",\"origin\":{\"x\":" + o.X + ",\"y\":" + o.Y + "},\"dpi\":" + dpi +
          ",\"source\":\"" + source + "\"" +
          ",\"clipped\":" + (clipped ? "true" : "false") +
          ",\"clippedByAncestors\":" + (clippedByAncestors ? "true" : "false") +
          ",\"uncovered\":" + (uncovered ? "true" : "false") +
          ",\"pngBase64\":\"" + Convert.ToBase64String(png) + "\"}";
      }
    } catch (Exception e) {
      return Err(e.GetType().Name + ": " + e.Message, "CAPTURE");
    }
  }

  // Use the existing write-target binding for reads too; do not publish a frame when the listed
  // target no longer matches. The overload lets headless regressions inject a mid-capture change.
  static string CaptureBound(string rawHwnd, int maxDim, int pid, string binding) {
    return CaptureBound(rawHwnd, maxDim, pid, binding, BoundTarget, Capture);
  }

  internal static string CaptureBound(string rawHwnd, int maxDim, int pid, string binding,
      Func<IntPtr, int, string, bool> validate, Func<string, int, string> capture) {
    IntPtr h = ParseHwnd(rawHwnd);
    if (h == IntPtr.Zero || !validate(h, pid, binding))
      return Err("popup identity changed before capture", "TARGET_CHANGED");
    string result = capture(rawHwnd, maxDim);
    if (!validate(h, pid, binding))
      return Err("popup identity changed during capture", "TARGET_CHANGED");
    return result;
  }

  static bool TryPrintWindow(IntPtr h, Bitmap bmp, int w, int ht) {
    try {
      // PW_CLIENTONLY | PW_RENDERFULLCONTENT keeps covered titled windows aligned with the
      // client-sized destination bitmap instead of shifting down by the title bar height.
      uint[] flagOrder = new uint[] { PW_CLIENTONLY | PW_RENDERFULLCONTENT, PW_RENDERFULLCONTENT };
      for (int i = 0; i < flagOrder.Length; i++) {
        using (var g = Graphics.FromImage(bmp)) {
          g.Clear(Color.Transparent);
          IntPtr hdc = g.GetHdc();
          bool ok;
          try { ok = PrintWindow(h, hdc, flagOrder[i]); }
          finally { g.ReleaseHdc(hdc); }
          if (!ok) continue;
        }
        if (!LooksBlank(bmp)) return true;
      }
      return false;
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
    int[] fx = { 1, 5, 5, 1, 3, 3 };
    int[] fy = { 1, 1, 5, 5, 3, 1 };
    for (int i = 0; i < fx.Length; i++) {
      var pt = new POINT();
      pt.X = origin.X + (w * fx[i]) / 6;
      pt.Y = origin.Y + (ht * fy[i]) / 6;
      IntPtr at = WindowFromPoint(pt);
      if (at == IntPtr.Zero) return true;
      if (!IsSameOrDescendant(at, h)) return true;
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
   * silently turn every OCR row and click coordinate into garbage. Sample a coarse grid via
   * LockBits and require a few opaque pixels and at least 2 distinct colors before trusting it.
   */
  static bool LooksBlank(Bitmap bmp) {
    int w = bmp.Width, h = bmp.Height;
    if (w <= 0 || h <= 0) return true;
    BitmapData bd = bmp.LockBits(new Rectangle(0, 0, w, h), ImageLockMode.ReadOnly, PixelFormat.Format32bppArgb);
    try {
      int stepX = Math.Max(1, w / 48), stepY = Math.Max(1, h / 48);
      byte[] row = new byte[w * 4];
      var seen = new HashSet<int>();
      int opaque = 0, total = 0;
      for (int y = 0; y < h; y += stepY) {
        Marshal.Copy(IntPtr.Add(bd.Scan0, y * bd.Stride), row, 0, row.Length);
        for (int x = 0; x < w; x += stepX) {
          int off = x * 4;
          int argb = row[off] | (row[off + 1] << 8) | (row[off + 2] << 16) | (row[off + 3] << 24);
          total++;
          if (row[off + 3] > 8) opaque++;
          seen.Add(argb);
        }
      }
      return total == 0 || opaque < total / 10 || seen.Count < 2;
    } finally {
      bmp.UnlockBits(bd);
    }
  }

  // The helper returns base64 to Node, which owns the capture directory and its retention. This
  // also avoids GDI+ Image.Save(string) profile-dependent failures on redirected TEMP folders.
  static byte[] EncodePng(Bitmap bmp) {
    using (var ms = new MemoryStream()) {
      bmp.Save(ms, ImageFormat.Png);
      return ms.ToArray();
    }
  }

  static IntPtr MakeLParam(int x, int y) {
    return new IntPtr(((y & 0xFFFF) << 16) | (x & 0xFFFF));
  }

  static IntPtr MakeWheelWParam(int delta, int modMask = 0) {
    return new IntPtr((long)(uint)(((delta & 0xFFFF) << 16) | (modMask & 0xFFFF)));
  }

  static bool ParseModMask(string raw, out int mask) {
    mask = 0;
    if (string.IsNullOrEmpty(raw) || raw == "none") return true;
    foreach (string part in raw.Split('+')) {
      string k = part.Trim().ToLowerInvariant();
      if (k.Length == 0) continue;
      if (k == "ctrl") mask |= MK_CONTROL;
      else if (k == "shift") mask |= MK_SHIFT;
      else return false;
    }
    return true;
  }

  // WinForms/native push buttons can acknowledge posted mouse messages without raising Click.
  // BM_CLICK invokes the already hit-tested control itself and does not foreground its window.
  static bool IsStandardButton(IntPtr h) {
    var name = new StringBuilder(256);
    if (GetClassName(h, name, name.Capacity) <= 0) return false;
    string cls = name.ToString();
    return string.Equals(cls, "Button", StringComparison.OrdinalIgnoreCase)
      || cls.IndexOf(".BUTTON.", StringComparison.OrdinalIgnoreCase) >= 0;
  }

  static IntPtr HitPopupChild(IntPtr top, int gx, int gy, out IntPtr clientLp) {
    IntPtr cur = top;
    POINT pt = new POINT { X = gx, Y = gy };
    if (!ScreenToClient(cur, ref pt)) { clientLp = IntPtr.Zero; return IntPtr.Zero; }
    for (int i = 0; i < 32; i++) {
      IntPtr child = ChildWindowFromPointEx(cur, pt, CWP_SKIPINVISIBLE | CWP_SKIPDISABLED | CWP_SKIPTRANSPARENT);
      if (child == IntPtr.Zero || child == cur) break;
      if (!IsSameOrDescendant(child, top)) break;
      POINT nextPt = new POINT { X = gx, Y = gy };
      if (!ScreenToClient(child, ref nextPt)) break;
      cur = child;
      pt = nextPt;
    }
    clientLp = MakeLParam(pt.X, pt.Y);
    return cur;
  }

  static string Move(string rawHwnd, int x, int y, bool system, string binding, int hoverMs = 0) {
    IntPtr h = ParseHwnd(rawHwnd);
    if (h == IntPtr.Zero || !IsWindow(h)) return Err("popup window is not valid (it may have closed)", "NO_WINDOW");
    if (!IsWindowVisible(h)) return Err("popup window is not visible (it may have closed)", "NOT_VISIBLE");
    RECT cr;
    if (!GetClientRect(h, out cr)) return Err("GetClientRect failed", "GEOMETRY");
    int pid = PidOf(h);
    if (pid <= 0) return Err("popup window has no process", "NO_WINDOW");
    if (!BoundTarget(h, pid, binding)) return Err("Popup identity or geometry changed.", "TARGET_CHANGED");
    int w = cr.Right - cr.Left, ht = cr.Bottom - cr.Top;
    if (x < 0 || y < 0 || x >= w || y >= ht)
      return Err("point (" + x + "," + y + ") is outside popup client " + w + "x" + ht, "OUT_OF_BOUNDS");
    POINT o = new POINT();
    if (!ClientToScreen(h, ref o)) return Err("ClientToScreen failed", "GEOMETRY");
    int gx = o.X + x, gy = o.Y + y;
    string mode = system ? "system" : "message";
    int messages = 1;
    bool hoverPosted = false;
    if (system) {
      if (!PopupForeground(h, IntPtr.Zero, pid))
        return Err("Popup is not foreground. No input dispatched.", "NOT_FOREGROUND");
      if (!StillForegroundPoint(h, IntPtr.Zero, pid, x, y, gx, gy, false, binding))
        return Err("目标弹窗、位置或前台命中点已变化，已拒绝系统光标移动。", "TARGET_CHANGED");
      if (!SetCursorPos(gx, gy)) return Err("系统光标未能移动到目标点。", "CURSOR_BLOCKED");
      if (hoverMs > 0) Thread.Sleep(hoverMs);
    } else {
      if (x > short.MaxValue || y > short.MaxValue)
        return Err("popup coordinates cannot be represented by a window mouse message", "OUT_OF_BOUNDS");
      if (!SamePopupPoint(h, pid, x, y, gx, gy, binding)) return Err("弹窗身份或位置已变化。", "TARGET_CHANGED");
      IntPtr clientLp;
      IntPtr target = HitPopupChild(h, gx, gy, out clientLp);
      if (target == IntPtr.Zero) return Err("无法核实弹窗命中客户区。", "GEOMETRY");
      if (!PostMessage(target, WM_MOUSEMOVE, IntPtr.Zero, clientLp)) return Err("未能投递鼠标移动。", "POST_FAILED");
      if (hoverMs > 0) {
        bool raised = false;
        try { raised = timeBeginPeriod(1) == 0; } catch { }
        try { Thread.Sleep(hoverMs); }
        finally { if (raised) { try { timeEndPeriod(1); } catch { } } }
        if (SamePopupPoint(h, pid, x, y, gx, gy, binding) && IsWindow(target) && PidOf(target) == pid) {
          if (PostMessage(target, WM_MOUSEHOVER, IntPtr.Zero, clientLp)) {
            messages = 2;
            hoverPosted = true;
          }
        }
      }
    }
    return "{\"ok\":true,\"hwnd\":\"" + h.ToInt64() + "\",\"x\":" + x + ",\"y\":" + y +
      ",\"mode\":\"" + mode + "\",\"messages\":" + messages +
      (hoverMs > 0 ? ",\"hoverMs\":" + hoverMs + ",\"hoverPosted\":" + (hoverPosted ? "true" : "false") : "") +
      ",\"global\":{\"x\":" + gx + ",\"y\":" + gy + "}}";
  }

  static string Scroll(string rawHwnd, int x, int y, int dx, int dy, bool system, string binding, int modMask = 0) {
    if (dx < -10 || dx > 10 || dy < -10 || dy > 10 || (dx == 0 && dy == 0))
      return Err("deltaLinesX/deltaLinesY must be -10..10 with at least one non-zero", "ARGS");
    if (system && modMask != 0) return Err("modifiers are only supported in message mode", "ARGS");
    IntPtr h = ParseHwnd(rawHwnd);
    if (h == IntPtr.Zero || !IsWindow(h)) return Err("popup window is not valid (it may have closed)", "NO_WINDOW");
    if (!IsWindowVisible(h)) return Err("popup window is not visible (it may have closed)", "NOT_VISIBLE");
    RECT cr;
    if (!GetClientRect(h, out cr)) return Err("GetClientRect failed", "GEOMETRY");
    int pid = PidOf(h);
    if (pid <= 0) return Err("popup window has no process", "NO_WINDOW");
    if (!BoundTarget(h, pid, binding)) return Err("Popup identity or geometry changed.", "TARGET_CHANGED");
    int w = cr.Right - cr.Left, ht = cr.Bottom - cr.Top;
    if (x < 0 || y < 0 || x >= w || y >= ht)
      return Err("point (" + x + "," + y + ") is outside popup client " + w + "x" + ht, "OUT_OF_BOUNDS");
    POINT o = new POINT();
    if (!ClientToScreen(h, ref o)) return Err("ClientToScreen failed", "GEOMETRY");
    int gx = o.X + x, gy = o.Y + y;
    string mode = system ? "system" : "message";
    int messages = 0;
    if (system) {
      if (!PopupForeground(h, IntPtr.Zero, pid))
        return Err("Popup is not foreground. No input dispatched.", "NOT_FOREGROUND");
      if (!StillForegroundPoint(h, IntPtr.Zero, pid, x, y, gx, gy, false, binding))
        return Err("目标弹窗、位置或前台命中点已变化，已拒绝系统滚轮输入。", "TARGET_CHANGED");
      if (!SetCursorPos(gx, gy)) return Err("系统光标未能移动到目标点。", "CURSOR_BLOCKED");
      Thread.Sleep(60);
      if (!StillForegroundPoint(h, IntPtr.Zero, pid, x, y, gx, gy, true, binding))
        return Err("目标弹窗、前台或光标已变化，已拒绝系统滚轮输入。", "TARGET_CHANGED");
      var inputs = new List<INPUT>();
      if (dy != 0) inputs.Add(new INPUT { Mouse = new MOUSEINPUT { Flags = 0x0800, Data = unchecked((uint)(dy * WHEEL_DELTA)) } });
      if (dx != 0) inputs.Add(new INPUT { Mouse = new MOUSEINPUT { Flags = 0x1000, Data = unchecked((uint)(-dx * WHEEL_DELTA)) } });
      uint sent = SendInput((uint)inputs.Count, inputs.ToArray(), Marshal.SizeOf(typeof(INPUT)));
      if (sent != inputs.Count) return Err("系统未确认完整的滚轮输入。", "POST_FAILED");
      messages = (int)sent;
    } else {
      if (x > short.MaxValue || y > short.MaxValue)
        return Err("popup coordinates cannot be represented by a window mouse message", "OUT_OF_BOUNDS");
      if (!SamePopupPoint(h, pid, x, y, gx, gy, binding)) return Err("弹窗身份或位置已变化。", "TARGET_CHANGED");
      IntPtr clientLp;
      IntPtr target = HitPopupChild(h, gx, gy, out clientLp);
      if (target == IntPtr.Zero) return Err("无法核实弹窗命中客户区。", "GEOMETRY");
      IntPtr screenLp = MakeLParam(gx, gy);
      if (!PostMessage(target, WM_MOUSEMOVE, new IntPtr(modMask), clientLp)) return Err("未能投递鼠标移动。", "POST_FAILED");
      messages++;
      if (dy != 0) {
        if (!PostMessage(target, WM_MOUSEWHEEL, MakeWheelWParam(dy * WHEEL_DELTA, modMask), screenLp))
          return Err("未能投递垂直滚轮。", "POST_FAILED");
        messages++;
      }
      if (dx != 0) {
        if (!PostMessage(target, WM_MOUSEHWHEEL, MakeWheelWParam(-dx * WHEEL_DELTA, modMask), screenLp))
          return Err("未能投递水平滚轮。", "POST_FAILED");
        messages++;
      }
    }
    return "{\"ok\":true,\"hwnd\":\"" + h.ToInt64() + "\",\"x\":" + x + ",\"y\":" + y +
      ",\"deltaLinesX\":" + dx + ",\"deltaLinesY\":" + dy +
      ",\"mode\":\"" + mode + "\",\"messages\":" + messages +
      ",\"global\":{\"x\":" + gx + ",\"y\":" + gy + "}}";
  }

  static string Drag(string rawHwnd, int fx, int fy, int tx, int ty, int durationMs, bool system, string binding, string button, int modMask) {
    if (system) return Err("popup drag is only supported in message mode (background)", "ARGS");
    if (button != "left" && button != "right" && button != "middle") return Err("invalid popup drag button", "ARGS");
    if (durationMs < 60 || durationMs > 5000) return Err("durationMs must be 60..5000", "ARGS");
    IntPtr h = ParseHwnd(rawHwnd);
    if (h == IntPtr.Zero || !IsWindow(h)) return Err("popup window is not valid (it may have closed)", "NO_WINDOW");
    if (!IsWindowVisible(h)) return Err("popup window is not visible (it may have closed)", "NOT_VISIBLE");
    RECT cr;
    if (!GetClientRect(h, out cr)) return Err("GetClientRect failed", "GEOMETRY");
    int pid = PidOf(h);
    if (pid <= 0) return Err("popup window has no process", "NO_WINDOW");
    if (!BoundTarget(h, pid, binding)) return Err("Popup identity or geometry changed.", "TARGET_CHANGED");
    int w = cr.Right - cr.Left, ht = cr.Bottom - cr.Top;
    if (fx < 0 || fy < 0 || fx >= w || fy >= ht || tx < 0 || ty < 0 || tx >= w || ty >= ht)
      return Err("drag coordinates outside popup client " + w + "x" + ht, "OUT_OF_BOUNDS");
    if (fx > short.MaxValue || fy > short.MaxValue || tx > short.MaxValue || ty > short.MaxValue)
      return Err("drag coordinates cannot be represented by a window mouse message", "OUT_OF_BOUNDS");
    POINT o = new POINT();
    if (!ClientToScreen(h, ref o)) return Err("ClientToScreen failed", "GEOMETRY");
    int gx0 = o.X + fx, gy0 = o.Y + fy;
    if (!SamePopupPoint(h, pid, fx, fy, gx0, gy0, binding)) return Err("弹窗身份或位置已变化。", "TARGET_CHANGED");
    IntPtr lp0;
    IntPtr target = HitPopupChild(h, gx0, gy0, out lp0);
    if (target == IntPtr.Zero) return Err("无法核实弹窗命中客户区。", "GEOMETRY");
    POINT originTarget = new POINT { X = o.X, Y = o.Y };
    if (!ScreenToClient(target, ref originTarget)) return Err("ScreenToClient failed", "GEOMETRY");
    uint downMsg = button == "right" ? WM_RBUTTONDOWN : button == "middle" ? WM_MBUTTONDOWN : WM_LBUTTONDOWN;
    uint upMsg = button == "right" ? WM_RBUTTONUP : button == "middle" ? WM_MBUTTONUP : WM_LBUTTONUP;
    int mk = button == "right" ? 2 : button == "middle" ? 16 : 1;
    if (!PostMessage(target, WM_MOUSEMOVE, new IntPtr(modMask), lp0)) return Err("未能投递拖拽起点移动。", "POST_FAILED");
    int messages = 1;
    if (!SamePopupPoint(h, pid, fx, fy, gx0, gy0, binding)) return Err("弹窗身份或位置已变化。", "TARGET_CHANGED");
    if (!PostMessage(target, downMsg, new IntPtr(mk | modMask), lp0)) return Err("未能投递拖拽按下。", "POST_FAILED");
    messages++;
    IntPtr lastLp = lp0;
    bool raised = false;
    try { raised = timeBeginPeriod(1) == 0; } catch { }
    try {
      int steps = Math.Max(2, Math.Min(120, (int)Math.Ceiling(durationMs / 16.0)));
      var sw = System.Diagnostics.Stopwatch.StartNew();
      for (int s = 1; s <= steps; s++) {
        int cx = s == steps ? tx : fx + (int)Math.Round((tx - fx) * (double)s / steps);
        int cy = s == steps ? ty : fy + (int)Math.Round((ty - fy) * (double)s / steps);
        double waitMs = (double)durationMs * s / steps - sw.Elapsed.TotalMilliseconds;
        if (waitMs >= 1.0) Thread.Sleep((int)Math.Round(waitMs));
        if (!SamePopupPoint(h, pid, fx, fy, gx0, gy0, binding) || !IsWindow(target) || PidOf(target) != pid) {
          bool rel = IsWindow(target) && PidOf(target) == pid && PostMessage(target, upMsg, new IntPtr(modMask), lastLp);
          return ClickFailure("拖拽期间弹窗身份或位置变化，已中止。", "TARGET_CHANGED", 0, rel);
        }
        IntPtr lpStep = MakeLParam(originTarget.X + cx, originTarget.Y + cy);
        if (!PostMessage(target, WM_MOUSEMOVE, new IntPtr(mk | modMask), lpStep)) {
          bool rel = IsWindow(target) && PidOf(target) == pid && PostMessage(target, upMsg, new IntPtr(modMask), lastLp);
          return ClickFailure("拖拽移动投递失败。", "POST_FAILED", 0, rel);
        }
        lastLp = lpStep;
        messages++;
      }
      if (!PostMessage(target, upMsg, new IntPtr(modMask), lastLp)) {
        bool rel = IsWindow(target) && PidOf(target) == pid && PostMessage(target, upMsg, new IntPtr(modMask), lastLp);
        return ClickFailure("未能确认拖拽抬起。", "POST_FAILED", 0, rel);
      }
      messages++;
    } finally {
      if (raised) { try { timeEndPeriod(1); } catch { } }
    }
    return "{\"ok\":true,\"hwnd\":\"" + h.ToInt64() + "\",\"fromX\":" + fx + ",\"fromY\":" + fy +
      ",\"toX\":" + tx + ",\"toY\":" + ty + ",\"button\":\"" + button + "\",\"mode\":\"message\",\"messages\":" + messages +
      ",\"releasePosted\":true}";
  }

  static string Click(string rawHwnd, int x, int y, int count, bool system, string binding, IntPtr anchor, string button, bool waitClose, int modMask = 0) {
    // Windows' default 15.6 ms timer granularity would turn the short post-click poll into ~95 ms
    // of dead time. Only raise resolution when the bounded post-click close poll is enabled.
    bool raised = false;
    if (waitClose) { try { raised = timeBeginPeriod(1) == 0; } catch { } }
    try {
      return ClickInner(rawHwnd, x, y, count, system, binding, anchor, button, waitClose, modMask);
    } finally {
      if (raised) { try { timeEndPeriod(1); } catch { } }
    }
  }

  static bool SamePopupPoint(IntPtr h, int pid, int x, int y, int gx, int gy, string binding) {
    if (!BoundTarget(h, pid, binding)) return false;
    RECT r; POINT origin = new POINT();
    return GetClientRect(h, out r) && x >= 0 && y >= 0 && x < r.Right - r.Left && y < r.Bottom - r.Top
      && ClientToScreen(h, ref origin) && origin.X + x == gx && origin.Y + y == gy;
  }

  static bool PopupForeground(IntPtr h, IntPtr anchor, int pid) {
    IntPtr fg = GetForegroundWindow();
    IntPtr root = RootWindow(h);
    if (root != IntPtr.Zero && PidOf(root) == pid && (fg == h || fg == root)) return true;
    return anchor != IntPtr.Zero && anchor != h && fg == anchor &&
      IsWindowVisible(anchor) && RootWindow(anchor) == anchor && PidOf(anchor) == pid;
  }

  static bool StillForegroundPoint(IntPtr h, IntPtr anchor, int pid, int x, int y, int gx, int gy, bool checkCursor, string binding) {
    if (!PopupForeground(h, anchor, pid) || !SamePopupPoint(h, pid, x, y, gx, gy, binding)) return false;
    POINT point = new POINT { X = gx, Y = gy };
    IntPtr hit = WindowFromPoint(point);
    if (hit == IntPtr.Zero || !IsSameOrDescendant(hit, h)) return false;
    POINT cursor;
    if (checkCursor && (!GetCursorPos(out cursor) || cursor.X != gx || cursor.Y != gy)) return false;
    return PopupForeground(h, anchor, pid);
  }

  static string ClickFailure(string message, string code, int completed, bool? release) {
    string error = Err(message, code);
    return error.Substring(0, error.Length - 1) + ",\"completedClicks\":" + completed
      + (release.HasValue ? ",\"releasePosted\":" + (release.Value ? "true" : "false") : "") + "}";
  }

  static string ClickInner(string rawHwnd, int x, int y, int count, bool system, string binding, IntPtr anchor, string button, bool waitClose, int modMask = 0) {
    if (string.IsNullOrEmpty(button)) button = "left";
    if (button != "left" && button != "right" && button != "middle")
      return Err("invalid popup mouse button", "ARGS");
    if (system && modMask != 0) return Err("modifiers are only supported in message mode", "ARGS");
    IntPtr h = ParseHwnd(rawHwnd);
    if (h == IntPtr.Zero || !IsWindow(h)) return Err("popup window is not valid (it may have closed)", "NO_WINDOW");
    if (!IsWindowVisible(h)) return Err("popup window is not visible (it may have closed)", "NOT_VISIBLE");
    RECT cr;
    if (!GetClientRect(h, out cr)) return Err("GetClientRect failed", "GEOMETRY");
    int pid = PidOf(h);
    if (pid <= 0) return Err("popup window has no process", "NO_WINDOW");
    if (!BoundTarget(h, pid, binding)) return ClickFailure("Popup identity or geometry changed.", "TARGET_CHANGED", 0, null);
    int w = cr.Right - cr.Left, ht = cr.Bottom - cr.Top;
    if (x < 0 || y < 0 || x >= w || y >= ht) {
      return Err("point (" + x + "," + y + ") is outside popup client " + w + "x" + ht, "OUT_OF_BOUNDS");
    }
    if (count < 1) count = 1;
    if (count > 2) count = 2;
    POINT o = new POINT();
    if (!ClientToScreen(h, ref o)) return Err("ClientToScreen failed", "GEOMETRY");
    int gx = o.X + x, gy = o.Y + y;
    if (anchor != IntPtr.Zero && (PidOf(anchor) != pid || anchor == h || count != 1 || button != "left"))
      return Err("Invalid scoped popup anchor or click count.", "TARGET_CHANGED");
    int completed = 0;
    string mode = system ? "system" : "message";
    IntPtr topPopup = h;
    if (system) {
      if (!PopupForeground(topPopup, anchor, pid))
        return Err("Popup or its exact bound anchor is not foreground. No input dispatched.", "NOT_FOREGROUND");
      if (!StillForegroundPoint(topPopup, anchor, pid, x, y, gx, gy, false, binding))
        return Err("目标弹窗、位置或前台命中点已变化，已拒绝系统鼠标输入。", "TARGET_CHANGED");
      if (!SetCursorPos(gx, gy)) return Err("系统光标未能移动到目标点。", "CURSOR_BLOCKED");
      Thread.Sleep(120);
      uint downFlag = button == "right" ? 0x0008u : button == "middle" ? 0x0020u : 0x0002u;
      uint upFlag = button == "right" ? 0x0010u : button == "middle" ? 0x0040u : 0x0004u;
      var down = new INPUT { Mouse = new MOUSEINPUT { Flags = downFlag } };
      var up = new INPUT { Mouse = new MOUSEINPUT { Flags = upFlag } };
      int inputSize = Marshal.SizeOf(typeof(INPUT));
      for (int i = 0; i < count; i++) {
        if (!StillForegroundPoint(h, anchor, pid, x, y, gx, gy, true, binding))
          return ClickFailure("目标弹窗、前台或光标已变化，已停止后续点击。", "TARGET_CHANGED", completed, null);
        // Submit both transitions together so user input cannot interleave a held mouse button.
        uint sent = SendInput(2, new INPUT[] { down, up }, inputSize);
        if (sent != 2) {
          bool? released = null;
          if (sent == 1) released = SendInput(1, new INPUT[] { up }, inputSize) == 1;
          return ClickFailure("系统未确认完整的鼠标按下和抬起。", "POST_FAILED", completed, released);
        }
        completed++;
        if (i + 1 < count) Thread.Sleep(90);
      }
    } else {
      if (x > short.MaxValue || y > short.MaxValue)
        return Err("popup coordinates cannot be represented by a window mouse message", "OUT_OF_BOUNDS");
      IntPtr lp = new IntPtr(((y & 0xFFFF) << 16) | (x & 0xFFFF));
      if (!(anchor == IntPtr.Zero ? SamePopupPoint(topPopup, pid, x, y, gx, gy, binding) : StillForegroundPoint(topPopup, anchor, pid, x, y, gx, gy, false, binding))) return Err("弹窗身份或位置已变化。", "TARGET_CHANGED");
      h = HitPopupChild(topPopup, gx, gy, out lp);
      if (h == IntPtr.Zero) return Err("无法核实弹窗命中客户区。", "GEOMETRY");
      if (!PostMessage(h, WM_MOUSEMOVE, new IntPtr(modMask), lp)) return Err("未能投递鼠标移动。", "POST_FAILED");
      bool buttonActivation = button == "left" && count == 1 && modMask == 0 && IsStandardButton(h);
      for (int i = 0; i < count; i++) {
        if (!(anchor == IntPtr.Zero ? SamePopupPoint(topPopup, pid, x, y, gx, gy, binding) : StillForegroundPoint(topPopup, anchor, pid, x, y, gx, gy, false, binding)))
          return ClickFailure("弹窗身份或位置已变化，已停止后续点击。", "TARGET_CHANGED", completed, null);
        if (buttonActivation) {
          if (!PostMessage(h, BM_CLICK, IntPtr.Zero, IntPtr.Zero))
            return ClickFailure("未能投递按钮激活消息。", "POST_FAILED", completed, null);
        } else if (button == "left") {
          if (i == 0) {
            if (!PostMessage(h, WM_LBUTTONDOWN, new IntPtr(1 | modMask), lp))
              return ClickFailure("未能投递鼠标按下。", "POST_FAILED", completed, null);
          } else {
            if (!PostMessage(h, WM_LBUTTONDBLCLK, new IntPtr(1 | modMask), lp))
              return ClickFailure("未能投递鼠标双击。", "POST_FAILED", completed, null);
          }
          if (!PostMessage(h, WM_LBUTTONUP, new IntPtr(modMask), lp)) {
            // Best effort release only to the same still-existing target.
            bool released = IsWindow(h) && PidOf(h) == pid && PostMessage(h, WM_LBUTTONUP, new IntPtr(modMask), lp);
            return ClickFailure("未能确认鼠标抬起。", "POST_FAILED", completed, released);
          }
        } else {
          uint downMsg = button == "right" ? (i == 0 ? WM_RBUTTONDOWN : WM_RBUTTONDBLCLK) : (i == 0 ? WM_MBUTTONDOWN : WM_MBUTTONDBLCLK);
          uint upMsg = button == "right" ? WM_RBUTTONUP : WM_MBUTTONUP;
          int mk = button == "right" ? 2 : 16;
          if (!PostMessage(h, downMsg, new IntPtr(mk | modMask), lp))
            return ClickFailure("未能投递鼠标按下。", "POST_FAILED", completed, null);
          if (!PostMessage(h, upMsg, new IntPtr(modMask), lp)) {
            bool released = IsWindow(h) && PidOf(h) == pid && PostMessage(h, upMsg, new IntPtr(modMask), lp);
            return ClickFailure("未能确认鼠标抬起。", "POST_FAILED", completed, released);
          }
        }
        completed++;
        if (i + 1 < count) Thread.Sleep(40);
      }
    }
    // Cheap accuracy signal: most popups (emoji/menu panels) close when the click registered, so a
    // bounded poll tells the model whether it worked without spending another tool round trip.
    // 6 x 8 ms keeps the worst case at ~48 ms — small enough not to dominate a click, long enough
    // for a Qt panel to tear down after the message loop processes the press.
    bool closed = false;
    if (waitClose) {
      for (int i = 0; i < 6; i++) {
        if (!IsWindowVisible(topPopup)) { closed = true; break; }
        Thread.Sleep(8);
      }
    }
    return "{\"ok\":true,\"hwnd\":\"" + topPopup.ToInt64() + "\",\"x\":" + x + ",\"y\":" + y +
      ",\"count\":" + count + ",\"button\":\"" + button + "\",\"mode\":\"" + mode + "\"" +
      ",\"global\":{\"x\":" + gx + ",\"y\":" + gy + "}" +
      ",\"closed\":" + (!waitClose ? "null" : (closed ? "true" : "false")) + "}";
  }

  struct MonInfo { public int Index; public bool Primary; public RECT Bounds; public uint Dpi; public string Device; }

  static string CaptureScreen(int maxDim, string monitorSpec, string outPath) {
    var sw = System.Diagnostics.Stopwatch.StartNew();
    if (maxDim < 256) maxDim = 256;
    if (maxDim > 7680) maxDim = 7680;
    if (string.IsNullOrEmpty(outPath)) return Err("missing output path", "ARGS");
    var mons = new List<MonInfo>();
    EnumDisplayMonitors(IntPtr.Zero, IntPtr.Zero, (IntPtr hm, IntPtr hdc, ref RECT r, IntPtr d) => {
      var mi = new MONITORINFOEX();
      mi.cbSize = Marshal.SizeOf(typeof(MONITORINFOEX));
      if (GetMonitorInfo(hm, ref mi)) {
        uint dx = 96, dy = 96;
        try { if (GetDpiForMonitor(hm, 0, out dx, out dy) != 0 || dx == 0) dx = 96; } catch { dx = 96; }
        mons.Add(new MonInfo {
          Index = mons.Count,
          Primary = (mi.dwFlags & 1u) != 0,
          Bounds = mi.rcMonitor,
          Dpi = dx,
          Device = mi.szDevice ?? "",
        });
      }
      return true;
    }, IntPtr.Zero);
    if (mons.Count == 0) return Err("no monitors found", "CAPTURE");
    int vx, vy, vw, vh;
    VirtualDesktop(out vx, out vy, out vw, out vh);
    string key = (monitorSpec ?? "primary").Trim().ToLowerInvariant();
    RECT target = mons[0].Bounds;
    string label = "primary";
    int idx;
    if (key == "all") {
      target = new RECT { Left = vx, Top = vy, Right = vx + vw, Bottom = vy + vh };
      label = "all";
    } else if (key == "primary") {
      foreach (var m in mons) if (m.Primary) { target = m.Bounds; break; }
      label = "primary";
    } else if (int.TryParse(key, out idx) && idx >= 0 && idx < mons.Count) {
      target = mons[idx].Bounds;
      label = idx.ToString(CultureInfo.InvariantCulture);
    } else {
      return Err("invalid monitor selector: " + monitorSpec, "ARGS");
    }
    int bw = target.Right - target.Left, bh = target.Bottom - target.Top;
    if (bw <= 0 || bh <= 0) return Err("empty monitor bounds", "CAPTURE");
    bool saveAttempted = false;
    try {
      string dir = Path.GetDirectoryName(outPath);
      if (!string.IsNullOrEmpty(dir) && !Directory.Exists(dir)) Directory.CreateDirectory(dir);
      int tw = bw, th = bh;
      double k = Math.Min(1.0, (double)maxDim / Math.Max(bw, bh));
      using (var full = new Bitmap(bw, bh, PixelFormat.Format32bppArgb)) {
        using (var g = Graphics.FromImage(full)) {
          g.CopyFromScreen(target.Left, target.Top, 0, 0, new Size(bw, bh), CopyPixelOperation.SourceCopy);
        }
        if (k < 1.0) {
          tw = Math.Max(1, (int)Math.Round(bw * k));
          th = Math.Max(1, (int)Math.Round(bh * k));
          using (var scaled = new Bitmap(tw, th, PixelFormat.Format32bppArgb)) {
            using (var sg = Graphics.FromImage(scaled)) {
              sg.CompositingMode = CompositingMode.SourceCopy;
              sg.InterpolationMode = k >= 0.75 ? InterpolationMode.HighQualityBilinear : InterpolationMode.HighQualityBicubic;
              sg.PixelOffsetMode = PixelOffsetMode.Half;
              sg.DrawImage(full, 0, 0, tw, th);
            }
            saveAttempted = true;
            scaled.Save(outPath, ImageFormat.Png);
          }
        } else {
          saveAttempted = true;
          full.Save(outPath, ImageFormat.Png);
        }
      }
      var monJson = new List<string>(mons.Count);
      foreach (var m in mons) {
        monJson.Add("{\"index\":" + m.Index + ",\"primary\":" + (m.Primary ? "true" : "false")
          + ",\"dpi\":" + m.Dpi + ",\"bounds\":{\"x\":" + m.Bounds.Left + ",\"y\":" + m.Bounds.Top
          + ",\"w\":" + (m.Bounds.Right - m.Bounds.Left) + ",\"h\":" + (m.Bounds.Bottom - m.Bounds.Top) + "}}");
      }
      return "{\"ok\":true,\"path\":\"" + J(outPath) + "\",\"width\":" + bw + ",\"height\":" + bh
        + ",\"imageWidth\":" + tw + ",\"imageHeight\":" + th + ",\"monitor\":\"" + J(label) + "\""
        + ",\"bounds\":{\"x\":" + target.Left + ",\"y\":" + target.Top + ",\"w\":" + bw + ",\"h\":" + bh + "}"
        + ",\"monitors\":[" + string.Join(",", monJson.ToArray()) + "],\"ms\":" + sw.ElapsedMilliseconds + "}";
    } catch (Exception e) {
      if (saveAttempted) { try { if (File.Exists(outPath)) File.Delete(outPath); } catch { } }
      return Err(e.GetType().Name + ": " + e.Message, "CAPTURE");
    }
  }

  /** One JSON line per protocol line; unknown/bad lines answer with an ARGS error and keep going. */
  internal static string Handle(string line) {
    string[] parts = line.Split('|');
    return Dispatch(parts[0], parts);
  }

  /** Shared by daemon lines and one-shot argv so both paths accept and reject identical requests. */
  static string Dispatch(string rawCmd, string[] a) {
    string cmd = rawCmd.Trim().ToUpperInvariant().Replace('-', '_');
    if (cmd == "CAPTURE_BOUND") cmd = "CAP_BOUND";
    if (cmd == "LIST" && a.Length >= 2) return ListWindows(a[1].Trim());
    if (cmd == "INSPECT" && a.Length == 3) return InspectWindow(a[1].Trim(), a[2].Trim());
    if (cmd == "CAP_BOUND") return ParseBoundCapture(a);
    if (cmd == "MOVE_BOUND") return ParseBoundMove(a);
    if (cmd == "CLICK_BOUND") return ParseBoundClick(a, false);
    if (cmd == "CLICK_SCOPED") return ParseBoundClick(a, true);
    if (cmd == "SCROLL_BOUND") return ParseBoundScroll(a);
    if (cmd == "DRAG_BOUND") return ParseBoundDrag(a);
    if (cmd == "SCREEN" && a.Length == 4) {
      int md;
      if (!int.TryParse(a[1], out md)) return Err("invalid screen maxDim", "ARGS");
      string outPath;
      try { outPath = Utf8.GetString(Convert.FromBase64String(a[3])); }
      catch { return Err("invalid screen output path", "ARGS"); }
      return CaptureScreen(md, a[2], outPath);
    }
    return Err("unsupported or malformed popup command", "ARGS");
  }

  static string ParseBoundCapture(string[] a) {
    int md, pid;
    if (a.Length != 5 || !int.TryParse(a[2], NumberStyles.Integer, CultureInfo.InvariantCulture, out md)
        || !int.TryParse(a[3], NumberStyles.Integer, CultureInfo.InvariantCulture, out pid) || pid <= 0
        || a[4].Length != 64)
      return Err("invalid bound popup capture request", "ARGS");
    foreach (char c in a[4]) if (!(c >= '0' && c <= '9') && !(c >= 'a' && c <= 'f'))
      return Err("invalid popup binding", "ARGS");
    return CaptureBound(a[1], md, pid, a[4]);
  }

  static string ParseBoundMove(string[] a) {
    int x, y, hoverMs = 0;
    if ((a.Length != 6 && a.Length != 7) || !int.TryParse(a[2], out x) || !int.TryParse(a[3], out y)
        || (a[4] != "system" && a[4] != "message") || a[5].Length != 64)
      return Err("invalid bound popup move request", "ARGS");
    foreach (char c in a[5]) if (!(c >= '0' && c <= '9') && !(c >= 'a' && c <= 'f')) return Err("invalid popup binding", "ARGS");
    if (a.Length == 7 && (!int.TryParse(a[6], out hoverMs) || hoverMs < 0 || hoverMs > 5000))
      return Err("invalid popup hoverMs", "ARGS");
    return Move(a[1], x, y, a[4] == "system", a[5], hoverMs);
  }

  static string ParseBoundClick(string[] a, bool scoped) {
    int x, y, count;
    if ((scoped ? a.Length != 8 : (a.Length < 7 || a.Length > 10))
        || !int.TryParse(a[2], out x) || !int.TryParse(a[3], out y)
        || !int.TryParse(a[4], out count) || count < 1 || count > 2
        || (a[5] != "system" && a[5] != "message") || a[6].Length != 64)
      return Err("invalid bound popup request", "ARGS");
    foreach (char c in a[6]) if (!(c >= '0' && c <= '9') && !(c >= 'a' && c <= 'f')) return Err("invalid popup binding", "ARGS");
    IntPtr anchor = IntPtr.Zero;
    string button = "left";
    bool waitClose = true;
    int modMask = 0;
    if (scoped) {
      anchor = ParseHwnd(a[7]);
      if (anchor == IntPtr.Zero) return Err("invalid scoped popup anchor", "ARGS");
    } else if (a.Length >= 8) {
      button = a[7].Trim().ToLowerInvariant();
      if (button != "left" && button != "right" && button != "middle") return Err("invalid popup button", "ARGS");
      if (a.Length >= 9) {
        if (a[8] != "0" && a[8] != "1") return Err("invalid popup waitClose flag", "ARGS");
        waitClose = a[8] == "1";
      }
      if (a.Length == 10 && !ParseModMask(a[9], out modMask)) return Err("invalid popup modifiers", "ARGS");
    }
    return Click(a[1], x, y, count, a[5] == "system", a[6], anchor, button, waitClose, modMask);
  }

  static string ParseBoundScroll(string[] a) {
    int x, y, dx, dy, modMask = 0;
    if ((a.Length != 8 && a.Length != 9) || !int.TryParse(a[2], out x) || !int.TryParse(a[3], out y)
        || !int.TryParse(a[4], out dx) || !int.TryParse(a[5], out dy)
        || dx < -10 || dx > 10 || dy < -10 || dy > 10 || (dx == 0 && dy == 0)
        || (a[6] != "system" && a[6] != "message") || a[7].Length != 64)
      return Err("invalid bound popup scroll request", "ARGS");
    foreach (char c in a[7]) if (!(c >= '0' && c <= '9') && !(c >= 'a' && c <= 'f')) return Err("invalid popup binding", "ARGS");
    if (a.Length == 9 && !ParseModMask(a[8], out modMask)) return Err("invalid popup modifiers", "ARGS");
    return Scroll(a[1], x, y, dx, dy, a[6] == "system", a[7], modMask);
  }

  static string ParseBoundDrag(string[] a) {
    int fx, fy, tx, ty, dur;
    string button = "left";
    int modMask = 0;
    if (a.Length < 9 || a.Length > 11 || !int.TryParse(a[2], out fx) || !int.TryParse(a[3], out fy)
        || !int.TryParse(a[4], out tx) || !int.TryParse(a[5], out ty)
        || !int.TryParse(a[6], out dur) || (a[7] != "system" && a[7] != "message") || a[8].Length != 64)
      return Err("invalid bound popup drag request", "ARGS");
    foreach (char c in a[8]) if (!(c >= '0' && c <= '9') && !(c >= 'a' && c <= 'f')) return Err("invalid popup binding", "ARGS");
    if (a.Length >= 10) {
      button = a[9].Trim().ToLowerInvariant();
      if (button != "left" && button != "right" && button != "middle") return Err("invalid popup button", "ARGS");
    }
    if (a.Length == 11 && !ParseModMask(a[10], out modMask)) return Err("invalid popup modifiers", "ARGS");
    return Drag(a[1], fx, fy, tx, ty, dur, a[7] == "system", a[8], button, modMask);
  }

  static int RunDaemon() {
    Console.InputEncoding = Utf8;
    // Warm the GDI+ and DPI state once so the first request does not pay for it.
    try { using (var warm = new Bitmap(2, 2)) { } } catch { }
    Console.WriteLine("{\"ok\":true,\"ready\":true,\"inspect\":true,\"drag\":true,\"modifiers\":true,\"moveHover\":true,\"screen\":true}");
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
      Fail("usage: popup.exe list <anchorHwnd> | inspect <anchorHwnd> <popupHwnd> | capture-bound <hwnd> <maxDim> <pid> <snapshot-sha256> | move-bound <hwnd> <x> <y> <message|system> <snapshot-sha256> [hoverMs] | click-bound <hwnd> <x> <y> <count> <message|system> <snapshot-sha256> [button [waitClose [modifiers]]] | click-scoped <hwnd> <x> <y> <count> <message|system> <snapshot-sha256> <anchor> | scroll-bound <hwnd> <x> <y> <dx> <dy> <message|system> <snapshot-sha256> [modifiers] | drag-bound <hwnd> <fromX> <fromY> <toX> <toY> <durationMs> <message|system> <snapshot-sha256> [button [modifiers]] | screen <maxDim> <monitor> <base64OutPath> | --daemon");
      return 1;
    }
    if (args[0] == "--daemon") return RunDaemon();
    Console.WriteLine(Dispatch(args[0], args));
    return 0;
  }
}
