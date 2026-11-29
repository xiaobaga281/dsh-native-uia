# uia-worker.ps1 -- resident UI Automation RPC server for the DSH native-uia plugin.
#
# Transport: stdio, one JSON object per request line, one JSON object per response line.
# All responses are escaped to pure ASCII (\uXXXX for anything > 0x7E) because the pipe
# encoding between Node and powershell.exe is not guaranteed on Windows/Git-Bash.
# Diagnostics go to stderr ONLY; stdout carries nothing but response JSON.
#
# Run: powershell.exe -NoProfile -ExecutionPolicy Bypass -File uia-worker.ps1
# Requires: Windows PowerShell 5.1 (System.Windows.Automation managed UIA client).
#
# Safety model:
#   * every snapshot mints a fresh ref table and bumps a per-window revision
#   * refs whose revision is not the current revision of their window are refused
#   * commit_batch refuses everything when the supplied revision does not match
#   * background delivery only: no cursor motion, no SetForegroundWindow unless asked
#   * the pointer_* commands are the one opt-in physical channel: absolute SendInput only, and a
#     click or drag re-reads the window under the point and refuses unless `expect` matches it
$ErrorActionPreference = 'Stop'
Set-StrictMode -Off

$script:W = @{
  startTick     = [Diagnostics.Stopwatch]::GetTimestamp()
  windows       = @{}          # windowId -> window entry
  winByHwnd     = @{}          # hwnd(int) -> windowId
  refs          = @{}          # ref key -> ref entry
  refOrder      = New-Object System.Collections.Generic.List[string]
  winSeq        = 0
  refSeq        = 0
  snapSeq       = 0
  totalRefs     = 0
  maxRefs       = 4000
  dl            = [Int64]::MaxValue   # deadline tick for the request in flight
  lastPrepare   = $null
  # Side channel for descriptor matching: Find-ByDescriptor still returns the element (every caller
  # relies on that), and records here WHY it returned it. descriptor_match reads it back.
  lastMatch     = $null
  stats         = @{ commands = 0; snapshots = 0; actionsPerformed = 0; refused = 0; evictions = 0 }
  procNames     = @{}
  errors        = New-Object System.Collections.Generic.List[string]
  # How element actions (act / commit_batch) reach the desktop: background = UIA patterns only (safe
  # default, no cursor motion); auto = UIA first, pixel fallback when the element has no usable
  # pattern; foreground = always drive the physical pointer at the element's rect. Explicit
  # computer_click/type/key/scroll are always physical and ignore this.
  pointerMode   = 'background'
  # The verbs Do-Action / Invoke-UiaAction actually implement. prepare_batch validates against
  # this set so a typo is caught in the dry run instead of after a committed batch.
  actionNames   = @{
    invoke = $true; set_value = $true; text_append = $true; toggle = $true; select = $true
    expand = $true; collapse = $true; scroll_up = $true; scroll_down = $true; focus = $true
  }
}

# The ref ceiling is 4000 by default. DSH_UIA_MAX_REFS only exists so the test harness can
# prove the eviction path without having to mint 4000 refs; the Node side never sets it.
if ($env:DSH_UIA_MAX_REFS -match '^\d+$' -and [int]$env:DSH_UIA_MAX_REFS -ge 8) {
  $script:W.maxRefs = [int]$env:DSH_UIA_MAX_REFS
}

# stderr logging helper (defined before anything can use it; stdout is reserved for responses)
$script:stdErr = [Console]::Error
function Log($msg) {
  try { $script:stdErr.WriteLine('[uia-worker] ' + $msg) } catch { }
}

# ---------------------------------------------------------------- assemblies
$script:asmMs = 0
$t0 = [Diagnostics.Stopwatch]::GetTimestamp()
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Windows.Forms
$script:asmMs = [Math]::Round(([Diagnostics.Stopwatch]::GetTimestamp() - $t0) / 10000.0, 1)

$AE      = [System.Windows.Automation.AutomationElement]
$TW      = [System.Windows.Automation.TreeWalker]

# ---------------------------------------------------------------- native helper
$script:nativeSrc = @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;

public static class Native {
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern int GetSystemMetrics(int index);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
  // Window geometry: MoveWindow is enough for move and resize (same call, different intent) and
  // avoids SetWindowPos flags that differ per DPI awareness context.
  [DllImport("user32.dll")] public static extern bool MoveWindow(IntPtr h, int x, int y, int w, int hgt, bool repaint);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr hwnd, IntPtr hdcBlt, uint nFlags);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern IntPtr PostMessageW(IntPtr h, uint msg, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] public static extern IntPtr GetWindow(IntPtr h, uint cmd);
  [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr h, uint flags);
  [DllImport("user32.dll")] public static extern IntPtr GetDC(IntPtr h);
  [DllImport("user32.dll")] public static extern int ReleaseDC(IntPtr h, IntPtr dc);
  [DllImport("gdi32.dll")] public static extern bool BitBlt(IntPtr hdcDest, int xDest, int yDest, int w, int h, IntPtr hdcSrc, int xSrc, int ySrc, uint rop);
  // Whole-desktop capture: StretchBlt so one call serves both native 1:1 and a token-bounded
  // preview, with HALFTONE so downscaled text stays legible.
  [DllImport("gdi32.dll")] public static extern bool StretchBlt(IntPtr hdcDest, int xDest, int yDest, int wDest, int hDest, IntPtr hdcSrc, int xSrc, int ySrc, int wSrc, int hSrc, uint rop);
  [DllImport("gdi32.dll")] public static extern int SetStretchBltMode(IntPtr hdc, int mode);
  [DllImport("gdi32.dll")] public static extern bool SetBrushOrgEx(IntPtr hdc, int x, int y, IntPtr prev);

  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }

  public class CapResult {
    public string method = "none";
    public bool blank = true;
    public int width = 0;
    public int height = 0;
    public int distinct = 0;
    public byte[] png = null;
    public string error = "";
  }

  static int Distinct(Bitmap bmp, out bool allTransparent) {
    HashSet<int> seen = new HashSet<int>();
    allTransparent = true;
    int w = bmp.Width, h = bmp.Height;
    if (w <= 0 || h <= 0) return 0;
    int stepX = Math.Max(1, (int)(w / 90));
    int stepY = Math.Max(1, (int)(h / 90));
    BitmapData bd = bmp.LockBits(new Rectangle(0, 0, w, h), ImageLockMode.ReadOnly, PixelFormat.Format32bppArgb);
    try {
      int[] row = new int[w];
      for (int y = 0; y < h; y += stepY) {
        IntPtr ptr = IntPtr.Add(bd.Scan0, y * bd.Stride);
        Marshal.Copy(ptr, row, 0, w);
        for (int x = 0; x < w; x += stepX) {
          int c = row[x];
          if (((c >> 24) & 0xFF) != 0) allTransparent = false;
          if (!seen.Contains(c)) { seen.Add(c); if (seen.Count > 40) return seen.Count; }
        }
      }
    } finally { bmp.UnlockBits(bd); }
    return seen.Count;
  }

  /// Whole-desktop capture across the virtual screen (all monitors, negative origins included).
  /// computer_capture could only ever see ONE window, so anything the model needed from the rest
  /// of the screen — a second app, a dialog belonging to another process, the taskbar, a
  /// multi-monitor desktop — was simply absent ("设备屏幕截不全"). This captures the composed
  /// desktop as the user sees it, which is also the honest picture for a self-drawn app that
  /// PrintWindow cannot render.
  public static CapResult CaptureScreen(int maxDim) {
    CapResult res = new CapResult();
    // SM_XVIRTUALSCREEN=76 SM_YVIRTUALSCREEN=77 SM_CXVIRTUALSCREEN=78 SM_CYVIRTUALSCREEN=79.
    // The origin is NOT always 0:0 — a monitor placed left of the primary has a negative X.
    // This inline copy exists because C# cannot call the PowerShell Get-VirtScreen function, which
    // is the AUTHORITATIVE station-size measurement (measured fallback chain, screen_unknown on
    // failure); if the two ever disagree, fix Get-VirtScreen and mirror it here.
    int vx = GetSystemMetrics(76), vy = GetSystemMetrics(77);
    int vw = GetSystemMetrics(78), vh = GetSystemMetrics(79);
    if (vw <= 0 || vh <= 0) { res.error = "virtual screen reports no area (" + vw + "x" + vh + ")"; return res; }
    int w = vw, h = vh;
    if (maxDim > 0) {
      if (w > maxDim) { h = (int)((long)h * maxDim / w); w = maxDim; }
      if (h > maxDim) { w = (int)((long)w * maxDim / h); h = maxDim; }
    }
    if (w < 2) w = 2;
    if (h < 2) h = 2;
    res.width = w; res.height = h;
    using (Bitmap bmp = new Bitmap(w, h, PixelFormat.Format32bppArgb)) {
      using (Graphics g = Graphics.FromImage(bmp)) {
        // Copy from the virtual-screen origin, then let GDI+ scale to the requested bitmap size so
        // one capture serves both "native 1:1" (maxDim=0) and a token-bounded preview.
        IntPtr screen = GetDC(IntPtr.Zero);
        try {
          IntPtr hdc = g.GetHdc();
          try {
            // SetStretchBltMode + HALFTONE keeps downscaled text legible instead of aliasing it.
            SetStretchBltMode(hdc, 4); // HALFTONE
            SetBrushOrgEx(hdc, 0, 0, IntPtr.Zero);
            bool ok = StretchBlt(hdc, 0, 0, w, h, screen, vx, vy, vw, vh, 0x00CC0020u); // SRCCOPY
            if (!ok) res.error = "StretchBlt from the desktop returned false; ";
          } finally { g.ReleaseHdc(hdc); }
        } finally { ReleaseDC(IntPtr.Zero, screen); }
      }
      bool transparent;
      int d = Distinct(bmp, out transparent);
      res.method = "desktop-gdi";
      res.distinct = d;
      res.blank = (d <= 1 || transparent);
      res.png = ToPng(bmp);
      return res;
    }
  }

  /// Scale a whole native-size rendering down to the requested token budget.
  /// PrintWindow and BitBlt both paint at the WINDOW's real pixel size: drawing them into a
  /// pre-shrunk bitmap silently kept only the top-left corner of the frame, so every downscaled
  /// window capture was cropped at the right and bottom and every OCR coordinate taken from it
  /// was displaced. Capture at native size, then scale the complete frame.
  static Bitmap Fit(Bitmap src, int w, int h) {
    Bitmap dst = new Bitmap(w, h, PixelFormat.Format32bppArgb);
    using (Graphics g = Graphics.FromImage(dst)) {
      g.InterpolationMode = System.Drawing.Drawing2D.InterpolationMode.HighQualityBicubic;
      g.PixelOffsetMode = System.Drawing.Drawing2D.PixelOffsetMode.HighQuality;
      g.DrawImage(src, new Rectangle(0, 0, w, h));
    }
    return dst;
  }

  public static CapResult Capture(IntPtr hwnd, int maxDim) {
    CapResult res = new CapResult();
    RECT r;
    if (!GetWindowRect(hwnd, out r)) { res.error = "GetWindowRect failed"; return res; }
    // Native size is what the window paints at; the target size is only the token budget.
    int nw = r.Right - r.Left, nh = r.Bottom - r.Top;
    if (nw <= 1 || nh <= 1) { res.error = "window has no area (" + nw + "x" + nh + ")"; return res; }
    int w = nw, h = nh;
    // maxDim caps the longer edge to keep the PNG (and its tokens) bounded. maxDim <= 0 means
    // "native": capture at the window's real physical size, 1 image px = 1 screen px (scale = 1).
    if (maxDim > 0) {
      if (w > maxDim) { h = (int)((long)h * maxDim / w); w = maxDim; }
      if (h > maxDim) { w = (int)((long)w * maxDim / h); h = maxDim; }
    }
    if (w < 2) w = 2;
    if (h < 2) h = 2;
    res.width = w; res.height = h;

    bool transparent;
    // attempt 1: PrintWindow with PW_RENDERFULLCONTENT (2), painted at native size
    using (Bitmap full = new Bitmap(nw, nh, PixelFormat.Format32bppArgb)) {
      using (Graphics g = Graphics.FromImage(full)) {
        IntPtr hdc = g.GetHdc();
        bool ok = PrintWindow(hwnd, hdc, 2);
        g.ReleaseHdc();
        if (!ok) res.error = "PrintWindow(2) returned false; ";
      }
      int d = Distinct(full, out transparent);
      res.method = "printwindow-full"; res.distinct = d;
      res.blank = (d <= 1 || transparent);
      if (!res.blank) {
        using (Bitmap bmp = Fit(full, w, h)) { res.png = ToPng(bmp); }
        return res;
      }
    }
    // attempt 2: plain PrintWindow (0), also at native size
    using (Bitmap full2 = new Bitmap(nw, nh, PixelFormat.Format32bppArgb)) {
      using (Graphics g = Graphics.FromImage(full2)) {
        IntPtr hdc = g.GetHdc();
        PrintWindow(hwnd, hdc, 0);
        g.ReleaseHdc();
      }
      int d = Distinct(full2, out transparent);
      if (d > res.distinct) { res.distinct = d; }
      res.method = "printwindow";
      res.blank = (d <= 1 || transparent);
      if (!res.blank) {
        using (Bitmap bmp = Fit(full2, w, h)) { res.png = ToPng(bmp); }
        return res;
      }
    }
    // attempt 3: BitBlt from screen (only what is actually visible), native region then scaled
    using (Bitmap full3 = new Bitmap(nw, nh, PixelFormat.Format32bppArgb)) {
      IntPtr screen = GetDC(IntPtr.Zero);
      using (Graphics g = Graphics.FromImage(full3)) {
        IntPtr hdc = g.GetHdc();
        BitBlt(hdc, 0, 0, nw, nh, screen, r.Left, r.Top, 0x00CC0020u);
        g.ReleaseHdc();
      }
      ReleaseDC(IntPtr.Zero, screen);
      int d = Distinct(full3, out transparent);
      res.method = "bitblt"; res.distinct = d;
      res.blank = (d <= 1 || transparent);
      using (Bitmap bmp = Fit(full3, w, h)) { res.png = ToPng(bmp); }
      return res;
    }
  }

  static byte[] ToPng(Bitmap bmp) {
    using (MemoryStream ms = new MemoryStream()) {
      bmp.Save(ms, ImageFormat.Png);
      return ms.ToArray();
    }
  }

  public static string ProcName(int pid) {
    try { return Process.GetProcessById(pid).ProcessName; } catch { return ""; }
  }

  [DllImport("user32.dll")] static extern IntPtr SetProcessDpiAwarenessContext(IntPtr ctx);
  static int g_aware = 0;
  // 0 = not applied, 1 = SetProcessDPIAware (system aware), 2 = per-monitor v2 context
  public static int MakeAware() {
    if (g_aware != 0) return g_aware;
    try {
      IntPtr r = SetProcessDpiAwarenessContext(new IntPtr(-4)); // DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2
      if (r != IntPtr.Zero) { g_aware = 2; return g_aware; }
    } catch { }
    try { if (SetProcessDPIAware()) { g_aware = 1; return g_aware; } } catch { }
    return 0;
  }
  public static int Awareness { get { return g_aware; } }
  public static int PhysWidth { get { return GetSystemMetrics(0); } }
  public static int PhysHeight { get { return GetSystemMetrics(1); } }

  // ---- physical pointer channel ---------------------------------------------------------
  // Motion is SendInput with MOUSEEVENTF_ABSOLUTE only. SetCursorPos is deliberately NOT
  // declared anywhere in this file: a pointer that is placed instead of moved produces one
  // observable position instead of a trajectory, and the whole point of this channel is that
  // the trajectory can be measured by an independent sampler.
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int x; public int y; }

  [StructLayout(LayoutKind.Sequential)]
  public struct MOUSEINPUT {
    public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo;
  }
  [StructLayout(LayoutKind.Sequential)]
  public struct KEYBDINPUT {
    public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo;
  }
  // Both arms share offset 0 in an explicit union so Marshal.SizeOf(INPUT) stays the native
  // 40 bytes (x64) for mouse AND keyboard events -- SendInput rejects a cbSize that disagrees with
  // sizeof(INPUT), so the keyboard path must reuse the same union, not a smaller struct.
  [StructLayout(LayoutKind.Explicit)]
  public struct INPUTUNION { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; }
  [StructLayout(LayoutKind.Sequential)]
  public struct INPUT { public uint type; public INPUTUNION u; }

  [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT p);
  [DllImport("user32.dll")] public static extern short GetAsyncKeyState(int vKey);
  [DllImport("user32.dll")] public static extern IntPtr WindowFromPoint(POINT p);
  [DllImport("user32.dll", SetLastError = true)] public static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr h, System.Text.StringBuilder buf, int max);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassNameW(IntPtr h, System.Text.StringBuilder buf, int max);
  [DllImport("winmm.dll")] public static extern uint timeBeginPeriod(uint ms);
  [DllImport("winmm.dll")] public static extern uint timeEndPeriod(uint ms);

  const uint MF_MOVE = 0x0001u;
  const uint MF_LDOWN = 0x0002u, MF_LUP = 0x0004u;
  const uint MF_RDOWN = 0x0008u, MF_RUP = 0x0010u;
  const uint MF_MDOWN = 0x0020u, MF_MUP = 0x0040u;
  const uint MF_ABSOLUTE = 0x8000u;
  const uint MF_VIRTUALDESK = 0x4000u;
  const uint KF_UNICODE = 0x0004u, KF_KEYUP = 0x0002u;

  public static int InputByteSize { get { return Marshal.SizeOf(typeof(INPUT)); } }

  static INPUT MkMouse(int dx, int dy, uint flags, uint data) {
    INPUT i = new INPUT();
    i.type = 0u;                       // INPUT_MOUSE
    i.u.mi.dx = dx; i.u.mi.dy = dy;
    i.u.mi.mouseData = data; i.u.mi.dwFlags = flags;
    i.u.mi.time = 0u; i.u.mi.dwExtraInfo = IntPtr.Zero;
    return i;
  }

  static INPUT MkKey(ushort vk, ushort scan, uint flags) {
    INPUT i = new INPUT();
    i.type = 1u;                       // INPUT_KEYBOARD
    i.u.ki.wVk = vk; i.u.ki.wScan = scan; i.u.ki.dwFlags = flags;
    i.u.ki.time = 0u; i.u.ki.dwExtraInfo = IntPtr.Zero;
    return i;
  }

  // Type a string into the focused control via KEYEVENTF_UNICODE: each UTF-16 code unit is sent as a
  // down+up pair. This is the only SendInput path that types CJK reliably (VK/SendKeys cannot), which
  // is what "type 你好 into WeChat's box" needs. Returns the number of INPUT events the OS accepted.
  public static int SendUnicode(string s) {
    if (string.IsNullOrEmpty(s)) return 0;
    System.Collections.Generic.List<INPUT> list = new System.Collections.Generic.List<INPUT>();
    foreach (char c in s) {
      list.Add(MkKey(0, c, KF_UNICODE));
      list.Add(MkKey(0, c, KF_UNICODE | KF_KEYUP));
    }
    INPUT[] arr = list.ToArray();
    return (int)SendInput((uint)arr.Length, arr, Marshal.SizeOf(typeof(INPUT)));
  }

  // Every event on this path carries ABSOLUTE|VIRTUALDESK|MOVE plus the button bit, so the
  // pointer position is asserted by the same event that presses or releases: a button event
  // can never land somewhere other than the point the caller asked for.
  static uint AbsEvent(int nx, int ny, uint buttonFlags) {
    INPUT[] a = new INPUT[] { MkMouse(nx, ny, MF_ABSOLUTE | MF_VIRTUALDESK | MF_MOVE | buttonFlags, 0u) };
    return SendInput((uint)a.Length, a, Marshal.SizeOf(typeof(INPUT)));
  }

  public static uint AbsMove(int nx, int ny) { return AbsEvent(nx, ny, 0u); }

  public static int DownFlag(string button) {
    if (button == "right") return (int)MF_RDOWN;
    if (button == "middle") return (int)MF_MDOWN;
    return (int)MF_LDOWN;
  }
  public static int UpFlag(string button) {
    if (button == "right") return (int)MF_RUP;
    if (button == "middle") return (int)MF_MUP;
    return (int)MF_LUP;
  }
  public static uint AbsButtonDown(int nx, int ny, string button) { return AbsEvent(nx, ny, (uint)DownFlag(button)); }
  public static uint AbsButtonUp(int nx, int ny, string button) { return AbsEvent(nx, ny, (uint)UpFlag(button)); }

  const uint MF_WHEEL = 0x0800u, MF_HWHEEL = 0x1000u;
  // Wheel events also carry ABSOLUTE|VIRTUALDESK|MOVE so the scroll happens at the asserted point,
  // same guarantee as the button events. delta is in WHEEL_DELTA units (120/notch), negative = down/left.
  public static uint AbsWheel(int nx, int ny, int delta) {
    INPUT[] a = new INPUT[] { MkMouse(nx, ny, MF_ABSOLUTE | MF_VIRTUALDESK | MF_MOVE | MF_WHEEL, (uint)delta) };
    return SendInput((uint)a.Length, a, Marshal.SizeOf(typeof(INPUT)));
  }
  public static uint AbsHWheel(int nx, int ny, int delta) {
    INPUT[] a = new INPUT[] { MkMouse(nx, ny, MF_ABSOLUTE | MF_VIRTUALDESK | MF_MOVE | MF_HWHEEL, (uint)delta) };
    return SendInput((uint)a.Length, a, Marshal.SizeOf(typeof(INPUT)));
  }
  // VK key down/up for control keys and hotkeys (Enter/Tab/arrows/Ctrl+C...). KEYEVENTF_KEYUP = 0x2.
  public static uint KeyDownVk(int vk) { INPUT[] a = new INPUT[] { MkKey((ushort)vk, 0, 0u) }; return SendInput((uint)a.Length, a, Marshal.SizeOf(typeof(INPUT))); }
  public static uint KeyUpVk(int vk) { INPUT[] a = new INPUT[] { MkKey((ushort)vk, 0, KF_KEYUP) }; return SendInput((uint)a.Length, a, Marshal.SizeOf(typeof(INPUT))); }

  // one GetCursorPos call, both axes: [0]=x [1]=y, physical pixels for a DPI-aware worker
  public static int[] CursorXY() {
    POINT p = new POINT();
    try { if (!GetCursorPos(out p)) return new int[] { -1, -1 }; } catch { return new int[] { -1, -1 }; }
    return new int[] { p.x, p.y };
  }

  public class HitInfo {
    public long hit = 0; public long root = 0; public long pid = 0;
    public string hitClass = ""; public string rootClass = ""; public string title = "";
  }
  // What is actually under a screen point right now. The overlay windows this plugin draws are
  // WS_EX_TRANSPARENT, so WindowFromPoint skips them and the answer is the real target window.
  public static HitInfo HitTest(int x, int y) {
    HitInfo r = new HitInfo();
    POINT p = new POINT(); p.x = x; p.y = y;
    IntPtr h = IntPtr.Zero;
    try { h = WindowFromPoint(p); } catch { h = IntPtr.Zero; }
    r.hit = (h == IntPtr.Zero ? 0 : h.ToInt64());
    IntPtr root = RootOf(h);
    r.root = (root == IntPtr.Zero ? 0 : root.ToInt64());
    r.hitClass = ClassOf(h);
    r.rootClass = ClassOf(root);
    r.title = TitleOf(root);
    uint pid = 0;
    try { GetWindowThreadProcessId(root, out pid); } catch { pid = 0; }
    r.pid = pid;
    return r;
  }

  public static IntPtr WindowUnder(int x, int y) {
    POINT p = new POINT(); p.x = x; p.y = y;
    try { return WindowFromPoint(p); } catch { return IntPtr.Zero; }
  }
  public static IntPtr RootOf(IntPtr h) {
    if (h == IntPtr.Zero) return IntPtr.Zero;
    try { IntPtr r = GetAncestor(h, 2u); return (r == IntPtr.Zero) ? h : r; } catch { return h; }
  }
  // self-or-descendant: is `node` the ancestor itself or living inside it (GA_PARENT walk)?
  public static bool IsSelfOrDescendant(IntPtr node, IntPtr ancestor) {
    if (node == IntPtr.Zero || ancestor == IntPtr.Zero) return false;
    IntPtr cur = node;
    for (int i = 0; i < 40 && cur != IntPtr.Zero; i++) {
      if (cur == ancestor) return true;
      IntPtr par;
      try { par = GetAncestor(cur, 1u); } catch { break; }   // GA_PARENT
      if (par == IntPtr.Zero || par == cur) break;
      cur = par;
    }
    return false;
  }
  public static string TitleOf(IntPtr h) {
    if (h == IntPtr.Zero) return "";
    System.Text.StringBuilder sb = new System.Text.StringBuilder(512);
    try { GetWindowTextW(h, sb, sb.Capacity); } catch { return ""; }
    return sb.ToString();
  }
  public static string ClassOf(IntPtr h) {
    if (h == IntPtr.Zero) return "";
    System.Text.StringBuilder sb = new System.Text.StringBuilder(256);
    try { GetClassNameW(h, sb, sb.Capacity); } catch { return ""; }
    return sb.ToString();
  }

  // win32 truth about where the input focus and the caret actually are. Used to prove that a
  // physical click landed in a document, rather than only proving that an event was queued.
  [StructLayout(LayoutKind.Sequential)]
  public struct GUITHREADINFO {
    public int cbSize; public int flags;
    public IntPtr hwndActive; public IntPtr hwndFocus; public IntPtr hwndCapture;
    public IntPtr hwndMenuOwner; public IntPtr hwndMoveSize; public IntPtr hwndCaret;
    public RECT rcCaret;
  }
  [DllImport("user32.dll")] public static extern bool GetGUIThreadInfo(uint idThread, out GUITHREADINFO r);
  [DllImport("user32.dll")] public static extern bool ClientToScreen(IntPtr h, ref POINT p);
  // rcCaret is client-relative for some providers (Win11 Notepad's RichEditD2DPT is one) and
  // screen-absolute for others, so both readings are returned and the caller can tell which one
  // lines up with the element it is looking at.
  public static int[] ClientToScreenPt(long hwnd, int x, int y) {
    POINT p = new POINT(); p.x = x; p.y = y;
    try { if (hwnd != 0 && ClientToScreen(new IntPtr(hwnd), ref p)) return new int[] { p.x, p.y }; } catch { }
    return new int[] { x, y };
  }

  public class CaretInfo {
    public long hwndFocus = 0; public long hwndCaret = 0; public long tid = 0;
    public int x = 0; public int y = 0; public int w = 0; public int h = 0;
    public int sx = 0; public int sy = 0;
    public bool hasCaret = false;
  }
  // The second instrument for "the click landed": UIA reports which element has focus,
  // GetGUIThreadInfo reports which window owns the caret and where the system put it.
  public static CaretInfo FindCaret(int pid) {
    CaretInfo r = new CaretInfo();
    try {
      Process p = Process.GetProcessById(pid);
      foreach (ProcessThread pt in p.Threads) {
        GUITHREADINFO g = new GUITHREADINFO();
        g.cbSize = Marshal.SizeOf(typeof(GUITHREADINFO));
        bool got = false;
        try { got = GetGUIThreadInfo((uint)pt.Id, out g); } catch { got = false; }
        if (!got) continue;
        if (g.hwndFocus == IntPtr.Zero && g.hwndCaret == IntPtr.Zero) continue;
        r.hwndFocus = g.hwndFocus.ToInt64();
        r.hwndCaret = g.hwndCaret.ToInt64();
        r.x = g.rcCaret.Left; r.y = g.rcCaret.Top;
        r.w = g.rcCaret.Right - g.rcCaret.Left; r.h = g.rcCaret.Bottom - g.rcCaret.Top;
        int[] sc = ClientToScreenPt(r.hwndCaret, r.x, r.y);
        r.sx = sc[0]; r.sy = sc[1];
        r.tid = pt.Id;
        r.hasCaret = (g.hwndCaret != IntPtr.Zero);
        if (g.hwndCaret != IntPtr.Zero) break;   // prefer the thread that actually owns a caret
      }
    } catch { }
    return r;
  }
}
'@
$script:nativeMs = 0
$t0 = [Diagnostics.Stopwatch]::GetTimestamp()
$script:nativeLoaded = $false
$script:dpiMode = 0
try {
  Add-Type -TypeDefinition $script:nativeSrc -ReferencedAssemblies @('System.Drawing', 'System.Core') -ErrorAction Stop
  $script:nativeLoaded = $true
} catch {
  Log ('Add-Type native helper failed: ' + $_.Exception.Message)
}
if ($script:nativeLoaded) {
  try { $script:dpiMode = [Native]::MakeAware() } catch { Log ('MakeAware threw: ' + $_.Exception.Message) }
}
$script:nativeMs = [Math]::Round(([Diagnostics.Stopwatch]::GetTimestamp() - $t0) / 10000.0, 1)

# ---------------------------------------------------------------- framing / io
$script:utf8NoBom = New-Object System.Text.UTF8Encoding($false)
try {
  [Console]::InputEncoding = $script:utf8NoBom
  [Console]::OutputEncoding = $script:utf8NoBom
} catch { }

# The stdio JSON helpers (Esc/JsonOf/OneLine/Err/ArgOf/IntArg/StrArg/BoolArg/Dict/
# Split-Err) are shared verbatim with indicator-server.ps1 via ps-stdio.ps1; the
# escaping contract ("absent vs null" fields, 7-bit clean pipe) is documented there.
# Send-Ok/Send-Err stay here: they write $script:W.stats, which is worker-owned.
. (Join-Path $PSScriptRoot 'ps-stdio.ps1')

function Send-Ok($id, $result) {
  $script:W.stats.commands += 1
  $r = [ordered]@{ id = $id; ok = $true }
  if ($null -ne $result) { $r['result'] = $result }
  $r['stats'] = $script:W.stats
  [Console]::Out.Write((JsonOf $r))
  [Console]::Out.Write("`n")
  [Console]::Out.Flush()
}

function Send-Err($id, $code, $message) {
  $script:W.stats.commands += 1
  $script:W.stats.refused += 1
  $r = [ordered]@{ id = $id; ok = $false; code = [string]$code; error = (OneLine $message) }
  $r['stats'] = $script:W.stats
  [Console]::Out.Write((JsonOf $r))
  [Console]::Out.Write("`n")
  [Console]::Out.Flush()
}

function ListOf($o) {
  if ($null -eq $o) { return @() }
  if ($o -is [System.Collections.IEnumerable] -and -not ($o -is [string])) { return @($o) }
  return @($o)
}

