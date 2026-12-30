// dsh-native-uia (御屏) · pointerhost — 多路虚拟鼠标常驻助手
// ---------------------------------------------------------------------------
// 一个进程内两条泳道：
//   Input : stdin JSONL reader → 每顶层 HWND 的 FIFO WindowQueue → async Task
//           (PostMessage 到点坐标命中的最深的可见子窗口；hold/drag 用 Task.Delay，
//            绝不阻塞 stdin 读取线程或 WPF UI 线程)。
//   Overlay: WPF (HwndSource, UsesPerPixelOpacity) 每顶层窗口一块点击穿透、
//            不激活、紧贴目标窗口层级、WDA=0x11(EXCLUDEFROMCAPTURE) 的 layered overlay；
//            箭头几何/描边/渐变/按压缩放/波纹/拖拽虚线/光晕/30s 停留/1s 淡出。
// 按窗口隔离的后台指针协议。坐标 = 顶层窗口矩形内物理像素。
// 本文件只使用 PostMessage；不调用 SendInput / SetCursorPos / SetForegroundWindow。
// 视觉常量取自官方 pointer.svg（MIT 常量）。
// 构建：worker/bin/build-pointerhost.ps1（.NET Framework 4.x 自带 csc.exe，C# 5 语法）。
// ---------------------------------------------------------------------------
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Interop;
using System.Windows.Media;
using System.Windows.Media.Effects;
using System.Windows.Shapes;
using System.Windows.Threading;
using WPath = System.Windows.Shapes.Path;

static class Native {
  public const uint WM_MOUSEMOVE = 0x0200;
  public const uint WM_MOUSEHOVER = 0x02A1;
  public const uint WM_LBUTTONDOWN = 0x0201, WM_LBUTTONUP = 0x0202, WM_LBUTTONDBLCLK = 0x0203;
  public const uint WM_RBUTTONDOWN = 0x0204, WM_RBUTTONUP = 0x0205, WM_RBUTTONDBLCLK = 0x0206;
  public const uint WM_MBUTTONDOWN = 0x0207, WM_MBUTTONUP = 0x0208, WM_MBUTTONDBLCLK = 0x0209;
  public const uint WM_MOUSEWHEEL = 0x020A, WM_MOUSEHWHEEL = 0x020E;
  public const uint BM_SETSTATE = 0x00F3, BM_CLICK = 0x00F5;
  public const int WHEEL_DELTA = 120;
  public const int MK_LBUTTON = 0x0001, MK_RBUTTON = 0x0002, MK_SHIFT = 0x0004, MK_CONTROL = 0x0008, MK_MBUTTON = 0x0010;
  public const uint CWP_SKIPINVISIBLE = 0x0001, CWP_SKIPDISABLED = 0x0002, CWP_SKIPTRANSPARENT = 0x0004;
  public const uint GA_PARENT = 1, GA_ROOT = 2;
  public const int GCW_ATOM = -32;
  public const uint GW_HWNDPREV = 3;
  public const int GWL_EXSTYLE = -20;
  public const int SW_HIDE = 0;
  public const uint SWP_NOSIZE = 0x0001, SWP_NOMOVE = 0x0002, SWP_NOACTIVATE = 0x0010, SWP_SHOWWINDOW = 0x0040;
  public const uint SWP_NOZORDER = 0x0004, SWP_NOOWNERZORDER = 0x0200;
  public const int WS_EX_LAYERED = 0x00080000, WS_EX_TRANSPARENT = 0x00000020, WS_EX_TOOLWINDOW = 0x00000080;
  public const int WS_EX_TOPMOST = 0x00000008, WS_EX_NOACTIVATE = 0x08000000;
  public const int WS_POPUP = unchecked((int)0x80000000);
  public const int SM_XVIRTUALSCREEN = 76, SM_YVIRTUALSCREEN = 77, SM_CXVIRTUALSCREEN = 78, SM_CYVIRTUALSCREEN = 79;
  public const uint WDA_EXCLUDEFROMCAPTURE = 0x11;
  public static readonly IntPtr HWND_TOPMOST = new IntPtr(-1), HWND_NOTOPMOST = new IntPtr(-2);

  [StructLayout(LayoutKind.Sequential)]
  public struct RECT {
    public int Left, Top, Right, Bottom;
    public int Width { get { return Right - Left; } }
    public int Height { get { return Bottom - Top; } }
  }
  [StructLayout(LayoutKind.Sequential)]
  public struct POINT { public int X, Y; }
  [StructLayout(LayoutKind.Sequential)]
  public struct GUIINFO {
    public int size, flags;
    public IntPtr active, focus, capture, menu, move, caret;
    public RECT rect;
  }
  [DllImport("user32.dll")] static extern bool GetGUIThreadInfo(int thread, ref GUIINFO info);
  [DllImport("user32.dll")] static extern bool IsChild(IntPtr parent, IntPtr child);
  [DllImport("user32.dll")] static extern bool ClientToScreen(IntPtr h, ref POINT p);

  // Rendering only. Never query target UIA or send synchronous messages to the application.
  public static bool LocateCue(IntPtr h, string space, long child, ref int x, ref int y) {
    if (space != "client" && space != "target") return true;
    RECT r;
    if (!GetWindowRect(h, out r) || r.Width <= 0 || r.Height <= 0) return false;
    POINT p = new POINT { X = x, Y = y };
    if (space == "client") {
      if (!ClientToScreen(h, ref p)) return false;
      x = p.X - r.Left; y = p.Y - r.Top;
      return true;
    }
    int pid, owner;
    int thread = GetWindowThreadProcessId(h, out pid);
    IntPtr c = new IntPtr(child);
    RECT box;
    GUIINFO info = new GUIINFO { size = Marshal.SizeOf(typeof(GUIINFO)) };
    if (child > 0 && IsChild(h, c) && IsWindowVisible(c) &&
        GetWindowThreadProcessId(c, out owner) != 0 && owner == pid && GetWindowRect(c, out box)) {
      p.X = box.Left + box.Width / 2; p.Y = box.Top + box.Height / 2;
    } else if (thread != 0 && GetGUIThreadInfo(thread, ref info) && info.caret != IntPtr.Zero &&
               (info.caret == h || IsChild(h, info.caret))) {
      p.X = info.rect.Left; p.Y = info.rect.Bottom;
      if (!ClientToScreen(info.caret, ref p)) p.X = r.Right;
    } else p.X = r.Right;
    bool anchored = p.X >= r.Left && p.X < r.Right && p.Y >= r.Top && p.Y < r.Bottom;
    x = anchored ? p.X - r.Left : Math.Min(32, r.Width / 2);
    y = anchored ? p.Y - r.Top : Math.Max(0, r.Height - 42);
    return true;
  }

  [DllImport("user32.dll", SetLastError = true)] public static extern bool PostMessage(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("kernel32.dll")] public static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, EntryPoint = "QueryFullProcessImageNameW")] public static extern bool QueryFullProcessImageName(IntPtr process, uint flags, StringBuilder name, ref int size);
  [DllImport("kernel32.dll")] public static extern bool CloseHandle(IntPtr handle);
  [DllImport("dwmapi.dll", EntryPoint = "DwmGetWindowAttribute")] public static extern int DwmGetFrameBounds(IntPtr hwnd, uint attr, out RECT value, uint size);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsWindowEnabled(IntPtr hWnd);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr hWnd, StringBuilder name, int max);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowTextLength(IntPtr hWnd);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder sb, int max);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT r);
  [DllImport("user32.dll")] public static extern bool GetClientRect(IntPtr hWnd, out RECT r);
  [DllImport("user32.dll", EntryPoint = "GetClassLongW", ExactSpelling = true)] public static extern uint GetClassLong(IntPtr hWnd, int nIndex);
  [DllImport("user32.dll")] public static extern int GetWindowThreadProcessId(IntPtr hWnd, out int pid);
  [DllImport("user32.dll")] public static extern bool ScreenToClient(IntPtr hWnd, ref POINT p);
  [DllImport("user32.dll")] public static extern IntPtr ChildWindowFromPointEx(IntPtr hWndParent, POINT pt, uint flags);
  [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr hWnd, uint flags);
  [DllImport("user32.dll")] public static extern IntPtr GetWindow(IntPtr hWnd, uint command);
  [DllImport("user32.dll", EntryPoint = "GetWindowLongW", ExactSpelling = true)] public static extern int GetWindowLong(IntPtr hWnd, int index);
  [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr hwnd, uint attr, out uint value, uint size);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr after, int x, int y, int cx, int cy, uint flags);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int cmd);
  [DllImport("user32.dll")] public static extern int GetSystemMetrics(int index);
  [DllImport("user32.dll")] public static extern bool SetWindowDisplayAffinity(IntPtr hWnd, uint affinity);
  [DllImport("user32.dll")] public static extern uint GetDpiForWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr value);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern IntPtr GetThreadDpiAwarenessContext();
  [DllImport("user32.dll")] public static extern bool AreDpiAwarenessContextsEqual(IntPtr a, IntPtr b);
  [DllImport("winmm.dll")] public static extern uint timeBeginPeriod(uint ms);
  [DllImport("winmm.dll")] public static extern uint timeEndPeriod(uint ms);
}

/// <summary>stdout JSONL 写出（多线程：reader 完成、队列 worker、取消路径都会回包）。</summary>
static class Wire {
  static readonly object WriteLock = new object();
  static StreamWriter Writer;
  // Construct on the first wire operation, under SerLock, off the WPF thread.
  static JavaScriptSerializer serializer;
  static JavaScriptSerializer Ser {
    get { return serializer ?? (serializer = new JavaScriptSerializer()); }
  }
  static readonly object SerLock = new object();

  public static void Init(StreamWriter w) { Writer = w; }
  public static string Serialize(object o) { lock (SerLock) { return Ser.Serialize(o); } }
  public static Dictionary<string, object> ParseObject(string s) {
    object o;
    lock (SerLock) { o = Ser.DeserializeObject(s); }
    var d = o as Dictionary<string, object>;
    if (d == null) throw new FormatException("JSON 顶层必须是对象");
    return d;
  }
  public static void WriteLine(string line) {
    lock (WriteLock) {
      try { if (Writer != null) { Writer.WriteLine(line); Writer.Flush(); } } catch { }
    }
  }
  public static void Flush() { lock (WriteLock) { try { if (Writer != null) Writer.Flush(); } catch { } } }
}

static class Now {
  static readonly Stopwatch Clock = Stopwatch.StartNew();
  public static double Ms { get { return Clock.Elapsed.TotalMilliseconds; } }
}

// ---------------------------------------------------------------------------
// 虚拟指针调色板
// ---------------------------------------------------------------------------
class ColorSet {
  public Color Dark, Base, Light;
  public Brush Fill, FillPressed;
  public Brush RippleStroke, RippleFill, Tether;
  public Brush AuraOuter, AuraMid, AuraCore;
}

static class Palette {
  static readonly string[][] Hex = new string[][] {
    new string[] { "#2855A1", "#3972CB", "#6096E4" }, // 0 cobalt 钴蓝
    new string[] { "#0E6F73", "#17959A", "#4BC4C8" }, // 1 teal 松石
    new string[] { "#9A5A0B", "#D98A19", "#F2B957" }, // 2 amber 琥珀
    new string[] { "#A63C3C", "#D95B5B", "#F08C8C" }, // 3 coral 珊瑚
    new string[] { "#5E3FA6", "#8A64D9", "#B49AF0" }, // 4 violet 紫罗兰
    new string[] { "#A63C70", "#D95B9A", "#F08CC0" }, // 5 rose 玫粉
    new string[] { "#557D1B", "#7DAF2E", "#A8D65A" }, // 6 lime 青柠
    new string[] { "#1D6F91", "#2D9AC7", "#62C0E6" }, // 7 sky 天青
  };
  static readonly ColorSet[] Sets = new ColorSet[8];
  public static readonly Brush WhiteStroke = Freeze(new SolidColorBrush(Color.FromRgb(0xF0, 0xF6, 0xFF)));

  public static ColorSet Get(int index) {
    if (index < 0 || index > 7) index = 0;
    ColorSet cs = Sets[index];
    if (cs == null) { cs = Build(Hex[index]); Sets[index] = cs; }
    return cs;
  }
  static Brush Freeze(Brush b) { b.Freeze(); return b; }
  static Color ParseHex(string h) { return (Color)ColorConverter.ConvertFromString(h); }
  static Color Brighten(Color c, double f) {
    return Color.FromRgb((byte)Math.Min(255, Math.Round(c.R * f)), (byte)Math.Min(255, Math.Round(c.G * f)), (byte)Math.Min(255, Math.Round(c.B * f)));
  }
  static Color Mix(Color a, Color b, double t) {
    return Color.FromRgb((byte)Math.Round(a.R + (b.R - a.R) * t), (byte)Math.Round(a.G + (b.G - a.G) * t), (byte)Math.Round(a.B + (b.B - a.B) * t));
  }
  static Brush MakeFill(Color dark, Color mid, Color light) {
    var b = new LinearGradientBrush();
    b.StartPoint = new Point(0.0, 0.0);
    b.EndPoint = new Point(0.85, 1.0);
    b.GradientStops.Add(new GradientStop(dark, 0.0));
    b.GradientStops.Add(new GradientStop(mid, 0.6));
    b.GradientStops.Add(new GradientStop(light, 1.0));
    b.Freeze();
    return b;
  }
  // 径向渐变：0 → alpha a0；midOffset → alpha aMid；1 → 透明。
  static Brush Radial(Color c, double a0, double aMid, double midOffset) {
    var b = new RadialGradientBrush();
    b.Center = new Point(0.5, 0.5);
    b.GradientOrigin = new Point(0.5, 0.5);
    b.RadiusX = 0.5; b.RadiusY = 0.5;
    b.MappingMode = BrushMappingMode.RelativeToBoundingBox;
    b.GradientStops.Add(new GradientStop(Color.FromArgb((byte)Math.Round(255 * Math.Min(1.0, a0)), c.R, c.G, c.B), 0.0));
    if (aMid > 0) b.GradientStops.Add(new GradientStop(Color.FromArgb((byte)Math.Round(255 * Math.Min(1.0, aMid)), c.R, c.G, c.B), midOffset));
    b.GradientStops.Add(new GradientStop(Color.FromArgb(0, c.R, c.G, c.B), 1.0));
    b.Freeze();
    return b;
  }
  static ColorSet Build(string[] hex) {
    var cs = new ColorSet();
    cs.Dark = ParseHex(hex[0]); cs.Base = ParseHex(hex[1]); cs.Light = ParseHex(hex[2]);
    cs.Fill = MakeFill(cs.Dark, cs.Base, cs.Light);
    cs.FillPressed = MakeFill(Brighten(cs.Dark, 1.18), Brighten(cs.Base, 1.18), Brighten(cs.Light, 1.18));
    cs.RippleStroke = Freeze(new SolidColorBrush(cs.Light));
    cs.RippleFill = Radial(cs.Light, 0.26, 0.0, 0.62);
    cs.Tether = Freeze(new SolidColorBrush(Color.FromArgb(178, cs.Base.R, cs.Base.G, cs.Base.B)));
    cs.AuraOuter = Radial(cs.Light, 0.78, 0.33, 0.38);
    cs.AuraMid = Radial(cs.Base, 0.72, 0.33, 0.42);
    cs.AuraCore = Radial(Mix(cs.Light, Colors.White, 0.28), 0.70, 0.28, 0.50);
    return cs;
  }
}

// ---------------------------------------------------------------------------
// 输入队列数据结构
// ---------------------------------------------------------------------------
class Cohort {
  public string Id;
  public int Expected;
  public readonly List<WorkItem> Items = new List<WorkItem>();
  public readonly CancellationTokenSource Cts = new CancellationTokenSource();
  public readonly TaskCompletionSource<object> Done = new TaskCompletionSource<object>();
  public volatile bool CancelRequested;
  public bool Scheduled;
}

class CohortPrepared {
  public WorkItem Item;
  public Native.RECT Wr;
  public IntPtr Target;
  public IntPtr LP;
  public uint UpMsg;
  public int Messages;
  public bool Pressed, Success, ButtonActivation;
  public Dictionary<string, object> Error;
}

class WorkItem {
  public long Id;
  public PointerState Pointer;
  public string Kind;                 // move | click | drag | scroll
  public int X, Y;                    // move/click/scroll 目标；drag 起点
  public int ToX, ToY;                // drag 终点
  public int DeltaLinesX = 0, DeltaLinesY = 0; // scroll 行数（-10..10）
  public string Button = "left";
  public int ClickCount = 1;
  public int HoldMs = 40;
  public int HoverMs;
  public int DurationMs = 300;
  public int ModMask = 0;
  public string ExpectedTitle;
  public bool HasExpectedScreenRects;
  public Native.RECT ExpectedRawRect, ExpectedFrameRect;
  public bool Animate = true;
  public readonly CancellationTokenSource Cts = new CancellationTokenSource();
  public volatile bool CancelRequested;   // 在途：CTS 已取消 / 即将取消
  public volatile bool FeedbackCancelled;
  public PointerFrame Frame;
  public Cohort Cohort;
  public long DragPoint;             // coherent x/y of the latest actual drag sample
  public readonly TaskCompletionSource<object> Done = new TaskCompletionSource<object>();
  int responded;
  public bool TryBeginRespond() { return Interlocked.Exchange(ref responded, 1) == 0; }
}

class WindowQueue {
  public readonly object Lock = new object();
  public readonly Queue<WorkItem> Items = new Queue<WorkItem>();
  public WorkItem Current;
  public bool Running;
  public bool CohortPending;
  public long Hwnd;
}

class PointerState {
  public string PointerId;
  public long Hwnd;
  public int Pid, ThreadId;
  public uint ClassAtom;
  public int ColorIndex;
  public WindowQueue Queue;
  public int LastScrollX = -1, LastScrollY = -1;
  public double LastScrollAtMs = -10000.0;
}

// ---------------------------------------------------------------------------
// Overlay 数据
// ---------------------------------------------------------------------------
class PendingAction {
  public double DueMs;
  public Action Fn;
}

class RippleFx {
  public Ellipse Shape;
  public ScaleTransform Transform;
  public Slot Owner;
  public double StartMs;
  public double MaxScale;
}

// One request may wait for a WPF rendering callback, never for a decorative tail.
class PointerFrame {
  public readonly TaskCompletionSource<bool> Ready = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
  public const int BudgetMs = 120;
  public readonly double Deadline = Now.Ms + BudgetMs;
  public int X, Y, RestX, RestY;
  public bool Press;
  public long FirstRenderTime = -1;
  public double FirstRenderAt;
  public EventHandler Handler;
  public DispatcherOperation AfterCycle;
  public bool Expired { get { return Now.Ms >= Deadline || (Ready.Task.IsCompleted && !Ready.Task.Result); } }
}

class Slot {
  public string Key;
  public bool IsPointer;
  public long RequestId;
  public bool Animate = true;
  public int ColorIndex = -1;
  public ColorSet Colors;

  public double X, Y;
  public bool Moving;
  public PointerFrame Frame;
  public WorkItem DragOwner;
  public EventHandler ReleaseAtFrame;
  public WorkItem ReleaseOwner;
  public double ReleaseDeadline;
  public double LastConfirmedPress = -1000;
  public double LastTravelPaint;
  public double LastAuraPaint = -1000;
  public double PaintedX = double.NaN, PaintedY = double.NaN;
  public double PaintedOpacity = double.NaN, PaintedScale = double.NaN;
  public double MoveStartMs, MoveDurMs, FromX, FromY, TargetX, TargetY;

  public double Scale = 1.0;
  public bool PressAnim;
  public double PressStartMs, PressDurMs, PressFrom, PressTo;
  public bool Pressed;

  public bool Fading;
  public double FadeStartMs, FadeDurMs, FadeFrom;
  public bool RemoveOnFadeEnd;
  public double Opacity = 1.0;

  public bool TetherOn;
  public double TetherX, TetherY;

  public double SettleAtMs = -1.0;   // cue slot：overlay.settle 时间；-1 表示未 settle
  public double LastTouchMs, VisibleUntilMs, NextPulseMs, PulseDueMs;
  public bool ReleaseRequested, AwaitingFrame, PendingPulse;
  public int PulseX, PulseY;
  public double AppearMs = 0.0;

  public readonly List<PendingAction> Schedule = new List<PendingAction>();
  public bool Removed;

  public Canvas ArrowRoot;
  public ScaleTransform PressTransform;
  public Canvas AuraRoot;
  public ScaleTransform AuraTransform;
  public Ellipse[] AuraEllipses;
  public WPath FillPath;
  public Line TetherLine;
}

class OverlayWindow {
  public long Hwnd;
  public IntPtr HwndPtr;
  public IntPtr OverlayHwnd;
  public HwndSource Source;
  public Canvas Root;
  public Canvas GlowLayer, TetherLayer, RippleLayer, ArrowLayer;
  public readonly Dictionary<string, Slot> Slots = new Dictionary<string, Slot>();
  public readonly List<RippleFx> Ripples = new List<RippleFx>();
  public bool Hidden = true;
  public bool HasRect;
  public Native.RECT LastRect;
  public double DpiScale = 1.0;
  public int TargetPid, TargetThread;
  public IntPtr CachedBorderHwnd;
  public int CachedBorderPid, CachedBorderThread;
  public bool CachedBorderMatch;
  public double CachedBorderAtMs;
  public bool Disposed;
}

