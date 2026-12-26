# indicator-server.ps1 -- resident screen-overlay indicator for the Yuping desktop-control plugin.
#
# WHAT IT PAINTS
#   One WPF window over ONE monitor only: a glowing ring inside that monitor's edges plus a
#   small top-centre pill ("Yuping - currently controlling", phase-specific text). It is the
#   "the agent is driving your desktop" signal for the person at the keyboard.
#
# TRANSPORT
#   stdio JSON-lines: one request object per line in, one response object per line out.
#   {"id":N,"cmd":"...","args":{...}} -> {"id":N,"ok":true,"result":{...}}
#                                      -> {"id":N,"ok":false,"error":"one line","code":"token"}
#   stdout carries nothing but responses and every response is escaped to pure ASCII
#   (chars > 0x7E become \uXXXX) because the pipe encoding between Node and powershell.exe is
#   not guaranteed on this box. Diagnostics go to stderr ONLY. Unknown cmd -> code unknown_cmd
#   and the loop survives; every exception becomes an error response, never a dead loop.
#
# SOURCE IS 7-BIT ASCII ON PURPOSE
#   Windows PowerShell 5.1 decodes a BOM-less .ps1 with the system codepage (GBK here), so a
#   UTF-8 CJK literal in this file would arrive as mojibake. Every non-ASCII string is therefore
#   built from Unicode code points (CU / $script:TEXT / $script:PILL) so the source encoding can
#   never corrupt the pill text. Because of that, the glyph check in Test-FontCoverage really is
#   a test of the FONT, not of this file.
#
# COORDINATE SPACE
#   The process makes itself PER_MONITOR_AWARE_V2 (matching dsh-cua-windows.exe / physical
#   screen rects) so every rect crossing this pipe is
#   PHYSICAL PIXELS. WPF lays out in DIPs, so incoming bounds are divided by (monitorDpi/96) on the
#   way in and the window's real GetWindowRect is reported back in physical pixels for audit.
#
# THREADING
#   Every WPF object is touched on the STA/UI-dispatcher thread only. stdin is read by a SEPARATE
#   RUNSPACE (PowerShell session state is not thread-safe) that does nothing but
#   Console.In.ReadLine() into a ConcurrentQueue; a dispatcher timer pumps that queue, and every
#   render frame drains it too. The reader never calls back into this session.
#
# LIFETIME / SAFETY NETS
#   * EOF on stdin exits immediately (the Node parent owns the lifetime).
#   * no command for idleHideMs (default 120000, settable per show) -> auto-hide + stderr log.
#   * phase stopped -> silk crossfade into warm rose, then soft fade-out after 1200 ms.
#   * capture exclusion: WDA_EXCLUDEFROMCAPTURE (Windows 10 2004+) keeps the overlay out of DWM
#     screenshots/recordings while it stays visible on the physical monitor. The affinity is set
#     before Show(), so enabling it never makes the overlay flash; old Windows and a refused
#     SetWindowDisplayAffinity report 0 and the overlay simply stays capturable.
#   * never activated (ShowActivated=false, WS_EX_NOACTIVATE), never in the taskbar or alt-tab
#     (ShowInTaskbar=false, WS_EX_TOOLWINDOW), mouse-transparent (WS_EX_TRANSPARENT), and the
#     visuals are IsHitTestVisible=false as a second line of defence. A watchdog asserts the overlay
#     never becomes GetForegroundWindow(); if it ever did, that is logged instead of silently accepted.
#
# Run: powershell.exe -NoProfile -ExecutionPolicy Bypass -File indicator-server.ps1
$ErrorActionPreference = 'Stop'
Set-StrictMode -Off

# ---------------------------------------------------------------- configuration
function EnvInt($name, $default) {
  $v = [Environment]::GetEnvironmentVariable($name)
  if ($null -eq $v) { return $default }
  $n = 0
  if (-not [int]::TryParse(([string]$v), [ref]$n)) { return $default }
  if ($n -lt 0) { return $default }
  return $n
}
$CFG = [ordered]@{
  renderMs  = EnvInt 'DSH_INDICATOR_RENDER_MS' 33     # visual update interval of the pulse (ms)
  pulseMs   = EnvInt 'DSH_INDICATOR_PULSE_MS' 2400    # acting pulse period
  idleMs    = EnvInt 'DSH_INDICATOR_IDLE_MS' 120000   # default auto-hide after silence
  ringPx    = EnvInt 'DSH_INDICATOR_RING_PX' 26       # ring thickness in PHYSICAL pixels
  pillTopPx = EnvInt 'DSH_INDICATOR_PILL_TOP_PX' 24   # pill gap from monitor top, physical px
  dpiAware  = EnvInt 'DSH_INDICATOR_DPI_AWARE' 1      # 1 = PerMonitorV2
  pumpMs    = EnvInt 'DSH_INDICATOR_PUMP_MS' 250      # idle input pump; arrivals wake the dispatcher directly
  renderHook= EnvInt 'DSH_INDICATOR_RENDER_HOOK' 0     # 1 = also subscribe CompositionTarget.Rendering (measured: it forces ~55 Hz full-surface compositing)
  stoppedMs = EnvInt 'DSH_INDICATOR_STOPPED_MS' 1200  # phase stopped -> auto hide delay
  captureExclude = EnvInt 'DSH_INDICATOR_CAPTURE_EXCLUDE' 0  # 1 = WDA_EXCLUDEFROMCAPTURE (Win10 2004+); 0 = capturable. The show/phase/beat commands sync the saved preference before the window is shown.
}

# ---------------------------------------------------------------- stderr log
$script:stdErr = [Console]::Error
function Log($msg) {
  try { $script:stdErr.WriteLine('[indicator-server] ' + $msg) } catch { }
}

# ---------------------------------------------------------------- native: user32 / shcore (loaded BEFORE WinForms/WPF so PerMonitorV2 sticks)
$nativeSrc = @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;

public static class IndNative {
  [DllImport("user32.dll")] public static extern IntPtr SetProcessDpiAwarenessContext(IntPtr ctx);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern int GetSystemMetrics(int index);
  [DllImport("user32.dll")] public static extern uint GetDpiForSystem();
  [DllImport("shcore.dll")] public static extern int GetDpiForMonitor(IntPtr hmonitor, int dpiType, out uint dpiX, out uint dpiY);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  // VK_ESCAPE probe for the host watchdog: this process is idle by design and answers in ms, so
  // Esc stays observable even while the ACTION worker sits inside a long OCR/wait/batch.
  [DllImport("user32.dll")] public static extern short GetAsyncKeyState(int vKey);
  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("kernel32.dll", SetLastError = true)] public static extern IntPtr OpenProcess(uint dwDesiredAccess, bool bInheritHandle, int dwProcessId);
  [DllImport("kernel32.dll", SetLastError = true)] public static extern bool CloseHandle(IntPtr hObject);
  [DllImport("kernel32.dll", SetLastError = true)] public static extern uint WaitForSingleObject(IntPtr hHandle, uint dwMilliseconds);
  static bool g_parentWatchStarted = false;
  public static bool StartParentWatchdog(int parentPid) {
    if (parentPid <= 0 || g_parentWatchStarted) return false;
    g_parentWatchStarted = true;
    try {
      IntPtr hParent = OpenProcess(0x00100000u, false, parentPid);
      if (hParent == IntPtr.Zero) return false;
      System.Threading.Thread th = new System.Threading.Thread(delegate() {
        try { WaitForSingleObject(hParent, 0xFFFFFFFFu); } catch { }
        finally { try { CloseHandle(hParent); } catch { } }
        try { Environment.Exit(0); } catch { }
      });
      th.IsBackground = true;
      th.Start();
      return true;
    } catch { return false; }
  }
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  // Keep the overlay visible to the person while keeping it out of every DWM capture surface.
  // WDA_EXCLUDEFROMCAPTURE is Windows 10 2004+; older systems simply report 0 (capturable).
  [DllImport("user32.dll", SetLastError = true)] public static extern bool SetWindowDisplayAffinity(IntPtr h, uint affinity);
  [DllImport("user32.dll", SetLastError = true)] public static extern bool GetWindowDisplayAffinity(IntPtr h, out uint affinity);
  [DllImport("user32.dll", EntryPoint = "GetWindowLongW")] static extern int GetWindowLongW(IntPtr h, int idx);
  [DllImport("user32.dll", EntryPoint = "SetWindowLongW")] static extern int SetWindowLongW(IntPtr h, int idx, int val);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);

  [DllImport("user32.dll")] public static extern IntPtr MonitorFromPoint(POINT p, uint flags);
  delegate bool MonitorEnumProc(IntPtr hMonitor, IntPtr hdcMonitor, ref RECT lprcMonitor, IntPtr dwData);
  [DllImport("user32.dll")] static extern bool EnumDisplayMonitors(IntPtr hdc, IntPtr lprcClip, MonitorEnumProc lpfnEnum, IntPtr dwData);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern bool GetMonitorInfoW(IntPtr hMonitor, ref MONITORINFOEXW lpmi);

  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X; public int Y; }
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct MONITORINFOEXW {
    public int cbSize;
    public RECT rcMonitor;
    public RECT rcWork;
    public uint dwFlags;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)]
    public string szDevice;
  }
  public class MonInfo {
    public int x; public int y; public int w; public int h;
    public int wx; public int wy; public int ww; public int wh;
    public bool primary; public int dpi; public string device;
  }

  public static MonInfo[] ListMonitors() {
    var list = new List<MonInfo>();
    MonitorEnumProc cb = delegate(IntPtr hm, IntPtr hdc, ref RECT r, IntPtr data) {
      try {
        MONITORINFOEXW mi = new MONITORINFOEXW();
        mi.cbSize = Marshal.SizeOf(typeof(MONITORINFOEXW));
        if (GetMonitorInfoW(hm, ref mi)) {
          var m = new MonInfo();
          m.x = mi.rcMonitor.Left;
          m.y = mi.rcMonitor.Top;
          m.w = mi.rcMonitor.Right - mi.rcMonitor.Left;
          m.h = mi.rcMonitor.Bottom - mi.rcMonitor.Top;
          m.wx = mi.rcWork.Left;
          m.wy = mi.rcWork.Top;
          m.ww = mi.rcWork.Right - mi.rcWork.Left;
          m.wh = mi.rcWork.Bottom - mi.rcWork.Top;
          m.primary = (mi.dwFlags & 1u) != 0;
          m.dpi = MonitorDpi(hm);
          m.device = mi.szDevice ?? "";
          if (m.w > 0 && m.h > 0) list.Add(m);
        }
      } catch { }
      return true;
    };
    try { EnumDisplayMonitors(IntPtr.Zero, IntPtr.Zero, cb, IntPtr.Zero); } catch { }
    return list.ToArray();
  }

  public static bool MoveWindowPhysical(IntPtr h, int x, int y, int w, int hpx) {
    if (h == IntPtr.Zero || w <= 0 || hpx <= 0) return false;
    // HWND_TOPMOST (-1), SWP_NOACTIVATE (0x10) | SWP_NOOWNERZORDER (0x200) | SWP_NOZORDER? Wait: keep topmost cleanly without activating
    try { return SetWindowPos(h, new IntPtr(-1), x, y, w, hpx, 0x0010u | 0x0200u); } catch { return false; }
  }

  public static IntPtr MonitorAt(int x, int y) {
    POINT p = new POINT(); p.X = x; p.Y = y;
    try { return MonitorFromPoint(p, 2); } catch { return IntPtr.Zero; }   // MONITOR_DEFAULTTONEAREST
  }

  static int g_aware = 0;
  // 0 = not applied, 1 = SetProcessDPIAware (system aware), 2 = per-monitor v2 context
  public static int MakeAware() {
    if (g_aware != 0) return g_aware;
    try {
      IntPtr r = SetProcessDpiAwarenessContext(new IntPtr(-4));
      if (r != IntPtr.Zero) { g_aware = 2; return g_aware; }
    } catch { }
    try { if (SetProcessDPIAware()) { g_aware = 1; return g_aware; } } catch { }
    return 0;
  }
  public static int Awareness { get { return g_aware; } }

  // GWL_EXSTYLE = -20. The ex-style field is 32-bit, so the W entry point is the correct one here.
  public static int GetExStyle(IntPtr h) { try { return GetWindowLongW(h, -20); } catch { return 0; } }
  public static int SetExStyle(IntPtr h, int v) { try { return SetWindowLongW(h, -20, v); } catch { return 0; } }
  // SWP_NOSIZE 0x1 | SWP_NOMOVE 0x2 | SWP_NOZORDER 0x4 | SWP_NOACTIVATE 0x10 | SWP_FRAMECHANGED 0x20
  public static bool ForceFrame(IntPtr h) {
    try { return SetWindowPos(h, IntPtr.Zero, 0, 0, 0, 0, 0x1 | 0x2 | 0x4 | 0x10 | 0x20); } catch { return false; }
  }
  public static int MonitorDpi(IntPtr hmonitor) {
    uint x = 96, y = 96;
    if (hmonitor == IntPtr.Zero) { try { return (int)GetDpiForSystem(); } catch { return 96; } }
    try { if (GetDpiForMonitor(hmonitor, 0, out x, out y) == 0 && x > 0) return (int)x; } catch { }
    try { return (int)GetDpiForSystem(); } catch { return 96; }
  }
  public static int PhysWidth { get { try { return GetSystemMetrics(0); } catch { return 0; } } }
  public static int PhysHeight { get { try { return GetSystemMetrics(1); } catch { return 0; } } }
}

// Edge light: ONE continuous ring, baked as a distance field.
//
// Alpha depends on the distance to the NEAREST screen edge, so it is constant along each edge and the
// four corners join with neither a seam nor a doubled patch. Four per-edge linear gradients cannot do
// that: where two of them overlap the alphas add, which is what reads as four strips with bright
// corners instead of one breathing frame. A radial gradient is the other obvious answer and is also
// wrong -- it brightens the middle of each edge and dims the corners, i.e. the opposite artefact.
//
// Two profiles, chosen from the palette: 0 = light bleeding in from the frame (dense at the
// outer bezel, dissolving inward); 1 = dark vignette (deepest darkest ink right at the physical
// edge t=0, smoothly dissolving inward via quintic falloff with zero inset rim).
public static class IndRing {
  public static byte[] Pixels(int w, int h, double e, int r0, int g0, int b0, int r1, int g1, int b1, double amp, int profile) {
    byte[] px = new byte[w * h * 4];
    if (w <= 0 || h <= 0 || e <= 0) return px;
    // Blend the two distances only inside the corner. The blend and its first
    // derivative vanish at each straight edge, with no 45-degree crease.
    for (int y = 0; y < h; y++) {
      double dy = Math.Min(y, h - 1 - y);
      for (int x = 0; x < w; x++) {
        // Middle rows contain two short spans. Skip the already transparent interior.
        if (dy >= e && x >= e && x < w - e) x = w - (int)Math.Ceiling(e);
        double dx = Math.Min(x, w - 1 - x);
        double nearest = dx < dy ? dx : dy;
        if (nearest >= e) continue;
        if (dx < e && dy < e) {
          double sum = dx+dy, radius = sum*(1-sum/(2*e));
          double overlap = radius-Math.Abs(dx-dy);
          if (overlap>0) nearest -= overlap*overlap/(4*radius);
        }
        double t = nearest / e;
        double s = 1.0 - t;
        double a = s * s * s * (s * (s * 6.0 - 15.0) + 10.0) * amp;
        if (a <= 0.0) continue;
        if (a > 1.0) a = 1.0;
        double rr = (profile == 1) ? (r1 + (r0 - r1) * t) : (r0 + (r1 - r0) * t);
        double gg = (profile == 1) ? (g1 + (g0 - g1) * t) : (g0 + (g1 - g0) * t);
        double bb = (profile == 1) ? (b1 + (b0 - b1) * t) : (b0 + (b1 - b0) * t);
        int i = (y * w + x) * 4;
        px[i + 0] = (byte)(bb * a);
        px[i + 1] = (byte)(gg * a);
        px[i + 2] = (byte)(rr * a);
        px[i + 3] = (byte)(a * 255.0);
      }
    }
    return px;
  }
}

// Capsule inner-floor mist: periodic-X, non-wrapping-Y, domain-warped 4-octave fBm with optional
// soft-ridged silk filaments and streamline shear. Baked once per (layer, tone) in C# (~1-2 ms)
// into a premultiplied Pbgra32 BitmapSource so the live WPF tree needs zero runtime BlurEffect.
public static class IndSmoke {
  static uint NextRand(ref uint s) {
    s = unchecked(s + 0x6D2B79F5u);
    uint t = (s ^ (s >> 15)) * (1u | s);
    t = unchecked(t + ((t ^ (t >> 7)) * (61u | t))) ^ t;
    return t ^ (t >> 14);
  }
  static double Rand01(ref uint s) {
    return NextRand(ref s) / 4294967296.0;
  }
  struct FbmOct {
    public int lw, lh;
    public double baseY, amp;
    public double[] d;
  }
  static FbmOct[] BuildOctaves(uint seed, double cellsX, double cellsY, int octaves, double gain, out double norm) {
    FbmOct[] arr = new FbmOct[octaves];
    uint st = seed;
    norm = 0.0;
    double amp = 1.0;
    for (int o = 0; o < octaves; o++) {
      double f = Math.Pow(2.0, o);
      int lw = Math.Max(2, (int)Math.Round(cellsX * f));
      // Non-wrapping Y with generous padding rows so domain warp never folds top into bottom.
      int lh = Math.Max(6, (int)Math.Round(cellsY * f) + 6);
      double[] d = new double[lw * lh];
      for (int i = 0; i < d.Length; i++) d[i] = Rand01(ref st);
      arr[o] = new FbmOct { lw = lw, lh = lh, baseY = Math.Max(1.5, cellsY * f), amp = amp, d = d };
      norm += amp;
      amp *= gain;
    }
    return arr;
  }
  static double SampleFbm(FbmOct[] octs, double norm, double u, double v) {
    double sum = 0.0;
    double um = u - Math.Floor(u);
    for (int o = 0; o < octs.Length; o++) {
      FbmOct oc = octs[o];
      double ux = um * oc.lw;
      double vy = 2.0 + v * oc.baseY;
      int i0 = (int)Math.Floor(ux);
      int j0 = (int)Math.Floor(vy);
      double fx = ux - i0;
      double fy = vy - j0;
      // Quintic C2 smoothstep removes axis-aligned lattice ridges.
      double sx = fx * fx * fx * (fx * (fx * 6.0 - 15.0) + 10.0);
      double sy = fy * fy * fy * (fy * (fy * 6.0 - 15.0) + 10.0);
      int x0 = i0 % oc.lw; if (x0 < 0) x0 += oc.lw;
      int x1 = (x0 + 1) % oc.lw;
      int y0 = j0 < 0 ? 0 : (j0 >= oc.lh ? oc.lh - 1 : j0);
      int y1 = j0 + 1 < 0 ? 0 : (j0 + 1 >= oc.lh ? oc.lh - 1 : j0 + 1);
      double[] d = oc.d;
      double v00 = d[y0 * oc.lw + x0], v10 = d[y0 * oc.lw + x1];
      double v01 = d[y1 * oc.lw + x0], v11 = d[y1 * oc.lw + x1];
      double top = v00 + (v10 - v00) * sx;
      double bot = v01 + (v11 - v01) * sx;
      sum += oc.amp * (top + (bot - top) * sy);
    }
    return sum / norm;
  }
  public static byte[] Pixels(
      int w, int h, int seed, double cellsX, double cellsY, int octaves,
      double warpX, double warpY, double shear, double ridgeMix, double ridgePow,
      double cut, double gamma, double peak, double densPow, double bottomFloor,
      int cr, int cg, int cb) {
    byte[] px = new byte[w * h * 4];
    if (w <= 0 || h <= 0) return px;
    double normB, normWx, normWy;
    FbmOct[] baseO = BuildOctaves((uint)seed, cellsX, cellsY, octaves, 0.52, out normB);
    FbmOct[] wxO   = BuildOctaves((uint)(seed + 137), Math.Max(2.0, cellsX * 0.65), Math.Max(1.4, cellsY * 0.8), 2, 0.5, out normWx);
    FbmOct[] wyO   = BuildOctaves((uint)(seed + 293), Math.Max(2.0, cellsX * 0.65), Math.Max(1.4, cellsY * 0.8), 2, 0.5, out normWy);
    double[] fld = new double[w * h];
    for (int y = 0; y < h; y++) {
      double ny = h > 1 ? (y / (double)(h - 1)) : 1.0;
      for (int x = 0; x < w; x++) {
        double u0 = (x + 0.5) / (double)w;
        double uS = u0 + shear * (1.0 - ny);
        double wx = (SampleFbm(wxO, normWx, uS, ny) - 0.5) * 2.0;
        double wy = (SampleFbm(wyO, normWy, uS + 0.37, ny) - 0.5) * 2.0;
        double raw = SampleFbm(baseO, normB, uS + warpX * wx * 0.22, ny + warpY * wy * 0.32);
        double val = raw;
        if (ridgeMix > 0.0) {
          double r = 1.0 - Math.Abs(2.0 * raw - 1.0);
          if (r < 0.0) r = 0.0;
          double ridge = Math.Pow(r, ridgePow);
          val = raw * (1.0 - ridgeMix) + ridge * ridgeMix;
        }
        fld[y * w + x] = val;
      }
    }
    // Circular horizontal column-mean equalization: cancels giant low-frequency dark voids across
    // the tile (e.g. 17x density cliffs) while keeping 2D swirling silk filaments and diagonal
    // shear 100% intact, so one mist swell flows unbroken into the next without a segmented gap.
    double[] colMean = new double[w];
    int yEqStart = h / 4;
    int yEqCount = Math.Max(1, h - yEqStart);
    double gMean = 0.0;
    for (int x = 0; x < w; x++) {
      double s = 0.0;
      for (int y = yEqStart; y < h; y++) s += fld[y * w + x];
      colMean[x] = s / yEqCount;
      gMean += colMean[x];
    }
    gMean /= w;
    int eqRad = Math.Max(6, w / 14);
    double eqSpan = (double)(2 * eqRad + 1);
    for (int x = 0; x < w; x++) {
      double s = 0.0;
      for (int k = -eqRad; k <= eqRad; k++) {
        int xx = (x + k) % w; if (xx < 0) xx += w;
        s += colMean[xx];
      }
      double dev = (s / eqSpan) - gMean;
      for (int y = 0; y < h; y++) fld[y * w + x] -= 0.82 * dev;
    }
    double[] sorted = new double[fld.Length];
    Array.Copy(fld, sorted, fld.Length);
    Array.Sort(sorted);
    int iLo = (int)Math.Min(sorted.Length - 1, Math.Max(0, sorted.Length * cut));
    int iHi = (int)Math.Min(sorted.Length - 1, Math.Max(0, sorted.Length * 0.992));
    double lo = sorted[iLo], hi = sorted[iHi];
    double span = hi - lo;
    if (span <= 0.0001) span = 0.0001;
    double[] alphaFld = new double[w * h];
    for (int y = 0; y < h; y++) {
      // Row 0 is the TOP of the band and row h-1 is the bottom lip, so density grows with ny.
      double ny = h > 1 ? (y / (double)(h - 1)) : 1.0;
      double tf = ny / 0.28;
      if (tf > 1.0) tf = 1.0;
      double topSmooth = tf * tf * (3.0 - 2.0 * tf);
      double dens = topSmooth * Math.Pow(ny, densPow);
      double floorLift = bottomFloor * Math.Pow(ny, densPow + 1.1);
      for (int x = 0; x < w; x++) {
        double t = (fld[y * w + x] - lo) / span;
        if (t < 0.0) t = 0.0; else if (t > 1.0) t = 1.0;
        t = t * t * (3.0 - 2.0 * t);
        t = Math.Pow(t, gamma);
        double a = peak * (dens * t + floorLift);
        if (a < 0.0) a = 0.0; else if (a > 1.0) a = 1.0;
        alphaFld[y * w + x] = a;
      }
    }
    // Lightweight bake-time separable soften (wrapping X, clamped Y): turns crisp ridge edges
    // into airy velvety vapor with zero runtime WPF BlurEffect overhead.
    double[] tmp = new double[w * h];
    int rx = 3, ry = 2;
    for (int pass = 0; pass < 2; pass++) {
      for (int y = 0; y < h; y++) {
        int row = y * w;
        for (int x = 0; x < w; x++) {
          double s = 0.0;
          for (int k = -rx; k <= rx; k++) {
            int xx = (x + k) % w; if (xx < 0) xx += w;
            s += alphaFld[row + xx];
          }
          tmp[row + x] = s / (2 * rx + 1);
        }
      }
      for (int x = 0; x < w; x++) {
        for (int y = 0; y < h; y++) {
          double s = 0.0;
          for (int k = -ry; k <= ry; k++) {
            int yy = y + k;
            if (yy < 0) yy = 0; else if (yy >= h) yy = h - 1;
            s += tmp[yy * w + x];
          }
          alphaFld[y * w + x] = s / (2 * ry + 1);
        }
      }
    }
    for (int y = 0; y < h; y++) {
      double ny = h > 1 ? (y / (double)(h - 1)) : 1.0;
      double edgeClear = ny < 0.12 ? (ny / 0.12) : 1.0;
      for (int x = 0; x < w; x++) {
        double a = alphaFld[y * w + x] * edgeClear;
        if (a <= 0.0005) continue;
        if (a > 1.0) a = 1.0;
        int i = (y * w + x) * 4;
        px[i + 0] = (byte)Math.Round(cb * a);
        px[i + 1] = (byte)Math.Round(cg * a);
        px[i + 2] = (byte)Math.Round(cr * a);
        px[i + 3] = (byte)Math.Round(a * 255.0);
      }
    }
    return px;
  }
}
'@
$script:nativeLoaded = $false
$script:dpiMode = 0
try {
  Add-Type -TypeDefinition $nativeSrc -ReferencedAssemblies @('System.Core') -ErrorAction Stop
  $script:nativeLoaded = $true
} catch {
  Log ('Add-Type native helper failed: ' + $_.Exception.Message)
}
if ($script:nativeLoaded -and $CFG.dpiAware -eq 1) {
  try { $script:dpiMode = [IndNative]::MakeAware() } catch { Log ('MakeAware threw: ' + $_.Exception.Message) }
}

# ---------------------------------------------------------------- assemblies (after DPI awareness)
$script:loadMs = 0
$tl = [Diagnostics.Stopwatch]::GetTimestamp()
foreach ($asm in @('PresentationFramework', 'PresentationCore', 'WindowsBase', 'System.Xaml',
                   'System.Drawing', 'System.Windows.Forms')) {
  try { Add-Type -AssemblyName $asm } catch { Log ('assembly missing: ' + $asm + ' (' + $_.Exception.Message + ')') }
}
$script:loadMs = [Math]::Round(([Diagnostics.Stopwatch]::GetTimestamp() - $tl) / 10000.0, 1)
$script:wpfAssemblies = $false
try { if ($null -ne [System.Windows.Window]) { $script:wpfAssemblies = $true } } catch { Log 'WPF types unavailable' }

# ---------------------------------------------------------------- WPF helper (render hook + glyph probe)
# CompositionTarget.Rendering is a STATIC event, and on this framework its delegate is plain
# System.EventHandler. PowerShell cannot subscribe to a static event on the UI thread
# (Register-ObjectEvent would run the handler on a pool thread and break WPF affinity), so the
# subscription lives here and calls back into a PowerShell Action on the thread that raises the
# event -- the dispatcher thread, exactly like DispatcherTimer.Tick.
$renderSrc = @'
using System;
using System.Collections.Generic;
using System.Globalization;
using System.Text;
using System.Threading;
using System.Windows;
using System.Windows.Media;
using System.Windows.Controls;
using System.Windows.Media.Animation;
using System.Windows.Media.Imaging;