# deadline helpers -------------------------------------------------------------
function TickNow { return [Diagnostics.Stopwatch]::GetTimestamp() }
function MsFrom($startTick) { return [Math]::Round(([Diagnostics.Stopwatch]::GetTimestamp() - $startTick) / 10000.0, 1) }
function Set-Deadline($ms) {
  if ($ms -le 0) { $script:W.dl = [Int64]::MaxValue } else { $script:W.dl = (TickNow) + ([Int64]$ms * 10000) }
}
function Test-Deadline($what) {
  if ($script:W.dl -ne [Int64]::MaxValue -and (TickNow) -gt $script:W.dl) {
    Err 'deadline_exceeded' ("budget exhausted during " + $what)
  }
}
function BudgetLeftMs {
  if ($script:W.dl -eq [Int64]::MaxValue) { return 9.0E+14 }
  $left = ($script:W.dl - (TickNow)) / 10000.0
  if ($left -lt 0) { return 0 }
  return [Math]::Round($left, 1)
}

Log ("ready ps=" + $PSVersionTable.PSVersion.ToString() + " assemblies=" + $script:asmMs + 'ms native=' + $script:nativeMs + 'ms pid=' + $PID)

# ---------------------------------------------------------------- uiA plumbing
$script:ctCache = @{}
function ControlTypeName($ct) {
  if ($null -eq $ct) { return 'Unknown' }
  $key = $null
  try { $key = $ct.Id } catch { }
  # Some providers return a partial ControlType with no Id. Hashtable.Item(null) throws,
  # and unknown types must not poison the shared cache for later, healthy nodes.
  if ($null -ne $key -and $script:ctCache.ContainsKey($key)) { return $script:ctCache[$key] }
  $n = ''
  try { $n = [string]$ct.ProgrammaticName } catch { }
  if ($n -ne '') { $n = ($n -split '\.')[-1] }
  if ([string]::IsNullOrEmpty($n)) { return 'Unknown' }
  if ($null -ne $key) { $script:ctCache[$key] = $n }
  return $n
}

$script:patCache = @{}
# GetSupportedPatterns() returns AutomationPattern objects (NOT AutomationPatternInfo): the
# usable name is $q.ProgrammaticName, shaped "ValuePatternIdentifiers.Pattern"; $q.Id is a bare
# int (10002) and has no ProgrammaticName, so reading $q.Id.ProgrammaticName yields '' and every
# node used to report an empty pattern list.
#
# The COM call itself cannot be avoided (78% of nodes in a real tree are interactive, so filtering
# by type saves nothing), but the string work after it can: the same control type yields the same
# pattern set, and a 300-node tree is mostly repeats of a handful of types. Caching by the pattern
# signature keeps the per-node cost at the one round-trip instead of round-trip + regex + dedupe.
$script:patSetCache = @{}
function PatternsOf($el) {
  # Cached elements (snapshot subtree / find_text scan) build the list from the cached
  # availability with no cross-process round-trip; anything without a usable cache keeps the
  # live GetSupportedPatterns path below (the fallback is reserved for cache-read failures, and
  # the mock/test harnesses stub this whole function out).
  try {
    $cached = Cached-PatternsOf $el
    if ($null -ne $cached) { return ,$cached }
  } catch { }
  $names = @()
  try {
    $sp = $el.GetSupportedPatterns()
    if ($null -ne $sp) {
      # Build the signature cheaply, then look the friendly list up once per distinct signature.
      # Every value that reaches a Hashtable key or a List[string] is normalised to a non-empty
      # string first: a provider that reports a pattern with no ProgrammaticName and no Id used to
      # put $null into both, and Hashtable indexing with $null throws "Key cannot be null" — which
      # surfaced as a whole snapshot failing with internal_error.
      $sigParts = New-Object System.Collections.Generic.List[string]
      foreach ($q in $sp) {
        $pk = ''
        try { $pk = [string]$q.ProgrammaticName } catch { $pk = '' }
        if ([string]::IsNullOrEmpty($pk)) {
          $qid = -1
          try { $qid = [int]$q.Id } catch { $qid = -1 }
          $pk = 'id:' + $qid
        }
        $sigParts.Add($pk) | Out-Null
      }
      $sig = ($sigParts | Sort-Object) -join '|'
      if ($sig -ne '') {
        $hit = $script:patSetCache[$sig]
        if ($null -ne $hit) { return ,$hit }
      }
      foreach ($pk in $sigParts) {
        if ([string]::IsNullOrEmpty($pk)) { continue }
        $friendly = $null
        if ($script:patCache.ContainsKey($pk)) { $friendly = $script:patCache[$pk] }
        if ($null -eq $friendly) {
          if ($pk -match '^(.*?)PatternIdentifiers\.Pattern$') {
            $friendly = $matches[1]
          } else {
            $n = ($pk -split '\.')[-1]
            $n = $n -replace 'Pattern$', ''
            $n = $n -replace 'Identifiers$', ''
            $friendly = $n
          }
          if ([string]::IsNullOrEmpty($friendly)) { continue }
          $script:patCache[$pk] = $friendly
        }
        if ($friendly -ne '' -and ($names -notcontains $friendly)) { $names += $friendly }
      }
      # Remember this exact pattern set for the next node that has the same one. Bounded: a
      # long-lived worker walking many windows must not grow this without limit.
      if ($sig -ne '' -and $script:patSetCache.Count -lt 512) { $script:patSetCache[$sig] = $names }
    }
  } catch { }
  return ,$names
}

# The pattern list of a CACHED element (one that came back from GetUpdatedCache or from a walker
# request overload): built from the cached Is*PatternAvailable properties — zero cross-process
# calls. Returns $null when the element carries no usable cache (a live element throws on
# GetCachedPropertyValue), which is the caller's signal to fall back to the live
# GetSupportedPatterns path. Every Is*PatternAvailableProperty the managed client has IS cached
# (probe-verified: all exist; IsLegacyIAccessiblePatternAvailableProperty does not — there is no
# managed wrapper type for that pattern, so it can neither be requested nor reported here, and
# LegacyIAccessible is deliberately absent from a cached pattern list: the capability table
# computer_act checks (tools.js NEEDED) never names it and the rendered tree filters patterns
# through ACTIONABLE, which never showed it either).
$script:cachedPatProps = @(
  'IsDockPatternAvailableProperty', 'IsExpandCollapsePatternAvailableProperty', 'IsGridItemPatternAvailableProperty',
  'IsGridPatternAvailableProperty', 'IsInvokePatternAvailableProperty', 'IsItemContainerPatternAvailableProperty',
  'IsMultipleViewPatternAvailableProperty', 'IsRangeValuePatternAvailableProperty', 'IsScrollItemPatternAvailableProperty',
  'IsScrollPatternAvailableProperty', 'IsSelectionItemPatternAvailableProperty', 'IsSelectionPatternAvailableProperty',
  'IsTableItemPatternAvailableProperty', 'IsTablePatternAvailableProperty', 'IsTextPatternAvailableProperty',
  'IsTogglePatternAvailableProperty', 'IsTransformPatternAvailableProperty', 'IsValuePatternAvailableProperty',
  'IsWindowPatternAvailableProperty'
)
function Cached-PatternsOf($el) {
  if ($null -eq $el) { return $null }
  $names = @()
  $any = $false
  foreach ($p in $script:cachedPatProps) {
    $v = $null
    try { $v = $el.GetCachedPropertyValue([System.Windows.Automation.AutomationElement]::$p) } catch { return $null }
    $any = $true
    if ($v -is [bool] -and $v) {
      $n = ([string]$p) -replace '^Is', '' -replace 'PatternAvailableProperty$', ''
      if ($n -ne '' -and ($names -notcontains $n)) { $names += $n }
    }
  }
  if (-not $any) { return $null }
  return $names
}

$patternTypes = @{
  Invoke            = [System.Windows.Automation.InvokePattern]
  Value             = [System.Windows.Automation.ValuePattern]
  Toggle            = [System.Windows.Automation.TogglePattern]
  SelectionItem     = [System.Windows.Automation.SelectionItemPattern]
  ExpandCollapse    = [System.Windows.Automation.ExpandCollapsePattern]
  Scroll            = [System.Windows.Automation.ScrollPattern]
  RangeValue        = [System.Windows.Automation.RangeValuePattern]
  Window            = [System.Windows.Automation.WindowPattern]
  Transform         = [System.Windows.Automation.TransformPattern]
  Text              = [System.Windows.Automation.TextPattern]
  GridItem          = [System.Windows.Automation.GridItemPattern]
}

function GetPattern($el, $name) {
  if (-not $patternTypes.ContainsKey($name)) { return $null }
  try {
    $p = $el.GetCurrentPattern($patternTypes[$name]::Pattern)
    if ($null -eq $p) { return $null }
    return $p
  } catch { return $null }
}

# Same lookup as GetPattern, but the pattern OBJECT is kept on the ref record. The act sequence
# before → action → after used to call GetCurrentPattern for the SAME pattern three times (three
# cross-process round-trips for one set_value). Invalidated by Resolve-Ref on rebind, because the
# cached object is bound to the element it was fetched from.
function Get-RefPattern($re, $name) {
  if ($null -eq $re) { return $null }
  if ($null -eq $re.patCache) { $re.patCache = @{} }
  if ($re.patCache.ContainsKey($name)) { return $re.patCache[$name] }
  $p = GetPattern $re.ae $name
  $re.patCache[$name] = $p
  return $p
}

function RectOf($cp) {
  try {
    $r = $cp.BoundingRectangle
    if ($null -eq $r -or [double]::IsNaN($r.X) -or [double]::IsNaN($r.Width)) { return @{ x = 0; y = 0; w = 0; h = 0 } }
    # an empty WPF-style Rect comes back as X=Infinity / Width=-Infinity; [int] on that throws
    if ([double]::IsInfinity($r.X) -or [double]::IsInfinity($r.Width) -or [double]::IsInfinity($r.Height) -or [double]::IsInfinity($r.Y)) {
      return @{ x = 0; y = 0; w = 0; h = 0 }
    }
    if ($r.Width -le 0 -or $r.Height -le 0) { return @{ x = [int]$r.X; y = [int]$r.Y; w = 0; h = 0 } }
    return @{ x = [int]$r.X; y = [int]$r.Y; w = [int]$r.Width; h = [int]$r.Height }
  } catch { return @{ x = 0; y = 0; w = 0; h = 0 } }
}

function RuntimeIdKey($el) {
  # Cached elements (snapshot subtree / find_text scan) read the runtime id from the cache —
  # probe-verified bit-identical to GetRuntimeId() on real trees (the old comment here claimed the
  # managed cache returns an empty array for RuntimeIdProperty; that was a probe artifact and did
  # not reproduce on Chromium or Explorer windows, live request or GetUpdatedCache). A live element
  # (or a provider that never cached it) keeps the live call below; both shapes land in the same
  # comma-joined string, so the rebind identity check does not change meaning.
  try {
    $rid = $el.GetCachedPropertyValue([System.Windows.Automation.AutomationElement]::RuntimeIdProperty)
    if ($null -ne $rid) { return (($rid | ForEach-Object { [string]$_ }) -join ',') }
  } catch { }
  try {
    $rid = $el.GetRuntimeId()
    if ($null -eq $rid) { return '' }
    return (($rid | ForEach-Object { [string]$_ }) -join ',')
  } catch { return '' }
}

function RootWindows {
  $root = [System.Windows.Automation.AutomationElement]::RootElement
  return @($root.FindAll([System.Windows.Automation.TreeScope]::Children, [System.Windows.Automation.Condition]::TrueCondition))
}

function TruncStr([string]$s, $max) {
  if ($null -eq $s) { return '' }
  if ($s.Length -le $max) { return $s }
  return $s.Substring(0, $max) + '~'
}

function ProcNameOf($procId) {
  $k = [string]$procId
  if ($script:W.procNames.ContainsKey($k)) { return $script:W.procNames[$k] }
  $n = ''
  try { $n = [Native]::ProcName([int]$procId) } catch { }
  if ($n -eq '') {
    try { $p = Get-Process -Id ([int]$procId) -ErrorAction SilentlyContinue; if ($null -ne $p) { $n = [string]$p.ProcessName } } catch { }
  }
  $script:W.procNames[$k] = $n
  return $n
}

# ---------------------------------------------------------------- window registry
function Ensure-Window($hwnd, $aeHint) {
  $hk = [string]$hwnd
  $existing = $script:W.winByHwnd.Item($hk)
  if ($null -ne $existing) {
    $e = $script:W.windows.Item($existing)
    if ($null -ne $e) { return $e }
  }
  $ae = $aeHint
  if ($null -eq $ae) {
    try { $ae = [System.Windows.Automation.AutomationElement]::FromHandle([IntPtr]$hwnd) } catch { $ae = $null }
  }
  if ($null -eq $ae) { return $null }
  try { $cp = $ae.Current } catch { return $null }
  $script:W.winSeq += 1
  $id = 'w' + $script:W.winSeq
  $entry = @{
    id        = $id
    hwnd      = [int]$hwnd
    pid       = [int]$cp.ProcessId
    class     = [string]$cp.ClassName
    revision  = 0
    snapshots = New-Object System.Collections.Generic.List[object]
    lastSeen  = (TickNow)
  }
  $script:W.windows[$id] = $entry
  $script:W.winByHwnd[$hk] = $id
  return $entry
}

function Window-Ae($entry) {
  try {
    $ae = [System.Windows.Automation.AutomationElement]::FromHandle([IntPtr]$entry.hwnd)
    if ($null -eq $ae) { return $null }
    $null = $ae.Current.Name
    return $ae
  } catch { return $null }
}


function Window-Entry($windowId) {
  if ($null -eq $windowId -or [string]$windowId -eq '') { Err 'missing_arg' 'windowId is required' }
  $e = $script:W.windows.Item([string]$windowId)
  if ($null -eq $e) { Err 'unknown_window' ("no such windowId: " + $windowId + '; call list_windows or resolve_window first') }
  return $e
}

function WindowInfo($entry, $cp) {
  $rc = RectOf $cp
  $fg = $false
  try { $fg = ([Native]::GetForegroundWindow() -eq [IntPtr]$entry.hwnd) } catch { }
  # Minimized matters to the caller: a minimized window has no usable screen rect, so stale
  # snapshot coordinates point at nothing and pixel actions must not fire before a restore.
  $iconic = $false
  try { $iconic = [Native]::IsIconic([IntPtr]$entry.hwnd) } catch { }
  return @{
    windowId     = $entry.id
    pid          = $entry.pid
    appName      = (ProcNameOf $entry.pid)
    title        = (TruncStr ([string]$cp.Name) 200)
    class        = [string]$cp.ClassName
    hwnd         = $entry.hwnd
    rect         = $rc
    isForeground = $fg
    isMinimized  = $iconic
    revision     = $entry.revision
  }
}

# Read-only position metadata for an observation result (snapshot / find_text): which window is
# foreground RIGHT NOW, where the UIA focus sits, and whether that focus lives inside the observed
# window (pid comparison — advisory only; a multi-process host can misreport "not in this window").
# The next observation after a click/type then carries free proof of whether the action took
# effect: the focus moved into (or out of) the target window. Every probe is try/catch-guarded —
# a failure just omits the field and must never fail the observation it decorates. FocusedElement
# can also be slow against elevated/UAC windows, so the focus probe is bounded by the request
# budget as well: a soft skip (no field), never a throw inside an observation.
function Window-ObservationHeader($entry) {
  $obs = @{}
  $fgHwnd = [IntPtr]::Zero
  try { $fgHwnd = [Native]::GetForegroundWindow() } catch { }
  if ($fgHwnd -ne [IntPtr]::Zero) {
    try {
      $fgPid = 0
      try { [void][Native]::GetWindowThreadProcessId($fgHwnd, [ref]$fgPid) } catch { }
      $fg = [ordered]@{
        title    = (TruncStr ([Native]::TitleOf($fgHwnd)) 200)
        class    = (TruncStr ([Native]::ClassOf($fgHwnd)) 120)
        pid      = [int]$fgPid
        app      = $(if ($fgPid -gt 0) { ProcNameOf ([int]$fgPid) } else { '' })
        isTarget = $false
      }
      try { $fg['isTarget'] = ($fgHwnd -eq [IntPtr]$entry.hwnd) } catch { }
      $obs['foreground'] = $fg
    } catch { }
  }
  try {
    if ((BudgetLeftMs) -gt 150) {
      $fe = $null
      try { $fe = [System.Windows.Automation.AutomationElement]::FocusedElement } catch { $fe = $null }
      if ($null -ne $fe) {
        $fcp = $fe.Current
        $obs['focus'] = [ordered]@{
          controlType = (ControlTypeName $fcp.ControlType)
          name        = (TruncStr ([string]$fcp.Name) 120)
          pid         = [int]$fcp.ProcessId
          app         = (ProcNameOf ([int]$fcp.ProcessId))
        }
        try { $obs['focusInWindow'] = ([int]$fcp.ProcessId -eq [int]$entry.pid) } catch { }
      }
    }
  } catch { }
  return $obs
}

# ---------------------------------------------------------------- ref table
function New-Ref($entry, $ae, $cp, $node) {
  $script:W.refSeq += 1
  $ref = 'e' + $script:W.refSeq
  $re = @{
    ref          = $ref
    windowId     = $entry.id
    hwnd         = $entry.hwnd
    revision     = $entry.revision
    ae           = $ae
    runtimeId    = (RuntimeIdKey $ae)
    controlType  = $node.controlType
    name         = $node.name
    className    = $node.className
    fullName     = $node.fullName
    automationId = $node.automationId
    patterns     = $node.patterns
    enabled      = $node.enabled
    isOffscreen  = $node.isOffscreen
    rect         = $node.rect
    depth        = $node.depth
    rebound      = $false
    patCache     = @{}
  }
  $script:W.refs[$ref] = $re
  $script:W.refOrder.Add($ref)
  $script:W.totalRefs += 1
  if ($entry.snapshots.Count -gt 0) {
    $entry.snapshots[$entry.snapshots.Count - 1].refs.Add($ref)
  }
  return $re
}

function Evict-ForReservation($needed) {
  $evicted = @()
  $guard = 0
  while ($script:W.totalRefs + $needed -gt $script:W.maxRefs -and $guard -lt 400) {
    $guard += 1
    $victim = $null; $victimWin = $null
    foreach ($wid in @($script:W.windows.Keys)) {
      $e = $script:W.windows[$wid]
      if ($null -eq $e.snapshots -or $e.snapshots.Count -le 1) { continue }
      $cand = $e.snapshots[0]
      if ($null -eq $victim -or $cand.createdTick -lt $victim.createdTick) { $victim = $cand; $victimWin = $e }
    }
    if ($null -eq $victim) { break }
    $count = $victim.refs.Count
    foreach ($rk in $victim.refs) {
      # .Item($null) throws "Key cannot be null" and used to abort the whole snapshot with
      # internal_error, because a ref list can hold an entry that never became a string key.
      if ([string]::IsNullOrEmpty([string]$rk)) { continue }
      $r = $null
      if ($script:W.refs.ContainsKey($rk)) { $r = $script:W.refs[$rk] }
      if ($null -ne $r) {
        # Managed UIA elements are plain .NET objects (IsComObject(AutomationElement::RootElement)
        # is False), so Marshal.ReleaseComObject always threw here and the empty catch swallowed
        # it — a guaranteed-failing call that misled readers into seeing resource release. The
        # wrappers are reclaimed by GC; dropping the last reference is the cleanup.
        $r.ae = $null
        $script:W.refs.Remove($rk) | Out-Null
      }
      $i = $script:W.refOrder.IndexOf($rk)
      if ($i -ge 0) { $script:W.refOrder.RemoveAt($i) }
    }
    $victimWin.snapshots.RemoveAt(0)
    $script:W.totalRefs -= $count
    $script:W.stats.evictions += 1
    $evicted += @{ windowId = $victimWin.id; revision = $victim.revision; refs = $count }
  }
  return ,$evicted
}

# ---------------------------------------------------------------- descriptor matching
# Match ladder, strictly ordered and never silently fuzzy:
#   1. strict          the caller's AND of exact UIA conditions (unchanged legacy behaviour)
#   2. id              automationId (+controlType/className) only; the name is allowed to churn
#   3. normalizedName  the name's dynamic tail normalised away, then compared exactly
#   4. prefix          literal substring, ONLY for an explicit nameExact:false
# A level either resolves to exactly ONE element or records why it could not. Lower levels only
# run when every level above produced no decision, and none of them loosens a condition the caller
# did not loosen himself: nameExact:false is the only opt-in, and it selects the prefix level alone.
# The outcome of the last lookup is left in $script:W.lastMatch for the descriptor_match command.

# Normalisation rules. Deliberately narrow: only the TAIL is rewritten, and only shapes that are
# known to churn between two runs of the same recipe.
#   1. trim, then collapse every whitespace run to a single space (\s already covers U+3000 / NBSP)
#   2. drop a trailing relative-time token that is separated from the title by whitespace:
#      刚刚 刚才 今天 昨天 前天 / N秒[前] N分钟[前] N小时[前] N天[前] N周[前] N个月[前] / H:MM[:SS]
#   3. drop a trailing pure-count parenthetical: (3) （12）
#   steps 2-3 repeat at most 3 times so "会话 A 刚刚 (2)" needs one call
#   A tail glued to the title ("倒计时3分钟") is NOT touched: without a separator there is no way to
#   tell a churning suffix from part of the title, and this level must not guess.
#   Idempotent: Normalize(Normalize(x)) -eq Normalize(x).
#
# The tokens below are written as \uXXXX escapes ON PURPOSE. This file is UTF-8 without a BOM and
# Windows PowerShell 5.1 parses source as the ANSI code page (936 here), so a literal 刚刚 in a regex
# would arrive as mojibake and never match. \u521A etc. are interpreted by the regex engine, not by
# the parser, so they survive any code page.
function Normalize-NameText([string]$s) {
  if ($null -eq $s) { return '' }
  $t = [regex]::Replace($s, '\s+', ' ').Trim()
  for ($i = 0; $i -lt 3; $i++) {
    $before = $t
    $t = [regex]::Replace($t, '(?<=\s|^)\d{1,2}:\d{2}(:\d{2})?\s*$', '')
    $t = [regex]::Replace($t, '(?<=\s|^)(\u521A\u521A|\u521A\u624D|\u4ECA\u5929|\u6628\u5929|\u524D\u5929)\s*$', '')
    $t = [regex]::Replace($t, '(?<=\s|^)\d{1,3}\s*(\u79D2\u524D|\u79D2|\u5206\u949F\u524D|\u5206\u949F|\u5206\u524D|\u5206|\u5C0F\u65F6\u524D|\u5C0F\u65F6|\u65F6|\u5929\u524D|\u5929|\u5468\u524D|\u5468|\u4E2A\u6708\u524D|\u4E2A\u6708|\u6708)\s*$', '')
    $t = [regex]::Replace($t, '\s*[\(\uFF08]\s*\d{1,4}\s*[\)\uFF09]\s*$', '')
    $t = $t.Trim()
    if ($t -eq $before) { break }
  }
  return $t
}

# Deterministic 0..1 similarity, used ONLY to order the near-miss diagnostics of a failed lookup.
# It never decides whether something matches: that is always an exact (or explicitly substring)
# test. Length of the common prefix over the longer string, so it is cheap and stable.
function Get-NameSimilarity([string]$a, [string]$b) {
  $x = [string]$a
  $y = [string]$b
  $max = [Math]::Max($x.Length, $y.Length)
  if ($max -eq 0) { return 1.0 }
  $n = [Math]::Min($x.Length, $y.Length)
  $i = 0
  while ($i -lt $n -and $x[$i] -eq $y[$i]) { $i += 1 }
  return [Math]::Round(([double]$i / [double]$max), 3)
}

# A caller opts into substring matching with nameExact:false. JSON booleans arrive as [bool]; the
# string/number spellings are accepted too, because a hand-written recipe may quote the value and
# treating "false" as truthy would silently turn the prefix level into an exact one.
function Test-ExplicitFalse($dict, [string]$key) {
  if ($null -eq $dict) { return $false }
  if (-not $dict.Contains($key)) { return $false }
  $v = $dict.Item($key)
  if ($null -eq $v) { return $false }
  if ($v -is [bool]) { return (-not $v) }
  $s = ([string]$v).Trim().ToLowerInvariant()
  return ($s -eq 'false' -or $s -eq '0' -or $s -eq 'no')
}

function Join-UiaCondition($conds) {
  if ($null -eq $conds -or $conds.Count -eq 0) { return [System.Windows.Automation.Condition]::TrueCondition }
  if ($conds.Count -eq 1) { return $conds[0] }
  return New-Object System.Windows.Automation.AndCondition(($conds.ToArray()))
}

# Deterministic score for a successful resolution. The table is the whole rule:
#   strict 1.00 | id 0.80 | normalizedName 0.70 | prefix 0.55
#   chosen by nth -0.05 | chosen by nearPoint -0.03
# so a caller can tell "this is the element I described" from "this is a fallback that happened to
# be unique". Pinned by the regression script.
function Get-MatchScore([string]$ladder, [string]$selectedBy) {
  $base = 0.0
  switch ($ladder) {
    'strict' { $base = 1.00; break }
    'id' { $base = 0.80; break }
    'normalizedName' { $base = 0.70; break }
    'prefix' { $base = 0.55; break }
  }
  if ($selectedBy -eq 'nth') { $base = $base - 0.05 }
  elseif ($selectedBy -eq 'nearPoint') { $base = $base - 0.03 }
  if ($base -lt 0.0) { $base = 0.0 }
  if ($base -gt 1.0) { $base = 1.0 }
  return [Math]::Round($base, 3)
}

# Locator confidence as it goes onto a step descriptor (prepare_batch) and a step result
# (commit_batch). Returns $null when the record carries no decision — a ref step, or a lookup that
# never ran the ladder — so callers add the fields ONLY when they exist. An invented
# degraded=false / score=0 would be a claim about a lookup that never happened.
function Get-LocatorFields($lm) {
  if ($null -eq $lm) { return $null }
  if ([string]$lm.matchedBy -eq '') { return $null }
  return [ordered]@{
    matchedBy = [string]$lm.matchedBy
    ladder    = [string]$lm.ladder
    score     = [double]$lm.score
    degraded  = [bool]$lm.degraded
  }
}

# One "closest candidate" record for a failed lookup: what it is, and why it is not the answer.
function New-MatchCandidate($cp, $wantName, $wantNorm, $wantCt, $wantCn, $wantAi, $reason) {
  $candName = ''
  $candCt = ''
  $candCn = ''
  $candAi = ''
  try { $candName = [string]$cp.Name } catch { }
  try { $candCt = ControlTypeName $cp.ControlType } catch { }
  try { $candCn = [string]$cp.ClassName } catch { }
  try { $candAi = [string]$cp.AutomationId } catch { }
  $why = New-Object System.Collections.Generic.List[string]
  if ($reason -ne '') { $why.Add($reason) | Out-Null }
  if ($wantName -ne '' -and $candName -ne $wantName) {
    if ($wantNorm -ne '' -and (Normalize-NameText $candName) -eq $wantNorm) { $why.Add('name-normalized-only') | Out-Null }
    elseif ($candName.IndexOf($wantName, [StringComparison]::OrdinalIgnoreCase) -ge 0) { $why.Add('name-contains-only') | Out-Null }
    else { $why.Add('name-differs') | Out-Null }
  }
  if ($wantCt -ne '' -and $candCt -ne $wantCt) { $why.Add('controlType-differs') | Out-Null }
  if ($wantCn -ne '' -and $candCn -ne $wantCn) { $why.Add('className-differs') | Out-Null }
  if ($wantAi -ne '' -and $candAi -ne $wantAi) { $why.Add('automationId-differs') | Out-Null }
  return [ordered]@{
    name         = (TruncStr $candName 120)
    automationId = $candAi
    controlType  = $candCt
    className    = (TruncStr $candCn 80)
    reason       = ([string]::Join(',', $why))
    score        = (Get-NameSimilarity $wantName $candName)
    rect         = (RectOf $cp)
  }
}

# At most three candidates, in tree order, each tagged with the nth it would take to reach it —
# so a failure tells the model exactly how to fix the descriptor on the next attempt.
function New-MatchCandidateList($hits, $wantName, $wantNorm, $wantCt, $wantCn, $wantAi, $reason) {
  $out = New-Object System.Collections.Generic.List[object]
  $i = 0
  foreach ($h in $hits) {
    if ($i -ge 3) { break }
    $i += 1
    $c = New-MatchCandidate $h.cp $wantName $wantNorm $wantCt $wantCn $wantAi $reason
    $c['nth'] = $i
    $out.Add($c) | Out-Null
  }
  return ,$out
}

# Enumerate the descendants that satisfy $cond, keep the ones $keep accepts, then pick exactly one.
# $keep is $null for a pure condition lookup. $fallbackFirst preserves the historical "first match
# wins" behaviour of the strict and prefix levels; the newer levels pass $false so that a multiple
# hit is reported as ambiguity instead of being resolved by enumeration order.
function Select-DescriptorHit($ae, $cond, $keep, $keepArg, $nth, $near, $fallbackFirst) {
  $hits = New-Object System.Collections.Generic.List[object]
  $all = @()
  try { $all = @($ae.FindAll([System.Windows.Automation.TreeScope]::Descendants, $cond)) } catch { return @{ hits = $hits; chosen = $null; selectedBy = ''; error = 'scan_failed' } }
  foreach ($c in $all) {
    if ($script:W.dl -ne [Int64]::MaxValue -and (TickNow) -gt $script:W.dl) { break }
    $cp = $null
    try { $cp = $c.Current } catch { continue }
    if ($null -eq $cp) { continue }
    if ($null -ne $keep) {
      $ok = $false
      try { $ok = [bool](& $keep $cp $keepArg) } catch { $ok = $false }
      if (-not $ok) { continue }
    }
    $hits.Add(@{ el = $c; cp = $cp }) | Out-Null
  }
  if ($hits.Count -eq 0) { return @{ hits = $hits; chosen = $null; selectedBy = ''; error = 'no_match' } }
  # nearPoint wins over nth: a coordinate is the caller's strongest statement of intent.
  if ($null -ne $near) {
    $nx = 0.0; $ny = 0.0
    try { $nx = [double](ArgOf $near 'x'); $ny = [double](ArgOf $near 'y') } catch { }
    $best = $null; $bestD = [double]::MaxValue
    foreach ($h in $hits) {
      $r = RectOf $h.cp
      if ($r.w -le 0 -or $r.h -le 0) { continue }
      $cx = [double]$r.x + [double]$r.w / 2.0; $cy = [double]$r.y + [double]$r.h / 2.0
      $d = [Math]::Sqrt(($cx - $nx) * ($cx - $nx) + ($cy - $ny) * ($cy - $ny))
      if ($d -lt $bestD) { $bestD = $d; $best = $h }
    }
    if ($null -ne $best) { return @{ hits = $hits; chosen = $best.el; selectedBy = 'nearPoint'; error = '' } }
  }
  if ($nth -gt 0) {
    if ($nth -gt $hits.Count) { return @{ hits = $hits; chosen = $null; selectedBy = ''; error = 'nth_out_of_range' } }
    return @{ hits = $hits; chosen = $hits[$nth - 1].el; selectedBy = 'nth'; error = '' }
  }
  if ($hits.Count -eq 1) { return @{ hits = $hits; chosen = $hits[0].el; selectedBy = ''; error = '' } }
  if ($fallbackFirst) { return @{ hits = $hits; chosen = $hits[0].el; selectedBy = ''; error = '' } }
  return @{ hits = $hits; chosen = $null; selectedBy = ''; error = 'ambiguous' }
}