/// <summary>WPF overlay 管理器。除 Post() 外，所有方法只能在 UI Dispatcher 线程调用。</summary>
class OverlayManager {
  const string ArrowPathData = "M1.833 4.652 Q0 0 4.652 1.833 L27.883 10.984 Q33 13 27.945 15.167 L21.941 17.739 Q19 19 17.739 21.941 L15.167 27.945 Q13 33 10.984 27.883 Z";
  const double DwellMs = 30000.0;
  const double FadeMs = 1000.0;
  const double TravelBaseMs = 400.0;
  const int ActiveAnimMs = 15;
  const int IdleAnimMs = 80;
  const int ActiveTrackerMs = 60;
  const int IdleTrackerMs = 150;

  readonly Dispatcher ui;
  readonly Dictionary<long, OverlayWindow> windows = new Dictionary<long, OverlayWindow>();
  readonly List<OverlayWindow> trackerWindows = new List<OverlayWindow>();
  readonly List<OverlayWindow> animWindows = new List<OverlayWindow>();
  readonly List<Slot> tickSlots = new List<Slot>();
  readonly DispatcherTimer tracker;
  readonly DispatcherTimer anim;
  int animIntervalMs = ActiveAnimMs;
  int trackerIntervalMs = ActiveTrackerMs;
  double lastTrackerActivityMs = 0;
  Geometry arrowGeometry;
  Transform arrowTransform;

  readonly string borderExe;
  public OverlayManager(Dispatcher d, string visualBorderExe = null) {
    if (!string.IsNullOrEmpty(visualBorderExe) && System.IO.Path.IsPathRooted(visualBorderExe))
      borderExe = System.IO.Path.GetFullPath(visualBorderExe);
    ui = d;
    tracker = new DispatcherTimer(DispatcherPriority.Background, d);
    tracker.Interval = TimeSpan.FromMilliseconds(ActiveTrackerMs);
    tracker.Tick += delegate { TrackerTick(); };
    anim = new DispatcherTimer(DispatcherPriority.Render, d);
    anim.Interval = TimeSpan.FromMilliseconds(ActiveAnimMs);
    anim.Tick += delegate { AnimTick(); };
  }

  void SetAnimInterval(int ms) {
    if (animIntervalMs == ms) return;
    animIntervalMs = ms;
    anim.Interval = TimeSpan.FromMilliseconds(ms);
  }

  void SetTrackerInterval(int ms) {
    if (trackerIntervalMs == ms) return;
    trackerIntervalMs = ms;
    tracker.Interval = TimeSpan.FromMilliseconds(ms);
  }

  void StartActiveAnim() {
    SetAnimInterval(ActiveAnimMs);
    SetTrackerInterval(ActiveTrackerMs);
    lastTrackerActivityMs = Now.Ms;
    if (!anim.IsEnabled) anim.Start();
  }

  void StopAnim() {
    try { anim.Stop(); } catch { }
    SetAnimInterval(ActiveAnimMs);
  }

  static bool SlotNeedsFastTick(Slot slot, double now) {
    if (slot.Moving || slot.PressAnim || slot.Fading || slot.PendingPulse || slot.AwaitingFrame
        || slot.TetherOn || slot.Schedule.Count != 0 || slot.DragOwner != null
        || slot.ReleaseOwner != null || slot.Frame != null || slot.ReleaseRequested) return true;
    if (now - slot.LastTouchMs <= 700.0) return true;
    if (slot.IsPointer && now - slot.LastTouchMs >= DwellMs - 200.0) return true;
    if (!slot.IsPointer && slot.SettleAtMs >= 0.0 && now - slot.SettleAtMs >= DwellMs - 200.0) return true;
    return false;
  }

  public void Post(Action a) {
    try {
      if (ui.HasShutdownStarted || ui.HasShutdownFinished) return;
      ui.BeginInvoke(DispatcherPriority.Normal, a);
    } catch { }
  }

  // ---- geometry / timers -------------------------------------------------
  void TrackerTick() {
    try { TrackerTickCore(); } catch (Exception ex) { try { Console.Error.WriteLine("overlay tracker: " + ex.Message); } catch { } }
  }

  void TrackerTickCore() {
    double now = Now.Ms;
    bool changed = false;
    trackerWindows.Clear();
    trackerWindows.AddRange(windows.Values);
    try {
      foreach (OverlayWindow w in trackerWindows) {
        if (w.Disposed) continue;
        if (!anim.IsEnabled) UpdateWindow(w, now);
        if (w.Disposed) continue;
        if (SyncTarget(w)) changed = true;
      }
    } finally {
      trackerWindows.Clear();
    }
    if (changed) lastTrackerActivityMs = now;
    bool hot = anim.IsEnabled || changed || (now - lastTrackerActivityMs) < 400.0;
    SetTrackerInterval(hot ? ActiveTrackerMs : IdleTrackerMs);
  }

  static bool Topmost(IntPtr h) {
    return (Native.GetWindowLong(h, Native.GWL_EXSTYLE) & Native.WS_EX_TOPMOST) != 0;
  }

  // The rc.4 border also immediately follows its target in Z order. Treat it as
  // part of this visual stack, not as a window to keep swapping places with.
  // All tests must match. Unknown (including a newer border contract) is a cover.
  IntPtr VisualAnchor(OverlayWindow w, IntPtr target, IntPtr surface, Native.RECT raw, bool targetTop, double nowMs) {
    IntPtr p = Native.GetWindow(target, Native.GW_HWNDPREV);
    if (p == IntPtr.Zero || p == surface || borderExe == null || p == Native.GetForegroundWindow()) return p;
    const int passiveBorder = Native.WS_EX_LAYERED | Native.WS_EX_TRANSPARENT | Native.WS_EX_NOACTIVATE
                            | Native.WS_EX_TOOLWINDOW | 0x00200000 /* WS_EX_NOREDIRECTIONBITMAP */;
    int style = Native.GetWindowLong(p, Native.GWL_EXSTYLE);
    if ((style & passiveBorder) != passiveBorder || ((style & Native.WS_EX_TOPMOST) != 0) != targetTop
          || (Native.GetWindowLong(p, -16 /* GWL_STYLE */) & Native.WS_POPUP) == 0 || !Native.IsWindowVisible(p)) return p;
    Native.RECT frame, b;
    if (!Native.GetWindowRect(p, out b)) return p;
    if (Native.DwmGetFrameBounds(target, 9 /* DWMWA_EXTENDED_FRAME_BOUNDS */, out frame, 16) != 0) frame = raw;
    if (frame.Left != b.Left || frame.Top != b.Top || frame.Right != b.Right || frame.Bottom != b.Bottom) return p;
    int pid; int thread = Native.GetWindowThreadProcessId(p, out pid);
    if (thread == 0 || pid == 0) return p;
    if (w.CachedBorderHwnd == p && w.CachedBorderPid == pid && w.CachedBorderThread == thread
        && (nowMs - w.CachedBorderAtMs) >= 0.0 && (nowMs - w.CachedBorderAtMs) < 1500.0) {
      return w.CachedBorderMatch ? Native.GetWindow(p, Native.GW_HWNDPREV) : p;
    }
    bool match = false;
    IntPtr process = Native.OpenProcess(0x1000 /* PROCESS_QUERY_LIMITED_INFORMATION */, false, pid);
    if (process != IntPtr.Zero) {
      try {
        int size = 1024;
        var name = new StringBuilder(size);
        if (Native.QueryFullProcessImageName(process, 0, name, ref size)
            && string.Equals(name.ToString(), borderExe, StringComparison.OrdinalIgnoreCase)) {
          var title = new StringBuilder(32);
          match = Native.GetWindowText(p, title, title.Capacity) > 0 && title.ToString() == "DSH window border";
        }
      } finally { Native.CloseHandle(process); }
    }
    w.CachedBorderHwnd = p;
    w.CachedBorderPid = pid;
    w.CachedBorderThread = thread;
    w.CachedBorderMatch = match;
    w.CachedBorderAtMs = nowMs;
    return match ? Native.GetWindow(p, Native.GW_HWNDPREV) : p;
  }

  static void HideOverlay(OverlayWindow w) {
    if (!w.Hidden) Native.ShowWindow(w.OverlayHwnd, Native.SW_HIDE);
    w.Hidden = true;
  }

  // No foreign ownership (which could join input queues). Only reposition our own
  // non-activating, click-through surface. Never move, activate or raise the target.
  bool SyncTarget(OverlayWindow w) {
    bool changed = false;
    IntPtr h = w.HwndPtr, surface = w.OverlayHwnd;
    int pid;
    if (!Native.IsWindow(h) || Native.GetWindowThreadProcessId(h, out pid) != w.TargetThread || pid != w.TargetPid) {
      DisposeWindow(w); return true;
    }
    Native.RECT r;
    uint cloaked;
    bool visible = Native.GetWindowRect(h, out r) && r.Width > 0 && r.Height > 0
      && Native.IsWindowVisible(h) && !Native.IsIconic(h)
      && !(Native.DwmGetWindowAttribute(h, 14 /* DWMWA_CLOAKED */, out cloaked, 4) == 0 && cloaked != 0);
    if (visible) {
      int left = Native.GetSystemMetrics(Native.SM_XVIRTUALSCREEN), top = Native.GetSystemMetrics(Native.SM_YVIRTUALSCREEN);
      visible = r.Right > left && r.Left < left + Native.GetSystemMetrics(Native.SM_CXVIRTUALSCREEN)
        && r.Bottom > top && r.Top < top + Native.GetSystemMetrics(Native.SM_CYVIRTUALSCREEN);
    }
    if (!visible) { if (!w.Hidden) changed = true; HideOverlay(w); return changed; }

    const uint passive = Native.SWP_NOACTIVATE | Native.SWP_NOOWNERZORDER;
    const uint still = Native.SWP_NOMOVE | Native.SWP_NOSIZE;
    bool targetTop = Topmost(h);
    if (Topmost(surface) != targetTop) {
      changed = true;
      // Make a band transition while hidden. In particular, never flash over a
      // covering window when a target changes its own always-on-top preference.
      HideOverlay(w);
      if (!Native.SetWindowPos(surface, targetTop ? Native.HWND_TOPMOST : Native.HWND_NOTOPMOST,
                               0, 0, 0, 0, passive | still)) return changed;
    }
    double nowMs = Now.Ms;
    IntPtr prev = VisualAnchor(w, h, surface, r, targetTop, nowMs);
    bool adjacent = prev == surface;
    bool resized = !w.HasRect || w.LastRect.Left != r.Left || w.LastRect.Top != r.Top
      || w.LastRect.Right != r.Right || w.LastRect.Bottom != r.Bottom;
    bool wasHidden = w.Hidden;
    if (!adjacent || resized || w.Hidden) {
      changed = true;
      // At the boundary headed by a topmost predecessor, HWND_TOP means the
      // top of the surface's current (normal) band. Using the predecessor
      // directly across the band boundary could promote a normal surface.
      IntPtr after = prev == IntPtr.Zero && targetTop ? Native.HWND_TOPMOST
        : (adjacent || (!targetTop && prev != IntPtr.Zero && Topmost(prev))) ? IntPtr.Zero : prev;
      uint flags = passive | (adjacent ? Native.SWP_NOZORDER : 0u) | (resized ? 0u : still);
      if (w.Hidden) flags |= Native.SWP_SHOWWINDOW;
      if (!Native.SetWindowPos(surface, after, r.Left, r.Top, r.Width, r.Height, flags)) {
        HideOverlay(w); return changed;
      }
      w.Hidden = false;
      // The desktop might have been rearranged while positioning. Don't leave
      // feedback at an unverified rank; retry against the new order next tick.
      if (VisualAnchor(w, h, surface, r, targetTop, nowMs) != surface || Topmost(surface) != Topmost(h)) {
        HideOverlay(w); return changed;
      }
      w.LastRect = r; w.HasRect = true;
    }
    if (!anim.IsEnabled || (wasHidden && !w.Hidden)) {
      foreach (Slot slot in w.Slots.Values) if (slot.Animate) { StartActiveAnim(); break; }
    }
    return changed;
  }

  void RefreshScale(OverlayWindow w) {
    if (!w.HasRect) return;
    int rw = w.LastRect.Width;
    double aw = w.Root.ActualWidth;
    // DpiScale = 物理像素 / DIP（Per-Monitor V2 下 Canvas 尺寸是 DIP，窗口矩形是物理像素）。
    if (rw > 0 && aw > 1.0) {
      double s = rw / aw;
      if (s > 0.2 && s < 8.0 && !double.IsNaN(s)) w.DpiScale = s;
    }
  }

  void AnimTick() {
    try { AnimTickCore(); } catch (Exception ex) { try { Console.Error.WriteLine("overlay anim: " + ex.Message); } catch { } }
  }

  void AnimTickCore() {
    double now = Now.Ms;
    animWindows.Clear();
    animWindows.AddRange(windows.Values);
    bool needsFrames = false;
    bool needsFast = false;
    try {
      foreach (OverlayWindow w in animWindows) {
        if (w.Disposed) continue;
        UpdateWindow(w, now);
        if (w.Disposed) continue;
        if (w.Ripples.Count != 0) { needsFrames = true; needsFast = true; }
        foreach (Slot slot in w.Slots.Values) {
          if (!slot.Animate || w.Hidden) continue;
          needsFrames = true;
          if (SlotNeedsFastTick(slot, now)) needsFast = true;
        }
      }
    } finally {
      animWindows.Clear();
    }
    if (!needsFrames) StopAnim();
    else SetAnimInterval(needsFast ? ActiveAnimMs : IdleAnimMs);
  }

  // ---- window lifecycle --------------------------------------------------
  OverlayWindow GetOrCreate(long hwnd) {
    OverlayWindow w;
    if (windows.TryGetValue(hwnd, out w)) return w;
    IntPtr h = new IntPtr(hwnd);
    if (hwnd <= 0 || !Native.IsWindow(h)) return null;
    int targetPid;
    int targetThread = Native.GetWindowThreadProcessId(h, out targetPid);
    if (targetThread == 0 || targetPid == 0) return null;
    Native.RECT r;
    if (!Native.GetWindowRect(h, out r)) return null;
    if (r.Width <= 0 || r.Height <= 0) return null;

    w = TakePrepared() ?? CreateSurface("DSHPointerOverlay", r);
    if (w == null) return null;
    w.Hwnd = hwnd; w.HwndPtr = h;
    w.TargetPid = targetPid; w.TargetThread = targetThread; w.DpiScale = 1.0;

    try { Native.SetWindowDisplayAffinity(w.OverlayHwnd, Native.WDA_EXCLUDEFROMCAPTURE); } catch { }
    windows[hwnd] = w;
    SyncTarget(w); // same placement/visibility rules on first show and every subsequent update
    if (w.Disposed) return null;
    // The one-pixel warmup has no usable layout width on the first frame.
    try {
      uint dpi = Native.GetDpiForWindow(w.OverlayHwnd);
      if (dpi > 0) w.DpiScale = dpi / 96.0;
    } catch (EntryPointNotFoundException) { }
    if (!tracker.IsEnabled) { SetTrackerInterval(ActiveTrackerMs); lastTrackerActivityMs = Now.Ms; tracker.Start(); }
    return w;
  }

  OverlayWindow CreateSurface(string name, Native.RECT r) {
    var p = new HwndSourceParameters(name);
    p.WindowStyle = Native.WS_POPUP;
    p.ExtendedWindowStyle = Native.WS_EX_LAYERED | Native.WS_EX_TRANSPARENT | Native.WS_EX_TOOLWINDOW | Native.WS_EX_NOACTIVATE;
    p.PositionX = r.Left; p.PositionY = r.Top;
    p.Width = r.Width; p.Height = r.Height;
    p.UsesPerPixelOpacity = true;
    p.ParentWindow = IntPtr.Zero;
    try { p.TreatAsInputRoot = false; } catch { }

    HwndSource src;
    try { src = new HwndSource(p); }
    catch { return null; }

    var w = CreateLayers();
    w.Source = src;
    src.RootVisual = w.Root;
    w.OverlayHwnd = src.Handle;
    return w;
  }

  static OverlayWindow CreateLayers() {
    var root = new Canvas();
    root.Background = Brushes.Transparent;
    root.IsHitTestVisible = false;
    root.Focusable = false;
    root.ClipToBounds = true;
    root.SnapsToDevicePixels = false;

    var w = new OverlayWindow();
    w.Root = root;
    w.GlowLayer = MakeLayer(); w.TetherLayer = MakeLayer(); w.RippleLayer = MakeLayer(); w.ArrowLayer = MakeLayer();
    root.Children.Add(w.GlowLayer);
    root.Children.Add(w.TetherLayer);
    root.Children.Add(w.RippleLayer);
    root.Children.Add(w.ArrowLayer);
    return w;
  }

  // One hidden pixel, no target, no tracking, no input. A real gesture always has priority.
  bool turnReserved, hasPointers;
  bool reserved { get { return turnReserved || hasPointers; } }
  DispatcherOperation pendingWarm;
  OverlayWindow prepared;
  DispatcherTimer expiry;

  OverlayWindow TakePrepared() {
    OverlayWindow result = prepared;
    prepared = null;
    if (expiry != null) { expiry.Stop(); expiry = null; }
    return result;
  }

  void DropPrepared() {
    OverlayWindow w = TakePrepared();
    if (w != null) { try { w.Source.Dispose(); } catch { } }
  }

  // All reservation state is owned by the UI dispatcher. A reservation never owns a live slot.
  // A bound pointer can be clicked in a later turn without a preceding observation.
  // Keep at most one unbound pixel for all bindings and all turns together.
  public void SetBindings(bool enabled) {
    hasPointers = enabled;
    UpdateReservation();
  }

  public void Reserve(bool enabled) {
    turnReserved = enabled;
    UpdateReservation();
  }

  void UpdateReservation() {
    if (!reserved) {
      if (pendingWarm != null) { pendingWarm.Abort(); pendingWarm = null; }
      DropPrepared();
      return;
    }
    if (expiry != null) { expiry.Stop(); expiry = null; }
    Warm();
  }

  public void Warm() { QueueWarm(false); }

  void QueueWarm(bool replenish) {
    if (prepared != null || pendingWarm != null || ui.HasShutdownStarted) return;
    if (!replenish && windows.Count != 0) return;
    pendingWarm = ui.BeginInvoke(DispatcherPriority.Background, new Action(delegate {
      pendingWarm = null;
      if (ui.HasShutdownStarted || (replenish ? !reserved : windows.Count != 0)) return;
      OverlayWindow scratch = null;
      try {
        scratch = CreateSurface("DSHPointerOverlay", new Native.RECT { Right = 1, Bottom = 1 });
        if (scratch == null) return;
        Slot sample = CreateSlot(scratch, "warm", false);
        sample.Opacity = 0;
        ApplyColor(sample, 0);
        ApplyVisual(scratch, sample, Now.Ms, 1.0);
        scratch.Root.UpdateLayout();
        // Legacy stand-alone hello has no turn lifecycle. Only that path uses the timeout.
        if (!reserved) {
          expiry = new DispatcherTimer(DispatcherPriority.Background, ui);
          expiry.Interval = TimeSpan.FromSeconds(10);
          expiry.Tick += delegate { DropPrepared(); };
          expiry.Start();
        }
        prepared = scratch;
        scratch = null;
      } catch (Exception e) {
        Console.Error.WriteLine("overlay warmup: " + e.Message);
      } finally {
        if (scratch != null) { try { scratch.Source.Dispose(); } catch { } }
      }
    }));
  }

  static Canvas MakeLayer() {
    var c = new Canvas();
    c.IsHitTestVisible = false;
    c.ClipToBounds = false;
    return c;
  }

  void DisposeWindow(OverlayWindow w) {
    if (w.Disposed) return;
    w.Disposed = true;
    windows.Remove(w.Hwnd);
    foreach (Slot s in w.Slots.Values) { s.Removed = true; ClearReleaseTail(s); EndFrame(s, false); }
    w.Slots.Clear();
    w.Ripples.Clear();
    try { w.Source.Dispose(); } catch { }
    if (windows.Count == 0) { try { tracker.Stop(); } catch { } StopAnim(); }
    // A long model pause can outlive every visible slot. Keep only one target-free
    // spare across all windows, without retaining the old surface or restarting timers.
    if (reserved) QueueWarm(true);
  }

  // ---- slot visuals ------------------------------------------------------
  Geometry GetArrowGeometry() {
    if (arrowGeometry == null) {
      Geometry g = Geometry.Parse(ArrowPathData);
      g.Freeze();
      var tg = new TransformGroup();
      double sc = 21.0 / 40.0;
      tg.Children.Add(new ScaleTransform(sc, sc));
      tg.Children.Add(new TranslateTransform(3.0 * sc, 3.0 * sc));
      tg.Freeze();
      arrowGeometry = g;
      arrowTransform = tg;
    }
    return arrowGeometry;
  }