// Temporary WPF clocks, no script callbacks per frame and no full-screen opacity mask.
// Only narrow edge strips sample the frozen texture. A shared perimeter coordinate
// makes the feather continuous where horizontal and vertical gradients meet.
public sealed class WhaleTide {
  readonly Grid ring;
  readonly Image image;
  readonly Canvas lights = new Canvas { IsHitTestVisible=false, Opacity=0 };
  readonly Canvas strips = new Canvas { IsHitTestVisible=false, UseLayoutRounding=true };
  BitmapSource ribbon;
  BitmapSource[] corners;
  // Only immutable edge pixels survive a transition, never a visual or clock.
  // One entry per direction; changing monitor geometry or palette replaces it.
  sealed class Material {
    public string Key;
    public BitmapSource Ribbon;
    public BitmapSource[] Corners;
  }
  static readonly Material[] cache = new Material[2];
  double taper, sheetLength;
  readonly bool reverse;
  readonly double delay, travel, total, corner;
  readonly double[] times;
  readonly double w,h,t,scale;
  public string Phase { get; private set; }

  public WhaleTide(Grid host, double thickness, bool closing, double hold) {
    ring=host; image=(Image)host.Children[1]; reverse=closing; w=host.Width; h=host.Height;
    // The distance-field falloff extends to four times the configured physical ring width.
    var device=PresentationSource.FromVisual(host);
    scale=device==null ? 1 : device.CompositionTarget.TransformToDevice.M11;
    t=Math.Round(Math.Min(Math.Max(1,4*thickness+2), Math.Min(w,h)/3)*scale)/scale;
    delay=closing ? Math.Max(0,hold-520) : 65;
    travel=closing ? Math.Min(640,hold+120) : 700;
    total=delay+travel+(closing ? 90 : 270);
    // Both heads travel the same distance per millisecond, including on portrait monitors.
    corner=(w/2)/(w+h);
    times=new double[]{0,delay,delay+travel*corner,delay+travel*(1-corner),delay+travel,total};
  }
  static KeyTime At(double ms) { return KeyTime.FromTimeSpan(TimeSpan.FromMilliseconds(ms)); }
  static void Run(Animatable target,DependencyProperty prop,AnimationTimeline anim) {
    Timeline.SetDesiredFrameRate(anim, 60);
    target.BeginAnimation(prop,anim);
  }
  // Use one small premultiplied texture for both halves. At each station the
  // complete profile (bright rim AND inner falloff) is resampled into a new
  // physical width. The tip has zero width; there is no moving rectangular cut.
  void BakeRibbon() {
    var source=(BitmapSource)image.Source;
    int rows=Math.Max(2,Math.Min(source.PixelHeight,(int)Math.Ceiling(t*source.PixelHeight/h)));
    var profile=new byte[rows*4];
    source.CopyPixels(new Int32Rect(source.PixelWidth/2,0,1,rows),profile,4,0);
    taper=Math.Min(425,Math.Min(w,h)*.39);
    sheetLength=Math.Max(w/2,h)+taper+8;
    int slot=reverse ? 1 : 0;
    string key=String.Format(CultureInfo.InvariantCulture,"{0:R}/{1:R}/{2}",
      sheetLength,taper,Convert.ToBase64String(profile));
    var cached=cache[slot];
    if(cached!=null && cached.Key==key) {
      ribbon=cached.Ribbon; corners=cached.Corners;
      return;
    }
    const int cols=1024;
    var pixels=new byte[cols*rows*4];
    for(int x=0;x<cols;x++) {
      double u=Math.Min(1,(cols-1-x)*sheetLength/((cols-1)*taper));
      double width=u*u*(3-2*u);
      if(width<=0) continue;
      int n=Math.Min(rows,(int)Math.Ceiling(rows*width));
      for(int y=0;y<n;y++) {
        double pos=(y+.5)/width-.5;
        if(pos>=rows-1) break;
        int a=(int)pos, index=(y*cols+x)*4;
        double blend=pos-a;
        for(int k=0;k<4;k++) {
          int id=a*4+k;
          pixels[index+k]=(byte)(profile[id]+blend*(profile[id+4]-profile[id])+.5);
        }
      }
    }
    ribbon=BitmapSource.Create(cols,rows,96,96,PixelFormats.Pbgra32,null,pixels,cols*4);
    ribbon.Freeze();
    BakeCorners(rows,profile);
    cache[slot]=new Material { Key=key, Ribbon=ribbon, Corners=corners };
  }
  // The four turns use the same small set of sections. Compute geometric
  // distance directly: inverting 8-bit alpha would quantize the bright rim.
  void BakeCorners(int rows,byte[] profile) {
    int n=Math.Min(64,rows);
    const int steps=48;
    corners=new BitmapSource[steps+1];
    var distance=new double[n*n];
    for(int y=0;y<n;y++) for(int x=0;x<n;x++) {
      double sum=x+y, radius=sum*(1-sum/(2*(n-1)));
      double overlap=radius-Math.Abs(x-y);
      double d=Math.Min(x,y);
      if(overlap>0) d-=overlap*overlap/(4*radius);
      distance[y*n+x]=(d+.5)*rows/n;
    }
    var rgba=new byte[n*n*4];
    for(int frame=0;frame<=steps;frame++){
      double u=(double)frame/steps;
      double f=u*u*(3-2*u);
      if(frame>0) for(int i=0;i<n*n;i++){
        double pos=distance[i]/f-.5;
        int j=(int)pos;
        if(j>=rows-1) continue; // Width only grows; untouched pixels remain transparent.
        for(int k=0;k<4;k++) {
          int id=j*4+k;
          rgba[i*4+k]=(byte)(profile[id]+(pos-j)*(profile[id+4]-profile[id])+.5);
        }
      }
      corners[frame]=BitmapSource.Create(n,n,96,96,PixelFormats.Pbgra32,null,rgba,n*4);
      corners[frame].Freeze();
    }
  }
  ImageBrush Corner(double station,bool right,bool bottom) {
    var brush=new ImageBrush(corners[reverse?corners.Length-1:0]) {
      RelativeTransform=new ScaleTransform(right?-1:1,bottom?-1:1,.5,.5)
    };
    double v=(w+h)/travel;
    var sweep=new ObjectAnimationUsingKeyFrames();
    for(int i=0;i<corners.Length;i++) {
      int frame=reverse?corners.Length-1-i:i;
      double s=station+taper*((frame+(reverse ? .5 : -.5))/(corners.Length-1)-.28);
      double at=delay+(reverse?w+h-s:s)/v;
      sweep.KeyFrames.Add(new DiscreteObjectKeyFrame(corners[frame],At(Math.Max(0,at))));
    }
    Run(brush,ImageBrush.ImageSourceProperty,sweep);
    return brush;
  }
  ImageBrush Slice(double from,double to,bool vertical,bool flipNormal) {
    double length=w+h, velocity=length/travel;
    double low=Math.Min(from,to), high=Math.Max(from,to);
    double range=high-low;
    double begin=Math.Max(0,delay+(reverse?length-high-.72*taper:low-.28*taper)/velocity);
    double end=Math.Min(total,delay+(reverse?length-low+.28*taper:high+.72*taper)/velocity);
    double first=reverse ? length+(delay-begin)*velocity : (begin-delay)*velocity;
    double last=reverse ? length+(delay-end)*velocity : (end-delay)*velocity;
    double origin=sheetLength+low-.28*taper;
    Rect start=new Rect((origin-first)/sheetLength,0,range/sheetLength,1);
    Rect finish=new Rect((origin-last)/sheetLength,0,range/sheetLength,1);
    double x=from>to?-1:1, y=flipNormal?-1:1;
    var orientation=vertical ? new Matrix(0,x,y,0,(1-y)/2,(1-x)/2) :
                               new Matrix(x,0,0,y,(1-x)/2,(1-y)/2);
    var brush=new ImageBrush(ribbon) { Viewbox=start, Stretch=Stretch.Fill,
      RelativeTransform=new MatrixTransform(orientation) };
    Run(brush,TileBrush.ViewboxProperty,new RectAnimation(start,finish,TimeSpan.FromMilliseconds(end-begin))
      { BeginTime=TimeSpan.FromMilliseconds(begin) });
    return brush;
  }
  void Band(double x,double y,double width,double height,double from,double to,bool vertical) {
    // Round shared endpoints, never the width and origin independently.
    double left=Math.Round(x*scale)/scale, top=Math.Round(y*scale)/scale;
    var tile=new System.Windows.Shapes.Rectangle {
      Width=Math.Round((x+width)*scale)/scale-left,
      Height=Math.Round((y+height)*scale)/scale-top,
      Fill=from==to ? Corner(from,x>0,y>0) : Slice(from,to,vertical,vertical?x>0:y>0)
    };
    RenderOptions.SetEdgeMode(tile,EdgeMode.Aliased);
    Canvas.SetLeft(tile,left); Canvas.SetTop(tile,top);
    strips.Children.Add(tile);
  }
  void Edges() {
    BakeRibbon();
    double mid=w/2, side=mid+h, length=w+h;
    for(int i=0;i<2;i++){
      bool left=i==0;
      double x=left?0:w-t, offset=left?t:mid;
      Band(offset,0,mid-t,t,left?mid:0,left?0:mid,false);
      Band(x,0,t,t,mid,mid,false);
      Band(x,t,t,h-2*t,mid,side,true);
      Band(x,h-t,t,t,side,side,false);
      Band(offset,h-t,mid-t,t,left?side:length,left?length:side,false);
    }
  }
  void Track(Animatable target, DependencyProperty prop, params double[] v) {
    var a=new DoubleAnimationUsingKeyFrames();
    for(int i=0;i<v.Length;i++)
      a.KeyFrames.Add(new LinearDoubleKeyFrame(v[i],At(times[i])));
    Run(target,prop,a);
  }
  void Head(int sign) {
    double mid=w/2, edge=sign<0 ? 0 : w;
    var b=new RadialGradientBrush();
    Color tint=reverse ? Color.FromRgb(255,119,123) : Color.FromRgb(100,186,255);
    b.GradientStops.Add(new GradientStop(Color.FromArgb(240,246,253,255),0));
    b.GradientStops.Add(new GradientStop(Color.FromArgb(170,tint.R,tint.G,tint.B),.19));
    b.GradientStops.Add(new GradientStop(Color.FromArgb(48,tint.R,tint.G,tint.B),.53));
    b.GradientStops.Add(new GradientStop(Color.FromArgb(0,tint.R,tint.G,tint.B),1));
    b.Freeze();
    double size=Math.Min(356,w*.25);
    var glow=new System.Windows.Shapes.Rectangle { Width=size,Height=size,Fill=b,IsHitTestVisible=false };
    Canvas.SetLeft(glow,-size/2); Canvas.SetTop(glow,-size/2);
    var group=new TransformGroup();
    var scale=new ScaleTransform(1,.28,size/2,size/2);
    var move=new TranslateTransform();
    group.Children.Add(scale); group.Children.Add(move); glow.RenderTransform=group;
    Track(move,TranslateTransform.XProperty,mid,mid,edge,edge,mid,mid);
    double a=reverse?h:0, z=h-a;
    Track(move,TranslateTransform.YProperty,a,a,a,z,z,z);
    // Stretch along the direction of travel, pinching at the two corners.
    foreach(bool horizontal in new bool[]{true,false}) {
      var stretch=new DoubleAnimationUsingKeyFrames();
      for(int i=1;i<=4;i++){
        double extent=horizontal ? 1 : .16;
        double turn=horizontal ? .16 : 1;
        double gap=Math.Min(48,travel*corner*.35);
        if(i==2 || i==3) {
          stretch.KeyFrames.Add(new LinearDoubleKeyFrame(i==2?extent:turn,At(times[i]-gap)));
          stretch.KeyFrames.Add(new LinearDoubleKeyFrame(i==2?turn:extent,At(times[i]+gap)));
        } else stretch.KeyFrames.Add(new LinearDoubleKeyFrame(extent,At(times[i])));
      }
      Run(scale,horizontal?ScaleTransform.ScaleXProperty:ScaleTransform.ScaleYProperty,stretch);
    }
    lights.Children.Add(glow);
  }
  public void Start() {
    Phase=reverse ? "return" : "rise";
    Edges();
    Head(-1); Head(1);
    var layer=(Canvas)ring.Parent;
    layer.Children.Insert(layer.Children.IndexOf(ring)+1,lights);
    ring.Children.Add(strips);
    strips.SetBinding(UIElement.OpacityProperty,new System.Windows.Data.Binding("Opacity"){Source=image});
    image.Visibility=Visibility.Hidden;
    var alpha=new DoubleAnimationUsingKeyFrames();
    alpha.KeyFrames.Add(new LinearDoubleKeyFrame(0,At(reverse?delay:0)));
    alpha.KeyFrames.Add(new LinearDoubleKeyFrame(reverse ? .54 : .9,At(delay+Math.Min(75,travel*.3))));
    alpha.KeyFrames.Add(new LinearDoubleKeyFrame(.78,At(times[3])));
    alpha.KeyFrames.Add(new LinearDoubleKeyFrame(.52,At(times[4])));
    alpha.KeyFrames.Add(new LinearDoubleKeyFrame(0,At(total)));
    Timeline.SetDesiredFrameRate(alpha,60);
    alpha.Completed += delegate { if(strips.Parent==ring) Clear(reverse); };
    lights.BeginAnimation(UIElement.OpacityProperty,alpha);
  }
  public void Clear(bool closed) {
    var parent=lights.Parent as Canvas;
    if(parent!=null) parent.Children.Remove(lights);
    ring.Children.Remove(strips);
    System.Windows.Data.BindingOperations.ClearBinding(strips,UIElement.OpacityProperty);
    strips.Children.Clear();
    ribbon=null; corners=null;
    lights.BeginAnimation(UIElement.OpacityProperty,null);
    lights.Children.Clear();
    image.Visibility=closed ? Visibility.Hidden : Visibility.Visible;
    Phase=closed ? "closed" : "idle";
  }
}

public class FontProbe {
  public string family = "";
  public string fontUri = "";
  public bool hasFace = false;
  public string missing = "";
  public double width = 0.0;
  public int glyphCount = 0;
  public int probed = 0;
  public string note = "";
}

// Thread-safe "there is a line waiting" signal. The stdin runspace calls Notify(); it never runs
// PowerShell code. The Action handed to Init was created on the UI thread and is only ever
// invoked BY the dispatcher, so session state stays single-threaded.
public static class IndWake {
  static System.Windows.Threading.Dispatcher _d;
  static Action _on;
  static int _queued;
  public static void Init(System.Windows.Threading.Dispatcher d, Action on) { _d = d; _on = on; Interlocked.Exchange(ref _queued, 0); }
  public static void Notify() {
    System.Windows.Threading.Dispatcher d = _d;
    Action on = _on;
    if (d == null || on == null) return;
    if (Interlocked.Exchange(ref _queued, 1) == 1) return;
    try { d.BeginInvoke(on, System.Windows.Threading.DispatcherPriority.Normal); }
    catch { Interlocked.Exchange(ref _queued, 0); }
  }
  public static void Clear() { Interlocked.Exchange(ref _queued, 0); }
}

public static class IndWpf {
  static EventHandler _h;
  static Action _cb;
  public static void StartRendering(Action cb) {
    StopRendering();
    _cb = cb;
    _h = new EventHandler(delegate(object s, EventArgs e) { Action a = _cb; if (a != null) a(); });
    CompositionTarget.Rendering += _h;
  }
  public static void StopRendering() {
    if (_h != null) { try { CompositionTarget.Rendering -= _h; } catch { } _h = null; }
    _cb = null;
  }
  public static bool RenderingOn { get { return _h != null; } }

  // Real glyph coverage, read off the face's own character->glyph map: a code point that is absent,
  // or that maps to glyph id 0 (.notdef), is reported -- plus the font FILE the face came from.
  public static FontProbe Probe(string familyName, string text, double emPx) {
    FontProbe r = new FontProbe();
    r.family = familyName;
    try {
      Typeface tf = new Typeface(new FontFamily(familyName), FontStyles.Normal, FontWeights.Normal, FontStretches.Normal);
      GlyphTypeface face;
      r.hasFace = tf.TryGetGlyphTypeface(out face);
      if (r.hasFace && face != null) {
        try { r.fontUri = face.FontUri.ToString(); } catch { }
        try { r.glyphCount = face.GlyphCount; } catch { }
        IDictionary<int, ushort> cmap = face.CharacterToGlyphMap;
        StringBuilder sb = new StringBuilder();
        r.probed = 0;
        for (int i = 0; i < text.Length; i++) {
          char ch = text[i];
          if (ch == ' ') continue;
          r.probed++;
          ushort gid = 0;
          bool found = cmap != null && cmap.TryGetValue((int)ch, out gid);
          if (!found || gid == 0) {
            if (sb.Length > 0) sb.Append(',');
            sb.Append("U+").Append(((int)ch).ToString("x4", CultureInfo.InvariantCulture));
          }
        }
        r.missing = sb.ToString();
      } else {
        r.note = "no glyph typeface for this family";
      }
      FormattedText ft = new FormattedText(text, CultureInfo.InvariantCulture, FlowDirection.LeftToRight, tf, emPx, Brushes.White, 1.0);
      r.width = ft.WidthIncludingTrailingWhitespace;
    } catch (Exception ex) { r.note = "probe error: " + ex.GetType().Name; }
    return r;
  }
}
'@
$script:renderLoaded = $false
$script:silkLoaded = $false
if ($script:wpfAssemblies) {
  # By simple NAME the compiler inside Add-Type does not resolve the WPF assemblies on this box;
  # the loaded locations do. Measured, not assumed.
  $wpfRefs = @()
  try { $wpfRefs += [System.Windows.Media.CompositionTarget].Assembly.Location } catch { }
  try { $wpfRefs += [System.Windows.Threading.Dispatcher].Assembly.Location } catch { }
  try { $wpfRefs += [System.Windows.Window].Assembly.Location } catch { }
  try { $wpfRefs += [System.Xaml.XamlReader].Assembly.Location } catch { }
  try {
    $silkSource = Join-Path $PSScriptRoot 'assets\silk-motion.cs'
    $script:silkLoaded = $false
    $combinedRenderLoaded = $false
    if (Test-Path -LiteralPath $silkSource) {
      try {
        Add-Type -TypeDefinition ($renderSrc + "`n" + [IO.File]::ReadAllText($silkSource)) -ReferencedAssemblies $wpfRefs -ErrorAction Stop
        $combinedRenderLoaded = $true
        if (-not $script:nativeLoaded) { throw "IndSmoke unavailable" }
        [YupingSilk.CapsuleRaster]::SetMasks(
          [IndSmoke]::Pixels(256,20,7309,4,2,4,.26,.30,.20,.12,1.9,.14,1.15,1,1.8,.16,255,255,255),
          [IndSmoke]::Pixels(256,20,4421,6,2.6,4,.34,.38,.30,.32,1.7,.22,1.22,1,1.9,.06,255,255,255),
          [IndSmoke]::Pixels(256,20,9157,5,2.4,4,.32,.36,.26,.28,1.7,.20,1.20,1,1.88,.06,255,255,255))
        $script:silkLoaded = $true
      } catch { Log ('silk unavailable; using original renderer: ' + $_.Exception.Message) }
    }
    if (-not $combinedRenderLoaded) {
      Add-Type -TypeDefinition $renderSrc -ReferencedAssemblies $wpfRefs -ErrorAction Stop
    }
    $script:renderLoaded = $true
  } catch {
    Log ('Add-Type WPF helper failed: ' + $_.Exception.Message + ' -- render loop falls back to DispatcherTimer')
  }
}

# ---------------------------------------------------------------- non-ASCII text, by code point
function CU([int[]]$codes) { $s = ''; foreach ($c in $codes) { $s = $s + [string][char]$c }; return $s }
$script:TEXT = [ordered]@{
  brand   = CU @(0x44, 0x53, 0x48)                                       # "DSH" — the host's name, not the plugin's
  dot     = CU @(0x00B7)                                                # middle dot
  acting  = CU @(0x6B63, 0x5728, 0x64CD, 0x63A7, 0x7535, 0x8111)         # "currently controlling the computer"
  stopped = CU @(0x5DF2, 0x505C, 0x6B62)                                # "stopped"
}
# Every visible phase carries the brand: the label identifies WHO is on the screen, so a phase
# change must recolour and reword the state without dropping the name itself. The brand is the
# host (DSH), because the person at the keyboard is sharing their desktop with the harness, not
# with a plugin — 御屏 is what this thing is called in the plugin list, not what is on their screen.
# Two visible phases, and no third: the capsule only ever says "acting" or (briefly, on the way
# out) "stopped".
$script:PILL = @{
  acting  = ($script:TEXT.brand + ' ' + $script:TEXT.dot + ' ' + $script:TEXT.acting)
  stopped = ($script:TEXT.brand + ' ' + $script:TEXT.dot + ' ' + $script:TEXT.stopped)
  hidden  = ''
}
$script:TITLE = 'dsh-yuping-indicator'

# ---------------------------------------------------------------- phase palettes (RGB triples)
function ColA([double]$a, $rgb) {
  $al = [int][Math]::Round($a * 255.0)
  if ($al -lt 0) { $al = 0 }; if ($al -gt 255) { $al = 255 }
  return [System.Windows.Media.Color]::FromArgb([byte]$al, [byte]$rgb[0], [byte]$rgb[1], [byte]$rgb[2])
}
$script:PH = @{
  acting  = @{ periodMs = [int]$CFG.pulseMs;   lo = 0.68; hi = 1.00; base = @(169, 180, 196); g0 = @(230, 235, 242); g1 = @(147, 161, 181) }
  # stopped stays warm red on purpose: silver means "machine is driving", red means "it let go".
  stopped = @{ periodMs = 900;  lo = 0.72; hi = 1.00; base = @(255, 91, 93);  g0 = @(255, 93, 93);  g1 = @(232, 54, 93) }
  hidden  = @{ periodMs = [int]$CFG.pulseMs;   lo = 0.55; hi = 1.00; base = @(169, 180, 196); g0 = @(230, 235, 242); g1 = @(147, 161, 181) }
}

# ---------------------------------------------------------------- plugin-supplied palette
function Hex-Triple($v) {
  if ($null -eq $v) { return $null }
  $s = ([string]$v).Trim().TrimStart('#')
  if ($s.Length -ne 6) { return $null }
  try {
    return @([Convert]::ToInt32($s.Substring(0,2),16), [Convert]::ToInt32($s.Substring(2,2),16), [Convert]::ToInt32($s.Substring(4,2),16))
  } catch { return $null }
}

function PalGet($d, $k) {
  if ($null -eq $d) { return $null }
  foreach ($key in $d.Keys) { if ([string]$key -eq [string]$k) { return $d[$key] } }
  return $null
}

# Colour is plugin data: the Node side owns it and hands it over on every
# state-changing command. Unusable values are reported back instead of being
# silently dropped, so a parameter nobody reads cannot survive as a green answer.
function Apply-Palette($A) {
  # The receipt is written to script state, not returned: a PowerShell function's
  # return value collects every stray pipeline object, so a returned hashtable can
  # silently arrive at the caller as Object[].
  $script:S.lastPalette = [ordered]@{ applied = $false; keys = @(); rejected = @() }
  $p = ArgOf $A 'palette'
  if ($null -eq $p) { return }
  $d = $null
  try { $d = Dict $p } catch { $d = $null }
  if ($d -isnot [System.Collections.IDictionary]) {
    $script:S.lastPalette.rejected = @('palette is not an object')
    return
  }
  $keys = New-Object System.Collections.Generic.List[string]
  $rejected = New-Object System.Collections.Generic.List[string]
  $pairs = @{ acting = @('ringFrom','ringTo'); hidden = @('ringFrom','ringTo') }
  $accent = Hex-Triple (PalGet $d 'pillBorder')
  foreach ($phase in @('acting','hidden')) {
    $from = Hex-Triple (PalGet $d $pairs[$phase][0])
    $to = Hex-Triple (PalGet $d $pairs[$phase][1])
    if ($null -eq $from -or $null -eq $to) {
      [void]$rejected.Add($phase + ': missing ' + $pairs[$phase][0] + '/' + $pairs[$phase][1])
      continue
    }
    $script:PH[$phase].g0 = $from
    $script:PH[$phase].g1 = $to
    if ($null -ne $accent) { $script:PH[$phase].base = $accent }
    [void]$keys.Add($phase)
  }
  $bg = Hex-Triple (PalGet $d 'pillBg')
  if ($null -ne $bg) { $script:S.pillBg = $bg; [void]$keys.Add('pillBg') }
  $fg = Hex-Triple (PalGet $d 'pillText')
  if ($null -ne $fg) { $script:S.pillText = $fg; [void]$keys.Add('pillText') }
  $hexOf = { param($t) if ($null -eq $t -or $t.Count -lt 3) { return '' }; ('#{0:X2}{1:X2}{2:X2}' -f [int]$t[0], [int]$t[1], [int]$t[2]) }
  $script:S.lastPalette = [ordered]@{
    applied = ($keys.Count -gt 0)
    keys = @($keys)
    rejected = @($rejected)
    # The colours now actually in the render table: what the screen will show,
    # not merely what the caller asked for.
    acting = [ordered]@{ g0 = (& $hexOf $script:PH.acting.g0); g1 = (& $hexOf $script:PH.acting.g1); base = (& $hexOf $script:PH.acting.base) }
  }
  return
}

# ---------------------------------------------------------------- server state
$script:S = [ordered]@{
  startTick       = [Diagnostics.Stopwatch]::GetTimestamp()
  app             = $null
  win             = $null
  canvas          = $null
  ring            = @()
  bloom           = @()
  pill            = $null
  pillGlow        = $null
  pillText        = $null
  pillSub         = $null
  ringHost        = $null
  ringOld         = $null
  ringImg         = $null
  pillOrb         = $null
  pillOrbScale    = $null
  pillStyle       = 'orb'
  # Live references into the capsule's inner-floor mist so Update-PhaseLook can swap brushes in
  # place (acting <-> stopped) without rebuilding the visual tree or replaying the intro animation.
  mistAnchor      = $null
  mistFar         = $null
  mistNear        = $null
  mistNearB       = $null
  mistFloor       = $null
  # Whether the screen-edge ambient ring and top-centre control pill are drawn. Both default on
  # and join the layout key so toggling either rebuilds the tree cleanly and skips skipped layers.
  ringOn          = $true
  pillOn          = $true
  # Whether the thin smoke at the lip is drawn. Decoration only, so it is the person's switch; it
  # is part of the look, which is why it joins the layout key rather than being applied in place.
  mistOn          = $true
  showBrandSignature = $false
  brandSignatureFont = 'gabriola'
  takeoverMotion     = 'fade'
  lookVersion     = 0
  # How many times the visual tree has been thrown away (each one replays the intro animation).
  layoutBuilds    = 0
  # The palette signature last baked into the tree. The plugin re-sends the palette on every command,
  # so this is what distinguishes "same colours again" from "the person changed the theme".
  paletteSig      = ''
  layoutKey       = ''
  pillScale       = $null
  pillBrandRun    = $null
  pillRestRun     = $null
  built           = $false
  visible         = $false
  hwnd            = [Int64]0
  monitorIndex    = -1
  monitorBounds   = $null
  scale           = 1.0
  dpi             = 96
  phase           = 'hidden'
  mode            = 'background'
  # 0 = not excluded, 0x11 = WDA_EXCLUDEFROMCAPTURE confirmed by GetWindowDisplayAffinity.
  captureAffinity = [uint32]0
  textOverride    = ''
  subtext         = ''
  framesRendered  = [Int64]0
  appliedAlpha    = $null
  renderOn        = $false
  lastPulseStamp  = [Int64]0
  lastPulseMsWall = [Int64]0
  phaseStartTick  = [Diagnostics.Stopwatch]::GetTimestamp()
  exStyles        = 0
  idleHideMs      = [int]$CFG.idleMs
  lastCmdTick     = [Diagnostics.Stopwatch]::GetTimestamp()
  hwndCreateCount = [Int64]0
  hwndChanges     = [Int64]0
  hwndSeen        = @()
  fitPasses       = 0
  fitConverged    = $false
  fitDelta        = $null
  fontProbe       = $null
  chosenFont      = ''
  dipW            = 0.0
  ringDip         = 0.0
  ringPhase       = ''
  ringXfadeGen    = [Int64]0
  tide            = $null
  tideStarts      = 0
  silk            = $null
  silkEpoch       = [long]-1
  silkHeading     = $null
  silkWord        = $null
  hiding          = $false
  hideFadeGen     = [Int64]0
  pillX           = 0
  pillY           = 0
  pillW           = 0
  pillH           = 0
  exitCode        = 0
  closing         = $false
  screens         = @()
  timers          = @()
  stats           = @{ commands = 0; refused = 0; beats = 0; autoHides = 0 }
}