function Find-ByDescriptor($entry, $by) {
  # Returns the element (unchanged contract: Resolve-Ref / Wait-Condition / prepare+commit all rely
  # on getting the UIA element itself) or $null, and always leaves the explanation in lastMatch.
  $script:W.lastMatch = @{
    found = $false; matchedBy = ''; ladder = ''; score = 0.0; degraded = $false
    candidateCount = 0; scanned = 'all'; nameExact = $true; reason = ''
    tried = @(); candidates = @(); ambiguityAt = ''; diagnosticTruncated = $false
    # candidateCountKnown=false marks the one record that cannot know the real count (the strict
    # FindFirst fast path below); every other record is written from a full enumeration.
    candidateCountKnown = $true
    # The exact condition the fast path ran, kept so the read-only descriptor_match diagnostic can
    # re-enumerate it and recover the true same-name count. Reset on every lookup.
    fastCond = $null
  }
  $lm = $script:W.lastMatch
  $ae = Window-Ae $entry
  if ($null -eq $ae) { $lm.reason = 'window_gone'; return $null }
  $by = Dict $by
  if ($null -eq $by) { $lm.reason = 'empty_descriptor'; return $null }
  $wantName = [string]$by.Item('name')
  $wantCt = [string]$by.Item('controlType')
  $wantCn = [string]$by.Item('className')
  $wantAi = [string]$by.Item('automationId')
  $exact = -not (Test-ExplicitFalse $by 'nameExact')
  $lm.nameExact = $exact
  # Disambiguators for a descriptor that matches several elements. Without them the provider's
  # enumeration order decides, so a window with three "复制" buttons can only ever reach the first
  # one — the model asks for the third, gets the first, and reports "点不准" while every coordinate
  # was correct.
  #   nth       : 1-based index among the matches (in tree order)
  #   nearPoint : pick the match whose centre is closest to this {x,y}
  $nth = 0
  $near = $null
  try {
    $nthRaw = $by.Item('nth')
    if ($null -ne $nthRaw) { $nth = [int]$nthRaw }
    $near = $by.Item('nearPoint')
  } catch { }
  # The structural half of the descriptor. Every level starts from exactly this and may only ADD
  # constraints, never drop one that the caller supplied.
  $baseConds = New-Object System.Collections.Generic.List[object]
  if ($wantCt -ne '') {
    try {
      $field = [System.Windows.Automation.ControlType].GetField($wantCt)
      if ($null -ne $field) {
        $ctObj = $field.GetValue($null)
        $baseConds.Add((New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, $ctObj))) | Out-Null
      }
    } catch { }
  }
  if ($wantCn -ne '') { $baseConds.Add((New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ClassNameProperty, $wantCn))) | Out-Null }
  if ($wantAi -ne '') { $baseConds.Add((New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::AutomationIdProperty, $wantAi))) | Out-Null }
  if ($baseConds.Count -eq 0 -and $wantName -eq '') { $lm.reason = 'empty_descriptor'; return $null }

  $wantNorm = Normalize-NameText $wantName
  $tiers = New-Object System.Collections.Generic.List[string]
  if (-not $exact -and $wantName -ne '') {
    # nameExact:false is an explicit request for substring matching. It selects that level alone:
    # running the exact levels first could resolve a *different*, exactly-named element.
    $tiers.Add('prefix') | Out-Null
  } else {
    $tiers.Add('strict') | Out-Null
    # id: only worth trying when the strict level had a name to lose (a name-less strict lookup
    # already used every structural condition, so a second pass could not find anything new).
    if ($wantName -ne '' -and $wantAi -ne '') { $tiers.Add('id') | Out-Null }
    if ($wantName -ne '' -and $wantNorm -ne '') { $tiers.Add('normalizedName') | Out-Null }
  }
  $nameCond = $null
  if ($exact -and $wantName -ne '') {
    $nameCond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::NameProperty, $wantName)
  }
  $tried = New-Object System.Collections.Generic.List[string]
  $blockers = New-Object System.Collections.Generic.List[object]
  foreach ($tier in $tiers) {
    $tried.Add($tier) | Out-Null
    $conds = New-Object System.Collections.Generic.List[object]
    foreach ($c in $baseConds) { $conds.Add($c) | Out-Null }
    $keep = $null
    $keepArg = $null
    $fallbackFirst = $true
    if ($tier -eq 'strict') {
      if ($null -ne $nameCond) { $conds.Add($nameCond) | Out-Null }
    } elseif ($tier -eq 'id') {
      $fallbackFirst = $false
    } elseif ($tier -eq 'normalizedName') {
      $fallbackFirst = $false
      $keep = { param($cp, $w) return ((Normalize-NameText ([string]$cp.Name)) -eq $w) }
      $keepArg = $wantNorm
    } elseif ($tier -eq 'prefix') {
      $keep = { param($cp, $w) return (([string]$cp.Name).IndexOf($w, [StringComparison]::OrdinalIgnoreCase) -ge 0) }
      $keepArg = $wantName
    }
    $cond = Join-UiaCondition $conds
    # Fast path: the legacy code used FindFirst whenever nothing had to be disambiguated and the
    # name stayed exact. Keeping that identical shape means a recipe that resolved before resolves
    # the same way, and the common case does not pay for a full descendant enumeration.
    if ($tier -eq 'strict' -and $null -eq $keep -and $nth -le 1 -and $null -eq $near) {
      $hit = $null
      try { $hit = $ae.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $cond) } catch { $hit = $null }
      if ($null -ne $hit) {
        $lm.found = $true
        $lm.ladder = 'strict'; $lm.matchedBy = 'strict'
        $lm.score = (Get-MatchScore 'strict' '')
        $lm.degraded = $false
        # FindFirst stops at the first hit, so the REAL number of same-named candidates is unknown
        # here. Writing 1 used to fake a uniqueness this scan never established (descriptor_match
        # read exactly that lie, and a same-name ambiguity was invisible in every report). Say what
        # is true instead: the count is unknown, and the condition is kept so the read-only
        # descriptor_match diagnostic can re-enumerate it and recover the real number.
        $lm.candidateCountKnown = $false
        $lm.fastCond = $cond
        $lm.scanned = 'first'
        $lm.tried = $tried
        return $hit
      }
      $blockers.Add(@{ ladder = 'strict'; reason = 'no_match'; count = 0; hits = @() }) | Out-Null
      continue
    }
    $r = Select-DescriptorHit $ae $cond $keep $keepArg $nth $near $fallbackFirst
    if ($null -ne $r.chosen) {
      $lm.found = $true
      $lm.ladder = $tier
      $lm.matchedBy = $tier
      if ($r.selectedBy -ne '') { $lm.matchedBy = $r.selectedBy }
      $lm.score = (Get-MatchScore $tier $r.selectedBy)
      $lm.degraded = ($tier -ne 'strict')
      $lm.candidateCount = $r.hits.Count
      $lm.scanned = 'all'
      $lm.tried = $tried
      return $r.chosen
    }
    if ($r.error -eq 'nth_out_of_range' -or $r.error -eq 'scan_failed') {
      # The descriptor DID match elements; the caller's own disambiguator is what failed. Falling
      # through to a looser level here would silently pick a different element than the recipe
      # asked for, so this is terminal.
      $lm.reason = $r.error
      $lm.candidateCount = $r.hits.Count
      $lm.tried = $tried
      $lm.candidates = (New-MatchCandidateList $r.hits $wantName $wantNorm $wantCt $wantCn $wantAi $r.error)
      return $null
    }
    if ($r.error -eq 'ambiguous' -and $lm.ambiguityAt -eq '') { $lm.ambiguityAt = $tier }
    $blockers.Add(@{ ladder = $tier; reason = $r.error; count = $r.hits.Count; hits = $r.hits }) | Out-Null
  }

  $lm.tried = $tried
  $best = $null
  foreach ($b in $blockers) { if ($b.count -ge 1) { $best = $b; break } }
  if ($null -ne $best) {
    $lm.reason = $best.reason
    if ($lm.reason -eq '') { $lm.reason = 'ambiguous' }
    $lm.candidateCount = $best.count
    $lm.candidates = (New-MatchCandidateList $best.hits $wantName $wantNorm $wantCt $wantCn $wantAi $best.reason)
    return $null
  }
  $lm.reason = 'no_match'
  if ($wantName -eq '') { return $null }
  # Not even one level matched structurally: report the closest NAMES instead of only $null. Bounded
  # so a pathological tree cannot turn a miss into a long scan, and only within the request budget.
  if ($script:W.dl -ne [Int64]::MaxValue -and (TickNow) -gt $script:W.dl) { return $null }
  $scan = @()
  try { $scan = @($ae.FindAll([System.Windows.Automation.TreeScope]::Descendants, (Join-UiaCondition $baseConds))) } catch { $scan = @() }
  $ranked = New-Object System.Collections.Generic.List[object]
  $i = 0
  foreach ($c in $scan) {
    $i += 1
    if ($i -gt 400) { $lm.diagnosticTruncated = $true; break }
    $cp = $null
    try { $cp = $c.Current } catch { continue }
    if ($null -eq $cp) { continue }
    $cn = ''
    try { $cn = [string]$cp.Name } catch { $cn = '' }
    if ($cn -eq '') { continue }
    $sim = Get-NameSimilarity $wantName $cn
    if ($sim -le 0) { continue }
    $ranked.Add(@{ cp = $cp; name = $cn; sim = $sim }) | Out-Null
  }
  $sorted = @($ranked | Sort-Object -Property @{ Expression = { $_.sim }; Descending = $true }, @{ Expression = { $_.name }; Descending = $false })
  $cands = New-Object System.Collections.Generic.List[object]
  $k = 0
  foreach ($s in $sorted) {
    if ($k -ge 3) { break }
    $k += 1
    $cands.Add((New-MatchCandidate $s.cp $wantName $wantNorm $wantCt $wantCn $wantAi '')) | Out-Null
  }
  $lm.candidates = $cands
  return $null
}

function Resolve-Ref($ref, $opts) {
  if ($null -eq $ref -or [string]$ref -eq '') { Err 'missing_ref' 'a ref is required' }
  $re = $script:W.refs.Item([string]$ref)
  if ($null -eq $re) { Err 'unknown_ref' ("ref " + $ref + " is not in the ref table (evicted, never issued, or its window was closed)") }
  $entry = $script:W.windows.Item($re.windowId)
  if ($null -eq $entry) { Err 'unknown_window' ("window " + $re.windowId + " is gone") }
  if ($re.revision -ne $entry.revision) {
    $script:W.stats.refused += 1
    Err 'stale_revision' ("ref " + $ref + " belongs to revision " + $re.revision + " of " + $re.windowId + " but the current revision is " + $entry.revision + '; take a fresh snapshot')
  }
  if ($null -ne $opts) {
    $o = Dict $opts
    if ($null -ne $o) {
      $want = $o.Item('revision')
      if ($null -ne $want -and [int]$want -ne $entry.revision) {
        $script:W.stats.refused += 1
        Err 'revision_mismatch' ("caller supplied revision " + $want + " but " + $re.windowId + ' is at ' + $entry.revision)
      }
    }
  }
  $live = $null
  try { $null = $re.ae.Current.Name; $live = $re.ae } catch { $live = $null }
  if ($null -eq $live) {
    $reb = Find-ByDescriptor $entry @{ automationId = $re.automationId; className = $re.className; name = $re.name; controlType = $re.controlType }
    if ($null -eq $reb) { Err 'element_gone' ("ref " + $ref + ' no longer resolves in the tree of ' + $entry.id) }
    $cpb = $null
    try { $cpb = $reb.Current } catch { Err 'element_gone' ("ref " + $ref + ' cannot be read anymore') }
    $ridNew = RuntimeIdKey $reb
    if ($re.runtimeId -ne '' -and $ridNew -ne '' -and $ridNew -ne $re.runtimeId) {
      Err 'element_gone' ("ref " + $ref + " would resolve to a different element (runtimeId " + $re.runtimeId + ' -> ' + $ridNew + ')')
    }
    $re.ae = $reb
    $re.rebound = $true
    # Cached pattern objects belong to the OLD element; after a rebind they would read the dead
    # element (or nothing) forever. Drop them so the next read re-fetches on the new element.
    $re.patCache = @{}
  }
  return $re
}

# ---------------------------------------------------------------- values
# Reads one value-bearing property from the element's CACHE (GetCachedPattern + pattern.Cached).
# Returns $null when the pattern is not usable (not in the cache, provider refused) so the caller
# falls back to the live pattern lookup. Only Read-Value's SNAPSHOT path calls this: the whole
# subtree's pattern objects were already materialised by the cache request, so the reading costs
# no cross-process round-trip. The act/wait/verify path never calls it — a verify must read the
# value as it is NOW, not as it was when the tree was materialised.
function Cached-ValueOf($el, $name) {
  if ($null -eq $el) { return $null }
  if (-not $patternTypes.ContainsKey($name)) { return $null }
  try {
    $p = $el.GetCachedPattern($patternTypes[$name]::Pattern)
    if ($null -eq $p) { return $null }
    switch ($name) {
      'Value'          { return [string]$p.Cached.Value }
      'RangeValue'     { return [string]$p.Cached.Value }
      'Toggle'         { return [string]$p.Cached.ToggleState }
      'ExpandCollapse' { return [string]$p.Cached.ExpandCollapseState }
    }
  } catch { }
  return $null
}

function Read-Value($el, $patterns, $refRec, $useCached) {
  # $refRec, when given, routes the pattern fetch through the ref's pattern cache (Get-RefPattern):
  # the act before→action→after sequence then fetches each pattern ONCE instead of three times.
  # Callers without a ref record keep the plain lookup. $useCached marks the SNAPSHOT path: the
  # value then comes from the element's cache (Cached-ValueOf) and only a failed cached read falls
  # back to the live pattern for that one node.
  if ($null -ne $patterns -and $patterns -contains 'Value') {
    $v = $null
    if ($useCached) { $v = Cached-ValueOf $el 'Value' }
    if ($null -ne $v) { return $v }
    $vp = if ($null -ne $refRec) { Get-RefPattern $refRec 'Value' } else { GetPattern $el 'Value' }
    if ($null -ne $vp) { try { return [string]$vp.Current.Value } catch { } }
  }
  if ($null -ne $patterns -and $patterns -contains 'RangeValue') {
    $v = $null
    if ($useCached) { $v = Cached-ValueOf $el 'RangeValue' }
    if ($null -ne $v) { return $v }
    $rp = if ($null -ne $refRec) { Get-RefPattern $refRec 'RangeValue' } else { GetPattern $el 'RangeValue' }
    if ($null -ne $rp) { try { return [string]$rp.Current.Value } catch { } }
  }
  if ($null -ne $patterns -and $patterns -contains 'Toggle') {
    $v = $null
    if ($useCached) { $v = Cached-ValueOf $el 'Toggle' }
    if ($null -ne $v) { return $v }
    $tp = if ($null -ne $refRec) { Get-RefPattern $refRec 'Toggle' } else { GetPattern $el 'Toggle' }
    if ($null -ne $tp) { try { return [string]$tp.Current.ToggleState } catch { } }
  }
  if ($null -ne $patterns -and $patterns -contains 'ExpandCollapse') {
    $v = $null
    if ($useCached) { $v = Cached-ValueOf $el 'ExpandCollapse' }
    if ($null -ne $v) { return $v }
    $ep = if ($null -ne $refRec) { Get-RefPattern $refRec 'ExpandCollapse' } else { GetPattern $el 'ExpandCollapse' }
    if ($null -ne $ep) { try { return [string]$ep.Current.ExpandCollapseState } catch { } }
  }
  # No LegacyIAccessible branch here: the managed UIAutomationClient has no
  # System.Windows.Automation.LegacyIAccessiblePattern type, so GetPattern could never return one
  # and this read was unreachable (the pattern name only appears in PatternsOf's report of what the
  # PROVIDER exposes, never in what this client can obtain).
  if ($null -ne $patterns -and $patterns -contains 'Text') {
    $tx = GetPattern $el 'Text'
    if ($null -ne $tx) { try { return [string]$tx.DocumentRange.GetText(200) } catch { } }
  }
  return ''
}

function SupportedActionOf($patterns) {
  if ($null -eq $patterns) { return 'focus' }
  if ($patterns -contains 'Invoke') { return 'invoke' }
  if ($patterns -contains 'Toggle') { return 'toggle' }
  if ($patterns -contains 'SelectionItem') { return 'select' }
  if ($patterns -contains 'ExpandCollapse') { return 'expand' }
  if ($patterns -contains 'Value') { return 'set_value' }
  if ($patterns -contains 'Scroll') { return 'scroll_down' }
  # LegacyIAccessible is NOT actionable from the managed UIA client (there is no
  # System.Windows.Automation.LegacyIAccessiblePattern type in UIAutomationClient), so it is
  # reported but never advertised as an action.
  return 'focus'
}

function DescriptorOf($re, $live) {
  $cp = $null
  $patterns = $re.patterns
  $name = $re.name
  # The UNtruncated name, when the snapshot recorded one: a saved recipe needs it because a
  # 160-cut name with '~' can never satisfy a strict re-match (F: recipe save quality).
  $full = ''
  if ($re.ContainsKey('fullName')) { $full = [string]$re.fullName }
  $enabled = $re.enabled
  $off = $re.isOffscreen
  $rect = $re.rect
  if ($live) {
    try { $cp = $re.ae.Current } catch { $cp = $null }
    if ($null -ne $cp) {
      $name = [string]$cp.Name
      $full = $name
      $enabled = [bool]$cp.IsEnabled
      $off = [bool]$cp.IsOffscreen
      $rect = RectOf $cp
      $p2 = PatternsOf $re.ae
      if ($null -ne $p2 -and $p2.Count -gt 0) { $patterns = $p2 }
    }
  }
  $d = [ordered]@{
    ref               = $re.ref
    windowId          = $re.windowId
    revision          = $re.revision
    name              = (TruncStr ([string]$name) 160)
    controlType       = $re.controlType
    className         = $re.className
    automationId      = $re.automationId
    availablePatterns = @($patterns)
    supportedAction   = (SupportedActionOf $patterns)
    enabled           = $enabled
    isOffscreen       = $off
    rect              = $rect
    depth             = $re.depth
    runtimeId         = $re.runtimeId
  }
  # Attach only when truncation actually happened, so the common short-name descriptor keeps the
  # old wire shape and no caller can mistake fullName for an always-present field.
  if ($full -ne '' -and $full -ne [string]$d['name']) { $d['fullName'] = $full }
  if ($live -and $null -ne $cp) {
    $v = Read-Value $re.ae $patterns
    if ($v -ne '') {
      $d['value'] = (TruncStr $v 200)
      if ($v.Length -gt 200) { $d['valueTruncated'] = $true }
    }
  }
  # Attach the owning window so a saved recipe can rebind to it later. tools.js reads
  # descriptors[0].ownerWindow to populate recipe.window; without it the recipe falls back to
  # the store's window list, which is empty for a batch taken before any computer_windows call,
  # and the recipe then replays with no windowId.
  $we = $script:W.windows.Item([string]$re.windowId)
  if ($null -ne $we) {
    $d['ownerWindow'] = [ordered]@{ windowId = $re.windowId; hwnd = $we.hwnd; pid = $we.pid; revision = $we.revision }
  }
  return $d
}

# ---------------------------------------------------------------- snapshot
# One CacheRequest shared by every snapshot walk, handed to the walker's cached overloads
# (GetFirstChild/GetNextSibling with a request — reflection-confirmed overloads) and, at Subtree
# scope, to the one-shot GetUpdatedCache path. The request carries the seven properties the node
# builder reads, PLUS RuntimeIdProperty (probe-verified bit-identical to GetRuntimeId() on real
# trees — the old "cache returns an empty array" note was a probe artifact and did not reproduce),
# PLUS every Is*PatternAvailableProperty the managed client has (19 exist; there is no managed
# LegacyIAccessible availability property, so a cached pattern list never names it — accepted
# shrink, see Cached-PatternsOf), PLUS the four value-bearing pattern objects Read-Value's
# snapshot path reads from the cache. AutomationElementMode stays Full so refs minted from cached
# elements remain usable for live pattern calls later (invoke/set_value read patterns through the
# same element).
$script:snapReq = $null
$script:subTreeReq = $null
$script:findReq = $null
$script:snapProps = @(
  'NameProperty', 'ClassNameProperty', 'ControlTypeProperty', 'AutomationIdProperty',
  'IsEnabledProperty', 'IsOffscreenProperty', 'BoundingRectangleProperty', 'RuntimeIdProperty',
  'IsDockPatternAvailableProperty', 'IsExpandCollapsePatternAvailableProperty', 'IsGridItemPatternAvailableProperty',
  'IsGridPatternAvailableProperty', 'IsInvokePatternAvailableProperty', 'IsItemContainerPatternAvailableProperty',
  'IsMultipleViewPatternAvailableProperty', 'IsRangeValuePatternAvailableProperty', 'IsScrollItemPatternAvailableProperty',
  'IsScrollPatternAvailableProperty', 'IsSelectionItemPatternAvailableProperty', 'IsSelectionPatternAvailableProperty',
  'IsTableItemPatternAvailableProperty', 'IsTablePatternAvailableProperty', 'IsTextPatternAvailableProperty',
  'IsTogglePatternAvailableProperty', 'IsTransformPatternAvailableProperty', 'IsValuePatternAvailableProperty',
  'IsWindowPatternAvailableProperty'
)
$script:snapPatterns = @(
  [System.Windows.Automation.ValuePattern]::Pattern,
  [System.Windows.Automation.TogglePattern]::Pattern,
  [System.Windows.Automation.RangeValuePattern]::Pattern,
  [System.Windows.Automation.ExpandCollapsePattern]::Pattern
)
function New-SnapshotCacheRequest($scope) {
  $req = New-Object System.Windows.Automation.CacheRequest
  $req.TreeScope = $scope
  $req.AutomationElementMode = [System.Windows.Automation.AutomationElementMode]::Full
  foreach ($p in $script:snapProps) {
    $req.Add([System.Windows.Automation.AutomationElement]::$p)
  }
  foreach ($pat in $script:snapPatterns) {
    $req.Add($pat)
  }
  return $req
}
function Snapshot-CacheRequest {
  if ($null -eq $script:snapReq) {
    try {
      $script:snapReq = New-SnapshotCacheRequest ([System.Windows.Automation.TreeScope]::Element)
    } catch {
      Log ('CacheRequest build failed, snapshot falls back to live reads: ' + $_.Exception.Message)
    }
  }
  return $script:snapReq
}
function Subtree-CacheRequest {
  # One-shot path: the same property list at TreeScope=Subtree. GetUpdatedCache(Subtree)
  # materialises the WHOLE subtree in one cross-process call (measured 0.10-0.16 ms/node vs
  # ~1.5 ms/node for the Activate+FindAll shape and ~4.4 ms/node for the per-child walker).
  # Kept as its own request object so the walker fallback never changes scope under it.
  if ($null -eq $script:subTreeReq) {
    try {
      $script:subTreeReq = New-SnapshotCacheRequest ([System.Windows.Automation.TreeScope]::Subtree)
    } catch {
      Log ('subtree CacheRequest build failed, snapshot falls back to the walker: ' + $_.Exception.Message)
    }
  }
  return $script:subTreeReq
}
function Find-CacheRequest {
  # find_text's own request object — deliberately NOT the shared $script:snapReq: the two callers
  # must not fight over one request (find_text activates and pops within one command, and a
  # snapshot in flight on the same thread would see its scope changed under it).
  if ($null -eq $script:findReq) {
    try {
      $script:findReq = New-SnapshotCacheRequest ([System.Windows.Automation.TreeScope]::Element)
    } catch {
      Log ('find_text CacheRequest build failed, find_text falls back to live reads: ' + $_.Exception.Message)
    }
  }
  return $script:findReq
}

# The walker used by the snapshot fallback path. One indirection so the test harness can walk a
# mock tree through the SAME code path (regression-worker.ps1 redefines this and feeds a mock
# walker); production always gets the ControlViewWalker.
function Get-SnapshotWalker {
  return [System.Windows.Automation.TreeWalker]::ControlViewWalker
}

# Builds ONE snapshot node (shared by the one-shot subtree path and the walker fallback): the emit
# filter, the node fields, the ref minting and the value read all live here, so the two paths
# cannot drift. $ctx is the shared mutable state hashtable (a script-scope function cannot see
# Build-Snapshot's locals). A per-node provider failure records nodeProviderError and lets the
# walk continue — the per-node fault-tolerance contract is unchanged.
function Build-SnapshotNode($el, $depth, $cp, $ctx) {
  try {
    $ctx.visited += 1
    # Hoist each cross-process property read once; Current/Cached does not cache these reads.
    $ctRaw = $cp.ControlType
    $nm = [string]$cp.Name
    $cls = [string]$cp.ClassName
    $off = [bool]$cp.IsOffscreen
    $ctn = ControlTypeName $ctRaw
    $emit = $true
    if ($ctx.fCtSet.Count -gt 0 -and -not $ctx.fCtSet.ContainsKey($ctn)) { $emit = $false }
    # Literal, case-insensitive containment: -like treats * ? [ ] in a caller's text as
    # wildcards, so a control whose name really contains brackets matched the wrong things.
    if ($ctx.fClass -ne '' -and $cls.IndexOf($ctx.fClass, [StringComparison]::OrdinalIgnoreCase) -lt 0) { $emit = $false }
    if ($ctx.fName -ne '' -and $nm.IndexOf($ctx.fName, [StringComparison]::OrdinalIgnoreCase) -lt 0) { $emit = $false }
    if (-not $ctx.incOff -and $off -and $depth -gt 0) { $emit = $false }
    $patterns = @()
    if ($emit) {
      if ($ctx.wantPatterns) { $patterns = PatternsOf $el }
      $aid = [string]$cp.AutomationId
      $enabled = [bool]$cp.IsEnabled
      $rc = RectOf $cp
      $node = [ordered]@{
        ref         = ('e' + ($script:W.refSeq + 1))
        controlType = $ctn
        name        = (TruncStr $nm 160)
        className   = $cls
        automationId = $aid
        depth       = $depth
        patterns    = @($patterns)
        enabled     = $enabled
        isOffscreen = $off
        rect        = $rc
      }
      # Only when truncation happened: the untruncated name a saved recipe needs to re-resolve
      # later (a 160-cut name with '~' can never satisfy a strict match). Short names carry no
      # extra field, so the wire shape stays unchanged for the 99% case.
      if ($nm.Length -gt 160) { $node['fullName'] = $nm }
      if ($ctx.wantValues -and -not $off) {
        $v = Read-Value $el $patterns $null $true
        if ($v -ne '') {
          $node['value'] = (TruncStr $v 200)
          if ($v.Length -gt 200) { $node['valueTruncated'] = $true }
        }
      }
      $null = New-Ref $ctx.entry $el $cp $node
      $ctx.nodes.Add($node) | Out-Null
    }
    return $true
  } catch {
    $ctx.truncated = $true
    $ctx.partialReasons['nodeProviderError'] = $true
    $ctx.providerErrors += 1
    return $true
  }
}