  Slot CreateSlot(OverlayWindow w, string key, bool isPointer) {
    Slot slot;
    if (w.Slots.TryGetValue("warm", out slot)) {
      w.Slots.Remove("warm");
      slot.Key = key; slot.IsPointer = isPointer; slot.Opacity = 1.0;
      w.Slots[key] = slot;
      return slot;
    }
    slot = new Slot();
    slot.Key = key; slot.IsPointer = isPointer; slot.Scale = 1.0; slot.Opacity = 1.0;

    // ── aura（三层径向渐变，76 DIP 容器，opacity .415，呼吸 .965↔1.035 / 2.73s）
    var aura = new Canvas();
    aura.Width = 76; aura.Height = 76; aura.IsHitTestVisible = false;
    aura.RenderTransformOrigin = new Point(0.5, 0.5);
    var at = new ScaleTransform(1.0, 1.0);
    aura.RenderTransform = at;
    var e0 = new Ellipse(); e0.Width = 82; e0.Height = 80; e0.Opacity = 0.78; e0.IsHitTestVisible = false;
    Canvas.SetLeft(e0, -3); Canvas.SetTop(e0, -2);
    var e1 = new Ellipse(); e1.Width = 66; e1.Height = 56; e1.Opacity = 0.72; e1.IsHitTestVisible = false;
    Canvas.SetLeft(e1, 5); Canvas.SetTop(e1, 10);
    var e2 = new Ellipse(); e2.Width = 42; e2.Height = 44; e2.Opacity = 0.70; e2.IsHitTestVisible = false;
    Canvas.SetLeft(e2, 17); Canvas.SetTop(e2, 16);
    aura.Children.Add(e0); aura.Children.Add(e1); aura.Children.Add(e2);
    w.GlowLayer.Children.Add(aura);
    slot.AuraRoot = aura; slot.AuraTransform = at; slot.AuraEllipses = new Ellipse[] { e0, e1, e2 };

    // ── arrow：31×31 容器（含 5 DIP 阴影留白），指针尖端在容器内 (7,7)。
    var ar = new Canvas();
    ar.Width = 31; ar.Height = 31; ar.IsHitTestVisible = false;
    ar.CacheMode = new BitmapCache();
    var shadow = new DropShadowEffect();
    shadow.Color = Color.FromRgb(5, 14, 35);
    shadow.BlurRadius = 3.0; shadow.ShadowDepth = 1.0; shadow.Direction = 270.0; shadow.Opacity = 0.35;
    ar.Effect = shadow;
    var tip = new Canvas();
    tip.Width = 21; tip.Height = 21; tip.IsHitTestVisible = false;
    Canvas.SetLeft(tip, 5); Canvas.SetTop(tip, 5);
    var pt = new ScaleTransform(1.0, 1.0, 2.0, 2.0); // 以指针尖端 (2,2) 为缩放中心
    tip.RenderTransform = pt;
    Geometry geo = GetArrowGeometry();
    var strokePath = new WPath();
    strokePath.Data = geo;
    strokePath.Stroke = Palette.WhiteStroke;
    strokePath.StrokeThickness = 2.8;
    strokePath.StrokeLineJoin = PenLineJoin.Round;
    strokePath.RenderTransform = arrowTransform;
    strokePath.IsHitTestVisible = false;
    var fillPath = new WPath();
    fillPath.Data = geo;
    fillPath.RenderTransform = arrowTransform;
    fillPath.IsHitTestVisible = false;
    // paint-order: stroke → 白描边画在填充下面（先 stroke 后 fill）
    tip.Children.Add(strokePath);
    tip.Children.Add(fillPath);
    ar.Children.Add(tip);
    w.ArrowLayer.Children.Add(ar);
    slot.ArrowRoot = ar; slot.PressTransform = pt; slot.FillPath = fillPath;

    // ── tether（1.5 DIP 虚线，dash 5 4）
    var line = new Line();
    line.StrokeThickness = 1.5;
    line.StrokeDashArray = new DoubleCollection(new double[] { 5.0 / 1.5, 4.0 / 1.5 });
    line.StrokeStartLineCap = PenLineCap.Flat;
    line.StrokeEndLineCap = PenLineCap.Flat;
    line.StrokeDashCap = PenLineCap.Flat;
    line.Visibility = Visibility.Collapsed;
    line.IsHitTestVisible = false;
    w.TetherLayer.Children.Add(line);
    slot.TetherLine = line;

    w.Slots[key] = slot;
    return slot;
  }

  void ApplyColor(Slot slot, int colorIndex) {
    ColorSet cs = Palette.Get(colorIndex);
    slot.Colors = cs; slot.ColorIndex = colorIndex;
    if (slot.FillPath != null) slot.FillPath.Fill = slot.Pressed ? cs.FillPressed : cs.Fill;
    if (slot.TetherLine != null) slot.TetherLine.Stroke = cs.Tether;
    if (slot.AuraEllipses != null) {
      slot.AuraEllipses[0].Fill = cs.AuraOuter;
      slot.AuraEllipses[1].Fill = cs.AuraMid;
      slot.AuraEllipses[2].Fill = cs.AuraCore;
    }
  }

  bool Live(OverlayWindow w, Slot slot) {
    if (w.Disposed || slot.Removed || slot.Key == null) return false;
    Slot cur;
    if (!w.Slots.TryGetValue(slot.Key, out cur)) return false;
    return ReferenceEquals(cur, slot);
  }

  void RemoveSlot(OverlayWindow w, Slot slot) {
    if (slot.Removed) return;
    slot.Removed = true;
    ClearReleaseTail(slot);
    EndFrame(slot, false);
    Slot cur;
    if (w.Slots.TryGetValue(slot.Key, out cur) && ReferenceEquals(cur, slot)) w.Slots.Remove(slot.Key);
    for (int i = w.Ripples.Count - 1; i >= 0; i--) {
      RippleFx fx = w.Ripples[i];
      if (ReferenceEquals(fx.Owner, slot)) {
        w.RippleLayer.Children.Remove(fx.Shape);
        w.Ripples.RemoveAt(i);
      }
    }
    if (slot.ArrowRoot != null) w.ArrowLayer.Children.Remove(slot.ArrowRoot);
    if (slot.AuraRoot != null) w.GlowLayer.Children.Remove(slot.AuraRoot);
    if (slot.TetherLine != null) w.TetherLayer.Children.Remove(slot.TetherLine);
    slot.Schedule.Clear();
    if (!w.Disposed && w.Slots.Count == 0) DisposeWindow(w);
  }

  void StartFade(Slot slot, double now) {
    if (slot.Fading) return;
    slot.Fading = true;
    slot.FadeStartMs = now; slot.FadeDurMs = FadeMs;
    slot.FadeFrom = slot.Opacity > 0.001 ? slot.Opacity : 1.0;
    slot.RemoveOnFadeEnd = true;
    slot.Schedule.Clear();
    slot.TetherOn = false;
    if (slot.Animate) StartActiveAnim();
  }

  // ---- gesture animation (pointer 与 overlay.cue 共用) --------------------
  static double TravelMs(double distDip) {
    if (distDip < 0.5) return 0.0;
    double f = 0.45 + 0.55 * Math.Sqrt(distDip / 320.0);
    if (f < 0.4) f = 0.4; else if (f > 1.65) f = 1.65;
    return TravelBaseMs * f;
  }

  // cubic-bezier(.2, 0, .2, 1)
  static double BezierX(double t) { return 3.0 * (1.0 - t) * (1.0 - t) * t * 0.2 + 3.0 * (1.0 - t) * t * t * 0.2 + t * t * t; }
  static double BezierY(double t) { return 3.0 * (1.0 - t) * t * t + t * t * t; }
  static double EaseBezier(double p) {
    if (p <= 0.0) return 0.0; if (p >= 1.0) return 1.0;
    double lo = 0.0, hi = 1.0, mid = p;
    for (int i = 0; i < 24; i++) {
      mid = (lo + hi) * 0.5;
      if (BezierX(mid) < p) lo = mid; else hi = mid;
    }
    return BezierY(mid);
  }
  static double EaseOutCubic(double t) { double u = 1.0 - t; return 1.0 - u * u * u; }

  static PendingAction At(double dueMs, Action fn) {
    var a = new PendingAction(); a.DueMs = dueMs; a.Fn = fn; return a;
  }

  void BeginMove(Slot slot, double x, double y, double durMs, double now) {
    slot.Moving = true;
    slot.FromX = slot.X; slot.FromY = slot.Y;
    slot.TargetX = x; slot.TargetY = y;
    slot.MoveStartMs = now; slot.MoveDurMs = durMs > 0 ? durMs : 1.0;
  }

  void DoPress(OverlayWindow w, Slot slot, bool strong) {
    if (!Live(w, slot)) return;
    double now = Now.Ms;
    slot.Pressed = true;
    if (slot.FillPath != null && slot.Colors != null) slot.FillPath.Fill = slot.Colors.FillPressed;
    slot.PressAnim = true; slot.PressStartMs = now; slot.PressDurMs = 75.0;
    slot.PressFrom = slot.Scale; slot.PressTo = 0.86;
    if (strong) SpawnRipple(w, slot, true, slot.PulseX, slot.PulseY);
  }

  void DoRelease(OverlayWindow w, Slot slot) {
    if (!Live(w, slot)) return;
    double now = Now.Ms;
    slot.VisibleUntilMs = Math.Max(slot.VisibleUntilMs, now + 200);
    slot.Pressed = false;
    if (slot.FillPath != null && slot.Colors != null) slot.FillPath.Fill = slot.Colors.Fill;
    slot.PressAnim = true; slot.PressStartMs = now; slot.PressDurMs = 170.0;
    slot.PressFrom = slot.Scale; slot.PressTo = 1.0;
  }

  void SpawnRipple(OverlayWindow w, Slot slot, bool strong, double x, double y) {
    if (w.Ripples.Count >= 16) {
      w.RippleLayer.Children.Remove(w.Ripples[0].Shape);
      w.Ripples.RemoveAt(0);
    }
    if (!Live(w, slot) || slot.Colors == null) return;
    double now = Now.Ms;
    double s = w.DpiScale; if (s < 0.2 || s > 8.0) s = 1.0;
    ColorSet cs = slot.Colors;
    var ell = new Ellipse();
    ell.Width = 42; ell.Height = 42;
    ell.Stroke = cs.RippleStroke;
    ell.StrokeThickness = strong ? 2.6 : 2.0;
    ell.Fill = cs.RippleFill;
    ell.IsHitTestVisible = false;
    ell.RenderTransformOrigin = new Point(0.5, 0.5);
    var st = new ScaleTransform(0.15, 0.15);
    ell.RenderTransform = st;
    Canvas.SetLeft(ell, x / s - 21.0);
    Canvas.SetTop(ell, y / s - 21.0);
    w.RippleLayer.Children.Add(ell);
    var fx = new RippleFx();
    fx.Shape = ell; fx.Transform = st; fx.Owner = slot; fx.StartMs = now; fx.MaxScale = strong ? 1.25 : 1.0;
    w.Ripples.Add(fx);
  }

  /// <summary>播放一次手势：pointer.* 与 overlay.cue 共用（同动画、同色板）。</summary>
  public double Gesture(bool isPointer, string id, long hwnd, int colorIndex, int x, int y, string kind,
                        int count, int holdMs, int toX, int toY, int durationMs, bool animate = true, long requestId = 0) {
    if (string.IsNullOrEmpty(id)) return 0.0;
    if (colorIndex < 0 || colorIndex > 7) colorIndex = 0;
    OverlayWindow w = GetOrCreate(hwnd);
    if (w == null) return 0.0;
    string key = (isPointer ? "p:" : "o:") + id;
    double now = Now.Ms;
    Slot slot;
    bool first = !w.Slots.TryGetValue(key, out slot);
    if (first) {
      slot = CreateSlot(w, key, isPointer);
      slot.AppearMs = 0.0; slot.X = x; slot.Y = y;
    } else {
      ClearReleaseTail(slot);
      EndFrame(slot, false);
      slot.DragOwner = null;
      slot.Schedule.Clear();
      slot.TetherOn = false;
      slot.PressAnim = false; slot.Pressed = false; slot.Scale = 1.0;
      slot.Fading = false; slot.Opacity = 1.0; slot.RemoveOnFadeEnd = false;
      slot.SettleAtMs = -1.0;
      slot.Moving = false;
    }
    slot.RequestId = requestId;
    if (slot.ColorIndex != colorIndex || slot.Colors == null) ApplyColor(slot, colorIndex);
    if (slot.FillPath != null) slot.FillPath.Fill = slot.Colors.Fill;
    bool rapid = slot.AppearMs > 0 && (now - slot.LastTouchMs < 150 || slot.PendingPulse);
    slot.LastTouchMs = now;
    slot.AwaitingFrame = true;
    slot.ReleaseRequested = false;
    slot.Animate = animate;
    if (!animate) {
      slot.PendingPulse = false;
      slot.AppearMs = now;
      slot.X = kind == "drag" ? toX : x;
      slot.Y = kind == "drag" ? toY : y;
      RefreshScale(w);
      ApplyVisual(w, slot, now, w.DpiScale > 0.2 ? w.DpiScale : 1.0);
      return 0.0;
    }
    StartActiveAnim();

    double travel = 0.0;
    if (slot.AppearMs <= 0.0) {
      slot.AppearMs = now; slot.X = x; slot.Y = y; slot.Moving = false;
    } else {
      double dx = x - slot.X, dy = y - slot.Y;
      double distPx = Math.Sqrt(dx * dx + dy * dy);
      double s = w.DpiScale > 0.2 ? w.DpiScale : 1.0;
      // Explicit input keeps the same curve, but never waits through decorative cue travel.
      double dip = distPx / s;
      travel = isPointer ? (dip < 0.5 ? 0 : Math.Min(54, 12 + 2 * Math.Sqrt(dip))) : TravelMs(dip);
      if (rapid) travel = Math.Min(travel, isPointer ? 9 : 75);
      if (distPx < 0.5 || travel <= 0.0) { slot.X = x; slot.Y = y; slot.Moving = false; travel = 0.0; }
      else BeginMove(slot, x, y, travel, now);
    }
    double arrival = now + travel;
    // Keep one independent click marker even when a later move replaces the travel schedule.
    if (kind == "click" || kind == "drag") {
      slot.PulseX = x; slot.PulseY = y;
      slot.PulseDueMs = slot.PendingPulse ? Math.Min(slot.PulseDueMs, arrival) : arrival;
      slot.PendingPulse = true;
    } else if (slot.PendingPulse) slot.PulseDueMs = now;

    bool direct = isPointer && travel == 0;
    if (isPointer && (kind == "click" || kind == "drag")) {
      // Only the leading down is staged; real up/second-down and drag samples drive the tail.
      // Pace back-to-back presses from the last confirmed frame. A new render
      // can consume the due press without waiting a whole animation timer tick.
      if (direct && now - slot.LastConfirmedPress < 3) {
        direct = false;
        arrival = slot.LastConfirmedPress + 3;
      }
      if (direct) DoPress(w, slot, false);
      else slot.Schedule.Add(At(arrival, delegate { DoPress(w, slot, false); }));
    } else if (kind == "click") {
      slot.Schedule.Add(At(arrival, delegate { DoPress(w, slot, false); }));
      double release1 = arrival + 75.0 + Math.Max(0, holdMs);
      slot.Schedule.Add(At(release1, delegate { DoRelease(w, slot); }));
      if (count >= 2) {
        double press2 = release1 + 60.0;
        slot.Schedule.Add(At(press2, delegate { DoPress(w, slot, true); }));
        slot.Schedule.Add(At(press2 + 75.0 + Math.Max(0, holdMs), delegate { DoRelease(w, slot); }));
      }
    } else if (kind == "drag") {
      double slide = Math.Max(60, durationMs);
      slot.Schedule.Add(At(arrival, delegate { DoPress(w, slot, false); }));
      slot.Schedule.Add(At(arrival + 75.0, delegate {
        if (!Live(w, slot)) return;
        slot.TetherOn = true; slot.TetherX = slot.X; slot.TetherY = slot.Y;
        BeginMove(slot, toX, toY, slide, Now.Ms);
      }));
      slot.Schedule.Add(At(arrival + 75.0 + slide, delegate {
        if (!Live(w, slot)) return;
        slot.TetherOn = false;
        DoRelease(w, slot);
      }));
    }
    slot.Schedule.Sort(delegate(PendingAction a, PendingAction b) { return a.DueMs.CompareTo(b.DueMs); });
    // Position before WPF can render the newly attached arrow at the canvas origin.
    // Stationary input already has a final position. Stage it now, keeping the
    // same rendering fence without waiting for the next animation timer tick.
    if (first || direct) {
      RefreshScale(w);
      ApplyVisual(w, slot, now, w.DpiScale > 0.2 ? w.DpiScale : 1.0);
      if (isPointer && !w.Hidden) {
        slot.AwaitingFrame = false;
        slot.VisibleUntilMs = Now.Ms + 350;
      }
    }
    return travel;
  }

  static void ClearReleaseTail(Slot slot) {
    if (slot.ReleaseAtFrame == null) return;
    CompositionTarget.Rendering -= slot.ReleaseAtFrame;
    slot.ReleaseAtFrame = null; slot.ReleaseOwner = null;
  }

  void FinishReleaseTail(OverlayWindow w, Slot slot, bool live) {
    ClearReleaseTail(slot);
    if (!live || w.Hidden || !slot.Animate) {
      slot.Pressed = slot.PressAnim = slot.PendingPulse = false; slot.Scale = 1;
      if (slot.FillPath != null) slot.FillPath.Fill = slot.Colors.Fill;
    } else DoRelease(w,slot);
  }

  // A zero-hold native down/up can both arrive before WPF finishes drawing its
  // first pressed pass. Keep only that already-confirmed brush until a different
  // render opportunity (24 ms visual budget); never delay a native up or new job.
  bool KeepPressedFrame(OverlayWindow w, Slot slot, WorkItem item) {
    var f = item.Frame;
    if (item.Kind != "click" || item.HoldMs != 0 || !slot.Pressed || f == null ||
        f.FirstRenderTime < 0 || Now.Ms >= f.FirstRenderAt + 24) return false;
    ClearReleaseTail(slot);
    slot.ReleaseDeadline = f.FirstRenderAt + 24;
    EventHandler h = null;
    h = delegate(object sender, EventArgs e) {
      if (!ReferenceEquals(slot.ReleaseAtFrame,h) || slot.RequestId != item.Id) return;
      var r = e as RenderingEventArgs;
      bool live = !item.CancelRequested && !item.FeedbackCancelled && !w.Hidden && slot.Animate && Now.Ms < slot.ReleaseDeadline;
      if (!live) { FinishReleaseTail(w, slot, false); return; }
      if (r == null || r.RenderingTime.Ticks == f.FirstRenderTime) return;
      // Rendering runs before WPF draws. Preserve the brush through this pass.
      // A replacement gesture invalidates h even when it reuses the same slot.
      CompositionTarget.Rendering -= h;
      ui.BeginInvoke(DispatcherPriority.Render, new Action(delegate {
        if (!ReferenceEquals(slot.ReleaseAtFrame, h) || slot.RequestId != item.Id) return;
        FinishReleaseTail(w, slot, !item.CancelRequested && !item.FeedbackCancelled &&
          Live(w, slot) && Now.Ms < slot.ReleaseDeadline);
      }));
    };
    slot.ReleaseAtFrame = h; slot.ReleaseOwner = item;
    CompositionTarget.Rendering += h;
    return true;
  }

  static void EndFrame(Slot slot, bool reached) {
    PointerFrame f = slot.Frame;
    if (f == null) return;
    if (reached && f.Press) slot.LastConfirmedPress = Now.Ms;
    slot.Frame = null;
    if (f.Handler != null) { CompositionTarget.Rendering -= f.Handler; f.Handler = null; }
    if (f.AfterCycle != null && f.AfterCycle.Status == DispatcherOperationStatus.Pending) f.AfterCycle.Abort();
    f.AfterCycle = null;
    f.Ready.TrySetResult(reached);
  }

  static void DropUnseen(Slot slot) {
    PointerFrame f = slot.Frame;
    if (f == null) return;
    slot.X = f.RestX; slot.Y = f.RestY; slot.Moving = false; slot.DragOwner = null;
    slot.Pressed = slot.PressAnim = slot.TetherOn = slot.PendingPulse = false;
    slot.Scale = 1; slot.Schedule.Clear();
    if (slot.FillPath != null) slot.FillPath.Fill = slot.Colors.Fill;
    EndFrame(slot, false);
  }

  bool FindPointer(WorkItem item, out OverlayWindow w, out Slot slot) {
    slot = null;
    return windows.TryGetValue(item.Pointer.Hwnd, out w) && !w.Disposed &&
      w.Slots.TryGetValue("p:" + item.Pointer.PointerId, out slot) && slot.RequestId == item.Id;
  }

  static bool MatchingFrame(Slot slot, PointerFrame f) {
    return !slot.AwaitingFrame && !slot.Moving && slot.X==f.X && slot.Y==f.Y &&
      (!f.Press || (slot.Pressed && slot.FillPath.Fill==slot.Colors.FillPressed));
  }

  // A render may beat the timer to the target. Only this pointer is due.
  // Explicit motions schedule at most one leading press; native phases own
  // everything after it. Do not advance sibling slots or repaint their ripples.
  void Arrive(OverlayWindow w, Slot slot, double now) {
    if (slot.Schedule.Count != 0) {
      PendingAction a = slot.Schedule[0];
      if (now < a.DueMs) return;
      slot.Schedule.RemoveAt(0);
      a.Fn();
    }
    if (slot.Moving) {
      slot.X = slot.TargetX; slot.Y = slot.TargetY; slot.Moving = false;
    }
    RefreshScale(w);
    ApplyVisual(w, slot, now, w.DpiScale > 0.2 ? w.DpiScale : 1.0);
    if (slot.AwaitingFrame) {
      slot.AwaitingFrame = false;
      slot.VisibleUntilMs = now + 350;
    }
  }