# ---------------------------------------------------------------- framing / io
$script:utf8NoBom = New-Object System.Text.UTF8Encoding($false)
try {
  [Console]::InputEncoding = $script:utf8NoBom
  [Console]::OutputEncoding = $script:utf8NoBom
} catch { }

# Esc/JsonOf/OneLine/Err/ArgOf/IntArg/StrArg/BoolArg/Dict/Split-Err are provided by
# ps-stdio.ps1 (the escaping contract is documented there).
# Send-Ok/Send-Err stay here: they write $script:S.stats and decorate results with
# exStyles/palette (Add-Ex below), which are indicator-owned contracts.
. (Join-Path $PSScriptRoot 'ps-stdio.ps1')

function ExHex($v) { return '0x' + (([int64]$v -band 0xFFFFFFFFL).ToString('x8')) }

$EX_MAP = [ordered]@{
  WS_EX_TRANSPARENT = 0x00000020
  WS_EX_LAYERED     = 0x00080000
  WS_EX_TOOLWINDOW  = 0x00000080
  WS_EX_NOACTIVATE  = 0x08000000
  WS_EX_TOPMOST     = 0x00000008
}
function Ex-Flags($v) {
  $out = New-Object System.Collections.Generic.List[string]
  foreach ($k in $EX_MAP.Keys) {
    $bit = [int64]$EX_MAP[$k]
    if ((([int64]$v -band $bit) -eq $bit)) { $out.Add([string]$k) }
  }
  return $out.ToArray()
}
function Ex-Has($v, [int64]$bit) { return (([int64]$v -band $bit) -eq $bit) }

# exStyles travels in EVERY response so a reviewer can audit the click-through bits at any moment.
function Add-Ex($result) {
  if ($null -eq $result) { return $result }
  if ($result -is [System.Collections.IDictionary]) {
    $result['exStyles'] = (ExHex $script:S.exStyles)
    $result['exFlags'] = (Ex-Flags $script:S.exStyles)
  }
  return $result
}

function NowMs { return [Math]::Round(([Diagnostics.Stopwatch]::GetTimestamp() - $script:S.startTick) / 10000.0, 1) }
function SinceMs($tick) { return [Math]::Round(([Diagnostics.Stopwatch]::GetTimestamp() - $tick) / 10000.0, 1) }
function Elapsed($t0) { return [Math]::Round(([Diagnostics.Stopwatch]::GetTimestamp() - $t0) / 10000.0, 1) }

function Send-Ok($id, $result) {
  $script:S.stats.commands += 1
  if ($null -eq $result -or $result -isnot [System.Collections.IDictionary]) {
    # A handler that let a stray pipeline value escape shows up here as an array.
    # Answering with it would break every client's shape assumption, so refuse loudly.
    $shape = if ($null -eq $result) { 'null' } else { $result.GetType().Name }
    Send-Err $id 'bad_result_shape' ("handler result is $shape, not an object; check for a leaked pipeline value")
    return
  }
  $r = [ordered]@{ id = $id; ok = $true }
  $r['result'] = (Add-Ex $result)
  if ($null -ne $script:S.lastPalette) { $r['result']['palette'] = $script:S.lastPalette }
  $r['stats'] = $script:S.stats
  [Console]::Out.Write((JsonOf $r))
  [Console]::Out.Write("`n")
  [Console]::Out.Flush()
}

function Send-Err($id, $code, $message) {
  $script:S.stats.commands += 1
  $script:S.stats.refused += 1
  $r = [ordered]@{ id = $id; ok = $false; code = [string]$code; error = (OneLine $message) }
  $r['exStyles'] = (ExHex $script:S.exStyles)
  $r['stats'] = $script:S.stats
  [Console]::Out.Write((JsonOf $r))
  [Console]::Out.Write("`n")
  [Console]::Out.Flush()
}

# ---------------------------------------------------------------- monitor model
function Refresh-Screens {
  $list = New-Object System.Collections.Generic.List[object]
  $i = 0
  if ($script:nativeLoaded) {
    try {
      $mons = [IndNative]::ListMonitors()
      if ($null -ne $mons) {
        foreach ($m in $mons) {
          [void]$list.Add([ordered]@{
            index   = $i
            device  = [string]$m.device
            bounds  = [ordered]@{ x = [int]$m.x; y = [int]$m.y; w = [int]$m.w; h = [int]$m.h }
            work    = [ordered]@{ x = [int]$m.wx; y = [int]$m.wy; w = [int]$m.ww; h = [int]$m.wh }
            primary = [bool]$m.primary
            dpi     = [int]$m.dpi
          })
          $i++
        }
      }
    } catch { Log ('ListMonitors failed, falling back to WinForms: ' + $_.Exception.Message) }
  }
  if ($list.Count -eq 0) {
    foreach ($sc in [System.Windows.Forms.Screen]::AllScreens) {
      $b = $sc.Bounds
      $dpi = 0
      if ($script:nativeLoaded) {
        try {
          $cx = [int]($b.X + ($b.Width / 2))
          $cy = [int]($b.Y + ($b.Height / 2))
          $hm = [IndNative]::MonitorAt($cx, $cy)
          $dpi = [IndNative]::MonitorDpi($hm)
        } catch { $dpi = 0 }
      }
      if ($dpi -le 0) {
        $ds = (Get-DeviceScale)
        if ($ds -gt 0) { $dpi = [int][Math]::Round(96.0 * $ds) } else { $dpi = 96 }
      }
      [void]$list.Add([ordered]@{
        index   = $i
        device  = [string]$sc.DeviceName
        bounds  = [ordered]@{ x = [int]$b.X; y = [int]$b.Y; w = [int]$b.Width; h = [int]$b.Height }
        work    = [ordered]@{ x = [int]$sc.WorkingArea.X; y = [int]$sc.WorkingArea.Y; w = [int]$sc.WorkingArea.Width; h = [int]$sc.WorkingArea.Height }
        primary = [bool]$sc.Primary
        dpi     = [int]$dpi
      })
      $i++
    }
  }
  # NOTE: .ToArray(), never @($list) -- an array built from a List whose only element is an
  # IDictionary makes PowerShell's hashtable assignment throw "parameter type mismatch" on this box.
  $script:S.screens = $list.ToArray()
  return $script:S.screens
}

function Get-DefaultMonitorRect {
  $screens = Refresh-Screens
  if ($null -ne $screens -and ([array]$screens).Count -gt 0) {
    foreach ($s in $screens) {
      if ($s.primary) { return $s.bounds }
    }
    return $screens[0].bounds
  }
  $prim = [System.Windows.Forms.Screen]::PrimaryScreen
  if ($null -eq $prim) { Err 'no_screen' 'no monitor reported by this session' }
  $b = $prim.Bounds
  return [ordered]@{ x = [int]$b.X; y = [int]$b.Y; w = [int]$b.Width; h = [int]$b.Height }
}

function Resolve-TargetRect($A, [bool]$fallbackPrimary) {
  $rect = Rect-From-Args $A
  if ($null -ne $rect) { return $rect }
  $thRaw = ArgOf $A 'targetHwnd'
  if ($null -ne $thRaw -and $script:nativeLoaded) {
    $th = [Int64]0
    try { $th = [Int64]$thRaw } catch { $th = 0 }
    if ($th -gt 0) {
      try {
        $wr = New-Object 'IndNative+RECT'
        if ([IndNative]::GetWindowRect([IntPtr]$th, [ref]$wr)) {
          $ww = [int]($wr.Right - $wr.Left)
          $wh = [int]($wr.Bottom - $wr.Top)
          if ($ww -gt 0 -and $wh -gt 0) {
            return [ordered]@{ x = [int]$wr.Left; y = [int]$wr.Top; w = $ww; h = $wh }
          }
        }
      } catch { }
    }
  }
  if ($fallbackPrimary) { return Get-DefaultMonitorRect }
  return $null
}

# WPF's own DIP -> device-pixel factor for this window. Measured, because GetDpiForMonitor through
# PowerShell's adapter is unreliable on this box (it returned 96 for a 150 % panel).
function Get-DeviceScale {
  try {
    if ($null -eq $script:S.win -or -not $script:S.win.IsLoaded) { return 0.0 }
    $src = [System.Windows.PresentationSource]::FromVisual($script:S.win)
    if ($null -eq $src) { return 0.0 }
    $ct = $src.CompositionTarget
    if ($null -eq $ct) { return 0.0 }
    $m = [double]$ct.TransformToDevice.M11
    if ($m -gt 0 -and -not [double]::IsNaN($m)) { return $m }
  } catch { }
  return 0.0
}

function Intersect($a, $b) {
  $x0 = [Math]::Max([int]$a.x, [int]$b.x)
  $y0 = [Math]::Max([int]$a.y, [int]$b.y)
  $x1 = [Math]::Min(([int]$a.x + [int]$a.w), ([int]$b.x + [int]$b.w))
  $y1 = [Math]::Min(([int]$a.y + [int]$a.h), ([int]$b.y + [int]$b.h))
  if ($x1 -le $x0 -or $y1 -le $y0) { return [int64]0 }
  return [int64]($x1 - $x0) * [int64]($y1 - $y0)
}

function RectCenter($r) {
  return [ordered]@{ x = [int]([int]$r.x + ([int]$r.w / 2)); y = [int]([int]$r.y + ([int]$r.h / 2)) }
}

function RectContains($b, [int]$x, [int]$y) {
  return ($x -ge [int]$b.x -and $x -lt ([int]$b.x + [int]$b.w) -and $y -ge [int]$b.y -and $y -lt ([int]$b.y + [int]$b.h))
}

function DistTo($r, $m) {
  $c = RectCenter $r
  $nx = [Math]::Min([Math]::Max($c.x, [int]$m.x), ([int]$m.x + [int]$m.w))
  $ny = [Math]::Min([Math]::Max($c.y, [int]$m.y), ([int]$m.y + [int]$m.h))
  $dx = [double]($c.x - $nx); $dy = [double]($c.y - $ny)
  return [Math]::Sqrt($dx * $dx + $dy * $dy)
}

# Picks the monitor that CONTAINS the target rect. When a rect straddles several, the one with the
# LARGEST INTERSECTION wins. A rect touching nothing falls back to the monitor nearest the rect
# centre, so a bad rect from the model can never mean "no overlay at all".
function Pick-Monitor($rect) {
  $screens = $script:S.screens
  if ($null -eq $screens -or ([array]$screens).Count -eq 0) { $screens = Refresh-Screens }
  if (([array]$screens).Count -eq 0) { Err 'no_screen' 'no monitor reported by this session' }
  $best = -1
  $bestArea = [int64]-1
  $touch = 0
  foreach ($m in $screens) {
    $a = Intersect $rect $m.bounds
    if ($a -gt 0) { $touch += 1 }
    if ($a -gt $bestArea) { $bestArea = $a; $best = [int]$m.index }
  }
  $reason = 'contains'
  $straddle = $false
  if ($best -lt 0 -or $bestArea -le 0) {
    $nb = [double]1.0E+18; $ni = 0
    foreach ($m in $screens) {
      $d = DistTo $rect $m.bounds
      if ($d -lt $nb) { $nb = $d; $ni = [int]$m.index }
    }
    $best = $ni
    $reason = 'nearest_fallback'
  } else {
    $c = RectCenter $rect
    $picked = $null
    foreach ($m in $screens) { if ([int]$m.index -eq $best) { $picked = $m } }
    if (-not (RectContains $picked.bounds $c.x $c.y)) { $reason = 'largest_intersection' }
    if ($touch -gt 1) { $straddle = $true }
  }
  $out = $null
  foreach ($m in $screens) { if ([int]$m.index -eq $best) { $out = $m } }
  return [ordered]@{ monitor = $out; straddle = $straddle; reason = $reason; area = [int64]$bestArea; monitorsTouched = $touch }
}

# Proves the CJK glyphs exist in the face rather than trusting the string constant. The compiled
# helper reads GlyphTypeface.CharacterToGlyphMap: a code point that is absent, or that maps to glyph
# id 0 (.notdef), is reported, together with the font file the face actually came from.
function Test-FontCoverage([string]$familyName, [string]$text) {
  $res = @{ candidate = $familyName; ok = $false; probed = 0; missing = @(); fontUri = ''; glyphCount = 0; advancePx = 0.0; note = '' }
  if (-not $script:renderLoaded) {
    $res.note = 'compiled glyph probe unavailable'
    return $res
  }
  try {
    $p = [IndWpf]::Probe($familyName, $text, 14.0)
    $res.probed = [int]$p.probed
    $res.fontUri = [string]$p.fontUri
    $res.glyphCount = [int]$p.glyphCount
    $res.advancePx = [Math]::Round([double]$p.width, 2)
    $res.note = [string]$p.note
    if ($p.hasFace) {
      if ([string]::IsNullOrEmpty([string]$p.missing)) { $res.ok = ($res.probed -gt 0) }
      else { $res.missing = ([string]$p.missing).Split(',') }
    }
    return $res
  } catch {
    $res.note = 'probe threw: ' + (OneLine $_.Exception.Message)
    return $res
  }
}

$script:FONT_CANDIDATES = @('Microsoft YaHei UI', 'Microsoft YaHei', 'Segoe UI Variable Text', 'Segoe UI', 'SimSun', 'NSimSun')
function Choose-Font {
  $probe = New-Object System.Collections.Generic.List[object]
  $all = [string]($script:PILL.acting + $script:PILL.stopped)
  $chosen = ''
  foreach ($f in $script:FONT_CANDIDATES) {
    $p = Test-FontCoverage $f $all
    [void]$probe.Add($p)
    if ($chosen -eq '' -and [bool]$p.ok) { $chosen = $f }
  }
  $script:S.fontProbe = @{ probed = $probe.ToArray(); allGlyphsPresent = ($chosen -ne ''); text = $all }
  if ($chosen -eq '') {
    $chosen = 'Microsoft YaHei UI, Segoe UI Variable Text, Microsoft YaHei, Segoe UI'
    Log ('no single family carried every glyph; relying on WPF per-glyph fallback: ' + $chosen)
  }
  $script:S.chosenFont = $chosen
  return $chosen
}

# ---------------------------------------------------------------- visuals
function New-Solid($rgb, [double]$a) {
  $b = New-Object System.Windows.Media.SolidColorBrush -ArgumentList (ColA $a $rgb)
  [void]$b.Freeze()
  return $b
}

function Test-DarkAmbient($rgb) {
  # A ramp whose average luminance is below mid-grey is an ambient that DARKENS the screen instead
  # of lighting it. The two need opposite geometry (see New-Vignette), so the distinction has to be
  # made from the palette, not hardcoded per theme id.
  if ($null -eq $rgb -or $rgb.Count -lt 3) { return $false }
  $l = 0.299 * [double]$rgb[0] + 0.587 * [double]$rgb[1] + 0.114 * $rgb[2]
  return ($l -lt 96.0)
}

function New-RingTexture([double]$W, [double]$H, [double]$T, $ph) {
  # One continuous ring, baked as a distance field: alpha depends on the distance to the NEAREST
  # screen edge, so brightness is constant along each edge and the four corners join without a seam
  # or a doubled-up patch. Four per-edge gradients cannot do that -- where two of them overlap the
  # alphas add, which is what the eye reads as four strips with bright corners instead of one frame.
  #
  # Baked at <= 1280 px wide: the field is a smooth gradient, so a 2-3x upscale is invisible, while
  # a device-resolution bake on a 4K panel would cost 8 MB and ~30 ms on every phase change.
  if (-not $script:nativeLoaded) { return $null }
  $sc = [double]$script:S.scale; if ($sc -le 0) { $sc = 1.0 }
  $wd = [double]$W * $sc; $hd = [double]$H * $sc
  if ($wd -le 0 -or $hd -le 0) { return $null }
  $k = 1.0
  if ($wd -gt 1280.0) { $k = 1280.0 / $wd }
  $bw = [int][Math]::Max(2, [Math]::Round($wd * $k))
  $bh = [int][Math]::Max(2, [Math]::Round($hd * $k))
  $e = [Math]::Max(2.0, [double]$T * 4.0 * $sc * $k)
  $profile = 0
  if (Test-DarkAmbient $ph.g0) { $profile = 1 }
  $px = [IndRing]::Pixels($bw, $bh, $e, [int]$ph.g0[0], [int]$ph.g0[1], [int]$ph.g0[2], [int]$ph.g1[0], [int]$ph.g1[1], [int]$ph.g1[2], 0.85, $profile)
  $bmp = [System.Windows.Media.Imaging.BitmapSource]::Create($bw, $bh, 96.0, 96.0, [System.Windows.Media.PixelFormats]::Pbgra32, $null, $px, $bw * 4)
  $bmp.Freeze()
  return $bmp
}

function New-RingLayer([double]$W, [double]$H, [double]$T, $ph) {
  # Dual-image crossfade host: one Grid container holds the fading-out ring ($oldImg) beneath
  # the live ring ($curImg). Update-Pulse drives ONLY the host's Opacity, while phase transitions
  # crossfade the two children in place (420 ms out / staggered 380 ms in) with zero visual-tree
  # rebuild. When idle, $oldImg stays Collapsed with Source=$null for zero extra compositing cost.
  $tex = New-RingTexture $W $H $T $ph
  if ($null -eq $tex) { return $null }
  $wrap = New-Object System.Windows.Controls.Grid
  $wrap.Width = $W
  $wrap.Height = $H
  $wrap.IsHitTestVisible = $false
  [System.Windows.Controls.Canvas]::SetLeft($wrap, 0.0)
  [System.Windows.Controls.Canvas]::SetTop($wrap, 0.0)

  $oldImg = New-Object System.Windows.Controls.Image
  $oldImg.Width = $W
  $oldImg.Height = $H
  $oldImg.Stretch = [System.Windows.Media.Stretch]::Fill
  $oldImg.Opacity = 0.0
  $oldImg.Visibility = [System.Windows.Visibility]::Collapsed
  $oldImg.IsHitTestVisible = $false
  [System.Windows.Media.RenderOptions]::SetBitmapScalingMode($oldImg, [System.Windows.Media.BitmapScalingMode]::HighQuality)

  $curImg = New-Object System.Windows.Controls.Image
  $curImg.Width = $W
  $curImg.Height = $H
  $curImg.Stretch = [System.Windows.Media.Stretch]::Fill
  $curImg.Source = $tex
  $curImg.Opacity = 1.0
  $curImg.IsHitTestVisible = $false
  [System.Windows.Media.RenderOptions]::SetBitmapScalingMode($curImg, [System.Windows.Media.BitmapScalingMode]::HighQuality)

  [void]$wrap.Children.Add($oldImg)
  [void]$wrap.Children.Add($curImg)
  $script:S.ringHost = $wrap
  $script:S.ringOld = $oldImg
  $script:S.ringImg = $curImg
  return $wrap
}

function Build-Ring([double]$W, [double]$H, [double]$T, $ph) {
  # ONE host element, one opacity write per pulse tick. Four per-edge bands would let two gradients
  # overlap in every corner square (alpha adds there), so the frame reads as strips meeting at
  # bright patches instead of as one breathing ring.
  $bars = New-Object System.Collections.Generic.List[object]
  $bloom = New-Object System.Collections.Generic.List[object]
  $layer = New-RingLayer $W $H $T $ph
  if ($null -eq $layer) {
    # Without the native helper there is no distance field. An overlay with no edge light is still a
    # working overlay; falling back to four gradients would put the artefact back on screen.
    Log 'ring texture unavailable: edge light skipped'
  } else {
    $script:S.ringPhase = [string]$script:S.phase
    [void]$bloom.Add($layer)
  }
  return @{ bars = $bars; bloom = $bloom }
}

function Get-WhaleWagPoint([System.Windows.Point]$p, [double]$angle, [double]$thr, [double]$tip, [double]$px, [double]$py) {
  # Skinning weight along the upper-right tail fluke only: zero across the entire head, eye, belly
  # and lower pectoral fin (y >= 23.8), ramping smoothly to one at the fluke tip. Gating on both X
  # and Y keeps the lower flipper rock-solid while the fluke bends cleanly at the peduncle.
  $tx = ($p.X - $thr) / ($tip - $thr)
  if ($tx -lt 0.0) { $tx = 0.0 } elseif ($tx -gt 1.0) { $tx = 1.0 }
  $wx = $tx * $tx * (3.0 - 2.0 * $tx)
  $ty = (23.8 - $p.Y) / 3.6
  if ($ty -lt 0.0) { $ty = 0.0 } elseif ($ty -gt 1.0) { $ty = 1.0 }
  $wy = $ty * $ty * (3.0 - 2.0 * $ty)
  $w = $wx * $wy
  if ($w -le 0.0001) { return $p }
  $rad = ($angle * $w) * [Math]::PI / 180.0
  $c = [Math]::Cos($rad); $s = [Math]::Sin($rad)
  $dx = $p.X - $px; $dy = $p.Y - $py
  return New-Object System.Windows.Point -ArgumentList ($px + $dx * $c - $dy * $s), ($py + $dx * $s + $dy * $c)
}

function Add-WhaleWagAnimation($target, $dp, [System.Windows.Point]$p, [double]$swing, [double]$thr, [double]$tip, [double]$px, [double]$py, $ease) {
  $from = Get-WhaleWagPoint $p (-$swing) $thr $tip $px $py
  $to = Get-WhaleWagPoint $p $swing $thr $tip $px $py
  if ([Math]::Abs($from.X - $to.X) -lt 0.0005 -and [Math]::Abs($from.Y - $to.Y) -lt 0.0005) {
    $target.SetValue($dp, $p)
    return
  }
  $anim = New-Object System.Windows.Media.Animation.PointAnimation
  $anim.From = $from
  $anim.To = $to
  $anim.Duration = [TimeSpan]::FromMilliseconds(1200)
  [System.Windows.Media.Animation.Timeline]::SetDesiredFrameRate($anim, 30)
  $anim.AutoReverse = $true
  $anim.RepeatBehavior = [System.Windows.Media.Animation.RepeatBehavior]::Forever
  $anim.EasingFunction = $ease
  $target.BeginAnimation($dp, $anim)
}

