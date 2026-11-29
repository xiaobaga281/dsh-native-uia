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
#   The process makes itself PER_MONITOR_AWARE_V2 (the same call uia-worker.ps1 makes, and that is
#   the process which produces the target-window rects) so every rect crossing this pipe is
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
#   * phase stopped -> red flash, then auto-hide after 1200 ms.
#   * never activated (ShowActivated=false, WS_EX_NOACTIVATE), never in the taskbar or alt-tab
#     (ShowInTaskbar=false, WS_EX_TOOLWINDOW), mouse-transparent (WS_EX_TRANSPARENT), and the
#     visuals are IsHitTestVisible=false as a second line of defence. A watchdog asserts the overlay
#     never becomes GetForegroundWindow(); if it ever did that is logged and counted
#     (state().fgThefts) instead of being silently accepted.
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
  renderMs  = EnvInt 'DSH_INDICATOR_RENDER_MS' 100    # visual update interval of the pulse (ms)
  pulseMs   = EnvInt 'DSH_INDICATOR_PULSE_MS' 2400    # acting pulse period
  idleMs    = EnvInt 'DSH_INDICATOR_IDLE_MS' 120000   # default auto-hide after silence
  ringPx    = EnvInt 'DSH_INDICATOR_RING_PX' 26       # ring thickness in PHYSICAL pixels
  haloPx    = EnvInt 'DSH_INDICATOR_HALO_PX' 16       # cursor-halo radius in PHYSICAL pixels
  haloOn    = EnvInt 'DSH_INDICATOR_HALO_ON' 1        # follow the pointer with an outline glow in the acting phase
  pillTopPx = EnvInt 'DSH_INDICATOR_PILL_TOP_PX' 24   # pill gap from monitor top, physical px
  dpiAware  = EnvInt 'DSH_INDICATOR_DPI_AWARE' 1      # 1 = PerMonitorV2 (match uia-worker)
  pumpMs    = EnvInt 'DSH_INDICATOR_PUMP_MS' 250      # idle input pump; arrivals wake the dispatcher directly
  renderHook= EnvInt 'DSH_INDICATOR_RENDER_HOOK' 0     # 1 = also subscribe CompositionTarget.Rendering (measured: it forces ~55 Hz full-surface compositing)
  stoppedMs = EnvInt 'DSH_INDICATOR_STOPPED_MS' 1200  # phase stopped -> auto hide delay
}

# ---------------------------------------------------------------- stderr log
$script:stdErr = [Console]::Error
function Log($msg) {
  try { $script:stdErr.WriteLine('[indicator-server] ' + $msg) } catch { }
}

# ---------------------------------------------------------------- assemblies
$script:loadMs = 0
$tl = [Diagnostics.Stopwatch]::GetTimestamp()
foreach ($asm in @('PresentationFramework', 'PresentationCore', 'WindowsBase', 'System.Xaml',
                   'System.Drawing', 'System.Windows.Forms')) {
  try { Add-Type -AssemblyName $asm } catch { Log ('assembly missing: ' + $asm + ' (' + $_.Exception.Message + ')') }
}
$script:loadMs = [Math]::Round(([Diagnostics.Stopwatch]::GetTimestamp() - $tl) / 10000.0, 1)
$script:wpfAssemblies = $false
try { if ($null -ne [System.Windows.Window]) { $script:wpfAssemblies = $true } } catch { Log 'WPF types unavailable' }

# ---------------------------------------------------------------- native: user32 / shcore
$nativeSrc = @'
using System;
using System.Runtime.InteropServices;