  public void WatchFrame(WorkItem item) {
    OverlayWindow w; Slot slot; PointerFrame f = item.Frame;
    if (!FindPointer(item, out w, out slot)) { f.Ready.TrySetResult(false); return; }
    slot.Frame = f;
    if (w.Hidden || !slot.Animate || f.Expired) { DropUnseen(slot); return; }
    f.Handler = delegate(object sender, EventArgs e) {
      if (!ReferenceEquals(slot.Frame, f) || slot.RequestId != item.Id) return;
      if (item.CancelRequested || item.FeedbackCancelled || f.Expired || w.Hidden || !Live(w,slot)) { DropUnseen(slot); return; }
      if (f.AfterCycle != null) return;
      // Draw intermediate travel even on displays faster than the 15 ms timer.
      if (!slot.Moving && !slot.Pressed && f.Press && slot.Schedule.Count != 0 &&
          slot.Schedule[0].DueMs <= Now.Ms) {
        Arrive(w, slot, Now.Ms);
      } else if (slot.Moving) {
        double tick = Now.Ms;
        double t = (tick - slot.MoveStartMs) / slot.MoveDurMs;
        if (t >= 1) {
          Arrive(w, slot, tick);
        } else if (t > 0 && tick - slot.LastTravelPaint >= 4) {
          slot.LastTravelPaint = tick;
          InterpolateTravel(slot, t);
          ApplyVisual(w, slot, tick, w.DpiScale > 0.2 ? w.DpiScale : 1.0);
        }
      }
      if (!MatchingFrame(slot,f)) return;
      var r = e as RenderingEventArgs;
      var stamp = r == null ? -1 : r.RenderingTime.Ticks;
      var now = Now.Ms;
      // Finish the current Dispatcher render operation first, not an extra refresh.
      f.AfterCycle = ui.BeginInvoke(DispatcherPriority.Render, new Action(delegate {
        f.AfterCycle = null;
        if (!ReferenceEquals(slot.Frame,f) || slot.RequestId != item.Id) return;
        if (item.CancelRequested || item.FeedbackCancelled || f.Expired || w.Hidden || !Live(w,slot)) { DropUnseen(slot); return; }
        if (!MatchingFrame(slot,f)) return;
        f.FirstRenderTime = stamp; f.FirstRenderAt = now;
        if (f.Ready.TrySetResult(true)) EndFrame(slot, true);
        else DropUnseen(slot);
      }));
    };
    CompositionTarget.Rendering += f.Handler;
  }

  public void ExpireFrame(WorkItem item) {
    OverlayWindow w; Slot slot;
    if (FindPointer(item, out w, out slot) && slot.Frame == item.Frame) DropUnseen(slot);
  }

  public void PointerPhase(WorkItem item, int phase, double postedAt) {
    OverlayWindow w; Slot slot;
    if (!FindPointer(item, out w, out slot)) return;
    bool visible = Now.Ms - postedAt < PointerFrame.BudgetMs && slot.Animate && !w.Hidden && !item.FeedbackCancelled && !item.CancelRequested;
    if (visible) StartActiveAnim();
    if (phase == 1) { ClearReleaseTail(slot); if (visible) DoPress(w, slot, true); return; } // actual second button-down
    if (phase == 2) {
      if (visible) { slot.TetherOn = true; slot.TetherX = slot.X; slot.TetherY = slot.Y; slot.DragOwner = item; }
      return;
    }
    // A delivered button-up retires the down state even while a window is hidden.
    // Reappearing later must never replay a completed drag, press or release.
    if (item.Kind == "drag" || slot.DragOwner != null) { slot.X = item.ToX; slot.Y = item.ToY; }
    slot.DragOwner = null; slot.TetherOn = false;
    if (visible) { if (!KeepPressedFrame(w,slot,item)) DoRelease(w, slot); }
    else {
      ClearReleaseTail(slot);
      slot.Pressed = slot.PressAnim = slot.PendingPulse = false; slot.Scale = 1; slot.Schedule.Clear();
      if (slot.FillPath != null) slot.FillPath.Fill = slot.Colors.Fill;
    }
  }

  // A failed/cancelled input must not keep playing a pre-scheduled gesture.
  // A late cleanup from an older request must not remove the next gesture's slot.
  public void CancelGesture(string pointerId, long requestId) {
    string key = "p:" + pointerId;
    var copy = new List<OverlayWindow>(windows.Values);
    foreach (OverlayWindow w in copy) {
      Slot slot;
      if (!w.Disposed && w.Slots.TryGetValue(key, out slot) && slot.RequestId == requestId)
        RemoveSlot(w, slot);
    }
  }

  public void DisableMotion() {
    double now = Now.Ms;
    foreach (OverlayWindow w in windows.Values) {
      foreach (RippleFx fx in w.Ripples) w.RippleLayer.Children.Remove(fx.Shape);
      w.Ripples.Clear();
      foreach (Slot slot in w.Slots.Values) {
        ClearReleaseTail(slot); DropUnseen(slot); slot.DragOwner = null;
        slot.Animate = false; slot.PendingPulse = false; slot.Schedule.Clear(); slot.Moving = false;
        slot.PressAnim = false; slot.Pressed = false; slot.TetherOn = false; slot.Scale = 1.0;
        if (slot.FillPath != null && slot.Colors != null) slot.FillPath.Fill = slot.Colors.Fill;
        ApplyVisual(w, slot, now, w.DpiScale > 0.2 ? w.DpiScale : 1.0);
      }
    }
    StopAnim();
  }

  public void Settle(string slotId) {
    if (string.IsNullOrEmpty(slotId)) return;
    string key = "o:" + slotId;
    foreach (OverlayWindow w in windows.Values) {
      Slot slot;
      if (w.Slots.TryGetValue(key, out slot)) { slot.SettleAtMs = Now.Ms; return; }
    }
  }

  public void ClearCue(string slotId, bool? graceful) {
    if (string.IsNullOrEmpty(slotId)) return;
    string key = "o:" + slotId;
    var copy = new List<OverlayWindow>(windows.Values);
    foreach (OverlayWindow w in copy) {
      if (w.Disposed) continue;
      Slot slot;
      if (w.Slots.TryGetValue(key, out slot)) {
        if (graceful == true) { slot.ReleaseRequested = true; if (slot.Animate) StartActiveAnim(); }
        else if (!graceful.HasValue && slot.Animate) StartFade(slot, Now.Ms); // protocol 1
        else RemoveSlot(w, slot);
        return;
      }
    }
  }

  public void RemovePointer(string pointerId, bool graceful) {
    if (string.IsNullOrEmpty(pointerId)) return;
    string key = "p:" + pointerId;
    var copy = new List<OverlayWindow>(windows.Values);
    foreach (OverlayWindow w in copy) {
      if (w.Disposed) continue;
      Slot slot;
      if (w.Slots.TryGetValue(key, out slot)) {
        if (graceful) { slot.ReleaseRequested = true; if (slot.Animate) StartActiveAnim(); } else RemoveSlot(w, slot);
      }
    }
  }

  public void ClearAll() {
    hasPointers = false;
    Reserve(false);
    var copy = new List<OverlayWindow>(windows.Values);
    foreach (OverlayWindow w in copy) DisposeWindow(w);
    windows.Clear();
    try { tracker.Stop(); } catch { }
    StopAnim();
  }

  // ---- per-frame update --------------------------------------------------
  static void InterpolateTravel(Slot slot, double t) {
    double e = EaseBezier(t);
    slot.X = slot.FromX + (slot.TargetX - slot.FromX) * e;
    slot.Y = slot.FromY + (slot.TargetY - slot.FromY) * e;
  }

  void UpdateWindow(OverlayWindow w, double now) {
    RefreshScale(w);
    double s = w.DpiScale > 0.2 ? w.DpiScale : 1.0;
    tickSlots.Clear();
    tickSlots.AddRange(w.Slots.Values);
    try {
      foreach (Slot slot in tickSlots) {
        if (slot.Removed || w.Disposed) break;

      WorkItem release = slot.ReleaseOwner;
      if (release != null && (release.CancelRequested || release.FeedbackCancelled || !slot.Animate || w.Hidden || now >= slot.ReleaseDeadline))
        FinishReleaseTail(w,slot,false);
      if (slot.Frame != null && (slot.Frame.Expired || w.Hidden)) DropUnseen(slot);
      if (slot.DragOwner != null) {
        long xy = Interlocked.Read(ref slot.DragOwner.DragPoint);
        slot.X = (int)(xy >> 32); slot.Y = (int)xy;
      }
      // 到点的动画/手势动作（Press/Release/波纹/拖拽开始）
      int guard = 0;
      for (int i = 0; i < slot.Schedule.Count && guard < 64; ) {
        if (now >= slot.Schedule[i].DueMs) {
          PendingAction a = slot.Schedule[i];
          slot.Schedule.RemoveAt(i);
          try { a.Fn(); } catch { }
          guard++;
          if (slot.Removed || w.Disposed) break;
        } else i++;
      }
      if (slot.Removed || w.Disposed) continue;

      if (slot.Moving) {
        double t = (now - slot.MoveStartMs) / slot.MoveDurMs;
        if (t >= 1.0) { slot.X = slot.TargetX; slot.Y = slot.TargetY; slot.Moving = false; }
        else if (t > 0.0) InterpolateTravel(slot, t);
      }
      if (slot.PressAnim) {
        double t = (now - slot.PressStartMs) / slot.PressDurMs;
        if (t >= 1.0) { slot.Scale = slot.PressTo; slot.PressAnim = false; }
        else if (t > 0.0) slot.Scale = slot.PressFrom + (slot.PressTo - slot.PressFrom) * EaseOutCubic(t);
      }

      // Only a confirmed leading frame may leave a decorative ripple behind.
      if (slot.Frame == null && slot.PendingPulse && now >= slot.PulseDueMs && now >= slot.NextPulseMs) {
        slot.PendingPulse = false;
        SpawnRipple(w, slot, false, slot.PulseX, slot.PulseY);
        slot.NextPulseMs = now + 65;
      }
      if (!slot.Fading) {
        bool due = slot.ReleaseRequested;
        if (slot.IsPointer) { if (now - slot.LastTouchMs >= DwellMs) due = true; }
        else if (slot.SettleAtMs >= 0.0 && now - slot.SettleAtMs >= DwellMs) due = true;
        if (due && (w.Hidden || (!slot.AwaitingFrame && now >= slot.VisibleUntilMs && !slot.Moving && !slot.PressAnim &&
            !slot.PendingPulse && !slot.TetherOn && slot.Schedule.Count == 0))) {
          if (w.Hidden || !slot.Animate) { RemoveSlot(w, slot); continue; }
          StartFade(slot, now);
        }
      }
      if (slot.Fading) {
        double t = (now - slot.FadeStartMs) / slot.FadeDurMs;
        if (t >= 1.0) {
          if (slot.RemoveOnFadeEnd) { RemoveSlot(w, slot); continue; }
          t = 1.0;
        }
        slot.Opacity = slot.FadeFrom * (1.0 - t);
      } else slot.Opacity = 1.0;

      ApplyVisual(w, slot, now, s);
      if (slot.AwaitingFrame && !w.Hidden) {
        slot.AwaitingFrame = false;
        // Cold WPF creation and first ripple layout can consume part of the timer tick.
        slot.VisibleUntilMs = Now.Ms + 350;
      }
      }
    } finally {
      tickSlots.Clear();
    }
    if (w.Disposed) return;

    for (int i = w.Ripples.Count - 1; i >= 0; i--) {
      RippleFx fx = w.Ripples[i];
      double t = (now - fx.StartMs) / 680.0;
      if (t >= 1.0) {
        w.RippleLayer.Children.Remove(fx.Shape);
        w.Ripples.RemoveAt(i);
        continue;
      }
      if (t < 0.0) t = 0.0;
      double e = EaseOutCubic(t);
      double sc = 0.15 + (fx.MaxScale - 0.15) * e;
      fx.Transform.ScaleX = sc; fx.Transform.ScaleY = sc;
      fx.Shape.Opacity = 0.8 * (1.0 - t);
    }
  }

  void ApplyVisual(OverlayWindow w, Slot slot, double now, double s) {
    double dx = slot.X / s, dy = slot.Y / s;
    // Cache the rendered DIP values so DPI changes still force positioning.
    if (slot.PaintedX != dx || slot.PaintedY != dy) {
      Canvas.SetLeft(slot.ArrowRoot, dx - 7.0);
      Canvas.SetTop(slot.ArrowRoot, dy - 7.0);
      Canvas.SetLeft(slot.AuraRoot, dx - 38.0);
      Canvas.SetTop(slot.AuraRoot, dy - 38.0);
      slot.PaintedX = dx; slot.PaintedY = dy;
    }
    if (slot.PaintedOpacity != slot.Opacity) {
      slot.ArrowRoot.Opacity = slot.Opacity;
      slot.AuraRoot.Opacity = 0.415 * slot.Opacity;
      slot.PaintedOpacity = slot.Opacity;
    }
    if (slot.PaintedScale != slot.Scale) {
      slot.PressTransform.ScaleX = slot.Scale;
      slot.PressTransform.ScaleY = slot.Scale;
      slot.PaintedScale = slot.Scale;
    }
    // Avoid invalidating an otherwise idle layered HWND every animation tick.
    // Only the slow breathing scale is sampled less often, never position or press.
    bool idle = now - slot.LastTouchMs > 700 && !slot.Moving && !slot.PressAnim && !slot.Fading;
    if (!slot.Animate || slot.AwaitingFrame || now - slot.LastAuraPaint >= (idle ? 70 : 40)) {
      slot.LastAuraPaint = now;
      double phase = (now - slot.AppearMs) / 2730.0;
      phase = phase - Math.Floor(phase / 2.0) * 2.0;
      if (phase > 1.0) phase = 2.0 - phase;
      double breath = slot.Animate ? 0.965 + 0.07 * phase : 1.0;
      slot.AuraTransform.ScaleX = breath; slot.AuraTransform.ScaleY = breath;
    }
    if (slot.TetherOn) {
      slot.TetherLine.Visibility = Visibility.Visible;
      slot.TetherLine.X1 = slot.TetherX / s; slot.TetherLine.Y1 = slot.TetherY / s;
      slot.TetherLine.X2 = dx; slot.TetherLine.Y2 = dy;
      slot.TetherLine.Opacity = 0.72 * slot.Opacity;
    } else if (slot.TetherLine.Visibility != Visibility.Collapsed) {
      slot.TetherLine.Visibility = Visibility.Collapsed;
    }
  }
}

// ---------------------------------------------------------------------------
// PointerHost：协议处理 + 输入队列 + 生命周期
// ---------------------------------------------------------------------------
class PointerHost {
  readonly Dispatcher ui;
  readonly OverlayManager overlay;
  readonly object gate = new object();
  readonly Dictionary<string, PointerState> pointers = new Dictionary<string, PointerState>();
  readonly Dictionary<long, WindowQueue> queues = new Dictionary<long, WindowQueue>();
  readonly Dictionary<long, WorkItem> requests = new Dictionary<long, WorkItem>();
  readonly Dictionary<string, Cohort> cohorts = new Dictionary<string, Cohort>();
  readonly HashSet<Cohort> activeCohorts = new HashSet<Cohort>();
  readonly HashSet<string> retiredCohorts = new HashSet<string>();
  readonly Queue<string> retiredOrder = new Queue<string>();
  bool ready;
  volatile bool overlayMotionEnabled = true;
  bool shuttingDown;
  bool exiting;

  public PointerHost(Dispatcher ui, string visualBorderExe = null) {
    this.ui = ui;
    this.overlay = new OverlayManager(ui, visualBorderExe);
  }

  // ---- stdio -------------------------------------------------------------
  // Queue one reusable surface while the reader parses hello. No input waits
  // for a warm-up acknowledgement, and the usual expiry/reservation rules apply.
  public void PrimeOverlay() { overlay.Warm(); }
  public void StartReader(StreamReader reader) {
    var t = new Thread(delegate() {
      try {
        string line;
        while ((line = reader.ReadLine()) != null) {
          if (line.Trim().Length == 0) continue;
          ProcessLine(line);
        }
      } catch (Exception ex) {
        try { Console.Error.WriteLine("pointerhost stdin error: " + ex.Message); } catch { }
      }
      OnStdinClosed();
    });
    t.IsBackground = true;
    t.Name = "pointerhost-stdin";
    t.Start();
  }

  void ProcessLine(string line) {
    Dictionary<string, object> req;
    try { req = Wire.ParseObject(line); }
    catch (Exception ex) { SendError(0, "INVALID_ARGUMENT", "JSON 解析失败: " + ex.Message); return; }
    long id = 0;
    object idObj;
    if (req.TryGetValue("id", out idObj)) {
      int idi;
      if (idObj is int) id = (int)idObj;
      else if (idObj is long) id = (long)idObj;
      else if (TryIntVal(idObj, out idi)) id = idi;
    }
    object opObj;
    if (!req.TryGetValue("op", out opObj) || !(opObj is string)) { SendError(id, "INVALID_ARGUMENT", "缺少 op"); return; }
    string op = (string)opObj;
    try { Dispatch(id, op, req); }
    catch (Exception ex) { SendError(id, "INTERNAL_ERROR", ex.GetType().Name + ": " + ex.Message); }
  }

  // ---- response helpers --------------------------------------------------
  static void WriteBody(long id, Dictionary<string, object> body) {
    var res = new Dictionary<string, object>();
    res["id"] = id;
    foreach (KeyValuePair<string, object> kv in body) res[kv.Key] = kv.Value;
    Wire.WriteLine(Wire.Serialize(res));
  }
  static void SendOk(long id) {
    var b = new Dictionary<string, object>(); b["ok"] = true; WriteBody(id, b);
  }
  static void SendOk(long id, Dictionary<string, object> extra) {
    var b = new Dictionary<string, object>(); b["ok"] = true;
    if (extra != null) foreach (KeyValuePair<string, object> kv in extra) b[kv.Key] = kv.Value;
    WriteBody(id, b);
  }
  static void SendError(long id, string code, string message) {
    var b = new Dictionary<string, object>();
    b["ok"] = false; b["code"] = code; b["message"] = message;
    WriteBody(id, b);
  }
  static Dictionary<string, object> ErrorBody(string code, string message) {
    var b = new Dictionary<string, object>();
    b["ok"] = false; b["code"] = code; b["message"] = message;
    return b;
  }
  static void RespondItem(WorkItem item, Dictionary<string, object> body) {
    if (item.TryBeginRespond()) WriteBody(item.Id, body);
  }
  void SendOkWith(long id, params object[] kv) {
    var b = new Dictionary<string, object>(); b["ok"] = true;
    for (int i = 0; i + 1 < kv.Length; i += 2) b[(string)kv[i]] = kv[i + 1];
    WriteBody(id, b);
  }

  // ---- small parsing helpers ---------------------------------------------
  static string Str(Dictionary<string, object> d, string key) {
    object v;
    if (d.TryGetValue(key, out v) && v is string) return (string)v;
    return null;
  }
  static bool TryNum(object v, out double d) {
    d = 0.0;
    if (v is int) { d = (int)v; return true; }
    if (v is long) { d = (long)v; return true; }
    if (v is double) { d = (double)v; return true; }
    if (v is decimal) { d = (double)(decimal)v; return true; }
    if (v is float) { d = (double)(float)v; return true; }
    return false;
  }
  static bool TryIntVal(object v, out int i) {
    i = 0; double d;
    if (!TryNum(v, out d)) return false;
    if (double.IsNaN(d) || double.IsInfinity(d)) return false;
    if (d != Math.Floor(d)) return false;
    if (d < int.MinValue || d > int.MaxValue) return false;
    i = (int)d; return true;
  }
  static bool TryHwnd(object v, out long hwnd) {
    hwnd = 0;
    string s = v as string;
    if (s != null) return long.TryParse(s.Trim(), NumberStyles.Integer, CultureInfo.InvariantCulture, out hwnd);
    double d;
    if (TryNum(v, out d) && !double.IsNaN(d) && !double.IsInfinity(d) && d == Math.Floor(d) && d > 0 && d < 9.0e18) {
      hwnd = (long)d; return true;
    }
    return false;
  }
  static bool ReqInt(Dictionary<string, object> d, string key, out int val) {
    val = 0; object v;
    if (!d.TryGetValue(key, out v)) return false;
    return TryIntVal(v, out val);
  }
  static bool ReqHwnd(Dictionary<string, object> d, string key, out long hwnd) {
    hwnd = 0; object v;
    if (!d.TryGetValue(key, out v)) return false;
    return TryHwnd(v, out hwnd);
  }
  static bool ValidButton(string b, out uint downMsg, out uint upMsg, out uint dblMsg, out int mk) {
    downMsg = upMsg = dblMsg = 0; mk = 0;
    if (b == "left") { downMsg = Native.WM_LBUTTONDOWN; upMsg = Native.WM_LBUTTONUP; dblMsg = Native.WM_LBUTTONDBLCLK; mk = Native.MK_LBUTTON; return true; }
    if (b == "right") { downMsg = Native.WM_RBUTTONDOWN; upMsg = Native.WM_RBUTTONUP; dblMsg = Native.WM_RBUTTONDBLCLK; mk = Native.MK_RBUTTON; return true; }
    if (b == "middle") { downMsg = Native.WM_MBUTTONDOWN; upMsg = Native.WM_MBUTTONUP; dblMsg = Native.WM_MBUTTONDBLCLK; mk = Native.MK_MBUTTON; return true; }
    return false;
  }

  static bool ParseModifiers(Dictionary<string, object> req, out int mask) {
    mask = 0;
    object v;
    if (!req.TryGetValue("modifiers", out v) || v == null) return true;
    var items = v as System.Collections.IEnumerable;
    if (items == null || v is string) return false;
    foreach (object item in items) {
      string s = item as string;
      if (s == null) return false;
      string k = s.Trim().ToLowerInvariant();
      if (k == "ctrl") mask |= Native.MK_CONTROL;
      else if (k == "shift") mask |= Native.MK_SHIFT;
      else return false;
    }
    return true;
  }