function Build-Snapshot($entry, $A) {
  $ae = Window-Ae $entry
  if ($null -eq $ae) { Err 'window_not_found' ("window " + $entry.id + " (hwnd " + $entry.hwnd + ") is gone") }
  $maxNodes = IntArg $A 'maxNodes' 300
  if ($maxNodes -lt 1) { $maxNodes = 1 }
  if ($maxNodes -gt $script:W.maxRefs) { $maxNodes = $script:W.maxRefs }
  $wantPatterns = BoolArg $A 'patterns' $true
  $wantValues = BoolArg $A 'values' $true
  $maxDepth = IntArg $A 'maxDepth' 30
  $filter = Dict (ArgOf $A 'filter')
  $fCt = ''; $fCtSet = @{}; $fName = ''; $fClass = ''; $incOff = $true
  if ($null -ne $filter) {
    $fCt = [string](ArgOf $filter 'controlType')
    # The tool contract advertises controlType as a comma-separated set ("Button,Edit"). Comparing
    # the whole string against one node's type silently matched nothing, so a documented filter
    # returned an empty tree. Split once and test membership.
    foreach ($t in ($fCt -split ',')) {
      $tt = $t.Trim()
      if ($tt -ne '') { $fCtSet[$tt] = $true }
    }
    $fName = [string](ArgOf $filter 'nameContains')
    $fClass = [string](ArgOf $filter 'className')
    $io = ArgOf $filter 'includeOffscreen'
    if ($null -eq $io) { $incOff = $false } else { $incOff = BoolArg $filter 'includeOffscreen' $false }
  } else {
    $incOff = BoolArg $A 'includeOffscreen' $true
  }
  $reserve = [Math]::Min($maxNodes, 900)
  $evicted = Evict-ForReservation $reserve

  $entry.revision += 1
  $snap = @{ revision = $entry.revision; windowId = $entry.id; createdTick = TickNow; refs = (New-Object System.Collections.Generic.List[string]); started = (TickNow) }
  $entry.snapshots.Add($snap)
  $entry.lastSeen = (TickNow)
  $script:W.stats.snapshots += 1

  $walker = Get-SnapshotWalker
  $req = Snapshot-CacheRequest
  $nodes = New-Object System.Collections.Generic.List[object]
  $siblingLimit = 512
  $stack = New-Object System.Collections.Generic.Stack[object]
  $stack.Push(@($ae, 0))
  # Shared mutable walk state: one hashtable, because the node builder is a script-scope function
  # and cannot see this function's locals. Same fields the old loop locals carried.
  $ctx = @{
    entry          = $entry
    nodes          = $nodes
    visited        = 0
    truncated      = $false
    partialReasons = @{}
    providerErrors = 0
    fCtSet         = $fCtSet
    fClass         = $fClass
    fName          = $fName
    incOff         = $incOff
    wantPatterns   = $wantPatterns
    wantValues     = $wantValues
  }

  # ---- one-shot subtree path ---------------------------------------------------------------
  # ONE cross-process call (GetUpdatedCache at TreeScope=Subtree) materialises the whole subtree
  # with every property, pattern availability and RuntimeId already cached; everything after it
  # is in-memory (measured 0.10-0.16 ms/node vs ~1.5 ms/node for an Activate+FindAll shape and
  # ~4.4 ms/node for the per-child walker). This is NOT a cost cap: the whole-tree materialisation
  # is paid BEFORE any node cap is checked (a Chromium window materialises its full a11y tree in
  # that one call and it cannot be interrupted) — the cap below only stops the in-memory walk from
  # continuing on a pathological tree, and the walker fallback after it is loss control, not fee
  # control. A provider that refuses the bulk cache (or any failure here) falls back to the
  # per-child walker below, which carries the same emit contract.
  $oneShot = $null
  $subReq = Subtree-CacheRequest
  if ($null -ne $subReq) {
    try {
      $rootC = $ae.GetUpdatedCache($subReq)
      if ($null -ne $rootC) {
        $oneShot = New-Object System.Collections.Generic.List[object]
        $nav = New-Object System.Collections.Generic.Stack[object]
        $nav.Push(@($rootC, 0))
        $hardCap = 3000
        $tooBig = $false
        while ($nav.Count -gt 0) {
          $pair = $nav.Pop()
          $oneShot.Add($pair) | Out-Null
          if ($oneShot.Count -gt $hardCap) { $tooBig = $true; break }
          $d = [int]$pair[1]
          if ($d -ge $maxDepth) { $ctx.truncated = $true; $ctx.partialReasons['maxDepth'] = $true; continue }
          try { $kids = $pair[0].CachedChildren } catch {
            $ctx.truncated = $true; $ctx.partialReasons['childProviderError'] = $true; $ctx.providerErrors += 1
            continue
          }
          for ($j = $kids.Count - 1; $j -ge 0; $j--) { $nav.Push(@($kids[$j], ($d + 1))) }
        }
        if ($tooBig) {
          Log ('one-shot subtree exceeded ' + $hardCap + ' nodes; falling back to the walker path')
          $oneShot = $null
        }
      }
    } catch {
      Log ('one-shot subtree cache failed, falling back to the walker: ' + $_.Exception.Message)
      $oneShot = $null
    }
  }

  if ($null -ne $oneShot) {
    foreach ($pair in $oneShot) {
      if ($nodes.Count -ge $maxNodes) { $ctx.truncated = $true; $ctx.partialReasons['maxNodes'] = $true; break }
      Test-Deadline 'snapshot'
      $el = $pair[0]; $depth = [int]$pair[1]
      try {
        # TreeScope=Subtree includes Element, so even the root carries its cache here — unlike the
        # walker path below, where the depth-0 root is still read live.
        $cp = $el.Cached
        if ($null -eq $cp) { throw 'provider returned no Cached properties' }
      } catch {
        $ctx.truncated = $true; $ctx.partialReasons['nodeProviderError'] = $true; $ctx.providerErrors += 1
        continue
      }
      [void](Build-SnapshotNode $el $depth $cp $ctx)
    }
  } else {
    while ($stack.Count -gt 0) {
      if ($nodes.Count -ge $maxNodes) { $ctx.truncated = $true; $ctx.partialReasons['maxNodes'] = $true; break }
      Test-Deadline 'snapshot'
      $pair = $stack.Pop()
      $el = $pair[0]; $depth = [int]$pair[1]
      # A single provider/property failure must not discard the rest of the snapshot. Keep
      # walking this node's children as well: Current can fail while navigation still works.
      try {
        # Depth 0 is the live window element: the walker's cached overloads apply the request to the
        # element they RETURN, so the root has no cached blob and one node's live reads are noise.
        # Every node below it came back from GetFirstChild/GetNextSibling(el, request) and reads its
        # seven properties from the cached blob with no cross-process round-trip. Same struct shape
        # as Current, so the builder below is unchanged.
        $cp = if ($null -ne $req -and $depth -gt 0) { $el.Cached } else { $el.Current }
        if ($null -eq $cp) { throw 'provider returned no Current properties' }
        [void](Build-SnapshotNode $el $depth $cp $ctx)
      } catch {
        $ctx.truncated = $true; $ctx.partialReasons['nodeProviderError'] = $true; $ctx.providerErrors += 1
      }
      if ($depth -ge $maxDepth) { $ctx.truncated = $true; $ctx.partialReasons['maxDepth'] = $true; continue }
      $kids = New-Object System.Collections.Generic.List[object]
      $c = $null
      # The request overload returns the child WITH its properties already cached — one round-trip
      # instead of one navigation call plus seven property reads (see Snapshot-CacheRequest).
      try { $c = if ($null -ne $req) { $walker.GetFirstChild($el, $req) } else { $walker.GetFirstChild($el) } } catch {
        $ctx.truncated = $true; $ctx.partialReasons['childProviderError'] = $true; $ctx.providerErrors += 1
      }
      while ($null -ne $c) {
        if ($kids.Count -ge $siblingLimit) { $ctx.truncated = $true; $ctx.partialReasons['siblingLimit'] = $true; break }
        $kids.Add($c) | Out-Null
        try { $c = if ($null -ne $req) { $walker.GetNextSibling($c, $req) } else { $walker.GetNextSibling($c) } } catch {
          $c = $null; $ctx.truncated = $true; $ctx.partialReasons['siblingProviderError'] = $true; $ctx.providerErrors += 1
        }
      }
      for ($j = $kids.Count - 1; $j -ge 0; $j--) { $stack.Push(@($kids[$j], ($depth + 1))) }
    }
  }
  $ms = MsFrom $snap.started
  $result = [ordered]@{
    revision      = $entry.revision
    windowId      = $entry.id
    nodeCount     = $nodes.Count
    visited       = $ctx.visited
    truncated     = [bool]$ctx.truncated
    maxNodesApplied = $maxNodes
    ceiling       = [int]$script:W.maxRefs
    totalRefs     = $script:W.totalRefs
    evictions     = $evicted.Count
    ms            = $ms
    msPerNode     = if ($nodes.Count -gt 0) { [Math]::Round($ms / $nodes.Count, 3) } else { 0 }
    nodes         = $nodes
  }
  if ($ctx.partialReasons.Count -gt 0) { $result['partialReason'] = (($ctx.partialReasons.Keys | Sort-Object) -join ',') }
  if ($ctx.providerErrors -gt 0) { $result['providerErrors'] = $ctx.providerErrors }
  if ($evicted.Count -gt 0) { $result['evicted'] = $evicted }
  if ($nodes.Count -eq 0) { $result['detail'] = 'no nodes matched; check filter or take an unfiltered snapshot' }
  # Position metadata: what is foreground and where the focus sits right now. Advisory,
  # try/catch-guarded — a probe failure just omits the fields, it never fails the snapshot.
  try {
    $obsHeader = Window-ObservationHeader $entry
    if ($null -ne $obsHeader) {
      foreach ($k in @($obsHeader.Keys)) { $result[$k] = $obsHeader[$k] }
    }
  } catch { }
  return $result
}

# ---------------------------------------------------------------- actions
function Is-ForegroundHwnd($hwnd) {
  try { return ([Native]::GetForegroundWindow() -eq [IntPtr]$hwnd) } catch { return $false }
}

function Foreground-Hwnd {
  try { return [Native]::GetForegroundWindow() } catch { return [IntPtr]::Zero }
}

function Cursor-Pos {
  try { $p = [System.Windows.Forms.Cursor]::Position; return @{ x = [int]$p.X; y = [int]$p.Y } } catch { return @{ x = -1; y = -1 } }
}

function Test-Escape {
  # VK_ESCAPE high bit = physically held right now. Checked between batch steps and inside the
  # pointer glide so a user pressing ESC stops the run promptly instead of only at the next command.
  try { return (([int][Native]::GetAsyncKeyState(0x1B)) -band 0x8000) -ne 0 } catch { return $false }
}

function Invoke-PixelAction($re, $action, $value) {
  # Drive the physical pointer at the element's own BoundingRectangle. Only used when the mode is
  # foreground, or auto and the UIA path could not act on this element.
  $rc = $re.rect
  if ($null -eq $rc -or [int]$rc.w -le 0 -or [int]$rc.h -le 0) {
    Err 'no_rect' ("pixel path needs a non-empty bounding rect for " + $re.controlType + " '" + (TruncStr $re.name 40) + "'")
  }
  $cx = [int]($rc.x + [Math]::Round($rc.w / 2)); $cy = [int]($rc.y + [Math]::Round($rc.h / 2))
  $exp = @{ windowId = [string]$re.windowId }
  switch ($action) {
    { $_ -in @('invoke', 'select', 'toggle', 'expand', 'collapse', 'focus') } {
      [void](Cmd-PointerClick @{ x = $cx; y = $cy; button = 'left'; expect = $exp }); return 'pixel-click'
    }
    'set_value' {
      [void](Cmd-PointerClick @{ x = $cx; y = $cy; button = 'left'; expect = $exp })
      [void](Cmd-Key @{ keys = 'ctrl+a' })
      # An empty value means "clear the field". Typing '' over the ctrl+a selection leaves it
      # untouched, so delete the selection explicitly instead.
      if ([string]$value -eq '') { [void](Cmd-Key @{ keys = 'del' }) }
      else { [void](Cmd-TypeText @{ text = [string]$value }) }
      return 'pixel-type'
    }
    'text_append' {
      [void](Cmd-PointerClick @{ x = $cx; y = $cy; button = 'left'; expect = $exp })
      [void](Cmd-TypeText @{ text = [string]$value }); return 'pixel-type'
    }
    'scroll_up'   { [void](Cmd-PointerScroll @{ x = $cx; y = $cy; direction = 'up'; clicks = 3; expect = $exp }); return 'pixel-scroll' }
    'scroll_down' { [void](Cmd-PointerScroll @{ x = $cx; y = $cy; direction = 'down'; clicks = 3; expect = $exp }); return 'pixel-scroll' }
    default { Err 'unknown_action' ("no pixel path for action '" + $action + "'") }
  }
}

function Do-Action($re, $action, $value, $step) {
  $mode = [string]$script:W.pointerMode
  $s = Dict $step
  if ($null -ne $s -and (BoolArg $s 'foreground' $false)) { $mode = 'foreground' }
  if ($mode -eq 'foreground') { return Invoke-PixelAction $re $action $value }
  if ($mode -eq 'auto') {
    try { return Invoke-UiaAction $re $action $value $step }
    catch {
      $msg = $_.Exception.Message
      if ($msg -like 'ERR|pattern_unsupported|*' -or $msg -like 'ERR|read_only|*' -or $msg -like 'ERR|action_failed|*') {
        return Invoke-PixelAction $re $action $value
      }
      throw
    }
  }
  return Invoke-UiaAction $re $action $value $step
}

function Invoke-UiaAction($re, $action, $value, $step) {
  $el = $re.ae
  $patterns = $re.patterns
  $s = Dict $step
  $forceFg = $false
  if ($null -ne $s) { $forceFg = BoolArg $s 'foreground' $false }
  $via = 'uia'
  switch ($action) {
    'invoke' {
      # No LegacyIAccessible fallback: the managed client has no LegacyIAccessiblePattern type, so
      # GetPattern($el, 'LegacyIAccessible') always returned $null and this branch was unreachable.
      # Patterns come from the ref's cache (Get-RefPattern): a set_value/focus reads the same
      # pattern in before→action→after, which used to be three GetCurrentPattern round-trips.
      $p = Get-RefPattern $re 'Invoke'
      if ($null -eq $p) { Err 'pattern_unsupported' ("element " + $re.controlType + " '" + (TruncStr $re.name 40) + "' does not support Invoke") }
      $p.Invoke(); return $via
    }
    'set_value' {
      $p = Get-RefPattern $re 'Value'
      if ($null -eq $p) {
        Err 'pattern_unsupported' ("element " + $re.controlType + " '" + (TruncStr $re.name 40) + "' does not support Value")
      }
      try { if ($p.Current.IsReadOnly) { Err 'read_only' ("element " + $re.controlType + " '" + (TruncStr $re.name 40) + "' is read only") } } catch { }
      $p.SetValue([string]$value); return $via
    }
    'text_append' {
      $p = Get-RefPattern $re 'Value'
      if ($null -eq $p) { Err 'pattern_unsupported' ("element " + $re.controlType + " '" + (TruncStr $re.name 40) + "' does not support Value, cannot append") }
      try { if ($p.Current.IsReadOnly) { Err 'read_only' 'element is read only' } } catch { }
      $cur = ''
      try { $cur = [string]$p.Current.Value } catch { $cur = '' }
      $p.SetValue($cur + [string]$value); return $via
    }
    'toggle' {
      $p = Get-RefPattern $re 'Toggle'
      if ($null -eq $p) { Err 'pattern_unsupported' ("element " + $re.controlType + " does not support Toggle") }
      $p.Toggle(); return $via
    }
    'select' {
      $p = Get-RefPattern $re 'SelectionItem'
      if ($null -eq $p) { Err 'pattern_unsupported' ("element " + $re.controlType + " does not support SelectionItem") }
      $p.Select(); return $via
    }
    'expand' {
      $p = Get-RefPattern $re 'ExpandCollapse'
      if ($null -eq $p) { Err 'pattern_unsupported' ("element " + $re.controlType + " does not support ExpandCollapse") }
      $p.Expand(); return $via
    }
    'collapse' {
      $p = Get-RefPattern $re 'ExpandCollapse'
      if ($null -eq $p) { Err 'pattern_unsupported' ("element " + $re.controlType + " does not support ExpandCollapse") }
      $p.Collapse(); return $via
    }
    'scroll_up' {
      $p = Get-RefPattern $re 'Scroll'
      if ($null -eq $p) { Err 'pattern_unsupported' ("element " + $re.controlType + " does not support Scroll") }
      try { if (-not [bool]$p.Current.VerticallyScrollable) { Err 'action_failed' ("element " + $re.controlType + " is not vertically scrollable") } } catch { }
      try { $p.ScrollVertical([System.Windows.Automation.ScrollAmount]::SmallDecrement) } catch { Err 'action_failed' ('ScrollVertical threw: ' + $_.Exception.Message) }
      return $via
    }
    'scroll_down' {
      $p = Get-RefPattern $re 'Scroll'
      if ($null -eq $p) { Err 'pattern_unsupported' ("element " + $re.controlType + " does not support Scroll") }
      try { if (-not [bool]$p.Current.VerticallyScrollable) { Err 'action_failed' ("element " + $re.controlType + " is not vertically scrollable") } } catch { }
      try { $p.ScrollVertical([System.Windows.Automation.ScrollAmount]::SmallIncrement) } catch { Err 'action_failed' ('ScrollVertical threw: ' + $_.Exception.Message) }
      return $via
    }
    'focus' {
      if (-not $forceFg -and -not (Is-ForegroundHwnd $re.hwnd)) {
        $script:W.stats.refused += 1
        Err 'needs_foreground' ('action focus on window ' + $re.windowId + ' would raise it; pass {"foreground":true} on the step to allow it')
      }
      if ($forceFg) { try { [void][Native]::SetForegroundWindow([IntPtr]$re.hwnd) } catch { } }
      try { $el.SetFocus() } catch { Err 'action_failed' ('SetFocus threw: ' + $_.Exception.Message) }
      return $via
    }
    default {
      Err 'unknown_action' ("unsupported action '" + $action + "' (invoke|set_value|toggle|select|expand|collapse|scroll_up|scroll_down|focus|text_append)")
    }
  }
}

function Raise-Foreground($entry) {
  $h = [IntPtr]$entry.hwnd
  # A minimized window has no usable screen rect, so pixel coordinates taken from the last
  # snapshot point at nothing. Restore it before raising so the raise is actually clickable.
  try { if ([Native]::IsIconic($h)) { [void][Native]::ShowWindow($h, 9); Start-Sleep -Milliseconds 80 } } catch { }
  try { [void][Native]::SetForegroundWindow($h) } catch { }
}

# ---------------------------------------------------------------- conditions
function Target-Element($entry, $cond, $refMap) {
  $c = Dict $cond
  $ref = $c.Item('ref')
  if ($null -ne $ref -and [string]$ref -ne '') {
    $re = Resolve-Ref $ref $refMap
    return $re
  }
  $by = Dict $c.Item('by')
  if ($null -eq $by) { $by = @{} }
  if ($c.ContainsKey('windowId')) { $entry = Window-Entry ([string]$c.Item('windowId')) }
  $el = Find-ByDescriptor $entry $by
  if ($null -eq $el) { return $null }
  return @{ synthetic = $true; ae = $el; windowId = $entry.id; hwnd = $entry.hwnd; patterns = (PatternsOf $el); name = [string]$el.Current.Name; controlType = (ControlTypeName $el.Current.ControlType); className = [string]$el.Current.ClassName; automationId = [string]$el.Current.AutomationId; ref = $null }
}

# Vertical scroll percent for the scroll_percent_changed verify. $null means "no usable Scroll
# reading" (pattern unsupported, element unreadable, or not scrollable - UIA reports -1 for the
# percent then), so the caller can tell that apart from a genuine 0%. Routes through the ref's
# pattern cache (Get-RefPattern) like every other before→action→after read.
function Read-ScrollPercent($re) {
  if ($null -eq $re) { return $null }
  $sp = Get-RefPattern $re 'Scroll'
  if ($null -eq $sp) { return $null }
  try {
    $pct = [double]$sp.Current.VerticalScrollPercent
    if ($pct -lt 0) { return $null }
    return $pct
  } catch { return $null }
}

function Eval-Once($type, $entry, $cond, $before, $refMap, $scrollBefore) {
  $c = Dict $cond
  $expect = $c.Item('expect')
  switch ($type) {
    'element_appears' {
      $t = Target-Element $entry $cond $refMap
      $obs = 'absent'
      if ($null -ne $t) { $obs = 'present' }
      return @{ matched = ($null -ne $t); observed = $obs }
    }
    'element_gone' {
      $t = Target-Element $entry $cond $refMap
      $obs = 'absent'
      if ($null -ne $t) { $obs = 'present' }
      return @{ matched = ($null -eq $t); observed = $obs }
    }
  }
  $t = Target-Element $entry $cond $refMap
  if ($null -eq $t) { return @{ matched = $false; observed = 'target missing'; error = 'element_gone' } }
  $cp = $null
  try { $cp = $t.ae.Current } catch { }
  if ($null -eq $cp) { return @{ matched = $false; observed = 'unreadable'; error = 'element_gone' } }
  $pats = $t.patterns
  if ($null -eq $pats -or $pats.Count -eq 0) { $pats = PatternsOf $t.ae }
  switch ($type) {
    'value_equals' {
      $v = Read-Value $t.ae $pats
      return @{ matched = ($v -eq [string]$expect); observed = (TruncStr $v 200) }
    }
    'value_changed' {
      $v = Read-Value $t.ae $pats
      return @{ matched = ($v -ne [string]$before); observed = (TruncStr $v 200); before = (TruncStr ([string]$before) 200) }
    }
    'no_change' {
      $v = Read-Value $t.ae $pats
      $n = [string]$cp.Name
      return @{ matched = ($v -eq [string]$before); observed = (TruncStr $v 200); name = (TruncStr $n 80) }
    }
    'name_contains' {
      $n = [string]$cp.Name
      return @{ matched = ($n.IndexOf([string]$expect, [StringComparison]::OrdinalIgnoreCase) -ge 0); observed = (TruncStr $n 120) }
    }
    'enabled_is' {
      $want = BoolArg (@{ v = $expect }) 'v' $true
      $e = [bool]$cp.IsEnabled
      return @{ matched = ($e -eq $want); observed = $e }
    }
    'scroll_percent_changed' {
      # 防循环的确定性判据："滚了但列表没动"（动作缓存不记结果的无限滚动）在这里有读数可依：
      # ScrollPattern.VerticalScrollPercent 与动作前读数（$scrollBefore，动作步开始时读一次）
      # 的差值 ≥ expect（默认 1）才命中。轮询复用上面的同一 Target-Element 管道。
      $sp = Get-RefPattern $t 'Scroll'
      if ($null -eq $sp) { return @{ matched = $false; observed = 'no Scroll pattern'; error = 'pattern_unsupported' } }
      $pct = $null
      try { $pct = [double]$sp.Current.VerticalScrollPercent } catch { $pct = $null }
      if ($null -eq $pct -or $pct -lt 0) { return @{ matched = $false; observed = 'not scrollable'; error = 'pattern_unsupported' } }
      $base = $scrollBefore
      if ($null -eq $base) { $base = $pct }  # 无动作前基线（独立 wait）：首轮读数即基线
      $want = 1.0
      if ($null -ne $expect -and [string]$expect -ne '') { try { $want = [Math]::Abs([double]$expect) } catch { $want = 1.0 } }
      $delta = [Math]::Abs($pct - [double]$base)
      return @{ matched = ($delta -ge $want); observed = ('percent=' + $pct); before = ('percent=' + $base) }
    }
    default {
      Err 'unknown_condition' ("unsupported condition type '" + $type + "'")
    }
  }
}

function Wait-Condition($entry, $cond, $timeoutMs, $before, $refMap, $scrollBefore) {
  $c = Dict $cond
  $type = [string]$c.Item('type')
  if ($type -eq '') { Err 'missing_arg' 'condition needs a type' }
  if ($null -eq $timeoutMs -or $timeoutMs -le 0) { $timeoutMs = 750 }
  $budget = $timeoutMs
  $left = BudgetLeftMs
  if ($left -lt $budget) { $budget = [int]$left }
  if ($budget -lt 0) { $budget = 0 }
  $st = TickNow
  $deadline = $st + ([Int64]$budget * 10000)
  $last = $null
  while ($true) {
    $last = Eval-Once $type $entry $cond $before $refMap $scrollBefore
    if ($last.matched) { break }
    if ((TickNow) -ge $deadline) { break }
    Start-Sleep -Milliseconds 80
  }
  $r = [ordered]@{ type = $type; matched = [bool]$last.matched; ms = (MsFrom $st) }
  if ($last.ContainsKey('observed')) { $r['observed'] = $last.observed }
  if ($last.ContainsKey('before')) { $r['beforeObserved'] = $last.before }
  if ($last.ContainsKey('name')) { $r['observedName'] = $last.name }
  if ($last.ContainsKey('error')) { $r['error'] = $last.error }
  return $r
}
# ---------------------------------------------------------------- commands
function Cmd-Ping($A) {
  if ($script:dpiMode -eq 0 -and $script:nativeLoaded) {
    try { $script:dpiMode = [Native]::MakeAware() } catch { }
  }
  # The station size comes from the ONE authoritative measurement (Get-VirtScreen: the virtual
  # screen with its measured fallback chain). Ping used to re-derive it from its own SM_CXSCREEN
  # read plus the WinForms primary-screen bounds, and also reported a dead "logical" pair no
  # consumer ever read — a second opinion that disagreed with the pointer channel's answer on
  # multi-monitor boxes, exactly the silent drift the "measure, never hardcode" rule exists for.
  # MakeAware has already run at startup (and above), so the metrics are physical.
  $v = Get-VirtScreen
  $w = [int]$v.w; $h = [int]$v.h
  return [ordered]@{
    psVersion    = $PSVersionTable.PSVersion.ToString()
    station      = @{ width = $w; height = $h }
    workerPid    = [int]$PID
    maxRefs      = [int]$script:W.maxRefs
    windowCount  = $script:W.windows.Count
    totalRefs    = $script:W.totalRefs
    startupMs    = [Math]::Round(([Diagnostics.Stopwatch]::GetTimestamp() - $script:W.startTick) / 10000.0, 1)
    nativeLoaded = [bool]$script:nativeLoaded
    dpiAware     = [int]$script:dpiMode
  }
}

function Match-RootWindow($w, $wantPid, $wantTitle, $wantClass, $titleExact, $wantRegex) {
  $cp = $null
  try { $cp = $w.Current } catch { return $false }
  $hwnd = [int]$cp.NativeWindowHandle
  if ($hwnd -eq 0) { return $false }
  $rc = RectOf $cp
  $iconic = $false
  try { $iconic = [Native]::IsIconic([IntPtr]$hwnd) } catch { }
  if (($rc.w -le 0 -or $rc.h -le 0) -and -not $iconic) { return $false }
  if ($wantPid -gt 0 -and [int]$cp.ProcessId -ne $wantPid) { return $false }
  if ($wantClass -ne '' -and ([string]$cp.ClassName).IndexOf($wantClass, [StringComparison]::OrdinalIgnoreCase) -lt 0) { return $false }
  $t = [string]$cp.Name
  if ($wantTitle -ne '') {
    if ($titleExact) { if (-not $t.Equals($wantTitle, [StringComparison]::OrdinalIgnoreCase)) { return $false } }
    elseif ($t.IndexOf($wantTitle, [StringComparison]::OrdinalIgnoreCase) -lt 0) { return $false }
  }
  if ($wantRegex -ne '') {
    try { if ($t -notmatch $wantRegex) { return $false } } catch { return $false }
  }
  return $true
}

function Cmd-ResolveWindow($A) {
  $windowId = StrArg $A 'windowId' ''
  if ($windowId -ne '') {
    $e = Window-Entry $windowId
    $ae = Window-Ae $e
    if ($null -eq $ae) { Err 'window_not_found' ("windowId " + $windowId + " is gone") }
    $info = WindowInfo $e ($ae.Current)
    $info['appearedMs'] = 0
    return $info
  }
  $wantPid = IntArg $A 'pid' 0
  $wantTitle = StrArg $A 'title' ''
  $wantClass = StrArg $A 'class' ''
  $wantRegex = StrArg $A 'titleRegex' ''
  $titleExact = BoolArg $A 'titleExact' $false
  $timeoutMs = IntArg $A 'timeoutMs' 4000
  if ($wantPid -eq 0 -and $wantTitle -eq '' -and $wantClass -eq '' -and $wantRegex -eq '') { Err 'missing_arg' 'resolve_window needs windowId, pid, title, class or titleRegex' }
  $st = TickNow
  $left = BudgetLeftMs
  if ($timeoutMs -gt $left) { $timeoutMs = [int]$left }
  if ($timeoutMs -lt 0) { $timeoutMs = 0 }
  $deadline = $st + ([Int64]$timeoutMs * 10000)
  while ($true) {
    foreach ($w in (RootWindows)) {
      if (Match-RootWindow $w $wantPid $wantTitle $wantClass $titleExact $wantRegex) {
        $hwnd = 0
        try { $hwnd = [int]$w.Current.NativeWindowHandle } catch { continue }
        $e = Ensure-Window $hwnd $w
        if ($null -eq $e) { continue }
        $info = WindowInfo $e ($w.Current)
        $info['appearedMs'] = [Math]::Round((MsFrom $st), 1)
        return $info
      }
    }
    if ((TickNow) -ge $deadline) { break }
    Start-Sleep -Milliseconds 150
  }
  $script:W.stats.refused += 1
  Err 'window_not_found' ("no window matching pid=" + $wantPid + " title='" + $wantTitle + "' class='" + $wantClass + "' after " + $timeoutMs + 'ms of polling')
}

function Cmd-ListWindows($A) {
  $onlyVisible = BoolArg $A 'onlyVisible' $true
  $out = New-Object System.Collections.Generic.List[object]
  foreach ($w in (RootWindows)) {
    $cp = $null
    try { $cp = $w.Current } catch { continue }
    $hwnd = [int]$cp.NativeWindowHandle
    if ($hwnd -eq 0) { continue }
    $rc = RectOf $cp
    $iconic = $false
    try { $iconic = [Native]::IsIconic([IntPtr]$hwnd) } catch { }
    $vis = $false
    try { $vis = [Native]::IsWindowVisible([IntPtr]$hwnd) } catch { }
    if ($onlyVisible -and (($rc.w -le 0 -or $rc.h -le 0) -or (-not $vis -and -not $iconic))) { continue }
    $e = Ensure-Window $hwnd $w
    if ($null -eq $e) { continue }
    $info = WindowInfo $e $cp
    $info['isMinimized'] = $iconic
    $out.Add($info) | Out-Null
  }
  return [ordered]@{ windows = $out; count = $out.Count; totalRefs = $script:W.totalRefs }
}

function Cmd-Snapshot($A) {
  $entry = Window-Entry (StrArg $A 'windowId' '')
  return Build-Snapshot $entry $A
}

function Cmd-Describe($A) {
  $ref = StrArg $A 'ref' ''
  $re = Resolve-Ref $ref $A
  # The descriptor rides the ref record: New-Ref already cached controlType/name/className/
  # automationId/patterns/enabled/isOffscreen/rect at snapshot time, and the only caller
  # (computer_act's Node-side policy precheck) needs exactly those fields — the same
  # cached-descriptor semantics Cmd-PrepareBatch has always judged policy on. The live COM re-read
  # is confined to the cache-miss branch: a rebound ref's cached fields belong to the OLD element
  # (Resolve-Ref swaps $re.ae without refreshing them), so only there is a re-read honest.
  if ($re.rebound) {
    $d = DescriptorOf $re $true
    $d['rebound'] = $true
    return $d
  }
  return DescriptorOf $re $false
}