public static class IndNative {
  [DllImport("user32.dll")] public static extern IntPtr SetProcessDpiAwarenessContext(IntPtr ctx);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern int GetSystemMetrics(int index);
  [DllImport("user32.dll")] public static extern uint GetDpiForSystem();
  [DllImport("shcore.dll")] public static extern int GetDpiForMonitor(IntPtr hmonitor, int dpiType, out uint dpiX, out uint dpiY);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT p);
  // VK_ESCAPE probe for the host watchdog: this process is idle by design and answers in ms, so
  // Esc stays observable even while the ACTION worker sits inside a long OCR/wait/batch.
  [DllImport("user32.dll")] public static extern short GetAsyncKeyState(int vKey);
  public static int[] CursorXY() {
    POINT p = new POINT();
    try { if (GetCursorPos(out p)) return new int[] { p.X, p.Y }; } catch { }
    return new int[] { -1, -1 };
  }
  // ---- current cursor bitmap, so the halo traces WHATEVER the cursor is (arrow / hand / ibeam / resize) ----
  [StructLayout(LayoutKind.Sequential)] public struct CURINFO { public int cbSize; public int flags; public IntPtr hCursor; public POINT pt; }
  [StructLayout(LayoutKind.Sequential)] public struct ICONINFO { [MarshalAs(UnmanagedType.Bool)] public bool fIcon; public int xHotspot; public int yHotspot; public IntPtr hbmMask; public IntPtr hbmColor; }
  [StructLayout(LayoutKind.Sequential)] public struct BIH { public int biSize; public int biWidth; public int biHeight; public short biPlanes; public short biBitCount; public int biCompression; public int biSizeImage; public int biXPels; public int biYPels; public int biClrUsed; public int biClrImportant; }
  [StructLayout(LayoutKind.Sequential)] public struct BIMAPINFO { public BIH bmiHeader; public int bmiColors0; }
  [DllImport("user32.dll")] public static extern bool GetCursorInfo(ref CURINFO pci);
  [DllImport("user32.dll")] public static extern IntPtr CopyIcon(IntPtr hIcon);
  [DllImport("user32.dll")] public static extern bool GetIconInfo(IntPtr hIcon, out ICONINFO pii);
  [DllImport("user32.dll")] public static extern bool DestroyIcon(IntPtr hIcon);
  [DllImport("gdi32.dll")] public static extern IntPtr CreateCompatibleDC(IntPtr hdc);
  [DllImport("gdi32.dll")] public static extern bool DeleteDC(IntPtr hdc);
  [DllImport("gdi32.dll")] public static extern IntPtr SelectObject(IntPtr hdc, IntPtr h);
  [DllImport("gdi32.dll")] public static extern int GetDIBits(IntPtr hdc, IntPtr hbm, uint start, uint lines, byte[] bits, ref BIMAPINFO bmi, uint usage);
  public class CursData {
    public bool ok = false; public byte[] bgra; public int w; public int h; public int xHot; public int yHot; public IntPtr hCursor;
  }
  public static CursData ReadCursor() {
    CursData r = new CursData();
    try {
      CURINFO ci = new CURINFO(); ci.cbSize = Marshal.SizeOf(typeof(CURINFO));
      if (!GetCursorInfo(ref ci)) return r;
      r.hCursor = ci.hCursor;
      IntPtr ic = CopyIcon(ci.hCursor);
      if (ic == IntPtr.Zero) return r;
      ICONINFO ii;
      if (!GetIconInfo(ic, out ii)) { DestroyIcon(ic); return r; }
      r.xHot = ii.xHotspot; r.yHot = ii.yHotspot;
      if (ii.hbmColor != IntPtr.Zero) {
        IntPtr dc = CreateCompatibleDC(IntPtr.Zero);
        BIMAPINFO bi = new BIMAPINFO();
        bi.bmiHeader.biSize = Marshal.SizeOf(typeof(BIH));
        GetDIBits(dc, ii.hbmColor, 0, 0, null, ref bi, 0);
        int w = bi.bmiHeader.biWidth, h = Math.Abs(bi.bmiHeader.biHeight);
        if (w > 0 && h > 0 && w <= 256 && h <= 256) {
          bi.bmiHeader.biHeight = -h; bi.bmiHeader.biBitCount = 32; bi.bmiHeader.biCompression = 0; bi.bmiHeader.biSizeImage = w * h * 4;
          byte[] bits = new byte[w * h * 4];
          if (GetDIBits(dc, ii.hbmColor, 0, (uint)h, bits, ref bi, 0) > 0) {
            // The AND mask is the authoritative shape (calibrated: bit 0 = shape pixel). The colour
            // bitmap's alpha is NOT reliable as the silhouette: for some cursors it is a solid
            // square, fully transparent, or even a square-with-arrow-hole, each of which rendered a
            // solid coloured block. So prefer the mask and fall back to alpha only when absent.
            if (ii.hbmMask != IntPtr.Zero) {
              byte[] sil = MaskSilhouette(dc, ii.hbmMask, w, h);
              if (sil != null) { r.bgra = sil; r.w = w; r.h = h; r.ok = true; }
            } else {
              int opaque = 0, clear = 0;
              for (int i = 0; i < w * h; i++) { byte a = bits[i * 4 + 3]; if (a > 120) opaque++; else if (a < 40) clear++; }
              if (opaque > 0 && clear > 0) { r.bgra = bits; r.w = w; r.h = h; r.ok = true; }
            }
          }
        }
        DeleteDC(dc);
      }
      DestroyIcon(ic);
    } catch { }
    return r;
  }
  // AND mask -> Pbgra32 silhouette: mask bit 0 = shape pixel (opaque), bit 1 = transparent.
  static byte[] MaskSilhouette(IntPtr dc, IntPtr hMask, int w, int h) {
    try {
      BIMAPINFO bi = new BIMAPINFO();
      bi.bmiHeader.biSize = Marshal.SizeOf(typeof(BIH));
      bi.bmiHeader.biWidth = w; bi.bmiHeader.biHeight = -h; bi.bmiHeader.biPlanes = 1;
      bi.bmiHeader.biBitCount = 1; bi.bmiHeader.biCompression = 0;
      int stride = ((w + 31) / 32) * 4;
      byte[] mbits = new byte[stride * h];
      if (GetDIBits(dc, hMask, 0, (uint)h, mbits, ref bi, 0) <= 0) return null;
      byte[] outb = new byte[w * h * 4];
      for (int y = 0; y < h; y++) {
        for (int x = 0; x < w; x++) {
          int byteIdx = y * stride + (x >> 3);
          int bit = 7 - (x & 7);
          bool shape = ((mbits[byteIdx] >> bit) & 1) == 0;   // AND mask bit 0 = shape pixel, bit 1 = transparent (calibrated against the colour alpha: bit==0 agrees 95.7%)
          int px = (y * w + x) * 4;
          byte v = shape ? (byte)255 : (byte)0;
          outb[px] = outb[px + 1] = outb[px + 2] = v;
          outb[px + 3] = v;
        }
      }
      return outb;
    } catch { return null; }
  }
  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll", EntryPoint = "GetWindowLongW")] static extern int GetWindowLongW(IntPtr h, int idx);
  [DllImport("user32.dll", EntryPoint = "SetWindowLongW")] static extern int SetWindowLongW(IntPtr h, int idx, int val);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);

  [DllImport("user32.dll")] public static extern IntPtr MonitorFromPoint(POINT p, uint flags);
  [DllImport("user32.dll")] public static extern IntPtr GetDesktopWindow();
  [DllImport("user32.dll")] public static extern uint GetDpiForWindow(IntPtr h);

  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X; public int Y; }

  public static IntPtr MonitorAt(int x, int y) {
    POINT p = new POINT(); p.X = x; p.Y = y;
    try { return MonitorFromPoint(p, 2); } catch { return IntPtr.Zero; }   // MONITOR_DEFAULTTONEAREST
  }
  public static int DpiForHwnd(IntPtr h) {
    try { uint d = GetDpiForWindow(h); if (d > 0) return (int)d; } catch { }
    return 0;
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
if ($script:wpfAssemblies) {
  # By simple NAME the compiler inside Add-Type does not resolve the WPF assemblies on this box;
  # the loaded locations do. Measured, not assumed.
  $wpfRefs = @()
  try { $wpfRefs += [System.Windows.Media.CompositionTarget].Assembly.Location } catch { }
  try { $wpfRefs += [System.Windows.Threading.Dispatcher].Assembly.Location } catch { }
  try { $wpfRefs += [System.Windows.Window].Assembly.Location } catch { }
  try {
    Add-Type -TypeDefinition $renderSrc -ReferencedAssemblies $wpfRefs -ErrorAction Stop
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
# There are two visible phases, not three: a paused state was removed from the product, so the
# capsule only ever says "acting" or (briefly, on the way out) "stopped".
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
  acting  = @{ periodMs = [int]$CFG.pulseMs;   lo = 0.55; hi = 1.00; base = @(169, 180, 196); g0 = @(230, 235, 242); g1 = @(147, 161, 181) }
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
  dispatcher      = $null
  win             = $null
  canvas          = $null
  ring            = @()
  bloom           = @()
  outline         = $null
  halo            = $null
  haloBlooms      = @()
  haloX           = 0
  haloY           = 0
  haloOn          = $false
  haloCurs        = $null
  haloShape       = [IntPtr]::Zero
  haloPad         = 0
  pill            = $null
  pillText        = $null
  pillSub         = $null
  pillOrb         = $null
  pillOrbScale    = $null
  pillOrbHalo     = $null
  pillOrbHaloScale = $null
  pillBars        = @()
  pillStyle       = 'orb'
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
  textOverride    = ''
  subtext         = ''
  framesRendered  = [Int64]0
  renderCallbacks = [Int64]0
  visualUpdates   = [Int64]0
  appliedAlpha    = $null
  renderOn        = $false
  renderHookOn    = $false
  renderDriver    = ''
  lastPulseStamp  = [Int64]0
  lastPulseMsWall = [Int64]0
  phaseStartTick  = [Diagnostics.Stopwatch]::GetTimestamp()
  pulseOffset     = 0.0
  pulseAlpha      = 0.0
  exStyles        = 0
  straddle        = $false
  idleHideMs      = [int]$CFG.idleMs
  lastCmdTick     = [Diagnostics.Stopwatch]::GetTimestamp()
  autoHides       = [Int64]0
  showCount       = [Int64]0
  hideCount       = [Int64]0
  hwndCreateCount = [Int64]0
  hwndChanges     = [Int64]0
  hwndSeen        = @()
  fitPasses       = 0
  fitConverged    = $false
  fitDelta        = $null
  fitRect         = $null
  fgThefts        = [Int64]0
  fontProbe       = $null
  chosenFont      = ''
  dipW            = 0.0
  dipH            = 0.0
  ringDip         = 0.0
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

# Esc/JsonOf/OneLine/Err/ArgOf/IntArg/StrArg/BoolArg/Dict/Split-Err are shared verbatim
# with uia-worker.ps1 via ps-stdio.ps1 (the escaping contract is documented there).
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
  foreach ($sc in [System.Windows.Forms.Screen]::AllScreens) {
    $b = $sc.Bounds
    # WinForms Screen.Handle is not usable here (measured: it converts to a null IntPtr and the
    # P/Invoke throws), so the HMONITOR is taken from the point at the centre of the monitor.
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
      # last resort: WPF's own device scale, which is the number the layout will actually use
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
  # NOTE: .ToArray(), never @($list) -- an array built from a List whose only element is an
  # IDictionary makes PowerShell's hashtable assignment throw "parameter type mismatch" on this box.
  $script:S.screens = $list.ToArray()
  return $script:S.screens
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

function New-GradH($rgb0, $rgb1, [double]$a, [bool]$flip) {
  # colour ramp across the ring direction, constant alpha
  $b = New-Object System.Windows.Media.LinearGradientBrush
  if ($flip) {
    $b.StartPoint = New-Object System.Windows.Point -ArgumentList 1.0, 0.5
    $b.EndPoint = New-Object System.Windows.Point -ArgumentList 0.0, 0.5
  } else {
    $b.StartPoint = New-Object System.Windows.Point -ArgumentList 0.0, 0.5
    $b.EndPoint = New-Object System.Windows.Point -ArgumentList 1.0, 0.5
  }
  $s0 = New-Object System.Windows.Media.GradientStop
  $s0.Color = (ColA $a $rgb0); $s0.Offset = 0.0
  $s1 = New-Object System.Windows.Media.GradientStop
  $s1.Color = (ColA $a $rgb1); $s1.Offset = 1.0
  [void]$b.GradientStops.Add($s0)
  [void]$b.GradientStops.Add($s1)
  [void]$b.Freeze()
  return $b
}

function New-Fade([double]$sx, [double]$sy, [double]$ex, [double]$ey, [double]$strength) {
  # opacity mask: solid at the monitor edge, fading inward
  $b = New-Object System.Windows.Media.LinearGradientBrush
  $b.StartPoint = New-Object System.Windows.Point -ArgumentList $sx, $sy
  $b.EndPoint = New-Object System.Windows.Point -ArgumentList $ex, $ey
  $a255 = [int][Math]::Round([Math]::Min(1.0, $strength) * 255.0)
  $p0 = New-Object System.Windows.Media.GradientStop
  $p0.Color = [System.Windows.Media.Color]::FromArgb([byte]$a255, 255, 255, 255); $p0.Offset = 0.0
  $p1 = New-Object System.Windows.Media.GradientStop
  $p1.Color = [System.Windows.Media.Color]::FromArgb([byte]($a255 * 0.40), 255, 255, 255); $p1.Offset = 0.42
  $p2 = New-Object System.Windows.Media.GradientStop
  $p2.Color = [System.Windows.Media.Color]::FromArgb([byte]0, 255, 255, 255); $p2.Offset = 1.0
  foreach ($p in @($p0, $p1, $p2)) { [void]$b.GradientStops.Add($p) }
  [void]$b.Freeze()
  return $b
}

function New-Bar([double]$x, [double]$y, [double]$w, [double]$h, $fill, $mask) {
  $r = New-Object System.Windows.Shapes.Rectangle
  $r.Width = [Math]::Max(0.5, $w)
  $r.Height = [Math]::Max(0.5, $h)
  $r.Fill = $fill
  if ($null -ne $mask) { $r.OpacityMask = $mask }
  [System.Windows.Controls.Canvas]::SetLeft($r, $x)
  [System.Windows.Controls.Canvas]::SetTop($r, $y)
  $r.SnapsToDevicePixels = $true
  $r.IsHitTestVisible = $false
  return $r
}

# Ring geometry for a window surface of W x H DIPs, thickness T DIPs.
# BOTH pairs of bars span their full edge (horizontals full width, verticals full height) and therefore
# overlap in the four T x T corner squares. That overlap is what makes the frame continuous -- if either
# pair is inset, the corner is left to the perpendicular bar's fading tail and reads as a dark break.
# The corner overlap only lifts alpha a little (pale lavender, perpendicular fades), so it glows rather
# than burns.
function Build-Ring([double]$W, [double]$H, [double]$T, $ph) {
  $bars = New-Object System.Collections.Generic.List[object]
  $bloom = New-Object System.Collections.Generic.List[object]
  $a = 0.90
  [void]$bars.Add((New-Bar 0 0 $W $T (New-GradH $ph.g0 $ph.g1 $a $false) (New-Fade 0.5 0.0 0.5 1.0 1.0)))
  [void]$bars.Add((New-Bar 0 ($H - $T) $W $T (New-GradH $ph.g0 $ph.g1 $a $true) (New-Fade 0.5 1.0 0.5 0.0 1.0)))
  [void]$bars.Add((New-Bar 0 0 $T $H (New-GradH $ph.g0 $ph.g1 $a $false) (New-Fade 0.0 0.5 1.0 0.5 1.0)))
  [void]$bars.Add((New-Bar ($W - $T) 0 $T $H (New-GradH $ph.g0 $ph.g1 $a $true) (New-Fade 1.0 0.5 0.0 0.5 1.0)))
  $bt = $T * 2.4
  [void]$bloom.Add((New-Bar 0 0 $W $bt (New-GradH $ph.g0 $ph.g1 0.30 $false) (New-Fade 0.5 0.0 0.5 1.0 1.0)))
  [void]$bloom.Add((New-Bar 0 ($H - $bt) $W $bt (New-GradH $ph.g0 $ph.g1 0.30 $true) (New-Fade 0.5 1.0 0.5 0.0 1.0)))
  [void]$bloom.Add((New-Bar 0 0 $bt $H (New-GradH $ph.g0 $ph.g1 0.30 $false) (New-Fade 0.0 0.5 1.0 0.5 1.0)))
  [void]$bloom.Add((New-Bar ($W - $bt) 0 $bt $H (New-GradH $ph.g0 $ph.g1 0.30 $true) (New-Fade 1.0 0.5 0.0 0.5 1.0)))
  $hair = New-Object System.Windows.Shapes.Rectangle
  $hair.Stroke = (New-Solid $ph.base 0.85)
  $hair.StrokeThickness = 1.0
  $hair.Fill = $null
  $hair.Width = [Math]::Max(1.0, $W - 1.0)
  $hair.Height = [Math]::Max(1.0, $H - 1.0)
  [System.Windows.Controls.Canvas]::SetLeft($hair, 0.5)
  [System.Windows.Controls.Canvas]::SetTop($hair, 0.5)
  $hair.IsHitTestVisible = $false
  return @{ bars = $bars; bloom = $bloom; hair = $hair }
}

function New-CursorGlowSource($cd, $ph, $opacity) {
  # OUTER-GLOW halo: a soft coloured glow that hugs the cursor's OUTLINE and spreads outward, while the
  # cursor's own interior is left fully transparent so the real pointer stays visible (we never swap the
  # system cursor). Build the silhouette, box-blur it, subtract the sharp core (glow = blur*(255-core)/255)
  # so nothing is painted where the cursor itself is, then premultiply into Pbgra32 (R<=A). A symmetric pad
  # around the bitmap lets the glow spill past the cursor's bounding box without clipping at the edges.
  # NOTE: PowerShell variables are CASE-INSENSITIVE, so the padded size uses $gw/$gh, never $W/$H (which
  # would silently clobber the cursor's own $w/$h).
  $w = $cd.w; $h = $cd.h
  if ($w -le 0 -or $h -le 0 -or $cd.bgra.Length -lt $w * $h * 4) { return $null }
  $src = $cd.bgra
  $R = [int][Math]::Max(2, [Math]::Round([double]$CFG.haloPx * 0.5))
  $pad = $R + 2
  $gw = $w + 2 * $pad; $gh = $h + 2 * $pad
  $core = [int[]]::new($gw * $gh)
  for ($y = 0; $y -lt $h; $y++) { for ($x = 0; $x -lt $w; $x++) { $core[($y + $pad) * $gw + ($x + $pad)] = [int]$src[($y * $w + $x) * 4 + 3] } }
  $tmp = [int[]]::new($gw * $gh)
  $blur = [int[]]::new($gw * $gh)
  for ($y = 0; $y -lt $gh; $y++) {
    for ($x = 0; $x -lt $gw; $x++) {
      $lo = [Math]::Max(0, $x - $R); $hi = [Math]::Min($gw - 1, $x + $R); $s = 0
      for ($k = $lo; $k -le $hi; $k++) { $s += $core[$y * $gw + $k] }
      $tmp[$y * $gw + $x] = [int][Math]::Round($s / ($hi - $lo + 1))
    }
  }
  for ($x = 0; $x -lt $gw; $x++) {
    for ($y = 0; $y -lt $gh; $y++) {
      $lo = [Math]::Max(0, $y - $R); $hi = [Math]::Min($gh - 1, $y + $R); $s = 0
      for ($k = $lo; $k -le $hi; $k++) { $s += $tmp[$k * $gw + $x] }
      $blur[$y * $gw + $x] = [int][Math]::Round($s / ($hi - $lo + 1))
    }
  }
  $out = New-Object byte[] ($gw * $gh * 4)
  $r = [double]$ph.g0[0]; $g = [double]$ph.g0[1]; $b = [double]$ph.g0[2]
  for ($i = 0; $i -lt $gw * $gh; $i++) {
    $c = $core[$i]
    $a = [int][Math]::Round($blur[$i] * (255 - $c) / 255.0 * $opacity)
    if ($a -le 0) { $out[$i * 4 + 0] = 0; $out[$i * 4 + 1] = 0; $out[$i * 4 + 2] = 0; $out[$i * 4 + 3] = 0; continue }
    if ($a -gt 255) { $a = 255 }
    $f = $a / 255.0
    $out[$i * 4 + 0] = [byte][Math]::Round($b * $f)
    $out[$i * 4 + 1] = [byte][Math]::Round($g * $f)
    $out[$i * 4 + 2] = [byte][Math]::Round($r * $f)
    $out[$i * 4 + 3] = [byte]$a
  }
  $bmp = [System.Windows.Media.Imaging.BitmapSource]::Create($gw, $gh, 96, 96, [System.Windows.Media.PixelFormats]::Pbgra32, $null, $out, $gw * 4)
  return @{ bmp = $bmp; w = $gw; h = $gh; pad = $pad }
}

function Build-Halo($ph, $sc) {
  # The halo glows along the LIVE cursor bitmap, so it follows the cursor's actual shape (arrow,
  # hand, ibeam, resize...) instead of assuming one. The image is rebuilt only when the OS cursor
  # handle changes; each track tick just repositions it, so per-tick cost stays tiny (no blur re-run).
  if ($sc -le 0) { $sc = 1.0 }
  $radDip = [double]$CFG.haloPx / $sc
  $img = New-Object System.Windows.Controls.Image
  # Stretch=Fill so the bitmap is drawn at the Image's Width/Height (set to cursorPx/scale in
  # Update-HaloGlow), i.e. its true PHYSICAL size. Stretch=None would ignore those and render the
  # bitmap's pixels 1:1 as DIPs -- on a 150% display that inflates the halo to 1.5x the real cursor.
  $img.Stretch = [System.Windows.Media.Stretch]::Fill
  $img.IsHitTestVisible = $false
  $blur = New-Object System.Windows.Media.Effects.BlurEffect
  $blur.Radius = [Math]::Max(1.2, $radDip * 0.18)
  $img.Effect = $blur
  return @{ items = @($img); img = $img; radDip = $radDip }
}

function Update-HaloGlow($ph) {
  if ($null -eq $script:S.halo -or $null -eq $script:S.halo.img) { return }
  $cd = [IndNative]::ReadCursor()
  if (-not $cd.ok) { $script:S.haloCurs = $null; return }
  $script:S.haloCurs = $cd
  if ($cd.hCursor -ne $script:S.haloShape) {
    $glow = New-CursorGlowSource $cd $ph 0.85
    if ($null -ne $glow) {
      $sc = [double]$script:S.scale; if ($sc -le 0) { $sc = 1.0 }
      $script:S.halo.img.Source = $glow.bmp
      $script:S.halo.img.Width = [double]$glow.w / $sc
      $script:S.halo.img.Height = [double]$glow.h / $sc
      $script:S.haloPad = [int]$glow.pad
      $script:S.haloShape = $cd.hCursor
    }
  }
}

function Position-Halo {
  if ($null -eq $script:S.halo) { return }
  $sc = [double]$script:S.scale; if ($sc -le 0) { $sc = 1.0 }
  if (-not $script:nativeLoaded) { return }
  $mb = $script:S.monitorBounds
  $ph = $script:PH[$script:S.phase]; if ($null -eq $ph) { $ph = $script:PH['acting'] }
  if ($null -ne $mb -and [int]$CFG.haloOn -eq 1 -and [string]$script:S.phase -eq 'acting' -and [string]$script:S.mode -in @('foreground', 'auto')) {
    $c = [IndNative]::CursorXY()
    if ($c[0] -lt 0) { if ($script:S.haloOn) { $script:S.haloOn = $false; foreach ($it in $script:S.halo.items) { $it.Opacity = 0.0 } }; return }
    Update-HaloGlow $ph
    if ($null -eq $script:S.haloCurs) { if ($script:S.haloOn) { $script:S.haloOn = $false; foreach ($it in $script:S.halo.items) { $it.Opacity = 0.0 } }; return }
    $cd = $script:S.haloCurs
    $pad = [int]$script:S.haloPad
    $lx = (([double]$c[0] - [double]$mb.x) - ($cd.xHot + $pad)) / $sc
    $ly = (([double]$c[1] - [double]$mb.y) - ($cd.yHot + $pad)) / $sc
    $lt = New-Object System.Windows.Media.TranslateTransform -ArgumentList $lx, $ly
    foreach ($it in $script:S.halo.items) { $it.RenderTransform = $lt; $it.Opacity = 1.0 }
    $script:S.haloOn = $true
    $script:S.haloX = $c[0]; $script:S.haloY = $c[1]
  } elseif ($script:S.haloOn) {
    $script:S.haloOn = $false
    foreach ($it in $script:S.halo.items) { $it.Opacity = 0.0 }
  }
}

function Get-WhaleWagPoint([System.Windows.Point]$p, [double]$angle, [double]$thr, [double]$tip, [double]$px, [double]$py) {
  # Skinning weight along the body: zero at the peduncle, one at the fluke tip. The tail bends as a
  # continuous outline instead of pivoting on a cut, so there is no seam and no extra joint shape.
  $t = ($p.X - $thr) / ($tip - $thr)
  if ($t -lt 0.0) { $t = 0.0 } elseif ($t -gt 1.0) { $t = 1.0 }
  $w = [Math]::Pow($t, 1.6)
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
  $anim.Duration = [TimeSpan]::FromMilliseconds(1300)
  $anim.AutoReverse = $true
  $anim.RepeatBehavior = [System.Windows.Media.Animation.RepeatBehavior]::Forever
  $anim.EasingFunction = $ease
  $target.BeginAnimation($dp, $anim)
}

function New-WhaleWagGeometry([System.Windows.Media.PathGeometry]$source, [double]$swing) {
  # WPF has no SMIL, so the same idea is applied to the vector itself: every Bezier control point in
  # the tail gets a weighted PointAnimation. One closed figure stays one closed figure throughout.
  $thr = 162.4; $tip = 168.7; $px = 163.8; $py = 20.6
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

function New-PillOrb($ph) {
  # The identity mark is the DSH whale itself, cut out of the shell in silver: no glass bead, no
  # specular dot, no painted rim. The vector path is the same one the host uses in its welcome
  # wordmark; it is scaled into an 18 DIP slot so the silhouette stays crisp at any DPI.
  $wrap = New-Object System.Windows.Controls.Grid
  $wrap.Width = 18; $wrap.Height = 18
  $wrap.VerticalAlignment = [System.Windows.VerticalAlignment]::Center
  $scale = New-Object System.Windows.Media.ScaleTransform -ArgumentList 1.0, 1.0
  $wrap.RenderTransform = $scale
  $wrap.RenderTransformOrigin = New-Object System.Windows.Point -ArgumentList 0.5, 0.5

  $pathFile = Join-Path $PSScriptRoot 'assets\dsh-whale.path'
  if (Test-Path -LiteralPath $pathFile) {
    $d = (Get-Content -LiteralPath $pathFile -Raw).Trim()
    $source = [System.Windows.Media.PathGeometry]::CreateFromGeometry([System.Windows.Media.Geometry]::Parse($d))
    $shape = New-Object System.Windows.Shapes.Path
    $shape.Data = New-WhaleWagGeometry $source 18.0
    $shape.Width = 17; $shape.Height = 14
    $shape.Stretch = [System.Windows.Media.Stretch]::Uniform
    $shape.HorizontalAlignment = [System.Windows.HorizontalAlignment]::Center
    $shape.VerticalAlignment = [System.Windows.VerticalAlignment]::Center
    $shape.IsHitTestVisible = $false
    $silver = New-Object System.Windows.Media.LinearGradientBrush
    $silver.StartPoint = New-Object System.Windows.Point -ArgumentList 0.10, 0.0
    $silver.EndPoint = New-Object System.Windows.Point -ArgumentList 0.90, 1.0
    foreach ($s in @(
        @{ o = 0.00; c = @(255, 252, 253, 255) },
        @{ o = 0.26; c = @(255, 226, 232, 240) },
        @{ o = 0.52; c = @(255, 190, 201, 214) },
        @{ o = 0.76; c = @(255, 146, 158, 173) },
        @{ o = 1.00; c = @(255, 104, 116, 130) }
      )) {
      $gs = New-Object System.Windows.Media.GradientStop
      $gs.Color = [System.Windows.Media.Color]::FromArgb([byte]$s.c[0], [byte]$s.c[1], [byte]$s.c[2], [byte]$s.c[3])
      $gs.Offset = [double]$s.o
      [void]$silver.GradientStops.Add($gs)
    }
    $shape.Fill = $silver
    $shape.Stroke = New-Solid @(56, 62, 72) 0.55
    $shape.StrokeThickness = 0.35
    $shadow = New-Object System.Windows.Media.Effects.DropShadowEffect
    $shadow.Color = [System.Windows.Media.Color]::FromRgb(0, 0, 0)
    $shadow.Opacity = 0.50
    $shadow.BlurRadius = 2.2
    $shadow.ShadowDepth = 0.8
    $shape.Effect = $shadow
    [void]$wrap.Children.Add($shape)
  } else {
    Log 'whale path missing: worker\assets\dsh-whale.path'
  }

  $wrap.IsHitTestVisible = $false
  return @{ wrap = $wrap; scale = $scale; halo = $null; haloScale = $null }
}

function New-PillBars($ph) {
  # The information-dense shape: three bars in a fixed 18 DIP slot, so animating their heights never
  # re-measures the capsule.
  $panel = New-Object System.Windows.Controls.StackPanel
  $panel.Orientation = [System.Windows.Controls.Orientation]::Horizontal
  $panel.Height = 18
  $panel.VerticalAlignment = [System.Windows.VerticalAlignment]::Center
  $panel.Margin = New-Object System.Windows.Thickness -ArgumentList 0, 0, 10, 0
  $bars = New-Object System.Collections.Generic.List[object]
  for ($i = 0; $i -lt 3; $i++) {
    $bar = New-Object System.Windows.Shapes.Rectangle
    $bar.Width = 2.4
    $bar.Height = 5.0
    $bar.RadiusX = 1.2; $bar.RadiusY = 1.2
    $bar.Fill = (New-Solid $ph.base 0.92)
    $bar.VerticalAlignment = [System.Windows.VerticalAlignment]::Center
    $bar.Margin = New-Object System.Windows.Thickness -ArgumentList 0, 0, 2.6, 0
    $bar.IsHitTestVisible = $false
    [void]$panel.Children.Add($bar)
    [void]$bars.Add($bar)
  }
  return @{ panel = $panel; bars = $bars }
}

function New-PillMark([bool]$inverse) {
  # A 20 DIP rounded square with one letter: the quietest possible identity mark. On the inverse
  # capsule it flips to a black chip so the letter keeps its contrast.
  $chip = New-Object System.Windows.Controls.Border
  $chip.Width = 20; $chip.Height = 20
  $chip.CornerRadius = New-Object System.Windows.CornerRadius -ArgumentList 6
  $chip.Background = if ($inverse) { New-Solid @(10, 11, 13) 1.0 } else { New-Solid @(242, 245, 250) 1.0 }
  $chip.VerticalAlignment = [System.Windows.VerticalAlignment]::Center
  $chip.Margin = New-Object System.Windows.Thickness -ArgumentList 0, 0, 9, 0
  $chip.IsHitTestVisible = $false
  $letter = New-Object System.Windows.Controls.TextBlock
  $letter.Text = 'D'
  $letter.FontSize = 11.0
  $letter.FontWeight = [System.Windows.FontWeights]::Bold
  $letter.FontFamily = New-Object System.Windows.Media.FontFamily -ArgumentList $script:S.chosenFont
  $letter.Foreground = if ($inverse) { New-Solid @(242, 245, 250) 1.0 } else { New-Solid @(5, 6, 7) 1.0 }
  $letter.HorizontalAlignment = [System.Windows.HorizontalAlignment]::Center
  $letter.VerticalAlignment = [System.Windows.VerticalAlignment]::Center
  $chip.Child = $letter
  return $chip
}

function New-PillFloor {
  # The inner floor light lives in its own window-level layer instead of inside the text Border:
  # Border child layout kept centring it on the text row. Here every lobe is bottom-aligned in a
  # 100x12 grid, and Position-Pill pins that grid to the shell's inner floor.
  $floor = New-Object System.Windows.Controls.Grid
  $floor.Width = 84; $floor.Height = 10
  $floor.IsHitTestVisible = $false

  $anchor = New-Object System.Windows.Controls.Border
  $anchor.Width = 64; $anchor.Height = 4.5
  $anchor.HorizontalAlignment = [System.Windows.HorizontalAlignment]::Center
  $anchor.VerticalAlignment = [System.Windows.VerticalAlignment]::Bottom
  $anchor.Opacity = 0.68
  $anchor.IsHitTestVisible = $false
  $ab = New-Object System.Windows.Media.RadialGradientBrush
  $ab.Center = New-Object System.Windows.Point -ArgumentList 0.5, 1.0
  $ab.GradientOrigin = New-Object System.Windows.Point -ArgumentList 0.5, 1.0
  $ab.RadiusX = 0.5; $ab.RadiusY = 1.0
  foreach ($sp in @(
      @{ o = 0.00; a = 150 },
      @{ o = 0.45; a = 48 },
      @{ o = 1.00; a = 0 }
    )) {
    $gs = New-Object System.Windows.Media.GradientStop
    $gs.Color = [System.Windows.Media.Color]::FromArgb([byte]$sp.a, 242, 247, 253)
    $gs.Offset = [double]$sp.o
    [void]$ab.GradientStops.Add($gs)
  }
  $anchor.Background = $ab
  [void]$floor.Children.Add($anchor)

  $specs = @(
    @{ w = 30.0; h = 5.5;  ox = -14.0; oy = 0.0; a = 250; blur = 4.2; dx = 3.4; dur = 7200; o0 = 0.30; o1 = 0.60; delay = 0 },
    @{ w = 21.0; h = 3.6;  ox = -6.0;  oy = 0.3; a = 255; blur = 3.2; dx = 2.8; dur = 5600; o0 = 0.36; o1 = 0.68; delay = 540 },
    @{ w = 34.0; h = 6.4;  ox = 1.0;   oy = 0.0; a = 245; blur = 4.8; dx = 3.0; dur = 9100; o0 = 0.26; o1 = 0.56; delay = 260 },
    @{ w = 19.0; h = 3.2;  ox = 8.0;   oy = 0.6; a = 255; blur = 3.0; dx = 2.6; dur = 6100; o0 = 0.38; o1 = 0.70; delay = 900 },
    @{ w = 26.0; h = 4.6;  ox = 15.0;  oy = 0.2; a = 250; blur = 4.0; dx = 2.8; dur = 8200; o0 = 0.28; o1 = 0.58; delay = 1180 }
  )
  $ease = New-Object System.Windows.Media.Animation.SineEase
  $ease.EasingMode = [System.Windows.Media.Animation.EasingMode]::EaseInOut
  foreach ($sp in $specs) {
    $lobe = New-Object System.Windows.Controls.Border
    $lobe.Width = [double]$sp.w; $lobe.Height = [double]$sp.h
    $lobe.HorizontalAlignment = [System.Windows.HorizontalAlignment]::Center
    $lobe.VerticalAlignment = [System.Windows.VerticalAlignment]::Bottom
    $lobe.Margin = New-Object System.Windows.Thickness -ArgumentList 0, 0, 0, ([double]$sp.oy)
    $lobe.Opacity = [double]$sp.o0
    $lobe.IsHitTestVisible = $false
    $gb = New-Object System.Windows.Media.RadialGradientBrush
    $gb.Center = New-Object System.Windows.Point -ArgumentList 0.5, 1.0
    $gb.GradientOrigin = New-Object System.Windows.Point -ArgumentList 0.5, 1.0
    $gb.RadiusX = 0.5; $gb.RadiusY = 1.0
    foreach ($stop in @(
        @{ o = 0.00; a = [int]$sp.a },
        @{ o = 0.40; a = [int]([double]$sp.a * 0.38) },
        @{ o = 1.00; a = 0 }
      )) {
      $gs = New-Object System.Windows.Media.GradientStop
      $gs.Color = [System.Windows.Media.Color]::FromArgb([byte]$stop.a, 236, 244, 254)
      $gs.Offset = [double]$stop.o
      [void]$gb.GradientStops.Add($gs)
    }
    $lobe.Background = $gb
    $blur = New-Object System.Windows.Media.Effects.BlurEffect
    $blur.Radius = [double]$sp.blur
    $blur.KernelType = [System.Windows.Media.Effects.KernelType]::Gaussian
    $lobe.Effect = $blur
    $scale = New-Object System.Windows.Media.ScaleTransform -ArgumentList 1.0, 1.0
    $move = New-Object System.Windows.Media.TranslateTransform -ArgumentList ([double]$sp.ox), 0.0
    $group = New-Object System.Windows.Media.TransformGroup
    [void]$group.Children.Add($scale)
    [void]$group.Children.Add($move)
    $lobe.RenderTransform = $group
    $lobe.RenderTransformOrigin = New-Object System.Windows.Point -ArgumentList 0.5, 1.0
    $dur = [TimeSpan]::FromMilliseconds([double]$sp.dur)
    $delay = [TimeSpan]::FromMilliseconds([double]$sp.delay)
    $xa = New-Object System.Windows.Media.Animation.DoubleAnimation
    $xa.From = [double]$sp.ox - [double]$sp.dx; $xa.To = [double]$sp.ox + [double]$sp.dx
    $xa.Duration = $dur
    $xa.AutoReverse = $true
    $xa.RepeatBehavior = [System.Windows.Media.Animation.RepeatBehavior]::Forever
    $xa.EasingFunction = $ease
    $xa.BeginTime = $delay
    $move.BeginAnimation([System.Windows.Media.TranslateTransform]::XProperty, $xa)
    $ya = New-Object System.Windows.Media.Animation.DoubleAnimation
    $ya.From = 0.0; $ya.To = -1.2
    $ya.Duration = [TimeSpan]::FromMilliseconds([double]$sp.dur * 1.43)
    $ya.AutoReverse = $true
    $ya.RepeatBehavior = [System.Windows.Media.Animation.RepeatBehavior]::Forever
    $ya.EasingFunction = $ease
    $ya.BeginTime = $delay
    $move.BeginAnimation([System.Windows.Media.TranslateTransform]::YProperty, $ya)
    $sa = New-Object System.Windows.Media.Animation.DoubleAnimation
    $sa.From = 0.84; $sa.To = 1.16
    $sa.Duration = [TimeSpan]::FromMilliseconds([double]$sp.dur * 1.31)
    $sa.AutoReverse = $true
    $sa.RepeatBehavior = [System.Windows.Media.Animation.RepeatBehavior]::Forever
    $sa.EasingFunction = $ease
    $sa.BeginTime = $delay
    $scale.BeginAnimation([System.Windows.Media.ScaleTransform]::ScaleXProperty, $sa)
    $sya = New-Object System.Windows.Media.Animation.DoubleAnimation
    $sya.From = 0.92; $sya.To = 1.10
    $sya.Duration = [TimeSpan]::FromMilliseconds([double]$sp.dur * 1.09)
    $sya.AutoReverse = $true
    $sya.RepeatBehavior = [System.Windows.Media.Animation.RepeatBehavior]::Forever
    $sya.EasingFunction = $ease
    $sya.BeginTime = $delay
    $scale.BeginAnimation([System.Windows.Media.ScaleTransform]::ScaleYProperty, $sya)
    $oa = New-Object System.Windows.Media.Animation.DoubleAnimation
    $oa.From = [double]$sp.o0; $oa.To = [double]$sp.o1
    $oa.Duration = [TimeSpan]::FromMilliseconds([double]$sp.dur * 1.18)
    $oa.AutoReverse = $true
    $oa.RepeatBehavior = [System.Windows.Media.Animation.RepeatBehavior]::Forever
    $oa.EasingFunction = $ease
    $oa.BeginTime = $delay
    $lobe.BeginAnimation([System.Windows.UIElement]::OpacityProperty, $oa)
    [void]$floor.Children.Add($lobe)
  }
  return $floor
}

function Build-Pill($ph) {
  # Four shapes, one builder. `orb` and `mark` are compact single-line (44 DIP); `wave` and `inverse`
  # carry the progress line (56 DIP). `inverse` flips the whole capsule to paper so it stays legible
  # on a white wallpaper; everything else keeps DSH's black body.
  $style = [string]$script:S.pillStyle
  if ($style -eq '') { $style = 'orb' }
  $twoLine = ($style -eq 'wave' -or $style -eq 'inverse')
  $inverse = ($style -eq 'inverse')
  $border = New-Object System.Windows.Controls.Border
  $border.CornerRadius = New-Object System.Windows.CornerRadius -ArgumentList ($(if ($twoLine) { 25 } else { 22 }))
  $border.MinHeight = if ($twoLine) { 56 } else { 44 }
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
  $border.Padding = New-Object System.Windows.Thickness -ArgumentList 13, 0, 17, 0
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
  $grid.VerticalAlignment = [System.Windows.VerticalAlignment]::Center
  $c0 = New-Object System.Windows.Controls.ColumnDefinition
  $c0.Width = [System.Windows.GridLength]::Auto
  $c1 = New-Object System.Windows.Controls.ColumnDefinition
  $c1.Width = [System.Windows.GridLength]::Auto
  [void]$grid.ColumnDefinitions.Add($c0); [void]$grid.ColumnDefinitions.Add($c1)

  $orb = $null
  $bars = $null
  $indicator = $null
  switch ($style) {
    'orb'     { $orb = New-PillOrb $ph; $orb.wrap.Margin = New-Object System.Windows.Thickness -ArgumentList 0, 0, 9, 0; $indicator = $orb.wrap }
    'wave'    { $bars = New-PillBars $ph; $indicator = $bars.panel }
    'mark'    { $indicator = New-PillMark $false }
    'inverse' { $indicator = New-PillMark $true }
    default   { $orb = New-PillOrb $ph; $orb.wrap.Margin = New-Object System.Windows.Thickness -ArgumentList 0, 0, 9, 0; $indicator = $orb.wrap }
  }
  [System.Windows.Controls.Grid]::SetColumn($indicator, 0)
  [void]$grid.Children.Add($indicator)

  $stack = New-Object System.Windows.Controls.StackPanel
  $stack.Orientation = [System.Windows.Controls.Orientation]::Vertical
  $stack.VerticalAlignment = [System.Windows.VerticalAlignment]::Center
  $txt = New-Object System.Windows.Controls.TextBlock
  $txt.HorizontalAlignment = [System.Windows.HorizontalAlignment]::Left
  $txt.FontSize = 13.0
  $txt.FontFamily = New-Object System.Windows.Media.FontFamily -ArgumentList $script:S.chosenFont
  $fgT = $script:S.pillText; if ($null -eq $fgT) { $fgT = @(242, 245, 250) }
  if ($inverse) { $fgT = @(8, 9, 11) }
  $txt.Foreground = (New-Solid $fgT 1.0)
  # Two runs: the host name is the anchor (bold), the state is quiet underneath the same line.
  $brandRun = New-Object System.Windows.Documents.Run -ArgumentList $script:TEXT.brand
  $brandRun.FontWeight = [System.Windows.FontWeights]::Bold
  $restRun = New-Object System.Windows.Documents.Run -ArgumentList ''
  $restRun.Foreground = (New-Solid $fgT 0.74)
  [void]$txt.Inlines.Add($brandRun)
  [void]$txt.Inlines.Add($restRun)
  $sub = New-Object System.Windows.Controls.TextBlock
  $sub.HorizontalAlignment = [System.Windows.HorizontalAlignment]::Left
  $sub.FontSize = 10.5
  $sub.FontFamily = New-Object System.Windows.Media.FontFamily -ArgumentList $script:S.chosenFont
  $sub.Foreground = if ($inverse) { New-Solid @(90, 96, 104) 0.70 } else { New-Solid @(214, 221, 230) 0.62 }
  $sub.Margin = New-Object System.Windows.Thickness -ArgumentList 0, 1, 0, 0
  $sub.Text = ''
  $sub.Visibility = [System.Windows.Visibility]::Collapsed
  [void]$stack.Children.Add($txt)
  [void]$stack.Children.Add($sub)
  [System.Windows.Controls.Grid]::SetColumn($stack, 1)
  [void]$grid.Children.Add($stack)

  # The floor light sits on the inner lip of the shell, inset two DIP so it never reads as an outer
  # underline. It is its own full-size layer; the text grid only carries the orb and the runs.
  $root = New-Object System.Windows.Controls.Grid
  $root.ClipToBounds = $true
  [void]$root.Children.Add($grid)
  $floor = New-PillFloor
  $floor.VerticalAlignment = [System.Windows.VerticalAlignment]::Bottom
  $floor.Margin = New-Object System.Windows.Thickness -ArgumentList 0, 0, 0, 0
  [void]$root.Children.Add($floor)
  $border.Child = $root

  # Scale from slightly small and translucent: the island "opens" instead of popping in.
  $scale = New-Object System.Windows.Media.ScaleTransform -ArgumentList 0.90, 0.90
  $border.RenderTransform = $scale
  $border.RenderTransformOrigin = New-Object System.Windows.Point -ArgumentList 0.5, 0.5
  $border.Opacity = 0.0
  return @{
    border = $border; text = $txt; sub = $sub; scale = $scale; brandRun = $brandRun; restRun = $restRun
    orb = if ($null -ne $orb) { $orb.wrap } else { $null }
    orbScale = if ($null -ne $orb) { $orb.scale } else { $null }
    orbHalo = if ($null -ne $orb) { $orb.halo } else { $null }
    orbHaloScale = if ($null -ne $orb) { $orb.haloScale } else { $null }
    bars = if ($null -ne $bars) { $bars.bars } else { @() }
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
  # Two motions at different periods keep it organic: the glass breathes at 3.2 s and the halo blooms
  # at 2.6 s. There is no specular to orbit any more; the body gradient itself carries the material.
  $wrap = $script:S.pillOrb
  if ($null -eq $wrap) { return }
  $scale = $script:S.pillOrbScale
  $halo = $script:S.pillOrbHalo
  $haloScale = $script:S.pillOrbHaloScale
  if (-not $on) {
    try {
      $scale.BeginAnimation([System.Windows.Media.ScaleTransform]::ScaleXProperty, $null)
      $scale.BeginAnimation([System.Windows.Media.ScaleTransform]::ScaleYProperty, $null)
      if ($null -ne $halo) { $halo.BeginAnimation([System.Windows.UIElement]::OpacityProperty, $null) }
      if ($null -ne $haloScale) {
        $haloScale.BeginAnimation([System.Windows.Media.ScaleTransform]::ScaleXProperty, $null)
        $haloScale.BeginAnimation([System.Windows.Media.ScaleTransform]::ScaleYProperty, $null)
      }
    } catch { }
    $scale.ScaleX = 1.0; $scale.ScaleY = 1.0
    if ($null -ne $halo) { $halo.Opacity = 0.30 }
    if ($null -ne $haloScale) { $haloScale.ScaleX = 1.0; $haloScale.ScaleY = 1.0 }
    return
  }
  $ease = New-Object System.Windows.Media.Animation.SineEase
  $ease.EasingMode = [System.Windows.Media.Animation.EasingMode]::EaseInOut
  foreach ($axis in @([System.Windows.Media.ScaleTransform]::ScaleXProperty, [System.Windows.Media.ScaleTransform]::ScaleYProperty)) {
    $breathe = New-Object System.Windows.Media.Animation.DoubleAnimation
    $breathe.From = 0.96; $breathe.To = 1.04
    $breathe.Duration = [TimeSpan]::FromMilliseconds(3200)
    $breathe.AutoReverse = $true
    $breathe.RepeatBehavior = [System.Windows.Media.Animation.RepeatBehavior]::Forever
    $breathe.EasingFunction = $ease
    $scale.BeginAnimation($axis, $breathe)
  }
  if ($null -ne $halo) {
    $bloom = New-Object System.Windows.Media.Animation.DoubleAnimation
    $bloom.From = 0.24; $bloom.To = 0.62
    $bloom.Duration = [TimeSpan]::FromMilliseconds(2600)
    $bloom.AutoReverse = $true
    $bloom.RepeatBehavior = [System.Windows.Media.Animation.RepeatBehavior]::Forever
    $bloom.EasingFunction = $ease
    $halo.BeginAnimation([System.Windows.UIElement]::OpacityProperty, $bloom)
  }
  if ($null -ne $haloScale) {
    foreach ($axis in @([System.Windows.Media.ScaleTransform]::ScaleXProperty, [System.Windows.Media.ScaleTransform]::ScaleYProperty)) {
      $pulse = New-Object System.Windows.Media.Animation.DoubleAnimation
      $pulse.From = 0.92; $pulse.To = 1.10
      $pulse.Duration = [TimeSpan]::FromMilliseconds(2600)
      $pulse.AutoReverse = $true
      $pulse.RepeatBehavior = [System.Windows.Media.Animation.RepeatBehavior]::Forever
      $pulse.EasingFunction = $ease
      $haloScale.BeginAnimation($axis, $pulse)
    }
  }
}

function Start-PillBars([bool]$on) {
  # The wave style's own heartbeat: three bars at staggered delays, so the group reads as sound rather
  # than three independent dots. Off freezes them mid-height and lets the colour carry the state.
  $bars = @($script:S.pillBars)
  if ($bars.Count -eq 0) { return }
  $ease = New-Object System.Windows.Media.Animation.SineEase
  $ease.EasingMode = [System.Windows.Media.Animation.EasingMode]::EaseInOut
  $delays = @(0, 160, 320)
  for ($i = 0; $i -lt $bars.Count; $i++) {
    $bar = $bars[$i]
    if (-not $on) {
      try { $bar.BeginAnimation([System.Windows.FrameworkElement]::HeightProperty, $null) } catch { }
      $bar.Height = 5.0
      continue
    }
    $anim = New-Object System.Windows.Media.Animation.DoubleAnimation
    $anim.From = 4.0; $anim.To = 15.0
    $anim.Duration = [TimeSpan]::FromMilliseconds(620)
    $anim.AutoReverse = $true
    $anim.RepeatBehavior = [System.Windows.Media.Animation.RepeatBehavior]::Forever
    $anim.EasingFunction = $ease
    $anim.BeginTime = [TimeSpan]::FromMilliseconds($delays[$i % 3])
    $bar.BeginAnimation([System.Windows.FrameworkElement]::HeightProperty, $anim)
  }
}

function Clear-Canvas {
  if ($null -ne $script:S.canvas) { $script:S.canvas.Children.Clear() }
  $script:S.ring = @(); $script:S.bloom = @(); $script:S.outline = $null
  $script:S.pill = $null; $script:S.pillText = $null; $script:S.pillSub = $null
  $script:S.pillOrb = $null; $script:S.pillOrbScale = $null; $script:S.pillOrbHalo = $null; $script:S.pillOrbHaloScale = $null; $script:S.pillBars = @()
  $script:S.pillScale = $null; $script:S.pillBrandRun = $null; $script:S.pillRestRun = $null
  $script:S.halo = $null; $script:S.haloBlooms = @(); $script:S.haloOn = $false
  $script:S.haloCurs = $null; $script:S.haloShape = [IntPtr]::Zero
}

# Rebuilds the visual set for the current monitor geometry + phase. The Window object is never
# touched here, so the HWND (and hwndCreateCount) survives every phase change.
function Render-Layout {
  $m = $script:S.monitorBounds
  if ($null -eq $m) { return $false }
  $sc = [double]$script:S.scale
  if ($sc -le 0) { $sc = 1.0 }
  $W = [double]$m.w / $sc
  $H = [double]$m.h / $sc
  $T = [double]$CFG.ringPx / $sc
  $script:S.dipW = $W
  $script:S.dipH = $H
  $script:S.ringDip = $T
  $ph = $script:PH[$script:S.phase]
  if ($null -eq $ph) { $ph = $script:PH['acting'] }
  Clear-Canvas
  $ring = Build-Ring $W $H $T $ph
  foreach ($b in $ring.bloom) { [void]$script:S.canvas.Children.Add($b) }
  foreach ($b in $ring.bars) { [void]$script:S.canvas.Children.Add($b) }
  [void]$script:S.canvas.Children.Add($ring.hair)
  $script:S.ring = $ring.bars.ToArray()
  $script:S.bloom = $ring.bloom.ToArray()
  $script:S.outline = $ring.hair
  $p = Build-Pill $ph
  [void]$script:S.canvas.Children.Add($p.border)
  $script:S.pill = $p.border
  $script:S.pillText = $p.text
  $script:S.pillSub = $p.sub
  $script:S.pillOrb = $p.orb
  $script:S.pillOrbScale = $p.orbScale
  $script:S.pillOrbHalo = $p.orbHalo
  $script:S.pillOrbHaloScale = $p.orbHaloScale
  $script:S.pillBars = @($p.bars)
  $script:S.pillScale = $p.scale
  $script:S.pillBrandRun = $p.brandRun
  $script:S.pillRestRun = $p.restRun
  $halo = Build-Halo $ph $sc
  foreach ($it in $halo.items) { [void]$script:S.canvas.Children.Add($it) }
  $script:S.halo = $halo
  $script:S.haloOn = $false
  Update-PillText
  Start-PillIntro
  Start-PillOrb ($script:S.phase -eq 'acting' -and $script:S.pillStyle -eq 'orb')
  Start-PillBars ($script:S.phase -eq 'acting' -and $script:S.pillStyle -eq 'wave')
  Position-Halo
  return $true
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
  # Single line is the product: progress lives in the plugin panel, not on the capsule. Two styles
  # (wave, inverse) opt into the progress line; orb and mark keep it for the confirm layer only,
  # whose chord line is the only way to answer.
  $dense = ($script:S.pillStyle -eq 'wave' -or $script:S.pillStyle -eq 'inverse')
  $showSub = $sub.Length -gt 0 -and ($dense -or $script:S.textOverride -ne '')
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
        Log ('hwnd ' + [Int64]$script:S.hwnd + ' created, exStyles ' + (ExHex $script:S.exStyles))
      }
    } catch { Log ('SourceInitialized failed: ' + $_.Exception.Message) }
  })
  return $win
}

function Move-To-Monitor($m) {
  $sc = [double]$script:S.scale
  if ($sc -le 0) { $sc = 1.0 }
  $win = $script:S.win
  # WPF measures Left/Top/Width/Height in DIPs while the pipe speaks physical pixels.
  $win.Width = [double]$m.bounds.w / $sc
  $win.Height = [double]$m.bounds.h / $sc
  $win.Left = [double]$m.bounds.x / $sc
  $win.Top = [double]$m.bounds.y / $sc
}

# The window must land on the monitor to the pixel, so the scale is never trusted from one API:
# set the size, read the real GetWindowRect back, and re-derive the DIP->pixel factor from what the
# HWND actually did. Two passes converge; state reports the residual delta so a bad fit is visible.
function Fit-To-Monitor($m, [int]$maxPasses) {
  $win = $script:S.win
  if ($null -eq $win -or $null -eq $m) { return }
  $target = $m.bounds
  for ($pass = 1; $pass -le $maxPasses; $pass++) {
    try { $win.UpdateLayout() } catch { }
    $r = Get-WindowRect
    if ($null -eq $r) { return }
    $script:S.fitPasses = $pass
    $script:S.fitRect = $r
    $dw = [int]$target.w - [int]$r.w
    $dh = [int]$target.h - [int]$r.h
    $dx = [int]$target.x - [int]$r.x
    $dy = [int]$target.y - [int]$r.y
    $script:S.fitDelta = [ordered]@{ w = $dw; h = $dh; x = $dx; y = $dy }
    if ([Math]::Abs($dw) -le 1 -and [Math]::Abs($dh) -le 1 -and [Math]::Abs($dx) -le 1 -and [Math]::Abs($dy) -le 1) {
      $script:S.fitConverged = $true
      return
    }
    $script:S.fitConverged = $false
    # re-derive the factor from the observed geometry, then correct
    $sc = [double]$script:S.scale
    if ([double]$win.Width -gt 1) {
      $obs = [double]$r.w / [double]$win.Width
      if ($obs -gt 0.05 -and [Math]::Abs($obs - $sc) / $sc -gt 0.002) {
        $script:S.scale = $obs
        $sc = $obs
        Render-Layout | Out-Null      # ring / pill geometry is in DIPs, so rebuild it
      }
    }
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
  Move-To-Monitor $m
  if (-not $script:S.visible) {
    $win.Show()      # ShowActivated=false, so this never takes the foreground
    $script:S.visible = $true
  }
  Sync-Hwnd | Out-Null
  Fit-To-Monitor $m 3
  Sync-Hwnd | Out-Null
  Update-Pulse ([Diagnostics.Stopwatch]::GetTimestamp()) | Out-Null
  Start-HaloLoop
  return [IntPtr]$script:S.hwnd
}

function Hide-Overlay([string]$why) {
  if ($null -eq $script:S.win) {
    $script:S.visible = $false
    $script:S.phase = 'hidden'
    Stop-RenderLoop
    Stop-HaloLoop
    return
  }
  try { $script:S.win.Hide() } catch { Log ('hide threw: ' + $_.Exception.Message) }
  $script:S.visible = $false
  $script:S.hideCount += 1
  $script:S.phase = 'hidden'
  Stop-RenderLoop
  Stop-HaloLoop
  Log ('overlay hidden (' + $why + ')')
}

# ---------------------------------------------------------------- render loop / pulse
# Only ever called when DSH_INDICATOR_RENDER_HOOK=1. renderCallbacks counts real composition frames;
# framesRendered counts pulse updates pushed, from timer or render event whichever is driving.
function On-Frame {
  $script:S.renderCallbacks += 1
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
  # Subscribing to WPF's render event is only an OBSERVER, and an expensive one: measured on this
  # box it kept a 2560x1600 layered surface compositing at ~55 Hz even while only 4 updates a
  # second were pushed (14 pushes -> 189 callbacks in 3.4 s). Off by default, on for diagnostics.
  $hooked = $false
  if ($script:renderLoaded -and [int]$CFG.renderHook -eq 1) {
    try {
      [IndWpf]::StartRendering([System.Action]{ On-Frame })
      $hooked = [bool][IndWpf]::RenderingOn
    } catch {
      Log ('render subscription failed: ' + $_.Exception.Message)
    }
  }
  $script:S.renderHookOn = $hooked
  $script:S.renderDriver = if ($hooked) { 'dispatcher-timer+composition-render-event' } else { 'dispatcher-timer' }
  $script:S.renderOn = $true
}

function Stop-RenderLoop {
  if ($script:renderLoaded) { try { [IndWpf]::StopRendering() } catch { } }
  if ($null -ne $script:pulseTimer) { try { $script:pulseTimer.Stop() } catch { } }
  $script:S.renderOn = $false
  $script:S.renderHookOn = $false
}

$script:pulseTimer = $null
$script:haloTimer = $null

# The halo is decoupled from the 100 ms pulse: a dedicated ~16 ms loop repositions it with
# GetCursorPos, so it tracks the pointer without the one-beat lag a shared pulse tick would cause.
function Start-HaloLoop {
  if ($null -ne $script:haloTimer) { return }
  $t = New-Object System.Windows.Threading.DispatcherTimer
  $t.Interval = [TimeSpan]::FromMilliseconds(10)
  $t.Add_Tick({ Position-Halo })
  $t.Start()
  $script:haloTimer = $t
}
function Stop-HaloLoop {
  if ($null -ne $script:haloTimer) { try { $script:haloTimer.Stop() } catch { } ; $script:haloTimer = $null }
}

function Update-Pulse([Int64]$now) {
  $ph = $script:PH[$script:S.phase]
  $script:S.lastPulseMsWall = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
  if ($null -eq $ph) { return $false }
  $period = [double]$ph.periodMs
  if ($period -le 0) { $period = 2400.0 }
  $elapsed = [double](($now - $script:S.phaseStartTick) / 10000.0)
  $frac = ($elapsed % $period) / $period
  $wave = 0.5 - 0.5 * [Math]::Cos($frac * 2.0 * [Math]::PI)
  $alpha = [double]$ph.lo + ([double]$ph.hi - [double]$ph.lo) * $wave
  $script:S.appliedAlpha = $alpha
  $script:S.pulseOffset = $frac
  $script:S.pulseAlpha = [Math]::Round($alpha, 4)
  foreach ($b in $script:S.ring) { if ($null -ne $b) { $b.Opacity = $alpha } }
  if ($null -ne $script:S.outline) { $script:S.outline.Opacity = [Math]::Min(1.0, $alpha + 0.10) }
  $bloomAlpha = $alpha * 0.55
  foreach ($b in $script:S.bloom) { if ($null -ne $b) { $b.Opacity = $bloomAlpha } }
  # The capsule itself stays fully opaque (its entrance animation owns opacity); the orb carries the
  # breath, so the pill does not look like it is fading in and out of the wallpaper.
  if ($null -ne $script:S.pillOrb) { $script:S.pillOrb.Opacity = 0.80 + 0.20 * $wave }
  foreach ($bar in @($script:S.pillBars)) {
    if ($null -ne $bar) { $bar.Opacity = 0.62 + 0.38 * $wave }
  }
  return $true
}

# One pulse tick, from whatever source raised it. framesRendered counts ticks where a visual update
# was actually pushed; renderCallbacks counts composition frames WPF presented.
function Tick-Pulse {
  if ($script:S.closing -or -not $script:S.visible) { return }
  $now = [Diagnostics.Stopwatch]::GetTimestamp()
  $sinceMs = [double]$CFG.renderMs + 1
  if ($script:S.lastPulseStamp -ne 0) { $sinceMs = ($now - $script:S.lastPulseStamp) / 10000.0 }
  if ($sinceMs -lt [double]$CFG.renderMs) { return }
  $script:S.lastPulseStamp = $now
  $script:S.framesRendered += 1
  if (Update-Pulse $now) { $script:S.visualUpdates += 1 }
  Position-Halo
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
function Schedule-StoppedHide {
  if ($null -ne $script:stoppedTimer) { try { $script:stoppedTimer.Stop() } catch { } }
  $t = New-Object System.Windows.Threading.DispatcherTimer
  $t.Interval = [TimeSpan]::FromMilliseconds([double]$CFG.stoppedMs)
  $t.Add_Tick({
    try { $t.Stop() } catch { }
    if ($script:S.phase -eq 'stopped') { Hide-Overlay 'stopped auto-hide' }
  })
  $t.Start()
  $script:stoppedTimer = $t
}

function Set-PhaseInPlace([string]$phase) {
  if (-not $script:PH.ContainsKey($phase)) { Err 'bad_phase' ('unknown phase ' + (OneLine $phase)) }
  $changed = ([string]$script:S.phase -ne [string]$phase)
  $script:S.phase = $phase
  $script:S.phaseStartTick = [Diagnostics.Stopwatch]::GetTimestamp()
  if ($changed -and $script:S.built) { Render-Layout | Out-Null }   # recolour, same HWND
  Update-PillText
  $script:S.appliedAlpha = $null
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
  $rect = Rect-From-Args $A
  if ($null -eq $rect) {
    $prim = [System.Windows.Forms.Screen]::PrimaryScreen
    if ($null -eq $prim) { Err 'no_screen' 'no primary screen and no bounds given' }
    $b = $prim.Bounds
    $rect = [ordered]@{ x = [int]$b.X; y = [int]$b.Y; w = [int]$b.Width; h = [int]$b.Height }
  }
  $script:S.idleHideMs = IntArg $A 'idleHideMs' ([int]$CFG.idleMs)
  $phase = (StrArg $A 'phase' 'acting')
  if (-not $script:PH.ContainsKey($phase)) { Err 'bad_phase' ('unknown phase ' + (OneLine $phase)) }
  $pick = Pick-Monitor $rect
  $m = $pick.monitor
  if ($null -eq $m) { Err 'no_screen' 'monitor pick returned nothing' }
  $script:S.textOverride = (StrArg $A 'text' '')
  $script:S.subtext = (StrArg $A 'subtext' '')
  # The delivery mode decides whether the cursor halo may be drawn: only when 御屏 actually drives
  # the physical pointer (foreground, or auto which may fall back to it). In background the pointer
  # stays the user's own, so a halo there would follow their hand and misreport the action.
  $script:S.mode = (StrArg $A 'mode' 'background')
  if ($null -ne $script:stoppedTimer) { try { $script:stoppedTimer.Stop() } catch { } }
  $fgBefore = (Get-Fg)
  $hwndBefore = [Int64]$script:S.hwnd
  $prevPhase = [string]$script:S.phase
  $script:S.phase = $phase
  $script:S.phaseStartTick = [Diagnostics.Stopwatch]::GetTimestamp()
  Show-Overlay $m | Out-Null
  if ($phase -eq 'stopped') { Schedule-StoppedHide }
  if ($phase -eq 'hidden') { Hide-Overlay 'show asked for phase hidden' }
  Start-RenderLoop
  Sync-Hwnd | Out-Null
  $script:S.showCount += 1
  $script:S.straddle = [bool]$pick.straddle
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
    hwndCreateCount   = [Int64]$script:S.hwndCreateCount
    ms                = (Elapsed $t0)
  }
}

function Cmd-Beat($A) {
  $t0 = [Diagnostics.Stopwatch]::GetTimestamp()
  Sync-Hwnd | Out-Null
  $hwndBefore = [Int64]$script:S.hwnd
  if (-not $script:S.built -or $null -eq $script:S.monitorBounds) {
    # nothing to re-assert yet: paint on the primary so a heartbeat can always be seen
    $b = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
    $rect = [ordered]@{ x = [int]$b.X; y = [int]$b.Y; w = [int]$b.Width; h = [int]$b.Height }
    $pick = Pick-Monitor $rect
    Show-Overlay $pick.monitor | Out-Null
    Start-RenderLoop
  }
  $tx = ArgOf $A 'text'
  if ($null -ne $tx) { $script:S.textOverride = [string]$tx }
  $sb = ArgOf $A 'subtext'
  if ($null -ne $sb) { $script:S.subtext = [string]$sb }
  $md = ArgOf $A 'mode'
  if ($null -ne $md) { $script:S.mode = [string]$md }
  if ($null -ne $script:stoppedTimer) { try { $script:stoppedTimer.Stop() } catch { } }
  if ($script:S.phase -eq 'stopped') {
    Set-PhaseInPlace 'acting'
  } elseif (-not $script:S.visible) {
    $script:S.win.Show()
    $script:S.visible = $true
    Set-PhaseInPlace 'acting'
    Start-RenderLoop
  } else {
    Update-PillText
  }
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
    ms              = (Elapsed $t0)
  }
}

function Cmd-Phase($A) {
  $t0 = [Diagnostics.Stopwatch]::GetTimestamp()
  Sync-Hwnd | Out-Null
  $phase = (StrArg $A 'phase' '')
  if ([string]::IsNullOrEmpty($phase)) { Err 'bad_args' 'phase requires a phase name' }
  if (-not $script:PH.ContainsKey($phase)) { Err 'bad_phase' ('unknown phase ' + (OneLine $phase)) }
  if ($null -ne (ArgOf $A 'text')) { $script:S.textOverride = [string](ArgOf $A 'text') }
  else { $script:S.textOverride = '' }   # a phase change shows the phase's own wording
  $sb = ArgOf $A 'subtext'
  if ($null -ne $sb) { $script:S.subtext = [string]$sb }
  $hwndBefore = [Int64]$script:S.hwnd
  $wasVisible = [bool]$script:S.visible
  $autoHide = $null
  if ($phase -eq 'stopped') { $autoHide = [int]$CFG.stoppedMs }
  if ($phase -eq 'hidden') {
    Hide-Overlay 'phase hidden'
  } else {
    if ($null -eq $script:S.monitorBounds) {
      # never shown in this process: the primary monitor is the only sane default
      $b = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
      $rect = [ordered]@{ x = [int]$b.X; y = [int]$b.Y; w = [int]$b.Width; h = [int]$b.Height }
      $pick = Pick-Monitor $rect
      Show-Overlay $pick.monitor | Out-Null
    } elseif (-not $wasVisible) {
      $mm = [ordered]@{ index = [int]$script:S.monitorIndex; bounds = $script:S.monitorBounds; dpi = [int]$script:S.dpi }
      Show-Overlay $mm | Out-Null
    }
    Set-PhaseInPlace $phase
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
    autoHideAfterMs = $autoHide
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
  # sampling. The old probe read only the high bit ("is the key down at this instant"), so a
  # normal tap shorter than the host's 40 ms poll interval could be pressed and released
  # entirely between two probes and never seen - the "点 ESC 停止很慢" complaint. GetAsyncKeyState's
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
  beat     = 'Cmd-Beat'
  phase    = 'Cmd-Phase'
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
    if ($null -ne $styleArg -and $null -ne $styleArg.Value) {
      $st = [string]$styleArg.Value
      if (@('orb','wave','mark','inverse') -notcontains $st) {
        Send-Err $id 'bad_style' ('unknown capsule style ' + (OneLine $st))
        return $true
      }
      if ($st -ne [string]$script:S.pillStyle) { $script:S.pillStyle = $st; $lookDirty = $true }
    }
    if ($null -ne (ArgOf $A 'palette')) {
      Apply-Palette $A | Out-Null
      if ($script:S.lastPalette.applied) { $lookDirty = $true }
    }
    if ($lookDirty -and $script:S.built) { Render-Layout | Out-Null }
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
  if ($script:S.closing) { return }
  $script:S.closing = $true
  Log ('closing (' + $why + ')')
  try { Stop-RenderLoop } catch { }
  try { if ($null -ne $script:stoppedTimer) { $script:stoppedTimer.Stop() } } catch { }
  foreach ($t in $script:S.timers) { try { $t.Stop() } catch { } }
  if ($null -ne $script:S.win) {
    try { $script:S.win.Hide() } catch { }
    $script:S.visible = $false
    $aliveBefore = (Test-HwndAlive)
    try { $script:S.win.Close() } catch { Log ('window close threw: ' + $_.Exception.Message) }
    $aliveAfter = (Test-HwndAlive)
    Log ('hwnd ' + [Int64]$script:S.hwnd + ' IsWindow before close = ' + $aliveBefore + ', after close = ' + $aliveAfter)
  }
  try { $script:S.canvas = $null; $script:S.win = $null; $script:S.ring = @(); $script:S.bloom = @() } catch { }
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
$script:S.dispatcher = $script:dispatcher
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
      $script:S.autoHides += 1
      $script:S.stats.autoHides += 1
      Log ('idle ' + [Math]::Round($idle, 0) + ' ms > idleHideMs ' + $script:S.idleHideMs + ' -- auto-hiding')
      Hide-Overlay 'idle auto-hide'
    }
    if ($script:nativeLoaded -and [Int64]$script:S.hwnd -ne 0) {
      try {
        if ((Get-Fg) -eq [Int64]$script:S.hwnd) {
          $script:S.fgThefts += 1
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