  // ---- dispatch ----------------------------------------------------------
  void Dispatch(long id, string op, Dictionary<string, object> req) {
    if (op == "hello") { HandleHello(id, req); return; }
    if (op == "shutdown") { HandleShutdown(id); return; }
    if (op == "clearAll") { HandleClearAll(id, "clearAll"); return; }
    if (shuttingDown) { SendError(id, "NOT_READY", "正在关闭"); return; }
    if (!ready) { SendError(id, "NOT_READY", "尚未 hello 握手"); return; }
    switch (op) {
      case "ping": SendOk(id); break;
      case "pointer.cancel": HandleCancel(id, req); break;
      case "pointer.inspect": HandleInspect(id, req); break;
      case "pointer.create": HandleCreate(id, req); break;
      case "pointer.move": HandleMove(id, req); break;
      case "pointer.click": HandleClick(id, req); break;
      case "pointer.drag": HandleDrag(id, req); break;
      case "pointer.scroll": HandleScroll(id, req); break;
      case "pointer.close": HandleClose(id, req); break;
      case "overlay.reserve": {
        object flag;
        if (!req.TryGetValue("enabled", out flag) || !(flag is bool)) {
          SendError(id, "INVALID_ARGUMENT", "enabled must be boolean"); return;
        }
        overlay.Post(delegate { overlay.Reserve((bool)flag); });
        SendOk(id); break;
      }
      case "overlay.motion": HandleMotion(id, req); break;
      case "overlay.cue": HandleCue(id, req); break;
      case "overlay.settle": HandleSettle(id, req); break;
      case "overlay.clear": HandleOverlayClear(id, req); break;
      default: SendError(id, "UNKNOWN_OP", "未知 op: " + op); break;
    }
  }

  void HandleHello(long id, Dictionary<string, object> req) {
    object pv;
    if (req.TryGetValue("protocol", out pv)) {
      int proto;
      if (!TryIntVal(pv, out proto) || proto != 1) { SendError(id, "INVALID_ARGUMENT", "protocol 必须为 1"); return; }
    }
    lock (gate) ready = true;
    SendOkWith(id, "protocol", 1, "pid", Process.GetCurrentProcess().Id, "scopedCancellation", true, "scroll", true, "modifiers", true, "hoverDwell", true, "parallelBatch", true, "dragModifiers", true, "batchScroll", true, "independentHold", true);
    object warm;
    if (req.TryGetValue("warmOverlay", out warm) && object.Equals(warm, true)) overlay.Post(overlay.Warm);
  }

  PointerState FindPointer(string pid) {
    if (string.IsNullOrEmpty(pid)) return null;
    lock (gate) {
      PointerState p;
      if (pointers.TryGetValue(pid, out p)) return p;
      return null;
    }
  }

  void HandleCreate(long id, Dictionary<string, object> req) {
    string pid = Str(req, "pointerId");
    if (string.IsNullOrEmpty(pid) || pid.Length > 256) { SendError(id, "INVALID_ARGUMENT", "pointerId 必须是非空字符串"); return; }
    long hwndLong;
    if (!ReqHwnd(req, "hwnd", out hwndLong) || hwndLong <= 0) { SendError(id, "INVALID_ARGUMENT", "hwnd 必须是有效的窗口句柄（十进制字符串或数字）"); return; }
    int color;
    if (!ReqInt(req, "colorIndex", out color) || color < 0 || color > 7) { SendError(id, "INVALID_ARGUMENT", "colorIndex 必须是 0–7 的整数"); return; }
    IntPtr h = new IntPtr(hwndLong);
    if (!Native.IsWindow(h)) { SendError(id, "WINDOW_GONE", "窗口不存在或已关闭"); return; }
    int winPid;
    int winThread = Native.GetWindowThreadProcessId(h, out winPid);
    uint winClass = Native.GetClassLong(h, Native.GCW_ATOM);
    if (winPid <= 0 || winThread == 0 || winClass == 0) { SendError(id, "WINDOW_GONE", "无法取得窗口所属进程"); return; }
    IntPtr root = Native.GetAncestor(h, Native.GA_ROOT);
    if (root != IntPtr.Zero && root != h) { SendError(id, "INVALID_ARGUMENT", "hwnd 必须是顶层窗口"); return; }
    if (!Native.IsWindowVisible(h)) { SendError(id, "WINDOW_GONE", "窗口不可见"); return; }
    if (Native.IsIconic(h)) { SendError(id, "WINDOW_MINIMIZED", "窗口已最小化，请先恢复窗口"); return; }
    Native.RECT wr;
    if (!Native.GetWindowRect(h, out wr) || wr.Width <= 0 || wr.Height <= 0) { SendError(id, "WINDOW_GONE", "窗口矩形无效"); return; }
    WindowQueue q;
    lock (gate) {
      if (pointers.ContainsKey(pid)) { SendError(id, "INVALID_ARGUMENT", "pointerId 已存在"); return; }
      if (!queues.TryGetValue(hwndLong, out q)) { q = new WindowQueue(); q.Hwnd = hwndLong; queues[hwndLong] = q; }
      var p = new PointerState();
      p.PointerId = pid; p.Hwnd = hwndLong; p.Pid = winPid; p.ThreadId = winThread; p.ClassAtom = winClass; p.ColorIndex = color; p.Queue = q;
      pointers[pid] = p;
    }
    overlay.Post(delegate { overlay.SetBindings(true); });
    SendOkWith(id, "pid", winPid, "windowTitle", ReadTitle(h));
  }

  static string ReadTitle(IntPtr hwnd) {
    // Bound the title consistently for guard evaluation and execution-time comparison.
    var title = new StringBuilder(513);
    Native.GetWindowText(hwnd, title, title.Capacity);
    return title.ToString();
  }

  void HandleInspect(long id, Dictionary<string, object> req) {
    PointerState p = FindPointer(Str(req, "pointerId"));
    if (p == null) { SendError(id, "POINTER_NOT_FOUND", "指针不存在或已关闭"); return; }
    object mode;
    if (req.TryGetValue("screenGeometry", out mode) && mode is bool && (bool)mode) {
      Native.RECT raw, frame;
      if (!TryScreenGeometry(p, out raw, out frame)) { SendError(id, "WINDOW_CHANGED", "无法核实当前窗口物理坐标"); return; }
      SendOkWith(id, "windowTitle", ReadTitle(new IntPtr(p.Hwnd)), "width", raw.Width, "height", raw.Height,
        "rawRect", RectValues(raw), "frameRect", RectValues(frame));
      return;
    }
    Native.RECT rect; string code, msg;
    if (!ValidateWindow(p, out rect, out code, out msg)) { SendError(id, code, msg); return; }
    SendOkWith(id, "windowTitle", ReadTitle(new IntPtr(p.Hwnd)), "width", rect.Width, "height", rect.Height);
  }

  void HandleCancel(long id, Dictionary<string, object> req) {
    long requestId;
    if (!ReqHwnd(req, "requestId", out requestId) || requestId <= 0) {
      SendError(id, "INVALID_ARGUMENT", "缺少有效 requestId"); return;
    }
    WorkItem item;
    lock (gate) { requests.TryGetValue(requestId, out item); }
    if (item != null) {
      if (item.Cohort != null) CancelCohortFor(item.Pointer, item.Id, "request");
      else CancelQueue(item.Pointer.Queue, item.Pointer, "request", item.Id);
    }
    SendOkWith(id, "found", item != null);
  }

  static void SetGestureOptions(WorkItem item, Dictionary<string, object> req) {
    item.ExpectedTitle = Str(req, "expectedTitle");
    object value;
    if (req.TryGetValue("animate", out value) && value is bool) item.Animate = (bool)value;
  }

  static bool ReadScreenRects(WorkItem item, Dictionary<string, object> req) {
    if (!req.ContainsKey("expectedRawRect") && !req.ContainsKey("expectedFrameRect")) return true;
    item.HasExpectedScreenRects = TryRect(req, "expectedRawRect", out item.ExpectedRawRect) &&
      TryRect(req, "expectedFrameRect", out item.ExpectedFrameRect);
    return item.HasExpectedScreenRects;
  }

  void HandleMove(long id, Dictionary<string, object> req) {
    string pid = Str(req, "pointerId");
    int x, y;
    if (string.IsNullOrEmpty(pid) || !ReqInt(req, "x", out x) || !ReqInt(req, "y", out y)) {
      SendError(id, "INVALID_ARGUMENT", "pointer.move 需要 pointerId 与整数 x、y"); return;
    }
    PointerState p = FindPointer(pid);
    if (p == null) { SendError(id, "POINTER_NOT_FOUND", "pointer 不存在或已关闭"); return; }
    var it = new WorkItem();
    it.Id = id; it.Pointer = p; it.Kind = "move"; it.X = x; it.Y = y;
    if (req.ContainsKey("hoverMs") && (!ReqInt(req, "hoverMs", out it.HoverMs) || it.HoverMs < 1 || it.HoverMs > 5000)) {
      SendError(id, "INVALID_ARGUMENT", "hoverMs 需要 1–5000 的整数"); return;
    }
    if (!ReadScreenRects(it, req)) { SendError(id, "INVALID_ARGUMENT", "屏幕坐标缺少有效的窗口几何"); return; }
    SetGestureOptions(it, req);
    QueueGesture(it, req);
  }

  void HandleClick(long id, Dictionary<string, object> req) {
    string pid = Str(req, "pointerId");
    int x, y;
    if (string.IsNullOrEmpty(pid) || !ReqInt(req, "x", out x) || !ReqInt(req, "y", out y)) {
      SendError(id, "INVALID_ARGUMENT", "pointer.click 需要 pointerId 与整数 x、y"); return;
    }
    string button = Str(req, "button");
    if (button == null) button = "left";
    uint dm, um, dbl; int mk;
    if (!ValidButton(button, out dm, out um, out dbl, out mk)) { SendError(id, "INVALID_ARGUMENT", "button 必须是 left/right/middle"); return; }
    int count = 1, hold = 40;
    object v;
    if (req.TryGetValue("clickCount", out v)) { if (!TryIntVal(v, out count) || (count != 1 && count != 2)) { SendError(id, "INVALID_ARGUMENT", "clickCount 必须是 1 或 2"); return; } }
    if (req.TryGetValue("holdMs", out v)) { if (!TryIntVal(v, out hold) || hold < 0 || hold > 5000) { SendError(id, "INVALID_ARGUMENT", "holdMs 必须是 0–5000 的整数"); return; } }
    int modMask = 0;
    if (!ParseModifiers(req, out modMask)) { SendError(id, "INVALID_ARGUMENT", "modifiers 仅支持 ctrl / shift 字符串数组"); return; }
    PointerState p = FindPointer(pid);
    if (p == null) { SendError(id, "POINTER_NOT_FOUND", "pointer 不存在或已关闭"); return; }
    var it = new WorkItem();
    it.Id = id; it.Pointer = p; it.Kind = "click"; it.X = x; it.Y = y; it.Button = button; it.ClickCount = count; it.HoldMs = hold; it.ModMask = modMask;
    if (!ReadScreenRects(it, req)) {
      SendError(id, "INVALID_ARGUMENT", "屏幕坐标缺少有效的窗口几何"); return;
    }
    SetGestureOptions(it, req);
    QueueGesture(it, req);
  }

  void HandleDrag(long id, Dictionary<string, object> req) {
    string pid = Str(req, "pointerId");
    int fx, fy, tx, ty;
    if (string.IsNullOrEmpty(pid) || !ReqInt(req, "fromX", out fx) || !ReqInt(req, "fromY", out fy) || !ReqInt(req, "toX", out tx) || !ReqInt(req, "toY", out ty)) {
      SendError(id, "INVALID_ARGUMENT", "pointer.drag 需要 pointerId 与整数 fromX/fromY/toX/toY"); return;
    }
    string button = Str(req, "button");
    if (button == null) button = "left";
    uint dm, um, dbl; int mk;
    if (!ValidButton(button, out dm, out um, out dbl, out mk)) { SendError(id, "INVALID_ARGUMENT", "button 必须是 left/right/middle"); return; }
    int dur = 300;
    object v;
    if (req.TryGetValue("durationMs", out v)) { if (!TryIntVal(v, out dur) || dur < 60 || dur > 5000) { SendError(id, "INVALID_ARGUMENT", "durationMs 必须是 60–5000 的整数"); return; } }
    int modMask = 0;
    if (!ParseModifiers(req, out modMask)) { SendError(id, "INVALID_ARGUMENT", "modifiers 仅支持 ctrl / shift 字符串数组"); return; }
    PointerState p = FindPointer(pid);
    if (p == null) { SendError(id, "POINTER_NOT_FOUND", "pointer 不存在或已关闭"); return; }
    var it = new WorkItem();
    it.Id = id; it.Pointer = p; it.Kind = "drag"; it.X = fx; it.Y = fy; it.ToX = tx; it.ToY = ty;
    it.Button = button; it.DurationMs = dur; it.ModMask = modMask;
    SetGestureOptions(it, req);
    Enqueue(it);
  }

  void HandleScroll(long id, Dictionary<string, object> req) {
    string pid = Str(req, "pointerId");
    int x, y;
    if (string.IsNullOrEmpty(pid) || !ReqInt(req, "x", out x) || !ReqInt(req, "y", out y)) {
      SendError(id, "INVALID_ARGUMENT", "pointer.scroll 需要 pointerId 与整数 x、y"); return;
    }
    int dx = 0, dy = 0;
    object v;
    if (req.TryGetValue("deltaLinesX", out v)) {
      if (!TryIntVal(v, out dx) || dx < -10 || dx > 10) { SendError(id, "INVALID_ARGUMENT", "deltaLinesX 必须是 -10..10 的整数"); return; }
    }
    if (req.TryGetValue("deltaLinesY", out v)) {
      if (!TryIntVal(v, out dy) || dy < -10 || dy > 10) { SendError(id, "INVALID_ARGUMENT", "deltaLinesY 必须是 -10..10 的整数"); return; }
    }
    if (dx == 0 && dy == 0) { SendError(id, "INVALID_ARGUMENT", "pointer.scroll 需要至少一个非零的 deltaLinesX 或 deltaLinesY"); return; }
    int modMask = 0;
    if (!ParseModifiers(req, out modMask)) { SendError(id, "INVALID_ARGUMENT", "modifiers 仅支持 ctrl / shift 字符串数组"); return; }
    PointerState p = FindPointer(pid);
    if (p == null) { SendError(id, "POINTER_NOT_FOUND", "pointer 不存在或已关闭"); return; }
    var it = new WorkItem();
    it.Id = id; it.Pointer = p; it.Kind = "scroll"; it.X = x; it.Y = y; it.DeltaLinesX = dx; it.DeltaLinesY = dy; it.ModMask = modMask;
    if (!ReadScreenRects(it, req)) { SendError(id, "INVALID_ARGUMENT", "屏幕坐标缺少有效的窗口几何"); return; }
    SetGestureOptions(it, req);
    QueueGesture(it, req);
  }

  void HandleClose(long id, Dictionary<string, object> req) {
    string pid = Str(req, "pointerId");
    if (string.IsNullOrEmpty(pid)) { SendError(id, "INVALID_ARGUMENT", "pointer.close 需要 pointerId"); return; }
    PointerState p = null;
    bool last;
    lock (gate) {
      if (pointers.TryGetValue(pid, out p)) pointers.Remove(pid);
      last = pointers.Count == 0;
    }
    if (p == null) { SendOk(id); return; } // 幂等
    List<Task> waits = CancelQueue(p.Queue, p, "pointer.close");
    waits.AddRange(CancelCohortFor(p, 0, "pointer.close"));
    object policy;
    bool graceful = req.TryGetValue("graceful", out policy) && object.Equals(policy, true);
    Task uiRemove = UiAsync(delegate {
      if (last) overlay.SetBindings(false);
      overlay.RemovePointer(pid, graceful);
    });
    waits.Add(uiRemove);
    PruneQueue(p.Queue);
    Task.Run(async delegate {
      try { await WaitAllTimeout(waits, 1500).ConfigureAwait(false); } catch { }
      SendOk(id);
    });
  }

  void HandleMotion(long id, Dictionary<string, object> req) {
    object value;
    if (!req.TryGetValue("enabled", out value) || !(value is bool)) {
      SendError(id, "INVALID_ARGUMENT", "enabled 必须为布尔值"); return;
    }
    overlayMotionEnabled = (bool)value;
    if (!overlayMotionEnabled) overlay.Post(delegate { overlay.DisableMotion(); });
    SendOk(id);
  }

  void HandleCue(long id, Dictionary<string, object> req) {
    string slot = Str(req, "slot");
    if (string.IsNullOrEmpty(slot) || slot.Length > 512) { SendError(id, "INVALID_ARGUMENT", "slot 必须是非空字符串"); return; }
    long hwnd;
    if (!ReqHwnd(req, "hwnd", out hwnd) || hwnd <= 0) { SendError(id, "INVALID_ARGUMENT", "hwnd 无效"); return; }
    int color, x, y;
    if (!ReqInt(req, "colorIndex", out color) || color < 0 || color > 7) { SendError(id, "INVALID_ARGUMENT", "colorIndex 必须是 0–7 的整数"); return; }
    if (!ReqInt(req, "x", out x) || !ReqInt(req, "y", out y)) { SendError(id, "INVALID_ARGUMENT", "overlay.cue 需要整数 x、y"); return; }
    object gObj;
    Dictionary<string, object> g = req.TryGetValue("gesture", out gObj) ? gObj as Dictionary<string, object> : null;
    if (g == null) { SendError(id, "INVALID_ARGUMENT", "gesture 必须是对象"); return; }
    string kind = Str(g, "kind");
    if (kind != "move" && kind != "click" && kind != "drag") { SendError(id, "INVALID_ARGUMENT", "gesture.kind 必须是 move/click/drag"); return; }
    int count = 1, hold = 40, toX = 0, toY = 0, dur = 300;
    object v;
    // overlay 只画不发输入：参数越界时钳制而不是拒绝（官方 gesture 的 count 是任意正整数），
    // 这样官方 cua 的指针 cue 永远不会因为一个边界值而整条丢弃。
    if (kind == "click") {
      if (g.TryGetValue("count", out v) && TryIntVal(v, out count)) count = count >= 2 ? 2 : 1;
      else count = 1;
      if (g.TryGetValue("holdMs", out v) && TryIntVal(v, out hold)) hold = Math.Max(0, Math.Min(5000, hold));
      else hold = 40;
    } else if (kind == "drag") {
      if (!g.TryGetValue("toX", out v) || !TryIntVal(v, out toX)) { SendError(id, "INVALID_ARGUMENT", "gesture.toX 必须是整数"); return; }
      if (!g.TryGetValue("toY", out v) || !TryIntVal(v, out toY)) { SendError(id, "INVALID_ARGUMENT", "gesture.toY 必须是整数"); return; }
      if (g.TryGetValue("durationMs", out v) && TryIntVal(v, out dur)) dur = Math.Max(60, Math.Min(5000, dur));
      else dur = 300;
    }
    IntPtr h = new IntPtr(hwnd);
    if (!Native.IsWindow(h)) { SendError(id, "WINDOW_GONE", "窗口不存在或已关闭"); return; }
    bool animate = !(req.TryGetValue("animate", out v) && v is bool) || (bool)v;
    string space = Str(req, "space");
    long child;
    if (!ReqHwnd(req, "child", out child)) child = 0;
    overlay.Post(delegate {
      if (Native.LocateCue(h, space, child, ref x, ref y))
        overlay.Gesture(false, slot, hwnd, color, x, y, kind, count, hold, toX, toY, dur, animate && overlayMotionEnabled);
    });
    SendOk(id);
  }

  void HandleSettle(long id, Dictionary<string, object> req) {
    string slot = Str(req, "slot");
    if (string.IsNullOrEmpty(slot)) { SendError(id, "INVALID_ARGUMENT", "overlay.settle 需要 slot"); return; }
    overlay.Post(delegate { overlay.Settle(slot); });
    SendOk(id);
  }

  void HandleOverlayClear(long id, Dictionary<string, object> req) {
    string slot = Str(req, "slot");
    if (string.IsNullOrEmpty(slot)) { SendError(id, "INVALID_ARGUMENT", "overlay.clear 需要 slot"); return; }
    object policy;
    bool? graceful = req.TryGetValue("graceful", out policy) ? policy as bool? : null;
    overlay.Post(delegate { overlay.ClearCue(slot, graceful); });
    SendOk(id);
  }

  void HandleClearAll(long id, string reason) {
    List<Task> waits = CancelAllAndClear(reason);
    Task.Run(async delegate {
      try { await WaitAllTimeout(waits, 1500).ConfigureAwait(false); } catch { }
      try { await UiAsync(delegate { overlay.ClearAll(); }).ConfigureAwait(false); } catch { }
      SendOk(id);
    });
  }

  void HandleShutdown(long id) {
    if (shuttingDown) { SendError(id, "NOT_READY", "正在关闭"); return; }
    shuttingDown = true;
    List<Task> waits = CancelAllAndClear("shutdown");
    Task.Run(async delegate {
      try { await WaitAllTimeout(waits, 1500).ConfigureAwait(false); } catch { }
      try { await UiAsync(delegate { overlay.ClearAll(); }).ConfigureAwait(false); } catch { }
      SendOk(id);
      BeginExit();
    });
  }

  void QueueGesture(WorkItem it, Dictionary<string, object> req) {
    if (!req.ContainsKey("cohortId") && !req.ContainsKey("cohortSize")) { Enqueue(it); return; }
    // Never downgrade a failed join (including a late arrival or busy HWND) to a standalone write.
    string key = Str(req, "cohortId"); int size;
    if (!string.IsNullOrWhiteSpace(key) && key.Length <= 64 && ReqInt(req, "cohortSize", out size)
        && size >= 2 && size <= 4 && (it.Kind == "move" || it.Kind == "click" || it.Kind == "scroll")
        && it.HoverMs == 0 && !it.HasExpectedScreenRects
        && it.ClickCount == 1 && it.ModMask == 0 && TryJoinCohort(it, key, size)) return;
    RespondItem(it, InputError("PARALLEL_NOT_STARTED", "无法加入并行组，本项未派发", 0, null));
  }