function Cmd-DescriptorMatch($A) {
  # Read-only: resolves a by-descriptor exactly the way act / commit_batch / wait would, and reports
  # WHY (which rung of the ladder, how confident, whether it degraded) or what it nearly matched.
  # It sends no input, moves no pointer and mints no ref, so it is safe to call before a batch.
  $entry = Window-Entry (StrArg $A 'windowId' '')
  $by = Dict (ArgOf $A 'by')
  if ($null -eq $by) { Err 'missing_arg' 'descriptor_match needs a by descriptor' }
  $el = Find-ByDescriptor $entry $by
  $lm = $script:W.lastMatch
  if ($null -eq $lm) {
    $lm = @{
      matchedBy = ''; ladder = ''; score = 0.0; degraded = $false; candidateCount = 0
      scanned = 'all'; nameExact = $true; reason = 'no_match'; tried = @(); candidates = @()
      ambiguityAt = ''; diagnosticTruncated = $false
      candidateCountKnown = $true; fastCond = $null
    }
  }
  # The strict fast path resolved through FindFirst, which stops at the first hit and leaves the
  # real same-name count unknown (candidateCountKnown=false). This command is the read-only
  # diagnostic, so it re-runs the EXACT condition the resolver used as a full enumeration: a
  # same-name ambiguity surfaces here with its true candidate count instead of hiding behind a
  # fabricated one. Reads only — no input, no refs.
  if ($null -ne $el -and -not [bool]$lm.candidateCountKnown -and $null -ne $lm.fastCond) {
    $aeD = Window-Ae $entry
    if ($null -ne $aeD) {
      $recount = @()
      try { $recount = @($aeD.FindAll([System.Windows.Automation.TreeScope]::Descendants, $lm.fastCond)) } catch { $recount = @() }
      if ($recount.Count -ge 1) {
        $lm.candidateCount = $recount.Count
        $lm.candidateCountKnown = $true
        if ($recount.Count -gt 1 -and [string]$lm.ambiguityAt -eq '') { $lm.ambiguityAt = [string]$lm.ladder }
      }
    }
  }
  $r = [ordered]@{
    found          = [bool]($null -ne $el)
    windowId       = $entry.id
    matchedBy      = [string]$lm.matchedBy
    ladder         = [string]$lm.ladder
    score          = [double]$lm.score
    degraded       = [bool]$lm.degraded
    candidateCount = [int]$lm.candidateCount
    # true = counted from a full enumeration (or the recount above); false = the resolver only
    # ran FindFirst, so the count is "at least one" and a same-name ambiguity may still hide.
    candidateCountKnown = [bool]$lm.candidateCountKnown
    scanned        = [string]$lm.scanned
    nameExact      = [bool]$lm.nameExact
    # NOT @($lm.tried)/@($lm.candidates): Windows PowerShell 5.1 throws "Argument types do not
    # match" for @() around a List[object] made by New-Object (verified on 5.1.26100). JsonOf walks
    # IEnumerable, so the raw collections serialise as arrays without the cast.
    tried          = $lm.tried
    candidates     = $lm.candidates
  }
  if ([string]$lm.reason -ne '') { $r['reason'] = [string]$lm.reason }
  if ([string]$lm.ambiguityAt -ne '') { $r['ambiguityAt'] = [string]$lm.ambiguityAt }
  if ([bool]$lm.diagnosticTruncated) { $r['diagnosticTruncated'] = $true }
  if ($null -ne $el) {
    $cp = $null
    try { $cp = $el.Current } catch { $cp = $null }
    if ($null -ne $cp) {
      $r['element'] = [ordered]@{
        name         = (TruncStr ([string]$cp.Name) 160)
        automationId = [string]$cp.AutomationId
        controlType  = (ControlTypeName $cp.ControlType)
        className    = [string]$cp.ClassName
        enabled      = [bool]$cp.IsEnabled
        isOffscreen  = [bool]$cp.IsOffscreen
        rect         = (RectOf $cp)
      }
    }
  }
  if ([string]$r['matchedBy'] -eq '' -and $r.Contains('matchedBy')) {
    $r.Remove('matchedBy')
    if ($r.Contains('ladder')) { $r.Remove('ladder') }
  }
  return $r
}

function Apply-ModeArg($A) {
  # The Node side sends the user's chosen delivery mode on every act/commit_batch, so a fresh worker
  # (respawned lazily) picks it up on the next action instead of resetting to the default.
  $m = (StrArg $A 'mode' '').ToLowerInvariant()
  if (@('background', 'auto', 'foreground') -contains $m) { $script:W.pointerMode = $m }
}

function Cmd-SetPointerMode($A) {
  $m = (StrArg $A 'mode' '').ToLowerInvariant()
  if (@('background', 'auto', 'foreground') -notcontains $m) { Err 'bad_arg' ("pointer mode '" + $m + "' is not background|auto|foreground") }
  $script:W.pointerMode = $m
  return [ordered]@{ mode = $m }
}

function Cmd-EscapePressed($A) {
  # Fallback probe for the Node host's global-ESC watcher (the indicator is the primary channel).
  # Same latch as the indicator: the low bit reports "pressed since the previous call", so a tap
  # shorter than the poll interval still counts once. Test-Escape stays the plain held-read for
  # aborting a batch mid-step, where "is it down right now" is the correct question.
  try {
    $state = [int][Native]::GetAsyncKeyState(0x1B)
    return [ordered]@{ pressed = [bool](($state -band 0x8000) -ne 0 -or ($state -band 0x0001) -ne 0) }
  } catch {
    return [ordered]@{ pressed = $false }
  }
}

function Cmd-Confirm($A) {
  # Human-in-the-loop gate for the actions the Node-side policy rated confirm-worthy. The overlay
  # names the chord (ctrl+alt+y / ctrl+alt+n); this loop only reads key state (GetAsyncKeyState
  # never consumes the keystroke, so the user's typing still reaches the app). A chord is used
  # instead of a plain key so ordinary typing cannot answer the question by accident, and the
  # timeout falls through to DENY — a gate that opens when nobody is looking is not a gate.
  $timeoutMs = IntArg $A 'timeoutMs' 8000
  if ($timeoutMs -lt 1000) { $timeoutMs = 1000 }
  if ($timeoutMs -gt 60000) { $timeoutMs = 60000 }
  $st = TickNow
  $verdict = 'timeout'
  while ((MsFrom $st) -lt $timeoutMs) {
    $ctrl = (([int][Native]::GetAsyncKeyState(0x11)) -band 0x8000) -ne 0
    $alt = (([int][Native]::GetAsyncKeyState(0x12)) -band 0x8000) -ne 0
    if ($ctrl -and $alt) {
      if ((([int][Native]::GetAsyncKeyState(0x59)) -band 0x8000) -ne 0) { $verdict = 'allow'; break }
      if ((([int][Native]::GetAsyncKeyState(0x4E)) -band 0x8000) -ne 0) { $verdict = 'deny'; break }
    }
    if ((([int][Native]::GetAsyncKeyState(0x1B)) -band 0x8000) -ne 0) { $verdict = 'escape'; break }
    Start-Sleep -Milliseconds 60
  }
  return [ordered]@{
    decision = $(if ($verdict -eq 'allow') { 'allow' } else { 'deny' })
    source   = $verdict
    waitedMs = (MsFrom $st)
    timeoutMs = $timeoutMs
    chord    = 'ctrl+alt+y 允许 / ctrl+alt+n 拒绝 / esc 拒绝'
  }
}

function Ensure-InView($re) {
  # A ref can be valid and still be scrolled out of the viewport (the tree carries offscreen nodes,
  # that is the point of UIA). Before acting, ask the provider to scroll it in: ScrollItem.ScrollIntoView
  # is the non-destructive, focus-free way, and it is exactly what a human does before clicking.
  # Returns $true when it actually scrolled, so the caller can report it instead of pretending the
  # click landed where the model thought.
  try {
    $cp = $re.ae.Current
    if (-not [bool]$cp.IsOffscreen) { return $false }
    $p = $null
    try { $p = $re.ae.GetCurrentPattern([System.Windows.Automation.ScrollItemPattern]::Pattern) } catch { $p = $null }
    if ($null -eq $p) { return $false }
    $p.ScrollIntoView()
    Start-Sleep -Milliseconds 120
    return $true
  } catch { return $false }
}

function Cmd-Act($A) {
  Apply-ModeArg $A
  $ref = StrArg $A 'ref' ''
  $action = StrArg $A 'action' ''
  if ($action -eq '') { Err 'missing_arg' 'act needs an action' }
  $value = ArgOf $A 'value'
  $re = Resolve-Ref $ref $A
  # Offscreen refs are acted on, not refused: scroll the element into view first unless the caller
  # turned it off. Reported as `scrolled` so the reply can say the viewport moved.
  $scrolled = $false
  if (-not (BoolArg $A 'noScrollIntoView' $false)) { $scrolled = Ensure-InView $re }
  # Third arg = the ref record: before/action/after then share ONE cached pattern object each
  # instead of re-running GetCurrentPattern for the same pattern three times.
  $before = Read-Value $re.ae $re.patterns $re
  # scroll_percent_changed 的动作前基线：只有滚动动作或 verify 明确要它才多读一次（否则每个
  # act 都白付一次跨进程 pattern 读）。
  $scrollBefore = $null
  $vpre = Dict (ArgOf $A 'verify')
  $vpreType = if ($null -ne $vpre) { [string]$vpre.Item('type') } else { '' }
  if ($action -eq 'scroll_up' -or $action -eq 'scroll_down' -or $vpreType -eq 'scroll_percent_changed') {
    $scrollBefore = Read-ScrollPercent $re
  }
  $cur0 = Cursor-Pos
  $fg0 = Foreground-Hwnd
  $st = TickNow
  $via = Do-Action $re $action $value $A
  $script:W.stats.actionsPerformed += 1
  $ms = MsFrom $st
  $re2 = Resolve-Ref $ref $A
  $after = Read-Value $re2.ae $re2.patterns $re2
  $cur1 = Cursor-Pos
  $fg1 = Foreground-Hwnd
  $r = [ordered]@{
    applied           = $true
    before            = (TruncStr ([string]$before) 200)
    after             = (TruncStr ([string]$after) 200)
    ms                = $ms
    via               = $via
    ref               = $ref
    action            = $action
    scrolled          = [bool]$scrolled
    cursorMoved       = -not ($cur0.x -eq $cur1.x -and $cur0.y -eq $cur1.y)
    foregroundChanged = ($fg0 -ne $fg1)
    revision          = $re.revision
  }
  $v = Dict (ArgOf $A 'verify')
  if ($null -ne $v) {
    $entry = $script:W.windows.Item($re.windowId)
    # A verify that does not name its own target is a claim about the element this very action
    # just touched, so default it to that ref. Without this, value_equals resolves nothing and
    # every post-action check reads "target missing" no matter how correct the action was.
    if (-not $v.ContainsKey('ref') -and $null -eq $v.Item('by')) { $v['ref'] = $ref }
    $vm = IntArg $v 'timeoutMs' 900
    $vv = Wait-Condition $entry $v $vm $before $null $scrollBefore
    $r['verify'] = $vv
    $verdict = if ([bool]$vv.matched) { 'matched' } else { 'unmatched' }
    $r['detail'] = ('verify=' + [string]$vv.type + ':' + $verdict)
  }
  return $r
}

function Cmd-PrepareBatch($A) {
  $steps = ListOf (ArgOf $A 'steps')
  if ($steps.Count -eq 0) { Err 'missing_arg' 'prepare_batch needs steps' }
  if ($steps.Count -gt 64) { Err 'too_many_steps' ('prepare_batch supports at most 64 steps, got ' + $steps.Count) }
  $descs = New-Object System.Collections.Generic.List[object]
  $allOk = $true
  $revSeen = @{}
  $batchWid = StrArg $A 'windowId' ''
  $i = -1
  foreach ($raw in $steps) {
    $i += 1
    $s = Dict $raw
    $ref = [string]$s.Item('ref')
    $by = Dict $s.Item('by')
    $re = $null
    try {
      if ($ref -ne '') {
        $re = Resolve-Ref $ref $null
        $d = DescriptorOf $re $false
        $d['index'] = $i
        $e = $script:W.windows.Item($re.windowId)
        $revSeen[$re.windowId] = $e.revision
      } elseif ($null -ne $by) {
        $wid = [string]$s.Item('windowId')
        # A replayed recipe step carries only a `by` descriptor; the window it belongs to comes
        # from the batch-level windowId, not from the step. Fall back to it before refusing.
        if ($wid -eq '') { $wid = $batchWid }
        if ($wid -eq '') { Err 'missing_arg' ("step " + $i + " has a by-descriptor but no windowId") }
        $entry = Window-Entry $wid
        $el = Find-ByDescriptor $entry $by
        if ($null -eq $el) { Err 'descriptor_unresolved' ("step " + $i + " descriptor matched nothing in " + $wid) }
        # A by-descriptor is a guess (a name can churn, an id can be ambiguous), so the dry run has
        # to say HOW the guess was reached. These fields come from the ladder record the call above
        # just left behind, and only the by branch gets them: a ref is an exact identity, not a
        # locator decision, so attaching a score to it would describe a match that never happened.
        $loc = Get-LocatorFields $script:W.lastMatch
        $cp = $el.Current
        $pats = PatternsOf $el
        $d = [ordered]@{
          index             = $i
          windowId          = $wid
          resolvedBy        = 'descriptor'
          name              = (TruncStr ([string]$cp.Name) 160)
          controlType       = (ControlTypeName $cp.ControlType)
          className         = [string]$cp.ClassName
          automationId      = [string]$cp.AutomationId
          availablePatterns = @($pats)
          supportedAction   = (SupportedActionOf $pats)
          enabled           = [bool]$cp.IsEnabled
          isOffscreen       = [bool]$cp.IsOffscreen
          rect              = (RectOf $cp)
        }
        if ($null -ne $loc) {
          $d['matchedBy'] = $loc['matchedBy']
          $d['ladder'] = $loc['ladder']
          $d['score'] = $loc['score']
          $d['degraded'] = $loc['degraded']
        }
        # Same rule as DescriptorOf: only when the 160-cut display name differs from the real one,
        # so a recipe rebuilt from this descriptor can carry a name that still resolves.
        if ([string]$cp.Name -ne [string]$d['name']) { $d['fullName'] = [string]$cp.Name }
        $revSeen[$wid] = $entry.revision
      } else {
        Err 'missing_ref' ("step " + $i + " needs a ref or a by descriptor")
      }
      $actName = [string]$s.Item('action')
      # Validate the verb at prepare time. Prepare is the dry run: its whole job is to answer
      # "would this batch work?" before a single event reaches the desktop. It used to copy the
      # action through untouched, so "fly" resolved happily and only commit_batch refused it —
      # the model paid for two round-trips and a revision to learn a typo it could have heard
      # about immediately.
      if ($actName -eq '') { Err 'missing_arg' ("step " + $i + " needs an action") }
      # PowerShell's switch is case-INSENSITIVE by default, but the values it compares come from
      # model-authored JSON and a "Invoke" used to sail through prepare while the case-sensitive
      # hashtable check later refused it. Normalise once here so prepare and commit agree.
      $actName = $actName.ToLowerInvariant()
      if (-not $script:W.actionNames.ContainsKey($actName)) {
        Err 'unknown_action' ("step " + $i + " action '" + $actName + "' is not one of " + (($script:W.actionNames.Keys | Sort-Object) -join '|'))
      }
      $d['action'] = $actName
      $descs.Add($d) | Out-Null
    } catch {
      $allOk = $false
      $code, $msg = Split-Err $_
      $descs.Add([ordered]@{ index = $i; ref = $ref; action = [string]$s.Item('action'); error = $msg; code = $code }) | Out-Null
    }
  }
  # A batch is validated against ONE revision (commit compares every step against the single value
  # returned here). Steps that span two snapshotted windows can never satisfy that: prepare passed
  # on the first window's revision, commit then died on the second window's step — reported as
  # "revision stale" when the real answer is "one batch per window". Refuse at the dry run, where
  # nothing has been executed and the caller can restructure for free.
  if ($revSeen.Count -gt 1) {
    $script:W.stats.refused += 1
    Err 'multi_window_batch' (("the steps span " + $revSeen.Count + " windows (" + ((@($revSeen.Keys) | Sort-Object) -join ',') + "); split them into one batch per window and run each batch with its own revision"))
  }
  $rev = 0
  if ($revSeen.Count -ge 1) { $rev = [int](@($revSeen.Values)[0]) }
  return [ordered]@{ descriptors = $descs; revision = $rev; allResolved = $allOk; revisionsByWindow = $revSeen; steps = $steps.Count }
}

function Cmd-CommitBatch($A) {
  Apply-ModeArg $A
  $steps = ListOf (ArgOf $A 'steps')
  if ($steps.Count -eq 0) { Err 'missing_arg' 'commit_batch needs steps' }
  if ($steps.Count -gt 64) { Err 'too_many_steps' ('commit_batch supports at most 64 steps, got ' + $steps.Count) }
  $givenRev = ArgOf $A 'revision'
  if ($null -eq $givenRev) {
    $script:W.stats.refused += 1
    Err 'revision_mismatch' 'commit_batch requires the exact revision returned by prepare_batch; refusing to perform 0 actions'
  }
  $wantRev = [int]$givenRev
  $batchWid = StrArg $A 'windowId' ''
  # phase 1: resolve every step, perform nothing
  $plan = New-Object System.Collections.Generic.List[object]
  $i = -1
  foreach ($raw in $steps) {
    $i += 1
    $s = Dict $raw
    $ref = [string]$s.Item('ref')
    # Normalise exactly like prepare_batch, so a verb that passed the dry run cannot fail here on
    # casing alone. The two phases must agree on what they accepted.
    $action = ([string]$s.Item('action')).ToLowerInvariant()
    $entry = $null
    $re = $null
    $loc = $null
    if ($ref -ne '') {
      $re = Resolve-Ref $ref $null
      $entry = $script:W.windows.Item($re.windowId)
      if ($re.revision -ne $wantRev) {
        $script:W.stats.refused += 1
        Err 'revision_mismatch' ("ref " + $ref + " is at revision " + $re.revision + " of " + $re.windowId + " but the batch declared revision " + $wantRev + '; performing 0 actions')
      }
    } else {
      $wid = [string]$s.Item('windowId')
      # Same rule as prepare_batch: a replayed step has no per-step windowId, so inherit the
      # batch-level one instead of tripping Window-Entry('') with 'windowId is required'.
      if ($wid -eq '') { $wid = $batchWid }
      $entry = Window-Entry $wid
      if ($entry.revision -ne $wantRev) {
        $script:W.stats.refused += 1
        Err 'revision_mismatch' ("window " + $wid + " is at revision " + $entry.revision + " but the batch declared revision " + $wantRev + '; performing 0 actions')
      }
      $by = Dict $s.Item('by')
      if ($null -eq $by) { Err 'missing_ref' ("step " + $i + " needs a ref or a by descriptor") }
      $el = Find-ByDescriptor $entry $by
      if ($null -eq $el) { Err 'descriptor_unresolved' ("step " + $i + " descriptor matched nothing in " + $wid) }
      # Read from THIS resolution, not from prepare_batch: commit re-resolves on purpose (the tree
      # may have moved on), so the honest report is what the ladder decided now. Costs no extra
      # scan — the record is a by-product of the call above.
      $loc = Get-LocatorFields $script:W.lastMatch
      $cp = $el.Current
      $node = @{ controlType = (ControlTypeName $cp.ControlType); name = [string]$cp.Name; className = [string]$cp.ClassName; automationId = [string]$cp.AutomationId; patterns = (PatternsOf $el); enabled = [bool]$cp.IsEnabled; isOffscreen = [bool]$cp.IsOffscreen; rect = (RectOf $cp); depth = 0 }
      $re = New-Ref $entry $el $cp $node
    }
    $verifyOnly = $false
    if ($action -eq '' -or $action -eq 'verify' -or $action -eq 'no_op' -or $action -eq 'check') {
      $hasCheck = ($null -ne $s.Item('verify') -or $null -ne $s.Item('type'))
      if (-not $hasCheck) { Err 'missing_arg' ("step " + $i + " needs an action (or a verify/type for a check-only step)") }
      $verifyOnly = $true
      if ($action -eq '') { $action = 'verify' }
    }
    $plan.Add(@{ index = $i; s = $s; re = $re; entry = $entry; action = $action; verifyOnly = $verifyOnly; loc = $loc }) | Out-Null
  }
  # phase 2: perform in order, stop at the first failure
  $results = New-Object System.Collections.Generic.List[object]
  $performed = 0
  $stoppedAt = -1
  $status = 'ok'
  # ---- top-level window diff around phase 2 -----------------------------------------------
  # A dialog that pops up mid-batch is invisible to the model until its NEXT observation, and its
  # "确定/取消" text then hijacks the next find_text ranking. A read-only hwnd-set diff around
  # phase 2 (RootWindows is one FindAll over ~9 desktop roots, ~20-30 ms) surfaces it with the
  # result. The indicator overlay's own process is excluded when the caller passes its pid: the
  # capsule lights asynchronously at activity.claim, so a cold first batch can genuinely see it
  # appear — reporting our own overlay as a "new window" would be exactly the noise this diff
  # exists to kill. The renderer filters the same pid again as a belt-and-braces.
  $indicatorPid = IntArg $A 'indicatorPid' 0
  $hwndsBefore = @{}
  foreach ($w in (RootWindows)) {
    $h = 0
    try { $cpW = $w.Current; $h = [int]$cpW.NativeWindowHandle } catch { continue }
    if ($h -ne 0) { $hwndsBefore[[string]$h] = $true }
  }
  for ($k = 0; $k -lt $plan.Count; $k++) {
    $p = $plan[$k]
    if (Test-Escape) { $stoppedAt = $p.index; $status = 'cancelled'; break }
    $s = $p.s
    $re = $p.re
    $action = $p.action
    $value = $s.Item('value')
    $cur0 = Cursor-Pos
    $fg0 = Foreground-Hwnd
    $before = Read-Value $re.ae $re.patterns $re
    # scroll_percent_changed 的动作前基线：只在"这一步可能用它"时才读——本步是滚动动作，或
    # verify 声明了该类型（含 check-only 步，其条件就是步本身）。无关节点每步多读一次就是
    # 1-3ms × 步数的纯跨进程开销。
    $scrollBefore = $null
    $vpre = Dict $s.Item('verify')
    $vpreType = if ($null -ne $vpre) { [string]$vpre.Item('type') } else { [string]$s.Item('type') }
    if ($action -eq 'scroll_up' -or $action -eq 'scroll_down' -or $vpreType -eq 'scroll_percent_changed') {
      $scrollBefore = Read-ScrollPercent $re
    }
    $st = TickNow
    $res = [ordered]@{ index = $p.index; ref = $re.ref; action = $action; status = 'failed'; ms = 0; before = (TruncStr ([string]$before) 200); after = ''; performed = $false }
    # Same four fields the dry run reported, so the caller can see afterwards which steps were
    # resolved by a downgraded rung. Ref steps carry none (see Get-LocatorFields).
    if ($null -ne $p.loc) {
      $res['matchedBy'] = $p.loc['matchedBy']
      $res['ladder'] = $p.loc['ladder']
      $res['score'] = $p.loc['score']
      $res['degraded'] = $p.loc['degraded']
    }
    try {
      # Step-boundary budget check. The batch must stop ITSELF once its request budget is gone:
      # Node aborts the CALL after 30 s while the worker kept executing steps and delivering
      # actions, so a model that saw "timeout" retried a batch that was still landing (duplicate
      # input). Throwing INSIDE the try means the existing catch records this step as failed with
      # deadline_exceeded and the partial results return with an accurate performedCount.
      Test-Deadline 'commit_batch'
      if ($null -ne $s.Item('foreground') -and (BoolArg $s 'foreground' $false)) { Raise-Foreground $p.entry }
      if ($p.verifyOnly) {
        # check-only step: performs NOTHING, it only evaluates the condition that follows the
        # previous action. It never counts towards performedCount.
        $cond = Dict $s.Item('verify')
        if ($null -ne $cond) {
          if (-not $cond.ContainsKey('ref') -and $null -eq $cond.Item('by')) { $cond['ref'] = $re.ref }
        } else { $cond = $s }
        $vm = IntArg $s 'timeoutMs' 900
        # Same check right before the wait: budget that died mid-step must not enter a verify
        # clamped to 0ms and report "unmatched" for a condition that was never measured.
        Test-Deadline 'commit_batch'
        $vv = Wait-Condition $p.entry $cond $vm $before $null $scrollBefore
        $res['verify'] = $vv
        if ($vv.Contains('observed')) { $res['after'] = (TruncStr ([string]$vv.observed) 200) }
        if ($vv.matched) {
          $res['status'] = 'passed'
          $res['ms'] = MsFrom $st
          $results.Add($res) | Out-Null
          continue
        }
        $res['status'] = 'verify_failed'
        $res['detail'] = 'verify condition ' + [string]$vv.type + ' did not match within ' + $vm + 'ms'
        $res['ms'] = MsFrom $st
        $results.Add($res) | Out-Null
        $stoppedAt = $p.index
        $status = 'verify_failed'
        break
      }
      if (-not (BoolArg $s 'noScrollIntoView' $false)) { $res['scrolled'] = [bool](Ensure-InView $re) }
      $via = Do-Action $re $action $value $s
      # Delivery has happened even if a later read/verify fails. Count it immediately.
      $performed += 1
      $script:W.stats.actionsPerformed += 1
      $res['performed'] = $true
      $res['via'] = $via
      $after = ''
      # $re.patterns, not a second PatternsOf scan: the ref already carries the pattern list taken
      # when this step resolved, and $before above read the same list.
      try { $after = Read-Value $re.ae $re.patterns $re } catch { }
      $res['after'] = (TruncStr ([string]$after) 200)
      $c1 = Cursor-Pos
      $res['cursorMoved'] = -not ($cur0.x -eq $c1.x -and $cur0.y -eq $c1.y)
      $res['foregroundChanged'] = ($fg0 -ne (Foreground-Hwnd))
      $v = Dict $s.Item('verify')
      if ($null -ne $v) {
        if (-not $v.ContainsKey('ref') -and $null -eq $v.Item('by')) { $v['ref'] = $re.ref }
        $vm = IntArg $v 'timeoutMs' 900
        # Budget may have died inside the action; a 0ms-clamped verify would report "unmatched"
        # for a condition that was never measured. deadline_exceeded says what actually happened
        # (and the result already carries performed=true: the action WAS delivered).
        Test-Deadline 'commit_batch'
        $vv = Wait-Condition $p.entry $v $vm $before $null $scrollBefore
        $res['verify'] = $vv
        if (-not $vv.matched) {
          $res['status'] = 'verify_failed'
          $res['ms'] = MsFrom $st
          $res['detail'] = 'verify condition ' + [string]$v.Item('type') + ' did not match within ' + $vm + 'ms'
          $results.Add($res) | Out-Null
          $stoppedAt = $p.index
          $status = 'verify_failed'
          break
        }
      }
      $res['status'] = 'passed'
      $res['ms'] = MsFrom $st
      $results.Add($res) | Out-Null
    } catch {
      $code, $msg = Split-Err $_
      $res['status'] = 'failed'
      $res['code'] = $code
      $res['detail'] = $msg
      $res['ms'] = MsFrom $st
      $results.Add($res) | Out-Null
      $stoppedAt = $p.index
      $status = 'failed'
      break
    }
  }
  # Every step the batch never reached still gets a result entry, so the reply carries one line
  # per step. Previously the tail was invisible: the model only had performedCount and one stop
  # sentence, and could not tell which planned steps were skipped. not_executed means an earlier
  # step failed or the run was cancelled; the fixed Chinese wording is rendered on the Node side
  # (this file is parsed as ANSI, so Chinese string literals here would corrupt the parser).
  if ($stoppedAt -ge 0) {
    for ($k2 = ($stoppedAt + 1); $k2 -lt $steps.Count; $k2++) {
      $p2 = $null
      foreach ($pp in $plan) { if ($pp.index -eq $k2) { $p2 = $pp; break } }
      if ($null -eq $p2) { continue }
      $results.Add([ordered]@{
        index     = $k2
        ref       = $(if ($null -ne $p2.re) { $p2.re.ref } else { '' })
        action    = $p2.action
        status    = 'not_executed'
        ms        = 0
        before    = ''
        after     = ''
        performed = $false
        detail    = 'not executed: an earlier step failed or the run was cancelled'
      }) | Out-Null
    }
  }
  # The Node side reads "no stop" as stoppedAt === null (see tools.js allPassed check), so a
  # sentinel of -1 here would be mistaken for a stop at step -1 and would suppress the recipe
  # save on an otherwise clean batch. Emit the real index, or an explicit JSON null (DBNull, so
  # the generic serializer keeps the key instead of dropping it) when every step passed.
  $stoppedOut = if ($stoppedAt -lt 0) { [System.DBNull]::Value } else { $stoppedAt }
  # "after" half of the window diff: every top-level hwnd that did not exist before phase 2 is
  # reported with its title/class/pid. Empty when nothing appeared — the key stays ABSENT then, so
  # consumers can distinguish "no diff" from an empty diff without extra contract.
  $newWindows = @()
  foreach ($w in (RootWindows)) {
    $h = 0
    $cpW = $null
    try { $cpW = $w.Current; $h = [int]$cpW.NativeWindowHandle } catch { continue }
    if ($h -eq 0) { continue }
    if ($hwndsBefore.ContainsKey([string]$h)) { continue }
    if ($indicatorPid -gt 0 -and [int]$cpW.ProcessId -eq [int]$indicatorPid) { continue }
    $newWindows += [ordered]@{
      hwnd  = $h
      pid   = [int]$cpW.ProcessId
      title = (TruncStr ([string]$cpW.Name) 120)
      class = (TruncStr ([string]$cpW.ClassName) 80)
    }
  }
  $r = [ordered]@{
    results        = $results
    stoppedAt      = $stoppedOut
    performedCount = $performed
    revision       = $wantRev
    status         = $status
    steps          = $steps.Count
    batchOk        = ($stoppedAt -lt 0)
  }
  if ($newWindows.Count -gt 0) { $r['newWindows'] = $newWindows }
  return $r
}

function Cmd-Wait($A) {
  $cond = Dict (ArgOf $A 'condition')
  if ($null -eq $cond) { Err 'missing_arg' 'wait needs a condition' }
  $timeoutMs = IntArg $A 'timeoutMs' 3000
  $wid = StrArg $A 'windowId' ''
  $entry = $null
  if ($wid -ne '') { $entry = Window-Entry $wid }
  $type = [string]$cond.Item('type')
  if ($type -eq 'element_appears' -or $type -eq 'element_gone') {
    if ($null -eq $entry) {
      $st = TickNow
      $left = BudgetLeftMs
      if ($timeoutMs -gt $left) { $timeoutMs = [int]$left }
      $deadline = $st + ([Int64]$timeoutMs * 10000)
      $hitWin = ''
      while ($true) {
        $hit = $null
        foreach ($e in @($script:W.windows.Values)) {
          $el = Find-ByDescriptor $e (Dict $cond.Item('by'))
          if ($null -ne $el) { $hit = $e; break }
        }
        if ($type -eq 'element_appears') { if ($null -ne $hit) { $hitWin = $hit.id; break } }
        else { if ($null -eq $hit) { break } else { $hitWin = $hit.id } }
        if ((TickNow) -ge $deadline) { break }
        Start-Sleep -Milliseconds 120
      }
      $matched = if ($type -eq 'element_appears') { $hitWin -ne '' } else { $hitWin -eq '' }
      return [ordered]@{ matched = $matched; ms = [Math]::Round((MsFrom $st), 1); type = $type; windowId = $hitWin; scannedWindows = $script:W.windows.Count }
    }
  }
  if ($type -eq 'window_appears' -or $type -eq 'window_gone' -or $type -eq 'window_title_contains') {
    return Wait-Window $entry $cond $timeoutMs
  }
  if ($null -eq $entry) { Err 'missing_arg' 'wait needs windowId for this condition type' }
  return Wait-Condition $entry $cond $timeoutMs $null $null
}