function Get-WhaleWagEnvelope([System.Windows.Media.PathGeometry]$source, [double]$swing) {
  # The union of the silhouette over the whole swing, as a Rect. This is what the measured bounds
  # have to be pinned to: a frame drawn from the REST bounds only fixes the left side, while the
  # fluke travels outward by up to ~3.5 DIP, so DesiredSize still changed every frame and the
  # element was re-arranged anyway. Sampling the swing (both extremes, plus zero) and taking the
  # union makes the measured size constant for every angle in between.
  $thr = 161.0; $tip = 165.0; $px = 163.8; $py = 20.6
  $x0 = [double]::MaxValue; $y0 = [double]::MaxValue
  $x1 = [double]::MinValue; $y1 = [double]::MinValue
  foreach ($angle in @((-1.0 * $swing), 0.0, (1.0 * $swing))) {
    $g = New-Object System.Windows.Media.PathGeometry
    $g.FillRule = $source.FillRule
    foreach ($f in $source.Figures) {
      $nf = New-Object System.Windows.Media.PathFigure
      $nf.StartPoint = (Get-WhaleWagPoint $f.StartPoint $angle $thr $tip $px $py)
      $nf.IsClosed = $f.IsClosed
      $nf.IsFilled = $f.IsFilled
      foreach ($seg in $f.Segments) {
        if ($seg -is [System.Windows.Media.PolyBezierSegment]) {
          $pts = $seg.Points
          for ($i = 0; $i + 2 -lt $pts.Count; $i += 3) {
            [void]$nf.Segments.Add((New-Object System.Windows.Media.BezierSegment -ArgumentList `
              (Get-WhaleWagPoint $pts[$i] $angle $thr $tip $px $py), `
              (Get-WhaleWagPoint $pts[$i + 1] $angle $thr $tip $px $py), `
              (Get-WhaleWagPoint $pts[$i + 2] $angle $thr $tip $px $py), $true))
          }
        } elseif ($seg -is [System.Windows.Media.PolyLineSegment]) {
          foreach ($pt in $seg.Points) {
            [void]$nf.Segments.Add((New-Object System.Windows.Media.LineSegment -ArgumentList (Get-WhaleWagPoint $pt $angle $thr $tip $px $py), $true))
          }
        } elseif ($seg -is [System.Windows.Media.BezierSegment]) {
          [void]$nf.Segments.Add((New-Object System.Windows.Media.BezierSegment -ArgumentList `
            (Get-WhaleWagPoint $seg.Point1 $angle $thr $tip $px $py), `
            (Get-WhaleWagPoint $seg.Point2 $angle $thr $tip $px $py), `
            (Get-WhaleWagPoint $seg.Point3 $angle $thr $tip $px $py), $true))
        } else {
          [void]$nf.Segments.Add($seg.Clone())
        }
      }
      [void]$g.Figures.Add($nf)
    }
    $b = $g.Bounds
    if ($b.X -lt $x0) { $x0 = $b.X }
    if ($b.Y -lt $y0) { $y0 = $b.Y }
    if (($b.X + $b.Width) -gt $x1) { $x1 = $b.X + $b.Width }
    if (($b.Y + $b.Height) -gt $y1) { $y1 = $b.Y + $b.Height }
  }
  return New-Object System.Windows.Rect -ArgumentList $x0, $y0, ($x1 - $x0), ($y1 - $y0)
}

function New-WhaleWagGeometry([System.Windows.Media.PathGeometry]$source, [double]$swing) {
  # WPF has no SMIL, so the same idea is applied to the vector itself: every Bezier control point in
  # the tail gets a weighted PointAnimation. One closed figure stays one closed figure throughout.
  $thr = 161.0; $tip = 165.0; $px = 163.8; $py = 20.6
  $ease = New-Object System.Windows.Media.Animation.SineEase
  $ease.EasingMode = [System.Windows.Media.Animation.EasingMode]::EaseInOut
  $pg = New-Object System.Windows.Media.PathGeometry
  $pg.FillRule = $source.FillRule
  foreach ($f in $source.Figures) {
    $nf = New-Object System.Windows.Media.PathFigure
    $nf.StartPoint = $f.StartPoint
    $nf.IsClosed = $f.IsClosed
    $nf.IsFilled = $f.IsFilled
    Add-WhaleWagAnimation $nf ([System.Windows.Media.PathFigure]::StartPointProperty) $f.StartPoint $swing $thr $tip $px $py $ease
    foreach ($seg in $f.Segments) {
      if ($seg -is [System.Windows.Media.PolyBezierSegment]) {
        $pts = $seg.Points
        for ($i = 0; $i + 2 -lt $pts.Count; $i += 3) {
          $bs = New-Object System.Windows.Media.BezierSegment -ArgumentList $pts[$i], $pts[$i + 1], $pts[$i + 2], $true
          Add-WhaleWagAnimation $bs ([System.Windows.Media.BezierSegment]::Point1Property) $pts[$i] $swing $thr $tip $px $py $ease
          Add-WhaleWagAnimation $bs ([System.Windows.Media.BezierSegment]::Point2Property) $pts[$i + 1] $swing $thr $tip $px $py $ease
          Add-WhaleWagAnimation $bs ([System.Windows.Media.BezierSegment]::Point3Property) $pts[$i + 2] $swing $thr $tip $px $py $ease
          [void]$nf.Segments.Add($bs)
        }
      } elseif ($seg -is [System.Windows.Media.PolyLineSegment]) {
        foreach ($pt in $seg.Points) {
          $ls = New-Object System.Windows.Media.LineSegment -ArgumentList $pt, $true
          Add-WhaleWagAnimation $ls ([System.Windows.Media.LineSegment]::PointProperty) $pt $swing $thr $tip $px $py $ease
          [void]$nf.Segments.Add($ls)
        }
      } elseif ($seg -is [System.Windows.Media.BezierSegment]) {
        $bs = New-Object System.Windows.Media.BezierSegment -ArgumentList $seg.Point1, $seg.Point2, $seg.Point3, $true
        Add-WhaleWagAnimation $bs ([System.Windows.Media.BezierSegment]::Point1Property) $seg.Point1 $swing $thr $tip $px $py $ease
        Add-WhaleWagAnimation $bs ([System.Windows.Media.BezierSegment]::Point2Property) $seg.Point2 $swing $thr $tip $px $py $ease
        Add-WhaleWagAnimation $bs ([System.Windows.Media.BezierSegment]::Point3Property) $seg.Point3 $swing $thr $tip $px $py $ease
        [void]$nf.Segments.Add($bs)
      } else {
        [void]$nf.Segments.Add($seg.Clone())
      }
    }
    [void]$pg.Figures.Add($nf)
  }
  return $pg
}

function New-WhaleShape([double]$slot, [double]$inset, $stops, [bool]$animate) {
  # One whale, two shell tones: both use the same original vector.
  # `slot` is the square the mark lives in, `inset` how much of it the silhouette may use.
  $canvas = New-Object System.Windows.Controls.Canvas
  $canvas.Width = $slot
  $canvas.Height = $slot
  $canvas.ClipToBounds = $false
  $pathFile = Join-Path $PSScriptRoot 'assets\dsh-whale.path'
  if (-not (Test-Path -LiteralPath $pathFile)) {
    Log 'whale path missing: worker\assets\dsh-whale.path'
    return $canvas
  }
  $d = (Get-Content -LiteralPath $pathFile -Raw).Trim()
  $source = [System.Windows.Media.PathGeometry]::CreateFromGeometry([System.Windows.Media.Geometry]::Parse($d))
  $shape = New-Object System.Windows.Shapes.Path
  $b = $source.Bounds
  # Both shake AND stretch come from letting WPF size or stretch the Path from live Data.Bounds:
  #   - Stretch=None with NaN Width/Height reports animated Bounds as DesiredSize -> layout
  #     re-arranges every frame and shifts the origin (the whale shakes).
  #   - Stretch=Fill with a constant box stops re-arrange, but Shape.GetStretchMetrics STILL reads
  #     the live animated Data.Bounds each frame (Width swings 20.64..25.37 across -20..+20 deg)
  #     and rescales X independently to fill the box -- stretching the entire whale body up to
  #     +22.9% horizontally every time the tail curls inward.
  #
  # The clean fix removes live bounds from BOTH layout and rendering:
  #   1. Explicit constant Width/Height (= $slot) pins DesiredSize permanently (zero re-arrange).
  #   2. Stretch=None disables WPF's per-frame bounding-box stretch completely (scale = 1, offset = 0).
  #   3. A single frozen isotropic MatrixTransform on Geometry.Transform maps the union envelope
  #      into the centred inset box, so the head/eye/belly stay pixel-locked (0 changed pixels at
  #      10x resolution) while only the tail fluke moves.
  $env = if ($animate) { Get-WhaleWagEnvelope $source 20.0 } else { $b }
  $fit = $inset / [Math]::Max($env.Width, $env.Height)
  $tx = (($slot - $env.Width * $fit) / 2.0) - ($env.X * $fit)
  $ty = (($slot - $env.Height * $fit) / 2.0) - ($env.Y * $fit)
  $fitTransform = New-Object System.Windows.Media.MatrixTransform -ArgumentList $fit, 0.0, 0.0, $fit, $tx, $ty
  $fitTransform.Freeze()
  $shape.Width = $slot
  $shape.Height = $slot
  $shape.Stretch = [System.Windows.Media.Stretch]::None
  $shape.IsHitTestVisible = $false
  $shape.HorizontalAlignment = [System.Windows.HorizontalAlignment]::Left
  $shape.VerticalAlignment = [System.Windows.VerticalAlignment]::Top
  $geom = if ($animate) { New-WhaleWagGeometry $source 20.0 } else { $source }
  $geom.Transform = $fitTransform
  $shape.Data = $geom
  $brush = New-Object System.Windows.Media.LinearGradientBrush
  $brush.MappingMode = [System.Windows.Media.BrushMappingMode]::Absolute
  $brush.StartPoint = New-Object System.Windows.Point -ArgumentList ($b.X * $fit + $tx), ($b.Y * $fit + $ty)
  $brush.EndPoint = New-Object System.Windows.Point -ArgumentList (($b.X + $b.Width) * $fit + $tx), (($b.Y + $b.Height) * $fit + $ty)
  foreach ($s in $stops) {
    $gs = New-Object System.Windows.Media.GradientStop
    $gs.Color = [System.Windows.Media.Color]::FromArgb([byte]$s.c[0], [byte]$s.c[1], [byte]$s.c[2], [byte]$s.c[3])
    $gs.Offset = [double]$s.o
    [void]$brush.GradientStops.Add($gs)
  }
  $shape.Fill = $brush
  [void]$canvas.Children.Add($shape)
  return $canvas
}

function New-PillOrb($ph, [bool]$inverse) {
  # The identity mark is the DSH whale itself, cut out of the shell: no glass bead, no specular dot,
  # no painted rim, and -- on either shell -- no chip behind it. The vector path is the same one the
  # host uses in its welcome wordmark; it is scaled into an 18 DIP slot so the silhouette stays
  # crisp at any DPI.
  #
  # The whale is drawn straight onto the shell, in ink on the paper style.
  $wrap = New-Object System.Windows.Controls.Grid
  $wrap.Width = 18; $wrap.Height = 18
  $wrap.VerticalAlignment = [System.Windows.VerticalAlignment]::Center
  $scale = New-Object System.Windows.Media.ScaleTransform -ArgumentList 1.0, 1.0
  $wrap.RenderTransform = $scale
  $wrap.RenderTransformOrigin = New-Object System.Windows.Point -ArgumentList 0.5, 0.5
  $stops = if ($inverse) {
    # Ink on paper: the same ramp the black shell uses, inverted, so the silhouette keeps its
    # modelled light (bright at the top of the form) instead of flattening to one grey.
    @(
      @{ o = 0.00; c = @(255, 26, 29, 34) },
      @{ o = 0.26; c = @(255, 44, 49, 57) },
      @{ o = 0.52; c = @(255, 74, 82, 93) },
      @{ o = 0.76; c = @(255, 116, 125, 137) },
      @{ o = 1.00; c = @(255, 158, 166, 176) }
    )
  } else {
    @(
      @{ o = 0.00; c = @(255, 252, 253, 255) },
      @{ o = 0.26; c = @(255, 226, 232, 240) },
      @{ o = 0.52; c = @(255, 190, 201, 214) },
      @{ o = 0.76; c = @(255, 146, 158, 173) },
      @{ o = 1.00; c = @(255, 104, 116, 130) }
    )
  }
  [void]$wrap.Children.Add((New-WhaleShape 18.0 17.0 $stops $true))
  $wrap.IsHitTestVisible = $false
  return @{ wrap = $wrap; scale = $scale }
}

# ---------------------------------------------------------------- the thin smoke (Silk Drift)
# Thin smoke is a continuous DENSITY FIELD baked into seamless horizontal-wrapping tiles, never a
# countable row of shapes. Four properties make it read as living silk mist instead of blurry blobs:
#   1. TRUE CAPSULE CAVITY CLIPPING. The floor spans the full 170 DIP inner shell (zero Border
#      Padding trap, zero floating inset shelf) behind the typography and clips cleanly to the
#      inner r=21 rounded contour via RectangleGeometry.
#   2. DOMAIN-WARPED ANISOTROPIC fBm IN C# (IndSmoke). Periodic X + non-wrapping padded Y +
#      streamline shear + soft-ridged filaments bake at 384x64 in ~1-2 ms, so the wisps stay crisp
#      without any runtime Gaussian BlurEffect (sharper silk, lower compositing cost).
#   3. CALIBRATED PERCENTILE BED + COUNTER-PHASED SILK VEILS. Far bed (cut 0.14, 43s) guarantees no
#      dead black voids; two counter-phased near silk veils (cut 0.22, 19s and 29s) glide with
#      gentle micro-buoyancy so wisps overlap seamlessly without cut-in/cut-out gaps.
#   4. PHASE & SHELL COHESION. Dark shells get moonlit cool-silver mist; stopped phase swaps cached
#      brushes in place to warm ember-rose without rebuilding the tree; the paper (inverse) shell
#      pairs a clean glacial-blue bed with crisp snow-white silk wisps so it reads as airy mist
#      rather than invisible white-on-white or muddy grey.
$script:MIST = [ordered]@{
  width      = 170.0   # full inner cavity width (172 - 2*1 border), DIP
  height     = 17.0    # vertical mist region behind text (fades to 0 cleanly below baseline), DIP
  inset      = 0.0     # hugs the inner r=17 rounded bottom wall (zero floating cutoff shelf)
  farTileW   = 224.0
  farH       = 15.5
  farSec     = 43.0
  nearTileW  = 154.0
  nearH      = 16.5
  nearSec    = 19.0
  nearBTileW = 188.0
  nearBH     = 16.0
  nearBSec   = 29.0
  breathSec  = 11.0
  rimW       = 164.0
  rimH       = 5.4
}

function Get-MistPalette([bool]$inverse, [string]$phase) {
  $stopped = ($phase -eq 'stopped')
  if ($stopped) {
    if ($inverse) {
      # Storm cloud body remains grey; stopped state retains the original warm rose rim.
      return @{ far = @(112, 98, 105); near = @(59, 50, 56); rim = @(179, 102, 110); farOp = 0.22; nearOp = 0.30; nearBOp = 0.24; rimOp = 0.18 }
    }
    return @{ far = @(255, 116, 120); near = @(255, 196, 198); rim = @(255, 98, 102); farOp = 0.32; nearOp = 0.22; nearBOp = 0.18; rimOp = 0.30 }
  }
  if ($inverse) {
    # Paper capsule: layered neutral storm clouds; retain translucent wisps,
    # a bright upper cavity and dark glyph contrast instead of making a solid black shelf.
    return @{ far = @(104, 111, 123); near = @(52, 58, 68); rim = @(135, 143, 155); farOp = 0.22; nearOp = 0.32; nearBOp = 0.26; rimOp = 0.18 }
  }
  return @{ far = @(216, 230, 248); near = @(242, 248, 255); rim = @(226, 238, 252); farOp = 0.34; nearOp = 0.24; nearBOp = 0.20; rimOp = 0.30 }
}

function New-SmokeTexture([int]$w, [int]$h, [int]$seed, [double]$cellsX, [double]$cellsY, [int]$octaves,
                          [double]$warpX, [double]$warpY, [double]$shear, [double]$ridgeMix, [double]$ridgePow,
                          [double]$cut, [double]$gamma, [double]$peak, [double]$densPow, [double]$bottomFloor,
                          [int]$cr, [int]$cg, [int]$cb) {
  if (-not $script:nativeLoaded) { return $null }
  $px = [IndSmoke]::Pixels($w, $h, $seed, $cellsX, $cellsY, $octaves, $warpX, $warpY, $shear, $ridgeMix, $ridgePow, $cut, $gamma, $peak, $densPow, $bottomFloor, $cr, $cg, $cb)
  $bmp = [System.Windows.Media.Imaging.BitmapSource]::Create($w, $h, 96.0, 96.0,
    [System.Windows.Media.PixelFormats]::Pbgra32, $null, $px, $w * 4)
  $bmp.Freeze()
  return $bmp
}

$script:smokeCache = @{}
function Get-SmokeTexture([string]$key, [scriptblock]$build) {
  # Textures are immutable and frozen, so each (layer, shell, phase) tone is baked once in C#.
  if ($script:smokeCache.ContainsKey($key)) { return $script:smokeCache[$key] }
  $tex = & $build
  if ($null -ne $tex) { $script:smokeCache[$key] = $tex }
  return $tex
}

function Get-MistTextures([bool]$inverse, [string]$phase) {
  $mp = Get-MistPalette $inverse $phase
  $toneKey = ([string]$inverse) + '|' + ([string]($phase -eq 'stopped'))
  $farTex = Get-SmokeTexture ('far|' + $toneKey) {
    New-SmokeTexture 384 64 7309 4.0 2.0 4 0.26 0.30 0.20 0.12 1.9 0.14 1.15 1.00 1.80 0.16 $mp.far[0] $mp.far[1] $mp.far[2]
  }
  $nearTex = Get-SmokeTexture ('near|' + $toneKey) {
    New-SmokeTexture 384 64 4421 6.0 2.6 4 0.34 0.38 0.30 0.32 1.7 0.22 1.22 1.00 1.90 0.06 $mp.near[0] $mp.near[1] $mp.near[2]
  }
  $nearBTex = Get-SmokeTexture ('nearB|' + $toneKey) {
    New-SmokeTexture 384 64 9157 5.0 2.4 4 0.32 0.36 0.26 0.28 1.7 0.20 1.20 1.00 1.88 0.06 $mp.near[0] $mp.near[1] $mp.near[2]
  }
  return @{ mp = $mp; far = $farTex; near = $nearTex; nearB = $nearBTex }
}

function New-SmokeBrush($tex, [double]$tileW, [double]$layerH) {
  if ($null -eq $tex) { return $null }
  $brush = New-Object System.Windows.Media.ImageBrush
  $brush.ImageSource = $tex
  $brush.Stretch = [System.Windows.Media.Stretch]::Fill
  $brush.TileMode = [System.Windows.Media.TileMode]::Tile
  $brush.ViewportUnits = [System.Windows.Media.BrushMappingMode]::Absolute
  $brush.Viewport = New-Object System.Windows.Rect -ArgumentList 0.0, 0.0, $tileW, $layerH
  $brush.AlignmentX = [System.Windows.Media.AlignmentX]::Left
  $brush.AlignmentY = [System.Windows.Media.AlignmentY]::Top
  $brush.Freeze()
  return $brush
}

function New-RimCausticBrush($rgb, [double]$rimOp) {
  $ab = New-Object System.Windows.Media.RadialGradientBrush
  $ab.Center = New-Object System.Windows.Point -ArgumentList 0.5, 1.0
  $ab.GradientOrigin = New-Object System.Windows.Point -ArgumentList 0.5, 1.0
  $ab.RadiusX = 0.5; $ab.RadiusY = 1.0
  foreach ($sp in @(
      @{ o = 0.00; f = 0.72 },
      @{ o = 0.38; f = 0.30 },
      @{ o = 0.75; f = 0.08 },
      @{ o = 1.00; f = 0.00 }
    )) {
    $a = [int][Math]::Round(255.0 * $rimOp * [double]$sp.f)
    if ($a -lt 0) { $a = 0 } elseif ($a -gt 255) { $a = 255 }
    $gs = New-Object System.Windows.Media.GradientStop
    $gs.Color = [System.Windows.Media.Color]::FromArgb([byte]$a, [byte]$rgb[0], [byte]$rgb[1], [byte]$rgb[2])
    $gs.Offset = [double]$sp.o
    [void]$ab.GradientStops.Add($gs)
  }
  $ab.Freeze()
  return $ab
}

function New-SmokeLayer($tex, [double]$tileW, [double]$layerH, [double]$hostW, [double]$opacity, [double]$driftSec, [double]$buoyAmp, [double]$buoySec, [double]$breathMin = 1.0, [double]$breathSec = 0.0, [double]$breathPhaseSec = 0.0) {
  # One seamless horizontal tile repeated by ImageBrush; sliding exactly -$tileW wraps invisibly
  # in one direction without ever reversing. Hosted inside a Canvas ($scrollHost) so WPF never
  # attaches a Grid LayoutClip that would translate left with RenderTransform and chop the right
  # end; anchored at Bottom = -$buoyAmp so upward micro-buoyancy never lifts off the bottom lip.
  $layer = New-Object System.Windows.Controls.Border
  $layer.Width = $hostW + ($tileW * 2.0)
  $layer.Height = $layerH
  [System.Windows.Controls.Canvas]::SetLeft($layer, 0.0)
  [System.Windows.Controls.Canvas]::SetBottom($layer, -$buoyAmp)
  $layer.Background = (New-SmokeBrush $tex $tileW $layerH)
  $layer.Opacity = $opacity
  $layer.IsHitTestVisible = $false
  [System.Windows.Media.RenderOptions]::SetBitmapScalingMode($layer, [System.Windows.Media.BitmapScalingMode]::HighQuality)
  $move = New-Object System.Windows.Media.TranslateTransform -ArgumentList 0.0, 0.0
  $layer.RenderTransform = $move
  $drift = New-Object System.Windows.Media.Animation.DoubleAnimation
  $drift.From = 0.0
  $drift.To = -$tileW
  $drift.Duration = [TimeSpan]::FromMilliseconds([double]$driftSec * 1000.0)
  [System.Windows.Media.Animation.Timeline]::SetDesiredFrameRate($drift, 30)
  $drift.RepeatBehavior = [System.Windows.Media.Animation.RepeatBehavior]::Forever
  $move.BeginAnimation([System.Windows.Media.TranslateTransform]::XProperty, $drift)
  if ($buoyAmp -gt 0.0 -and $buoySec -gt 0.0) {
    $buoyEase = New-Object System.Windows.Media.Animation.SineEase
    $buoyEase.EasingMode = [System.Windows.Media.Animation.EasingMode]::EaseInOut
    $buoy = New-Object System.Windows.Media.Animation.DoubleAnimation
    $buoy.From = -$buoyAmp
    $buoy.To = $buoyAmp
    $buoy.Duration = [TimeSpan]::FromMilliseconds([double]$buoySec * 500.0)
    [System.Windows.Media.Animation.Timeline]::SetDesiredFrameRate($buoy, 30)
    $buoy.AutoReverse = $true
    $buoy.RepeatBehavior = [System.Windows.Media.Animation.RepeatBehavior]::Forever
    $buoy.EasingFunction = $buoyEase
    $move.BeginAnimation([System.Windows.Media.TranslateTransform]::YProperty, $buoy)
  }
  if ($breathSec -gt 0.0 -and $breathMin -lt 0.999) {
    $bEase = New-Object System.Windows.Media.Animation.SineEase
    $bEase.EasingMode = [System.Windows.Media.Animation.EasingMode]::EaseInOut
    $bAnim = New-Object System.Windows.Media.Animation.DoubleAnimation
    $bAnim.From = $opacity * $breathMin
    $bAnim.To = $opacity
    $bAnim.Duration = [TimeSpan]::FromMilliseconds([double]$breathSec * 500.0)
    if ($breathPhaseSec -gt 0.0) { $bAnim.BeginTime = [TimeSpan]::FromMilliseconds(-$breathPhaseSec * 1000.0) }
    [System.Windows.Media.Animation.Timeline]::SetDesiredFrameRate($bAnim, 30)
    $bAnim.AutoReverse = $true
    $bAnim.RepeatBehavior = [System.Windows.Media.Animation.RepeatBehavior]::Forever
    $bAnim.EasingFunction = $bEase
    $layer.BeginAnimation([System.Windows.UIElement]::OpacityProperty, $bAnim)
  }
  return $layer
}

function Update-PillFloorPhase([bool]$inverse, [string]$phase) {
  if ($null -eq $script:S.mistFar -and $null -eq $script:S.mistNear -and $null -eq $script:S.mistAnchor) { return }
  $M = $script:MIST
  $set = Get-MistTextures $inverse $phase
  $mp = $set.mp
  if ($null -ne $script:S.mistAnchor) {
    $script:S.mistAnchor.Background = (New-RimCausticBrush $mp.rim ([double]$mp.rimOp))
  }
  if ($null -ne $script:S.mistFar -and $null -ne $set.far) {
    $script:S.mistFar.Background = (New-SmokeBrush $set.far ([double]$M.farTileW) ([double]$M.farH))
    $script:S.mistFar.Opacity = [double]$mp.farOp
  }
  if ($null -ne $script:S.mistNear -and $null -ne $set.near) {
    $script:S.mistNear.Background = (New-SmokeBrush $set.near ([double]$M.nearTileW) ([double]$M.nearH))
  }
  if ($null -ne $script:S.mistNearB -and $null -ne $set.nearB) {
    $script:S.mistNearB.Background = (New-SmokeBrush $set.nearB ([double]$M.nearBTileW) ([double]$M.nearBH))
  }
  if ($null -ne $script:S.mistFloor) {
    $fEase = New-Object System.Windows.Media.Animation.CubicEase
    $fEase.EasingMode = [System.Windows.Media.Animation.EasingMode]::EaseOut
    $fAnim = New-Object System.Windows.Media.Animation.DoubleAnimation
    $fAnim.From = 0.45; $fAnim.To = 1.0
    $fAnim.Duration = [TimeSpan]::FromMilliseconds(380)
    $fAnim.EasingFunction = $fEase
    $script:S.mistFloor.BeginAnimation([System.Windows.UIElement]::OpacityProperty, $fAnim)
  }
}

function New-PillFloor([bool]$inverse, [string]$phase) {
  # Bottom-pinned mist host spanning the full 170 DIP inner capsule cavity behind the typography.
  # Parent $root carries the true r=21 rounded RectangleGeometry clip, so the mist hugs the bottom
  # arc cleanly with zero inset gap and zero rectangular corner cutoff.
  $M = $script:MIST
  $floor = New-Object System.Windows.Controls.Grid
  $floor.Height = [double]$M.height
  $floor.HorizontalAlignment = [System.Windows.HorizontalAlignment]::Stretch
  $floor.VerticalAlignment = [System.Windows.VerticalAlignment]::Bottom
  $floor.ClipToBounds = $true
  $floor.IsHitTestVisible = $false

  $set = Get-MistTextures $inverse $phase
  $mp = $set.mp

  # Curved inner-rim caustic: soft light-scatter origin hugging the bottom lip, breathing gently
  # over 4.8s (twice the 2.4s edge-ring period) so it stays calm and grounded.
  $anchor = New-Object System.Windows.Controls.Border
  $anchor.Width = [double]$M.rimW; $anchor.Height = [double]$M.rimH
  $anchor.HorizontalAlignment = [System.Windows.HorizontalAlignment]::Center
  $anchor.VerticalAlignment = [System.Windows.VerticalAlignment]::Bottom
  $anchor.Background = (New-RimCausticBrush $mp.rim ([double]$mp.rimOp))
  $anchor.IsHitTestVisible = $false
  $rimEase = New-Object System.Windows.Media.Animation.SineEase
  $rimEase.EasingMode = [System.Windows.Media.Animation.EasingMode]::EaseInOut
  $rimAnim = New-Object System.Windows.Media.Animation.DoubleAnimation
  $rimAnim.From = 0.85; $rimAnim.To = 1.00
  $rimAnim.Duration = [TimeSpan]::FromMilliseconds(2400)
  [System.Windows.Media.Animation.Timeline]::SetDesiredFrameRate($rimAnim, 30)
  $rimAnim.AutoReverse = $true
  $rimAnim.RepeatBehavior = [System.Windows.Media.Animation.RepeatBehavior]::Forever
  $rimAnim.EasingFunction = $rimEase
  $anchor.BeginAnimation([System.Windows.UIElement]::OpacityProperty, $rimAnim)
  [void]$floor.Children.Add($anchor)

  # Clip-free Canvas host for oversized scrolling mist sheets: a Grid child wider than 170 DIP gets
  # an automatic WPF LayoutClip [0..170] that travels with TranslateTransform.X and cuts off the
  # right half as mist drifts left; Canvas arranges children at their full desired width (no
  # LayoutClip) while $scrollHost/$floor/$root perform stationary capsule-frame clipping.
  $scrollHost = New-Object System.Windows.Controls.Canvas
  $scrollHost.HorizontalAlignment = [System.Windows.HorizontalAlignment]::Stretch
  $scrollHost.VerticalAlignment = [System.Windows.VerticalAlignment]::Stretch
  $scrollHost.ClipToBounds = $true
  $scrollHost.IsHitTestVisible = $false
  [void]$floor.Children.Add($scrollHost)

  # Far layer: unbroken horizontally-equalized velvet bed (43s, 224 DIP tile) -- zero dead voids.
  $farLayer = New-SmokeLayer $set.far ([double]$M.farTileW) ([double]$M.farH) ([double]$M.width) ([double]$mp.farOp) ([double]$M.farSec) 0.0 0.0
  [void]$scrollHost.Children.Add($farLayer)

  # Counter-phased dual near-silk veils (19s and 29s coprime drift, opposite 11s sine breathing):
  # as veil A softly exhales, veil B inhales right through it so tendrils weave continuously.
  $nearLayer = New-SmokeLayer $set.near ([double]$M.nearTileW) ([double]$M.nearH) ([double]$M.width) ([double]$mp.nearOp) ([double]$M.nearSec) 0.55 9.5 0.46 ([double]$M.breathSec) 0.0
  [void]$scrollHost.Children.Add($nearLayer)

  $nearBLayer = New-SmokeLayer $set.nearB ([double]$M.nearBTileW) ([double]$M.nearBH) ([double]$M.width) ([double]$mp.nearBOp) ([double]$M.nearBSec) 0.45 12.5 0.46 ([double]$M.breathSec) ([double]$M.breathSec * 0.5)
  [void]$scrollHost.Children.Add($nearBLayer)

  # Long-shoulder cosine S-curve lateral feather (24% dissolve shoulder on each end) so wisps melt
  # gently into vapor at both curved capsule ends instead of snapping in or chopping off abruptly.
  $mask = New-Object System.Windows.Media.LinearGradientBrush
  $mask.StartPoint = New-Object System.Windows.Point -ArgumentList 0.0, 0.5
  $mask.EndPoint = New-Object System.Windows.Point -ArgumentList 1.0, 0.5
  foreach ($st in @(
      @{ o = 0.00; a = 0 },
      @{ o = 0.06; a = 28 },
      @{ o = 0.14; a = 132 },
      @{ o = 0.24; a = 255 },
      @{ o = 0.50; a = 255 },
      @{ o = 0.76; a = 255 },
      @{ o = 0.86; a = 132 },
      @{ o = 0.94; a = 28 },
      @{ o = 1.00; a = 0 }
    )) {
    $gs = New-Object System.Windows.Media.GradientStop
    $gs.Color = [System.Windows.Media.Color]::FromArgb([byte]$st.a, 0, 0, 0)
    $gs.Offset = [double]$st.o
    [void]$mask.GradientStops.Add($gs)
  }
  $mask.Freeze()
  $floor.OpacityMask = $mask

  # Smooth vapor emergence when the floor first mounts.
  $inEase = New-Object System.Windows.Media.Animation.CubicEase
  $inEase.EasingMode = [System.Windows.Media.Animation.EasingMode]::EaseOut
  $inAnim = New-Object System.Windows.Media.Animation.DoubleAnimation
  $inAnim.From = 0.0; $inAnim.To = 1.0
  $inAnim.Duration = [TimeSpan]::FromMilliseconds(480)
  $inAnim.EasingFunction = $inEase
  $floor.BeginAnimation([System.Windows.UIElement]::OpacityProperty, $inAnim)
  return @{ floor = $floor; anchor = $anchor; far = $farLayer; near = $nearLayer; nearB = $nearBLayer }
}

function Build-Pill($ph) {
  $style = [string]$script:S.pillStyle
  if ($style -eq '') { $style = 'orb' }
  $inverse = ($style -eq 'inverse')
  $border = New-Object System.Windows.Controls.Border
  $border.CornerRadius = New-Object System.Windows.CornerRadius -ArgumentList 18
  $border.MinHeight = 36
  # FIXED width. A fixed length keeps the silhouette stable -- constant shape, constant position of
  # everything inside it, no layout shift when the state word changes -- and the smoke sheet fills
  # the full inner cavity instead of dictating width.
  # 172 DIP: mark(18) + gap(9) + heading(~34) + gap(10) + longest state word(~78) + padding(26).
  # 160 squeezes the heading against the state word; do not go below 172.
  $border.Width = 172.0
  $bgT = $script:S.pillBg; if ($null -eq $bgT) { $bgT = @(11, 13, 16) }
  $bgBrush = New-Object System.Windows.Media.LinearGradientBrush
  $bgBrush.StartPoint = New-Object System.Windows.Point -ArgumentList 0.0, 0.0
  $bgBrush.EndPoint = New-Object System.Windows.Point -ArgumentList 0.0, 1.0
  $bg0 = New-Object System.Windows.Media.GradientStop
  $bg1 = New-Object System.Windows.Media.GradientStop
  if ($inverse) {
    $bgT = @(244, 246, 249)
    $bg0.Color = [System.Windows.Media.Color]::FromArgb([byte]252, 255, 255, 255); $bg0.Offset = 0.0
    $bg1.Color = [System.Windows.Media.Color]::FromArgb([byte]245, [byte]233, [byte]237, [byte]242); $bg1.Offset = 1.0
  } else {
    $bg0.Color = [System.Windows.Media.Color]::FromArgb([byte]248, [byte]$bgT[0], [byte]$bgT[1], [byte]$bgT[2]); $bg0.Offset = 0.0
    $bg1.Color = [System.Windows.Media.Color]::FromArgb([byte]236, [byte]$bgT[0], [byte]$bgT[1], [byte]$bgT[2]); $bg1.Offset = 1.0
  }
  [void]$bgBrush.GradientStops.Add($bg0); [void]$bgBrush.GradientStops.Add($bg1)
  $border.Background = $bgBrush
  # A vertical hairline (brighter on top) instead of a coloured stroke: coloured borders read as
  # a badge, light-on-glass reads as a surface. On paper the hairline turns dark for the same reason.
  $edge = New-Object System.Windows.Media.LinearGradientBrush
  $edge.StartPoint = New-Object System.Windows.Point -ArgumentList 0.0, 0.0
  $edge.EndPoint = New-Object System.Windows.Point -ArgumentList 0.0, 1.0
  $e0 = New-Object System.Windows.Media.GradientStop
  $e1 = New-Object System.Windows.Media.GradientStop
  if ($inverse) {
    $e0.Color = [System.Windows.Media.Color]::FromArgb([byte]44, 0, 0, 0); $e0.Offset = 0.0
    $e1.Color = [System.Windows.Media.Color]::FromArgb([byte]10, 0, 0, 0); $e1.Offset = 1.0
  } else {
    $e0.Color = [System.Windows.Media.Color]::FromArgb([byte]54, 255, 255, 255); $e0.Offset = 0.0
    $e1.Color = [System.Windows.Media.Color]::FromArgb([byte]10, 255, 255, 255); $e1.Offset = 1.0
  }
  [void]$edge.GradientStops.Add($e0); [void]$edge.GradientStops.Add($e1)
  $border.BorderBrush = $edge
  $border.BorderThickness = New-Object System.Windows.Thickness -ArgumentList 1.0
  # Border padding stays zero so $root spans the full 170x42 inner cavity and the floor mist can
  # embrace the curved r=21 bottom ends; the symmetric 13 DIP horizontal margin lives on $grid.
  $border.Padding = New-Object System.Windows.Thickness -ArgumentList 0
  # The bloom is the phase accent at low opacity, spread evenly (depth 0), so the capsule sits in its
  # own light instead of casting a grey office shadow.
  $glow = New-Object System.Windows.Media.Effects.DropShadowEffect
  if ($inverse) {
    $glow.Color = [System.Windows.Media.Color]::FromRgb(214, 220, 228)
    $glow.Opacity = 0.30
  } else {
    $glow.Color = [System.Windows.Media.Color]::FromRgb([byte]$ph.base[0], [byte]$ph.base[1], [byte]$ph.base[2])
    $glow.Opacity = 0.40
  }
  $glow.BlurRadius = 24
  $glow.ShadowDepth = 0
  $border.Effect = $glow
  $border.IsHitTestVisible = $false

  $grid = New-Object System.Windows.Controls.Grid
  $grid.Margin = New-Object System.Windows.Thickness -ArgumentList 13, 0, 13, 0
  $grid.VerticalAlignment = [System.Windows.VerticalAlignment]::Center
  # The state column STRETCHES and its text right-aligns inside it. The state word changes length
  # per phase (正在操控电脑 is 6 chars, 已停止 is 3), so left-aligning it would leave a different
  # right-hand gap per phase on a fixed-length shell. Stretching the column and right-aligning the
  # text pins the text's RIGHT edge to one constant x: the stopped capsule ends its wording exactly
  # where the acting one does, and the slack accumulates between the mark and the text instead.
  $grid.HorizontalAlignment = [System.Windows.HorizontalAlignment]::Stretch
  # Three columns: mark | DSH heading | state word. The mark and the heading keep FIXED positions
  # (same x as always); only the state word lives in the stretching column, right-aligned, so its
  # right edge stays at one constant x no matter how long the phase wording is. The gap between the
  # heading and the state word is elastic and absorbs the length difference.
  $c0 = New-Object System.Windows.Controls.ColumnDefinition
  $c0.Width = [System.Windows.GridLength]::Auto
  $c1 = New-Object System.Windows.Controls.ColumnDefinition
  $c1.Width = [System.Windows.GridLength]::Auto
  $c2 = New-Object System.Windows.Controls.ColumnDefinition
  # ::new() is the form that works here: the two-argument New-Object variant fails to convert the
  # enum parameter on this framework build (measured: internal_error, 无法转换 GridLength 参数 1).
  $c2.Width = [System.Windows.GridLength]::new(1.0, [System.Windows.GridUnitType]::Star)
  [void]$grid.ColumnDefinitions.Add($c0); [void]$grid.ColumnDefinitions.Add($c1); [void]$grid.ColumnDefinitions.Add($c2)

  # Both themes use the exact original 18 DIP whale and the same shell geometry.
  $orb = New-PillOrb $ph $inverse
  $orb.wrap.Margin = New-Object System.Windows.Thickness -ArgumentList 0, 0, 9, 0
  $indicator = $orb.wrap
  [System.Windows.Controls.Grid]::SetColumn($indicator, 0)
  [void]$grid.Children.Add($indicator)

  $stack = New-Object System.Windows.Controls.StackPanel
  $stack.Orientation = [System.Windows.Controls.Orientation]::Vertical
  $stack.VerticalAlignment = [System.Windows.VerticalAlignment]::Center
  # The HEADING ("DSH", bold) lives in its own fixed column, so its x never moves.
  $txt = New-Object System.Windows.Controls.TextBlock
  $txt.HorizontalAlignment = [System.Windows.HorizontalAlignment]::Left
  $txt.FontSize = 13.0
  $txt.FontFamily = New-Object System.Windows.Media.FontFamily -ArgumentList $script:S.chosenFont
  $fgT = $script:S.pillText; if ($null -eq $fgT) { $fgT = @(242, 245, 250) }
  if ($inverse) { $fgT = @(8, 9, 11) }
  $txt.Foreground = (New-Solid $fgT 1.0)
  $brandRun = New-Object System.Windows.Documents.Run -ArgumentList $script:TEXT.brand
  $brandRun.FontWeight = [System.Windows.FontWeights]::Bold
  [void]$txt.Inlines.Add($brandRun)
  # Column 1 is a vertical pair: the fixed heading on top, the (rare) second line under it. Both
  # keep their x because the column is Auto-sized and left-aligned.
  $stack = New-Object System.Windows.Controls.StackPanel
  $stack.Orientation = [System.Windows.Controls.Orientation]::Vertical
  $stack.VerticalAlignment = [System.Windows.VerticalAlignment]::Center
  [void]$stack.Children.Add($txt)
  # The STATE word lives in the stretching column, right-aligned: its right edge is the one
  # constant the person compares across phases (正在操控电脑 vs 已停止 differ by 3 chars, and on a
  # fixed-length shell that difference must show up in the middle gap, never in the right margin).
  $restTxt = New-Object System.Windows.Controls.TextBlock
  $restTxt.HorizontalAlignment = [System.Windows.HorizontalAlignment]::Right
  $restTxt.VerticalAlignment = [System.Windows.VerticalAlignment]::Center
  $restTxt.FontSize = 13.0
  $restTxt.FontFamily = New-Object System.Windows.Media.FontFamily -ArgumentList $script:S.chosenFont
  $restTxt.Foreground = (New-Solid $fgT 0.74)
  $restRun = New-Object System.Windows.Documents.Run -ArgumentList ''
  [void]$restTxt.Inlines.Add($restRun)
  [System.Windows.Controls.Grid]::SetColumn($restTxt, 2)
  [void]$grid.Children.Add($restTxt)
  $sub = New-Object System.Windows.Controls.TextBlock
  $sub.HorizontalAlignment = [System.Windows.HorizontalAlignment]::Left
  $sub.FontSize = 10.5
  $sub.FontFamily = New-Object System.Windows.Media.FontFamily -ArgumentList $script:S.chosenFont
  $sub.Foreground = if ($inverse) { New-Solid @(90, 96, 104) 0.70 } else { New-Solid @(214, 221, 230) 0.62 }
  $sub.Margin = New-Object System.Windows.Thickness -ArgumentList 0, 1, 0, 0
  $sub.Text = ''
  $sub.Visibility = [System.Windows.Visibility]::Collapsed
  [void]$stack.Children.Add($sub)
  [System.Windows.Controls.Grid]::SetColumn($stack, 1)
  [void]$grid.Children.Add($stack)

  # The smoke sits BEHIND the text grid inside the full inner cavity, clipped to the true r=17
  # capsule inner contour via RectangleGeometry so it hugs the curved bottom glass cleanly without
  # an inset shelf or hard corner box. Skipped completely when switched off so zero animations run.
  $root = New-Object System.Windows.Controls.Grid
  $mistHost = New-Object System.Windows.Controls.Grid
  $mistHost.ClipToBounds = $true
  $mistHost.IsHitTestVisible = $false
  $initClip = New-Object System.Windows.Media.RectangleGeometry -ArgumentList (New-Object System.Windows.Rect -ArgumentList 0.0, 0.0, 170.0, 34.0), 17.0, 17.0
  $initClip.Freeze()
  $mistHost.Clip = $initClip
  $mistHost.Add_SizeChanged({
    param($sender, $e)
    $rw = [double]$e.NewSize.Width
    $rh = [double]$e.NewSize.Height
    if ($rw -gt 0.0 -and $rh -gt 0.0) {
      $rr = [Math]::Min(17.0, $rh / 2.0)
      $cg = New-Object System.Windows.Media.RectangleGeometry -ArgumentList (New-Object System.Windows.Rect -ArgumentList 0.0, 0.0, $rw, $rh), $rr, $rr
      $cg.Freeze()
      $sender.Clip = $cg
    }
  })
  $mistParts = $null
  if ($script:S.mistOn) {
    $mistParts = New-PillFloor $inverse ([string]$script:S.phase)
    [void]$mistHost.Children.Add($mistParts.floor)
    [void]$root.Children.Add($mistHost)
  }
  [void]$root.Children.Add($grid)
  $border.Child = $root

  # Scale from slightly small and translucent: the island "opens" instead of popping in.
  $scale = New-Object System.Windows.Media.ScaleTransform -ArgumentList 0.90, 0.90
  $border.RenderTransform = $scale
  $border.RenderTransformOrigin = New-Object System.Windows.Point -ArgumentList 0.5, 0.5
  $border.Opacity = 0.0
  return @{
    border = $border; glow = $glow; text = $txt; sub = $sub; scale = $scale; brandRun = $brandRun; restRun = $restRun
    silkHeading = $stack; silkWord = $restTxt
    orb = if ($null -ne $orb) { $orb.wrap } else { $null }
    orbScale = if ($null -ne $orb) { $orb.scale } else { $null }
    mistAnchor = if ($null -ne $mistParts) { $mistParts.anchor } else { $null }
    mistFar = if ($null -ne $mistParts) { $mistParts.far } else { $null }
    mistNear = if ($null -ne $mistParts) { $mistParts.near } else { $null }
    mistNearB = if ($null -ne $mistParts) { $mistParts.nearB } else { $null }
    mistFloor = if ($null -ne $mistParts) { $mistParts.floor } else { $null }
  }
}

function Start-PillIntro {
  if ($null -eq $script:S.pill) { return }
  $dur = [TimeSpan]::FromMilliseconds(340)
  $ease = New-Object System.Windows.Media.Animation.BackEase
  $ease.EasingMode = [System.Windows.Media.Animation.EasingMode]::EaseOut
  $ease.Amplitude = 0.28
  $sx = New-Object System.Windows.Media.Animation.DoubleAnimation -ArgumentList 0.90, 1.0, $dur
  $sx.EasingFunction = $ease
  $sy = New-Object System.Windows.Media.Animation.DoubleAnimation -ArgumentList 0.90, 1.0, $dur
  $sy.EasingFunction = $ease
  $op = New-Object System.Windows.Media.Animation.DoubleAnimation -ArgumentList 0.0, 1.0, ([TimeSpan]::FromMilliseconds(180))
  if ($null -ne $script:S.pillScale) {
    $script:S.pillScale.BeginAnimation([System.Windows.Media.ScaleTransform]::ScaleXProperty, $sx)
    $script:S.pillScale.BeginAnimation([System.Windows.Media.ScaleTransform]::ScaleYProperty, $sy)
  }
  $script:S.pill.BeginAnimation([System.Windows.UIElement]::OpacityProperty, $op)
}

function Start-PillOrb([bool]$on) {
  # The whale is fixed in size. Only its tail control points move; reset any transform cleanly.
  $wrap = $script:S.pillOrb
  if ($null -eq $wrap) { return }
  $scale = $script:S.pillOrbScale
  if ($null -eq $scale) { return }
  if (-not $on) {
    try {
      $scale.BeginAnimation([System.Windows.Media.ScaleTransform]::ScaleXProperty, $null)
      $scale.BeginAnimation([System.Windows.Media.ScaleTransform]::ScaleYProperty, $null)
    } catch { }
  }
  $scale.ScaleX = 1.0; $scale.ScaleY = 1.0
}

function Stop-WhaleTide {
  if ($null -ne $script:S.tide) {
    try { $script:S.tide.Clear($false) } catch { Log ('tide cleanup: ' + $_.Exception.Message) }
    $script:S.tide = $null
  }
}

function Start-WhaleTide([bool]$closing) {
  Stop-WhaleTide
  if (-not $script:renderLoaded -or -not $script:S.ringOn -or $null -eq $script:S.ringHost) { return }
  if ($closing -and $CFG.stoppedMs -le 0) { return }
  try {
    if (-not [System.Windows.SystemParameters]::ClientAreaAnimation) { return }
    $script:S.tide = [WhaleTide]::new($script:S.ringHost, $script:S.ringDip, $closing, $CFG.stoppedMs)
    $script:S.tide.Start()
    $script:S.tideStarts += 1
  } catch {
    Log ('tide skipped: ' + $_.Exception.Message)
    Stop-WhaleTide
  }
}

function Clear-Canvas {
  Stop-Silk
  Stop-WhaleTide
  # Every call throws away the visual tree, so every call restarts the intro animation. Counting it
  # is what makes "one flash per action" measurable instead of a matter of opinion: a run that does
  # twenty actions must show layoutBuilds = 1, not 20.
  $script:S.layoutBuilds += 1
  if ($null -ne $script:ringOldTimer) { try { $script:ringOldTimer.Stop() } catch { } }
  $script:S.ringXfadeGen += 1
  if ($null -ne $script:S.canvas) { $script:S.canvas.Children.Clear() }
  $script:S.ring = @(); $script:S.bloom = @(); $script:S.ringHost = $null; $script:S.ringOld = $null; $script:S.ringImg = $null; $script:S.ringPhase = ''
  $script:S.pill = $null; $script:S.pillGlow = $null; $script:S.pillText = $null; $script:S.pillSub = $null
  $script:S.pillOrb = $null; $script:S.pillOrbScale = $null
  $script:S.mistAnchor = $null; $script:S.mistFar = $null; $script:S.mistNear = $null; $script:S.mistNearB = $null; $script:S.mistFloor = $null
  $script:S.pillScale = $null; $script:S.pillBrandRun = $null; $script:S.pillRestRun = $null
  $script:S.silkHeading = $null; $script:S.silkWord = $null
  $script:S.appliedAlpha = $null
}

$script:ringOldTimer = $null
function Clear-RingOldLayer {
  if ($null -ne $script:ringOldTimer) { try { $script:ringOldTimer.Stop() } catch { } }
  if ($null -ne $script:S.ringOld) {
    try { $script:S.ringOld.BeginAnimation([System.Windows.UIElement]::OpacityProperty, $null) } catch { }
    $script:S.ringOld.Opacity = 0.0
    $script:S.ringOld.Source = $null
    $script:S.ringOld.Visibility = [System.Windows.Visibility]::Collapsed
  }
}

function Schedule-RingOldCleanup {
  if ($null -ne $script:ringOldTimer) { try { $script:ringOldTimer.Stop() } catch { } }
  $t = New-Object System.Windows.Threading.DispatcherTimer
  $t.Interval = [TimeSpan]::FromMilliseconds(450)
  $t.Add_Tick({
    param($sender, $e)
    try { $sender.Stop() } catch { }
    if ($sender -eq $script:ringOldTimer) { Clear-RingOldLayer }
  })
  $t.Start()
  $script:ringOldTimer = $t
}

# Rebuilds the visual set for the current monitor geometry + phase. The Window object is never
# touched here, so the HWND (and hwndCreateCount) survives every phase change.
function Update-PhaseLook([bool]$instant = $false) {
  # Recolour the live tree for the current phase, WITHOUT rebuilding it.
  #
  # A phase change must not rebuild the tree: clearing the canvas replays the intro animation, so
  # the capsule turns red and then pops in again -- "the stopped state flashes twice". Phase only
  # needs new colours, so this crossfades the baked ring layers and smoothly animates the pill
  # bloom and inner mist in place while leaving geometry, layout and running animations alone.
  if ($null -eq $script:S.canvas) { return }
  $ph = $script:PH[$script:S.phase]
  if ($null -eq $ph) { return }
  $m = $script:S.monitorBounds
  if ($null -eq $m) { return }
  $sc = [double]$script:S.scale; if ($sc -le 0) { $sc = 1.0 }
  $W = [double]$m.w / $sc
  $H = [double]$m.h / $sc
  $T = [double]$CFG.ringPx / $sc
  $liveTransition = ([bool]$script:S.visible -and $null -ne $script:S.ringImg -and $null -ne $script:S.ringImg.Source -and $null -ne $script:S.ringOld)
  # Proposal A (Silk Crossfade): when the overlay is already visible on screen, transfer the old
  # baked ring into $ringOld (420 ms CubicEase Out) and fade the fresh phase ring into $ringImg
  # after a short stagger (40 ms into stopped so Brand Black clears before crimson rises, preventing
  # dark+red muddiness; 20 ms back into acting). When hidden (pre-show repaint), snap cleanly with
  # zero leftover red frame.
  if ($instant) { $liveTransition = $false }
  if ($script:S.ringOn -and $null -ne $script:S.ringImg) {
    $fresh = New-RingTexture $W $H $T $ph
    if ($null -ne $fresh) {
      $script:S.ringXfadeGen += 1
      if ($liveTransition) {
        $prevSrc = $script:S.ringImg.Source
        $prevOp = [double]$script:S.ringImg.Opacity
        if ($prevOp -lt 0.0) { $prevOp = 0.0 } elseif ($prevOp -gt 1.0) { $prevOp = 1.0 }
        $old = $script:S.ringOld
        $old.BeginAnimation([System.Windows.UIElement]::OpacityProperty, $null)
        $old.Source = $prevSrc
        $old.Opacity = $prevOp
        $old.Visibility = [System.Windows.Visibility]::Visible
        $outEase = New-Object System.Windows.Media.Animation.CubicEase
        $outEase.EasingMode = [System.Windows.Media.Animation.EasingMode]::EaseOut
        $outAnim = New-Object System.Windows.Media.Animation.DoubleAnimation
        $outAnim.From = $prevOp
        $outAnim.To = 0.0
        $outAnim.Duration = [TimeSpan]::FromMilliseconds(420)
        $outAnim.EasingFunction = $outEase
        [System.Windows.Media.Animation.Timeline]::SetDesiredFrameRate($outAnim, 60)
        $old.BeginAnimation([System.Windows.UIElement]::OpacityProperty, $outAnim)
        Schedule-RingOldCleanup

        $script:S.ringImg.BeginAnimation([System.Windows.UIElement]::OpacityProperty, $null)
        $script:S.ringImg.Source = $fresh
        $script:S.ringImg.Opacity = 0.0
        $inEase = New-Object System.Windows.Media.Animation.CubicEase
        $inEase.EasingMode = [System.Windows.Media.Animation.EasingMode]::EaseOut
        $inAnim = New-Object System.Windows.Media.Animation.DoubleAnimation
        $inAnim.From = 0.0
        $inAnim.To = 1.0
        $inAnim.Duration = [TimeSpan]::FromMilliseconds(380)
        $staggerMs = if ([string]$script:S.phase -eq 'stopped') { 40 } else { 20 }
        $inAnim.BeginTime = [TimeSpan]::FromMilliseconds($staggerMs)
        $inAnim.EasingFunction = $inEase
        [System.Windows.Media.Animation.Timeline]::SetDesiredFrameRate($inAnim, 60)
        $script:S.ringImg.BeginAnimation([System.Windows.UIElement]::OpacityProperty, $inAnim)
      } else {
        Clear-RingOldLayer
        $script:S.ringImg.BeginAnimation([System.Windows.UIElement]::OpacityProperty, $null)
        $script:S.ringImg.Source = $fresh
        $script:S.ringImg.Opacity = 1.0
      }
    }
  }
  $script:S.ringPhase = [string]$script:S.phase
  # The pill's bloom follows the phase smoothly via ColorAnimation + Opacity animation so a red
  # stopped capsule glides from silver into warm red instead of snapping on a single frame.
  if ($null -ne $script:S.pill) {
    $glow = $script:S.pill.Effect
    $attached = ($null -ne $glow)
    if (-not $attached) { $glow = $script:S.pillGlow }
    if ($glow -is [System.Windows.Media.Effects.DropShadowEffect]) {
      $inverse = ($script:S.pillStyle -eq 'inverse')
      $targetCol = if ($inverse) {
        if ([string]$script:S.phase -eq 'stopped') { [System.Windows.Media.Color]::FromRgb(235, 96, 100) }
        else { [System.Windows.Media.Color]::FromRgb(214, 220, 228) }
      } else {
        [System.Windows.Media.Color]::FromRgb([byte]$ph.base[0], [byte]$ph.base[1], [byte]$ph.base[2])
      }
      $targetOp = if ($inverse) { if ([string]$script:S.phase -eq 'stopped') { 0.28 } else { 0.30 } } else { 0.40 }
      $prevCol = $glow.Color
      $prevOp = [double]$glow.Opacity
      $fresh = New-Object System.Windows.Media.Effects.DropShadowEffect
      $fresh.BlurRadius = 24
      $fresh.ShadowDepth = 0
      if ($liveTransition -and $attached) {
        $fresh.Color = $prevCol
        $fresh.Opacity = $prevOp
        $script:S.pill.Effect = $fresh
        $bEase = New-Object System.Windows.Media.Animation.CubicEase
        $bEase.EasingMode = [System.Windows.Media.Animation.EasingMode]::EaseOut
        $cAnim = New-Object System.Windows.Media.Animation.ColorAnimation
        $cAnim.From = $prevCol
        $cAnim.To = $targetCol
        $cAnim.Duration = [TimeSpan]::FromMilliseconds(380)
        $cAnim.EasingFunction = $bEase
        $oAnim = New-Object System.Windows.Media.Animation.DoubleAnimation
        $oAnim.From = $prevOp
        $oAnim.To = $targetOp
        $oAnim.Duration = [TimeSpan]::FromMilliseconds(380)
        $oAnim.EasingFunction = $bEase
        $fresh.BeginAnimation([System.Windows.Media.Effects.DropShadowEffect]::ColorProperty, $cAnim)
        $fresh.BeginAnimation([System.Windows.Media.Effects.DropShadowEffect]::OpacityProperty, $oAnim)
      } else {
        $fresh.Color = $targetCol
        $fresh.Opacity = $targetOp
        if ($attached) { $script:S.pill.Effect = $fresh }
      }
      $script:S.pillGlow = $fresh
    }
  }
  # Recolour the inner-floor mist in place (acting silver <-> stopped warm-red) with cached frozen
  # brushes so the stopped state stays cohesive with zero visual-tree rebuild.
  if ($script:S.mistOn -and $script:S.pillOn) {
    Update-PillFloorPhase ($script:S.pillStyle -eq 'inverse') ([string]$script:S.phase)
  }
  # Keep appliedAlpha continuous across a live phase crossfade so Update-Pulse's slew limiter
  # glides the breath envelope smoothly instead of snapping to the new phase's `lo` on frame 0.
  if (-not $liveTransition) { $script:S.appliedAlpha = $null }
}

function Render-Layout {
  $m = $script:S.monitorBounds
  if ($null -eq $m) { return $false }
  $sc = [double]$script:S.scale
  if ($sc -le 0) { $sc = 1.0 }
  $W = [double]$m.w / $sc
  $H = [double]$m.h / $sc
  $T = [double]$CFG.ringPx / $sc
  # A repeated `show` for the same look must not rebuild the visual tree: Clear-Canvas would
  # restart every animation, which read as one hard flash per tool action. Reuse the live tree and
  # only refresh text/position; the tail and the edge breath keep their phase.
  #
  # The phase is deliberately NOT part of the key. Putting it there rebuilds the whole tree and
  # replays Start-PillIntro's 340 ms scale-and-fade on the way out: the colour turns red AND the
  # capsule pops in again, which is the "stopped flashes twice" report. A phase change is a RECOLOUR,
  # and Update-PhaseLook already does that in place.
  # The smoke flag IS part of the key: turning it on or off changes which children the tree has, so
  # it is a structural change and has to rebuild. It is a rare, deliberate act (a click on the plugin
  # page), not something that happens per action, so it does not reintroduce the per-action flash.
  $layoutKey = ([string]$script:S.pillStyle) + '|' + ([string]$script:S.lookVersion) + '|' + ([string]$script:S.mistOn) + '|' + ([string]$script:S.ringOn) + '|' + ([string]$script:S.pillOn) + '|' + ([string]$m.x) + ',' + ([string]$m.y) + ',' + ([string]$m.w) + ',' + ([string]$m.h) + '|' + ([string]([Math]::Round($sc, 3)))
  if ($script:S.built -and (-not $script:S.pillOn -or $null -ne $script:S.pill) -and (-not $script:S.ringOn -or $null -ne $script:S.ringImg) -and $script:S.layoutKey -eq $layoutKey) {
    if ($script:S.pillOn) {
      Update-PillText
      Position-Pill
    }
    return $true
  }
  $script:S.layoutKey = $layoutKey
  $script:S.dipW = $W
  $script:S.ringDip = $T
  $ph = $script:PH[$script:S.phase]
  if ($null -eq $ph) { $ph = $script:PH['acting'] }
  Clear-Canvas
  if ($script:S.ringOn) {
    $ring = Build-Ring $W $H $T $ph
    foreach ($b in $ring.bloom) { [void]$script:S.canvas.Children.Add($b) }
    foreach ($b in $ring.bars) { [void]$script:S.canvas.Children.Add($b) }
    $script:S.ring = $ring.bars.ToArray()
    $script:S.bloom = $ring.bloom.ToArray()
  } else {
    $script:S.ring = @()
    $script:S.bloom = @()
    $script:S.ringPhase = [string]$script:S.phase
  }
  if ($script:S.pillOn) {
    $p = Build-Pill $ph
    [void]$script:S.canvas.Children.Add($p.border)
    $script:S.pill = $p.border
    $script:S.pillGlow = $p.glow
    $script:S.pillText = $p.text
    $script:S.pillSub = $p.sub
    $script:S.pillOrb = $p.orb
    $script:S.pillOrbScale = $p.orbScale
    $script:S.mistAnchor = $p.mistAnchor
    $script:S.mistFar = $p.mistFar
    $script:S.mistNear = $p.mistNear
    $script:S.mistNearB = $p.mistNearB
    $script:S.mistFloor = $p.mistFloor
    $script:S.pillScale = $p.scale
    $script:S.pillBrandRun = $p.brandRun
    $script:S.pillRestRun = $p.restRun
    $script:S.silkHeading = $p.silkHeading; $script:S.silkWord = $p.silkWord
  } else {
    $script:S.pillX = 0; $script:S.pillY = 0; $script:S.pillW = 0; $script:S.pillH = 0
    $script:S.pillDipX = 0.0; $script:S.pillDipY = 0.0; $script:S.pillDipW = 0.0
  }
  if ($script:S.pillOn) {
    Update-PillText
    Start-PillOrb ($script:S.phase -eq 'acting' -and $script:S.pillStyle -eq 'orb')
  }
  return $true
}

# Optional material animation: only the authoritative bridge selects owners and targets.
# No animation is awaited by the input path, and an invalid/disabled cue leaves the old pill intact.
function Stop-Silk {
  if ($null -ne $script:S.silk) {
    try { $script:S.silk.Dispose() } catch { Log ('silk cleanup: ' + $_.Exception.Message) }
    $script:S.silk = $null
  }
}

function Sync-SilkPhase([string]$phase, [bool]$emergency) {
  if ($null -eq $script:S.silk) { return }
  if ($phase -eq 'hidden' -or $emergency) { Stop-Silk; return }
  try { $script:S.silk.SetGlobal(($phase -eq 'stopped'), $false) } catch { Stop-Silk }
}

function Silk-Rect($a) {
  if ($null -eq $a) { return [System.Windows.Rect]::Empty }
  $w = ArgOf $a 'w'; if ($null -eq $w) { $w = ArgOf $a 'width' }
  $h = ArgOf $a 'h'; if ($null -eq $h) { $h = ArgOf $a 'height' }
  $x = ArgOf $a 'x'; $y = ArgOf $a 'y'
  try {
    if ($null -eq $x -or $null -eq $y -or $null -eq $w -or $null -eq $h -or
      [double]$w -le 0 -or [double]$h -le 0) { return [System.Windows.Rect]::Empty }
    return [System.Windows.Rect]::new([double]$x,[double]$y,[double]$w,[double]$h)
  } catch { return [System.Windows.Rect]::Empty }
}

function Cmd-Silk($A) {
  $epoch = [long]-1
  try { $epoch = [long](ArgOf $A 'epoch') } catch { }
  $state = StrArg $A 'state' ''
  $owner = StrArg $A 'owner' ''
  $adopt = ($state -eq 'engaged' -and (BoolArg $A 'forcedStatic' $false))
  $handoffDeadline = [long]0
  try { $handoffDeadline = [long](ArgOf $A 'returnDeadline') } catch { }
  $nativeReturn = ($state -eq 'returned' -and (BoolArg $A 'visible' $false) -and
    [long](ArgOf $A 'returnRevision') -gt 0)
  $expiredReturn = $nativeReturn -and $handoffDeadline -le [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
  $noMotion = (BoolArg $A 'reducedMotion' $false) -or -not [System.Windows.SystemParameters]::ClientAreaAnimation
  # Acknowledges a native visible shell for the exact already-rendered endpoint.
  # This private visual message does not start a new epoch or claim an owner.
  if ($state -eq 'landed-visible') {
    if ($epoch -lt 0 -or $epoch -ne $script:S.silkEpoch -or $null -eq $script:S.silk -or $noMotion -or
        -not $script:S.visible -or -not $script:S.pillOn -or $owner.Length -eq 0 -or $owner.Length -gt 128) {
      return @{ accepted = $false; landAfterMs = 0 }
    }
    try {
      $target = Silk-Rect (ArgOf $A 'target')
      $bounds = Silk-Rect (ArgOf $A 'bounds')
      $hwnd = [long](ArgOf $A 'targetHwnd')
      if ($target.IsEmpty -or $bounds.IsEmpty -or $hwnd -le 0) { return @{ accepted = $false; landAfterMs = 0 } }
      $confirmed = $script:S.silk.ConfirmLand($epoch,$owner,$hwnd,$target,$bounds)
      return @{ accepted = [bool]$confirmed; phase = $script:S.silk.Phase; landAfterMs = 0 }
    } catch { return @{ accepted = $false; landAfterMs = 0 } }
  }
  # A proven normal native clear of an unseen deferred shell may retire only
  # the current in-flight material. This is not a return token or a new owner.
  if ($state -eq 'short-completed') {
    $oldEpoch = [long]-1
    $deadline = [long]0
    try { $oldEpoch=[long](ArgOf $A 'fromEpoch'); $deadline=[long](ArgOf $A 'shortDeadline') } catch { }
    if ($oldEpoch -lt 0 -or $oldEpoch -ne $script:S.silkEpoch -or $epoch -le $oldEpoch -or
        $epoch -gt 9007199254740991 -or $null -eq $script:S.silk) { return @{ accepted=$false; landAfterMs=0 } }
    $script:S.silkEpoch = $epoch
    try {
      $target=Silk-Rect (ArgOf $A 'target'); $bounds=Silk-Rect (ArgOf $A 'bounds')
      $hwnd=[long](ArgOf $A 'targetHwnd')
      $now=[DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
      if ($deadline -gt $now -and $deadline -le $now+300 -and -not $noMotion -and
          $script:S.visible -and $script:S.pillOn -and $owner.Length -gt 0 -and $owner.Length -le 128 -and
          -not $target.IsEmpty -and -not $bounds.IsEmpty -and $hwnd -gt 0 -and
          $script:S.silk.ShortComplete($oldEpoch,$owner,$hwnd,$target,$bounds)) {
        return @{ accepted=$true; phase=$script:S.silk.Phase; landAfterMs=0 }
      }
    } catch { }
    Stop-Silk
    return @{ accepted=$false; landAfterMs=0 }
  }
  if ($epoch -le $script:S.silkEpoch -or $epoch -lt 0 -or $epoch -gt 9007199254740991) {
    return @{ accepted = $false; stale = $true; landAfterMs = 0 }
  }
  $script:S.silkEpoch = $epoch
  if (($state -in @('idle','cancelled')) -and $null -ne $script:S.silk -and $script:S.visible -and
    -not (BoolArg $A 'reducedMotion' $false) -and [System.Windows.SystemParameters]::ClientAreaAnimation) {
    try { $script:S.silk.CancelSmooth() } catch { Stop-Silk }
    return @{ accepted = $false; landAfterMs = 0 }
  }
  if ($state -eq 'idle' -or $state -eq 'cancelled' -or -not $script:silkLoaded -or
    -not $script:S.visible -or -not $script:S.pillOn -or $null -eq $script:S.pillOrb -or
    $script:S.pillStyle -notin @('orb','inverse') -or $script:S.textOverride -ne '' -or
    $expiredReturn -or ($noMotion -and -not $adopt)) {
    Stop-Silk
    return @{ accepted = $false; landAfterMs = 0 }
  }
  try {
    if ($state -eq 'standby') {
      if ($script:S.phase -ne 'acting') { Stop-Silk; return @{ accepted = $false; landAfterMs = 0 } }
      if ($null -eq $script:S.silk) {
        Position-Pill
        $top = [System.Windows.Rect]::new($script:S.pillX,$script:S.pillY,$script:S.pillW,$script:S.pillH)
        $monitors = New-Object 'System.Collections.Generic.List[System.Windows.Rect]'
        foreach ($m in (Refresh-Screens)) { $r=$m.bounds; [void]$monitors.Add([System.Windows.Rect]::new($r.x,$r.y,$r.w,$r.h)) }
        $script:S.silk = [YupingSilk.Director]::new($script:S.canvas,$script:S.pill,$script:S.pillOrb,$script:S.silkHeading,
          $script:S.silkWord,$script:S.mistFloor,$top,$monitors.ToArray(),[double]$script:S.scale,($script:S.pillStyle -eq 'inverse'))
      }
      $fontArg = StrArg $A 'brandSignatureFont' ''
      if ($fontArg -in @('gabriola','palatino-italic','minimal-sans','segoe-script')) { $script:S.brandSignatureFont = $fontArg }
      $script:S.silk.SetBrandSignatureFont([string]$script:S.brandSignatureFont)
      $script:S.silk.SetBrandSignature(([bool]$script:S.showBrandSignature),$noMotion)
      $script:S.silk.SetFadeMode(([string]$script:S.takeoverMotion) -ne 'droplet')
      $null = $script:S.silk.Update('standby','native-window',$epoch,[long]0,[System.Windows.Rect]::Empty,[System.Windows.Rect]::Empty,$noMotion,$true,[long]0)
      Stop-WhaleTide
      Sync-SilkPhase ([string]$script:S.phase) $false
      return @{ accepted = $false; phase = $script:S.silk.Phase; landAfterMs = 0 }
    }
    $target = Silk-Rect (ArgOf $A 'target')
    $bounds = Silk-Rect (ArgOf $A 'bounds')
    $hwnd = [long](ArgOf $A 'targetHwnd')
    if ($target.IsEmpty -or $hwnd -le 0 -or $owner.Length -eq 0 -or $owner.Length -gt 128 -or
      ($state -eq 'engaged' -and $script:S.phase -ne 'acting') -or $state -notin @('engaged','returned')) { Stop-Silk; return @{ accepted = $false; landAfterMs = 0 } }
    if ($null -eq $script:S.silk) {
      if (($state -ne 'engaged' -or $script:S.phase -ne 'acting') -and -not $nativeReturn) { return @{ accepted = $false; landAfterMs = 0 } }
      Position-Pill
      $top = [System.Windows.Rect]::new($script:S.pillX,$script:S.pillY,$script:S.pillW,$script:S.pillH)
      $monitors = New-Object 'System.Collections.Generic.List[System.Windows.Rect]'
      foreach ($m in (Refresh-Screens)) { $r=$m.bounds; [void]$monitors.Add([System.Windows.Rect]::new($r.x,$r.y,$r.w,$r.h)) }
      $script:S.silk = [YupingSilk.Director]::new($script:S.canvas,$script:S.pill,$script:S.pillOrb,$script:S.silkHeading,
        $script:S.silkWord,$script:S.mistFloor,$top,$monitors.ToArray(),[double]$script:S.scale,($script:S.pillStyle -eq 'inverse'))
    }
    $motionArg = StrArg $A 'takeoverMotion' ''
    if ($motionArg -eq 'fade' -or $motionArg -eq 'droplet') { $script:S.takeoverMotion = $motionArg }
    $fontArg = StrArg $A 'brandSignatureFont' ''
    if ($fontArg -in @('gabriola','palatino-italic','minimal-sans','segoe-script')) { $script:S.brandSignatureFont = $fontArg }
    $script:S.silk.SetBrandSignatureFont([string]$script:S.brandSignatureFont)
    $script:S.silk.SetBrandSignature(([bool]$script:S.showBrandSignature),$noMotion)
    $script:S.silk.SetFadeMode(([string]$script:S.takeoverMotion) -ne 'droplet')
    $accepted = $script:S.silk.Update($state,$owner,$epoch,$hwnd,$target,$bounds,$noMotion,($adopt -or $nativeReturn),$handoffDeadline)
    if ($accepted) { Stop-WhaleTide }
    Sync-SilkPhase ([string]$script:S.phase) $false
    if ($state -eq 'returned' -and $accepted -and $script:S.phase -eq 'stopped') { Schedule-StoppedHide }
    return @{ accepted = [bool]$accepted; phase = $script:S.silk.Phase; landAfterMs = $(if ($accepted -and $state -eq 'engaged') { if ($script:S.takeoverMotion -eq 'droplet') { 1350 } else { 260 } } else { 0 }) }
  } catch { Log ('silk command skipped: ' + $_.Exception.Message); Stop-Silk; return @{ accepted = $false; landAfterMs = 0 } }
}

function Cmd-SilkStatus($A) {
  return @{
    epoch = $script:S.silkEpoch
    phase = $(if ($null -eq $script:S.silk) { 'idle' } else { $script:S.silk.Phase })
    settled = ($null -eq $script:S.silk -or $script:S.silk.Settled)
  }
}

function CurrentPillText {
  if (-not [string]::IsNullOrEmpty([string]$script:S.textOverride)) { return [string]$script:S.textOverride }
  $t = $script:PILL[$script:S.phase]
  if ($null -eq $t) { return '' }
  return [string]$t
}

function Update-PillText {
  if ($null -eq $script:S.pillText) { return }
  # The visual is two runs with a gap, no separator dot: "DSH  正在操控电脑". The API string keeps the
  # middle dot so callers and probes still read one unambiguous sentence.
  $override = [string]$script:S.textOverride
  if ($override -ne '') {
    $script:S.pillBrandRun.Text = ''
    $script:S.pillRestRun.Text = $override
  } else {
    $script:S.pillBrandRun.Text = $script:TEXT.brand
    $word = if ($script:S.phase -eq 'acting') { $script:TEXT.acting } elseif ($script:S.phase -eq 'stopped') { $script:TEXT.stopped } else { '' }
    $script:S.pillRestRun.Text = if ($word -ne '') { '  ' + $word } else { '' }
  }
  $sub = [string]$script:S.subtext
  if ($sub.Length -gt 120) { $sub = $sub.Substring(0, 120) }
  $script:S.pillSub.Text = $sub
  # Single line is the product: progress lives in the plugin panel, not on the capsule. Every style
  # is 44 DIP, so a second line is not a per-style capability -- it exists only for an explicit
  # textOverride, which is how a caller puts a longer message on the capsule.
  $showSub = $sub.Length -gt 0 -and $script:S.textOverride -ne ''
  if ($showSub) { $script:S.pillSub.Visibility = [System.Windows.Visibility]::Visible }
  else { $script:S.pillSub.Visibility = [System.Windows.Visibility]::Collapsed }
  Position-Pill
}

# Horizontally centred, pillTopPx physical pixels below the top of THAT monitor.
function Position-Pill {
  if ($null -eq $script:S.pill -or $null -eq $script:S.canvas) { return }
  $inf = New-Object System.Windows.Size -ArgumentList ([double]::PositiveInfinity), ([double]::PositiveInfinity)
  $script:S.pill.Measure($inf)
  $dw = [double]$script:S.pill.DesiredSize.Width
  $dh = [double]$script:S.pill.DesiredSize.Height
  if ($dw -le 0 -or [double]::IsNaN($dw)) { return }
  $sc = [double]$script:S.scale
  if ($sc -le 0) { $sc = 1.0 }
  $topDip = [double]$CFG.pillTopPx / $sc
  $leftDip = (([double]$script:S.dipW - $dw) / 2.0)
  if ($leftDip -lt 0) { $leftDip = 0.0 }
  [System.Windows.Controls.Canvas]::SetLeft($script:S.pill, [Math]::Round($leftDip, 2))
  [System.Windows.Controls.Canvas]::SetTop($script:S.pill, [Math]::Round($topDip, 2))
  $script:S.pillDipX = [Math]::Round($leftDip, 2)
  $script:S.pillDipY = [Math]::Round($topDip, 2)
  $script:S.pillDipW = [Math]::Round($dw, 2)
  $mb = $script:S.monitorBounds
  if ($null -ne $mb) {
    $script:S.pillX = [int]([double]$mb.x + $leftDip * $sc)
    $script:S.pillY = [int]([double]$mb.y + $topDip * $sc)
    $script:S.pillW = [int][Math]::Ceiling($dw * $sc)
    $script:S.pillH = [int][Math]::Ceiling($dh * $sc)
  }
}

# ---------------------------------------------------------------- extended styles
$EX_NEEDED = 0x00000020 -bor 0x00080000 -bor 0x00000080 -bor 0x08000000   # TRANSPARENT|LAYERED|TOOLWINDOW|NOACTIVATE

function Apply-ExStyles([IntPtr]$h) {
  if (-not $script:nativeLoaded) { return [int64]0 }
  if ($h -eq [IntPtr]::Zero) { return [int64]0 }
  try {
    $cur = [int64]([IndNative]::GetExStyle($h)) -band 0xFFFFFFFFL
    $want = ($cur -bor [int64]$EX_NEEDED -bor [int64]0x8) -band 0xFFFFFFFFL   # TOPMOST is what we asked for too
    [void][IndNative]::SetExStyle($h, [int]$want)
    [void][IndNative]::ForceFrame($h)
    $final = [int64]([IndNative]::GetExStyle($h)) -band 0xFFFFFFFFL
    $script:S.exStyles = $final
    $missing = @()
    foreach ($bit in @(0x20L, 0x80000L, 0x80L, 0x8000000L)) {
      if (([int64]$final -band $bit) -ne $bit) { $missing += (ExHex $bit) }
    }
    if ($missing.Count -gt 0) {
      Log ('exStyles still missing ' + ([string]::Join(',', $missing)) + ' -- retrying')
      [void][IndNative]::SetExStyle($h, [int]$want)
      [void][IndNative]::ForceFrame($h)
      $final = [int64]([IndNative]::GetExStyle($h)) -band 0xFFFFFFFFL
      $script:S.exStyles = $final
    }
    return $final
  } catch {
    Log ('Apply-ExStyles threw: ' + $_.Exception.Message)
    return [int64]0
  }
}

# ---------------------------------------------------------------- window lifecycle
# WPF can hand out a different HWND between SourceInitialized and the end of the first Show (it
# recreates the source when AllowsTransparency is involved), and styles applied to a discarded HWND
# do nothing at all. So the live handle is re-read before every command and the extended styles are
# re-applied whenever the handle moved or a bit went missing.
function Sync-Hwnd {
  if ($null -eq $script:S.win) { return [IntPtr]::Zero }
  try {
    $helper = New-Object System.Windows.Interop.WindowInteropHelper -ArgumentList $script:S.win
    $h = $helper.Handle
    if ($h -eq [IntPtr]::Zero) { return [IntPtr]::Zero }
    $cur = [Int64]$h
    if ($cur -ne [Int64]$script:S.hwnd) {
      Log ('hwnd changed ' + [Int64]$script:S.hwnd + ' -> ' + $cur + ' (applying styles to the live handle)')
      $script:S.hwndChanges += 1
      if ([Int64]$script:S.hwnd -ne 0) { $script:S.hwndSeen += @([Int64]$script:S.hwnd) }
      $script:S.hwndSeen += @($cur)
      $script:S.hwnd = $cur
      $script:S.exStyles = 0
      Apply-ExStyles $h | Out-Null
      # A recreated HWND starts capturable again. Re-assert the remembered preference so the
      # replacement window never becomes visible without it (and never flashes if shown).
      if ([int]$CFG.captureExclude -eq 1) { [void](Set-CaptureExclusion $cur) }
    } else {
      # keep the bits honest: a stray SetWindowLong from WPF layout would be repaired here
      $live = [int64]([IndNative]::GetExStyle($h)) -band 0xFFFFFFFFL
      if (([int64]$live -band [int64]$EX_NEEDED) -ne [int64]$EX_NEEDED) {
        Log ('exStyles drifted to ' + (ExHex $live) + ' -- re-applying')
        Apply-ExStyles $h | Out-Null
      } else {
        $script:S.exStyles = $live
      }
    }
    return $h
  } catch {
    Log ('Sync-Hwnd threw: ' + $_.Exception.Message)
    return [IntPtr]::Zero
  }
}

function Set-CaptureExclusion([Int64]$hwnd) {
  if ([int]$CFG.captureExclude -ne 1) { return [uint32]0 }
  if ($hwnd -eq 0 -or -not $script:nativeLoaded) { return [uint32]0 }
  # WDA_EXCLUDEFROMCAPTURE only exists from Windows 10 2004 (build 19041); on an older build the
  # same value would behave as WDA_MONITOR and leave a black hole in the screenshot. Refuse it
  # and report 0: the overlay simply stays capturable (no capture-time hiding).
  if ([Environment]::OSVersion.Version.Build -lt 19041) {
    Log ('capture exclusion unavailable: Windows build ' + [Environment]::OSVersion.Version.Build + ' < 19041')
    $script:S.captureAffinity = [uint32]0
    return [uint32]0
  }
  try {
    $current = [uint32]0
    if ([IndNative]::GetWindowDisplayAffinity([IntPtr]$hwnd, [ref]$current) -and $current -eq [uint32]0x11) {
      $script:S.captureAffinity = [uint32]0x11
      return [uint32]0x11
    }
    $ok = [IndNative]::SetWindowDisplayAffinity([IntPtr]$hwnd, [uint32]0x11)
    $err = [Runtime.InteropServices.Marshal]::GetLastWin32Error()
    if (-not $ok) {
      Log ('capture exclusion failed hwnd=' + $hwnd + ' win32=' + $err + '; the overlay stays capturable')
      $script:S.captureAffinity = [uint32]0
      return [uint32]0
    }
    $script:S.captureAffinity = [uint32]0x11
    Log ('capture exclusion on hwnd=' + $hwnd + ' (WDA_EXCLUDEFROMCAPTURE)')
    return [uint32]0x11
  } catch {
    Log ('capture exclusion threw: ' + $_.Exception.Message)
    $script:S.captureAffinity = [uint32]0
    return [uint32]0
  }
}

function Clear-CaptureExclusion([Int64]$hwnd) {
  $script:S.captureAffinity = [uint32]0
  if ($hwnd -eq 0 -or -not $script:nativeLoaded) { return [uint32]0 }
  try {
    $current = [uint32]0
    if ([IndNative]::GetWindowDisplayAffinity([IntPtr]$hwnd, [ref]$current) -and $current -eq [uint32]0) {
      # Already capturable: an unnecessary affinity write on a visible window would make DWM
      # recompose it for no reason.
      return [uint32]0
    }
    $ok = [IndNative]::SetWindowDisplayAffinity([IntPtr]$hwnd, [uint32]0)
    if ($ok) {
      Log ('capture exclusion cleared hwnd=' + $hwnd)
      return [uint32]0
    }
    # The clear failed: report what the window is still carrying instead of claiming "off" while
    # the compositor keeps omitting it.
    $err = [Runtime.InteropServices.Marshal]::GetLastWin32Error()
    $current = [uint32]0
    [void][IndNative]::GetWindowDisplayAffinity([IntPtr]$hwnd, [ref]$current)
    $script:S.captureAffinity = $current
    Log ('capture exclusion clear failed hwnd=' + $hwnd + ' win32=' + $err + ' affinity=' + $current)
  } catch {
    Log ('capture exclusion clear threw: ' + $_.Exception.Message)
  }
  return [uint32]$script:S.captureAffinity
}

function Apply-CaptureExclusion([bool]$enabled) {
  # The requested value has to outlive the HWND: a later rebuild/re-show starts from this CFG, not
  # from the env default that the process was spawned with.
  $CFG.captureExclude = if ($enabled) { 1 } else { 0 }
  if ($enabled) { return Set-CaptureExclusion ([Int64]$script:S.hwnd) }
  return Clear-CaptureExclusion ([Int64]$script:S.hwnd)
}

# Remember the requested value before anything is drawn. Show-Overlay reads CFG.captureExclude when
# it creates the HWND (SourceInitialized) and before Show(); passing the preference only afterwards
# would let the first frame appear capturable and then flip affinity, which makes the whole overlay
# blink on the physical monitor (0.10.3 regression).
# show/beat/phase only sync this preference; the affinity is applied once by Prepare-OverlayForShow
# before Show() and by Cmd-CaptureExclude for explicit setting changes. Re-applying it on every beat
# or phase is a visible-window WDA write: environments that strip display affinity from windows
# (some remote-desktop / DLP agents do this periodically) would then make the overlay blink on every
# beat. Keep live commands free of affinity writes.
function Sync-CapturePreference([bool]$enabled) {
  $CFG.captureExclude = if ($enabled) { 1 } else { 0 }
}

# Apply the remembered exclusion to the live HWND *before* the window is made visible. Creating the
# handle via EnsureHandle makes WPF run SourceInitialized (styles + affinity on the yet-unshown
# window), so the very first composed frame already carries WDA_EXCLUDEFROMCAPTURE.
function Prepare-OverlayForShow {
  $win = Ensure-Window
  if ($null -eq $win) { return }
  try {
    $helper = New-Object System.Windows.Interop.WindowInteropHelper -ArgumentList $win
    $h = $helper.EnsureHandle()
    if ($h -ne [IntPtr]::Zero) {
      $script:S.hwnd = [Int64]$h
      Apply-ExStyles $h | Out-Null
    }
  } catch {
    Log ('Prepare-OverlayForShow threw: ' + $_.Exception.Message)
  }
  if ([int]$CFG.captureExclude -eq 1) {
    # Set on the not-yet-shown HWND. SourceInitialized already tried; this covers the case where
    # that ran before the preference was known (warm-up) or the HWND was recreated by WPF.
    [void](Set-CaptureExclusion ([Int64]$script:S.hwnd))
  } else {
    [void](Clear-CaptureExclusion ([Int64]$script:S.hwnd))
  }
}

function Ensure-Window {
  if ($null -ne $script:S.win) { return $script:S.win }
  if ($script:S.chosenFont -eq '') { Choose-Font | Out-Null }
  $win = New-Object System.Windows.Window
  $win.Title = $script:TITLE
  $win.WindowStyle = [System.Windows.WindowStyle]::None
  $win.AllowsTransparency = $true
  $win.Background = (New-Object System.Windows.Media.SolidColorBrush -ArgumentList ([System.Windows.Media.Color]::FromArgb(0, 0, 0, 0)))
  $win.ResizeMode = [System.Windows.ResizeMode]::NoResize
  $win.ShowInTaskbar = $false
  $win.ShowActivated = $false
  $win.Topmost = $true
  $win.WindowState = [System.Windows.WindowState]::Normal
  $win.Focusable = $false
  $win.SizeToContent = [System.Windows.SizeToContent]::Manual
  $win.SnapsToDevicePixels = $true
  $win.UseLayoutRounding = $true
  $win.IsHitTestVisible = $false
  $canvas = New-Object System.Windows.Controls.Canvas
  $canvas.Background = (New-Object System.Windows.Media.SolidColorBrush -ArgumentList ([System.Windows.Media.Color]::FromArgb(0, 0, 0, 0)))
  $canvas.IsHitTestVisible = $false
  $win.Content = $canvas
  $script:S.canvas = $canvas
  $script:S.win = $win
  $script:S.built = $true
  # extended styles the moment the HWND exists, before the surface is first painted
  $win.Add_SourceInitialized({
    try {
      $helper = New-Object System.Windows.Interop.WindowInteropHelper -ArgumentList $script:S.win
      $h = $helper.Handle
      if ($h -ne [IntPtr]::Zero) {
        $script:S.hwnd = [Int64]$h
        $script:S.hwndCreateCount += 1
        Apply-ExStyles $h | Out-Null
        # Set the capture guard as soon as the top-level HWND exists, before the first paint can be
        # composited. If this call is refused the overlay simply stays capturable and logs it.
        Set-CaptureExclusion ([Int64]$h) | Out-Null
        Log ('hwnd ' + [Int64]$script:S.hwnd + ' created, exStyles ' + (ExHex $script:S.exStyles))
      }
    } catch { Log ('SourceInitialized failed: ' + $_.Exception.Message) }
  })
  return $win
}

function Move-To-Monitor($m) {
  $win = $script:S.win
  if ($script:S.hwnd -ne 0 -and $script:nativeLoaded) {
    [void][IndNative]::MoveWindowPhysical([IntPtr]$script:S.hwnd, [int]$m.bounds.x, [int]$m.bounds.y, [int]$m.bounds.w, [int]$m.bounds.h)
    $ds = (Get-DeviceScale)
    if ($ds -gt 0 -and [Math]::Abs($ds - [double]$script:S.scale) / [double]$script:S.scale -gt 0.002) {
      $script:S.scale = $ds
      Render-Layout | Out-Null
    }
    return
  }
  $sc = [double]$script:S.scale
  if ($sc -le 0) { $sc = 1.0 }
  # Pre-HWND initial DIP seed before the first Show() creates the underlying Win32 window.
  $win.Width = [double]$m.bounds.w / $sc
  $win.Height = [double]$m.bounds.h / $sc
  $win.Left = [double]$m.bounds.x / $sc
  $win.Top = [double]$m.bounds.y / $sc
}

# The window must land on the monitor to the physical pixel regardless of mixed DPI or negative
# secondary-monitor coordinates. Drive Win32 SetWindowPos directly in physical pixels and verify
# GetWindowRect + WPF TransformToDevice scale until both geometry and ring bitmap match 1:1.
function Fit-To-Monitor($m, [int]$maxPasses) {
  $win = $script:S.win
  if ($null -eq $win -or $null -eq $m) { return }
  $target = $m.bounds
  for ($pass = 1; $pass -le $maxPasses; $pass++) {
    try { $win.UpdateLayout() } catch { }
    $r = Get-WindowRect
    if ($null -eq $r) { return }
    $script:S.fitPasses = $pass
    $dw = [int]$target.w - [int]$r.w
    $dh = [int]$target.h - [int]$r.h
    $dx = [int]$target.x - [int]$r.x
    $dy = [int]$target.y - [int]$r.y
    $script:S.fitDelta = [ordered]@{ w = $dw; h = $dh; x = $dx; y = $dy }
    $sc = [double]$script:S.scale
    $ds = (Get-DeviceScale)
    $obs = if ($ds -gt 0) { $ds } elseif ([double]$win.ActualWidth -gt 1) { [double]$r.w / [double]$win.ActualWidth } elseif ([double]$win.Width -gt 1) { [double]$r.w / [double]$win.Width } else { $sc }
    $scaleChanged = ($obs -gt 0.05 -and [Math]::Abs($obs - $sc) / [Math]::Max(0.1, $sc) -gt 0.002)
    if ($scaleChanged) {
      $script:S.scale = $obs
      Render-Layout | Out-Null
    }
    if (-not $scaleChanged -and [Math]::Abs($dw) -le 1 -and [Math]::Abs($dh) -le 1 -and [Math]::Abs($dx) -le 1 -and [Math]::Abs($dy) -le 1) {
      $script:S.fitConverged = $true
      return
    }
    $script:S.fitConverged = $false
    Move-To-Monitor $m
  }
}

function Show-Overlay($m) {
  $win = Ensure-Window
  $script:S.monitorBounds = $m.bounds
  $script:S.monitorIndex = [int]$m.index
  $script:S.dpi = [int]$m.dpi
  # WPF's own device scale wins over the DPI APIs (measured: TransformToDevice is the number the
  # layout really uses); fall back to dpi/96 only before the first layout pass exists.
  $ds = (Get-DeviceScale)
  if ($ds -gt 0) { $script:S.scale = $ds } else { $script:S.scale = ([double]$m.dpi / 96.0) }
  Render-Layout | Out-Null
  # The tree is reused across a stop, and Hide-Overlay leaves the last baked palette on the ring:
  # a `show` that resumes with phase=acting would otherwise light a red ring under a running capsule
  # until the next phase command. Repaint before the window is shown, so no frame flashes the old colour.
  if ($script:S.phase -ne 'hidden' -and $script:S.ringPhase -ne [string]$script:S.phase) { Update-PhaseLook }
  Move-To-Monitor $m
  if (-not $script:S.visible) {
    # Create the HWND and apply the capture affinity BEFORE Show(). Setting affinity on an
    # already-visible window makes DWM recompose it, which reads as a blink on the physical
    # monitor; applying it to a not-yet-shown window has no such frame. The official animator
    # does the same: CreateHandle, then SetWindowDisplayAffinity, then present.
    Prepare-OverlayForShow
    if ($null -ne $script:S.canvas) {
      $script:S.canvas.BeginAnimation([System.Windows.UIElement]::OpacityProperty, $null)
      $script:S.canvas.Opacity = 0.0
    }
    $win.Show()      # ShowActivated=false, so this never takes the foreground
    $script:S.visible = $true
    if ($null -ne $script:S.canvas) {
      $showEase = New-Object System.Windows.Media.Animation.CubicEase
      $showEase.EasingMode = [System.Windows.Media.Animation.EasingMode]::EaseOut
      $showAnim = New-Object System.Windows.Media.Animation.DoubleAnimation
      $showAnim.From = 0.0
      $showAnim.To = 1.0
      $showAnim.Duration = [TimeSpan]::FromMilliseconds(180)
      $showAnim.EasingFunction = $showEase
      $script:S.canvas.BeginAnimation([System.Windows.UIElement]::OpacityProperty, $showAnim)
    }
    # Safety net only: Prepare-OverlayForShow and SourceInitialized normally already set this
    # before the first paint. Re-check in case WPF recreated the HWND during Show().
    if ($script:S.hwnd -ne 0 -and $script:S.captureAffinity -ne [uint32]0x11) {
      Set-CaptureExclusion $script:S.hwnd | Out-Null
    }
  }
  Sync-Hwnd | Out-Null
  Fit-To-Monitor $m 3
  Sync-Hwnd | Out-Null
  Update-Pulse ([Diagnostics.Stopwatch]::GetTimestamp()) | Out-Null
  return [IntPtr]$script:S.hwnd
}

function Hide-Overlay([string]$why) {
  Stop-Silk
  Stop-WhaleTide
  Cancel-SoftHide $true
  Clear-RingOldLayer
  $script:S.appliedAlpha = $null
  if ($null -eq $script:S.win) {
    $script:S.visible = $false
    $script:S.phase = 'hidden'
    Stop-RenderLoop
    return
  }
  try { $script:S.win.Hide() } catch { Log ('hide threw: ' + $_.Exception.Message) }
  if ($null -ne $script:S.canvas) {
    try { $script:S.canvas.BeginAnimation([System.Windows.UIElement]::OpacityProperty, $null) } catch { }
    $script:S.canvas.Opacity = 1.0
  }
  if ($null -ne $script:S.pillScale) {
    try {
      $script:S.pillScale.BeginAnimation([System.Windows.Media.ScaleTransform]::ScaleXProperty, $null)
      $script:S.pillScale.BeginAnimation([System.Windows.Media.ScaleTransform]::ScaleYProperty, $null)
    } catch { }
    $script:S.pillScale.ScaleX = 1.0
    $script:S.pillScale.ScaleY = 1.0
  }
  $script:S.visible = $false
  $script:S.phase = 'hidden'
  Stop-RenderLoop
  Log ('overlay hidden (' + $why + ')')
}

# ---------------------------------------------------------------- render loop / pulse
# Only ever called when DSH_INDICATOR_RENDER_HOOK=1: framesRendered counts pulse updates
# actually pushed, from the timer or the render event, whichever is driving.
function On-Frame {
  Pump-Inbox
  Tick-Pulse
}

function Start-RenderLoop {
  if ($script:S.renderOn) { return }
  # The pulse is driven by a dispatcher timer. That is the loop: every tick pushes new values into
  # the visual tree, which is what makes WPF composite a new frame.
  if ($null -eq $script:pulseTimer) {
    $t = New-Object System.Windows.Threading.DispatcherTimer
    $t.Interval = [TimeSpan]::FromMilliseconds([double]$CFG.renderMs)
    $t.Add_Tick({ Pump-Inbox; Tick-Pulse })
    $t.Start()
    $script:pulseTimer = $t
    $script:S.timers += $t
  }
  # Subscribing to WPF's render event is only an OBSERVER, and an expensive one: it forces
  # full-surface compositing (measured ~55 Hz on a 2560x1600 layered surface) even when few
  # updates are pushed. Off by default, on for diagnostics.
  if ($script:renderLoaded -and [int]$CFG.renderHook -eq 1) {
    try {
      [IndWpf]::StartRendering([System.Action]{ On-Frame })
    } catch {
      Log ('render subscription failed: ' + $_.Exception.Message)
    }
  }
  $script:S.renderOn = $true
}

function Stop-RenderLoop {
  if ($script:renderLoaded) { try { [IndWpf]::StopRendering() } catch { } }
  if ($null -ne $script:pulseTimer) { try { $script:pulseTimer.Stop() } catch { } }
  $script:S.renderOn = $false
}

$script:pulseTimer = $null

function Update-Pulse([Int64]$now) {
  $ph = $script:PH[$script:S.phase]
  $script:S.lastPulseMsWall = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
  if ($null -eq $ph) { return $false }
  $period = [double]$ph.periodMs
  if ($period -le 0) { $period = 2400.0 }
  $elapsed = [double](($now - $script:S.phaseStartTick) / 10000.0)
  $frac = ($elapsed % $period) / $period
  # Smoothstep instead of raw cosine: the breath eases in and out at both ends, so the edge light
  # settles for a beat instead of reversing abruptly. Phase is preserved across repeated `show`s,
  # so a tool action never restarts the breath.
  $wave = 0.5 - 0.5 * [Math]::Cos($frac * 2.0 * [Math]::PI)
  $wave = $wave * $wave * (3.0 - 2.0 * $wave)
  $alpha = [double]$ph.lo + ([double]$ph.hi - [double]$ph.lo) * $wave
  if ($alpha -lt 0.0) { $alpha = 0.0 } elseif ($alpha -gt 1.0) { $alpha = 1.0 }
  # Phase changes reset phaseStartTick, which snaps the fresh phase's alpha to its `lo` — the
  # running ring could be at 1.0 the instant before, so the switch to stopped DIMMED the whole edge
  # 28% in one frame and then the red climbed back: the "running dies, then stopped appears"
  # disconnect. This slew limiter moves alpha toward the freshly computed target at a bounded rate
  # (full 0..1 sweep in ~150 ms at a 33 ms tick) instead of jumping, so the colour AND the breath
  # level both glide across the phase boundary. Steady-state breathing is untouched: the target
  # moves slowly enough that the limiter never clips it.
  if ($script:S.appliedAlpha -ne $null) {
    $prev = [double]$script:S.appliedAlpha
    $step = 0.08
    if ($alpha -gt $prev + $step) { $alpha = $prev + $step }
    elseif ($alpha -lt $prev - $step) { $alpha = $prev - $step }
  }
  $script:S.appliedAlpha = $alpha
  foreach ($b in $script:S.ring) { if ($null -ne $b) { $b.Opacity = $alpha } }
  $bloomAlpha = $alpha * 0.72
  foreach ($b in $script:S.bloom) { if ($null -ne $b) { $b.Opacity = $bloomAlpha } }
  return $true
}

# One pulse tick, from whatever source raised it. framesRendered counts ticks where a visual update
# was actually pushed; composition frames are not counted here.
function Tick-Pulse {
  if ($script:S.closing -or -not $script:S.visible) { return }
  $now = [Diagnostics.Stopwatch]::GetTimestamp()
  $sinceMs = [double]$CFG.renderMs + 1
  if ($script:S.lastPulseStamp -ne 0) { $sinceMs = ($now - $script:S.lastPulseStamp) / 10000.0 }
  if ($sinceMs -lt [double]$CFG.renderMs) { return }
  $script:S.lastPulseStamp = $now
  $script:S.framesRendered += 1
  [void](Update-Pulse $now)
  if ($null -ne $script:S.silk) { try { $script:S.silk.Refresh() } catch { Stop-Silk } }
}

# ---------------------------------------------------------------- timers
# NOTE: this .NET Framework build's DispatcherTimer exposes only Dispatcher/IsEnabled/Interval/Tag
# (measured) -- there is no Priority setter, so stdin latency is covered by draining the inbox in
# every render frame as well as on this timer.
function New-ServerTimer([double]$ms, $body) {
  $t = New-Object System.Windows.Threading.DispatcherTimer
  $t.Interval = [TimeSpan]::FromMilliseconds($ms)
  $t.Add_Tick($body)
  $t.Start()
  $script:S.timers += $t
  return $t
}

# ---------------------------------------------------------------- phase
$script:stoppedTimer = $null
$script:hideFadeTimer = $null

function Cancel-SoftHide([bool]$instant = $false) {
  if ($null -ne $script:stoppedTimer) { try { $script:stoppedTimer.Stop() } catch { } }
  if ($null -ne $script:hideFadeTimer) { try { $script:hideFadeTimer.Stop() } catch { } }
  $script:S.hideFadeGen += 1
  $wasHiding = [bool]$script:S.hiding
  $script:S.hiding = $false
  if (-not $wasHiding) { return }
  if ($instant -or -not $script:S.visible) {
    if ($null -ne $script:S.canvas) {
      try { $script:S.canvas.BeginAnimation([System.Windows.UIElement]::OpacityProperty, $null) } catch { }
      $script:S.canvas.Opacity = 1.0
    }
    if ($null -ne $script:S.pillScale) {
      try {
        $script:S.pillScale.BeginAnimation([System.Windows.Media.ScaleTransform]::ScaleXProperty, $null)
        $script:S.pillScale.BeginAnimation([System.Windows.Media.ScaleTransform]::ScaleYProperty, $null)
      } catch { }
      $script:S.pillScale.ScaleX = 1.0
      $script:S.pillScale.ScaleY = 1.0
    }
    return
  }
  $recEase = New-Object System.Windows.Media.Animation.CubicEase
  $recEase.EasingMode = [System.Windows.Media.Animation.EasingMode]::EaseOut
  if ($null -ne $script:S.canvas) {
    $curOp = [double]$script:S.canvas.Opacity
    $opAnim = New-Object System.Windows.Media.Animation.DoubleAnimation
    $opAnim.From = $curOp
    $opAnim.To = 1.0
    $opAnim.Duration = [TimeSpan]::FromMilliseconds(180)
    $opAnim.EasingFunction = $recEase
    $script:S.canvas.BeginAnimation([System.Windows.UIElement]::OpacityProperty, $opAnim)
  }
  if ($null -ne $script:S.pillScale) {
    $curSx = [double]$script:S.pillScale.ScaleX
    $curSy = [double]$script:S.pillScale.ScaleY
    $sxAnim = New-Object System.Windows.Media.Animation.DoubleAnimation
    $sxAnim.From = $curSx; $sxAnim.To = 1.0
    $sxAnim.Duration = [TimeSpan]::FromMilliseconds(200)
    $sxAnim.EasingFunction = $recEase
    $syAnim = New-Object System.Windows.Media.Animation.DoubleAnimation
    $syAnim.From = $curSy; $syAnim.To = 1.0
    $syAnim.Duration = [TimeSpan]::FromMilliseconds(200)
    $syAnim.EasingFunction = $recEase
    $script:S.pillScale.BeginAnimation([System.Windows.Media.ScaleTransform]::ScaleXProperty, $sxAnim)
    $script:S.pillScale.BeginAnimation([System.Windows.Media.ScaleTransform]::ScaleYProperty, $syAnim)
  }
}

function Start-SoftHide([string]$why) {
  if (-not $script:S.visible -or $null -eq $script:S.canvas) {
    Hide-Overlay $why
    return
  }
  if ($null -ne $script:hideFadeTimer) { try { $script:hideFadeTimer.Stop() } catch { } }
  $script:S.hiding = $true
  $script:S.hideFadeGen += 1
  $ease = New-Object System.Windows.Media.Animation.CubicEase
  $ease.EasingMode = [System.Windows.Media.Animation.EasingMode]::EaseOut
  $dur = [TimeSpan]::FromMilliseconds(360)
  $curOp = [double]$script:S.canvas.Opacity
  $fade = New-Object System.Windows.Media.Animation.DoubleAnimation
  $fade.From = $curOp
  $fade.To = 0.0
  $fade.Duration = $dur
  $fade.EasingFunction = $ease
  [System.Windows.Media.Animation.Timeline]::SetDesiredFrameRate($fade, 60)
  $script:S.canvas.BeginAnimation([System.Windows.UIElement]::OpacityProperty, $fade)
  if ($null -ne $script:S.pillScale) {
    $curSx = [double]$script:S.pillScale.ScaleX
    $curSy = [double]$script:S.pillScale.ScaleY
    $sx = New-Object System.Windows.Media.Animation.DoubleAnimation
    $sx.From = $curSx; $sx.To = 0.96; $sx.Duration = $dur; $sx.EasingFunction = $ease
    $sy = New-Object System.Windows.Media.Animation.DoubleAnimation
    $sy.From = $curSy; $sy.To = 0.96; $sy.Duration = $dur; $sy.EasingFunction = $ease
    [System.Windows.Media.Animation.Timeline]::SetDesiredFrameRate($sx, 60)
    [System.Windows.Media.Animation.Timeline]::SetDesiredFrameRate($sy, 60)
    $script:S.pillScale.BeginAnimation([System.Windows.Media.ScaleTransform]::ScaleXProperty, $sx)
    $script:S.pillScale.BeginAnimation([System.Windows.Media.ScaleTransform]::ScaleYProperty, $sy)
  }
  $ht = New-Object System.Windows.Threading.DispatcherTimer
  $ht.Interval = [TimeSpan]::FromMilliseconds(375)
  $ht.Add_Tick({
    param($sender, $e)
    try { $sender.Stop() } catch { }
    if ($sender -eq $script:hideFadeTimer -and $script:S.hiding -and $script:S.phase -eq 'stopped') { Hide-Overlay 'stopped auto-hide' }
  })
  $ht.Start()
  $script:hideFadeTimer = $ht
}

function Schedule-StoppedHide {
  if ($null -ne $script:stoppedTimer) { try { $script:stoppedTimer.Stop() } catch { } }
  if ([int]$CFG.stoppedMs -le 0) {
    if ($script:S.phase -eq 'stopped') { Hide-Overlay 'stopped auto-hide' }
    return
  }
  $t = New-Object System.Windows.Threading.DispatcherTimer
  $visualMs = [double]$CFG.stoppedMs
  if ($null -ne $script:S.silk -and $script:S.silk.IsInReturn) {
    $visualMs += $script:S.silk.RemainingMs
  }
  $t.Interval = [TimeSpan]::FromMilliseconds($visualMs)
  $t.Add_Tick({
    param($sender, $e)
    try { $sender.Stop() } catch { }
    if ($sender -eq $script:stoppedTimer -and $script:S.phase -eq 'stopped') { Start-SoftHide 'stopped auto-hide' }
  })
  $t.Start()
  $script:stoppedTimer = $t
}

function Set-PhaseInPlace([string]$phase, [bool]$emergency = $false) {
  if (-not $script:PH.ContainsKey($phase)) { Err 'bad_phase' ('unknown phase ' + (OneLine $phase)) }
  $changed = ([string]$script:S.phase -ne [string]$phase)
  $script:S.phase = $phase
  if ($changed -or -not $script:S.visible) { $script:S.phaseStartTick = [Diagnostics.Stopwatch]::GetTimestamp() }
  # A phase change is a RECOLOUR, not a rebuild. Calling Render-Layout here cleared the canvas and
  # replayed the intro animation, so the stopped state both turned red and popped in again.
  if ($changed -or $emergency) {
    Stop-WhaleTide
    if ($script:S.built) { Update-PhaseLook $emergency }
  }
  Update-PillText
  Sync-SilkPhase $phase $emergency
  if (-not $script:S.visible) { $script:S.appliedAlpha = $null }
  Update-Pulse ([Diagnostics.Stopwatch]::GetTimestamp()) | Out-Null
}

# ---------------------------------------------------------------- commands
function Screen-Json($m) {
  return [ordered]@{
    index   = [int]$m.index
    device  = [string]$m.device
    bounds  = $m.bounds
    work    = $m.work
    primary = [bool]$m.primary
    dpi     = [int]$m.dpi
  }
}

function Cmd-Ping($A) {
  $screens = Refresh-Screens
  $list = New-Object System.Collections.Generic.List[object]
  foreach ($m in $screens) { [void]$list.Add((Screen-Json $m)) }
  $u = [System.Windows.Forms.SystemInformation]::VirtualScreen
  $physW = 0; $physH = 0
  if ($script:nativeLoaded) { $physW = [IndNative]::PhysWidth; $physH = [IndNative]::PhysHeight }
  return [ordered]@{
    psVersion     = $PSVersionTable.PSVersion.ToString()
    workerPid     = [int]$PID
    apartment     = [string]([Threading.Thread]::CurrentThread.GetApartmentState())
    dpiAware      = [int]$script:dpiMode
    screenCount   = ([array]$screens).Count
    screens       = $list.ToArray()
    virtualScreen = [ordered]@{ x = [int]$u.X; y = [int]$u.Y; w = [int]$u.Width; h = [int]$u.Height }
    systemMetrics = [ordered]@{ w = [int]$physW; h = [int]$physH }
    ringPx        = [int]$CFG.ringPx
    defaults      = [ordered]@{ idleHideMs = [int]$CFG.idleMs; pulseMs = [int]$CFG.pulseMs; renderMs = [int]$CFG.renderMs; stoppedMs = [int]$CFG.stoppedMs; pumpMs = [int]$CFG.pumpMs; renderHook = [int]$CFG.renderHook }
    startupMs     = (NowMs)
    loadMs        = [double]$script:loadMs
    nativeLoaded  = [bool]$script:nativeLoaded
    wpfHelper     = [bool]$script:renderLoaded
    tide          = $(if ($null -eq $script:S.tide) { 'idle' } else { $script:S.tide.Phase })
    tideStarts    = $script:S.tideStarts
    silkLoaded    = [bool]$script:silkLoaded
    motionAllowed = [System.Windows.SystemParameters]::ClientAreaAnimation
    visible       = $script:S.visible
    captureExcluded = [bool]($script:S.captureAffinity -eq [uint32]0x11)
    captureAffinity = [uint32]$script:S.captureAffinity
    chosenFont    = [string]$script:S.chosenFont
    phases        = @('acting', 'stopped', 'hidden')
  }
}

function Rect-From-Args($A) {
  $b = ArgOf $A 'bounds'
  if ($null -eq $b) { return $null }
  $d = Dict $b
  if (-not ($d -is [System.Collections.IDictionary])) { Err 'bad_args' 'bounds must be an object {x,y,w,h}' }
  $x = IntArg $d 'x' 0
  $y = IntArg $d 'y' 0
  $w = IntArg $d 'w' 0
  $h = IntArg $d 'h' 0
  if ($w -le 0 -or $h -le 0) { Err 'bad_args' ('bounds needs positive w/h, got w=' + $w + ' h=' + $h) }
  return [ordered]@{ x = $x; y = $y; w = $w; h = $h }
}

function Get-Fg {
  if (-not $script:nativeLoaded) { return [Int64]0 }
  return [Int64]([IndNative]::GetForegroundWindow())
}

function Cmd-Show($A) {
  $t0 = [Diagnostics.Stopwatch]::GetTimestamp()
  Refresh-Screens | Out-Null
  $rect = Resolve-TargetRect $A $true
  $script:S.idleHideMs = IntArg $A 'idleHideMs' ([int]$CFG.idleMs)
  $phase = (StrArg $A 'phase' 'acting')
  if (-not $script:PH.ContainsKey($phase)) { Err 'bad_phase' ('unknown phase ' + (OneLine $phase)) }
  $pick = Pick-Monitor $rect
  $m = $pick.monitor
  if ($null -eq $m) { Err 'no_screen' 'monitor pick returned nothing' }
  $script:S.textOverride = (StrArg $A 'text' '')
  $script:S.subtext = (StrArg $A 'subtext' '')
  # The panel's persisted choice arrives on every show, so a renderer respawn (which starts from
  # the env default) is brought back to it before the first frame is captured.
  $wantCapture = BoolArg $A 'captureExclude' ([int]$CFG.captureExclude -eq 1)
  $script:S.mode = (StrArg $A 'mode' 'background')
  Sync-CapturePreference $wantCapture
  Cancel-SoftHide ($phase -eq 'hidden')
  $fgBefore = (Get-Fg)
  $hwndBefore = [Int64]$script:S.hwnd
  $prevPhase = [string]$script:S.phase
  $opening = -not $script:S.visible
  $phaseChanged = ($phase -ne $prevPhase) -or (-not $script:S.visible)
  if ($phaseChanged) { Stop-WhaleTide }
  $script:S.phase = $phase
  if ($phaseChanged) { $script:S.phaseStartTick = [Diagnostics.Stopwatch]::GetTimestamp() }
  Show-Overlay $m | Out-Null
  Sync-SilkPhase $phase $false
  if ($opening -and $phase -eq 'acting') {
    Start-PillIntro
    Start-WhaleTide $false
  }
  if ($phaseChanged -and $phase -eq 'stopped') { Start-WhaleTide $true }
  if ($phase -eq 'stopped') { Schedule-StoppedHide }
  if ($phase -eq 'hidden') { Hide-Overlay 'show asked for phase hidden' }
  Start-RenderLoop
  Sync-Hwnd | Out-Null
  $fgAfter = (Get-Fg)
  return [ordered]@{
    visible           = [bool]$script:S.visible
    hwnd              = [Int64]$script:S.hwnd
    monitor           = [ordered]@{ index = [int]$m.index; bounds = $m.bounds; dpi = [int]$m.dpi; device = [string]$m.device }
    monitorPicked     = [int]$m.index
    pickReason        = [string]$pick.reason
    straddle          = [bool]$pick.straddle
    monitorsTouched   = [int]$pick.monitorsTouched
    requestedBounds   = $rect
    windowRect        = (Get-WindowRect)
    topmost           = (Ex-Has $script:S.exStyles 0x8)
    activateAttempted = $false
    foregroundBefore  = $fgBefore
    foregroundAfter   = $fgAfter
    foregroundMoved   = ($fgBefore -ne $fgAfter)
    reusedHwnd        = ($hwndBefore -ne 0 -and $hwndBefore -eq [Int64]$script:S.hwnd)
    phase             = [string]$script:S.phase
    prevPhase         = $prevPhase
    style             = [string]$script:S.pillStyle
    text              = (CurrentPillText)
    dpi               = [int]$script:S.dpi
    scale             = [Math]::Round([double]$script:S.scale, 4)
    ringDip           = [Math]::Round([double]$script:S.ringDip, 2)
    deviceScale       = [Math]::Round((Get-DeviceScale), 4)
    fitPasses         = [int]$script:S.fitPasses
    fitConverged      = [bool]$script:S.fitConverged
    fitDelta          = $script:S.fitDelta
    hwndChanges       = [Int64]$script:S.hwndChanges
    pillRect          = (Get-PillRect)
    idleHideMs        = [int]$script:S.idleHideMs
    captureExcluded   = [bool]($script:S.captureAffinity -eq [uint32]0x11)
    captureAffinity   = [uint32]$script:S.captureAffinity
    hwndCreateCount   = [Int64]$script:S.hwndCreateCount
    # Same counter beat/phase report: without it here, "did this show rebuild the tree?" is
    # unanswerable and a flash regression on the first command would be invisible.
    layoutBuilds      = [Int64]$script:S.layoutBuilds
    ms                = (Elapsed $t0)
  }
}

function Cmd-CaptureExclude($A) {
  $t0 = [Diagnostics.Stopwatch]::GetTimestamp()
  Sync-Hwnd | Out-Null
  $enabled = BoolArg $A 'enabled' ([int]$CFG.captureExclude -eq 1)
  $affinity = Apply-CaptureExclusion $enabled
  return [ordered]@{
    enabled         = [bool]$enabled
    hwnd            = [Int64]$script:S.hwnd
    captureExcluded = [bool]($affinity -eq [uint32]0x11)
    captureAffinity = [uint32]$affinity
    ms              = (Elapsed $t0)
  }
}

function Cmd-Beat($A) {
  $opening = -not $script:S.visible
  $t0 = [Diagnostics.Stopwatch]::GetTimestamp()
  Sync-Hwnd | Out-Null
  $wantCapture = BoolArg $A 'captureExclude' ([int]$CFG.captureExclude -eq 1)
  Sync-CapturePreference $wantCapture
  $hwndBefore = [Int64]$script:S.hwnd
  if (-not $script:S.built -or $null -eq $script:S.monitorBounds) {
    # nothing to re-assert yet: pick targetHwnd monitor or primary so a heartbeat is always seen
    $rect = Resolve-TargetRect $A $true
    $pick = Pick-Monitor $rect
    Show-Overlay $pick.monitor | Out-Null
    Start-RenderLoop
  } else {
    $trect = Resolve-TargetRect $A $false
    if ($null -ne $trect) {
      $pick = Pick-Monitor $trect
      if ($null -ne $pick.monitor -and [int]$pick.monitor.index -ne [int]$script:S.monitorIndex) {
        Show-Overlay $pick.monitor | Out-Null
      }
    }
  }
  $tx = ArgOf $A 'text'
  if ($null -ne $tx) { $script:S.textOverride = [string]$tx }
  $sb = ArgOf $A 'subtext'
  if ($null -ne $sb) { $script:S.subtext = [string]$sb }
  $md = ArgOf $A 'mode'
  if ($null -ne $md) { $script:S.mode = [string]$md }
  Cancel-SoftHide $false
  # A beat has to leave the capsule genuinely ON SCREEN, not merely "text updated".
  #
  # Show-Overlay sets $script:S.visible = $true but leaves the phase at 'hidden', so a gate on
  # $script:S.visible alone never runs: the window is never Show()n and the text is written into an
  # invisible tree. Any caller that sends a bare `beat` to a process which has never shown anything
  # hits this: the message is composed and never drawn.
  if ($script:S.phase -eq 'stopped') {
    Set-PhaseInPlace 'acting'
  } else {
    # Covers both "never shown" (phase hidden) and "hidden after an auto-hide".
    if (-not $script:S.visible -or $script:S.phase -eq 'hidden') {
      if (-not $script:S.visible) {
        Prepare-OverlayForShow
        try { $script:S.win.Show() } catch { }
        $script:S.visible = $true
      }
      Set-PhaseInPlace 'acting'
      Start-RenderLoop
    }
    Update-PillText
  }
  if ($opening) { Start-PillIntro; Start-WhaleTide $false }
  Sync-SilkPhase 'acting' $false
  $script:S.stats.beats += 1
  return [ordered]@{
    visible         = [bool]$script:S.visible
    hwnd            = [Int64]$script:S.hwnd
    reusedHwnd      = ($hwndBefore -ne 0 -and $hwndBefore -eq [Int64]$script:S.hwnd)
    hwndCreateCount = [Int64]$script:S.hwndCreateCount
    phase           = [string]$script:S.phase
    text            = (CurrentPillText)
    subtext         = [string]$script:S.subtext
    framesRendered  = [Int64]$script:S.framesRendered
    # The intro replay is a rebuild, so this is the number that answers "does it flash per action".
    layoutBuilds    = [Int64]$script:S.layoutBuilds
    captureExcluded = [bool]($script:S.captureAffinity -eq [uint32]0x11)
    captureAffinity = [uint32]$script:S.captureAffinity
    ms              = (Elapsed $t0)
  }
}

function Cmd-Phase($A) {
  $t0 = [Diagnostics.Stopwatch]::GetTimestamp()
  Sync-Hwnd | Out-Null
  $phase = (StrArg $A 'phase' '')
  if ([string]::IsNullOrEmpty($phase)) { Err 'bad_args' 'phase requires a phase name' }
  if (-not $script:PH.ContainsKey($phase)) { Err 'bad_phase' ('unknown phase ' + (OneLine $phase)) }
  $wantCapture = BoolArg $A 'captureExclude' ([int]$CFG.captureExclude -eq 1)
  Sync-CapturePreference $wantCapture
  if ($null -ne (ArgOf $A 'text')) { $script:S.textOverride = [string](ArgOf $A 'text') }
  else { $script:S.textOverride = '' }   # a phase change shows the phase's own wording
  $sb = ArgOf $A 'subtext'
  if ($null -ne $sb) { $script:S.subtext = [string]$sb }
  $md = ArgOf $A 'mode'
  if ($null -ne $md) { $script:S.mode = [string]$md }
  $hwndBefore = [Int64]$script:S.hwnd
  $wasVisible = [bool]$script:S.visible
  $autoHide = $null
  if ($phase -eq 'stopped') { $autoHide = [int]$CFG.stoppedMs }
  if ($phase -eq 'hidden') {
    Hide-Overlay 'phase hidden'
  } else {
    Cancel-SoftHide $false
    if ($null -eq $script:S.monitorBounds) {
      # never shown in this process: pick targetHwnd monitor or primary
      $rect = Resolve-TargetRect $A $true
      $pick = Pick-Monitor $rect
      Show-Overlay $pick.monitor | Out-Null
    } elseif (-not $wasVisible) {
      $mm = [ordered]@{ index = [int]$script:S.monitorIndex; bounds = $script:S.monitorBounds; dpi = [int]$script:S.dpi }
      Show-Overlay $mm | Out-Null
    }
    $emergency = ($phase -eq 'stopped' -and (BoolArg $A 'emergency' $false))
    $changed = $script:S.phase -ne $phase
    Set-PhaseInPlace $phase $emergency
    if (-not $wasVisible -and $phase -eq 'acting') { Start-PillIntro; Start-WhaleTide $false }
    if ($changed -and $phase -eq 'stopped' -and -not $emergency) { Start-WhaleTide $true }
    if ($phase -eq 'stopped') { Schedule-StoppedHide }
    Start-RenderLoop
  }
  return [ordered]@{
    visible         = [bool]$script:S.visible
    hwnd            = [Int64]$script:S.hwnd
    reusedHwnd      = ($hwndBefore -ne 0 -and $hwndBefore -eq [Int64]$script:S.hwnd)
    hwndCreateCount = [Int64]$script:S.hwndCreateCount
    phase           = [string]$script:S.phase
    text            = (CurrentPillText)
    periodMs        = [int]$script:PH[$script:S.phase].periodMs
    layoutBuilds    = [Int64]$script:S.layoutBuilds
    autoHideAfterMs = $autoHide
    captureExcluded = [bool]($script:S.captureAffinity -eq [uint32]0x11)
    captureAffinity = [uint32]$script:S.captureAffinity
    ms              = (Elapsed $t0)
  }
}

function Test-HwndAlive {
  if ($script:S.hwnd -eq 0) { return $false }
  if (-not $script:nativeLoaded) { return $true }
  try { return [bool][IndNative]::IsWindow([IntPtr]$script:S.hwnd) } catch { return $false }
}

function Get-WindowRect {
  if ($script:S.hwnd -eq 0) { return $null }
  if (-not $script:nativeLoaded) { return $null }
  try {
    $r = New-Object 'IndNative+RECT'
    if ([IndNative]::GetWindowRect([IntPtr]$script:S.hwnd, [ref]$r)) {
      return [ordered]@{ x = [int]$r.Left; y = [int]$r.Top; w = [int]($r.Right - $r.Left); h = [int]($r.Bottom - $r.Top) }
    }
  } catch { }
  return $null
}

function Get-PillRect {
  return [ordered]@{
    x      = [int]$script:S.pillX
    y      = [int]$script:S.pillY
    w      = [int]$script:S.pillW
    h      = [int]$script:S.pillH
    dipX   = [double]$script:S.pillDipX
    dipY   = [double]$script:S.pillDipY
    dipW   = [double]$script:S.pillDipW
    centre = [int]([int]$script:S.pillX + [int]([int]$script:S.pillW / 2))
  }
}

function Cmd-Shutdown($A) {
  $t0 = [Diagnostics.Stopwatch]::GetTimestamp()
  return [ordered]@{
    closed         = $true
    visible        = [bool]$script:S.visible
    framesRendered = [Int64]$script:S.framesRendered
    uptimeMs       = (NowMs)
    ms             = (Elapsed $t0)
  }
}

function Cmd-EscapePressed($A) {
  # Mirrors the worker's escape_pressed contract ({pressed: bool}), but latches instead of
  # sampling. Reading only the high bit ("is the key down at this instant") misses a normal tap
  # shorter than the host's 40 ms poll interval: it can be pressed and released entirely between two
  # probes and never be seen - the "点 ESC 停止很慢" report. GetAsyncKeyState's
  # LOW bit means "the key was pressed since the previous call to this function", which is exactly
  # the edge we were missing: the next poll consumes it no matter how brief the press was.
  # Both bits are consumed in one call, so a single tap cannot report twice.
  $pressed = $false
  if ($script:nativeLoaded) {
    try {
      $state = [int][IndNative]::GetAsyncKeyState(0x1B)
      $held = ($state -band 0x8000) -ne 0
      $edge = ($state -band 0x0001) -ne 0
      $pressed = $held -or $edge
    } catch { $pressed = $false }
  }
  return [ordered]@{ pressed = [bool]$pressed }
}

# ---------------------------------------------------------------- dispatch
$handlers = @{
  ping     = 'Cmd-Ping'
  show     = 'Cmd-Show'
  silk     = 'Cmd-Silk'
  'silk-status' = 'Cmd-SilkStatus'
  beat     = 'Cmd-Beat'
  phase    = 'Cmd-Phase'
  capture_exclude = 'Cmd-CaptureExclude'
  shutdown = 'Cmd-Shutdown'
  escape_pressed = 'Cmd-EscapePressed'
}

function Invoke-Request($line) {
  $id = 0
  $cmd = ''
  $A = @{}
  $script:S.lastCmdTick = [Diagnostics.Stopwatch]::GetTimestamp()
  try {
    $obj = $null
    try { $obj = ConvertFrom-Json $line } catch { Send-Err 0 'bad_json' ('not valid JSON: ' + $_.Exception.Message); return $true }
    if ($null -eq $obj) { Send-Err 0 'bad_json' 'empty request'; return $true }
    $pp = $obj.PSObject.Properties['id']
    if ($null -ne $pp -and $null -ne $pp.Value) { try { $id = [long]$pp.Value } catch { $id = 0 } }
    $pp = $obj.PSObject.Properties['cmd']
    if ($null -ne $pp -and $null -ne $pp.Value) { $cmd = [string]$pp.Value }
    $pp = $obj.PSObject.Properties['args']
    if ($null -ne $pp -and $null -ne $pp.Value) { $d = Dict $pp.Value; if ($d -is [System.Collections.IDictionary]) { $A = $d } }
    if ($cmd -eq '' -or -not $handlers.ContainsKey($cmd)) {
      Send-Err $id 'unknown_cmd' ("unknown cmd '" + (OneLine $cmd) + "'")
      return $true
    }
    $fn = $handlers[$cmd]
    # One choke point for plugin-supplied look: colour and capsule style both arrive on every command
    # that carries them, are applied here, and the outcome rides back in the response so an unread
    # parameter cannot pass as success.
    $script:S.lastPalette = $null
    $lookDirty = $false
    $styleArg = ArgOf $A 'style'
    # ArgOf already unwraps to the bare value; reading `$styleArg.Value` off that string yields
    # null, which silently ignores the style and renders every capsule as `orb`. The bare form is
    # what makes the four shapes selectable.
    if ($null -ne $styleArg) {
      $st = [string]$styleArg
      if ($st -in @('wave','mark')) { $st = 'orb' } # saved legacy style compatibility
      if (@('orb','inverse') -notcontains $st) {
        Send-Err $id 'bad_style' ('unknown capsule style ' + (OneLine $st))
        return $true
      }
      if ($st -ne [string]$script:S.pillStyle) { $script:S.pillStyle = $st; $lookDirty = $true }
    }
    if ($null -ne (ArgOf $A 'palette')) {
      Apply-Palette $A | Out-Null
      # Only a palette that actually CHANGED the render table is a dirty look. The plugin sends the
      # palette on every show/phase/beat, so treating "palette present" as "look changed" bumped
      # lookVersion on every command, which missed the layout cache and rebuilt the tree -- replaying
      # the 340 ms intro on every single action. That is the "one flash per action" the person sees.
      # Apply-Palette already reports whether any colour landed; compare those colours with what was
      # there before to decide.
      $appliedNow = $script:S.lastPalette
      if ($appliedNow.applied) {
        $sig = (@($appliedNow.acting.g0, $appliedNow.acting.g1, $appliedNow.acting.base) -join '|')
        if ($sig -ne [string]$script:S.paletteSig) {
          $script:S.paletteSig = $sig
          $lookDirty = $true
        }
      }
    }
    # The smoke switch travels with the look on every command, like the palette and the style. Only a
    # real flip is dirty; the layout key already carries the flag, so an unchanged value costs
    # nothing.
    $mistArg = ArgOf $A 'mist'
    if ($null -ne $mistArg) {
      # BoolArg handles the JSON shapes ConvertFrom-Json produces (a real bool, or the strings
      # "true"/"1"/"yes"). Testing `-is [bool]` directly was wrong: the value arrives as a
      # PSCustomObject-wrapped scalar, so the test failed and the string compare then saw "True"
      # against "true" and pinned the flag to false.
      $wantMist = BoolArg $A 'mist' ([bool]$script:S.mistOn)
      if ($wantMist -ne [bool]$script:S.mistOn) { $script:S.mistOn = $wantMist; $lookDirty = $true }
    }
    # Brand is independent of layout; changing it must not re-create a director/flight.
    $signatureArg = ArgOf $A 'showBrandSignature'
    if ($null -ne $signatureArg) {
      $script:S.showBrandSignature = BoolArg $A 'showBrandSignature' $false
      if ($null -ne $script:S.silk) {
        $signatureNoMotion = (BoolArg $A 'reducedMotion' $false) -or -not [System.Windows.SystemParameters]::ClientAreaAnimation
        try { $script:S.silk.SetBrandSignature(([bool]$script:S.showBrandSignature),$signatureNoMotion) } catch { Stop-Silk }
      }
    }
    $fontArg = StrArg $A 'brandSignatureFont' ''
    if ($fontArg -in @('gabriola','palatino-italic','minimal-sans','segoe-script')) {
      $script:S.brandSignatureFont = $fontArg
      if ($null -ne $script:S.silk) {
        try { $script:S.silk.SetBrandSignatureFont($fontArg) } catch { Stop-Silk }
      }
    }
    $motionArg = StrArg $A 'takeoverMotion' ''
    if ($motionArg -eq 'fade' -or $motionArg -eq 'droplet') {
      $script:S.takeoverMotion = $motionArg
      if ($null -ne $script:S.silk) {
        try { $script:S.silk.SetFadeMode($motionArg -eq 'fade') } catch { Stop-Silk }
      }
    }
    $ringArg = ArgOf $A 'ring'
    if ($null -ne $ringArg) {
      $wantRing = BoolArg $A 'ring' ([bool]$script:S.ringOn)
      if ($wantRing -ne [bool]$script:S.ringOn) { $script:S.ringOn = $wantRing; $lookDirty = $true }
    }
    $pillArg = ArgOf $A 'pill'
    if ($null -ne $pillArg) {
      $wantPill = BoolArg $A 'pill' ([bool]$script:S.pillOn)
      if ($wantPill -ne [bool]$script:S.pillOn) { $script:S.pillOn = $wantPill; $lookDirty = $true }
    }
    if ($lookDirty -and $script:S.built) {
      $script:S.lookVersion += 1
      Render-Layout | Out-Null
    }
    $result = & $fn $A
    if ($cmd -eq 'shutdown') {
      Send-Ok $id $result
      Close-Server 'shutdown command'
      return $false
    }
    Send-Ok $id $result
  } catch {
    $code, $msg = Split-Err $_
    Log ((OneLine $cmd) + ' -> ' + $code + ': ' + (OneLine $msg))
    Send-Err $id $code $msg
  }
  return $true
}

# ---------------------------------------------------------------- stdin reader (separate runspace)
$script:inbox = New-Object System.Collections.Concurrent.ConcurrentQueue[string]
$script:readerPs = $null
$script:readerRs = $null

function Start-StdinReader {
  $rs = [runspacefactory]::CreateRunspace()
  $rs.ApartmentState = 'MTA'
  $rs.ThreadOptions = 'ReuseThread'
  $rs.Open()
  $ps = [PowerShell]::Create()
  $ps.Runspace = $rs
  [void]$ps.AddScript({
    param($q, $wake)
    $eof = '__EOF__'
    try {
      while ($true) {
        $line = $null
        try { $line = [Console]::In.ReadLine() } catch { [void]$q.Enqueue($eof); if ($wake) { [IndWake]::Notify() }; return }
        if ($null -eq $line) { [void]$q.Enqueue($eof); if ($wake) { [IndWake]::Notify() }; return }
        if ($line.Length -eq 0) { continue }
        if ($line.Length -gt 200000) { [void]$q.Enqueue('__TOOLONG__'); if ($wake) { [IndWake]::Notify() }; continue }
        [void]$q.Enqueue($line)
        if ($wake) { [IndWake]::Notify() }
      }
    } catch {
      [void]$q.Enqueue($eof)
      if ($wake) { [IndWake]::Notify() }
    }
  })
  [void]$ps.AddArgument($script:inbox)
  [void]$ps.AddArgument([bool]$script:nativeLoaded)
  $script:readerRs = $rs
  $script:readerPs = $ps
  [void]$ps.BeginInvoke()
}

function Pump-Inbox {
  $line = $null
  $n = 0
  while ($n -lt 32) {
    if (-not $script:inbox.TryDequeue([ref]$line)) { break }
    $n += 1
    if ($line -eq '__EOF__') {
      Log 'stdin EOF, exiting'
      Close-Server 'stdin EOF'
      return
    }
    if ($line -eq '__TOOLONG__') { Send-Err 0 'bad_json' 'request line exceeds 200000 chars'; $line = $null; continue }
    if (-not (Invoke-Request $line)) { return }
    $line = $null
  }
}

# ---------------------------------------------------------------- shutdown path
function Close-Server([string]$why) {
  Stop-Silk
  Stop-WhaleTide
  if ($script:S.closing) { return }
  $script:S.closing = $true
  Log ('closing (' + $why + ')')
  try { Stop-RenderLoop } catch { }
  try { if ($null -ne $script:stoppedTimer) { $script:stoppedTimer.Stop() } } catch { }
  try { if ($null -ne $script:hideFadeTimer) { $script:hideFadeTimer.Stop() } } catch { }
  try { if ($null -ne $script:ringOldTimer) { $script:ringOldTimer.Stop() } } catch { }
  foreach ($t in $script:S.timers) { try { $t.Stop() } catch { } }
  if ($null -ne $script:S.win) {
    try { $script:S.win.Hide() } catch { }
    $script:S.visible = $false
    $aliveBefore = (Test-HwndAlive)
    try { $script:S.win.Close() } catch { Log ('window close threw: ' + $_.Exception.Message) }
    $aliveAfter = (Test-HwndAlive)
    Log ('hwnd ' + [Int64]$script:S.hwnd + ' IsWindow before close = ' + $aliveBefore + ', after close = ' + $aliveAfter)
  }
  try { $script:S.canvas = $null; $script:S.win = $null; $script:S.ring = @(); $script:S.bloom = @(); $script:S.ringHost = $null; $script:S.ringOld = $null; $script:S.ringImg = $null } catch { }
  try { if ($null -ne $script:S.app) { $script:S.app.Shutdown() } } catch { }
  try { if ($null -ne $script:dispatcher) { $script:dispatcher.InvokeShutdown() } } catch { }
  # A stuck overlay is the worst failure mode on this list, so unwinding the dispatcher is not
  # trusted to be the only exit path: if Run() has not returned within 1500 ms the process exits
  # from a thread-pool timer. The window is already hidden and closed at this point.
  try {
    $code = [int]$script:S.exitCode
    $timer = [System.Threading.Timer]::new(
      [System.Threading.TimerCallback]{ param($st) try { [Environment]::Exit($code) } catch { } },
      $null, 1500, [System.Threading.Timeout]::Infinite)
    $script:exitWatchdog = $timer
  } catch { Log ('exit watchdog failed: ' + $_.Exception.Message) }
}

# ---------------------------------------------------------------- bootstrap
$script:dispatcher = [System.Windows.Threading.Dispatcher]::CurrentDispatcher
$script:pumpAction = [System.Action]{ Pump-Inbox; [IndWake]::Clear() }
$app = New-Object System.Windows.Application
$app.ShutdownMode = [System.Windows.ShutdownMode]::OnExplicitShutdown
$script:S.app = $app
try { [IndWake]::Init($script:dispatcher, $script:pumpAction) } catch { Log ('wake init failed: ' + $_.Exception.Message) }
Refresh-Screens | Out-Null
Choose-Font | Out-Null
$script:S.lastPulseMsWall = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()

# Idle safety-net pump. Lines are normally handled the moment they arrive via [IndWake]::Notify,
# so this only has to catch a missed signal; 250 ms costs almost nothing when nothing is happening.
New-ServerTimer ([double]$CFG.pumpMs) { Pump-Inbox } | Out-Null

# watchdog: idle auto-hide + a focus-theft tripwire
New-ServerTimer 250 {
  if ($script:S.visible) {
    $idle = (SinceMs $script:S.lastCmdTick)
    if ([int]$script:S.idleHideMs -gt 0 -and $idle -gt [double]$script:S.idleHideMs) {
      $script:S.stats.autoHides += 1
      Log ('idle ' + [Math]::Round($idle, 0) + ' ms > idleHideMs ' + $script:S.idleHideMs + ' -- auto-hiding')
      Hide-Overlay 'idle auto-hide'
    }
    if ($script:nativeLoaded -and [Int64]$script:S.hwnd -ne 0) {
      try {
        if ((Get-Fg) -eq [Int64]$script:S.hwnd) {
          Log 'tripwire: the overlay became GetForegroundWindow() despite NOACTIVATE'
        }
      } catch { }
    }
  }
} | Out-Null

# Warm the HWND and the render pipeline NOW rather than at run start: the first Show() of an
# AllowsTransparency surface costs about a second (measured 1038 ms before this existed), which is
# the difference between the overlay appearing with the action and appearing after it. The window is
# parked far off every monitor, sized 4x4, shown once and hidden again -- the log line records the
# rect it actually landed at, so "off screen" is a measurement and not a claim.
function Warm-Window {
  try {
    $win = Ensure-Window
    $script:S.monitorBounds = $null
    $win.Width = 4.0
    $win.Height = 4.0
    $win.Left = -32000.0
    $win.Top = -32000.0
    $win.Show()
    $script:S.visible = $true
    Sync-Hwnd | Out-Null
    try { $win.Hide() } catch { }
    $script:S.visible = $false
    $r = Get-WindowRect
    $where = if ($null -eq $r) { 'unknown' } else { ([string]$r.x) + ',' + ([string]$r.y) + ' ' + ([string]$r.w) + 'x' + ([string]$r.h) }
    Log ('warm: hwnd ' + [Int64]$script:S.hwnd + ' parked at ' + $where + ', exStyles ' + (ExHex $script:S.exStyles) + ', ms ' + (NowMs))
  } catch {
    Log ('warm-up failed: ' + $_.Exception.Message)
  }
}

Warm-Window

if ($script:nativeLoaded -and $env:DSH_PARENT_PID -match '^\d+$') {
  try { [void][IndNative]::StartParentWatchdog([int]$env:DSH_PARENT_PID) } catch { }
}

Start-StdinReader
Log ('listening on stdin (pid ' + $PID + ', ps ' + $PSVersionTable.PSVersion + ', apt ' +
     ([Threading.Thread]::CurrentThread.GetApartmentState()) + ', dpiAware ' + $script:dpiMode +
     ', screens ' + ([array]$script:S.screens).Count + ', font "' + $script:S.chosenFont + '" glyphsOk ' +
     [bool]$script:S.fontProbe.allGlyphsPresent + ', wpfHelper ' + [bool]$script:renderLoaded +
     ', startup ' + (NowMs) + ' ms)')

# Dispatcher.Run() is a STATIC method on this framework (it drives the current thread's dispatcher),
# so it cannot be called through the instance reference.
[System.Windows.Threading.Dispatcher]::Run()
Log 'dispatcher returned'

# The reader runspace is deliberately NOT disposed: its pipeline is parked in Console.In.ReadLine(),
# and Dispose() waits for the pipeline to finish -- which never happens while the parent still holds
# the pipe open. That hang was measured (shutdown answered, process lived on). Environment.Exit
# tears the process down for real, and the window is already hidden and closed by Close-Server.
$exitCode = 0
try { $exitCode = [int]$script:S.exitCode } catch { }
Log ('exiting ' + $exitCode + ' (uptime ' + (NowMs) + ' ms, frames ' + [Int64]$script:S.framesRendered + ')')
[System.Environment]::Exit($exitCode)