  void SealCohort(Cohort cohort) {
    cohort.Scheduled = true;
    cohorts.Remove(cohort.Id);
    retiredCohorts.Add(cohort.Id);
    retiredOrder.Enqueue(cohort.Id);
    if (retiredOrder.Count > 512) retiredCohorts.Remove(retiredOrder.Dequeue());
  }

  bool TryJoinCohort(WorkItem it, string cohortId, int expected) {
    Cohort cohort; bool scheduled = false, first = false;
    lock (gate) {
      if (retiredCohorts.Contains(cohortId)) return false;
      if (!cohorts.TryGetValue(cohortId, out cohort)) {
        cohort = new Cohort(); cohort.Id = cohortId; cohort.Expected = expected;
      }
      if (cohort.Scheduled || cohort.Expected != expected || cohort.Items.Count >= expected) return false;
      foreach (WorkItem existing in cohort.Items) if (existing.Pointer.Hwnd == it.Pointer.Hwnd) return false;
      WindowQueue q = it.Pointer.Queue;
      lock (q.Lock) {
        if (q.Running || q.Items.Count != 0 || q.CohortPending) return false;
        q.CohortPending = true;
      }
      if (cohort.Items.Count == 0) cohorts[cohortId] = cohort;
      it.Cohort = cohort;
      cohort.Items.Add(it);
      activeCohorts.Add(cohort);
      requests[it.Id] = it;
      if (cohort.Items.Count == expected) {
        SealCohort(cohort);
        scheduled = true;
      } else if (cohort.Items.Count == 1) first = true;
    }
    if (scheduled) Task.Run(async delegate { await RunCohort(cohort).ConfigureAwait(false); });
    else if (first) Task.Run(async delegate {
      await Task.Delay(250).ConfigureAwait(false);
      lock (gate) {
        if (cohort.Scheduled) return;
        SealCohort(cohort);
      }
      foreach (WorkItem pending in cohort.Items)
        RespondItem(pending, InputError(pending.CancelRequested ? "CANCELLED" : "PARALLEL_NOT_STARTED",
          "并行组未到齐，整组未派发", 0, null));
      ReleaseCohort(cohort, cohort.Items);
    });
    return true;
  }

  void ReleaseCohort(Cohort cohort, List<WorkItem> items) {
    List<WindowQueue> starts = new List<WindowQueue>();
    lock (gate) {
      activeCohorts.Remove(cohort);
      foreach (WorkItem it in items) {
        requests.Remove(it.Id);
        WindowQueue q = it.Pointer.Queue;
        lock (q.Lock) {
          q.CohortPending = false;
          if (!q.Running && q.Items.Count != 0) { q.Running = true; starts.Add(q); }
        }
      }
    }
    foreach (WindowQueue q in starts) Task.Run(async delegate { await DrainQueue(q).ConfigureAwait(false); });
    foreach (WorkItem it in items) PruneQueue(it.Pointer.Queue);
    cohort.Done.TrySetResult(null);
  }

  List<Task> CancelCohortFor(PointerState only, long requestId, string reason) {
    List<Cohort> snapshot;
    var itemsByCohort = new Dictionary<Cohort, List<WorkItem>>();
    var waits = new List<Task>();
    lock (gate) {
      snapshot = new List<Cohort>(activeCohorts);
      foreach (Cohort cohort in snapshot) itemsByCohort[cohort] = new List<WorkItem>(cohort.Items);
    }
    foreach (Cohort cohort in snapshot) {
      bool any = false, all = true;
      foreach (WorkItem it in itemsByCohort[cohort]) {
        bool match = (only == null || ReferenceEquals(it.Pointer, only)) && (requestId == 0 || it.Id == requestId);
        if (match) {
          it.CancelRequested = true;
          try { it.Cts.Cancel(); } catch (ObjectDisposedException) { }
          any = true;
          CancelFeedback(it);
        }
        if (!it.CancelRequested) all = false;
      }
      if (any) waits.Add(cohort.Done.Task);
      if (any && all) { try { cohort.Cts.Cancel(); } catch (ObjectDisposedException) { } }
    }
    return waits;
  }

  async Task RunCohort(Cohort cohort) {
    // Sealed groups are immutable. Always release FIFO ownership, even on renderer exceptions.
    List<WorkItem> items = cohort.Items;
    var prepared = new List<CohortPrepared>();
    try {
      await DispatchCohort(cohort, items, prepared).ConfigureAwait(false);
    } catch (Exception ex) {
      foreach (CohortPrepared p in prepared) if (p.Pressed) ReleasePress(p);
      foreach (WorkItem it in items) {
        CancelFeedback(it);
        RespondItem(it, ErrorBody("INTERNAL_ERROR", ex.GetType().Name + ": " + ex.Message));
      }
    } finally { ReleaseCohort(cohort, items); }
  }

  static bool ReleasePress(CohortPrepared p) {
    p.Pressed = false;
    return p.ButtonActivation ? PostButtonState(p.Item.Pointer, p.Target, false)
      : SafeUp(p.Item.Pointer, p.Target, p.UpMsg, p.LP, p.Item.ModMask);
  }

  async Task DispatchCohort(Cohort cohort, List<WorkItem> items, List<CohortPrepared> prepared) {
    WorkItem failedItem = null; string failedCode = null, failedMessage = null;
    foreach (WorkItem it in items) {
      Native.RECT wr; string code = null, msg = null; IntPtr target = IntPtr.Zero, lp = IntPtr.Zero;
      bool ok = ValidateWindow(it.Pointer, out wr, out code, out msg);
      if (ok && it.ExpectedTitle != null && !string.Equals(it.ExpectedTitle, ReadTitle(new IntPtr(it.Pointer.Hwnd)), StringComparison.Ordinal)) {
        ok = false; code = "WINDOW_CHANGED"; msg = "窗口标题已变化，请重新观察后重试";
      }
      if (ok && (it.X < 0 || it.Y < 0 || it.X >= wr.Width || it.Y >= wr.Height)) {
        ok = false; code = "OUT_OF_BOUNDS"; msg = "坐标(" + it.X + "," + it.Y + ")超出窗口 " + wr.Width + "x" + wr.Height;
      }
      if (ok) {
        target = HitChild(new IntPtr(it.Pointer.Hwnd), wr, it.X, it.Y, out lp);
        if (target == IntPtr.Zero) { ok = false; code = "WINDOW_CHANGED"; msg = "无法核实指针的目标客户区"; }
      }
      if (!ok) { failedItem = it; failedCode = code ?? "WINDOW_CHANGED"; failedMessage = msg ?? "窗口状态已变化"; break; }
      CohortPrepared p = new CohortPrepared();
      p.Item = it; p.Wr = wr; p.Target = target; p.LP = lp;
      p.ButtonActivation = UsesButtonActivation(it, target);
      prepared.Add(p);
    }
    bool cancelled = cohort.CancelRequested;
    foreach (WorkItem it in items) if (it.CancelRequested) cancelled = true;
    if (failedItem != null || cancelled) {
      foreach (WorkItem it in items) {
        if (ReferenceEquals(it, failedItem)) RespondItem(it, InputError(failedCode, failedMessage, 0, null));
        else if (it.CancelRequested || cohort.CancelRequested) RespondItem(it, InputError("CANCELLED", "并行手势已取消", 0, null));
        else RespondItem(it, InputError("PARALLEL_NOT_STARTED", "同组另一窗口未通过预检，整组未派发", 0, null));
      }
      return;
    }
    bool animateAny = false;
    foreach (CohortPrepared p in prepared) {
      if (p.Item.Animate && overlayMotionEnabled) {
        PointerFrame f = new PointerFrame();
        f.X = p.Item.X; f.Y = p.Item.Y; f.RestX = p.Item.X; f.RestY = p.Item.Y; f.Press = p.Item.Kind == "click";
        p.Item.Frame = f; animateAny = true;
      } else p.Item.Frame = null;
    }
    overlay.Post(delegate {
      foreach (CohortPrepared p in prepared) {
        WorkItem it = p.Item; PointerFrame f = it.Frame;
        if (it.CancelRequested || cohort.CancelRequested) { if (f != null) f.Ready.TrySetResult(false); continue; }
        try {
          overlay.Gesture(true, it.Pointer.PointerId, it.Pointer.Hwnd, it.Pointer.ColorIndex, it.X, it.Y, it.Kind == "scroll" ? "move" : it.Kind, it.ClickCount, it.HoldMs, 0, 0, 0, f != null, it.Id);
          if (f != null) overlay.WatchFrame(it);
        } catch { if (f != null) f.Ready.TrySetResult(false); }
      }
    });
    if (animateAny) {
      List<Task<bool>> frameTasks = new List<Task<bool>>();
      double maxDeadline = 0;
      foreach (CohortPrepared p in prepared) if (p.Item.Frame != null) {
        frameTasks.Add(p.Item.Frame.Ready.Task);
        if (p.Item.Frame.Deadline > maxDeadline) maxDeadline = p.Item.Frame.Deadline;
      }
      if (frameTasks.Count != 0) {
        Task all = Task.WhenAll(frameTasks);
        Task limit = Task.Delay((int)Math.Max(0, Math.Ceiling(maxDeadline - Now.Ms)));
        await Task.WhenAny(all, limit).ConfigureAwait(false);
        foreach (CohortPrepared p in prepared) if (p.Item.Frame != null && p.Item.Frame.Ready.TrySetResult(false)) {
          WorkItem expired = p.Item;
          overlay.Post(delegate { overlay.ExpireFrame(expired); });
        }
      }
    }
    foreach (WorkItem it in items) if (it.CancelRequested) cancelled = true;
    if (cohort.CancelRequested) cancelled = true;
    if (!cancelled) foreach (CohortPrepared p in prepared) {
      if (!ScreenTargetCurrent(p.Item, p.Wr, p.Target, p.LP)) { failedItem = p.Item; break; }
    }
    if (cancelled || failedItem != null) {
      foreach (WorkItem it in items) {
        if (it.CancelRequested || cohort.CancelRequested) RespondItem(it, InputError("CANCELLED", "并行手势在派发前取消", 0, null));
        else RespondItem(it, InputError(ReferenceEquals(it, failedItem) ? "WINDOW_CHANGED" : "PARALLEL_NOT_STARTED", "并行组已取消或目标已变化，整组未派发", 0, null));
        CancelFeedback(it);
      }
      return;
    }
    foreach (CohortPrepared p in prepared) {
      WorkItem it = p.Item;
      if (it.CancelRequested || cohort.CancelRequested) {
        p.Error = InputError("CANCELLED", "本项已取消", 0, null);
        continue;
      }
      if (!Native.PostMessage(p.Target, Native.WM_MOUSEMOVE, new IntPtr(it.ModMask), p.LP)) {
        p.Error = InputError("POST_FAILED", "PostMessage(WM_MOUSEMOVE) 失败" + PostDebug(p.Target, p.LP), 0, null);
        continue;
      }
      p.Messages = 1;
      if (it.Kind == "move") { it.Pointer.LastScrollX = -1; it.Pointer.LastScrollY = -1; p.Success = true; continue; }
      if (it.Kind == "scroll") {
        IntPtr screenLp = MakeLParam(p.Wr.Left + it.X, p.Wr.Top + it.Y);
        if (it.DeltaLinesY != 0) {
          IntPtr wpY = MakeWheelWParam(it.DeltaLinesY * Native.WHEEL_DELTA, it.ModMask);
          if (!Native.PostMessage(p.Target, Native.WM_MOUSEWHEEL, wpY, screenLp)) {
            p.Error = InputError("POST_FAILED", "PostMessage(WM_MOUSEWHEEL) 失败" + PostDebug(p.Target, screenLp), p.Messages, null);
            continue;
          }
          p.Messages++;
        }
        if (it.DeltaLinesX != 0) {
          IntPtr wpX = MakeWheelWParam(-it.DeltaLinesX * Native.WHEEL_DELTA, it.ModMask);
          if (!Native.PostMessage(p.Target, Native.WM_MOUSEHWHEEL, wpX, screenLp)) {
            p.Error = InputError("POST_FAILED", "PostMessage(WM_MOUSEHWHEEL) 失败" + PostDebug(p.Target, screenLp), p.Messages, null);
            continue;
          }
          p.Messages++;
        }
        it.Pointer.LastScrollX = it.X; it.Pointer.LastScrollY = it.Y; it.Pointer.LastScrollAtMs = Now.Ms;
        p.Success = true;
        continue;
      }
      uint dm, um, dbl; int mk;
      ValidButton(it.Button, out dm, out um, out dbl, out mk);
      p.UpMsg = um;
      if (p.ButtonActivation) {
        if (!PostButtonState(it.Pointer, p.Target, true)) {
          p.Error = InputError("POST_FAILED", "PostMessage(button state) 失败" + PostDebug(p.Target, p.LP), p.Messages, null);
          continue;
        }
        p.Pressed = true;
        continue;
      }
      if (!Native.PostMessage(p.Target, dm, new IntPtr(mk | it.ModMask), p.LP)) {
        p.Error = InputError("POST_FAILED", "PostMessage(button down) 失败" + PostDebug(p.Target, p.LP), p.Messages, null);
        continue;
      }
      p.Pressed = true; p.Messages = 2;
    }
    // Release each pressed lane independently so cancelling or holding one lane never delays another.
    double pressedAt = Now.Ms;
    var releaseTasks = new List<Task>();
    foreach (CohortPrepared p in prepared) {
      if (!p.Pressed) continue;
      CohortPrepared lane = p;
      releaseTasks.Add(Task.Run(async delegate {
        WorkItem it = lane.Item;
        try {
          int wait = (int)Math.Ceiling(pressedAt + it.HoldMs - Now.Ms);
          if (wait > 0 && !it.CancelRequested && !cohort.CancelRequested) {
            using (var linked = CancellationTokenSource.CreateLinkedTokenSource(cohort.Cts.Token, it.Cts.Token)) {
              try { await Task.Delay(wait, linked.Token).ConfigureAwait(false); } catch (OperationCanceledException) { }
            }
          }
          if (it.CancelRequested || cohort.CancelRequested) {
            bool rel = ReleasePress(lane);
            lane.Error = InputError("CANCELLED", "并行手势在按住期间取消", lane.Messages + (rel ? 1 : 0), rel);
            return;
          }
          if (lane.ButtonActivation) {
            lane.Error = FinishButtonClick(it, lane.Wr, lane.Target, lane.LP, lane.Messages);
            lane.Pressed = false;
            if (lane.Error != null) return;
            it.Pointer.LastScrollX = -1; it.Pointer.LastScrollY = -1;
            lane.Messages += 2; lane.Success = true;
            FeedbackPhase(it, 0);
            return;
          }
          if (!Native.PostMessage(lane.Target, lane.UpMsg, new IntPtr(it.ModMask), lane.LP)) {
            bool rel = SafeUp(it.Pointer, lane.Target, lane.UpMsg, lane.LP, it.ModMask);
            lane.Error = InputError("POST_FAILED", "PostMessage(button up) 失败" + PostDebug(lane.Target, lane.LP), lane.Messages + (rel ? 1 : 0), rel);
            lane.Pressed = false; return;
          }
          it.Pointer.LastScrollX = -1; it.Pointer.LastScrollY = -1;
          lane.Messages++; lane.Pressed = false; lane.Success = true;
          FeedbackPhase(it, 0);
        } catch (Exception ex) {
          bool wasPressed = lane.Pressed;
          bool rel = wasPressed && ReleasePress(lane);
          lane.Error = InputError("INTERNAL_ERROR", ex.GetType().Name + ": " + ex.Message, lane.Messages + (rel ? 1 : 0), wasPressed ? (bool?)rel : null);
          lane.Pressed = false;
        }
      }));
    }
    if (releaseTasks.Count > 0) await Task.WhenAll(releaseTasks).ConfigureAwait(false);
    foreach (CohortPrepared p in prepared) {
      if (p.Error != null) { CancelFeedback(p.Item); RespondItem(p.Item, p.Error); continue; }
      if (p.Success) {
        Dictionary<string, object> body = new Dictionary<string, object>();
        body["ok"] = true; body["posted"] = true; body["messages"] = p.Messages; body["x"] = p.Item.X; body["y"] = p.Item.Y;
        RespondItem(p.Item, body);
      } else RespondItem(p.Item, InputError("POST_FAILED", "并行手势未完整投递", p.Messages, null));
    }
  }

  // ---- queue -------------------------------------------------------------
  void Enqueue(WorkItem item) {
    WindowQueue q = item.Pointer.Queue;
    bool start = false;
    lock (gate) requests.Add(item.Id, item);
    lock (q.Lock) {
      q.Items.Enqueue(item);
      if (!q.Running && !q.CohortPending) { q.Running = true; start = true; }
    }
    if (start) Task.Run(async delegate { await DrainQueue(q).ConfigureAwait(false); });
  }

  void PruneQueue(WindowQueue q) {
    // gate -> queue is the sole nested order; never remove an active queue.
    lock (gate) {
      WindowQueue current;
      if (!queues.TryGetValue(q.Hwnd, out current) || !ReferenceEquals(current, q)) return;
      foreach (PointerState p in pointers.Values) if (ReferenceEquals(p.Queue, q)) return;
      lock (q.Lock) { if (!q.Running && !q.CohortPending && q.Items.Count == 0) queues.Remove(q.Hwnd); }
    }
  }

  async Task DrainQueue(WindowQueue q) {
    while (true) {
      WorkItem item = null;
      lock (q.Lock) {
        if (q.Items.Count > 0) { item = q.Items.Dequeue(); q.Current = item; }
        else { q.Running = false; q.Current = null; }
      }
      if (item == null) { PruneQueue(q); return; }
      Dictionary<string, object> res;
      try { res = await ExecuteItem(item).ConfigureAwait(false); }
      catch (Exception ex) { res = ErrorBody("INTERNAL_ERROR", ex.GetType().Name + ": " + ex.Message); }
      object success;
      if (item.CancelRequested || !res.TryGetValue("ok", out success) || !object.Equals(success, true)) CancelFeedback(item);
      lock (q.Lock) { if (ReferenceEquals(q.Current, item)) q.Current = null; }
      lock (gate) requests.Remove(item.Id);
      RespondItem(item, res);
      item.Done.TrySetResult(null);
    }
  }

  // Match by pointer for close, by request ID for individual cancellation, or all for shutdown.
  List<Task> CancelQueue(WindowQueue q, PointerState only, string reason, long requestId = 0) {
    var waits = new List<Task>();
    var cancelledNow = new List<WorkItem>();
    WorkItem toCancel = null;
    lock (q.Lock) {
      int n = q.Items.Count;
      for (int i = 0; i < n; i++) {
        WorkItem it = q.Items.Dequeue();
        if ((only == null || ReferenceEquals(it.Pointer, only)) && (requestId == 0 || it.Id == requestId)) {
          it.CancelRequested = true;
          cancelledNow.Add(it);
        } else q.Items.Enqueue(it);
      }
      WorkItem cur = q.Current;
      if (cur != null && (only == null || ReferenceEquals(cur.Pointer, only)) && (requestId == 0 || cur.Id == requestId)) {
        waits.Add(cur.Done.Task);
        if (!cur.CancelRequested) { cur.CancelRequested = true; toCancel = cur; }
      }
    }
    if (toCancel != null) {
      CancelFeedback(toCancel);
      try { toCancel.Cts.Cancel(); } catch { }
    }
    foreach (WorkItem it in cancelledNow) {
      lock (gate) requests.Remove(it.Id);
      RespondItem(it, ErrorBody("CANCELLED", "操作在排队时被取消（" + reason + "）"));
      it.Done.TrySetResult(null);
    }
    return waits;
  }

  List<Task> CancelAllAndClear(string reason) {
    List<WindowQueue> qs;
    var waits = new List<Task>();
    waits.AddRange(CancelCohortFor(null, 0, reason));
    lock (gate) {
      foreach (Cohort cohort in new List<Cohort>(activeCohorts)) cohort.CancelRequested = true;
      pointers.Clear();
      qs = new List<WindowQueue>(queues.Values);
    }
    foreach (WindowQueue q in qs) {
      waits.AddRange(CancelQueue(q, null, reason));
      PruneQueue(q);
    }
    return waits;
  }

  static async Task WaitAllTimeout(List<Task> waits, int ms) {
    if (waits == null || waits.Count == 0) return;
    Task all = Task.WhenAll(waits.ToArray());
    Task timeout = Task.Delay(ms);
    await Task.WhenAny(all, timeout).ConfigureAwait(false);
  }

  Task UiAsync(Action a) {
    if (ui.CheckAccess()) { a(); return Task.FromResult<object>(null); }
    var tcs = new TaskCompletionSource<object>();
    try {
      if (ui.HasShutdownStarted || ui.HasShutdownFinished) { tcs.TrySetResult(null); return tcs.Task; }
      ui.BeginInvoke(DispatcherPriority.Normal, new Action(delegate {
        try { a(); tcs.TrySetResult(null); } catch (Exception ex) { tcs.TrySetException(ex); }
      }));
    } catch (Exception ex) { tcs.TrySetException(ex); }
    return tcs.Task;
  }

