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
  totalRefs     = 0
  maxRefs       = 4000
  dl            = [Int64]::MaxValue   # deadline tick for the request in flight
  # Side channel for descriptor matching: Find-ByDescriptor still returns the element (every caller
  # relies on that), and records here WHY it returned it. descriptor_match reads it back.
  lastMatch     = $null
  stats         = @{ commands = 0; snapshots = 0; actionsPerformed = 0; refused = 0; evictions = 0 }
  procNames     = @{}
  elevatedPids  = @{}
  # How element actions (act / commit_batch) reach the desktop: background = UIA patterns only (safe
  # default, no cursor motion); auto = UIA first, pixel fallback when the element has no usable
  # pattern; foreground = always drive the physical pointer at the element's rect. Explicit
  # computer_click/type/key/scroll are always physical and ignore this.
  pointerMode   = 'background'
  # The verbs Do-Action / Invoke-UiaAction actually implement. prepare_batch validates against
  # this set so a typo is caught in the dry run instead of after a committed batch.
  actionNames   = @{
    invoke = $true; set_value = $true; text_append = $true; toggle = $true; select = $true
    deselect = $true; add_to_selection = $true; expand = $true; collapse = $true
    scroll_up = $true; scroll_down = $true; scroll_to = $true; set_range = $true; focus = $true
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
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr h);
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);
  [DllImport("user32.dll")] public static extern bool AllowSetForegroundWindow(int dwProcessId);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] public static extern uint MapVirtualKeyW(uint uCode, uint uMapType);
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
  [DllImport("user32.dll", EntryPoint = "GetWindowLongW")] public static extern int GetWindowLongW(IntPtr h, int nIndex);
  public delegate bool EnumWindowsProc(IntPtr h, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
  [DllImport("kernel32.dll", SetLastError = true)] public static extern IntPtr OpenProcess(uint dwDesiredAccess, bool bInheritHandle, int dwProcessId);
  [DllImport("kernel32.dll")] public static extern bool CloseHandle(IntPtr hObject);
  [DllImport("advapi32.dll", SetLastError = true)] public static extern bool OpenProcessToken(IntPtr ProcessHandle, uint DesiredAccess, out IntPtr TokenHandle);
  [DllImport("advapi32.dll", SetLastError = true)] public static extern bool GetTokenInformation(IntPtr TokenHandle, int TokenInformationClass, out uint TokenInformation, uint TokenInformationLength, out uint ReturnLength);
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

  // Set-of-Mark (SoM) overlay: draws crisp color-coded bounding boxes and non-overlapping
  // numbered ref badges (e1, e2, ...) onto a captured PNG so vision models can cite refs visually.
  public static byte[] AnnotatePng(byte[] pngBytes, int[] boxes, string[] labels) {
    if (pngBytes == null || pngBytes.Length == 0 || boxes == null || labels == null || labels.Length == 0) return pngBytes;
    int count = Math.Min(labels.Length, boxes.Length / 4);
    if (count <= 0) return pngBytes;
    Color[] palette = new Color[] {
      Color.FromArgb(229, 57, 53),
      Color.FromArgb(30, 136, 229),
      Color.FromArgb(0, 137, 123),
      Color.FromArgb(239, 108, 0),
      Color.FromArgb(142, 36, 170),
      Color.FromArgb(216, 27, 96)
    };
    using (MemoryStream msIn = new MemoryStream(pngBytes))
    using (Image src = Image.FromStream(msIn))
    using (Bitmap bmp = new Bitmap(src.Width, src.Height, PixelFormat.Format32bppArgb)) {
      using (Graphics g = Graphics.FromImage(bmp)) {
        g.DrawImage(src, 0, 0, src.Width, src.Height);
        g.SmoothingMode = System.Drawing.Drawing2D.SmoothingMode.AntiAlias;
        g.TextRenderingHint = System.Drawing.Text.TextRenderingHint.AntiAliasGridFit;
        int imgW = bmp.Width, imgH = bmp.Height;
        // Pass 1: bounding boxes + subtle translucent wash
        for (int i = 0; i < count; i++) {
          int x = Math.Max(0, Math.Min(imgW - 2, boxes[i * 4]));
          int y = Math.Max(0, Math.Min(imgH - 2, boxes[i * 4 + 1]));
          int w = Math.Max(2, Math.Min(imgW - x - 1, boxes[i * 4 + 2]));
          int h = Math.Max(2, Math.Min(imgH - y - 1, boxes[i * 4 + 3]));
          Color c = palette[i % palette.Length];
          using (SolidBrush wash = new SolidBrush(Color.FromArgb(16, c))) {
            g.FillRectangle(wash, x, y, w, h);
          }
          using (Pen pen = new Pen(Color.FromArgb(224, c), 2f)) {
            g.DrawRectangle(pen, x, y, w, h);
          }
        }
        // Pass 2: crisp ref pill badges on top with collision nudging
        List<Rectangle> placed = new List<Rectangle>(count);
        using (Font font = new Font("Consolas", 8.5f, FontStyle.Bold, GraphicsUnit.Point))
        using (Pen rimPen = new Pen(Color.FromArgb(220, 255, 255, 255), 1f)) {
          for (int i = 0; i < count; i++) {
            string lbl = labels[i] ?? "";
            if (lbl.Length == 0) continue;
            int x = Math.Max(0, Math.Min(imgW - 2, boxes[i * 4]));
            int y = Math.Max(0, Math.Min(imgH - 2, boxes[i * 4 + 1]));
            SizeF sz = g.MeasureString(lbl, font);
            int bw = Math.Max(20, (int)Math.Ceiling(sz.Width) + 6);
            int bh = Math.Max(14, (int)Math.Ceiling(sz.Height) + 2);
            int bx = Math.Max(1, Math.Min(imgW - bw - 1, x));
            int by = (y >= bh + 1) ? (y - bh + 1) : Math.Min(imgH - bh - 1, y + 1);
            Rectangle badge = new Rectangle(bx, by, bw, bh);
            for (int tries = 0; tries < 4; tries++) {
              bool hit = false;
              for (int k = 0; k < placed.Count; k++) {
                if (placed[k].IntersectsWith(badge)) { hit = true; break; }
              }
              if (!hit) break;
              int nx = Math.Min(imgW - bw - 1, badge.X + bw + 2);
              int ny = (nx == badge.X) ? Math.Min(imgH - bh - 1, badge.Y + bh + 2) : badge.Y;
              badge = new Rectangle(nx, ny, bw, bh);
            }
            placed.Add(badge);
            Color c = palette[i % palette.Length];
            using (System.Drawing.Drawing2D.GraphicsPath gp = new System.Drawing.Drawing2D.GraphicsPath()) {
              int r = 4; int d = r * 2;
              gp.AddArc(badge.X, badge.Y, d, d, 180, 90);
              gp.AddArc(badge.Right - d, badge.Y, d, d, 270, 90);
              gp.AddArc(badge.Right - d, badge.Bottom - d, d, d, 0, 90);
              gp.AddArc(badge.X, badge.Bottom - d, d, d, 90, 90);
              gp.CloseFigure();
              using (SolidBrush fill = new SolidBrush(Color.FromArgb(240, c))) {
                g.FillPath(fill, gp);
              }
              g.DrawPath(rimPen, gp);
            }
            g.DrawString(lbl, font, Brushes.White, badge.X + 3f, badge.Y + 1f);
          }
        }
      }
      return ToPng(bmp);
    }
  }

  public static string ProcName(int pid) {
    try { return Process.GetProcessById(pid).ProcessName; } catch { return ""; }
  }

  // ---- UIPI elevation probe -------------------------------------------------------------
  // A medium-integrity worker cannot send SendInput or inspect certain UIA providers owned by
  // high-integrity (Administrator) processes. Detecting elevation upfront turns silent empty trees
  // and input_blocked failures into an honest, immediate diagnosis.
  static int g_selfElevated = -1;
  public static bool IsSelfElevated() {
    if (g_selfElevated >= 0) return g_selfElevated == 1;
    IntPtr tok = IntPtr.Zero;
    try {
      using (Process cur = Process.GetCurrentProcess()) {
        if (OpenProcessToken(cur.Handle, 0x0008u, out tok)) {
          uint elev = 0u, ret = 0u;
          if (GetTokenInformation(tok, 20, out elev, 4u, out ret)) {
            g_selfElevated = (elev != 0u) ? 1 : 0;
            return g_selfElevated == 1;
          }
        }
      }
    } catch { }
    finally { if (tok != IntPtr.Zero) CloseHandle(tok); }
    g_selfElevated = 0;
    return false;
  }

  // Returns: 0 = standard, 1 = confirmed elevated, 2 = access denied (higher IL than standard self), -1 = unknown
  public static int GetElevationState(int pid) {
    if (pid <= 0) return -1;
    bool selfElev = IsSelfElevated();
    IntPtr hProc = IntPtr.Zero;
    IntPtr hTok = IntPtr.Zero;
    try {
      hProc = OpenProcess(0x1000u, false, pid); // PROCESS_QUERY_LIMITED_INFORMATION
      if (hProc == IntPtr.Zero) {
        int err = Marshal.GetLastWin32Error();
        return (!selfElev && err == 5) ? 2 : -1;
      }
      if (!OpenProcessToken(hProc, 0x0008u, out hTok)) { // TOKEN_QUERY
        int err = Marshal.GetLastWin32Error();
        return (!selfElev && err == 5) ? 2 : -1;
      }
      uint elev = 0u, ret = 0u;
      if (GetTokenInformation(hTok, 20, out elev, 4u, out ret)) { // TokenElevation
        return (elev != 0u) ? 1 : 0;
      }
      return -1;
    } catch {
      return -1;
    } finally {
      if (hTok != IntPtr.Zero) CloseHandle(hTok);
      if (hProc != IntPtr.Zero) CloseHandle(hProc);
    }
  }

  public static bool IsHigherPrivilegeThanSelf(int pid) {
    if (IsSelfElevated()) return false;
    return GetElevationState(pid) >= 1;
  }

  // ---- owned popups / context menus / dropdown discovery --------------------------------
  static bool IsExcludedPopupClass(string cls) {
    if (string.IsNullOrEmpty(cls)) return false;
    if (cls == "SysShadow" || cls == "tooltips_class32" || cls == "MSCTFIME UI"
        || cls == "Default IME" || cls == "IME" || cls == "EdgeUiInputTopWndClass") return true;
    return false;
  }

  static bool IsKnownPopupClass(string cls) {
    if (string.IsNullOrEmpty(cls)) return false;
    if (cls == "#32768" || cls == "ComboLBox" || cls == "DropDown"
        || cls == "Xaml_WindowedPopupClass" || cls == "Popup"
        || cls == "Chrome_WidgetWin_2") return true;
    string low = cls.ToLowerInvariant();
    return low.Contains("popup") || low.Contains("dropdown") || low.Contains("contextmenu");
  }

  public static bool IsOwnerChain(IntPtr child, IntPtr owner) {
    if (child == IntPtr.Zero || owner == IntPtr.Zero || child == owner) return false;
    IntPtr cur = child;
    for (int i = 0; i < 8; i++) {
      IntPtr ow = IntPtr.Zero;
      try { ow = GetWindow(cur, 4u); } catch { break; } // GW_OWNER = 4
      if (ow == IntPtr.Zero || ow == cur) break;
      if (ow == owner) return true;
      cur = ow;
    }
    return false;
  }

  public static bool IsOwnedOrPopupOf(IntPtr candidate, IntPtr owner) {
    if (candidate == IntPtr.Zero || owner == IntPtr.Zero || candidate == owner) return false;
    if (!IsWindowVisible(candidate)) return false;
    string cls = ClassOf(candidate);
    if (IsExcludedPopupClass(cls)) return false;
    if (TitleOf(candidate) == "dsh-yuping-indicator") return false;
    if (IsOwnerChain(candidate, owner)) return true;
    uint cpid = 0u, opid = 0u;
    try { GetWindowThreadProcessId(candidate, out cpid); } catch { }
    try { GetWindowThreadProcessId(owner, out opid); } catch { }
    if (cpid == 0u || opid == 0u || cpid != opid) return false;
    if (IsKnownPopupClass(cls)) return true;
    uint style = (uint)GetWindowLongW(candidate, -16);
    bool isPopup = (style & 0x80000000u) != 0u;    // WS_POPUP
    bool hasThick = (style & 0x00040000u) != 0u;   // WS_THICKFRAME
    bool hasMax = (style & 0x00010000u) != 0u;     // WS_MAXIMIZEBOX
    if (isPopup && !hasThick && !hasMax) return true;
    return false;
  }

  public static List<long> OwnedPopups(IntPtr ownerHwnd, int ownerPid, int excludePid) {
    List<long> list = new List<long>();
    if (ownerHwnd == IntPtr.Zero) return list;
    EnumWindowsProc cb = delegate(IntPtr h, IntPtr lParam) {
      if (list.Count >= 6) return false;
      if (h == ownerHwnd) return true;
      if (!IsWindowVisible(h)) return true;
      uint pid = 0u;
      try { GetWindowThreadProcessId(h, out pid); } catch { return true; }
      if (excludePid > 0 && (int)pid == excludePid) return true;
      if (!IsOwnedOrPopupOf(h, ownerHwnd)) return true;
      RECT rc;
      if (!GetWindowRect(h, out rc)) return true;
      if ((rc.Right - rc.Left) < 12 || (rc.Bottom - rc.Top) < 12) return true;
      list.Add(h.ToInt64());
      return true;
    };
    try { EnumWindows(cb, IntPtr.Zero); } catch { }
    return list;
  }

  // ---- monitor inventory ----------------------------------------------------------------
  // The worker already reports a window rectangle in physical pixels, but without the monitor
  // list the model cannot tell which screen that rectangle belongs to or how a screenshot's pixels
  // map back to DIP. EnumDisplayMonitors is used instead of System.Windows.Forms.Screen because
  // this file is compiled without a WinForms reference; GetMonitorInfo supplies the work area and
  // GetDpiForMonitor supplies the effective scale. Both probes are advisory: a missing Shcore (or
  // an older Windows) leaves scale=1 instead of failing the command.
  [StructLayout(LayoutKind.Sequential)]
  public struct MONITORINFO {
    public int cbSize;
    public RECT rcMonitor;
    public RECT rcWork;
    public uint dwFlags;
  }
  public delegate bool MonitorEnumProc(IntPtr hMonitor, IntPtr hdcMonitor, ref RECT lprcMonitor, IntPtr dwData);
  [DllImport("user32.dll")] public static extern bool EnumDisplayMonitors(IntPtr hdc, IntPtr lprcClip, MonitorEnumProc lpfnEnum, IntPtr dwData);
  [DllImport("user32.dll", CharSet = CharSet.Auto)] public static extern bool GetMonitorInfo(IntPtr hMonitor, ref MONITORINFO lpmi);
  [DllImport("shcore.dll")] public static extern int GetDpiForMonitor(IntPtr hmonitor, int dpiType, out uint dpiX, out uint dpiY);

  public class ScreenInfo {
    public int x;
    public int y;
    public int w;
    public int h;
    public int workX;
    public int workY;
    public int workW;
    public int workH;
    public double scale;
    public bool primary;
  }

  public static List<ScreenInfo> Screens() {
    List<ScreenInfo> list = new List<ScreenInfo>();
    MonitorEnumProc cb = delegate(IntPtr hMonitor, IntPtr hdc, ref RECT r, IntPtr data) {
      MONITORINFO mi = new MONITORINFO();
      mi.cbSize = Marshal.SizeOf(typeof(MONITORINFO));
      bool got = false;
      try { got = GetMonitorInfo(hMonitor, ref mi); } catch { got = false; }
      RECT mon = got ? mi.rcMonitor : r;
      RECT work = got ? mi.rcWork : r;
      uint dx = 96, dy = 96;
      try { GetDpiForMonitor(hMonitor, 0, out dx, out dy); } catch { dx = 96; dy = 96; }
      ScreenInfo s = new ScreenInfo();
      s.x = mon.Left; s.y = mon.Top;
      s.w = mon.Right - mon.Left; s.h = mon.Bottom - mon.Top;
      s.workX = work.Left; s.workY = work.Top;
      s.workW = work.Right - work.Left; s.workH = work.Bottom - work.Top;
      s.scale = Math.Round((dx <= 0 ? 96.0 : (double)dx) / 96.0, 2);
      s.primary = got && (mi.dwFlags & 1u) != 0;
      list.Add(s);
      return true;
    };
    try { EnumDisplayMonitors(IntPtr.Zero, IntPtr.Zero, cb, IntPtr.Zero); } catch { }
    return list;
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
  const uint KF_EXTENDED = 0x0001u, KF_KEYUP = 0x0002u, KF_UNICODE = 0x0004u;

  static bool IsExtendedVk(int vk) {
    if (vk >= 0x21 && vk <= 0x28) return true; // PgUp/PgDn/End/Home/Arrows
    return vk == 0x2C || vk == 0x2D || vk == 0x2E || vk == 0x5B || vk == 0x5C || vk == 0x5D
        || vk == 0x6F || vk == 0x90 || vk == 0xA3 || vk == 0xA5;
  }

  public static bool ForceForeground(IntPtr h) {
    if (h == IntPtr.Zero) return false;
    try {
      if (SetForegroundWindow(h) && GetForegroundWindow() == h) return true;
    } catch { }
    IntPtr fg = GetForegroundWindow();
    if (fg == h) return true;
    uint dummy;
    uint fgTid = fg != IntPtr.Zero ? GetWindowThreadProcessId(fg, out dummy) : 0u;
    uint targetTid = GetWindowThreadProcessId(h, out dummy);
    uint myTid = GetCurrentThreadId();
    bool attFg = false, attTarget = false;
    try {
      try { AllowSetForegroundWindow(-1); } catch { }
      if (fgTid != 0u && fgTid != myTid) attFg = AttachThreadInput(myTid, fgTid, true);
      if (targetTid != 0u && targetTid != myTid && targetTid != fgTid) attTarget = AttachThreadInput(myTid, targetTid, true);
      BringWindowToTop(h);
      if (SetForegroundWindow(h) && GetForegroundWindow() == h) return true;
      ShowWindow(h, IsIconic(h) ? 9 : 5);
      BringWindowToTop(h);
      SetForegroundWindow(h);
      return GetForegroundWindow() == h;
    } catch {
      return GetForegroundWindow() == h;
    } finally {
      if (attTarget) try { AttachThreadInput(myTid, targetTid, false); } catch { }
      if (attFg) try { AttachThreadInput(myTid, fgTid, false); } catch { }
    }
  }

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

  // Type a string into the focused control via KEYEVENTF_UNICODE in bounded chunks so long text
  // never overflows the 10,000-event OS input queue. Newlines and tabs translate into real
  // VK_RETURN / VK_TAB key events so editors, browsers and terminals handle them faithfully.
  public static int SendUnicode(string s) {
    if (string.IsNullOrEmpty(s)) return 0;
    int total = 0;
    int cb = Marshal.SizeOf(typeof(INPUT));
    List<INPUT> chunk = new List<INPUT>(128);
    for (int idx = 0; idx < s.Length; idx++) {
      char c = s[idx];
      if (c == '\r') {
        if (idx + 1 < s.Length && s[idx + 1] == '\n') idx++;
        ushort sc = (ushort)MapVirtualKeyW(0x0Du, 0u);
        chunk.Add(MkKey((ushort)0x0D, sc, 0u));
        chunk.Add(MkKey((ushort)0x0D, sc, KF_KEYUP));
      } else if (c == '\n') {
        ushort sc = (ushort)MapVirtualKeyW(0x0Du, 0u);
        chunk.Add(MkKey((ushort)0x0D, sc, 0u));
        chunk.Add(MkKey((ushort)0x0D, sc, KF_KEYUP));
      } else if (c == '\t') {
        ushort sc = (ushort)MapVirtualKeyW(0x09u, 0u);
        chunk.Add(MkKey((ushort)0x09, sc, 0u));
        chunk.Add(MkKey((ushort)0x09, sc, KF_KEYUP));
      } else {
        chunk.Add(MkKey(0, c, KF_UNICODE));
        chunk.Add(MkKey(0, c, KF_UNICODE | KF_KEYUP));
      }
      if (chunk.Count >= 128) {
        INPUT[] arr = chunk.ToArray();
        total += (int)SendInput((uint)arr.Length, arr, cb);
        chunk.Clear();
        System.Threading.Thread.Sleep(2);
      }
    }
    if (chunk.Count > 0) {
      INPUT[] arr = chunk.ToArray();
      total += (int)SendInput((uint)arr.Length, arr, cb);
    }
    return total;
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
  // VK key down/up for control keys and hotkeys (Enter/Tab/arrows/Ctrl+C...). Populates hardware
  // scan code via MapVirtualKeyW and sets KEYEVENTF_EXTENDEDKEY for navigation/system keys so
  // terminals, Electron apps, and NumLock-on arrows work reliably.
  public static uint KeyDownVk(int vk) {
    ushort scan = (ushort)MapVirtualKeyW((uint)vk, 0u);
    uint flags = IsExtendedVk(vk) ? KF_EXTENDED : 0u;
    INPUT[] a = new INPUT[] { MkKey((ushort)vk, scan, flags) };
    return SendInput((uint)a.Length, a, Marshal.SizeOf(typeof(INPUT)));
  }
  public static uint KeyUpVk(int vk) {
    ushort scan = (ushort)MapVirtualKeyW((uint)vk, 0u);
    uint flags = KF_KEYUP | (IsExtendedVk(vk) ? KF_EXTENDED : 0u);
    INPUT[] a = new INPUT[] { MkKey((ushort)vk, scan, flags) };
    return SendInput((uint)a.Length, a, Marshal.SizeOf(typeof(INPUT)));
  }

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

  // win32 truth about where the input focus and the caret actually are; this proves that a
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

// Native COM UIA 3.0 bridge (UIAutomationCore.dll, zero external dependencies).
// The managed .NET 4.x UIAutomationClient lacks LegacyIAccessiblePattern entirely; this class
// binds directly to CUIAutomation / IUIAutomationElement / IUIAutomationLegacyIAccessiblePattern
// (PatternId 10018) with strict RuntimeId verification so legacy Win32/MSAA/Electron/Qt controls
// gain DoDefaultAction, SetValue, Select and CurrentValue in the background.
public static class Uia3 {
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int x; public int y; }

  [ComImport, Guid("d22108aa-8ac5-49a5-837b-37bbb3d7591e"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IUIAutomationElement {
    [PreserveSig] int SetFocus();
    [PreserveSig] int GetRuntimeId([MarshalAs(UnmanagedType.SafeArray, SafeArraySubType = VarEnum.VT_I4)] out int[] rid);
    [PreserveSig] int FindFirst(int scope, IntPtr condition, out IUIAutomationElement found);
    [PreserveSig] int FindAll(int scope, IntPtr condition, out IUIAutomationElementArray found);
    void _s7(); void _s8(); void _s9(); void _s10(); void _s11(); void _s12(); void _s13();
    void _s14(); void _s15();
    [PreserveSig] int GetCurrentPattern(int patternId, [MarshalAs(UnmanagedType.IUnknown)] out object patternObject);
  }

  [ComImport, Guid("14314595-b4bc-4055-95f2-58f2e42c9855"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IUIAutomationElementArray {
    [PreserveSig] int get_Length(out int length);
    [PreserveSig] int GetElement(int index, out IUIAutomationElement element);
  }

  [ComImport, Guid("828055ad-355b-4435-86d5-3b51c14a9b1b"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IUIAutomationLegacyIAccessiblePattern {
    [PreserveSig] int Select(int flagsSelect);
    [PreserveSig] int DoDefaultAction();
    [PreserveSig] int SetValue([MarshalAs(UnmanagedType.BStr)] string szValue);
    [PreserveSig] int get_CurrentChildId(out int ret);
    [PreserveSig] int get_CurrentName([MarshalAs(UnmanagedType.BStr)] out string ret);
    [PreserveSig] int get_CurrentValue([MarshalAs(UnmanagedType.BStr)] out string ret);
    [PreserveSig] int get_CurrentDescription([MarshalAs(UnmanagedType.BStr)] out string ret);
    [PreserveSig] int get_CurrentRole(out uint ret);
    [PreserveSig] int get_CurrentState(out uint ret);
    [PreserveSig] int get_CurrentHelp([MarshalAs(UnmanagedType.BStr)] out string ret);
    [PreserveSig] int get_CurrentKeyboardShortcut([MarshalAs(UnmanagedType.BStr)] out string ret);
    void _s14();
    [PreserveSig] int get_CurrentDefaultAction([MarshalAs(UnmanagedType.BStr)] out string ret);
  }

  [ComImport, Guid("30cbe57d-d9d0-452a-ab13-7ac5ac4825ee"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IUIAutomation {
    void _s3(); void _s4();
    [PreserveSig] int GetRootElement(out IUIAutomationElement root);
    [PreserveSig] int ElementFromHandle(IntPtr hwnd, out IUIAutomationElement el);
    [PreserveSig] int ElementFromPoint(POINT pt, out IUIAutomationElement el);
    void _s8(); void _s9(); void _s10(); void _s11(); void _s12(); void _s13();
    void _s14(); void _s15(); void _s16(); void _s17(); void _s18(); void _s19();
    void _s20();
    [PreserveSig] int CreateTrueCondition(out IntPtr condition);
    void _s22();
    [PreserveSig] int CreatePropertyCondition(int propertyId, [MarshalAs(UnmanagedType.Struct)] object value, out IntPtr condition);
  }

  static IUIAutomation g_uia = null;
  static bool g_initFailed = false;

  static IUIAutomation Instance() {
    if (g_uia != null) return g_uia;
    if (g_initFailed) return null;
    try {
      Type t = Type.GetTypeFromCLSID(new Guid("ff48dba4-60ef-4201-aa87-54103eef594e"));
      g_uia = (IUIAutomation)Activator.CreateInstance(t);
      return g_uia;
    } catch {
      g_initFailed = true;
      return null;
    }
  }

  public static bool Available { get { return Instance() != null; } }

  static int[] ParseRid(string csv) {
    if (string.IsNullOrEmpty(csv)) return null;
    string[] parts = csv.Split(',');
    int[] arr = new int[parts.Length];
    for (int i = 0; i < parts.Length; i++) {
      int v;
      if (!int.TryParse(parts[i].Trim(), out v)) return null;
      arr[i] = v;
    }
    return arr.Length > 0 ? arr : null;
  }

  static bool SameRid(int[] a, int[] b) {
    if (a == null || b == null || a.Length != b.Length) return false;
    for (int i = 0; i < a.Length; i++) if (a[i] != b[i]) return false;
    return true;
  }

  static IUIAutomationElement ResolveElement(long winHwnd, long elHwnd, int cx, int cy, string name, string ridCsv) {
    IUIAutomation uia = Instance();
    if (uia == null) return null;
    int[] targetRid = ParseRid(ridCsv);
    if (targetRid == null) return null;
    // 1. Direct element HWND (O(1))
    if (elHwnd != 0) {
      try {
        IUIAutomationElement cand = null;
        if (uia.ElementFromHandle(new IntPtr(elHwnd), out cand) == 0 && cand != null) {
          int[] rid;
          if (cand.GetRuntimeId(out rid) == 0 && SameRid(rid, targetRid)) return cand;
        }
      } catch { }
    }
    // 2. Hit-test at element center (O(1) when visible)
    if (cx != 0 || cy != 0) {
      try {
        IUIAutomationElement cand = null;
        POINT pt; pt.x = cx; pt.y = cy;
        if (uia.ElementFromPoint(pt, out cand) == 0 && cand != null) {
          int[] rid;
          if (cand.GetRuntimeId(out rid) == 0 && SameRid(rid, targetRid)) return cand;
        }
      } catch { }
    }
    // 3. Background subtree search inside owning window (works even when occluded)
    if (winHwnd != 0) {
      IntPtr cond = IntPtr.Zero;
      try {
        IUIAutomationElement win = null;
        if (uia.ElementFromHandle(new IntPtr(winHwnd), out win) == 0 && win != null) {
          int hr = !string.IsNullOrEmpty(name)
            ? uia.CreatePropertyCondition(30005, name, out cond)
            : uia.CreateTrueCondition(out cond);
          if (hr == 0 && cond != IntPtr.Zero) {
            IUIAutomationElementArray arr = null;
            if (win.FindAll(7, cond, out arr) == 0 && arr != null) {
              int len = 0; arr.get_Length(out len);
              int cap = Math.Min(len, 1500);
              for (int i = 0; i < cap; i++) {
                IUIAutomationElement cand = null;
                if (arr.GetElement(i, out cand) == 0 && cand != null) {
                  int[] rid;
                  if (cand.GetRuntimeId(out rid) == 0 && SameRid(rid, targetRid)) return cand;
                }
              }
            }
          }
        }
      } catch { }
      finally { if (cond != IntPtr.Zero) try { Marshal.Release(cond); } catch { } }
    }
    return null;
  }

  static IUIAutomationLegacyIAccessiblePattern GetLegacy(long winHwnd, long elHwnd, int cx, int cy, string name, string ridCsv) {
    IUIAutomationElement el = ResolveElement(winHwnd, elHwnd, cx, cy, name, ridCsv);
    if (el == null) return null;
    try {
      object pat = null;
      if (el.GetCurrentPattern(10018, out pat) == 0 && pat != null) {
        return (IUIAutomationLegacyIAccessiblePattern)pat;
      }
    } catch { }
    return null;
  }

  public static bool TryDoDefaultAction(long winHwnd, long elHwnd, int cx, int cy, string name, string ridCsv) {
    IUIAutomationLegacyIAccessiblePattern leg = GetLegacy(winHwnd, elHwnd, cx, cy, name, ridCsv);
    if (leg == null) return false;
    try {
      uint st = 0u;
      leg.get_CurrentState(out st);
      if ((st & 0x00000001u) != 0u) return false; // STATE_SYSTEM_UNAVAILABLE
      string da = null;
      leg.get_CurrentDefaultAction(out da);
      if (string.IsNullOrEmpty(da)) return false;
      return leg.DoDefaultAction() == 0;
    } catch { return false; }
  }

  // Returns: 1 = success, 0 = unavailable/failed, -1 = read-only
  public static int TrySetValue(long winHwnd, long elHwnd, int cx, int cy, string name, string ridCsv, string value) {
    IUIAutomationLegacyIAccessiblePattern leg = GetLegacy(winHwnd, elHwnd, cx, cy, name, ridCsv);
    if (leg == null) return 0;
    try {
      uint st = 0u;
      leg.get_CurrentState(out st);
      if ((st & 0x00000040u) != 0u) return -1; // STATE_SYSTEM_READONLY
      return leg.SetValue(value ?? "") == 0 ? 1 : 0;
    } catch { return 0; }
  }

  public static string TryGetValue(long winHwnd, long elHwnd, int cx, int cy, string name, string ridCsv) {
    IUIAutomationLegacyIAccessiblePattern leg = GetLegacy(winHwnd, elHwnd, cx, cy, name, ridCsv);
    if (leg == null) return "";
    try {
      uint st = 0u;
      leg.get_CurrentState(out st);
      if ((st & 0x20000000u) != 0u) return ""; // STATE_SYSTEM_PROTECTED (password)
      string val = null;
      if (leg.get_CurrentValue(out val) == 0 && !string.IsNullOrEmpty(val)) return val;
    } catch { }
    return "";
  }

  public static bool TrySelect(long winHwnd, long elHwnd, int cx, int cy, string name, string ridCsv, int flags) {
    IUIAutomationLegacyIAccessiblePattern leg = GetLegacy(winHwnd, elHwnd, cx, cy, name, ridCsv);
    if (leg == null) return false;
    try {
      return leg.Select(flags) == 0;
    } catch { return false; }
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

# ---------------------------------------------------------------- parts
# The body lives in worker/lib/. This entry keeps only process-level setup: the shared state map,
# the assemblies, the native helper class and the stdio loop. The order below is the one
# scripts/lib/sources.mjs declares (WORKER_FILES), and the gates read that list, so a part
# cannot exist on one side only. Dot-sourcing shares this script scope, which is what lets any
# part use $script:W or call any function from any other part. Assemblies are loaded BEFORE the
# parts: 02-uia.ps1 has a top-level pattern table that names UIA types at load time.
$workerParts = @(
  '01-core.ps1'
  '02-uia.ps1'
  '03-window.ps1'
  '04-match.ps1'
  '05-value.ps1'
  '06-snapshot.ps1'
  '07-action.ps1'
  '08-command.ps1'
  '09-pointer.ps1'
  '10-dispatch.ps1'
)
foreach ($part in $workerParts) {
  $partPath = Join-Path $PSScriptRoot ('lib\' + $part)
  if (-not (Test-Path -LiteralPath $partPath)) { throw ('missing worker part: ' + $partPath) }
  . $partPath
}

Log ("ready ps=" + $PSVersionTable.PSVersion.ToString() + " assemblies=" + $script:asmMs + 'ms native=' + $script:nativeMs + 'ms pid=' + $PID)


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