function Wait-Window($entry, $cond, $timeoutMs) {
  # Window-level waits. "did the dialog appear" was previously only expressible as a sleep plus a
  # list_windows round trip, which is exactly the guesswork computer_wait exists to remove.
  #   window_appears        — a top-level window matching titleContains/class/pid exists; returns its windowId
  #   window_gone           — the given windowId closed, or no window matches the criteria any more
  #   window_title_contains — one known window's title now contains the text (retitle, save-as path)
  $c = $cond
  $type = [string]$c.Item('type')
  if (@('window_appears', 'window_gone', 'window_title_contains') -notcontains $type) {
    Err 'unknown_condition' ("Wait-Window does not handle '" + (OneLine $type) + "'")
  }
  if ($needle -eq '') { $needle = [string]$c.Item('title') }
  $wantClass = [string]$c.Item('class')
  $wantPid = 0
  try { $wantPid = [int]$c.Item('pid') } catch { $wantPid = 0 }
  $hasCriteria = ($needle -ne '' -or $wantClass -ne '' -or $wantPid -ne 0)
  if ($type -eq 'window_title_contains' -and $null -eq $entry) { Err 'missing_arg' 'window_title_contains needs windowId' }
  if ($type -ne 'window_title_contains' -and $null -eq $entry -and -not $hasCriteria) {
    Err 'bad_arg' ($type + ' needs titleContains, class or pid (or a windowId, for window_gone)')
  }
  $budget = $timeoutMs
  $left = BudgetLeftMs
  if ($left -lt $budget) { $budget = [int]$left }
  if ($budget -lt 0) { $budget = 0 }
  $st = TickNow
  $deadline = $st + ([Int64]$budget * 10000)
  $matched = $false
  $hitId = ''
  $hitTitle = ''
  $obs = ''
  while ($true) {
    $hit = $null
    if ($type -eq 'window_title_contains') {
      $ae = Window-Ae $entry
      $nm = ''
      if ($null -ne $ae) { try { $nm = [string]$ae.Current.Name } catch { } }
      $obs = 'title="' + (TruncStr $nm 60) + '"'
      if ($nm -ne '' -and ($needle -eq '' -or $nm.IndexOf($needle, [StringComparison]::OrdinalIgnoreCase) -ge 0)) { $hit = $entry; $hitTitle = $nm }
    } elseif ($type -eq 'window_gone' -and $null -ne $entry -and -not $hasCriteria) {
      $ae = Window-Ae $entry
      if ($null -eq $ae) { $matched = $true; $obs = 'window closed' } else { $obs = 'still open' }
    } else {
      foreach ($w in (RootWindows)) {
        $cp = $null
        try { $cp = $w.Current } catch { continue }
        $title = [string]$cp.Name
        if ($needle -ne '' -and $title.IndexOf($needle, [StringComparison]::OrdinalIgnoreCase) -lt 0) { continue }
        $hwnd = [int]$cp.NativeWindowHandle
        if ($hwnd -eq 0) { continue }
        if ($wantClass -ne '') {
          $cls = ''
          try { $cls = [string]$cp.ClassName } catch { }
          if ($cls.IndexOf($wantClass, [StringComparison]::OrdinalIgnoreCase) -lt 0) { continue }
        }
        if ($wantPid -ne 0) {
          $wpid = 0
          try { $wpid = [int]$cp.ProcessId } catch { $wpid = 0 }
          if ($wpid -ne $wantPid) { continue }
        }
        $e = Ensure-Window $hwnd $w
        if ($null -ne $e) { $hit = $e; $hitTitle = $title; break }
      }
      if ($type -eq 'window_gone') {
        $matched = ($null -eq $hit)
        $obs = if ($matched) { 'no matching window' } else { 'still ' + $hit.id }
      } else {
        $obs = if ($null -ne $hit) { 'found ' + $hit.id } else { 'not found' }
      }
    }
    if ($type -ne 'window_gone' -and $null -ne $hit) { $matched = $true; $hitId = [string]$hit.id }
    if ($matched) { break }
    if ((TickNow) -ge $deadline) { break }
    Start-Sleep -Milliseconds 120
  }
  $r = [ordered]@{ type = $type; matched = [bool]$matched; ms = [Math]::Round((MsFrom $st), 1); observed = $obs }
  if ($hitId -ne '') { $r['windowId'] = $hitId }
  if ($hitTitle -ne '') { $r['title'] = (TruncStr $hitTitle 80) }
  return $r
}

function Cmd-CaptureScreen($A) {
  # Native 1:1 by default, same rule as the window capture: a downscaled desktop reads as "the
  # screen was cut off" and makes the model convert coordinates it could use directly.
  $maxDim = IntArg $A 'maxDim' 0
  $st = TickNow
  if ($null -eq ('Native' -as [type])) { Err 'native_missing' 'the P/Invoke helper did not compile; capture is unavailable' }
  $cap = [Native]::CaptureScreen($maxDim)
  $v = Get-VirtScreen
  $r = [ordered]@{
    scope       = 'screen'
    method      = [string]$cap.method
    blank       = [bool]$cap.blank
    width       = [int]$cap.width
    height      = [int]$cap.height
    distinct    = [int]$cap.distinct
    pngBytes    = 0
    ms          = (MsFrom $st)
    # Measured, not assumed: the virtual screen origin is negative when a monitor sits left of or
    # above the primary one, and it is re-read through GetSystemMetrics on every call.
    screenRect  = @{ x = [int]$v.x; y = [int]$v.y; w = [int]$v.w; h = [int]$v.h }
  }
  if ($null -ne $cap.png) {
    $r['pngBytes'] = $cap.png.Length
    if (BoolArg $A 'inline' $true) { $r['pngBase64'] = [Convert]::ToBase64String($cap.png) }
  }
  if ($cap.width -gt 0 -and $cap.height -gt 0) {
    $r['imageWidth'] = [int]$cap.width
    $r['imageHeight'] = [int]$cap.height
    $r['scaleX'] = [Math]::Round([double]$v.w / [double]$cap.width, 4)
    $r['scaleY'] = [Math]::Round([double]$v.h / [double]$cap.height, 4)
    $r['coordinateMap'] = ('screenX = ' + [int]$v.x + ' + imgX * ' + [string]$r['scaleX'] + ' ; screenY = ' + [int]$v.y + ' + imgY * ' + [string]$r['scaleY'])
  }
  $note = [string]$cap.error
  if ($cap.blank) { $note += ('desktop capture came back blank (distinct colors=' + [int]$cap.distinct + '); the session may be locked or on a disconnected desktop') }
  if ($note -ne '') { $r['detail'] = (OneLine $note) }
  return $r
}

function Parse-Region($A, $wr) {
  # region = [x0,y0,x1,y1] in WINDOW physical pixels (the space snapshot rects live in), so a model
  # that zoomed by cropping can keep using the same numbers it read from the tree. Returns $null
  # when absent; clamps to the window and refuses a degenerate box instead of silently cropping 0px.
  $raw = ArgOf $A 'region'
  if ($null -eq $raw) { return $null }
  $arr = @()
  if ($raw -is [System.Collections.IEnumerable] -and -not ($raw -is [string])) { foreach ($v in $raw) { $arr += [double]$v } }
  else { $arr = @(([string]$raw) -split ',' | ForEach-Object { [double]$_.Trim() }) }
  if ($arr.Count -ne 4) { Err 'bad_arg' 'region must be [x0,y0,x1,y1]' }
  $x0 = [int][Math]::Max([double]$wr.x, [Math]::Min($arr[0], $arr[2]))
  $y0 = [int][Math]::Max([double]$wr.y, [Math]::Min($arr[1], $arr[3]))
  $x1 = [int][Math]::Min([double]($wr.x + $wr.w), [Math]::Max($arr[0], $arr[2]))
  $y1 = [int][Math]::Min([double]($wr.y + $wr.h), [Math]::Max($arr[1], $arr[3]))
  if ($x1 - $x0 -lt 8 -or $y1 - $y0 -lt 8) { Err 'bad_arg' 'region is empty or smaller than 8x8 inside the window' }
  return [ordered]@{ x = $x0; y = $y0; w = ($x1 - $x0); h = ($y1 - $y0) }
}

function Crop-PngBox($bytes, $x, $y, $w, $h) {
  $ms = New-Object System.IO.MemoryStream(, $bytes)
  $img = [System.Drawing.Image]::FromStream($ms)
  try {
    if ($x -lt 0 -or $y -lt 0 -or ($x + $w) -gt $img.Width -or ($y + $h) -gt $img.Height) {
      Err 'bad_arg' ('crop box ' + $x + ',' + $y + ' ' + $w + 'x' + $h + ' exceeds the ' + $img.Width + 'x' + $img.Height + ' capture')
    }
    $bmp = New-Object System.Drawing.Bitmap($w, $h)
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    try {
      $g.DrawImage($img, (New-Object System.Drawing.Rectangle(0, 0, $w, $h)), (New-Object System.Drawing.Rectangle($x, $y, $w, $h)), [System.Drawing.GraphicsUnit]::Pixel)
    } finally { $g.Dispose() }
    $out = New-Object System.IO.MemoryStream
    try { $bmp.Save($out, [System.Drawing.Imaging.ImageFormat]::Png) } finally { $bmp.Dispose() }
    return $out.ToArray()
  } finally {
    $img.Dispose()
    $ms.Dispose()
  }
}

function Cmd-Capture($A) {
  $entry = Window-Entry (StrArg $A 'windowId' '')
  # Native 1:1 by default. A downscaled window capture silently changes what the model can read —
  # small text turns to mush and the coordinateMap picks up a scale factor — so the honest default
  # is the window's real pixel size. Callers that want a cheaper preview pass maxDim explicitly.
  $maxDim = IntArg $A 'maxDim' 0
  $st = TickNow
  if ($null -eq ('Native' -as [type])) { Err 'native_missing' 'the P/Invoke helper did not compile; capture is unavailable' }
  $cap = [Native]::Capture([IntPtr]$entry.hwnd, $maxDim)
  $r = [ordered]@{
    windowId    = $entry.id
    method      = [string]$cap.method
    blank       = [bool]$cap.blank
    width       = [int]$cap.width
    height      = [int]$cap.height
    distinct    = [int]$cap.distinct
    isForeground = (Is-ForegroundHwnd $entry.hwnd)
    pngBytes    = 0
    ms          = (MsFrom $st)
  }
  if ($null -ne $cap.png) {
    $r['pngBytes'] = $cap.png.Length
    if (BoolArg $A 'inline' $true) { $r['pngBase64'] = [Convert]::ToBase64String($cap.png) }
  }
  # region crops the capture to a window-space box (zoom for small text). The crop happens in image
  # pixels, but the reported rect stays in the caller's coordinate space, so coordinateMap keeps
  # producing click/tree coordinates without the model doing region arithmetic.
  $wr = RectOf (Window-Ae $entry).Current
  $reg = Parse-Region $A $wr
  if ($null -ne $reg -and $null -ne $cap.png -and [int]$cap.width -gt 0 -and [int]$cap.height -gt 0 -and $wr.w -gt 0 -and $wr.h -gt 0) {
    $sx0 = [double]$wr.w / [double]$cap.width
    $sy0 = [double]$wr.h / [double]$cap.height
    $ix = [int][Math]::Max(0, [Math]::Round(([double]$reg.x - [double]$wr.x) / $sx0))
    $iy = [int][Math]::Max(0, [Math]::Round(([double]$reg.y - [double]$wr.y) / $sy0))
    $iw = [int][Math]::Max(1, [Math]::Min([int]$cap.width - $ix, [Math]::Round([double]$reg.w / $sx0)))
    $ih = [int][Math]::Max(1, [Math]::Min([int]$cap.height - $iy, [Math]::Round([double]$reg.h / $sy0)))
    $cap.png = Crop-PngBox $cap.png $ix $iy $iw $ih
    $cap.width = $iw; $cap.height = $ih
    $r['cropped'] = $true
    $r['regionRect'] = $reg
  }
  $eff = if ($null -ne $reg) { $reg } else { $wr }
  if ($cap.width -gt 0 -and $cap.height -gt 0 -and $eff.w -gt 0 -and $eff.h -gt 0) {
    $r['windowRect'] = $eff
    $r['imageWidth'] = [int]$cap.width
    $r['imageHeight'] = [int]$cap.height
    $r['scaleX'] = [Math]::Round([double]$eff.w / [double]$cap.width, 4)
    $r['scaleY'] = [Math]::Round([double]$eff.h / [double]$cap.height, 4)
    $r['coordinateMap'] = ('screenX = ' + [int]$eff.x + ' + imgX * ' + [string]$r['scaleX'] + ' ; screenY = ' + [int]$eff.y + ' + imgY * ' + [string]$r['scaleY'])
  }
  $note = [string]$cap.error
  if ($cap.blank) { $note += ('capture came back blank (distinct colors=' + [int]$cap.distinct + '); the window is not rendering into the PrintWindow DC') }
  if ($note -ne '') { $r['detail'] = (OneLine $note) }
  return $r
}

function Resolve-OcrExe {
  # The compiled WinRT shim. Shipped in worker\bin (7 KB, no model: Windows.Media.Ocr is an OS
  # component). DSH_OCR_EXE overrides it for testing. Returns $null when absent so the caller can
  # fail with a clear reason rather than a raw process error.
  $p = $env:DSH_OCR_EXE
  if ([string]::IsNullOrEmpty($p)) { $p = Join-Path $PSScriptRoot 'bin\ocr.exe' }
  if (-not (Test-Path -LiteralPath $p)) { return $null }
  return (Resolve-Path -LiteralPath $p).Path
}

function Invoke-OcrExe($exe, $pngPath) {
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $exe
  $psi.Arguments = '"' + $pngPath + '"'
  $psi.UseShellExecute = $false
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $psi.CreateNoWindow = $true
  $psi.StandardOutputEncoding = [System.Text.Encoding]::UTF8
  $proc = [System.Diagnostics.Process]::Start($psi)
  $stdout = $proc.StandardOutput.ReadToEnd()
  $stderr = $proc.StandardError.ReadToEnd()
  $proc.WaitForExit()
  return @{ code = $proc.ExitCode; out = $stdout; err = $stderr }
}

function Cmd-Ocr($A) {
  $st = TickNow
  $entry = Window-Entry (StrArg $A 'windowId' '')
  $maxDim = IntArg $A 'maxDim' 1400
  $exe = Resolve-OcrExe
  if ($null -eq $exe) { Err 'ocr_unavailable' 'ocr.exe not found (place it in worker\bin or set DSH_OCR_EXE)' }
  $ae = Window-Ae $entry
  $wr = RectOf $ae.Current
  if ($wr.w -le 0 -or $wr.h -le 0) { Err 'no_rect' 'window has no usable rect (minimized?); activate/restore it first' }
  $cap = [Native]::Capture([IntPtr]$entry.hwnd, $maxDim)
  if ($null -eq $cap.png -or [bool]$cap.blank) {
    Err 'capture_blank' ('window did not render into the capture (method=' + [string]$cap.method + ' distinct=' + [int]$cap.distinct + ')')
  }
  # OCR a region when asked: cropping first is what makes small text readable, because the OCR engine
  # sees the pixels at full size instead of inside a 1400-px-wide window shot.
  $reg = Parse-Region $A $wr
  if ($null -ne $reg -and [int]$cap.width -gt 0 -and [int]$cap.height -gt 0) {
    $sx0 = [double]$wr.w / [double]$cap.width
    $sy0 = [double]$wr.h / [double]$cap.height
    $ix = [int][Math]::Max(0, [Math]::Round(([double]$reg.x - [double]$wr.x) / $sx0))
    $iy = [int][Math]::Max(0, [Math]::Round(([double]$reg.y - [double]$wr.y) / $sy0))
    $iw = [int][Math]::Max(1, [Math]::Min([int]$cap.width - $ix, [Math]::Round([double]$reg.w / $sx0)))
    $ih = [int][Math]::Max(1, [Math]::Min([int]$cap.height - $iy, [Math]::Round([double]$reg.h / $sy0)))
    $cap.png = Crop-PngBox $cap.png $ix $iy $iw $ih
    $wr = $reg
  }
  $tmp = Join-Path ([System.IO.Path]::GetTempPath()) ('yuping-ocr-' + $PID + '-' + (Get-Random) + '.png')
  [System.IO.File]::WriteAllBytes($tmp, $cap.png)
  $imgW = [int]$cap.width; $imgH = [int]$cap.height
  $r = Invoke-OcrExe $exe $tmp
  try { Remove-Item -LiteralPath $tmp -ErrorAction SilentlyContinue } catch { }
  if ($r.code -ne 0) { Err 'ocr_failed' ('ocr.exe exit ' + [string]$r.code + ': ' + (TruncStr ([string]($r.err + $r.out)) 200)) }
  $parsed = $null
  try { $parsed = $r.out | ConvertFrom-Json } catch { Err 'ocr_parse' ('bad ocr json: ' + (TruncStr ([string]$r.out) 200)) }
  if ($null -eq $parsed -or -not [bool]$parsed.ok) { Err 'ocr_error' (TruncStr ([string]$parsed.error) 200) }
  # The capture is the whole window at its physical size (possibly downscaled to maxDim), so image
  # pixels map onto the window rect by a per-axis scale; word centers become clickable screen points.
  $sx = [double]$wr.w / [double]$imgW
  $sy = [double]$wr.h / [double]$imgH
  $words = @()
  foreach ($wd in $parsed.words) {
    $words += [ordered]@{
      text = [string]$wd.t
      cx   = [int]([double]$wr.x + (([double]$wd.x + [double]$wd.w / 2.0) * $sx))
      cy   = [int]([double]$wr.y + (([double]$wd.y + [double]$wd.h / 2.0) * $sy))
      rect = [ordered]@{
        x = [int]([double]$wr.x + [double]$wd.x * $sx)
        y = [int]([double]$wr.y + [double]$wd.y * $sy)
        w = [int]([double]$wd.w * $sx)
        h = [int]([double]$wd.h * $sy)
      }
    }
  }
  return [ordered]@{
    windowId    = $entry.id
    engine      = 'windows-media-ocr'
    imageWidth  = $imgW
    imageHeight = $imgH
    windowRect  = $wr
    cropped     = [bool]($null -ne $reg)
    scaleX      = [Math]::Round($sx, 4)
    scaleY      = [Math]::Round($sy, 4)
    text        = [string]$parsed.text
    count       = $words.Count
    words       = $words
    ms          = (MsFrom $st)
  }
}

function Cmd-FindText($A) {
  $st = TickNow
  $entry = Window-Entry (StrArg $A 'windowId' '')
  $text = StrArg $A 'text' ''
  if ($text -eq '') { Err 'missing_arg' 'find_text needs text' }
  $exact = BoolArg $A 'exact' $false
  $max = IntArg $A 'max' 60
  $ae = Window-Ae $entry
  if ($null -eq $ae) { Err 'window_not_found' ("window " + $entry.id + " is gone") }
  # ---- cached scan: Activate a PRIVATE request (same property/pattern shape as the snapshot
  # request, incl. pattern availability + RuntimeId), so FindAll returns elements that already
  # carry their cache and the per-element loop reads $c.Cached with no per-node round-trips
  # (measured ~160 ms for a ~500-element tree vs ~650 ms of live Current reads). Deliberately a
  # SEPARATE request object (Find-CacheRequest), never the shared $script:snapReq. Mode stays Full,
  # so refs minted from these elements are still live elements and every later pattern call on
  # them works. The scope is popped before the element loop: the cache stays materialised on the
  # elements themselves. Any failure here falls back to the historical live scan below.
  $all = @()
  $usedCached = $false
  $freq = Find-CacheRequest
  if ($null -ne $freq) {
    try {
      # [void] on both Activate and Pop is load-bearing: Activate returns a CacheRequestActivation
      # marker, and a bare expression inside a function joins the function's OUTPUT STREAM — the
      # reply would then be [result, activation] and every consumer would read garbage.
      [void]$freq.Activate()
      try {
        $all = @($ae.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition))
        # One probe decides the batch: an element without a usable cache throws on .Cached, and
        # then everything is re-enumerated through the live path below.
        if ($all.Count -gt 0) { $null = $all[0].Cached; $usedCached = $true }
      } finally {
        try { [void]$freq.Pop() } catch { }
      }
    } catch { $usedCached = $false }
  }
  if (-not $usedCached) {
    try { $all = @($ae.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)) } catch { Err 'uia_error' ('FindAll threw: ' + $_.Exception.Message) }
  }
  $out = New-Object System.Collections.Generic.List[object]
  # How many times each (name, controlType) pair has been emitted so far. A `by` descriptor is
  # resolved later by FindFirst, which always returns the first match — so without this, a window
  # with three "复制" buttons can only ever reach the first one and the model's second/third pick
  # silently lands on the wrong control ("点不准" with perfect coordinates). Carrying `nth` in the
  # descriptor makes each match individually addressable.
  $seen = @{}
  $matchedTotal = 0
  $truncated = $false
  foreach ($c in $all) {
    # Same per-element guard as before, but a timeout no longer DISCARDS the command: every hit
    # already collected is still true, so the partial list returns marked truncated (the old
    # deadline_exceeded error threw away all of it — the model paid for a full scan and got
    # nothing back).
    if ($script:W.dl -ne [Int64]::MaxValue -and (TickNow) -gt $script:W.dl) { $truncated = $true; break }
    try { $cp = if ($usedCached) { $c.Cached } else { $c.Current } } catch { continue }
    $n = [string]$cp.Name
    $ctn = ''
    if ($n -eq '') {
      # A nameless Edit/Document/Text can still carry the text the caller is after (a label-less
      # input box's content lives in its value, not its name). This used to read $cp.Value — a
      # property AutomationElementInformation does not HAVE — so it silently returned '' forever
      # and the documented value search never fired. Read the value from ValuePattern, for that
      # narrow type set only, so the extra pattern call stays rare on container-heavy trees.
      try { $ctn = ControlTypeName $cp.ControlType } catch { $ctn = '' }
      if ($ctn -eq 'Edit' -or $ctn -eq 'Document' -or $ctn -eq 'Text') {
        try {
          $vp = $c.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern)
          if ($null -ne $vp) { $n = [string]$vp.Current.Value }
        } catch { $n = '' }
      }
    }
    if ($n.Length -eq 0) { continue }
    # Literal, case-insensitive containment. -like treated * ? [ ] in the caller's text as
    # wildcards, so searching for a name containing brackets matched unrelated controls.
    $m = if ($exact) { $n.Equals($text, [StringComparison]::OrdinalIgnoreCase) } else { $n.IndexOf($text, [StringComparison]::OrdinalIgnoreCase) -ge 0 }
    if (-not $m) { continue }
    # The honest hit total, INCLUDING everything past max: the scan already walked the tree, so
    # counting the tail costs one Name read per remaining element and turns the silent drop into
    # a reported truncation (matchedTotal > count ⇔ the reply must say so).
    $matchedTotal += 1
    if ($out.Count -ge $max) { $truncated = $true; continue }
    $rc = RectOf $cp
    if ($ctn -eq '') { $ctn = ControlTypeName $cp.ControlType }
    $key = $ctn + '#' + $n
    $nth = 1
    if ($seen.ContainsKey($key)) { $nth = $seen[$key] + 1 }
    $seen[$key] = $nth
    # The descriptor must be able to RESOLVE later, so it is built from the real identity, never
    # from the display text: a name cut at 160 chars could never satisfy an exact match, and a
    # non-empty AutomationId is a stable anchor when the visible label changes or repeats.
    $selName = $n
    $pats = @()
    try { $pats = PatternsOf $c } catch { $pats = @() }
    $node = [ordered]@{
      controlType  = $ctn
      name         = (TruncStr $n 160)
      className    = [string]$cp.ClassName
      automationId = [string]$cp.AutomationId
      patterns     = @($pats)
      enabled      = [bool]$cp.IsEnabled
      isOffscreen  = [bool]$cp.IsOffscreen
      rect         = $rc
      depth        = 0
    }
    # Same convention the snapshot uses: when the node's 160-cut display name differs from the
    # real one, carry the untruncated name so a recipe can re-resolve it strictly.
    if ($n.Length -gt 160) { $node['fullName'] = $n }
    $byDesc = @{ controlType = $ctn }
    if ($selName.Length -gt 200) {
      $byDesc['name'] = $selName.Substring(0, 200)
      $byDesc['nameExact'] = $false
    } else {
      $byDesc['name'] = $selName
    }
    if ([string]$node.automationId -ne '') { $byDesc['automationId'] = [string]$node.automationId }
    if ($nth -gt 1) { $byDesc['nth'] = $nth }
    # Issue a ref for every hit. find_text used to return only coordinates and a by-descriptor, so
    # computer_act (which takes a ref and nothing else) could not be driven from a search result —
    # the model had to fall back to a physical computer_click, moving the real cursor for what
    # should have been a background action. Refs cost one table entry each and make the two tools
    # compose.
    $refRec = $null
    try { $refRec = New-Ref $entry $c $cp $node } catch { $refRec = $null }
    # The item reads back what the node already holds — className/automationId/enabled/isOffscreen
    # were each read TWICE before (once for $node, once for $item), one avoidable round-trip each.
    $item = [ordered]@{
      name         = $node.name
      controlType  = $ctn
      className    = $node.className
      automationId = $node.automationId
      rect         = $rc
      enabled      = $node.enabled
      isOffscreen  = $node.isOffscreen
      patterns     = $node.patterns
      ref          = $(if ($null -ne $refRec) { $refRec.ref } else { $null })
      center       = @{ x = ($rc.x + [int]($rc.w / 2)); y = ($rc.y + [int]($rc.h / 2)) }
      # nth is only meaningful once a duplicate exists; a unique hit keeps the old 1-field shape
      # and nth=1 so recipes saved before this change still replay against the same element.
      nth          = $nth
      by           = $byDesc
    }
    $out.Add($item) | Out-Null
  }
  $r = [ordered]@{ windowId = $entry.id; revision = $entry.revision; text = $text; matches = $out; count = $out.Count; scanned = $all.Count; matchedTotal = $matchedTotal; truncated = [bool]$truncated; ms = (MsFrom $st) }
  # Position metadata, same contract as snapshot's: advisory fields, omitted on failure.
  try {
    $obsHeader = Window-ObservationHeader $entry
    if ($null -ne $obsHeader) {
      foreach ($k in @($obsHeader.Keys)) { $r[$k] = $obsHeader[$k] }
    }
  } catch { }
  return $r
}