  // ---- input execution ---------------------------------------------------
  static bool ValidateWindow(PointerState p, out Native.RECT wr, out string code, out string message) {
    wr = new Native.RECT();
    IntPtr h = new IntPtr(p.Hwnd);
    if (!Native.IsWindow(h)) { code = "WINDOW_GONE"; message = "窗口已关闭"; return false; }
    int pid;
    Native.GetWindowThreadProcessId(h, out pid);
    if (pid != p.Pid) { code = "WINDOW_GONE"; message = "窗口句柄已被其它进程复用"; return false; }
    if (!Native.IsWindowVisible(h)) { code = "WINDOW_GONE"; message = "窗口不可见"; return false; }
    if (Native.IsIconic(h)) { code = "WINDOW_GONE"; message = "窗口已最小化"; return false; }
    if (!Native.GetWindowRect(h, out wr)) { code = "WINDOW_GONE"; message = "无法读取窗口矩形"; return false; }
    if (wr.Width <= 0 || wr.Height <= 0) { code = "WINDOW_GONE"; message = "窗口尺寸为空"; return false; }
    code = null; message = null;
    return true;
  }

  static IntPtr MakeLParam(int x, int y) {
    int v = ((y & 0xFFFF) << 16) | (x & 0xFFFF);
    return new IntPtr(v);
  }

  static IntPtr MakeWheelWParam(int delta, int keyFlags = 0) {
    return new IntPtr((long)(uint)(((delta & 0xFFFF) << 16) | (keyFlags & 0xFFFF)));
  }

  // WinForms/native push buttons accept ordinary posted mouse messages at the HWND level, but
  // WinForms can keep its internal pressed state empty and never raise Click. BM_CLICK invokes
  // the same button control without system input, foreground activation or focus theft. Restrict
  // it to an unmodified single left click on the exact hit-tested standard button class.
  static bool UsesButtonActivation(WorkItem item, IntPtr target) {
    if (item == null || item.Kind != "click" || item.Button != "left"
        || item.ClickCount != 1 || item.ModMask != 0) return false;
    var name = new StringBuilder(256);
    if (Native.GetClassName(target, name, name.Capacity) <= 0) return false;
    string cls = name.ToString();
    return string.Equals(cls, "Button", StringComparison.OrdinalIgnoreCase)
      || cls.IndexOf(".BUTTON.", StringComparison.OrdinalIgnoreCase) >= 0;
  }

  static bool ReachableTarget(PointerState pointer, IntPtr target) {
    try {
      if (!Native.IsWindow(target) || Native.GetAncestor(target, Native.GA_ROOT) != new IntPtr(pointer.Hwnd)) return false;
      int owner;
      Native.GetWindowThreadProcessId(new IntPtr(pointer.Hwnd), out owner);
      return owner == pointer.Pid;
    } catch { return false; }
  }

  static bool PostButtonState(PointerState pointer, IntPtr target, bool pressed) {
    try {
      return ReachableTarget(pointer, target)
        && Native.PostMessage(target, Native.BM_SETSTATE, new IntPtr(pressed ? 1 : 0), IntPtr.Zero);
    } catch { return false; }
  }

  /// <summary>从绑定的顶层窗口向下命中（ChildWindowFromPointEx，跳过不可见/禁用/透明子窗口）。</summary>
  static IntPtr HitChild(IntPtr top, Native.RECT wr, int x, int y, out IntPtr lparam, bool checkedPoint = false) {
    lparam = IntPtr.Zero;
    Native.POINT screen; screen.X = wr.Left + x; screen.Y = wr.Top + y;
    IntPtr cur = top;
    Native.POINT pt = screen;
    if (!Native.ScreenToClient(cur, ref pt) && checkedPoint) return IntPtr.Zero;
    int depth=0;
    for (; depth < 32; depth++) {
      IntPtr child = Native.ChildWindowFromPointEx(cur, pt, Native.CWP_SKIPINVISIBLE | Native.CWP_SKIPDISABLED | Native.CWP_SKIPTRANSPARENT);
      if (child == IntPtr.Zero || child == cur) break;
      if (Native.GetAncestor(child, Native.GA_ROOT) != top) {
        if (checkedPoint) return IntPtr.Zero;
        break;
      } // never address another top-level window
      cur = child;
      pt = screen;
      if (!Native.ScreenToClient(cur, ref pt) && checkedPoint) return IntPtr.Zero;
    }
    if (checkedPoint) {
      Native.RECT client;
      if (depth==32 || !Native.GetClientRect(cur,out client) || pt.X<client.Left || pt.X>=client.Right || pt.Y<client.Top || pt.Y>=client.Bottom ||
          pt.X<short.MinValue || pt.X>short.MaxValue || pt.Y<short.MinValue || pt.Y>short.MaxValue) return IntPtr.Zero;
    }
    lparam = MakeLParam(pt.X, pt.Y);
    return cur;
  }

  // Only the explicit screenPoint route uses these physical rectangles. No DPI ratio is inferred.
  static bool IsPhysicalDpiContext() {
    try { return Native.AreDpiAwarenessContextsEqual(Native.GetThreadDpiAwarenessContext(), new IntPtr(-4)); }
    catch (EntryPointNotFoundException) { return false; }
  }

  static bool PositiveRect(Native.RECT r) {
    long w=(long)r.Right-r.Left, h=(long)r.Bottom-r.Top;
    return w>0 && w<=int.MaxValue && h>0 && h<=int.MaxValue;
  }

  static int[] RectValues(Native.RECT r) { return new int[] {r.Left,r.Top,r.Right,r.Bottom}; }

  static bool TryRect(Dictionary<string, object> req, string key, out Native.RECT r) {
    r=new Native.RECT();
    object value;
    if (!req.TryGetValue(key,out value)) return false;
    var values=value as System.Collections.IList;
    return values!=null && values.Count==4 &&
      TryIntVal(values[0],out r.Left) && TryIntVal(values[1],out r.Top) &&
      TryIntVal(values[2],out r.Right) && TryIntVal(values[3],out r.Bottom) && PositiveRect(r);
  }

  static bool TryScreenGeometry(PointerState p,out Native.RECT raw,out Native.RECT frame) {
    raw=new Native.RECT(); frame=new Native.RECT();
    string code,message;
    if (!IsPhysicalDpiContext() || !ValidateWindow(p,out raw,out code,out message) || !PositiveRect(raw)) return false;
    IntPtr h=new IntPtr(p.Hwnd);
    int pid;
    if (Native.GetAncestor(h,Native.GA_ROOT)!=h || Native.GetWindowThreadProcessId(h,out pid)!=p.ThreadId ||
        pid!=p.Pid || Native.GetClassLong(h,Native.GCW_ATOM)!=p.ClassAtom) return false;
    Native.RECT second;
    if (Native.DwmGetFrameBounds(h,9,out frame,16)!=0 || !PositiveRect(frame) ||
        !Native.GetWindowRect(h,out second) || !SameRect(raw,second)) return false;
    return true;
  }

  static bool ScreenPointCurrent(WorkItem it, Native.RECT raw) {
    if (!it.HasExpectedScreenRects) return true;
    Native.RECT current,frame;
    if (!TryScreenGeometry(it.Pointer,out current,out frame) || !SameRect(raw,current) ||
        !SameRect(current,it.ExpectedRawRect) || !SameRect(frame,it.ExpectedFrameRect)) return false;
    long gx=(long)raw.Left+it.X, gy=(long)raw.Top+it.Y;
    return gx>=frame.Left && gx<frame.Right && gy>=frame.Top && gy<frame.Bottom;
  }

  static bool ScreenTargetCurrent(WorkItem it, Native.RECT raw, IntPtr target, IntPtr lp) {
    IntPtr root = new IntPtr(it.Pointer.Hwnd);
    if (it.HasExpectedScreenRects) {
      if (!ScreenPointCurrent(it,raw)) return false;
    } else {
      Native.RECT current; string code, message;
      if (!ValidateWindow(it.Pointer, out current, out code, out message) || !SameRect(raw, current)) return false;
    }
    if (!Native.IsWindowEnabled(root) || !Native.IsWindowEnabled(target) ||
        (it.ExpectedTitle != null && !string.Equals(it.ExpectedTitle, ReadTitle(root), StringComparison.Ordinal))) return false;
    IntPtr check;
    return HitChild(root,raw,it.X,it.Y,out check,it.HasExpectedScreenRects)==target && check==lp;
  }

  // The move and visual press have been posted. Only the original live receiver may activate.
  static Dictionary<string, object> FinishButtonClick(WorkItem it, Native.RECT wr, IntPtr target, IntPtr lp, int messages) {
    bool current = ScreenTargetCurrent(it, wr, target, lp) && UsesButtonActivation(it, target);
    bool cancelled = it.CancelRequested;
    bool sent = current && !cancelled && Native.PostMessage(target, Native.BM_CLICK, IntPtr.Zero, IntPtr.Zero);
    bool released = PostButtonState(it.Pointer, target, false);
    if (sent) return null;
    string code = cancelled ? "CANCELLED" : !current ? "WINDOW_CHANGED" : "POST_FAILED";
    return InputError(code, "按钮已取消、目标变化或投递失败，未触发按钮", messages + (released ? 1 : 0), released);
  }

  static string PostDebug(IntPtr target, IntPtr lparam) {
    return " [target=0x" + target.ToInt64().ToString("X") + " lParam=0x" + lparam.ToInt64().ToString("X") + " win32=" + Marshal.GetLastWin32Error() + "]";
  }

  static bool SafeUp(PointerState p, IntPtr target, uint upMsg, IntPtr lparam, int modMask = 0) {
    try {
      if (!Native.IsWindow(target) || Native.GetAncestor(target, Native.GA_ROOT) != new IntPtr(p.Hwnd)) return false;
      int owner;
      Native.GetWindowThreadProcessId(new IntPtr(p.Hwnd), out owner);
      return owner == p.Pid && Native.PostMessage(target, upMsg, new IntPtr(modMask), lparam);
    } catch { return false; }
  }

  static Dictionary<string, object> InputError(string code, string message, int postedCount, bool? releasePosted) {
    var body = ErrorBody(code, message);
    body["posted"] = postedCount > 0;
    body["messages"] = postedCount;
    if (releasePosted.HasValue) body["releasePosted"] = releasePosted.Value;
    return body;
  }

  // Enqueue cancellation feedback on the same helper's UI lane. This is fire-and-forget:
  // cancellation must never wait for a surface, frame or animation.
  void CancelFeedback(WorkItem item) {
    if (item.FeedbackCancelled) return;
    item.FeedbackCancelled = true;
    overlay.Post(delegate { overlay.CancelGesture(item.Pointer.PointerId, item.Id); });
  }

  // No input in the rendering callback: only the original authorized queue posts messages.
  async Task PostGesture(WorkItem item, string kind, int x, int y, int count, int holdMs, int toX, int toY, int durationMs, bool skipWait = false) {
    PointerState pp = item.Pointer;
    PointerFrame f = null;
    if (!skipWait && item.Animate && overlayMotionEnabled) {
      f = new PointerFrame { X=x, Y=y, RestX=kind=="drag"?toX:x, RestY=kind=="drag"?toY:y, Press=kind=="click"||kind=="drag" };
      item.Frame = f;
    }
    overlay.Post(delegate {
      if (item.CancelRequested || item.FeedbackCancelled) { if (f != null) f.Ready.TrySetResult(false); return; }
      try {
        bool live = f != null && !f.Expired && overlayMotionEnabled;
        overlay.Gesture(true, pp.PointerId, pp.Hwnd, pp.ColorIndex, x, y, kind, count, holdMs, toX, toY, durationMs, live, item.Id);
        if (live) overlay.WatchFrame(item);
        else if (f != null) f.Ready.TrySetResult(false);
      } catch { if (f != null) f.Ready.TrySetResult(false); }
    });
    if (f == null) return; // disabled motion never waits even for a busy Dispatcher
    using (var clock = CancellationTokenSource.CreateLinkedTokenSource(item.Cts.Token)) {
      var limit = Task.Delay(Math.Max(0,(int)Math.Ceiling(f.Deadline - Now.Ms)), clock.Token);
      await Task.WhenAny(f.Ready.Task,limit).ConfigureAwait(false);
      if (f.Ready.TrySetResult(false)) overlay.Post(delegate { overlay.ExpireFrame(item); });
      else clock.Cancel();
    }
  }

  void FeedbackPhase(WorkItem item, int phase) {
    if (item.Frame == null || !item.Frame.Ready.Task.Result) return;
    double postedAt = Now.Ms;
    overlay.Post(delegate { overlay.PointerPhase(item, phase, postedAt); });
  }


  async Task<Dictionary<string, object>> ExecuteItem(WorkItem it) {
    Native.RECT wr; string code, msg;
    if (it.CancelRequested) return ErrorBody("CANCELLED", "操作已取消");
    if (!ValidateWindow(it.Pointer, out wr, out code, out msg)) return ErrorBody(code, msg);
    if (it.ExpectedTitle != null && !string.Equals(it.ExpectedTitle, ReadTitle(new IntPtr(it.Pointer.Hwnd)), StringComparison.Ordinal))
      return ErrorBody("WINDOW_CHANGED", "窗口标题已变化，请重新观察后重试");
    if (it.Kind == "move") return await ExecMove(it, wr).ConfigureAwait(false);
    if (it.Kind == "click") return await ExecClick(it, wr).ConfigureAwait(false);
    if (it.Kind == "drag") return await ExecDrag(it, wr).ConfigureAwait(false);
    if (it.Kind == "scroll") return await ExecScroll(it, wr).ConfigureAwait(false);
    return ErrorBody("INTERNAL_ERROR", "未知作业类型 " + it.Kind);
  }

  async Task<Dictionary<string, object>> ExecMove(WorkItem it, Native.RECT wr) {
    if (it.X < 0 || it.Y < 0 || it.X >= wr.Width || it.Y >= wr.Height) {
      return ErrorBody("OUT_OF_BOUNDS", "坐标(" + it.X + "," + it.Y + ")超出窗口 " + wr.Width + "x" + wr.Height);
    }
    if (it.CancelRequested) return ErrorBody("CANCELLED", "操作已取消");
    IntPtr top = new IntPtr(it.Pointer.Hwnd);
    IntPtr lp;
    IntPtr target;
    MouseTarget observed = null;
    if (it.HoverMs > 0 || it.HasExpectedScreenRects) {
      if (CaptureMouseTarget(it, wr, out observed) != null || !CheckedMovePoint(it, observed, out lp))
        return InputError("WINDOW_CHANGED", "无法核实指针的目标客户区", 0, null);
      target = observed.Recipient;
    } else target = HitChild(top, wr, it.X, it.Y, out lp);
    await PostGesture(it, "move", it.X, it.Y, 1, 0, 0, 0, 0).ConfigureAwait(false);
    if (it.CancelRequested) return ErrorBody("CANCELLED", "操作已取消");
    if (observed != null) {
      if (!MovePointStillCurrent(it, observed, lp)) return InputError("WINDOW_CHANGED", "移动前目标位置已变化", 0, null);
      if (it.CancelRequested) return InputError("CANCELLED", "操作已取消", 0, null);
    } else if (!ScreenTargetCurrent(it, wr, target, lp)) {
      return InputError("WINDOW_CHANGED", "移动前目标窗口或控件已变化", 0, null);
    }
    if (!Native.PostMessage(target, Native.WM_MOUSEMOVE, IntPtr.Zero, lp)) return ErrorBody("POST_FAILED", "PostMessage(WM_MOUSEMOVE) 失败" + PostDebug(target, lp));
    it.Pointer.LastScrollX = -1; it.Pointer.LastScrollY = -1;
    if (it.HoverMs > 0) {
      try { await Task.Delay(it.HoverMs, it.Cts.Token).ConfigureAwait(false); }
      catch (OperationCanceledException) { return InputError("CANCELLED", "停留已取消，只投递了移动", 1, null); }
      if (!MovePointStillCurrent(it, observed, lp))
        return InputError("WINDOW_CHANGED", "停留期间目标位置或控件已变化，只投递了移动", 1, null);
      lock (it.Pointer.Queue.Lock) {
        if (it.CancelRequested) return InputError("CANCELLED", "停留已取消，只投递了移动", 1, null);
        if (!Native.PostMessage(target, Native.WM_MOUSEHOVER, IntPtr.Zero, lp))
          return InputError("POST_FAILED", "悬停消息投递失败，只投递了移动" + PostDebug(target, lp), 1, null);
      }
    }
    var body = new Dictionary<string, object>();
    body["ok"] = true; body["posted"] = true; body["messages"] = it.HoverMs > 0 ? 2 : 1; body["x"] = it.X; body["y"] = it.Y;
    if (it.HoverMs > 0) body["hoverPosted"] = true;
    return body;
  }

  static bool CheckedMovePoint(WorkItem item, MouseTarget observed, out IntPtr point) {
    point = IntPtr.Zero;
    return ScreenPointCurrent(item, observed.RootRect) &&
      HitChild(observed.Root, observed.RootRect, item.X, item.Y, out point, true) == observed.Recipient;
  }

  static bool MovePointStillCurrent(WorkItem item, MouseTarget observed, IntPtr point) {
    IntPtr current;
    return MouseTargetChanged(observed, true) == null && CheckedMovePoint(item, observed, out current) && current == point;
  }

  async Task<Dictionary<string, object>> ExecScroll(WorkItem it, Native.RECT wr) {
    if (it.X < 0 || it.Y < 0 || it.X >= wr.Width || it.Y >= wr.Height) {
      return ErrorBody("OUT_OF_BOUNDS", "坐标(" + it.X + "," + it.Y + ")超出窗口 " + wr.Width + "x" + wr.Height);
    }
    if (it.CancelRequested) return ErrorBody("CANCELLED", "操作已取消");
    IntPtr top = new IntPtr(it.Pointer.Hwnd);
    if (!ScreenPointCurrent(it, wr)) return ErrorBody("WINDOW_CHANGED", "屏幕点对应的窗口几何已变化");
    IntPtr clientLp;
    IntPtr target = HitChild(top, wr, it.X, it.Y, out clientLp, it.HasExpectedScreenRects);
    if (target == IntPtr.Zero) return ErrorBody("WINDOW_CHANGED", "无法核实指针的目标客户区");
    IntPtr screenLp = MakeLParam(wr.Left + it.X, wr.Top + it.Y);
    double nowMs = Now.Ms;
    double scrollAgeMs = nowMs - it.Pointer.LastScrollAtMs;
    bool rapidSameSpot = it.Pointer.LastScrollX == it.X && it.Pointer.LastScrollY == it.Y && scrollAgeMs >= 0.0 && scrollAgeMs <= 600.0;
    await PostGesture(it, "move", it.X, it.Y, 1, 0, 0, 0, 0, rapidSameSpot).ConfigureAwait(false);
    int messages = 0;
    if (it.CancelRequested) return ErrorBody("CANCELLED", "操作已取消");
    if (!ScreenTargetCurrent(it, wr, target, clientLp))
      return ErrorBody("WINDOW_CHANGED", "滚动前目标窗口或接收者已变化");
    if (!Native.PostMessage(target, Native.WM_MOUSEMOVE, new IntPtr(it.ModMask), clientLp))
      return ErrorBody("POST_FAILED", "PostMessage(WM_MOUSEMOVE) 失败" + PostDebug(target, clientLp));
    messages++;
    if (it.DeltaLinesY != 0) {
      if (it.CancelRequested) return InputError("CANCELLED", "操作已取消", messages, null);
      IntPtr wpY = MakeWheelWParam(it.DeltaLinesY * Native.WHEEL_DELTA, it.ModMask);
      if (!Native.PostMessage(target, Native.WM_MOUSEWHEEL, wpY, screenLp))
        return InputError("POST_FAILED", "PostMessage(WM_MOUSEWHEEL) 失败" + PostDebug(target, screenLp), messages, null);
      messages++;
    }
    if (it.DeltaLinesX != 0) {
      if (it.CancelRequested) return InputError("CANCELLED", "操作已取消", messages, null);
      // CUA convention: positive deltaLinesX reveals content left; Win32 WM_MOUSEHWHEEL positive tilts right.
      IntPtr wpX = MakeWheelWParam(-it.DeltaLinesX * Native.WHEEL_DELTA, it.ModMask);
      if (!Native.PostMessage(target, Native.WM_MOUSEHWHEEL, wpX, screenLp))
        return InputError("POST_FAILED", "PostMessage(WM_MOUSEHWHEEL) 失败" + PostDebug(target, screenLp), messages, null);
      messages++;
    }
    it.Pointer.LastScrollX = it.X; it.Pointer.LastScrollY = it.Y; it.Pointer.LastScrollAtMs = Now.Ms;
    var body = new Dictionary<string, object>();
    body["ok"] = true; body["posted"] = true; body["messages"] = messages; body["x"] = it.X; body["y"] = it.Y;
    body["deltaLinesX"] = it.DeltaLinesX; body["deltaLinesY"] = it.DeltaLinesY;
    return await Task.FromResult(body).ConfigureAwait(false);
  }

  async Task<Dictionary<string, object>> ExecClick(WorkItem it, Native.RECT wr) {
    if (it.X < 0 || it.Y < 0 || it.X >= wr.Width || it.Y >= wr.Height) {
      return ErrorBody("OUT_OF_BOUNDS", "坐标(" + it.X + "," + it.Y + ")超出窗口 " + wr.Width + "x" + wr.Height);
    }
    if (it.CancelRequested) return ErrorBody("CANCELLED", "操作已取消");
    IntPtr top = new IntPtr(it.Pointer.Hwnd);
    IntPtr lp;
    if (!ScreenPointCurrent(it,wr)) return ErrorBody("WINDOW_CHANGED", "屏幕点对应的窗口几何已变化");
    IntPtr target = HitChild(top, wr, it.X, it.Y, out lp,it.HasExpectedScreenRects);
    if (target==IntPtr.Zero) return ErrorBody("WINDOW_CHANGED", "无法核实屏幕点对应的客户区");
    uint downMsg, upMsg, dblMsg; int mk;
    ValidButton(it.Button, out downMsg, out upMsg, out dblMsg, out mk);
    await PostGesture(it, "click", it.X, it.Y, it.ClickCount, it.HoldMs, 0, 0, 0).ConfigureAwait(false);

    int messages = 0;
    if (it.CancelRequested) return ErrorBody("CANCELLED", "操作已取消");
    if (!ScreenTargetCurrent(it,wr,target,lp)) return ErrorBody("WINDOW_CHANGED", "屏幕点对应的窗口或接收者已变化");
    if (!Native.PostMessage(target, Native.WM_MOUSEMOVE, new IntPtr(it.ModMask), lp)) return ErrorBody("POST_FAILED", "PostMessage(WM_MOUSEMOVE) 失败" + PostDebug(target, lp));
    it.Pointer.LastScrollX = -1; it.Pointer.LastScrollY = -1;
    messages++;
    bool buttonActivation = UsesButtonActivation(it, target);
    if (buttonActivation) {
      if (!PostButtonState(it.Pointer, target, true))
        return InputError("POST_FAILED", "PostMessage(button state) 失败" + PostDebug(target, lp), messages, null);
      try {
        if (it.HoldMs > 0) await Task.Delay(it.HoldMs, it.Cts.Token).ConfigureAwait(false);
        if (it.CancelRequested) throw new OperationCanceledException();
        var error = FinishButtonClick(it, wr, target, lp, messages);
        if (error != null) return error;
        messages += 2;
        FeedbackPhase(it, 0);
        var activated = new Dictionary<string, object>();
        activated["ok"] = true; activated["posted"] = true; activated["messages"] = messages;
        activated["x"] = it.X; activated["y"] = it.Y;
        return activated;
      } catch (Exception ex) {
        bool rel = PostButtonState(it.Pointer, target, false);
        if (ex is OperationCanceledException)
          return InputError("CANCELLED", "操作已取消", messages + (rel ? 1 : 0), rel);
        return InputError("INTERNAL_ERROR", ex.GetType().Name + ": " + ex.Message,
          messages + (rel ? 1 : 0), rel);
      }
    }
    bool pressed = false;
    bool? releasePosted = null;
    try {
      for (int c = 0; c < it.ClickCount; c++) {
        if (c > 0) await Task.Delay(60, it.Cts.Token).ConfigureAwait(false);
        if (it.CancelRequested) throw new OperationCanceledException();
        if (!ScreenTargetCurrent(it,wr,target,lp))
          return InputError("WINDOW_CHANGED", "屏幕点对应的窗口或接收者已变化", messages, releasePosted);
        uint dm = (c == 0) ? downMsg : dblMsg;
        if (!Native.PostMessage(target, dm, new IntPtr(mk | it.ModMask), lp))
          return InputError("POST_FAILED", "PostMessage(button down) 失败" + PostDebug(target, lp), messages, releasePosted);
        pressed = true; messages++;
        if (c > 0) FeedbackPhase(it, 1);
        if (it.HoldMs > 0) await Task.Delay(it.HoldMs, it.Cts.Token).ConfigureAwait(false);
        if (it.CancelRequested) throw new OperationCanceledException();
        if (!Native.PostMessage(target, upMsg, new IntPtr(it.ModMask), lp)) {
          string detail = PostDebug(target, lp);
          releasePosted = SafeUp(it.Pointer, target, upMsg, lp, it.ModMask);
          pressed = false;
          return InputError("POST_FAILED", "PostMessage(button up) 失败" + detail, messages + (releasePosted == true ? 1 : 0), releasePosted);
        }
        pressed = false; releasePosted = true; messages++;
        FeedbackPhase(it, 0);
      }
    } catch (Exception ex) {
      if (pressed) {
        releasePosted = SafeUp(it.Pointer, target, upMsg, lp, it.ModMask);
        if (releasePosted == true) messages++;
      }
      if (ex is OperationCanceledException)
        return InputError("CANCELLED", "操作已取消", messages, releasePosted);
      return InputError("INTERNAL_ERROR", ex.GetType().Name + ": " + ex.Message, messages, releasePosted);
    }
    var body = new Dictionary<string, object>();
    body["ok"] = true; body["posted"] = true; body["messages"] = messages; body["x"] = it.X; body["y"] = it.Y;
    return body;
  }

  // Bind timed gestures to the original HWND, thread, process and window class.
  // A later hit may verify a move target but must never change the recipient.
  sealed class WindowIdentity {
    public IntPtr Hwnd;
    public int ProcessId, ThreadId;
    public uint ClassAtom;

    public static WindowIdentity Read(IntPtr hwnd) {
      if (hwnd == IntPtr.Zero || !Native.IsWindow(hwnd)) return null;
      int pid;
      int thread = Native.GetWindowThreadProcessId(hwnd, out pid);
      uint atom = Native.GetClassLong(hwnd, Native.GCW_ATOM);
      if (pid <= 0 || thread == 0 || atom == 0) return null;
      return new WindowIdentity { Hwnd = hwnd, ProcessId = pid, ThreadId = thread, ClassAtom = atom };
    }

    public bool StillSame() {
      int pid;
      return Native.IsWindow(Hwnd) && Native.GetWindowThreadProcessId(Hwnd, out pid) == ThreadId &&
        pid == ProcessId && Native.GetClassLong(Hwnd, Native.GCW_ATOM) == ClassAtom;
    }
  }

  sealed class MouseTarget {
    public IntPtr Root, Recipient;
    public Native.RECT RootRect, RecipientRect, ClientRect;
    public uint RootDpi, RecipientDpi;
    public Native.POINT ClientOrigin;
    public string Title;
    public readonly List<WindowIdentity> Lineage = new List<WindowIdentity>();
  }

  static bool SameRect(Native.RECT a, Native.RECT b) {
    return a.Left == b.Left && a.Top == b.Top && a.Right == b.Right && a.Bottom == b.Bottom;
  }

  static bool TryScreenPoint(Native.RECT wr, int x, int y, out Native.POINT screen) {
    screen = new Native.POINT();
    long right = (long)wr.Left + x, bottom = (long)wr.Top + y;
    if (right < int.MinValue || right > int.MaxValue || bottom < int.MinValue || bottom > int.MaxValue) return false;
    screen.X = (int)right; screen.Y = (int)bottom;
    return true;
  }

  static bool TryMessageRecipient(IntPtr top, Native.RECT wr, int x, int y, out IntPtr recipient) {
    recipient = top;
    Native.POINT screen;
    if (!TryScreenPoint(wr, x, y, out screen)) return false;
    for (int i = 0; i < 32; i++) {
      Native.POINT pt = screen;
      if (!Native.ScreenToClient(recipient, ref pt)) return false;
      IntPtr child = Native.ChildWindowFromPointEx(recipient, pt, Native.CWP_SKIPINVISIBLE | Native.CWP_SKIPDISABLED | Native.CWP_SKIPTRANSPARENT);
      if (child == IntPtr.Zero || child == recipient) return true;
      if (Native.GetAncestor(child, Native.GA_ROOT) != top ||
          Native.GetAncestor(child, Native.GA_PARENT) != recipient) return false;
      recipient = child;
    }
    return false;
  }

  static bool SameMouseTargetIdentity(MouseTarget state, bool full) {
    if (state.Lineage.Count == 0 || Native.GetAncestor(state.Recipient, Native.GA_ROOT) != state.Root) return false;
    int last = state.Lineage.Count - 1;
    if (!state.Lineage[0].StillSame() || (last != 0 && !state.Lineage[last].StillSame())) return false;
    if (!full) return last == 0 || Native.GetAncestor(state.Recipient, Native.GA_PARENT) == state.Lineage[1].Hwnd;
    for (int i = 0; i < last; i++) {
      if ((i > 0 && !state.Lineage[i].StillSame()) ||
          Native.GetAncestor(state.Lineage[i].Hwnd, Native.GA_PARENT) != state.Lineage[i + 1].Hwnd) return false;
    }
    return true;
  }

  static bool ReadTargetDpi(MouseTarget state, out uint root, out uint target) {
    root = 0; target = 0;
    try {
      root = Native.GetDpiForWindow(state.Root);
      target = state.Root == state.Recipient ? root : Native.GetDpiForWindow(state.Recipient);
      return root > 0 && target > 0;
    } catch (EntryPointNotFoundException) { return false; }
  }

  static string MouseTargetChanged(MouseTarget state, bool full) {
    if (!SameMouseTargetIdentity(state, full)) return "identity";
    if (!Native.IsWindowVisible(state.Root) || Native.IsIconic(state.Root) || !Native.IsWindowEnabled(state.Root) ||
        (state.Recipient != state.Root && (!Native.IsWindowVisible(state.Recipient) || !Native.IsWindowEnabled(state.Recipient)))) return "visibility";
    Native.RECT rootRect, recipRect, clientRect;
    if (!Native.GetWindowRect(state.Root, out rootRect) || !SameRect(rootRect, state.RootRect) ||
        !Native.GetWindowRect(state.Recipient, out recipRect) || !SameRect(recipRect, state.RecipientRect) ||
        !Native.GetClientRect(state.Recipient, out clientRect) || !SameRect(clientRect, state.ClientRect)) return "geometry";
    uint rootDpi, recipDpi;
    if (!ReadTargetDpi(state, out rootDpi, out recipDpi) || rootDpi != state.RootDpi || recipDpi != state.RecipientDpi) return "dpi";
    if (full && !string.Equals(ReadTitle(state.Root), state.Title, StringComparison.Ordinal)) return "title";
    return null;
  }

  static string CaptureMouseTarget(WorkItem it, Native.RECT wr, out MouseTarget state) {
    state = new MouseTarget();
    state.Root = new IntPtr(it.Pointer.Hwnd);
    state.RootRect = wr;
    if (!TryMessageRecipient(state.Root, wr, it.X, it.Y, out state.Recipient)) return "conversion";
    IntPtr cur = state.Recipient;
    for (int i = 0; i < 33; i++) {
      WindowIdentity identity = WindowIdentity.Read(cur);
      if (identity == null || identity.ProcessId != it.Pointer.Pid) return "identity";
      state.Lineage.Add(identity);
      if (cur == state.Root) break;
      cur = Native.GetAncestor(cur, Native.GA_PARENT);
    }
    WindowIdentity root = state.Lineage[state.Lineage.Count - 1];
    if (root.Hwnd != state.Root || root.ProcessId != it.Pointer.Pid ||
        root.ThreadId != it.Pointer.ThreadId || root.ClassAtom != it.Pointer.ClassAtom) return "identity";
    if (!Native.GetWindowRect(state.Recipient, out state.RecipientRect) ||
        !Native.GetClientRect(state.Recipient, out state.ClientRect)) return "geometry";
    if (!ReadTargetDpi(state, out state.RootDpi, out state.RecipientDpi)) return "dpi";
    state.ClientOrigin = new Native.POINT { X = wr.Left, Y = wr.Top };
    if (!Native.ScreenToClient(state.Recipient, ref state.ClientOrigin)) return "conversion";
    state.Title = it.ExpectedTitle ?? ReadTitle(state.Root);
    return MouseTargetChanged(state, true);
  }

  static bool TryDragPoint(MouseTarget state, int x, int y, out IntPtr lp) {
    lp = IntPtr.Zero;
    Native.POINT pt;
    if (!TryScreenPoint(state.RootRect, x, y, out pt) || !Native.ScreenToClient(state.Recipient, ref pt)) return false;
    if (pt.X != (long)state.ClientOrigin.X + x || pt.Y != (long)state.ClientOrigin.Y + y ||
        pt.X < short.MinValue || pt.X > short.MaxValue || pt.Y < short.MinValue || pt.Y > short.MaxValue) return false;
    lp = MakeLParam(pt.X, pt.Y);
    return true;
  }

  static bool ReleaseDrag(MouseTarget state, uint upMsg, IntPtr lastPoint, int modMask) {
    // Cleanup may outlive a caption/rect/DPI change. Never use newly converted coordinates,
    // a stale/reparented HWND, a fallback target, or an UP for a button not posted down.
    try { return SameMouseTargetIdentity(state, true) && Native.PostMessage(state.Recipient, upMsg, new IntPtr(modMask), lastPoint); }
    catch { return false; }
  }

  static Dictionary<string, object> DragError(string code, string reason, string stage, int count,
      MouseTarget state = null, uint upMsg = 0, IntPtr lastPoint = default(IntPtr), int modMask = 0) {
    bool? released = state == null ? (bool?)null : ReleaseDrag(state, upMsg, lastPoint, modMask);
    string message = code == "WINDOW_CHANGED" ? "拖拽期间目标状态已变化，操作已中止，请重新观察后重试"
      : code == "CANCELLED" ? "拖拽已取消"
      : code == "POST_FAILED" ? "拖拽消息投递失败，操作未完成" : "拖拽异常，操作未完成";
    var body = InputError(code, message, count + (released == true ? 1 : 0), released);
    body["partial"] = count > 0;
    body["dragStage"] = stage;
    body["finishReason"] = reason;
    return body;
  }

  async Task<Dictionary<string, object>> ExecDrag(WorkItem it, Native.RECT wr) {
    if (it.X < 0 || it.Y < 0 || it.X >= wr.Width || it.Y >= wr.Height ||
        it.ToX < 0 || it.ToY < 0 || it.ToX >= wr.Width || it.ToY >= wr.Height) {
      return ErrorBody("OUT_OF_BOUNDS", "拖拽起点或终点超出窗口 " + wr.Width + "x" + wr.Height);
    }
    if (it.CancelRequested) return DragError("CANCELLED", "cancelled", "start", 0);
    MouseTarget state;
    string mismatch = CaptureMouseTarget(it, wr, out state);
    if (mismatch != null) return DragError("WINDOW_CHANGED", mismatch, "start", 0);
    IntPtr lp0, lpEnd;
    if (!TryDragPoint(state, it.X, it.Y, out lp0) || !TryDragPoint(state, it.ToX, it.ToY, out lpEnd))
      return DragError("WINDOW_CHANGED", "conversion", "start", 0);
    uint downMsg, upMsg, dblMsg; int mk;
    ValidButton(it.Button, out downMsg, out upMsg, out dblMsg, out mk);

    int messages = 0;
    if (it.CancelRequested) return DragError("CANCELLED", "cancelled", "start", messages);
    await PostGesture(it, "drag", it.X, it.Y, 1, 0, it.ToX, it.ToY, it.DurationMs).ConfigureAwait(false);
    if (it.CancelRequested) return DragError("CANCELLED", "cancelled", "start", messages);
    mismatch = MouseTargetChanged(state, true);
    if (mismatch != null) return DragError("WINDOW_CHANGED", mismatch, "start", messages);
    if (!TryDragPoint(state, it.X, it.Y, out lp0)) return DragError("WINDOW_CHANGED", "conversion", "start", messages);
    if (it.CancelRequested) return DragError("CANCELLED", "cancelled", "start", messages);
    if (!Native.PostMessage(state.Recipient, Native.WM_MOUSEMOVE, new IntPtr(it.ModMask), lp0)) return DragError("POST_FAILED", "post-failed", "start", messages);
    it.Pointer.LastScrollX = -1; it.Pointer.LastScrollY = -1;
    messages++;
    mismatch = MouseTargetChanged(state, true);
    if (mismatch != null) return DragError("WINDOW_CHANGED", mismatch, "start", messages);
    if (!TryDragPoint(state, it.X, it.Y, out lp0)) return DragError("WINDOW_CHANGED", "conversion", "start", messages);
    if (it.CancelRequested) return DragError("CANCELLED", "cancelled", "start", messages);
    if (!Native.PostMessage(state.Recipient, downMsg, new IntPtr(mk | it.ModMask), lp0)) return DragError("POST_FAILED", "post-failed", "start", messages);
    messages++;

    Interlocked.Exchange(ref it.DragPoint, ((long)it.X << 32) | (uint)it.Y);
    FeedbackPhase(it, 2);
    IntPtr lastPoint = lp0;
    string stage = "move";
    try {
      int steps = (int)Math.Ceiling(it.DurationMs / 16.0);
      if (steps < 2) steps = 2; else if (steps > 120) steps = 120;
      Stopwatch sw = Stopwatch.StartNew();
      double nextFull = 0.0;
      for (int s = 1; s <= steps; s++) {
        int x = (s == steps) ? it.ToX : it.X + (int)Math.Round((it.ToX - it.X) * (double)s / steps);
        int y = (s == steps) ? it.ToY : it.Y + (int)Math.Round((it.ToY - it.Y) * (double)s / steps);
        double dueMs = (double)it.DurationMs * s / steps;
        double waitMs = dueMs - sw.Elapsed.TotalMilliseconds;
        if (waitMs >= 1.0) await Task.Delay((int)Math.Round(waitMs), it.Cts.Token).ConfigureAwait(false);
        if (it.CancelRequested) throw new OperationCanceledException();
        // Constant-cost identity, geometry, DPI and checked conversion for every posted move;
        // complete lineage/title checks run at most once every 32ms and on both boundaries.
        double elapsed = sw.Elapsed.TotalMilliseconds;
        bool full = s == steps || elapsed >= nextFull;
        if (full) nextFull = elapsed + 32.0;
        mismatch = MouseTargetChanged(state, full);
        if (mismatch != null) return DragError("WINDOW_CHANGED", mismatch, stage, messages, state, upMsg, lastPoint, it.ModMask);
        IntPtr lp;
        if (!TryDragPoint(state, x, y, out lp)) return DragError("WINDOW_CHANGED", "conversion", stage, messages, state, upMsg, lastPoint, it.ModMask);
        if (it.CancelRequested) throw new OperationCanceledException();
        if (!Native.PostMessage(state.Recipient, Native.WM_MOUSEMOVE, new IntPtr(mk | it.ModMask), lp))
          return DragError("POST_FAILED", "post-failed", stage, messages, state, upMsg, lastPoint, it.ModMask);
        messages++;
        Interlocked.Exchange(ref it.DragPoint, ((long)x << 32) | (uint)y);
        lastPoint = lp;
      }
      stage = "finish";
      mismatch = MouseTargetChanged(state, true);
      if (mismatch != null) return DragError("WINDOW_CHANGED", mismatch, stage, messages, state, upMsg, lastPoint, it.ModMask);
      IntPtr finalPoint;
      if (!TryDragPoint(state, it.ToX, it.ToY, out finalPoint) || finalPoint != lastPoint)
        return DragError("WINDOW_CHANGED", "conversion", stage, messages, state, upMsg, lastPoint, it.ModMask);
      if (it.CancelRequested) throw new OperationCanceledException();
      if (!Native.PostMessage(state.Recipient, upMsg, new IntPtr(it.ModMask), finalPoint))
        return DragError("POST_FAILED", "post-failed", stage, messages, state, upMsg, lastPoint, it.ModMask);
      messages++;
      FeedbackPhase(it, 0);
    } catch (Exception ex) {
      return ex is OperationCanceledException
        ? DragError("CANCELLED", "cancelled", stage, messages, state, upMsg, lastPoint, it.ModMask)
        : DragError("INTERNAL_ERROR", "internal", stage, messages, state, upMsg, lastPoint, it.ModMask);
    }
    var body = new Dictionary<string, object>();
    body["ok"] = true; body["posted"] = true; body["messages"] = messages; body["x"] = it.ToX; body["y"] = it.ToY;
    body["releasePosted"] = true; body["partial"] = false; body["dragStage"] = "complete";
    return body;
  }

  // ---- exit --------------------------------------------------------------
  void OnStdinClosed() {
    if (exiting) return;
    exiting = true;
    try {
      List<Task> waits = CancelAllAndClear("stdin-closed");
      try { WaitAllTimeout(waits, 1500).GetAwaiter().GetResult(); } catch { }
      try { UiAsync(delegate { overlay.ClearAll(); }).GetAwaiter().GetResult(); } catch { }
    } catch { }
    try { ui.BeginInvokeShutdown(DispatcherPriority.Send); } catch { }
    Wire.Flush();
  }

  void BeginExit() {
    exiting = true;
    try { ui.BeginInvokeShutdown(DispatcherPriority.Send); } catch { }
    Task.Run(async delegate {
      await Task.Delay(1200).ConfigureAwait(false);
      try { Wire.Flush(); } catch { }
      Environment.Exit(0);
    });
  }
}

static class Program {
  [STAThread]
  static int Main(string[] args) {
    bool raised = false;
    try {
      if (!Native.SetProcessDpiAwarenessContext(new IntPtr(-4))) {
        try { Native.SetProcessDPIAware(); } catch { }
      }
    } catch { try { Native.SetProcessDPIAware(); } catch { } }
    try { Native.timeBeginPeriod(1); raised = true; } catch { }

    StreamWriter writer = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false), 65536);
    writer.AutoFlush = false;
    Wire.Init(writer);
    StreamReader reader = new StreamReader(Console.OpenStandardInput(), new UTF8Encoding(false), false, 65536);

    Dispatcher ui = Dispatcher.CurrentDispatcher;
    string borderExe = args.Length >= 2 && args[0] == "--visual-border-exe" ? args[1] : null;
    var host = new PointerHost(ui, borderExe);
    host.StartReader(reader);
    if (Array.IndexOf(args, "--prime-overlay") >= 0) host.PrimeOverlay();
    try { Dispatcher.Run(); } catch { }
    if (raised) { try { Native.timeEndPeriod(1); } catch { } }
    Wire.Flush();
    return 0;
  }
}