function Resolve-LaunchTarget($app) {
  $info = @{ path = ''; via = '' }
  if ($null -eq $app -or [string]$app -eq '') { Err 'missing_arg' 'launch needs app, uri or msAppAlias' }
  $app = [string]$app
  if ($app -match '[\\/]' -and (Test-Path -LiteralPath $app)) {
    $info.path = (Resolve-Path -LiteralPath $app).Path
    $info.via = 'literal-path'
    return $info
  }
  $names = @($app)
  if ($app -notmatch '\.(exe|com)$') { $names = @(($app + '.exe'), $app) }
  $win = $env:SystemRoot
  foreach ($n in $names) {
    foreach ($dir in @(($win + '\System32'), ($win + '\SysWOW64'), $win)) {
      $f = Join-Path $dir $n
      if (Test-Path -LiteralPath $f -PathType Leaf) { $info.path = $f; $info.via = 'windows-dir'; return $info }
    }
    $wa = Join-Path $env:LOCALAPPDATA ('Microsoft\WindowsApps\' + $n)
    if (Test-Path -LiteralPath $wa) { $info.path = $wa; $info.via = 'app-execution-alias'; return $info }
    foreach ($hive in @('HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths', 'HKCU:\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths')) {
      $key = $hive + '\' + $n
      if (Test-Path -LiteralPath $key) {
        $v = (Get-ItemProperty -LiteralPath $key -ErrorAction SilentlyContinue).'(default)'
        if ($null -ne $v -and [string]$v -ne '' -and (Test-Path -LiteralPath ([string]$v))) { $info.path = [string]$v; $info.via = 'app-paths-registry'; return $info }
      }
    }
  }
  # PATH, but only real Windows executables. Git's usr/bin ships POSIX scripts named
  # like windows tools; ShellExecute on those opens an editor instead of the tool.
  foreach ($n in $names) {
    foreach ($dir in ($env:PATH -split ';')) {
      if ($dir -eq '') { continue }
      if ($dir -match '(?i)\\git\\|\\usr\\bin|\\bin\\sh|\\msys|\\cygwin|\\busybox') { continue }
      $f = Join-Path $dir $n
      if (Test-Path -LiteralPath $f -PathType Leaf) {
        $it = Get-Item -LiteralPath $f
        if ($it.Extension -eq '.exe' -or $it.Extension -eq '.com') { $info.path = $it.FullName; $info.via = 'path'; return $info }
      }
    }
  }
  $roots = @(($env:APPDATA + '\Microsoft\Windows\Start Menu\Programs'), ($env:ProgramData + '\Microsoft\Windows\Start Menu\Programs')) | Where-Object { Test-Path -LiteralPath $_ }
  foreach ($n in $names) {
    $stem = ($n -replace '\.(exe|com)$', '')
    $lnk = Get-ChildItem -LiteralPath $roots[0] -Recurse -Filter '*.lnk' -ErrorAction SilentlyContinue | Where-Object { $_.BaseName -replace ' & ', '' -match ('(?i)^' + [regex]::Escape($stem) + '$') } | Select-Object -First 1
    if ($null -eq $lnk -and $roots.Count -gt 1) {
      $lnk = Get-ChildItem -LiteralPath $roots[1] -Recurse -Filter '*.lnk' -ErrorAction SilentlyContinue | Where-Object { $_.BaseName -replace ' & ', '' -match ('(?i)^' + [regex]::Escape($stem) + '$') } | Select-Object -First 1
    }
    if ($null -ne $lnk) { $info.path = $lnk.FullName; $info.via = 'start-menu'; return $info }
  }
  Err 'launch_failed' ("cannot resolve '" + $app + "' through windows-dir, app-execution-alias, app-paths, PATH or start-menu")
}

function Cmd-Launch($A) {
  $app = StrArg $A 'app' ''
  $alias = StrArg $A 'msAppAlias' ''
  $uri = StrArg $A 'uri' ''
  $timeoutMs = IntArg $A 'timeoutMs' 8000
  $argList = ListOf (ArgOf $A 'args')
  $titleFilter = StrArg $A 'title' ''
  $classFilter = StrArg $A 'class' ''
  if ($app -eq '' -and $alias -eq '' -and $uri -eq '') { Err 'missing_arg' 'launch needs app, msAppAlias or uri' }
  # app accepts protocol URIs too (for example microsoft.windows.camera:). A drive
  # prefix, including drive-relative C:foo, is a Windows path rather than a URI scheme.
  if ($uri -eq '' -and $alias -eq '' -and $app -match '^[A-Za-z][A-Za-z0-9+.-]*:' -and $app -notmatch '^[A-Za-z]:') { $uri = $app }
  $exe = ''; $via = ''
  $st = TickNow
  if ($uri -ne '') { $exe = $uri; $via = 'uri-shell' }
  elseif ($alias -ne '') { $r = Resolve-LaunchTarget $alias; $exe = $r.path; $via = 'ms-app-alias:' + $r.via }
  else { $r = Resolve-LaunchTarget $app; $exe = $r.path; $via = $r.via }
  $argline = ''
  foreach ($a in $argList) {
    $sa = [string]$a
    if ($sa -match '[\s"]') { $argline += ' "' + $sa.Replace('"', '\"') + '"' } else { $argline += ' ' + $sa }
  }
  $argline = $argline.Trim()
  $beforePids = @{}
  foreach ($pr in [System.Diagnostics.Process]::GetProcesses()) { try { $beforePids[[string]$pr.Id] = 1 } catch { } }
  $beforeHwnds = @{}
  $beforeTitle = @{}
  foreach ($w in (RootWindows)) {
    $cp = $null
    try { $cp = $w.Current; $bh = [int]$cp.NativeWindowHandle } catch { continue }
    if ($bh -eq 0) { continue }
    $beforeHwnds[[string]$bh] = 1
    $beforeTitle[[string]$bh] = ([string]$cp.Name).ToLowerInvariant()
  }
  # Optional title/appName hint. On Windows 11 `notepad` is a store alias and the real
  # editor is a SINGLE process that owns every open document: launching a file folds it
  # into a window that already existed, so neither a new pid nor a new hwnd appears -- the
  # only observable event is that window's TITLE changing to mention our file. Deriving the
  # hint from the file argument's basename (never from the app name) is what lets us resolve
  # our own document without ever matching a foreign document (e.g. CARVE-*.md) in the same
  # process. An explicit title/appName always wins.
  $hint = ''
  foreach ($tok in @($titleFilter)) {
    $t = [string]$tok
    if ($t -ne '') { $hint = $t.ToLowerInvariant(); break }
  }
  if ($hint -eq '') {
    foreach ($a in $argList) {
      $sa = [string]$a
      if ($sa -match '[\\/]' -or $sa -match '\.[A-Za-z0-9]{1,8}$') {
        $base = ($sa -replace '[\\/]+$', '')
        $base = $base -replace '^.*[\\/]', ''
        $base = $base -replace '\.[A-Za-z0-9]{1,8}$', ''
        if ($base.Length -ge 3) { $hint = $base.ToLowerInvariant(); break }
      }
    }
  }
  $launchedPid = 0
  try {
    $pi = New-Object System.Diagnostics.ProcessStartInfo
    $pi.FileName = $exe
    $pi.Arguments = $argline
    $pi.UseShellExecute = $true
    $cwd = StrArg $A 'cwd' ''
    if ($cwd -ne '') { $pi.WorkingDirectory = $cwd }
    $proc = [System.Diagnostics.Process]::Start($pi)
    if ($null -ne $proc) { $launchedPid = $proc.Id }
  } catch {
    Err 'launch_failed' ("Process.Start('" + $exe + "') threw: " + $_.Exception.Message)
  }
  $left = BudgetLeftMs
  $budget = $timeoutMs
  if ($budget -gt $left) { $budget = [int]$left }
  if ($budget -lt 200) { $budget = 200 }
  $deadline = (TickNow) + ([Int64]$budget * 10000)
  $foundEntry = $null
  $matchedBy = ''
  $foundPidNew = $false
  $fallbackEntry = $null
  $fallbackBy = ''
  $fallbackPidNew = $false
  while ($true) {
    Test-Deadline 'launch'
    foreach ($w in (RootWindows)) {
      $hwnd = 0; $cp = $null
      try { $cp = $w.Current; $hwnd = [int]$cp.NativeWindowHandle } catch { continue }
      if ($hwnd -eq 0) { continue }
      $hk = [string]$hwnd
      $isNew = -not $beforeHwnds.ContainsKey($hk)
      $p = [int]$cp.ProcessId
      $isPidNew = ($launchedPid -ne 0 -and $p -eq $launchedPid) -or (-not $beforePids.ContainsKey([string]$p))
      $tNow = ([string]$cp.Name).ToLowerInvariant()
      $titleChanged = ($beforeTitle.ContainsKey($hk) -and ($beforeTitle[$hk] -ne $tNow))
      $hintHit = ($hint -ne '' -and $tNow.Contains($hint))
      # A STRONG candidate is a top-level window that appeared after the start timestamp
      # (new hwnd or new owner pid -- the store-alias handoff) OR the window whose title
      # changed to mention our file after the start timestamp (Win11 single-process tab reuse).
      # A WEAK candidate is a visible top-level window that already carries our hint; it is only
      # used after the full budget, so a genuinely new window still wins over a stale same-named one.
      $strong = ($isNew -or $isPidNew) -or ($titleChanged -and $hintHit)
      $weak = ($hintHit -and -not $isNew -and -not $isPidNew -and -not $titleChanged)
      if (-not $strong -and -not $weak) { continue }
      # When we have a discriminator hint, even a new window must belong to it -- that is what
      # keeps an unrelated popup (or another document in the same process) from being grabbed.
      if ($hint -ne '' -and -not $hintHit) { continue }
      $rc = RectOf $cp
      $iconic = $false
      try { $iconic = [Native]::IsIconic([IntPtr]$hwnd) } catch { }
      if (($rc.w -lt 40 -or $rc.h -lt 40) -and -not $iconic) { continue }
      if ($titleFilter -ne '' -and ([string]$tNow).IndexOf($titleFilter, [StringComparison]::OrdinalIgnoreCase) -lt 0) { continue }
      if ($classFilter -ne '' -and ([string]$cp.ClassName).IndexOf($classFilter, [StringComparison]::OrdinalIgnoreCase) -lt 0) { continue }
      $e = Ensure-Window $hwnd $w
      if ($null -eq $e) { continue }
      if ($strong) {
        $foundEntry = $e
        if ($p -eq $launchedPid) { $matchedBy = 'launched-pid' }
        elseif ($isPidNew -and -not $isNew) { $matchedBy = 'new-pid-handoff' }
        elseif ($isNew) { $matchedBy = 'new-hwnd' }
        else { $matchedBy = 'title-change-handoff' }
        $foundPidNew = $isPidNew
        break
      } elseif ($null -eq $fallbackEntry) {
        $fallbackEntry = $e; $fallbackBy = 'title-hint-reuse'; $fallbackPidNew = $isPidNew
      }
    }
    if ($null -ne $foundEntry) { break }
    if ((TickNow) -ge $deadline) { break }
    Start-Sleep -Milliseconds 150
  }
  if ($null -eq $foundEntry -and $null -ne $fallbackEntry) {
    $foundEntry = $fallbackEntry; $matchedBy = $fallbackBy; $foundPidNew = $fallbackPidNew
  }
  if ($null -eq $foundEntry) {
    $script:W.stats.refused += 1
    Err 'window_not_found' ("launched " + $exe + " (pid " + $launchedPid + ") but no matching new window appeared within " + $budget + 'ms')
  }
  $ae = Window-Ae $foundEntry
  $cp2 = $ae.Current
  # The plugin may only claim ownership of a window it actually created. When the owning
  # process already existed before this launch (the Win11 single-process hand-off), that same
  # process also hosts the user's other documents, so returning its pid would let a later
  # policy check treat those documents as ours and close them. In that case report the
  # launcher pid instead -- disjoint from the window owner -- so policy keeps treating the
  # window as foreign and it must be closed explicitly. Only a brand-new owner pid is claimed.
  $ownerPid = [int]$foundEntry.pid
  $claimPid = if ($foundPidNew) { $ownerPid } else { $launchedPid }
  return [ordered]@{
    pid         = $claimPid
    ownerPid    = $ownerPid
    windowId    = $foundEntry.id
    title       = (TruncStr ([string]$cp2.Name) 200)
    class       = [string]$cp2.ClassName
    appearedMs  = [Math]::Round((MsFrom $st), 1)
    launchedPid = $launchedPid
    matchedBy   = $matchedBy
    exe         = $exe
    via         = $via
    revision    = $foundEntry.revision
  }
}

function Remove-Window($entry) {
  $refs = @()
  foreach ($snap in $entry.snapshots) { $refs += $snap.refs }
  foreach ($rk in $refs) {
    $r = $script:W.refs.Item($rk)
    if ($null -ne $r) {
      # No Marshal.ReleaseComObject here: managed UIA elements are not COM objects
      # (IsComObject(AutomationElement::RootElement) is False), so the call always threw and an
      # empty catch swallowed it. GC reclaims the wrappers once the last reference drops.
      $r.ae = $null
      $script:W.refs.Remove($rk) | Out-Null
    }
    $i = $script:W.refOrder.IndexOf($rk)
    if ($i -ge 0) { $script:W.refOrder.RemoveAt($i) }
    $script:W.totalRefs -= 1
  }
  $entry.snapshots.Clear()
  $script:W.winByHwnd.Remove([string]$entry.hwnd) | Out-Null
  $script:W.windows.Remove($entry.id) | Out-Null
}

function Cmd-CloseWindow($A) {
  $entry = Window-Entry (StrArg $A 'windowId' '')
  $timeoutMs = IntArg $A 'timeoutMs' 3000
  $method = ''
  $ae = Window-Ae $entry
  if ($null -eq $ae) {
    Remove-Window $entry
    return [ordered]@{ windowId = $entry.id; closed = $true; method = 'already-gone' }
  }
  $wp = GetPattern $ae 'Window'
  if ($null -ne $wp) {
    try { $wp.Close(); $method = 'windowpattern' } catch { $method = 'windowpattern-threw' }
  }
  if ($method -eq '') {
    try {
      [void][Native]::PostMessageW([IntPtr]$entry.hwnd, 0x0010, [IntPtr]0, [IntPtr]0)
      $method = 'postmessage-wm_close'
    } catch { Err 'action_failed' ('PostMessage WM_CLOSE threw: ' + $_.Exception.Message) }
  }
  $st = TickNow
  $left = BudgetLeftMs
  $budget = $timeoutMs
  if ($budget -gt $left) { $budget = [int]$left }
  $gone = $false
  $dialogs = New-Object System.Collections.Generic.List[object]
  while ((TickNow) -lt ($st + ([Int64]$budget * 10000))) {
    $alive = $false
    foreach ($w in (RootWindows)) {
      $h = 0
      try { $cp = $w.Current; $h = [int]$cp.NativeWindowHandle } catch { continue }
      if ($h -eq $entry.hwnd) { $alive = $true; continue }
      if ([int]$cp.ProcessId -eq $entry.pid) {
        $cn = [string]$cp.ClassName
        if ($cn -eq '#32770' -or $cn -like '*Dialog*' -or $cn -like '*XamlWindow*') {
          $known = $false
          foreach ($d in $dialogs) { if ($d.hwnd -eq $h) { $known = $true } }
          if (-not $known) {
            $de = Ensure-Window $h $w
            $dialogs.Add([ordered]@{ windowId = $de.id; hwnd = $h; class = $cn; title = (TruncStr ([string]$cp.Name) 120) }) | Out-Null
          }
        }
      }
    }
    if (-not $alive) { $gone = $true; break }
    Start-Sleep -Milliseconds 120
  }
  $r = [ordered]@{
    windowId        = $entry.id
    method          = $method
    closed          = $gone
    pidStillRunning = $false
    waitedMs        = (MsFrom $st)
    dialogAppeared  = ($dialogs.Count -gt 0)
  }
  if (-not $gone) {
    try { $null = [System.Diagnostics.Process]::GetProcessById($entry.pid); $r['pidStillRunning'] = $true } catch { }
    if ($dialogs.Count -gt 0) {
      $r['dialogs'] = $dialogs
      $r['detail'] = 'a modal dialog is blocking the close; resolve it with find_text + act (the worker never clicks on its own)'
    } else {
      $r['detail'] = 'the window ignored the close request'
    }
  } else {
    Remove-Window $entry
  }
  return $r
}

function Cmd-Shutdown($A) {
  return [ordered]@{
    closed    = $true
    totalRefs = $script:W.totalRefs
    windows   = $script:W.windows.Count
    workerPid = [int]$PID
  }
}

# ---------------------------------------------------------------- physical pointer channel
# This is the only place in the worker that puts motion on the desktop. It is deliberately
# separate from the UIA action channel: `act`/`commit_batch` deliver in the background and must
# keep the cursor still, while pointer_* moves the real OS cursor so a human (and the cursor
# halo) can see the agent working.
#
# Mechanics:
#   * every event is SendInput(INPUT_MOUSE) with MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_MOVE |
#     MOUSEEVENTF_VIRTUALDESK, dx/dy normalised to 0..65535 across the VIRTUAL screen
#   * SetCursorPos is not used and not even declared: placing the cursor would produce a single
#     observable position, and the acceptance test measures a trajectory
#   * coordinates are screen pixels in the same space UIA BoundingRectangle reports (physical,
#     because the worker made itself per-monitor-v2 aware at startup)
#   * the default glide is clamp(90 + distance * 0.35, 90, 600) ms, sampled every 8 ms along an
#     ease-in-out cubic straight line, so the middle steps are the longest and nothing teleports
#   * a click or a drag re-reads the window under the point (WindowFromPoint) immediately before
#     it presses and refuses unless the caller's `expect` matches; the overlay windows this plugin
#     draws are WS_EX_TRANSPARENT, so hit-testing here is already overlay-free
$script:ptrVirt = $null
$script:ptrPrecision = $false

function Ensure-Pointer {
  if (-not $script:nativeLoaded) { Err 'native_unavailable' 'the SendInput helper did not compile (Add-Type failed), the pointer channel is off' }
}

function Get-VirtScreen {
  if ($null -eq $script:ptrVirt) {
    $x = 0; $y = 0; $w = 0; $h = 0
    try {
      # SM_XVIRTUALSCREEN=76 SM_YVIRTUALSCREEN=77 SM_CXVIRTUALSCREEN=78 SM_CYVIRTUALSCREEN=79
      $x = [int][Native]::GetSystemMetrics(76); $y = [int][Native]::GetSystemMetrics(77)
      $w = [int][Native]::GetSystemMetrics(78); $h = [int][Native]::GetSystemMetrics(79)
    } catch { }
    if ($w -le 0 -or $h -le 0) {
      # Fall back to the primary monitor's metrics, never to a guessed resolution: a hardcoded
      # 1920x1080 makes every coordinate normalisation wrong on any other display, and the error
      # is silent — SendInput just lands somewhere else.
      try { $w = [int][Native]::GetSystemMetrics(0); $h = [int][Native]::GetSystemMetrics(1) } catch { }
      $x = 0; $y = 0
    }
    if ($w -le 0 -or $h -le 0) {
      # Last resort: ask the display stack directly (System.Windows.Forms knows the desktop even
      # when the user32 metrics call failed). Still measured, never assumed.
      try {
        $b = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
        $x = [int]$b.X; $y = [int]$b.Y; $w = [int]$b.Width; $h = [int]$b.Height
      } catch { }
    }
    if ($w -le 0 -or $h -le 0) {
      Err 'screen_unknown' 'cannot measure the virtual screen: GetSystemMetrics and Screen.Bounds both reported no area'
    }
    $script:ptrVirt = @{ x = $x; y = $y; w = $w; h = $h }
    Log ('pointer virtual screen ' + $x + ',' + $y + ' ' + $w + 'x' + $h + ' inputByteSize=' + [Native]::InputByteSize)
  }
  return $script:ptrVirt
}

# winmm timer resolution: without it Thread.Sleep(1) can overshoot to ~15 ms and an 8 ms cadence
# quietly becomes a 16 ms one. Raised once for the life of the worker (it is cheap, and the cost
# of raising/releasing around every glide is a first sample that lands late).
function Begin-Precision {
  if ($script:ptrPrecision) { return }
  try { [void][Native]::timeBeginPeriod(1) } catch { }
  $script:ptrPrecision = $true
}

# Pixel -> 0..65535. The +0.5 puts the event on the pixel centre, which is what makes the last
# sample of a glide land on the requested pixel instead of one pixel short of it.
function To-Norm($px, $py, $v) {
  $nx = [int][Math]::Round((([double]$px - [double]$v.x) + 0.5) / [double]$v.w * 65535.0)
  $ny = [int][Math]::Round((([double]$py - [double]$v.y) + 0.5) / [double]$v.h * 65535.0)
  if ($nx -lt 0) { $nx = 0 } elseif ($nx -gt 65535) { $nx = 65535 }
  if ($ny -lt 0) { $ny = 0 } elseif ($ny -gt 65535) { $ny = 65535 }
  return @{ x = $nx; y = $ny }
}

function Pointer-Pos {
  $v = Get-VirtScreen
  try {
    $a = [Native]::CursorXY()
    $x = [int]$a[0]; $y = [int]$a[1]
    if ($x -eq -1 -and $y -eq -1) { return Cursor-Pos }
    if ($x -lt $v.x -or $x -ge ($v.x + $v.w) -or $y -lt $v.y -or $y -ge ($v.y + $v.h)) {
      Log ('pointer: cursor (' + $x + ',' + $y + ') is outside the reported virtual screen')
    }
    return @{ x = $x; y = $y }
  } catch { return Cursor-Pos }
}

function Apply-Ease($t, $kind) {
  if ($t -le 0) { return 0.0 }
  if ($t -ge 1) { return 1.0 }
  switch ($kind) {
    'linear' { return [double]$t }
    'ease-in' { return $t * $t * $t }
    'ease-out' { $u = 1.0 - $t; return 1.0 - ($u * $u * $u) }
    default {
      if ($t -lt 0.5) { return 4.0 * $t * $t * $t }
      $u = -2.0 * $t + 2.0
      return 1.0 - ($u * $u * $u) / 2.0
    }
  }
}

function Wait-Tick($deadlineTick) {
  while ((TickNow) -lt $deadlineTick) {
    $rem = ([double]$deadlineTick - [double](TickNow)) / 10000.0
    if ($rem -gt 2.5) {
      try { [Threading.Thread]::Sleep(1) } catch { break }
    } else {
      try { [Threading.Thread]::SpinWait(8) } catch { break }
    }
  }
}

function Glide-Duration($distancePx, $requestedMs) {
  $auto = 90.0 + $distancePx * 0.35
  if ($auto -lt 90.0) { $auto = 90.0 }
  if ($auto -gt 600.0) { $auto = 600.0 }
  if ($requestedMs -gt 0) {
    $d = [double]$requestedMs
    if ($d -lt 8.0) { $d = 8.0 }
    if ($d -gt 4000.0) { $d = 4000.0 }
    return @{ durationMs = [int][Math]::Round($d); source = 'caller' }
  }
  return @{ durationMs = [int][Math]::Round($auto); source = 'formula' }
}

# The path itself. Emits exactly floor(durationMs/8) absolute moves (or 2 when teleporting, which
# only the acceptance test does), sleeping until each 8 ms slot rather than sleeping 8 ms, so the
# cadence does not drift with timer resolution.
function Send-Pointer-Path($fromX, $fromY, $toX, $toY, $durationMs, $ease, $teleport) {
  $v = Get-VirtScreen
  $st = TickNow
  $expected = [int][Math]::Floor([double]$durationMs / 8.0)
  if ($expected -lt 1) { $expected = 1 }
  $points = New-Object System.Collections.Generic.List[object]
  $sent = 0
  $t0 = TickNow
  Begin-Precision
  if ($teleport) {
    $a = To-Norm $fromX $fromY $v
    if ([Native]::AbsMove($a.x, $a.y) -ne 1) { Err 'input_blocked' 'SendInput refused the move event (UIPI or a blocked input desktop)' }
    $sent++
    [void]$points.Add([ordered]@{ x = [int]$fromX; y = [int]$fromY; t = (MsFrom $t0) })
    $b = To-Norm $toX $toY $v
    if ([Native]::AbsMove($b.x, $b.y) -ne 1) { Err 'input_blocked' 'SendInput refused the move event (UIPI or a blocked input desktop)' }
    $sent++
    [void]$points.Add([ordered]@{ x = [int]$toX; y = [int]$toY; t = (MsFrom $t0) })
  } else {
    for ($i = 1; $i -le $expected; $i++) {
      if (Test-Escape) { Err 'cancelled' 'ESC pressed during pointer motion; glide aborted' }
      $f = Apply-Ease ([double]$i / [double]$expected) $ease
      $px = [int][Math]::Round([double]$fromX + ([double]$toX - [double]$fromX) * $f)
      $py = [int][Math]::Round([double]$fromY + ([double]$toY - [double]$fromY) * $f)
      if ($i -eq $expected) { $px = [int]$toX; $py = [int]$toY }   # never leave a rounding stub
      $n = To-Norm $px $py $v
      if ([Native]::AbsMove($n.x, $n.y) -ne 1) { Err 'input_blocked' ('SendInput dropped the move event at step ' + $i + ' of ' + $expected) }
      $sent++
      [void]$points.Add([ordered]@{ x = $px; y = $py; t = (MsFrom $t0) })
      Wait-Tick ($t0 + ([Int64]$i * 8 * 10000))
    }
  }
  return @{
    sent       = $sent
    expected   = $expected
    points     = $points
    ms         = (MsFrom $st)
    teleport   = [bool]$teleport
    durationMs = [int]$durationMs
    ease       = [string]$ease
  }
}

function Req-Coord($A, $name, $label) {
  $v = ArgOf $A $name
  if ($null -eq $v) { Err 'missing_arg' ("pointer needs a '" + $name + "' coordinate" + $(if ($label) { ' of ' + $label } else { '' })) }
  $d = $null
  try { $d = [double]$v } catch { Err 'bad_arg' ("'" + $name + "' is not a number: " + (OneLine ([string]$v))) }
  if ([double]::IsNaN($d) -or [double]::IsInfinity($d)) { Err 'bad_arg' ("'" + $name + "' is not finite") }
  return [int][Math]::Round($d)
}

function Assert-In-Station($x, $y) {
  $v = Get-VirtScreen
  if ($x -lt $v.x -or $x -gt ($v.x + $v.w - 1) -or $y -lt $v.y -or $y -gt ($v.y + $v.h - 1)) {
    Err 'out_of_bounds' ("point " + $x + "," + $y + " is outside the virtual screen " + $v.x + "," + $v.y + " " + $v.w + "x" + $v.h)
  }
}

function Window-Under-Info($x, $y) {
  $h = [Native]::HitTest([int]$x, [int]$y)
  $app = ''
  if ($h.pid -gt 0) { $app = ProcNameOf ([int]$h.pid) }
  return [ordered]@{
    hwnd     = [int64]$h.root
    hitHwnd  = [int64]$h.hit
    class    = (TruncStr ([string]$h.rootClass) 80)
    hitClass = (TruncStr ([string]$h.hitClass) 80)
    title    = (TruncStr ([string]$h.title) 140)
    pid      = [int64]$h.pid
    app      = $app
  }
}

function Expect-Of($A) {
  $e = Dict (ArgOf $A 'expect')
  if ($null -eq $e -or -not ($e -is [System.Collections.IDictionary])) { $e = @{} }
  $hwnd = $e.Item('hwnd')
  if ($null -eq $hwnd) { $hwnd = ArgOf $A 'expectHwnd' }
  $title = $e.Item('titleContains')
  if ($null -eq $title -or [string]$title -eq '') { $title = StrArg $A 'expectTitleContains' '' }
  $wid = [string]$e.Item('windowId')
  $allow = BoolArg $A 'allowAnyTarget' $false
  if ($null -ne $e.Item('allowAnyTarget')) { $allow = BoolArg $e 'allowAnyTarget' $allow }
  $hwndI = 0
  if ($null -ne $hwnd -and [string]$hwnd -ne '') {
    try { $hwndI = [int64][double]$hwnd } catch { Err 'bad_arg' ("expect.hwnd is not a number: " + (OneLine ([string]$hwnd))) }
  }
  if ($hwndI -eq 0 -and $wid -ne '') {
    $entry = $script:W.windows.Item($wid)
    if ($null -eq $entry) { Err 'unknown_window' ("expect.windowId '" + $wid + "' is not a window this worker knows") }
    try { $hwndI = [int64]$entry.hwnd } catch { $hwndI = 0 }
  }
  $titleS = [string]$title
  return @{ hwnd = $hwndI; title = $titleS; allowAny = [bool]$allow; named = (($hwndI -ne 0) -or ($titleS -ne '')) }
}

# The safety gate. Returns the hit-test plus a verdict; it never throws, because the caller has
# to put the cursor back before reporting the refusal.
function Test-Pointer-Target($exp, $x, $y) {
  $under = Window-Under-Info $x $y
  if (-not $exp.named) {
    if ($exp.allowAny) { return @{ under = $under; pass = $true; reason = ''; expectation = 'none (allowAnyTarget)' } }
    return @{ under = $under; pass = $false; expectation = 'none'
      reason = ("refusing to click at " + $x + "," + $y + " because nothing was declared as the expected target; " +
                "pass expect:{hwnd|windowId|titleContains} or say allowAnyTarget:true") }
  }
  $ok = $true; $why = ''
  if ($exp.hwnd -ne 0) {
    $isUnder = [Native]::IsSelfOrDescendant([IntPtr][int64]$under.hitHwnd, [IntPtr][int64]$exp.hwnd)
    $isRoot = ([int64]$under.hwnd -eq [int64]$exp.hwnd)
    if (-not ($isUnder -or $isRoot)) {
      $ok = $false
      $why = ("the window under " + $x + "," + $y + " is hwnd " + $under.hwnd + " '" + $under.title + "' (hit hwnd " + $under.hitHwnd + "), not the expected hwnd " + $exp.hwnd)
    }
  }
  if ($ok -and $exp.title -ne '') {
    if (([string]$under.title).ToLowerInvariant().IndexOf($exp.title.ToLowerInvariant()) -lt 0) {
      $ok = $false
      $why = ("the window under " + $x + "," + $y + " is titled '" + $under.title + "', which does not contain '" + $exp.title + "'")
    }
  }
  return @{ under = $under; pass = $ok; reason = $why; expectation = ('hwnd=' + $exp.hwnd + ' titleContains=' + $exp.title) }
}

function Cmd-PointerTarget($A) {
  Ensure-Pointer
  $x = Req-Coord $A 'x' ''; $y = Req-Coord $A 'y' ''
  Assert-In-Station $x $y
  $v = Get-VirtScreen
  $n = To-Norm $x $y $v
  $e = Expect-Of $A
  $check = $null
  if ($e.named) { $check = Test-Pointer-Target $e $x $y }
  $r = [ordered]@{
    x    = [int]$x; y = [int]$y
    via  = 'physical'
    norm = [ordered]@{ x = [int]$n.x; y = [int]$n.y }
    under = (Window-Under-Info $x $y)
  }
  if ($null -ne $check) { $r['pass'] = [bool]$check.pass; $r['reason'] = [string]$check.reason }
  return $r
}

function Resolve-Mods($A, $name) {
  # Modifiers travel either as an array ("mods":["ctrl","shift"]) or as a "+"-joined string; both
  # shapes exist because the Node tools and the worker's own key parser speak different dialects.
  # Only the four modifier families are allowed: a full key here would silently become a chord.
  $raw = ArgOf $A $name
  if ($null -eq $raw) { return @() }
  $items = @()
  if ($raw -is [System.Collections.IEnumerable] -and -not ($raw -is [string])) {
    foreach ($x in $raw) { $items += [string]$x }
  } else {
    $items = @(([string]$raw).ToLowerInvariant() -split '\+' | Where-Object { $_ -ne '' })
  }
  $vks = New-Object System.Collections.Generic.List[int]
  $names = New-Object System.Collections.Generic.List[string]
  foreach ($m in $items) {
    $t = ([string]$m).Trim().ToLowerInvariant()
    if ($t -eq '') { continue }
    if (@('ctrl', 'control', 'shift', 'alt', 'option', 'win', 'meta', 'super', 'cmd') -notcontains $t) {
      Err 'bad_arg' ("modifier '" + (OneLine $t) + "' is not ctrl|shift|alt|win")
    }
    $vks.Add([int](Resolve-KeyVk $t)) | Out-Null
    # Report the caller's own modifier names back, not VK numbers: "17" in a reply is unreadable and
    # made the Node side print 按住 17.
    $names.Add($t) | Out-Null
  }
  return [ordered]@{ vks = @($vks); names = @($names) }
}

function Cmd-PointerClick($A) {
  Ensure-Pointer
  $x = Req-Coord $A 'x' ''; $y = Req-Coord $A 'y' ''
  Assert-In-Station $x $y
  $button = (StrArg $A 'button' 'left').ToLowerInvariant()
  if ($button -eq '') { $button = 'left' }
  if (@('left', 'right', 'middle') -notcontains $button) { Err 'bad_arg' ("button '" + $button + "' is not left|right|middle") }
  $double = BoolArg $A 'double' $false
  # triple = three presses (text selection in an edit, paragraph select). Anthropic's computer tool
  # exposes triple_click; without it a text-only model has no way to select a line.
  $triple = BoolArg $A 'triple' $false
  $mres = Resolve-Mods $A 'mods'
  $mods = @($mres.vks); $modNames = @($mres.names)
  $moveFirst = BoolArg $A 'moveFirst' $true
  $ease = (StrArg $A 'ease' 'ease-in-out').ToLowerInvariant()
  if (@('ease-in-out', 'linear', 'ease-in', 'ease-out') -notcontains $ease) { $ease = 'ease-in-out' }
  $pressMs = IntArg $A 'pressMs' 40
  if ($pressMs -lt 8) { $pressMs = 8 }
  if ($pressMs -gt 600) { $pressMs = 600 }
  $exp = Expect-Of $A
  $st = TickNow
  $start = Pointer-Pos

  # gate #1, before the cursor moves at all
  $g1 = Test-Pointer-Target $exp $x $y
  if (-not $g1.pass) {
    $script:W.stats.refused += 1
    Err 'target_mismatch' ("pointer_click refused without moving: " + $g1.reason)
  }

  $glide = $null
  if ($moveFirst) {
    $dx = [double]($x - [int]$start.x); $dy = [double]($y - [int]$start.y)
    $dist = [Math]::Sqrt($dx * $dx + $dy * $dy)
    $g = Glide-Duration $dist (IntArg $A 'durationMs' 0)
    if ($g.durationMs + 260 -gt (BudgetLeftMs)) {
      Err 'deadline_exceeded' ("the approach glide (" + $g.durationMs + " ms) plus the press does not fit the " + (BudgetLeftMs) + " ms left in this request")
    }
    $glide = Send-Pointer-Path ([int]$start.x) ([int]$start.y) $x $y $g.durationMs $ease $false
  }

  # gate #2, after the glide: the window under the point is re-read, not remembered
  $g2 = Test-Pointer-Target $exp $x $y
  if (-not $g2.pass) {
    $script:W.stats.refused += 1
    if ($null -ne $glide) {
      $cur = Pointer-Pos
      [void](Send-Pointer-Path ([int]$cur.x) ([int]$cur.y) ([int]$start.x) ([int]$start.y) 140 $ease $false)
    }
    Err 'target_mismatch' ("pointer_click refused after gliding and put the cursor back: " + $g2.reason)
  }

  $v = Get-VirtScreen
  $n = To-Norm $x $y $v
  $presses = 0
  $pressesWanted = if ($triple) { 3 } elseif ($double) { 2 } else { 1 }
  Begin-Precision
  # Modifiers are held for the WHOLE press sequence and released in finally: an Err thrown mid-press
  # (input_blocked) must never leave ctrl latched down system-wide.
  foreach ($m in $mods) { if ([Native]::KeyDownVk([int]$m) -ne 1) { Err 'input_blocked' 'SendInput dropped a modifier key-down' } }
  try {
    for ($p = 0; $p -lt $pressesWanted; $p++) {
      if ($p -gt 0) { [Threading.Thread]::Sleep(50) }
      if ([Native]::AbsButtonDown($n.x, $n.y, $button) -ne 1) { Err 'input_blocked' ('SendInput dropped the button-down event at press ' + ($p + 1)) }
      [Threading.Thread]::Sleep($pressMs)
      if ([Native]::AbsButtonUp($n.x, $n.y, $button) -ne 1) { Err 'input_blocked' ('SendInput dropped the button-up event at press ' + ($p + 1)) }
      $presses++
    }
  } finally {
    for ($j = $mods.Count - 1; $j -ge 0; $j--) { [void][Native]::KeyUpVk([int]$mods[$j]) }
  }
  $at = Pointer-Pos
  $script:W.stats.actionsPerformed += 1
  $r = [ordered]@{
    atCursor = [ordered]@{ x = [int]$at.x; y = [int]$at.y }
    via      = 'physical'
    button   = $button
    down     = $true
    up       = $true
    ms       = [Math]::Round((MsFrom $st), 1)
    presses  = [int]$presses
    double   = [bool]$double
    triple   = [bool]$triple
    mods     = [string]($modNames -join '+')
    pressMs  = [int]$pressMs
    moved    = [bool]($null -ne $glide)
    under    = $g2.under
    gate     = [ordered]@{ before = [bool]$g1.pass; after = [bool]$g2.pass; expectation = [string]$g2.expectation }
  }
  if ($null -ne $glide) {
    $r['distance'] = [Math]::Round([Math]::Sqrt([Math]::Pow([double]($x - [int]$start.x), 2) + [Math]::Pow([double]($y - [int]$start.y), 2)), 1)
    $r['samples'] = [int]$glide.sent
    $r['expectedSamples'] = [int]$glide.expected
  }
  return $r
}

function Cmd-PointerDrag($A) {
  Ensure-Pointer
  $fd = Dict (ArgOf $A 'from')
  $td = Dict (ArgOf $A 'to')
  if ($null -eq $fd -or -not ($fd -is [System.Collections.IDictionary])) { Err 'missing_arg' 'pointer_drag needs from:{x,y}' }
  if ($null -eq $td -or -not ($td -is [System.Collections.IDictionary])) { Err 'missing_arg' 'pointer_drag needs to:{x,y}' }
  $fx = Req-Coord $fd 'x' 'from'; $fy = Req-Coord $fd 'y' 'from'
  $tx = Req-Coord $td 'x' 'to'; $ty = Req-Coord $td 'y' 'to'
  Assert-In-Station $fx $fy; Assert-In-Station $tx $ty
  $button = (StrArg $A 'button' 'left').ToLowerInvariant()
  if (@('left', 'right', 'middle') -notcontains $button) { Err 'bad_arg' ("button '" + $button + "' is not left|right|middle") }
  $ease = (StrArg $A 'ease' 'ease-in-out').ToLowerInvariant()
  if (@('ease-in-out', 'linear', 'ease-in', 'ease-out') -notcontains $ease) { $ease = 'ease-in-out' }
  $holdMs = IntArg $A 'holdMs' 60
  if ($holdMs -lt 8) { $holdMs = 8 }
  if ($holdMs -gt 1000) { $holdMs = 1000 }
  $exp = Expect-Of $A
  $st = TickNow
  $start = Pointer-Pos

  # a drag is the most destructive gesture this channel can express, so the declared window has
  # to hold for the endpoints AND for points in between
  if ($exp.named) {
    foreach ($tf in @(0.0, 0.2, 0.4, 0.6, 0.8, 1.0)) {
      $px = [int][Math]::Round([double]$fx + ([double]$tx - [double]$fx) * $tf)
      $py = [int][Math]::Round([double]$fy + ([double]$ty - [double]$fy) * $tf)
      $c = Test-Pointer-Target $exp $px $py
      if (-not $c.pass) {
        $script:W.stats.refused += 1
        Err 'target_mismatch' ("pointer_drag refused before moving (probe at " + [Math]::Round($tf * 100) + "% of the path): " + $c.reason)
      }
    }
  }

  $d0x = [double]($fx - [int]$start.x); $d0y = [double]($fy - [int]$start.y)
  $dist0 = [Math]::Sqrt($d0x * $d0x + $d0y * $d0y)
  $dx = [double]($tx - $fx); $dy = [double]($ty - $fy)
  $dist = [Math]::Sqrt($dx * $dx + $dy * $dy)
  $g0 = Glide-Duration $dist0 (IntArg $A 'durationMs' 0)
  $g1 = Glide-Duration $dist (IntArg $A 'durationMs2' $g0.durationMs)
  $need = $g0.durationMs + $g1.durationMs + 2 * $holdMs + 300
  if ($need -gt (BudgetLeftMs)) {
    Err 'deadline_exceeded' ("this drag needs ~" + $need + " ms but only " + (BudgetLeftMs) + " ms are left in the request")
  }

  $approach = Send-Pointer-Path ([int]$start.x) ([int]$start.y) $fx $fy $g0.durationMs $ease $false
  $v = Get-VirtScreen
  $n = To-Norm $fx $fy $v
  Begin-Precision
  if ([Native]::AbsButtonDown($n.x, $n.y, $button) -ne 1) { Err 'input_blocked' 'SendInput dropped the drag button-down event' }
  [Threading.Thread]::Sleep($holdMs)
  # the button stays logically down; the travel events are plain absolute moves, which is what a
  # real drag looks like on the wire
  $travel = Send-Pointer-Path $fx $fy $tx $ty $g1.durationMs $ease $false
  [Threading.Thread]::Sleep($holdMs)
  $n2 = To-Norm $tx $ty $v
  $upOk = $false
  try { $upOk = ([Native]::AbsButtonUp($n2.x, $n2.y, $button) -eq 1) } catch { }
  if (-not $upOk) {
    # never leave the desktop with a button held down: retry once, then say so loudly
    try { [void][Native]::AbsButtonUp($n2.x, $n2.y, $button) } catch { }
    Log 'pointer_drag: the button-up event was dropped twice; the desktop may still think the button is held'
  }
  $at = Pointer-Pos
  $under = Window-Under-Info $tx $ty
  $script:W.stats.actionsPerformed += 1
  return [ordered]@{
    from            = [ordered]@{ x = [int]$fx; y = [int]$fy }
    to              = [ordered]@{ x = [int]$tx; y = [int]$ty }
    via             = 'physical'
    button          = $button
    down            = $true
    up              = [bool]$upOk
    distance        = [Math]::Round($dist, 1)
    durationMs      = [int]$g1.durationMs
    samples         = [int]$travel.sent
    expectedSamples = [int]$travel.expected
    approachSamples = [int]$approach.sent
    holdMs          = [int]$holdMs
    atCursor        = [ordered]@{ x = [int]$at.x; y = [int]$at.y }
    under           = $under
    ms              = [Math]::Round((MsFrom $st), 1)
  }
}

# Read-only: where is the caret / the keyboard focus right now, for an element the caller already
# has a ref for. This is the instrument that turns "an event was queued" into "the click landed".
# Named-key -> virtual-key-code table for the physical keyboard channel (Cmd-Key). Letters and digits
# are resolved by ASCII in Resolve-KeyVk; this table covers the rest.
$script:VK = @{
  'ctrl' = 0x11; 'control' = 0x11; 'alt' = 0x12; 'option' = 0x12; 'shift' = 0x10;
  'win' = 0x5B; 'meta' = 0x5B; 'super' = 0x5B; 'cmd' = 0x5B; 'winright' = 0x5C;
  'enter' = 0x0D; 'return' = 0x0D; 'tab' = 0x09; 'esc' = 0x1B; 'escape' = 0x1B;
  'backspace' = 0x08; 'delete' = 0x2E; 'del' = 0x2E; 'insert' = 0x2D; 'space' = 0x20; 'spacebar' = 0x20;
  'up' = 0x26; 'down' = 0x28; 'left' = 0x25; 'right' = 0x27; 'home' = 0x24; 'end' = 0x23;
  'pageup' = 0x21; 'pgup' = 0x21; 'pagedown' = 0x22; 'pgdn' = 0x22;
  'printscreen' = 0x2C; 'capslock' = 0x14;
  'f1' = 0x70; 'f2' = 0x71; 'f3' = 0x72; 'f4' = 0x73; 'f5' = 0x74; 'f6' = 0x75;
  'f7' = 0x76; 'f8' = 0x77; 'f9' = 0x78; 'f10' = 0x79; 'f11' = 0x7A; 'f12' = 0x7B;
}
function Resolve-KeyVk($tok) {
  if ($script:VK.ContainsKey($tok)) { return [int]$script:VK[$tok] }
  if ($tok.Length -eq 1) {
    $code = [int][char]$tok[0]
    if ($code -ge 97 -and $code -le 122) { return $code - 32 }   # a-z -> VK_A..VK_Z (ASCII uppercase)
    if ($code -ge 48 -and $code -le 57) { return $code }          # 0-9 -> VK_0..VK_9 (ASCII digit)
  }
  Err 'unknown_key' ("unrecognized key '" + (OneLine $tok) + "' (use a name like enter/tab/f5/up or a single letter/digit)")
}

function Cmd-TypeText($A) {
  Ensure-Pointer
  $text = ArgOf $A 'text'
  if ($null -eq $text) { Err 'missing_arg' 'type_text needs text' }
  $text = [string]$text
  if ($text.Length -gt 4000) { Err 'too_long' 'type_text accepts at most 4000 characters' }
  if ($text -eq '') { return [ordered]@{ sent = 0; chars = 0; ms = 0 } }
  # via = keyboard (default, per-character SendInput, semantics unchanged) | clipboard (write the
  # whole text with Set-Clipboard — built into Windows PowerShell 5.1, zero dependencies — and
  # deliver ONE ctrl+v through the same event pipeline Cmd-Key uses). The clipboard path is for
  # long text / text with newlines: 4000 characters as keyboard events is 8000 SendInput events,
  # one paste is 4. It deliberately does NOT save or restore the clipboard — documented loudly.
  $via = (StrArg $A 'via' 'keyboard').ToLowerInvariant()
  if (@('keyboard', 'clipboard') -notcontains $via) { Err 'bad_arg' ("via '" + (OneLine $via) + "' is not keyboard|clipboard") }
  $wid = StrArg $A 'windowId' ''
  if ($wid -ne '') {
    $entry = Window-Entry $wid
    try { [void][Native]::SetForegroundWindow([IntPtr]$entry.hwnd) } catch { }
    [Threading.Thread]::Sleep(30)
  }
  $st = TickNow
  if ($via -eq 'clipboard') {
    # Set-Clipboard can lose a race against a clipboard manager inspecting the same buffer —
    # retry once, then refuse honestly instead of pasting garbage.
    $clipOk = $false
    $clipErr = ''
    for ($attempt = 0; $attempt -lt 2 -and -not $clipOk; $attempt++) {
      try { Set-Clipboard -Value $text; $clipOk = $true } catch { $clipErr = $_.Exception.Message; Start-Sleep -Milliseconds 60 }
    }
    if (-not $clipOk) { Err 'clipboard_failed' ('Set-Clipboard threw twice (clipboard manager contention?): ' + (OneLine $clipErr)) }
    [Threading.Thread]::Sleep(30)   # let the write settle before the paste
    # ctrl+v through the exact pipeline Cmd-Key uses (KeyDownVk/KeyUpVk + Sleep(15)). VK_CONTROL
    # = 0x11, VK_V = 0x56; 'v' resolves to the same code in Resolve-KeyVk.
    Begin-Precision
    if ([Native]::KeyDownVk(0x11) -ne 1) { Err 'input_blocked' 'SendInput dropped the ctrl key-down' }
    if ([Native]::KeyDownVk(0x56) -ne 1) { Err 'input_blocked' 'SendInput dropped the v key-down' }
    [Threading.Thread]::Sleep(15)
    if ([Native]::KeyUpVk(0x56) -ne 1) { Err 'input_blocked' 'SendInput dropped the v key-up' }
    [void][Native]::KeyUpVk(0x11)
    $script:W.stats.actionsPerformed += 1
    return [ordered]@{ sent = 4; chars = [int]$text.Length; via = 'clipboard'; ms = [Math]::Round((MsFrom $st), 1) }
  }
  $sent = [Native]::SendUnicode($text)
  if ($sent -lt 1) { Err 'input_blocked' 'SendInput accepted none of the key events (blocked input desktop?)' }
  $script:W.stats.actionsPerformed += 1
  return [ordered]@{ sent = [int]$sent; chars = [int]$text.Length; via = 'physical'; ms = [Math]::Round((MsFrom $st), 1) }
}

function Cmd-Key($A) {
  Ensure-Pointer
  $combo = StrArg $A 'keys' ''
  if ($combo -eq '') { $combo = StrArg $A 'key' '' }
  if ($combo -eq '') { Err 'missing_arg' 'key needs keys, e.g. "enter" or "ctrl+c" or "alt+tab"' }
  $tokens = @(($combo.ToLowerInvariant() -split '\+') | Where-Object { $_ -ne '' })
  if ($tokens.Count -eq 0) { Err 'bad_arg' ('could not parse keys: ' + (OneLine $combo)) }
  $mods = New-Object System.Collections.Generic.List[int]
  $main = 0
  for ($i = 0; $i -lt $tokens.Count; $i++) {
    $vk = Resolve-KeyVk ([string]$tokens[$i])
    if ($i -lt $tokens.Count - 1) { $mods.Add([int]$vk) | Out-Null } else { $main = [int]$vk }
  }
  $st = TickNow
  # repeat: tab/tab/tab/tab is one call instead of four round trips (Anthropic's key tool has the
  # same knob). holdMs: a held key (space to pan, shift to range-select) — capped so a held modifier
  # cannot outlive the request budget.
  $repeat = IntArg $A 'repeat' 1
  if ($repeat -lt 1) { $repeat = 1 }; if ($repeat -gt 100) { $repeat = 100 }
  $holdMs = IntArg $A 'holdMs' 15
  if ($holdMs -lt 1) { $holdMs = 1 }; if ($holdMs -gt 30000) { $holdMs = 30000 }
  Begin-Precision
  foreach ($m in $mods) { if ([Native]::KeyDownVk([int]$m) -ne 1) { Err 'input_blocked' 'SendInput dropped a modifier key-down' } }
  try {
    for ($n = 0; $n -lt $repeat; $n++) {
      if ([Native]::KeyDownVk($main) -ne 1) { Err 'input_blocked' 'SendInput dropped the key-down' }
      [Threading.Thread]::Sleep($holdMs)
      if ([Native]::KeyUpVk($main) -ne 1) { Err 'input_blocked' 'SendInput dropped the key-up' }
      if ($n -lt $repeat - 1) { [Threading.Thread]::Sleep(20) }
    }
  } finally {
    for ($j = $mods.Count - 1; $j -ge 0; $j--) { [void][Native]::KeyUpVk([int]$mods[$j]) }
  }
  $script:W.stats.actionsPerformed += 1
  # Field name is `combo`, not `keys`: a dictionary field literally named "keys" is shadowed by
  # PowerShell member lookup ($dict.Keys) and used to serialize as {}. JsonOf now uses an enumerator,
  # and the name stays clear of the collision anyway.
  return [ordered]@{ combo = $combo; via = 'physical'; repeat = [int]$repeat; holdMs = [int]$holdMs; ms = [Math]::Round((MsFrom $st), 1) }
}

function Cmd-PointerScroll($A) {
  Ensure-Pointer
  $x = Req-Coord $A 'x' ''; $y = Req-Coord $A 'y' ''
  Assert-In-Station $x $y
  $dir = (StrArg $A 'direction' 'down').ToLowerInvariant()
  if (@('up', 'down', 'left', 'right') -notcontains $dir) { Err 'bad_arg' ("direction '" + $dir + "' is not up|down|left|right") }
  $clicks = IntArg $A 'clicks' 3
  if ($clicks -lt 1) { $clicks = 1 }; if ($clicks -gt 50) { $clicks = 50 }
  $horiz = ($dir -eq 'left' -or $dir -eq 'right')
  $sign = if ($dir -eq 'down' -or $dir -eq 'left') { -1 } else { 1 }
  $exp = Expect-Of $A
  $g = Test-Pointer-Target $exp $x $y
  if (-not $g.pass) { $script:W.stats.refused += 1; Err 'target_mismatch' ('pointer_scroll refused: ' + $g.reason) }
  $v = Get-VirtScreen; $n = To-Norm $x $y $v
  $mres = Resolve-Mods $A 'mods'
  $mods = @($mres.vks); $modNames = @($mres.names)
  Begin-Precision
  $st = TickNow
  if ([Native]::AbsMove($n.x, $n.y) -ne 1) { Err 'input_blocked' 'scroll move refused by SendInput' }
  $sent = 0
  # ctrl+wheel = zoom, shift+wheel = horizontal in most apps; held for the whole notch sequence and
  # released in finally so a mid-sequence Err cannot latch a modifier down.
  foreach ($m in $mods) { if ([Native]::KeyDownVk([int]$m) -ne 1) { Err 'input_blocked' 'SendInput dropped a modifier key-down' } }
  try {
    for ($i = 0; $i -lt $clicks; $i++) {
      if (Test-Escape) { break }
      $d = $sign * 120
      $r = if ($horiz) { [Native]::AbsHWheel($n.x, $n.y, $d) } else { [Native]::AbsWheel($n.x, $n.y, $d) }
      if ($r -ne 1) { Err 'input_blocked' ('SendInput dropped the wheel event at ' + ($i + 1) + ' of ' + $clicks) }
      $sent++
      [Threading.Thread]::Sleep(12)
    }
  } finally {
    for ($j = $mods.Count - 1; $j -ge 0; $j--) { [void][Native]::KeyUpVk([int]$mods[$j]) }
  }
  $script:W.stats.actionsPerformed += 1
  return [ordered]@{ at = [ordered]@{ x = [int]$x; y = [int]$y }; direction = $dir; clicks = [int]$sent; horizontal = [bool]$horiz; mods = [string]($modNames -join '+'); via = 'physical'; under = $g.under; ms = [Math]::Round((MsFrom $st), 1) }
}

function Cmd-PointerMouse($A) {
  # The pieces a single click cannot express: hover (move only), press-and-hold across calls
  # (down/up), marquee/table selections, and reading where the cursor is. Anthropic's computer tool
  # splits mouse_move / left_mouse_down / left_mouse_up / cursor_position for exactly these cases.
  Ensure-Pointer
  $action = (StrArg $A 'action' 'position').ToLowerInvariant()
  if (@('move', 'down', 'up', 'position') -notcontains $action) {
    Err 'bad_arg' ("action '" + (OneLine $action) + "' is not move|down|up|position")
  }
  $button = (StrArg $A 'button' 'left').ToLowerInvariant()
  if (@('left', 'right', 'middle') -notcontains $button) { Err 'bad_arg' ("button '" + $button + "' is not left|right|middle") }
  $exp = Expect-Of $A
  $st = TickNow

  if ($action -eq 'position') {
    $p = Pointer-Pos
    $v = Get-VirtScreen
    $n = To-Norm $p.x $p.y $v
    return [ordered]@{
      action = 'position'
      x      = [int]$p.x; y = [int]$p.y
      norm   = [ordered]@{ x = [int]$n.x; y = [int]$n.y }
      under  = (Window-Under-Info $p.x $p.y)
      screen = [ordered]@{ x = [int]$v.x; y = [int]$v.y; w = [int]$v.w; h = [int]$v.h }
      ms     = [Math]::Round((MsFrom $st), 1)
    }
  }

  if ($action -eq 'move') {
    $x = Req-Coord $A 'x' ''; $y = Req-Coord $A 'y' ''
    Assert-In-Station $x $y
    $g1 = Test-Pointer-Target $exp $x $y
    if (-not $g1.pass) {
      $script:W.stats.refused += 1
      Err 'target_mismatch' ('pointer_mouse move refused without moving: ' + $g1.reason)
    }
    $start = Pointer-Pos
    $dist = [Math]::Sqrt([Math]::Pow([double]($x - [int]$start.x), 2) + [Math]::Pow([double]($y - [int]$start.y), 2))
    $g = Glide-Duration $dist (IntArg $A 'durationMs' 0)
    if ($g.durationMs + 200 -gt (BudgetLeftMs)) {
      Err 'deadline_exceeded' ('the glide (' + $g.durationMs + ' ms) does not fit the ' + (BudgetLeftMs) + ' ms left in this request')
    }
    Begin-Precision
    [void](Send-Pointer-Path ([int]$start.x) ([int]$start.y) $x $y $g.durationMs 'ease-in-out' $false)
    $at = Pointer-Pos
    $g2 = Test-Pointer-Target $exp $x $y
    $script:W.stats.actionsPerformed += 1
    return [ordered]@{
      action = 'move'
      atCursor = [ordered]@{ x = [int]$at.x; y = [int]$at.y }
      hover  = (Window-Under-Info $at.x $at.y)
      distance = [Math]::Round($dist, 1)
      ms     = [Math]::Round((MsFrom $st), 1)
      gate   = [ordered]@{ before = [bool]$g1.pass; after = [bool]$g2.pass }
    }
  }

  # down / up act at the CURRENT cursor: the caller may have moved it in an earlier call, and the
  # pair has to bracket whatever gesture happens in between. The declared window is still checked.
  $p = Pointer-Pos
  Assert-In-Station $p.x $p.y
  $check = Test-Pointer-Target $exp $p.x $p.y
  if (-not $check.pass) {
    $script:W.stats.refused += 1
    Err 'target_mismatch' ('pointer_mouse ' + $action + ' refused: ' + $check.reason)
  }
  $v = Get-VirtScreen
  $n = To-Norm $p.x $p.y $v
  Begin-Precision
  $ok = if ($action -eq 'down') { [Native]::AbsButtonDown($n.x, $n.y, $button) } else { [Native]::AbsButtonUp($n.x, $n.y, $button) }
  if ($ok -ne 1) { Err 'input_blocked' ('SendInput dropped the button-' + $action + ' event') }
  $script:W.stats.actionsPerformed += 1
  return [ordered]@{
    action = $action
    atCursor = [ordered]@{ x = [int]$p.x; y = [int]$p.y }
    button = $button
    under  = $check.under
    ms     = [Math]::Round((MsFrom $st), 1)
  }
}

function Cmd-WindowAction($A) {
  # Window state is part of operating a desktop: a minimized window has no usable rect, and a model
  # that cannot restore it is stuck with "坐标指向虚空". Only acts on windows already resolved by
  # the worker (windowId), never on an hwnd the caller supplies.
  $entry = Window-Entry (StrArg $A 'windowId' '')
  $action = (StrArg $A 'action' 'activate').ToLowerInvariant()
  if (@('activate', 'restore', 'minimize', 'maximize', 'move', 'resize') -notcontains $action) {
    Err 'bad_arg' ("action '" + (OneLine $action) + "' is not activate|restore|minimize|maximize|move|resize")
  }
  $h = [IntPtr]$entry.hwnd
  $st = TickNow
  $before = $null
  try { $before = [ordered]@{ iconic = [bool][Native]::IsIconic($h); rect = (RectOf ([System.Windows.Automation.AutomationElement]::FromHandle($h)).Current) } } catch { }
  Begin-Precision
  $applied = $false
  switch ($action) {
    'activate' {
      if ([Native]::IsIconic($h)) { [void][Native]::ShowWindow($h, 9); Start-Sleep -Milliseconds 90 }
      $applied = [bool][Native]::SetForegroundWindow($h)
      if (-not $applied) { Err 'activation_refused' 'the foreground window did not switch (another process holds the foreground lock); retry after a user input event' }
    }
    'restore' { $applied = [bool][Native]::ShowWindow($h, 9) }
    'minimize' { $applied = [bool][Native]::ShowWindow($h, 6) }
    'maximize' { $applied = [bool][Native]::ShowWindow($h, 3) }
    'move' {
      $r = Get-WindowRectOf $h
      $x = IntArg $A 'x' ([int]$r.x); $y = IntArg $A 'y' ([int]$r.y)
      Assert-In-Station $x $y
      $applied = [bool][Native]::MoveWindow($h, [int]$x, [int]$y, [int]$r.w, [int]$r.h, $true)
    }
    'resize' {
      $r = Get-WindowRectOf $h
      $w = IntArg $A 'w' ([int]$r.w); $hh = IntArg $A 'h' ([int]$r.h)
      if ($w -lt 80 -or $hh -lt 60) { Err 'bad_arg' 'w/h must be at least 80x60' }
      $applied = [bool][Native]::MoveWindow($h, [int]$r.x, [int]$r.y, [int]$w, [int]$hh, $true)
    }
  }
  Start-Sleep -Milliseconds 90
  $after = $null
  try { $after = [ordered]@{ iconic = [bool][Native]::IsIconic($h); rect = (RectOf ([System.Windows.Automation.AutomationElement]::FromHandle($h)).Current); foreground = ([Native]::GetForegroundWindow() -eq $h) } } catch { }
  if ($applied) { $script:W.stats.actionsPerformed += 1 }
  return [ordered]@{
    windowId = [string]$entry.id
    action   = $action
    applied  = [bool]$applied
    before   = $before
    after    = $after
    ms       = [Math]::Round((MsFrom $st), 1)
  }
}

function Get-WindowRectOf($h) {
  # RECT is nested in the Native class, so its PowerShell type name is 'Native+RECT'; a bare
  # `New-Object RECT` throws "找不到类型 [RECT]" (a plain, non-terminating-by-default cmdlet error
  # that still aborted every move/resize).
  $rect = New-Object 'Native+RECT'
  $ok = [Native]::GetWindowRect($h, [ref]$rect)
  if (-not $ok) { Err 'window_unreadable' 'GetWindowRect failed for this hwnd' }
  return [ordered]@{ x = [int]$rect.Left; y = [int]$rect.Top; w = [int]($rect.Right - $rect.Left); h = [int]($rect.Bottom - $rect.Top) }
}

# ---------------------------------------------------------------- dispatch
$handlers = @{
  ping           = 'Cmd-Ping'
  list_windows   = 'Cmd-ListWindows'
  resolve_window = 'Cmd-ResolveWindow'
  snapshot       = 'Cmd-Snapshot'
  describe       = 'Cmd-Describe'
  descriptor_match = 'Cmd-DescriptorMatch'
  act            = 'Cmd-Act'
  set_pointer_mode = 'Cmd-SetPointerMode'
  escape_pressed = 'Cmd-EscapePressed'
  confirm        = 'Cmd-Confirm'
  prepare_batch  = 'Cmd-PrepareBatch'
  commit_batch   = 'Cmd-CommitBatch'
  wait           = 'Cmd-Wait'
  capture        = 'Cmd-Capture'
  capture_screen = 'Cmd-CaptureScreen'
  ocr            = 'Cmd-Ocr'
  find_text      = 'Cmd-FindText'
  launch         = 'Cmd-Launch'
  close_window   = 'Cmd-CloseWindow'
  pointer_target = 'Cmd-PointerTarget'
  pointer_click  = 'Cmd-PointerClick'
  pointer_drag   = 'Cmd-PointerDrag'
  pointer_scroll = 'Cmd-PointerScroll'
  pointer_mouse  = 'Cmd-PointerMouse'
  window_action  = 'Cmd-WindowAction'
  type_text      = 'Cmd-TypeText'
  key            = 'Cmd-Key'
  shutdown       = 'Cmd-Shutdown'
}
$defaultBudget = @{
  snapshot       = 15000
  commit_batch   = 25000
  prepare_batch  = 12000
  capture        = 12000
  capture_screen = 15000
  ocr            = 20000
  launch         = 25000
  resolve_window = 15000
  wait           = 25000
  find_text      = 12000
  close_window   = 12000
  act            = 15000
  set_pointer_mode = 3000
  escape_pressed = 2000
  confirm        = 65000
  list_windows   = 8000
  pointer_click  = 5000
  pointer_drag   = 8000
  pointer_scroll = 8000
  pointer_mouse  = 8000
  window_action  = 8000
  type_text      = 8000
  key            = 5000
  pointer_target = 3000
  describe       = 8000
  descriptor_match = 6000
  ping           = 5000
}

function Invoke-Request($line) {
  $id = 0
  $cmd = ''
  $A = @{}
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
    $budgetMs = IntArg $A 'timeoutMs' 0
    if ($budgetMs -gt 0) { $budgetMs = $budgetMs + 2500 } else {
      $b = $defaultBudget[$cmd]
      if ($null -eq $b) { $b = 10000 }
      $budgetMs = [int]$b
    }
    Set-Deadline $budgetMs
    $fn = $handlers[$cmd]
    $result = & $fn $A
    Set-Deadline 0
    if ($cmd -eq 'shutdown') {
      Send-Ok $id $result
      Cleanup-All
      return $false
    }
    Send-Ok $id $result
  } catch {
    Set-Deadline 0
    $code, $msg = Split-Err $_
    $log = $cmd + ' -> ' + $code + ': ' + (OneLine $msg)
    if ($script:W.errors.Count -lt 200) { $script:W.errors.Add($log) | Out-Null }
    Log $log
    Send-Err $id $code $msg
  }
  return $true
}

function Cleanup-All {
  # No Marshal.ReleaseComObject here either: managed UIA elements are not COM objects, so the
  # call always threw and the empty catch swallowed it. Dropping every reference and letting the
  # GC run below is the whole cleanup.
  foreach ($rk in @($script:W.refs.Keys)) {
    $r = $script:W.refs[$rk]
    if ($null -ne $r) { $r.ae = $null }
  }
  $script:W.refs.Clear()
  $script:W.refOrder.Clear()
  $script:W.windows.Clear()
  $script:W.winByHwnd.Clear()
  $script:W.totalRefs = 0
  try { [GC]::Collect(); [GC]::WaitForPendingFinalizers(); [GC]::Collect() } catch { }
}

Log 'listening on stdin'
$alive = $true
try {
  while ($alive) {
    $line = [Console]::In.ReadLine()
    if ($null -eq $line) { Log 'stdin EOF, exiting'; break }
    if ($line.Trim().Length -eq 0) { continue }
    $alive = Invoke-Request $line
  }
} catch {
  Log ('FATAL: ' + $_.Exception.Message)
  try { Send-Err 0 'internal_error' ('worker loop died: ' + $_.Exception.Message) } catch { }
  Cleanup-All
  exit 2
}
exit 0



