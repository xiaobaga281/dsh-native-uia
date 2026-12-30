using System;
using System.IO;
using System.Collections.Generic;
using System.Text;
using System.Threading;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.Drawing.Drawing2D;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.WindowsRuntime;
using Windows.Foundation;
using Windows.Graphics;
using Windows.Graphics.Capture;
using Windows.Graphics.DirectX;
using Windows.Graphics.DirectX.Direct3D11;
using Windows.Graphics.Imaging;
using Windows.Storage.Streams;

partial class WgcTool {
  const uint RO_INIT_MULTITHREADED = 1;
  const int RPC_E_CHANGED_MODE = unchecked((int)0x80010106);
  const uint D3D_DRIVER_TYPE_HARDWARE = 1;
  const uint D3D_DRIVER_TYPE_WARP = 5;
  const uint D3D11_CREATE_DEVICE_BGRA_SUPPORT = 0x20;
  const uint D3D11_SDK_VERSION = 7;

  [StructLayout(LayoutKind.Sequential)]
  struct RECT { public int Left; public int Top; public int Right; public int Bottom; }

  [ComImport]
  [Guid("3628E81B-3CAC-4C60-B7F4-23CE0E0C3356")]
  [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IGraphicsCaptureItemInterop {
    [PreserveSig] int CreateForWindow(IntPtr window, ref Guid iid, out IntPtr result);
    [PreserveSig] int CreateForMonitor(IntPtr monitor, ref Guid iid, out IntPtr result);
  }

  // IMemoryBufferByteAccess: the documented way to read a locked SoftwareBitmap/BitmapBuffer.
  // Declared with `out IntPtr` instead of `out byte*` so this shim keeps compiling without
  // -unsafe (an out IntPtr is ABI-identical to the byte** the vtable slot expects).
  [ComImport]
  [Guid("5B0D3235-4DBA-4D44-865E-8F1D0E4FD04D")]
  [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IMemoryBufferByteAccess {
    [PreserveSig] int GetBuffer(out IntPtr buffer, out uint capacity);
  }

  [DllImport("combase.dll", ExactSpelling = true)]
  static extern int RoInitialize(uint initType);
  [DllImport("combase.dll", ExactSpelling = true)]
  static extern void RoUninitialize();
  [DllImport("combase.dll", ExactSpelling = true)]
  static extern int RoGetActivationFactory(IntPtr activatableClassId, ref Guid iid, [MarshalAs(UnmanagedType.Interface)] out IGraphicsCaptureItemInterop factory);
  [DllImport("d3d11.dll", ExactSpelling = true)]
  static extern int D3D11CreateDevice(IntPtr pAdapter, uint driverType, IntPtr software, uint flags, IntPtr pFeatureLevels, uint featureLevels, uint sdkVersion, out IntPtr ppDevice, out uint pFeatureLevel, out IntPtr ppImmediateContext);
  [DllImport("d3d11.dll", ExactSpelling = true)]
  static extern int CreateDirect3D11DeviceFromDXGIDevice(IntPtr dxgiDevice, out IntPtr graphicsDevice);
  [DllImport("user32.dll")]
  static extern bool IsWindow(IntPtr hwnd);
  [DllImport("user32.dll")]
  static extern bool IsIconic(IntPtr hwnd);
  [DllImport("user32.dll")]
  static extern bool IsWindowVisible(IntPtr hwnd);
  [DllImport("user32.dll")]
  static extern IntPtr GetAncestor(IntPtr hwnd, uint flags);
  [DllImport("user32.dll")]
  static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
  [DllImport("user32.dll", EntryPoint = "GetClassLongW", ExactSpelling = true)]
  static extern uint GetClassLong(IntPtr hwnd, int index);
  [DllImport("user32.dll")]
  static extern uint GetDpiForWindow(IntPtr hwnd);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool CloseHandle(IntPtr handle);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool GetProcessTimes(IntPtr process, out long create, out long exit, out long kernel, out long user);
  [DllImport("kernel32.dll", EntryPoint = "QueryFullProcessImageNameW", ExactSpelling = true, CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool QueryFullProcessImageName(IntPtr process, uint flags, StringBuilder path, ref int size);
  [DllImport("dwmapi.dll", EntryPoint = "DwmGetWindowAttribute", ExactSpelling = true)]
  static extern int DwmGetWindowAttributeInt(IntPtr hwnd, uint attr, out int value, int size);
  [DllImport("user32.dll")]
  static extern bool GetWindowRect(IntPtr hwnd, out RECT r);
  [DllImport("dwmapi.dll")]
  static extern int DwmGetWindowAttribute(IntPtr hwnd, uint attr, out RECT r, int cb);
  [DllImport("user32.dll")]
  static extern IntPtr SetProcessDpiAwarenessContext(IntPtr ctx);
  [DllImport("user32.dll")]
  static extern bool SetProcessDPIAware();
  [DllImport("user32.dll", SetLastError = true)]
  static extern bool PrintWindow(IntPtr hwnd, IntPtr hdcBlt, uint nFlags);
  [DllImport("user32.dll")]
  static extern IntPtr GetDC(IntPtr hwnd);
  [DllImport("user32.dll")]
  static extern int ReleaseDC(IntPtr hwnd, IntPtr hdc);
  [DllImport("gdi32.dll")]
  static extern IntPtr CreateCompatibleDC(IntPtr hdc);
  [DllImport("gdi32.dll")]
  static extern IntPtr CreateCompatibleBitmap(IntPtr hdc, int nWidth, int nHeight);
  [DllImport("gdi32.dll")]
  static extern IntPtr SelectObject(IntPtr hdc, IntPtr hgdiobj);
  [DllImport("gdi32.dll")]
  static extern bool DeleteObject(IntPtr hObject);
  [DllImport("gdi32.dll")]
  static extern bool DeleteDC(IntPtr hdc);
  [DllImport("kernel32.dll", EntryPoint = "RtlMoveMemory", ExactSpelling = true)]
  static extern void CopyMemory(IntPtr dst, IntPtr src, UIntPtr count);

  const uint ShmMagicBgra = 0x41524742u;
  const int ShmHeaderBytes = 16;
  const int MaxShmLeases = 8;
  const long MaxShmTotalBytes = 64L * 1024 * 1024;
  static readonly long ShmIdleTicks = Stopwatch.Frequency * 10L;
  static readonly object s_shmLock = new object();
  static readonly Dictionary<string, ShmLease> s_shmLeases = new Dictionary<string, ShmLease>(StringComparer.Ordinal);
  static long s_shmTotalBytes = 0;
  static long s_shmSeq = 0;
  static readonly int s_pid = Process.GetCurrentProcess().Id;

  sealed class ShmLease : IDisposable {
    public string Id, Name;
    public long Bytes, CreatedTicks;
    public System.IO.MemoryMappedFiles.MemoryMappedFile Map;
    public void Dispose() {
      try { if (Map != null) Map.Dispose(); } catch { }
      Map = null;
    }
  }

  static void ReapShmLocked(long now) {
    List<string> stale = null;
    foreach (KeyValuePair<string, ShmLease> kv in s_shmLeases) {
      if (now - kv.Value.CreatedTicks >= ShmIdleTicks) {
        if (stale == null) stale = new List<string>();
        stale.Add(kv.Key);
      }
    }
    if (stale == null) return;
    foreach (string k in stale) {
      ShmLease lease = s_shmLeases[k];
      s_shmLeases.Remove(k);
      s_shmTotalBytes = Math.Max(0, s_shmTotalBytes - lease.Bytes);
      lease.Dispose();
    }
  }

  static void ClearShmLocked() {
    foreach (ShmLease lease in s_shmLeases.Values) lease.Dispose();
    s_shmLeases.Clear();
    s_shmTotalBytes = 0;
  }

  static bool ReleaseShm(string id) {
    lock (s_shmLock) {
      ShmLease lease;
      if (!s_shmLeases.TryGetValue(id, out lease)) return false;
      s_shmLeases.Remove(id);
      s_shmTotalBytes = Math.Max(0, s_shmTotalBytes - lease.Bytes);
      lease.Dispose();
      return true;
    }
  }

  static bool WriteBgraToShm(SoftwareBitmap sb, int maxDim, out string shmJson, out string shmId, out int outW, out int outH) {
    shmJson = null; shmId = null;
    int sw = sb.PixelWidth, sh = sb.PixelHeight;
    TargetDims(sw, sh, maxDim, out outW, out outH);
    int stride = outW * 4;
    long pixelBytes = (long)stride * outH;
    long totalBytes = ShmHeaderBytes + pixelBytes;
    if (outW <= 0 || outH <= 0 || outW > 8192 || outH > 8192 || totalBytes > MaxShmTotalBytes) return false;
    lock (s_shmLock) {
      ReapShmLocked(Stopwatch.GetTimestamp());
      if (s_shmLeases.Count >= MaxShmLeases || s_shmTotalBytes + totalBytes > MaxShmTotalBytes) return false;
    }
    string id = Guid.NewGuid().ToString("N").Substring(0, 16);
    long seq = Interlocked.Increment(ref s_shmSeq);
    string name = "Local\\yp_bgra_" + s_pid + "_" + seq + "_" + id;
    System.IO.MemoryMappedFiles.MemoryMappedFile mmf = null;
    try {
      mmf = System.IO.MemoryMappedFiles.MemoryMappedFile.CreateNew(name, totalBytes, System.IO.MemoryMappedFiles.MemoryMappedFileAccess.ReadWrite);
      using (var accessor = mmf.CreateViewAccessor(0, totalBytes, System.IO.MemoryMappedFiles.MemoryMappedFileAccess.Write)) {
        accessor.Write(0, ShmMagicBgra);
        accessor.Write(4, outW);
        accessor.Write(8, outH);
        accessor.Write(12, stride);
        bool added = false;
        try {
          accessor.SafeMemoryMappedViewHandle.DangerousAddRef(ref added);
          IntPtr dstBase = IntPtr.Add(accessor.SafeMemoryMappedViewHandle.DangerousGetHandle(), checked((int)accessor.PointerOffset + ShmHeaderBytes));
          int srcRowBytes = sw * 4;
          using (BitmapBuffer buffer = sb.LockBuffer(BitmapBufferAccessMode.Read))
          using (IMemoryBufferReference reference = buffer.CreateReference()) {
            BitmapPlaneDescription desc = buffer.GetPlaneDescription(0);
            IMemoryBufferByteAccess access = (IMemoryBufferByteAccess)reference;
            IntPtr basePtr; uint capacity;
            Marshal.ThrowExceptionForHR(access.GetBuffer(out basePtr, out capacity));
            if (basePtr == IntPtr.Zero || desc.Stride < srcRowBytes || (long)desc.StartIndex + (long)desc.Stride * sh > (long)capacity) {
              throw new InvalidOperationException("SoftwareBitmap buffer layout mismatch");
            }
            IntPtr srcBase = IntPtr.Add(basePtr, desc.StartIndex);
            if (outW == sw && outH == sh) {
              if (desc.Stride == stride) {
                CopyMemory(dstBase, srcBase, new UIntPtr((ulong)pixelBytes));
              } else {
                UIntPtr rowLen = new UIntPtr((ulong)stride);
                for (int y = 0; y < sh; y++) {
                  CopyMemory(IntPtr.Add(dstBase, y * stride), IntPtr.Add(srcBase, y * desc.Stride), rowLen);
                }
              }
            } else {
              using (Bitmap src = new Bitmap(sw, sh, desc.Stride, PixelFormat.Format32bppPArgb, srcBase)) {
                try {
                  using (Bitmap dst = new Bitmap(outW, outH, stride, PixelFormat.Format32bppPArgb, dstBase))
                  using (Graphics g = Graphics.FromImage(dst)) {
                    g.CompositingMode = CompositingMode.SourceCopy;
                    g.InterpolationMode = InterpolationMode.HighQualityBicubic;
                    g.PixelOffsetMode = PixelOffsetMode.HighQuality;
                    g.DrawImage(src, new Rectangle(0, 0, outW, outH));
                  }
                } catch {
                  using (Bitmap dst = new Bitmap(outW, outH, PixelFormat.Format32bppPArgb)) {
                    using (Graphics g = Graphics.FromImage(dst)) {
                      g.CompositingMode = CompositingMode.SourceCopy;
                      g.InterpolationMode = InterpolationMode.HighQualityBicubic;
                      g.PixelOffsetMode = PixelOffsetMode.HighQuality;
                      g.DrawImage(src, new Rectangle(0, 0, outW, outH));
                    }
                    BitmapData bd = dst.LockBits(new Rectangle(0, 0, outW, outH), ImageLockMode.ReadOnly, PixelFormat.Format32bppPArgb);
                    try {
                      UIntPtr rowLen = new UIntPtr((ulong)stride);
                      for (int y = 0; y < outH; y++) {
                        CopyMemory(IntPtr.Add(dstBase, y * stride), IntPtr.Add(bd.Scan0, y * bd.Stride), rowLen);
                      }
                    } finally { dst.UnlockBits(bd); }
                  }
                }
              }
            }
          }
        } finally {
          if (added) accessor.SafeMemoryMappedViewHandle.DangerousRelease();
        }
      }
      lock (s_shmLock) {
        s_shmLeases[id] = new ShmLease { Id = id, Name = name, Bytes = totalBytes, CreatedTicks = Stopwatch.GetTimestamp(), Map = mmf };
        s_shmTotalBytes += totalBytes;
      }
      mmf = null;
      shmId = id;
      shmJson = "{\"name\":\"" + J(name) + "\",\"id\":\"" + id + "\",\"bytes\":" + totalBytes
        + ",\"width\":" + outW + ",\"height\":" + outH + ",\"stride\":" + stride + "}";
      return true;
    } finally {
      if (mmf != null) { try { mmf.Dispose(); } catch { } }
    }
  }

  static volatile bool s_isBorderRequiredChecked = false;
  static System.Reflection.PropertyInfo s_isBorderRequiredProp = null;
  [ThreadStatic] static StringBuilder s_imagePathBuf;

  static void DisableCaptureBorder(GraphicsCaptureSession session) {
    try {
      if (!s_isBorderRequiredChecked) {
        s_isBorderRequiredProp = session.GetType().GetProperty("IsBorderRequired");
        s_isBorderRequiredChecked = true;
      }
      if (s_isBorderRequiredProp != null && s_isBorderRequiredProp.CanWrite) {
        s_isBorderRequiredProp.SetValue(session, false, null);
      }
    } catch { }
  }

  static IDirect3DDevice s_device = null;
  static readonly object s_sessionLock = new object();
  // The daemon's FIFO has one command in flight; only that command owns s_warm. Parked
  // sessions have no active reader and never exchange SoftwareBitmap, hash, or lease.
  static WarmSession s_warm = null;
  static WarmSession s_lastLegacy; // at most one legacy bitmap survives consecutive same-window calls
  static readonly List<WarmSession> s_parked = new List<WarmSession>();
  const int MaxWarmSlots = 4;
  // Native dimensions, not output maxDim. Two BGRA WGC buffers + at most one retained
  // CPU bitmap per window: <=192 MiB estimated resident image storage, not total VRAM.
  const long MaxPoolPixels = 16L * 1024 * 1024;
  static readonly long IdleTicks = Stopwatch.Frequency * 3L;
  static System.Threading.Timer s_idleTimer = null;

  class WarmSession : IDisposable {
    public long Hwnd;
    public int BoundsW;
    public int BoundsH;
    public GraphicsCaptureItem Item;
    public SizeInt32 Size;
    public Direct3D11CaptureFramePool Pool;
    public GraphicsCaptureSession Session;
    public SoftwareBitmap LatestSb;
    public string LatestHash;
    public string Lease, Generation;
    public CaptureIdentity Identity;
    public long Sequence, CapturedAt100ns;
    public TryAdmission TryAttempt;
    public long LastUsedTicks;
    public bool InUse;
    public bool RequireNewFrame;
    public void ForgetLegacyBitmap() {
      if (Lease != null) return;
      if (LatestSb != null) { try { LatestSb.Dispose(); } catch { } LatestSb = null; }
      LatestHash = null; RequireNewFrame = true;
    }
    public volatile bool Closed;
    public bool Disposed;
    public readonly ManualResetEventSlim FrameArrivedEvent = new ManualResetEventSlim(false);
    // FrameArrived/Closed run on WinRT's own threads. No callback takes s_sessionLock.
    readonly object eventLock = new object();
    void OnFrameArrived(Direct3D11CaptureFramePool sender, object args) {
      lock (eventLock) { if (!Disposed) FrameArrivedEvent.Set(); }
    }
    void OnItemClosed(GraphicsCaptureItem sender, object args) {
      lock (eventLock) { if (!Disposed) { Closed = true; FrameArrivedEvent.Set(); } }
    }
    public void Subscribe() {
      Pool.FrameArrived += OnFrameArrived;
      Item.Closed += OnItemClosed;
    }

    public void Dispose() {
      lock (eventLock) {
        if (Disposed) return;
        Disposed = true; Closed = true;
      }
      // Detach before COM Close; don't hold eventLock while Close waits for callbacks.
      try { if (Pool != null) Pool.FrameArrived -= OnFrameArrived; } catch { }
      try { if (Item != null) Item.Closed -= OnItemClosed; } catch { }
      try { if (LatestSb != null) { LatestSb.Dispose(); LatestSb = null; } } catch { }
      try { if (Session != null) { Session.Dispose(); Session = null; } } catch { }
      try { if (Pool != null) { Pool.Dispose(); Pool = null; } } catch { }
      Item = null;
      try { FrameArrivedEvent.Set(); FrameArrivedEvent.Dispose(); } catch { }
    }
  }

  static void DisposeWarmSessionLocked() {
    if (s_warm != null) {
      try { s_warm.Dispose(); } catch { }
      s_warm = null;
    }
  }

  static long Pixels(WarmSession w) { return (long)w.Size.Width * w.Size.Height; }

  static void RemoveParkedLocked(int i) {
    WarmSession w = s_parked[i];
    s_parked.RemoveAt(i);
    if (object.ReferenceEquals(s_lastLegacy, w)) s_lastLegacy = null;
    w.Dispose();
  }

  static void ReapParkedLocked(long now) {
    for (int i = s_parked.Count - 1; i >= 0; --i) {
      WarmSession w = s_parked[i];
      if (w.Closed || w.Disposed || now - w.LastUsedTicks >= IdleTicks) RemoveParkedLocked(i);
    }
  }

  static bool RoomForNew(int width, int height) {
    long added = (long)width * height;
    if (width <= 0 || height <= 0 || added > MaxPoolPixels) return false;
    lock (s_sessionLock) {
      // During allocation there is no selected slot: expired/mismatched current sessions
      // were already released. Only parked entries can be evicted, never an active reader.
      if (s_warm != null) return false;
      ReapParkedLocked(Stopwatch.GetTimestamp());
      long total = 0, pinned = 0;
      int strictCount = 0;
      foreach (WarmSession w in s_parked) {
        total += Pixels(w);
        if (w.Lease != null) { strictCount++; pinned += Pixels(w); }
      }
      // A parked strict slot can still belong to an in-flight wait between polls. Don't
      // interrupt a valid lease to admit a fifth writer or an unrelated legacy snapshot.
      if (strictCount >= MaxWarmSlots || pinned + added > MaxPoolPixels) return false;
      while (s_parked.Count >= MaxWarmSlots || total + added > MaxPoolPixels) {
        int victim = -1;
        for (int i = 0; i < s_parked.Count; i++) {
          WarmSession candidate = s_parked[i];
          if (candidate.Lease == null && (victim < 0 || candidate.LastUsedTicks < s_parked[victim].LastUsedTicks)) victim = i;
        }
        if (victim < 0) return false;
        total -= Pixels(s_parked[victim]); RemoveParkedLocked(victim);
      }
      return true;
    }
  }

  // Lookup only. A mismatched/invalid request doesn't evict any unrelated targets.
  static void SelectWarmSlot(long hwnd, string lease) {
    lock (s_sessionLock) {
      ReapParkedLocked(Stopwatch.GetTimestamp());
      if (s_warm != null) throw new InvalidOperationException("nested WGC dispatch");
      // Keep other native sessions warm, not their previous caller's bitmap. An interleaved
      // legacy capture must dequeue a freshly timestamped frame or reacquire its own item.
      if (s_lastLegacy != null && (lease != null || s_lastLegacy.Hwnd != hwnd))
        s_lastLegacy.ForgetLegacyBitmap();
      s_lastLegacy = null;
      for (int i = 0; i < s_parked.Count; i++) {
        WarmSession w = s_parked[i];
        // Strict lookup is by lease (not HWND): a mismatched HWND for an existing lease
        // is detected by SameCaptureIdentity and cannot become a brand new session.
        if (lease == null ? w.Lease == null && w.Hwnd == hwnd : w.Lease == lease) {
          s_parked.RemoveAt(i); s_warm = w; break;
        }
      }
    }
  }

  static void ReturnWarmSlot() {
    lock (s_sessionLock) {
      WarmSession w = s_warm;
      s_warm = null;
      if (w == null) return;
      // On error do not extend TTL or park a still-borrowed bitmap.
      if (!w.Disposed && !w.Closed && !w.InUse && AllowWarmSession() &&
          Stopwatch.GetTimestamp() - w.LastUsedTicks < IdleTicks) {
        s_parked.Add(w);
        if (w.Lease == null) s_lastLegacy = w;
      }
      else w.Dispose();
    }
  }

  static void ClearSessionsLocked() {
    DisposeWarmSessionLocked();
    while (s_parked.Count != 0) RemoveParkedLocked(s_parked.Count - 1);
  }

  static void ResetDeviceIfLost(Exception ex) {
    for (Exception e = ex; e != null; e = e.InnerException) {
      uint hr = unchecked((uint)e.HResult);
      if (hr != 0x887A0005u && hr != 0x887A0006u && hr != 0x887A0007u && hr != 0x887A0020u) continue;
      lock (s_sessionLock) {
        ClearSessionsLocked();
        try { if (s_device != null) s_device.Dispose(); } catch { }
        s_device = null;
      }
      return;
    }
  }

  static bool AllowWarmSession() {
    string raw = null;
    try { raw = Environment.GetEnvironmentVariable("DSH_NATIVE_UIA_WGC_SESSION"); } catch { }
    return !string.Equals((raw ?? "").Trim(), "oneshot", StringComparison.OrdinalIgnoreCase);
  }

  static void EnsureIdleTimer() {
    if (s_idleTimer != null) return;
    s_idleTimer = new System.Threading.Timer(delegate(object state) {
      lock (s_sessionLock) {
        ReapParkedLocked(Stopwatch.GetTimestamp());
      }
      lock (s_shmLock) {
        ReapShmLocked(Stopwatch.GetTimestamp());
      }
    }, null, 1000, 1000);
  }

  static string J(string s) {
    if (s == null) return "";
    StringBuilder sb = new StringBuilder(s.Length + 16);
    for (int i = 0; i < s.Length; i++) {
      char c = s[i];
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

  static TRes WaitOp<TRes>(IAsyncOperation<TRes> op) {
    if (op.Status == AsyncStatus.Started) {
      using (ManualResetEventSlim mre = new ManualResetEventSlim(false)) {
        op.Completed = delegate(IAsyncOperation<TRes> info, AsyncStatus status) { mre.Set(); };
        mre.Wait();
      }
    }
    if (op.Status == AsyncStatus.Error) throw op.ErrorCode;
    return op.GetResults();
  }

  static void WaitAction(IAsyncAction op) {
    if (op.Status == AsyncStatus.Started) {
      using (ManualResetEventSlim mre = new ManualResetEventSlim(false)) {
        op.Completed = delegate(IAsyncAction info, AsyncStatus status) { mre.Set(); };
        mre.Wait();
      }
    }
    if (op.Status == AsyncStatus.Error) throw op.ErrorCode;
    op.GetResults();
  }

  static uint WaitLoad(DataReaderLoadOperation op) {
    if (op.Status == AsyncStatus.Started) {
      using (ManualResetEventSlim mre = new ManualResetEventSlim(false)) {
        op.Completed = delegate(IAsyncOperation<uint> info, AsyncStatus status) { mre.Set(); };
        mre.Wait();
      }
    }
    if (op.Status == AsyncStatus.Error) throw op.ErrorCode;
    return op.GetResults();
  }

  static bool GetBounds(IntPtr hwnd, out RECT r) {
    r = new RECT();
    try {
      if (DwmGetWindowAttribute(hwnd, 9u, out r, Marshal.SizeOf(typeof(RECT))) == 0
          && (r.Right - r.Left) > 0 && (r.Bottom - r.Top) > 0) return true;
    } catch { }
    return GetWindowRect(hwnd, out r);
  }

  static IDirect3DDevice GetDevice() {
    if (s_device != null) return s_device;
    IntPtr d3dDevice = IntPtr.Zero;
    IntPtr immediateContext = IntPtr.Zero;
    IntPtr dxgiDevice = IntPtr.Zero;
    IntPtr winrtDevice = IntPtr.Zero;
    try {
      uint fl = 0u;
      int hr = D3D11CreateDevice(
        IntPtr.Zero, D3D_DRIVER_TYPE_HARDWARE, IntPtr.Zero, D3D11_CREATE_DEVICE_BGRA_SUPPORT,
        IntPtr.Zero, 0u, D3D11_SDK_VERSION, out d3dDevice, out fl, out immediateContext);
      if (hr < 0) {
        if (immediateContext != IntPtr.Zero) { Marshal.Release(immediateContext); immediateContext = IntPtr.Zero; }
        if (d3dDevice != IntPtr.Zero) { Marshal.Release(d3dDevice); d3dDevice = IntPtr.Zero; }
        hr = D3D11CreateDevice(
          IntPtr.Zero, D3D_DRIVER_TYPE_WARP, IntPtr.Zero, D3D11_CREATE_DEVICE_BGRA_SUPPORT,
          IntPtr.Zero, 0u, D3D11_SDK_VERSION, out d3dDevice, out fl, out immediateContext);
      }
      Marshal.ThrowExceptionForHR(hr);
      Guid dxgiIid = new Guid("54EC77FA-1377-44E6-8C32-88FD5F44C84C");
      Marshal.ThrowExceptionForHR(Marshal.QueryInterface(d3dDevice, ref dxgiIid, out dxgiDevice));
      Marshal.ThrowExceptionForHR(CreateDirect3D11DeviceFromDXGIDevice(dxgiDevice, out winrtDevice));
      s_device = (IDirect3DDevice)Marshal.GetObjectForIUnknown(winrtDevice);
      return s_device;
    } finally {
      if (winrtDevice != IntPtr.Zero) Marshal.Release(winrtDevice);
      if (dxgiDevice != IntPtr.Zero) Marshal.Release(dxgiDevice);
      if (immediateContext != IntPtr.Zero) Marshal.Release(immediateContext);
      if (d3dDevice != IntPtr.Zero) Marshal.Release(d3dDevice);
    }
  }

  static GraphicsCaptureItem CreateItemForWindow(IntPtr hwnd) {
    int initHr = RoInitialize(RO_INIT_MULTITHREADED);
    if (initHr < 0 && initHr != RPC_E_CHANGED_MODE) Marshal.ThrowExceptionForHR(initHr);
    IntPtr className = IntPtr.Zero;
    IntPtr itemPtr = IntPtr.Zero;
    IGraphicsCaptureItemInterop factory = null;
    try {
      className = WindowsRuntimeMarshal.StringToHString("Windows.Graphics.Capture.GraphicsCaptureItem");
      Guid interopIid = typeof(IGraphicsCaptureItemInterop).GUID;
      Marshal.ThrowExceptionForHR(RoGetActivationFactory(className, ref interopIid, out factory));
      Guid itemIid = new Guid("79C3F95B-31F7-4EC2-A464-632EF5D30760");
      Marshal.ThrowExceptionForHR(factory.CreateForWindow(hwnd, ref itemIid, out itemPtr));
      return (GraphicsCaptureItem)Marshal.GetObjectForIUnknown(itemPtr);
    } finally {
      if (itemPtr != IntPtr.Zero) Marshal.Release(itemPtr);
      if (factory != null) Marshal.ReleaseComObject(factory);
      if (className != IntPtr.Zero) WindowsRuntimeMarshal.FreeHString(className);
      if (initHr >= 0) RoUninitialize();
    }
  }

  /** Scale-to-fit maths shared by the single-pass encoder and the GDI+ fallback path. */
  static void TargetDims(int sw, int sh, int maxDim, out int w, out int h) {
    w = sw; h = sh;
    if (maxDim > 0) {
      if (w > maxDim) { h = (int)((long)h * maxDim / w); w = maxDim; }
      if (h > maxDim) { w = (int)((long)w * maxDim / h); h = maxDim; }
    }
    if (w < 2) w = 2;
    if (h < 2) h = 2;
  }

  /**
   * Single-pass encode + scale: BitmapTransform lets the PNG encoder scale while it encodes,
   * an optional alternative to the default direct GDI+ downscale. No transform is attached when
   * maxDim<=0 or the frame already fits, so that case is the plain native encoder.
   * Callers must treat a thrown exception as "transform unsupported" and fall back to
   * the GDI+ path.
   */
  static byte[] EncodeSoftwareBitmapPng(SoftwareBitmap sb, int maxDim, out int outW, out int outH) {
    int sw = sb.PixelWidth, sh = sb.PixelHeight;
    int w, h;
    TargetDims(sw, sh, maxDim, out w, out h);
    outW = w; outH = h;
    using (InMemoryRandomAccessStream stream = new InMemoryRandomAccessStream()) {
      BitmapEncoder encoder = WaitOp(BitmapEncoder.CreateAsync(BitmapEncoder.PngEncoderId, stream));
      encoder.SetSoftwareBitmap(sb);
      if (w != sw || h != sh) {
        encoder.BitmapTransform.ScaledWidth = (uint)w;
        encoder.BitmapTransform.ScaledHeight = (uint)h;
        encoder.BitmapTransform.InterpolationMode = BitmapInterpolationMode.Fant;
      }
      WaitAction(encoder.FlushAsync());
      uint len = (uint)stream.Size;
      byte[] bytes = new byte[len];
      using (DataReader reader = new DataReader(stream.GetInputStreamAt(0))) {
        WaitLoad(reader.LoadAsync(len));
        reader.ReadBytes(bytes);
      }
      return bytes;
    }
  }

  /** Original native-size PNG encode: the fallback when the encoder refuses BitmapTransform. */
  static byte[] EncodeNativePng(SoftwareBitmap sb) {
    using (InMemoryRandomAccessStream stream = new InMemoryRandomAccessStream()) {
      BitmapEncoder encoder = WaitOp(BitmapEncoder.CreateAsync(BitmapEncoder.PngEncoderId, stream));
      encoder.SetSoftwareBitmap(sb);
      WaitAction(encoder.FlushAsync());
      uint len = (uint)stream.Size;
      byte[] bytes = new byte[len];
      using (DataReader reader = new DataReader(stream.GetInputStreamAt(0))) {
        WaitLoad(reader.LoadAsync(len));
        reader.ReadBytes(bytes);
      }
      return bytes;
    }
  }

  /**
   * Dimensions straight out of the PNG IHDR chunk. Used to verify that BitmapTransform was really
   * honoured instead of reporting a size the encoded image does not have. Costs a few byte reads.
   */
  static bool TryReadPngSize(byte[] png, out int width, out int height) {
    width = 0; height = 0;
    if (png == null || png.Length < 24) return false;
    if (png[0] != 137 || png[1] != 80 || png[2] != 78 || png[3] != 71) return false;   // \x89PNG
    if (png[4] != 13 || png[5] != 10 || png[6] != 26 || png[7] != 10) return false;    // \r\n\x1a\n
    if (png[12] != 'I' || png[13] != 'H' || png[14] != 'D' || png[15] != 'R') return false;
    long w = ((long)png[16] << 24) | ((long)png[17] << 16) | ((long)png[18] << 8) | png[19];
    long h = ((long)png[20] << 24) | ((long)png[21] << 16) | ((long)png[22] << 8) | png[23];
    if (w <= 0 || h <= 0 || w > 100000 || h > 100000) return false;
    width = (int)w; height = (int)h;
    return true;
  }

  /** One lane of the frame hash: multiply-xor-rotate, 64-bit wrap-around is intended. */
  static ulong Mix64(ulong h, ulong v) {
    h ^= v * 0x9E3779B97F4A7C15UL;
    h = ((h << 29) | (h >> 35)) * 0xC2B2AE3D27D4EB4FUL;
    return h;
  }

  const int SCALE_LEGACY = 0;
  const int SCALE_WINRT = 1;
  const int SCALE_AUTO = 2;
  static int s_scaleMode = -1;

  /**
   * `DSH_NATIVE_UIA_WGC_SCALE` selects how a frame is resized (mirrors `DSH_NATIVE_UIA_OCR_SCALE`
   * on the OCR side):
   *   - `legacy` (default): direct SoftwareBitmap -> GDI+ HighQualityBicubic downscale -> one PNG
   *     encode (`DownscaleSoftwareBitmapGdi`), no intermediate PNG round-trip. Same GDI+ bicubic
   *     resampler as the old double-encode path, so scaled PNG bytes and OCR stay identical.
   *   - `winrt`: one encoder pass with BitmapTransform(Fant). 1.3-2.2x faster on scaled captures,
   *     but a different resampler: it changes small-text OCR (mean pixel delta < 1/255, yet some
   *     sub-10px label lines segment differently), so it stays opt-in.
   *   - `auto`: try `winrt`, fall back to `legacy` whenever the transform is unavailable.
   * The default is `legacy` because OCR text stability outweighs ~40-120 ms per capture; pass
   * `DSH_NATIVE_UIA_WGC_SCALE=winrt` to opt in. The returned width/height/hash/PNG protocol is
   * identical in every mode. `DSH_NATIVE_UIA_WGC_SESSION=oneshot` disables the warm capture
   * session (one fresh WGC session per request; slower, kept as a troubleshooting escape hatch).
   */
  static int ScaleMode() {
    if (s_scaleMode >= 0) return s_scaleMode;
    string raw = null;
    try { raw = Environment.GetEnvironmentVariable("DSH_NATIVE_UIA_WGC_SCALE"); } catch { }
    raw = (raw ?? "").Trim().ToLowerInvariant();
    if (raw == "winrt") s_scaleMode = SCALE_WINRT;
    else if (raw == "auto") s_scaleMode = SCALE_AUTO;
    else s_scaleMode = SCALE_LEGACY;
    return s_scaleMode;
  }

  static string ScaleModeName(int mode) {
    if (mode == SCALE_WINRT) return "winrt";
    if (mode == SCALE_AUTO) return "auto";
    return "legacy";
  }

  /**
   * Direct BGRA SoftwareBitmap -> GDI+ HighQualityBicubic downscale -> single PNG encode.
   * Replaces the old double-encode round-trip (EncodeNativePng -> Image.FromStream -> DownscalePng)
   * with the same GDI+ bicubic resampler on the pixels directly, so PNG bytes and OCR stay
   * identical. `DownscalePng` remains only as the error fallback.
   *
   * `DSH_NATIVE_UIA_WGC_FAST=0` restores the copy-through-GDI+-Bitmap path below; the default
   * path reads the locked SoftwareBitmap plane in place (zero copy, byte-identical PNG output).
   */
  static bool FastScaleEnabled() {
    string raw = null;
    try { raw = Environment.GetEnvironmentVariable("DSH_NATIVE_UIA_WGC_FAST"); } catch { }
    raw = (raw ?? "").Trim();
    return !(raw == "0" || string.Equals(raw, "false", StringComparison.OrdinalIgnoreCase) || string.Equals(raw, "off", StringComparison.OrdinalIgnoreCase));
  }

  static byte[] DownscaleSoftwareBitmapGdi(SoftwareBitmap sb, int outW, int outH) {
    int sw = sb.PixelWidth, sh = sb.PixelHeight;
    int rowBytes = sw * 4;
    using (BitmapBuffer buffer = sb.LockBuffer(BitmapBufferAccessMode.Read))
    using (IMemoryBufferReference reference = buffer.CreateReference()) {
      BitmapPlaneDescription desc = buffer.GetPlaneDescription(0);
      IMemoryBufferByteAccess access = (IMemoryBufferByteAccess)reference;
      IntPtr basePtr; uint capacity;
      Marshal.ThrowExceptionForHR(access.GetBuffer(out basePtr, out capacity));
      if (basePtr == IntPtr.Zero || desc.Stride < rowBytes || (long)desc.StartIndex + (long)desc.Stride * sh > (long)capacity) {
        throw new InvalidOperationException("SoftwareBitmap buffer layout mismatch");
      }
      // GDI+ reads the locked SoftwareBitmap plane in place (Bgra8 premultiplied == 32bppPArgb).
      // No intermediate Bitmap and no per-row managed buffer: the pixels are copied zero times.
      using (Bitmap src = new Bitmap(sw, sh, desc.Stride, PixelFormat.Format32bppPArgb, IntPtr.Add(basePtr, desc.StartIndex))) {
        using (Bitmap dst = new Bitmap(outW, outH, PixelFormat.Format32bppArgb)) {
          using (Graphics g = Graphics.FromImage(dst)) {
            g.CompositingMode = CompositingMode.SourceCopy;
            g.InterpolationMode = InterpolationMode.HighQualityBicubic;
            g.PixelOffsetMode = PixelOffsetMode.HighQuality;
            g.DrawImage(src, new Rectangle(0, 0, outW, outH));
          }
          using (MemoryStream outMs = new MemoryStream()) {
            dst.Save(outMs, ImageFormat.Png);
            return outMs.ToArray();
          }
        }
      }
    }
  }

  /** Copy through a GDI+ Bitmap (the pre-0.10.7 path); fallback for `DSH_NATIVE_UIA_WGC_FAST=0`. */
  static byte[] DownscaleSoftwareBitmapGdiCopy(SoftwareBitmap sb, int outW, int outH) {
    int sw = sb.PixelWidth, sh = sb.PixelHeight;
    int rowBytes = sw * 4;
    using (Bitmap src = new Bitmap(sw, sh, PixelFormat.Format32bppPArgb)) {
      BitmapData bd = src.LockBits(new Rectangle(0, 0, sw, sh), ImageLockMode.WriteOnly, PixelFormat.Format32bppPArgb);
      try {
        byte[] rowBuf = new byte[rowBytes];
        using (BitmapBuffer buffer = sb.LockBuffer(BitmapBufferAccessMode.Read))
        using (IMemoryBufferReference reference = buffer.CreateReference()) {
          BitmapPlaneDescription desc = buffer.GetPlaneDescription(0);
          IMemoryBufferByteAccess access = (IMemoryBufferByteAccess)reference;
          IntPtr basePtr; uint capacity;
          Marshal.ThrowExceptionForHR(access.GetBuffer(out basePtr, out capacity));
          if (basePtr == IntPtr.Zero || desc.Stride < rowBytes || (long)desc.StartIndex + (long)desc.Stride * sh > (long)capacity) {
            throw new InvalidOperationException("SoftwareBitmap buffer layout mismatch");
          }
          for (int y = 0; y < sh; y++) {
            Marshal.Copy(IntPtr.Add(basePtr, desc.StartIndex + y * desc.Stride), rowBuf, 0, rowBytes);
            Marshal.Copy(rowBuf, 0, IntPtr.Add(bd.Scan0, y * bd.Stride), rowBytes);
          }
        }
      } finally {
        src.UnlockBits(bd);
      }
      using (Bitmap dst = new Bitmap(outW, outH, PixelFormat.Format32bppArgb)) {
        using (Graphics g = Graphics.FromImage(dst)) {
          g.CompositingMode = CompositingMode.SourceCopy;
          g.InterpolationMode = InterpolationMode.HighQualityBicubic;
          g.PixelOffsetMode = PixelOffsetMode.HighQuality;
          g.DrawImage(src, new Rectangle(0, 0, outW, outH));
        }
        using (MemoryStream outMs = new MemoryStream()) {
          dst.Save(outMs, ImageFormat.Png);
          return outMs.ToArray();
        }
      }
    }
  }

  /**
   * Encode the frame at the requested size. `allowWinrt` false uses single-pass GDI+ bicubic
   * directly from the SoftwareBitmap pixels (zero intermediate PNG encode), falling back to
   * EncodeNativePng + DownscalePng on error; true tries BitmapTransform(Fant) first.
   */
  static byte[] EncodeFramePng(SoftwareBitmap sb, int maxDim, bool allowWinrt, out int outW, out int outH) {
    int sw = sb.PixelWidth, sh = sb.PixelHeight;
    TargetDims(sw, sh, maxDim, out outW, out outH);
    if (outW == sw && outH == sh) {
      return EncodeNativePng(sb);
    }
    if (allowWinrt) {
      try {
        byte[] scaled = EncodeSoftwareBitmapPng(sb, maxDim, out outW, out outH);
        if (outW == sw && outH == sh) return scaled;
        int pngW, pngH;
        // Trust but verify: if the encoder ignored BitmapTransform we would report a size the image
        // does not have, so read the real size back out of the PNG IHDR before accepting it.
        if (TryReadPngSize(scaled, out pngW, out pngH) && pngW == outW && pngH == outH) return scaled;
      } catch {
        // Transform unsupported for this frame: fall through to GDI+ path.
      }
    }
    if (FastScaleEnabled()) {
      try {
        return DownscaleSoftwareBitmapGdi(sb, outW, outH);
      } catch {
        // Zero-copy view refused (unusual stride/layout): keep the same resampler with the copy.
      }
    }
    try {
      return DownscaleSoftwareBitmapGdiCopy(sb, outW, outH);
    } catch {
      return DownscalePng(EncodeNativePng(sb), maxDim, out outW, out outH);
    }
  }

  /**
   * Deterministic 64-bit hash of the *native* BGRA pixel buffer (8 bytes per step, ~1-3 ms for a
   * 8 MB frame) so a wait loop can tell "same frame" without paying for a PNG encode + Base64.
   * Row padding is skipped (only PixelWidth*4 bytes per row are hashed), so a wider stride cannot
   * leak uninitialised padding into the hash and make identical frames hash differently.
   * Returns null when the locked buffer cannot be read; callers degrade instead of failing.
   */
  static string HashSoftwareBitmap(SoftwareBitmap sb) {
    return HashSoftwareBitmapRect(sb, new Rectangle(0, 0, sb.PixelWidth, sb.PixelHeight));
  }

  static string HashSoftwareBitmapRect(SoftwareBitmap sb, Rectangle crop) {
    int w = sb.PixelWidth, h = sb.PixelHeight;
    if (crop.X < 0 || crop.Y < 0 || crop.Width <= 0 || crop.Height <= 0
        || (long)crop.X + crop.Width > w || (long)crop.Y + crop.Height > h) return null;
    int fullRowBytes = w * 4;
    int rowBytes = crop.Width * 4;
    byte[] row = new byte[rowBytes];
    ulong hash = 0x9E3779B97F4A7C15UL;
    using (BitmapBuffer buffer = sb.LockBuffer(BitmapBufferAccessMode.Read))
    using (IMemoryBufferReference reference = buffer.CreateReference()) {
      BitmapPlaneDescription desc = buffer.GetPlaneDescription(0);
      if (desc.Stride < fullRowBytes || desc.StartIndex < 0) return null;
      IMemoryBufferByteAccess access = (IMemoryBufferByteAccess)reference;
      IntPtr basePtr; uint capacity;
      Marshal.ThrowExceptionForHR(access.GetBuffer(out basePtr, out capacity));
      if (basePtr == IntPtr.Zero) return null;
      if ((long)desc.StartIndex + (long)desc.Stride * h > (long)capacity) return null;
      int offsetX = crop.X * 4;
      for (int y = 0; y < crop.Height; y++) {
        Marshal.Copy(IntPtr.Add(basePtr, desc.StartIndex + (crop.Y + y) * desc.Stride + offsetX), row, 0, rowBytes);
        int i = 0;
        for (; i + 8 <= rowBytes; i += 8) hash = Mix64(hash, BitConverter.ToUInt64(row, i));
        for (; i < rowBytes; i++) hash = Mix64(hash, row[i]);
      }
    }
    hash = Mix64(hash, ((ulong)(uint)crop.Width << 32) | (uint)crop.Height);
    hash ^= hash >> 33; hash *= 0xFF51AFD7ED558CCDUL;
    hash ^= hash >> 33; hash *= 0xC4CEB9FE1A85EC53UL;
    hash ^= hash >> 33;
    return hash.ToString("x16");
  }

  static string HashBitmap(Bitmap bmp) {
    int w = bmp.Width, h = bmp.Height;
    if (w <= 0 || h <= 0) return null;
    int rowBytes = w * 4;
    BitmapData bd = bmp.LockBits(new Rectangle(0, 0, w, h), ImageLockMode.ReadOnly, PixelFormat.Format32bppPArgb);
    try {
      byte[] row = new byte[rowBytes];
      ulong hash = 0x9E3779B97F4A7C15UL;
      for (int y = 0; y < h; y++) {
        Marshal.Copy(IntPtr.Add(bd.Scan0, y * bd.Stride), row, 0, rowBytes);
        int i = 0;
        for (; i + 8 <= rowBytes; i += 8) hash = Mix64(hash, BitConverter.ToUInt64(row, i));
        for (; i < rowBytes; i++) hash = Mix64(hash, row[i]);
      }
      hash = Mix64(hash, ((ulong)(uint)w << 32) | (uint)h);
      hash ^= hash >> 33; hash *= 0xFF51AFD7ED558CCDUL;
      hash ^= hash >> 33; hash *= 0xC4CEB9FE1A85EC53UL;
      hash ^= hash >> 33;
      return hash.ToString("x16");
    } finally {
      bmp.UnlockBits(bd);
    }
  }

  static bool LooksBlankBitmap(Bitmap bmp) {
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

  static byte[] DownscalePng(byte[] pngBytes, int maxDim, out int outW, out int outH) {
    using (MemoryStream ms = new MemoryStream(pngBytes))
    using (Image src = Image.FromStream(ms)) {
      int sw = src.Width, sh = src.Height;
      int w, h;
      TargetDims(sw, sh, maxDim, out w, out h);
      outW = w; outH = h;
      if (w == sw && h == sh) return pngBytes;
      using (Bitmap dst = new Bitmap(w, h, PixelFormat.Format32bppArgb)) {
        using (Graphics g = Graphics.FromImage(dst)) {
          g.InterpolationMode = InterpolationMode.HighQualityBicubic;
          g.PixelOffsetMode = PixelOffsetMode.HighQuality;
          g.DrawImage(src, new Rectangle(0, 0, w, h));
        }
        using (MemoryStream outMs = new MemoryStream()) {
          dst.Save(outMs, ImageFormat.Png);
          return outMs.ToArray();
        }
      }
    }
  }

  static string CapturePrintWindow(IntPtr hwnd, RECT rBefore, int bw, int bh, int maxDim, string wgcErr) {
    IntPtr screenDc = IntPtr.Zero;
    IntPtr memDc = IntPtr.Zero;
    IntPtr hBmp = IntPtr.Zero;
    IntPtr oldObj = IntPtr.Zero;
    try {
      RECT wr;
      int w = bw, h = bh;
      bool haveWindowRect = GetWindowRect(hwnd, out wr) && (wr.Right - wr.Left) > 1 && (wr.Bottom - wr.Top) > 1;
      if (haveWindowRect) {
        w = wr.Right - wr.Left;
        h = wr.Bottom - wr.Top;
      }
      screenDc = GetDC(IntPtr.Zero);
      if (screenDc == IntPtr.Zero) return "{\"ok\":false,\"code\":\"printwindow_failed\",\"error\":\"GetDC failed after WGC error: " + J(wgcErr) + "\"}";
      memDc = CreateCompatibleDC(screenDc);
      hBmp = CreateCompatibleBitmap(screenDc, w, h);
      if (memDc == IntPtr.Zero || hBmp == IntPtr.Zero) return "{\"ok\":false,\"code\":\"printwindow_failed\",\"error\":\"CreateCompatibleBitmap failed after WGC error: " + J(wgcErr) + "\"}";
      oldObj = SelectObject(memDc, hBmp);
      // PW_RENDERFULLCONTENT (2) captures DirectComposition / Electron / WinForms cleanly off-top
      bool ok = PrintWindow(hwnd, memDc, 2u);
      if (!ok) ok = PrintWindow(hwnd, memDc, 0u);
      if (!ok) return "{\"ok\":false,\"code\":\"printwindow_failed\",\"error\":\"PrintWindow failed after WGC error: " + J(wgcErr) + "\"}";
      SelectObject(memDc, oldObj);
      oldObj = IntPtr.Zero;
      byte[] rawPng;
      string pwHash = null;
      using (Bitmap bmp = Image.FromHbitmap(hBmp)) {
        Bitmap visible = bmp;
        try {
          // GetWindowRect includes invisible resize borders, while WGC and CUA use the DWM
          // extended frame (`rBefore`). Crop the PrintWindow bitmap to that same visible rect,
          // otherwise OCR coordinates returned to the model are offset by those borders.
          if (haveWindowRect) {
            int ox = rBefore.Left - wr.Left;
            int oy = rBefore.Top - wr.Top;
            int cw = Math.Min(bw, bmp.Width - ox);
            int ch = Math.Min(bh, bmp.Height - oy);
            if (ox >= 0 && oy >= 0 && cw > 1 && ch > 1 && (cw != bmp.Width || ch != bmp.Height)) {
              visible = bmp.Clone(new Rectangle(ox, oy, cw, ch), PixelFormat.Format32bppArgb);
              bw = cw;
              bh = ch;
            }
          }
          if (LooksBlankBitmap(visible)) {
            return "{\"ok\":false,\"code\":\"printwindow_blank\",\"error\":\"PrintWindow returned blank image after WGC error: " + J(wgcErr) + "\"}";
          }
          try { pwHash = HashBitmap(visible); } catch { pwHash = null; }
          using (MemoryStream ms = new MemoryStream()) {
            visible.Save(ms, ImageFormat.Png);
            rawPng = ms.ToArray();
          }
        } finally {
          if (!object.ReferenceEquals(visible, bmp)) visible.Dispose();
        }
      }
      int outW, outH;
      byte[] finalPng = DownscalePng(rawPng, maxDim, out outW, out outH);
      string b64 = Convert.ToBase64String(finalPng);
      return "{\"ok\":true,\"method\":\"printwindow\",\"width\":" + outW + ",\"height\":" + outH
        + ",\"nativeWidth\":" + bw + ",\"nativeHeight\":" + bh
        + (pwHash != null ? ",\"hash\":\"" + pwHash + "\"" : "")
        + ",\"rect\":{\"x\":" + rBefore.Left + ",\"y\":" + rBefore.Top + ",\"w\":" + bw + ",\"h\":" + bh + "}"
        + ",\"pngBase64\":\"" + b64 + "\"}";
    } catch (Exception ex) {
      return "{\"ok\":false,\"code\":\"wgc_error\",\"error\":\"" + J(wgcErr + "; PrintWindow: " + ex.Message) + "\"}";
    } finally {
      if (oldObj != IntPtr.Zero && memDc != IntPtr.Zero) SelectObject(memDc, oldObj);
      if (hBmp != IntPtr.Zero) DeleteObject(hBmp);
      if (memDc != IntPtr.Zero) DeleteDC(memDc);
      if (screenDc != IntPtr.Zero) ReleaseDC(IntPtr.Zero, screenDc);
    }
  }

  /**
   * Acquire the latest frame from a warm WGC session when still valid for `(hwnd, bw, bh)`,
   * otherwise create a new event-driven session (`FrameArrived` + `item.Closed`, no polling sleep).
   * A warm session is reused only while the window handle and bounds match; resize/close/minimize
   * invalidates it and the next call starts a fresh one. Warm sessions idle-reap after 3 seconds.
   * Returns a result JSON string on failure or fast `unchanged` / `hashOnly` hit, OR returns null
   * with `frameSb` + `hash` ready for PNG encoding (caller must NOT dispose `frameSb` when warm).
   */
  static string AcquireFrame(
      IntPtr hwnd, long hwndVal, int bw, int bh, int timeoutMs, string expectedHash, bool hashOnly,
      out SoftwareBitmap frameSb, out bool ownsSb, out string hash, out int natW, out int natH) {
    frameSb = null;
    ownsSb = false;
    hash = null;
    natW = 0;
    natH = 0;

    bool allowWarm = AllowWarmSession();
    WarmSession active = null;
    // Legacy CAP has no trusted executable argument. Warm reuse additionally requires
    // an independently re-read native binding; if unavailable, use the old one-shot path.
    CaptureIdentity identity;
    bool identified = TryCaptureIdentity(hwnd, null, out identity);
    allowWarm = allowWarm && identified;
    lock (s_sessionLock) {
      if (allowWarm && s_warm != null && s_warm.Lease == null && !s_warm.Disposed && !s_warm.Closed
          && s_warm.Hwnd == hwndVal && s_warm.BoundsW == bw && s_warm.BoundsH == bh
          && SameCaptureIdentity(s_warm.Identity, identity)) {
        active = s_warm;
        active.InUse = true;
        active.LastUsedTicks = Stopwatch.GetTimestamp();
      } else if (s_warm != null && !s_warm.InUse) {
        DisposeWarmSessionLocked();
      }
    }

    if (active != null) {
      try {
        bool resized = false;
        long sampled;
        long floor = active.RequireNewFrame ? QueuedAt100ns() : -1;
        active.FrameArrivedEvent.Reset();
        SoftwareBitmap drained = DrainLatestFrame(active, floor, out resized, out sampled);
        if (!resized && drained == null && string.IsNullOrEmpty(expectedHash)) {
          // Non-hash capture call right after an action: wait briefly (<= 12ms) in case a vsync commit is in flight.
          active.FrameArrivedEvent.Wait(12);
          active.FrameArrivedEvent.Reset();
          drained = DrainLatestFrame(active, floor, out resized, out sampled);
        }
        if (resized || active.Closed) {
          lock (s_sessionLock) {
            if (object.ReferenceEquals(s_warm, active)) DisposeWarmSessionLocked();
            else { active.InUse = false; active.Dispose(); }
          }
          active = null;
        } else if (drained != null || active.LatestSb != null) {
          if (drained != null) {
            if (active.LatestSb != null) { try { active.LatestSb.Dispose(); } catch { } }
            active.LatestSb = drained;
            active.RequireNewFrame = false;
            active.LatestHash = null;
          }
          SoftwareBitmap srcSb = active.LatestSb;
          natW = srcSb.PixelWidth;
          natH = srcSb.PixelHeight;
          if (active.LatestHash == null) {
            try { active.LatestHash = HashSoftwareBitmap(srcSb); } catch { active.LatestHash = null; }
          }
          hash = active.LatestHash;
          active.LastUsedTicks = Stopwatch.GetTimestamp();
          if (hash != null && !string.IsNullOrEmpty(expectedHash)
              && string.Equals(hash, expectedHash, StringComparison.OrdinalIgnoreCase)) {
            lock (s_sessionLock) { active.InUse = false; }
            return "{\"ok\":true,\"unchanged\":true,\"hash\":\"" + hash + "\""
              + ",\"width\":" + natW + ",\"height\":" + natH
              + ",\"nativeWidth\":" + natW + ",\"nativeHeight\":" + natH + "}";
          }
          if (hashOnly) {
            lock (s_sessionLock) { active.InUse = false; }
            if (hash == null) {
              return "{\"ok\":false,\"code\":\"hash_failed\",\"error\":\"cannot read the pixel buffer of a " + natW + "x" + natH + " frame\"}";
            }
            return "{\"ok\":true,\"hash\":\"" + hash + "\""
              + ",\"width\":" + natW + ",\"height\":" + natH
              + ",\"nativeWidth\":" + natW + ",\"nativeHeight\":" + natH + "}";
          }
          frameSb = srcSb;
          ownsSb = false; // owned by warm session (protected while InUse or serial daemon)
          return null;
        } else {
          lock (s_sessionLock) {
            if (object.ReferenceEquals(s_warm, active)) DisposeWarmSessionLocked();
            else { active.InUse = false; active.Dispose(); }
          }
          active = null;
        }
      } catch (Exception ex) {
        lock (s_sessionLock) {
          if (object.ReferenceEquals(s_warm, active)) DisposeWarmSessionLocked();
          else if (active != null) { active.InUse = false; active.Dispose(); }
        }
        // Device removal applies to every pool on the shared D3D device. Do not
        // immediately try the cold path with a known lost device or keep stale leases.
        ResetDeviceIfLost(ex);
        active = null;
      }
    }

    // Cold session path (first capture for this window or after resize/close/idle reap).
    IDirect3DDevice dev = GetDevice();
    GraphicsCaptureItem item = CreateItemForWindow(hwnd);
    SizeInt32 sz = item.Size;
    if (sz.Width <= 0 || sz.Height <= 0) return "{\"ok\":false,\"code\":\"window_changed\",\"error\":\"empty WGC item size\"}";

    if (!RoomForNew(sz.Width, sz.Height)) return StrictFailure("capture_capacity", "WGC session or native surface budget is exhausted");
    WarmSession ws = new WarmSession {
      Hwnd = hwndVal, Identity = identity,
      BoundsW = bw,
      BoundsH = bh,
      Item = item,
      Size = sz,
      InUse = true,
      LastUsedTicks = Stopwatch.GetTimestamp(),
    };
    try {
    ws.Pool = Direct3D11CaptureFramePool.CreateFreeThreaded(
      dev, DirectXPixelFormat.B8G8R8A8UIntNormalized, 2, sz);
    ws.Session = ws.Pool.CreateCaptureSession(item);
    try { ws.Session.IsCursorCaptureEnabled = false; } catch { }
    DisableCaptureBorder(ws.Session);
    ws.Subscribe();
    ws.Session.StartCapture();

    Stopwatch sw = Stopwatch.StartNew();
    SoftwareBitmap firstSb = null;
    while (sw.ElapsedMilliseconds < timeoutMs) {
      if (IsIconic(hwnd)) {
        ws.Dispose();
        return "{\"ok\":false,\"code\":\"window_minimized\",\"error\":\"window minimized during capture\"}";
      }
      if (ws.Closed) {
        ws.Dispose();
        return "{\"ok\":false,\"code\":\"window_closed\",\"error\":\"window closed during capture\"}";
      }
      bool resized = false;
      firstSb = DrainLatestFrame(ws, out resized);
      if (resized) {
        ws.Dispose();
        return "{\"ok\":false,\"code\":\"window_changed\",\"error\":\"window resized during capture\"}";
      }
      if (firstSb != null) break;
      int rem = (int)(timeoutMs - sw.ElapsedMilliseconds);
      if (rem <= 0) break;
      ws.FrameArrivedEvent.Wait(Math.Min(50, rem));
      ws.FrameArrivedEvent.Reset();
    }

    if (firstSb == null) {
      ws.Dispose();
      return hashOnly
        ? "{\"ok\":false,\"code\":\"no_frame\",\"error\":\"no WGC frame arrived within " + timeoutMs + "ms\"}"
        : "__FALLBACK_PRINTWINDOW__";
    }

    if (allowWarm) {
      CaptureIdentity after;
      if (!TryCaptureIdentity(hwnd, null, out after) || !SameCaptureIdentity(after, identity)) {
        firstSb.Dispose(); ws.Dispose();
        return StrictFailure("window_changed", "the window changed during capture");
      }
    }
    natW = firstSb.PixelWidth;
    natH = firstSb.PixelHeight;
    try { hash = HashSoftwareBitmap(firstSb); } catch { hash = null; }
    ws.LatestSb = firstSb;
    ws.LatestHash = hash;
    ws.LastUsedTicks = Stopwatch.GetTimestamp();

    if (allowWarm) {
      lock (s_sessionLock) {
        DisposeWarmSessionLocked();
        s_warm = ws;
      }
      ownsSb = false;
    } else {
      // Oneshot mode: keep ws around only if we don't store it globally, transfer ownership to caller
      ws.LatestSb = null;
      ws.Dispose();
      ownsSb = true;
    }

    if (hash != null && !string.IsNullOrEmpty(expectedHash)
        && string.Equals(hash, expectedHash, StringComparison.OrdinalIgnoreCase)) {
      if (allowWarm) { lock (s_sessionLock) { if (s_warm != null) s_warm.InUse = false; } }
      else { firstSb.Dispose(); }
      return "{\"ok\":true,\"unchanged\":true,\"hash\":\"" + hash + "\""
        + ",\"width\":" + natW + ",\"height\":" + natH
        + ",\"nativeWidth\":" + natW + ",\"nativeHeight\":" + natH + "}";
    }
    if (hashOnly) {
      if (allowWarm) { lock (s_sessionLock) { if (s_warm != null) s_warm.InUse = false; } }
      else { firstSb.Dispose(); }
      if (hash == null) {
        return "{\"ok\":false,\"code\":\"hash_failed\",\"error\":\"cannot read the pixel buffer of a " + natW + "x" + natH + " frame\"}";
      }
      return "{\"ok\":true,\"hash\":\"" + hash + "\""
        + ",\"width\":" + natW + ",\"height\":" + natH
        + ",\"nativeWidth\":" + natW + ",\"nativeHeight\":" + natH + "}";
    }
    frameSb = firstSb;
    return null;
    } catch {
      ws.Dispose();
      throw;
    }
  }

  const int MaxFrameDrain = 4;

  static SoftwareBitmap DrainLatestFrame(WarmSession ws, out bool resized) {
    // Reset before dequeue so the event still signals any frame arriving after that dequeue.
    ws.FrameArrivedEvent.Reset();
    long unused;
    return DrainLatestFrame(ws, -1, out resized, out unused);
  }

  // The frame pool is bounded, but a compositor can refill it while a caller is draining it.
  // Keep only the latest eligible surface and copy it once; disposing an older WGC frame
  // returns that surface to the frame pool without paying for an intermediate CPU bitmap.
  static SoftwareBitmap DrainLatestFrame(WarmSession ws, long threshold, out bool resized, out long capturedAt) {
    resized = false;
    capturedAt = -1;
    Direct3D11CaptureFrame latest = null;
    try {
      for (int i = 0; i < MaxFrameDrain; i++) {
        Direct3D11CaptureFrame frame = ws.Pool.TryGetNextFrame();
        if (frame == null) break;
        try {
          SizeInt32 size = frame.ContentSize;
          if (size.Width != ws.Size.Width || size.Height != ws.Size.Height) {
            resized = true;
            return null;
          }
          if (threshold >= 0) {
            TimeSpan? relative = frame.SystemRelativeTime;
            if (!relative.HasValue || relative.Value.Ticks <= threshold || relative.Value.Ticks <= capturedAt) continue;
            capturedAt = relative.Value.Ticks;
          }
          if (latest != null) latest.Dispose();
          latest = frame;
          frame = null; // ownership moved to 'latest'
        } finally {
          if (frame != null) frame.Dispose();
        }
      }
      if (latest == null) return null;
      return WaitOp(SoftwareBitmap.CreateCopyFromSurfaceAsync(latest.Surface));
    } finally {
      if (latest != null) latest.Dispose();
    }
  }

  /**
   * `CAP|<hwnd>|<maxDim>|<timeoutMs>|<expectedHash>` — the optional 5th field is the `hash` the
   * caller saw last time. Uses the warm session cache when valid and event-driven FrameArrived
   * when cold; PrintWindow fallback ignores `expectedHash`.
   */
  static string CheckLegacyDelivery(long hwndVal, string reply) {
    if (s_warm == null) return reply; // one-shot or PrintWindow: never supplies a strict proof
    CaptureIdentity id;
    if (!s_warm.Closed && TryCaptureIdentity(new IntPtr(hwndVal), null, out id) && SameCaptureIdentity(id, s_warm.Identity)) return reply;
    lock (s_sessionLock) { DisposeWarmSessionLocked(); }
    return StrictFailure("window_changed", "the window changed before capture delivery");
  }

  static string CaptureOne(long hwndVal, int maxDim, int timeoutMs, string expectedHash, bool preferRaw = false) {
    SelectWarmSlot(hwndVal, null);
    string shmId = null;
    try {
      string reply = CaptureOneSelected(hwndVal, maxDim, timeoutMs, expectedHash, preferRaw, out shmId);
      string checkedReply = CheckLegacyDelivery(hwndVal, reply);
      if (!object.ReferenceEquals(checkedReply, reply) && shmId != null) {
        ReleaseShm(shmId);
        shmId = null;
      }
      return checkedReply;
    } finally { ReturnWarmSlot(); }
  }

  static string CaptureOneSelected(long hwndVal, int maxDim, int timeoutMs, string expectedHash, bool preferRaw, out string leasedShmId) {
    leasedShmId = null;
    IntPtr hwnd = new IntPtr(hwndVal);
    if (hwnd == IntPtr.Zero || !IsWindow(hwnd)) return "{\"ok\":false,\"code\":\"window_not_found\",\"error\":\"invalid hwnd\"}";
    if (IsIconic(hwnd)) return "{\"ok\":false,\"code\":\"window_minimized\",\"error\":\"cannot capture minimized window\"}";
    RECT rBefore;
    if (!GetBounds(hwnd, out rBefore)) return "{\"ok\":false,\"code\":\"no_rect\",\"error\":\"cannot read window bounds\"}";
    int bw = rBefore.Right - rBefore.Left;
    int bh = rBefore.Bottom - rBefore.Top;
    if (bw <= 1 || bh <= 1) return "{\"ok\":false,\"code\":\"no_rect\",\"error\":\"empty window bounds\"}";
    if (!GraphicsCaptureSession.IsSupported()) return CapturePrintWindow(hwnd, rBefore, bw, bh, maxDim, "WGC not supported");

    SoftwareBitmap sb = null;
    bool ownsSb = false;
    try {
      string hash; int natW, natH;
      string fastReply = AcquireFrame(hwnd, hwndVal, bw, bh, timeoutMs, expectedHash, false,
        out sb, out ownsSb, out hash, out natW, out natH);
      if (fastReply == "__FALLBACK_PRINTWINDOW__") {
        return CapturePrintWindow(hwnd, rBefore, bw, bh, maxDim, "no WGC frame arrived");
      }
      if (fastReply != null) return fastReply;

      int outW, outH;
      byte[] finalPng = null;
      string shmJson = null, shmId = null;
      int scaleMode = ScaleMode();
      try {
        if (preferRaw) {
          if (!WriteBgraToShm(sb, maxDim, out shmJson, out shmId, out outW, out outH)) {
            return "{\"ok\":false,\"code\":\"shm_full\",\"error\":\"shared memory slot limit reached\"}";
          }
        } else {
          finalPng = EncodeFramePng(sb, maxDim, scaleMode != SCALE_LEGACY, out outW, out outH);
        }
      } finally {
        if (ownsSb && sb != null) sb.Dispose();
        lock (s_sessionLock) {
          if (s_warm != null) {
            s_warm.InUse = false;
            s_warm.LastUsedTicks = Stopwatch.GetTimestamp();
          }
        }
      }
      RECT rAfter;
      if (GetBounds(hwnd, out rAfter)) {
        if ((rAfter.Right - rAfter.Left) != bw || (rAfter.Bottom - rAfter.Top) != bh) {
          if (shmId != null) ReleaseShm(shmId);
          lock (s_sessionLock) { DisposeWarmSessionLocked(); }
          return "{\"ok\":false,\"code\":\"window_changed\",\"error\":\"window bounds changed during capture\"}";
        }
      }
      if (shmJson != null) {
        leasedShmId = shmId;
        shmId = null;
        return "{\"ok\":true,\"method\":\"wgc\",\"width\":" + outW + ",\"height\":" + outH
          + ",\"nativeWidth\":" + natW + ",\"nativeHeight\":" + natH
          + (hash != null ? ",\"hash\":\"" + hash + "\"" : "")
          + ",\"scaleMode\":\"" + ScaleModeName(scaleMode) + "\""
          + ",\"rect\":{\"x\":" + rBefore.Left + ",\"y\":" + rBefore.Top + ",\"w\":" + bw + ",\"h\":" + bh + "}"
          + ",\"shm\":" + shmJson + "}";
      }
      string b64 = Convert.ToBase64String(finalPng);
      return "{\"ok\":true,\"method\":\"wgc\",\"width\":" + outW + ",\"height\":" + outH
        + ",\"nativeWidth\":" + natW + ",\"nativeHeight\":" + natH
        + (hash != null ? ",\"hash\":\"" + hash + "\"" : "")
        + ",\"scaleMode\":\"" + ScaleModeName(scaleMode) + "\""
        + ",\"rect\":{\"x\":" + rBefore.Left + ",\"y\":" + rBefore.Top + ",\"w\":" + bw + ",\"h\":" + bh + "}"
        + ",\"pngBase64\":\"" + b64 + "\"}";
    } catch (Exception ex) {
      if (leasedShmId != null) { ReleaseShm(leasedShmId); leasedShmId = null; }
      if (ownsSb && sb != null) { try { sb.Dispose(); } catch { } }
      lock (s_sessionLock) {
        if (s_warm != null) s_warm.InUse = false;
        DisposeWarmSessionLocked();
      }
      if (!IsWindow(hwnd)) return "{\"ok\":false,\"code\":\"window_not_found\",\"error\":\"window closed during capture\"}";
      // Reset device only on genuine graphics error, then fall back seamlessly to PrintWindow.
      ResetDeviceIfLost(ex);
      return CapturePrintWindow(hwnd, rBefore, bw, bh, maxDim, ex.Message);
    }
  }

  /**
   * `CAPHASH|<hwnd>|<maxDim>|<timeoutMs>`: grab one frame and answer with its pixel hash only —
   * no PNG encode, no Base64, no scaling.
   */
  static string CaptureHash(long hwndVal, int maxDim, int timeoutMs) {
    SelectWarmSlot(hwndVal, null);
    try { return CheckLegacyDelivery(hwndVal, CaptureHashSelected(hwndVal, maxDim, timeoutMs)); }
    finally { ReturnWarmSlot(); }
  }

  static string CaptureHashSelected(long hwndVal, int maxDim, int timeoutMs) {
    IntPtr hwnd = new IntPtr(hwndVal);
    if (hwnd == IntPtr.Zero || !IsWindow(hwnd)) return "{\"ok\":false,\"code\":\"window_not_found\",\"error\":\"invalid hwnd\"}";
    if (IsIconic(hwnd)) return "{\"ok\":false,\"code\":\"window_minimized\",\"error\":\"cannot capture minimized window\"}";
    RECT rBefore;
    if (!GetBounds(hwnd, out rBefore)) return "{\"ok\":false,\"code\":\"no_rect\",\"error\":\"cannot read window bounds\"}";
    int bw = rBefore.Right - rBefore.Left;
    int bh = rBefore.Bottom - rBefore.Top;
    if (bw <= 1 || bh <= 1) return "{\"ok\":false,\"code\":\"no_rect\",\"error\":\"empty window bounds\"}";
    if (!GraphicsCaptureSession.IsSupported()) return "{\"ok\":false,\"code\":\"wgc_unsupported\",\"error\":\"Windows Graphics Capture not supported\"}";
    try {
      SoftwareBitmap sb; bool ownsSb; string hash; int natW, natH;
      return AcquireFrame(hwnd, hwndVal, bw, bh, timeoutMs, null, true,
        out sb, out ownsSb, out hash, out natW, out natH);
    } catch (Exception ex) {
      lock (s_sessionLock) {
        if (s_warm != null) s_warm.InUse = false;
        DisposeWarmSessionLocked();
      }
      if (!IsWindow(hwnd)) return "{\"ok\":false,\"code\":\"window_not_found\",\"error\":\"window closed during capture\"}";
      ResetDeviceIfLost(ex);
      return "{\"ok\":false,\"code\":\"wgc_error\",\"error\":\"" + J(ex.Message) + "\"}";
    }
  }

  const long MaxSafeSequence = 9007199254740991L;
  const int MaxStrictCapturePixels = 16 * 1024 * 1024;
  const long MaxQueuedAge100ns = 250 * TimeSpan.TicksPerMillisecond;
  const long MaxDeliveredAge100ns = 500 * TimeSpan.TicksPerMillisecond;
  const string StrictHashScheme = "wgc-bgra-mix64-v1";

  struct CaptureIdentity {
    public IntPtr Hwnd;
    public uint Process, Thread, Dpi, ClassAtom;
    public long ProcessStarted;
    public RECT Bounds;
  }

  static bool SameCaptureIdentity(CaptureIdentity a, CaptureIdentity b) {
    return a.Hwnd == b.Hwnd && a.Process == b.Process && a.Thread == b.Thread && a.Dpi == b.Dpi &&
      a.ClassAtom == b.ClassAtom && a.ProcessStarted == b.ProcessStarted &&
      a.Bounds.Left == b.Bounds.Left && a.Bounds.Top == b.Bounds.Top &&
      a.Bounds.Right == b.Bounds.Right && a.Bounds.Bottom == b.Bounds.Bottom;
  }

  static bool TryCaptureIdentity(IntPtr hwnd, string trustedExecutable, out CaptureIdentity identity) {
    identity = new CaptureIdentity();
    if (!IsWindow(hwnd) || !IsWindowVisible(hwnd) || IsIconic(hwnd) || GetAncestor(hwnd, 2) != hwnd) return false;
    int cloaked;
    if (DwmGetWindowAttributeInt(hwnd, 14u, out cloaked, sizeof(int)) != 0 || cloaked != 0) return false;
    uint pid;
    uint thread = GetWindowThreadProcessId(hwnd, out pid), atom = GetClassLong(hwnd, -32), dpi = GetDpiForWindow(hwnd);
    // Use only native physical DWM geometry here; the legacy GetWindowRect fallback can be DPI virtualized.
    if (thread == 0 || pid == 0 || atom == 0 || dpi == 0 ||
        DwmGetWindowAttribute(hwnd, 9u, out identity.Bounds, Marshal.SizeOf(typeof(RECT))) != 0 ||
        (long)identity.Bounds.Right - identity.Bounds.Left <= 1 || (long)identity.Bounds.Bottom - identity.Bounds.Top <= 1) return false;
    IntPtr owner = OpenProcess(0x1000, false, pid); // PROCESS_QUERY_LIMITED_INFORMATION; no execution rights.
    if (owner == IntPtr.Zero) return false;
    try {
      long processStarted, exited, kernel, user;
      if (!GetProcessTimes(owner, out processStarted, out exited, out kernel, out user) || processStarted <= 0 || exited != 0) return false;
      StringBuilder image = s_imagePathBuf;
      if (image == null) s_imagePathBuf = image = new StringBuilder(1024);
      else image.Clear();
      int capacity = image.Capacity;
      bool gotName = QueryFullProcessImageName(owner, 0, image, ref capacity);
      if (!gotName && Marshal.GetLastWin32Error() == 122 && image.Capacity < 32768) {
        image.EnsureCapacity(32768);
        capacity = image.Capacity;
        gotName = QueryFullProcessImageName(owner, 0, image, ref capacity);
      }
      if (!gotName ||
          (trustedExecutable != null && !string.Equals(Path.GetFullPath(image.ToString()), trustedExecutable, StringComparison.OrdinalIgnoreCase))) return false;
      uint finalPid;
      if (GetWindowThreadProcessId(hwnd, out finalPid) != thread || finalPid != pid || GetClassLong(hwnd, -32) != atom) return false;
      identity.Hwnd = hwnd;
      identity.Process = pid; identity.Thread = thread; identity.ClassAtom = atom;
      identity.Dpi = dpi; identity.ProcessStarted = processStarted;
      return true;
    } finally { CloseHandle(owner); }
  }

  static long QueuedAt100ns() {
    long now = Stopwatch.GetTimestamp(), freq = Stopwatch.Frequency;
    return (now / freq) * TimeSpan.TicksPerSecond + ((now % freq) * TimeSpan.TicksPerSecond) / freq;
  }

  static bool Hex(string value, int length) {
    if (value.Length != length) return false;
    foreach (char c in value) if (!(c >= '0' && c <= '9') && !(c >= 'a' && c <= 'f')) return false;
    return true;
  }

  static string StrictFailure(string code, string diagnostic) {
    return "{\"ok\":false,\"code\":\"" + code + "\",\"error\":\"" + J(diagnostic) + "\"}";
  }

  sealed class CaptureCapacityException : Exception { }

  static WarmSession CreateStrictSession(CaptureIdentity identity, string lease) {
    GraphicsCaptureItem item = CreateItemForWindow(identity.Hwnd);
    SizeInt32 size = item.Size;
    if (size.Width <= 0 || size.Height <= 0 || (long)size.Width * size.Height > MaxStrictCapturePixels) return null;
    if (!RoomForNew(size.Width, size.Height)) throw new CaptureCapacityException();
    var w = new WarmSession {
      Hwnd = identity.Hwnd.ToInt64(), BoundsW = identity.Bounds.Right - identity.Bounds.Left,
      BoundsH = identity.Bounds.Bottom - identity.Bounds.Top, Identity = identity,
      Item = item, Size = size, Lease = lease, Generation = Guid.NewGuid().ToString("N"),
      LastUsedTicks = Stopwatch.GetTimestamp(), InUse = true, CapturedAt100ns = -1,
    };
    try {
      w.Pool = Direct3D11CaptureFramePool.CreateFreeThreaded(
        GetDevice(), DirectXPixelFormat.B8G8R8A8UIntNormalized, 2, w.Size);
      w.Session = w.Pool.CreateCaptureSession(w.Item);
      try { w.Session.IsCursorCaptureEnabled = false; } catch {}
      DisableCaptureBorder(w.Session);
      w.Subscribe();
      w.Session.StartCapture();
      return w;
    } catch {
      w.Dispose();
      throw;
    }
  }

  // Continuity for one bounded, non-blocking read attempt. Generation is a ticket, not a frame.
  sealed class TryAdmission {
    public readonly string Id, Signature;
    public readonly long At100ns, Deadline100ns;
    public TryAdmission(string id, string signature, long at100ns, int timeoutMs) {
      Id = id; Signature = signature; At100ns = at100ns;
      Deadline100ns = at100ns + timeoutMs * TimeSpan.TicksPerMillisecond;
    }
  }

  static bool ContinueTryAttempt(WarmSession ws, string id, string resumeGeneration, string sig,
      long admittedAt, int timeoutMs, out TryAdmission result) {
    result = null;
    if (resumeGeneration.Length != 0) {
      TryAdmission old = ws.TryAttempt;
      if (resumeGeneration != ws.Generation || old == null || old.Id != id || old.Signature != sig) return false;
      result = old;
      return true;
    }
    // The only valid repeat of a pending operation carries its generation, even before a proof.
    if (ws.TryAttempt != null && ws.TryAttempt.Id == id) return false;
    ws.TryAttempt = result = new TryAdmission(id, sig, admittedAt, timeoutMs);
    return true;
  }

  static long FreshThreshold(WarmSession session, bool sameBaseline, long firstAdmission) {
    return Math.Max(session.CapturedAt100ns, sameBaseline ? firstAdmission - MaxQueuedAge100ns : firstAdmission);
  }

  static string TryPending(long hwnd, string lease, TryAdmission attempt, string generation) {
    return "{\"ok\":false,\"fresh\":false,\"pending\":true,\"code\":\"fresh_pending\",\"hwnd\":" + hwnd +
      ",\"leaseId\":\"" + lease + "\",\"attemptId\":\"" + attempt.Id + "\",\"attemptGeneration\":\"" + generation + "\"}";
  }

  // Stdio-only internal protocol. The host's existing per-window grant is still the authority.
  // Supplying an executable is not consent; this revalidates the host-authorized executable
  // and a stable native window identity, including actual process creation time.
  static string CaptureStrict(string line, bool nonblocking) {
    if (line.Length > 12000) return StrictFailure("bad_arg", "invalid fresh capture request");
    string[] fields = line.Split('|');
    long hwndVal, priorSequence = 0;
    int maxDim, timeoutMs;
    if (fields.Length != (nonblocking ? 12 : 10) ||
        (nonblocking && (!Hex(fields[10], 32) || (fields[11].Length != 0 && !Hex(fields[11], 32)))) ||
        !long.TryParse(fields[1], out hwndVal) || hwndVal <= 0 || hwndVal > uint.MaxValue ||
        !int.TryParse(fields[2], out maxDim) || maxDim < 64 || maxDim > 4096 ||
        !int.TryParse(fields[3], out timeoutMs) || timeoutMs < 1 || timeoutMs > 30000 ||
        (fields[4] != "hash" && fields[4] != "image" && fields[4] != "shm") || !Hex(fields[5], 32) ||
        (fields[7].Length != 0 && !Hex(fields[7], 32)) ||
        (fields[7].Length == 0 ? fields[8].Length != 0 :
          (!long.TryParse(fields[8], out priorSequence) || priorSequence <= 0 || priorSequence >= MaxSafeSequence)) ||
        (fields[9].Length != 0 && (priorSequence == 0 || !Hex(fields[9], 16))))
      return StrictFailure("bad_arg", "invalid fresh capture request");

    string trustedExecutable;
    try {
      var bytes = Convert.FromBase64String(fields[6]);
      trustedExecutable = new UTF8Encoding(false, true).GetString(bytes);
      if (trustedExecutable.Length == 0 || !Path.IsPathRooted(trustedExecutable))
        return StrictFailure("unverified_identity", "no host-verified executable path");
      trustedExecutable = Path.GetFullPath(trustedExecutable);
    } catch { return StrictFailure("unverified_identity", "no host-verified executable path"); }

    if (!Stopwatch.IsHighResolution)
      return StrictFailure("fresh_unsupported", "a monotonic capture clock is unavailable");
    var elapsed = Stopwatch.StartNew();
    long admittedAt = QueuedAt100ns();
    string lease = fields[5], prior = fields[7];
    string attemptId = nonblocking ? fields[10] : "", resume = nonblocking ? fields[11] : "";
    bool allowWarm = AllowWarmSession();
    if (nonblocking && !allowWarm) return StrictFailure("fresh_unsupported", "the native helper is in one-shot mode");
    TryAdmission attempt = null;
    var hwnd = new IntPtr(hwndVal);
    WarmSession ws = null;
    bool keep = false;
    bool refreshTtl = false;
    string shmId = null;
    SelectWarmSlot(hwndVal, lease);
    try {
      CaptureIdentity before, current;
      if (!TryCaptureIdentity(hwnd, trustedExecutable, out before)) {
        DropStrictLease(lease);
        return StrictFailure("unverified_identity", "the authorized window no longer has a verified native identity");
      }
      if (!GraphicsCaptureSession.IsSupported()) return StrictFailure("fresh_unsupported", "fresh WGC frames are unavailable");
      lock (s_sessionLock) {
        if (allowWarm && s_warm != null && !s_warm.Closed && !s_warm.Disposed && !s_warm.InUse &&
            s_warm.Lease == lease && SameCaptureIdentity(s_warm.Identity, before)) {
          if (prior.Length != 0 ? prior != s_warm.Generation || priorSequence != s_warm.Sequence : s_warm.Sequence != 0)
            return StrictFailure("window_changed", "the fresh capture generation or sequence no longer matches");
          ws = s_warm;
          ws.InUse = true;
        } else {
          bool sameLease = s_warm != null && s_warm.Lease == lease;
          if (sameLease) DisposeWarmSessionLocked();
          // Do not silently rebind an old wait to a reused HWND, replacement process or daemon,
          // or recreate it after expiry/eviction. A later authorized observation needs a new lease.
          if (sameLease || prior.Length != 0 || resume.Length != 0)
            return StrictFailure("window_changed", "the existing authorized capture session has changed or expired");
          DisposeWarmSessionLocked(); // release only the selected slot; unrelated leases remain parked
        }
      }
      bool createdNow = ws == null;
      if (ws == null) {
        ws = CreateStrictSession(before, lease);
        if (ws == null) return StrictFailure("fresh_unsupported", "the WGC window surface is unavailable or too large");
        if (allowWarm) { lock (s_sessionLock) { s_warm = ws; } }
      }
      // A subsequent poll may accept a newly dequeued frame later than its exact earlier
      // sample, even if it arrived just before this poll. A new session/baseline must be
      // composed after this request's QPC admission, never from retained bitmap/hash.
      if (nonblocking && !ContinueTryAttempt(ws, attemptId, resume,
          fields[2] + "|" + fields[4] + "|" + prior + "|" + fields[8] + "|" + fields[9],
          admittedAt, timeoutMs, out attempt))
        return StrictFailure("window_changed", "the pending native capture attempt changed or expired");
      Func<bool> inBudget = () => elapsed.ElapsedMilliseconds < timeoutMs &&
        (attempt == null || QueuedAt100ns() < attempt.Deadline100ns);
      long floorAt = attempt == null ? admittedAt : attempt.At100ns;
      bool sameBaseline = prior == ws.Generation;
      if (sameBaseline && priorSequence != ws.Sequence) return StrictFailure("no_fresh_frame", "capture sequence no longer matches the earlier sample");
      long threshold = FreshThreshold(ws, sameBaseline, floorAt);
      SoftwareBitmap chosen = null;
      long capturedAt = -1;
      bool waitedOnce = false;
      while (inBudget()) {
        if (ws.Closed || IsIconic(hwnd) || !IsWindowVisible(hwnd))
          return StrictFailure("window_changed", "the authorized window closed or is no longer visible");
        ws.FrameArrivedEvent.Reset();
        bool resized;
        chosen = DrainLatestFrame(ws, threshold, out resized, out capturedAt);
        if (resized) return StrictFailure("window_changed", "the window surface changed size during capture");
        if (chosen != null) break;
        long remaining = attempt == null
          ? timeoutMs - elapsed.ElapsedMilliseconds
          : Math.Min(timeoutMs - elapsed.ElapsedMilliseconds, (attempt.Deadline100ns - QueuedAt100ns()) / TimeSpan.TicksPerMillisecond);
        if (nonblocking) {
          if (waitedOnce || remaining <= 1) break;
          waitedOnce = true;
          ws.FrameArrivedEvent.Wait((int)Math.Min(createdNow ? 12L : 8L, remaining));
          continue;
        }
        if (remaining > 0) ws.FrameArrivedEvent.Wait((int)Math.Min(50, remaining));
      }
      if (chosen == null) {
        keep = true;
        if (nonblocking && inBudget()) {
          if (waitedOnce && (ws.Closed || !TryCaptureIdentity(hwnd, trustedExecutable, out current) || !SameCaptureIdentity(before, current))) {
            keep = false;
            return StrictFailure("window_changed", "the authorized window changed while the frame was pending");
          }
          if (inBudget()) { refreshTtl = true; return TryPending(hwndVal, lease, attempt, ws.Generation); }
        }
        ws.TryAttempt = null;
        return StrictFailure("no_fresh_frame", "no newly composed frame arrived within the capture budget");
      }
      using (chosen) {
        if (capturedAt <= threshold || capturedAt > QueuedAt100ns() || !inBudget())
          return StrictFailure("no_fresh_frame", "capture timing was not confirmed within the budget");
        if (!TryCaptureIdentity(hwnd, trustedExecutable, out current) || !SameCaptureIdentity(before, current) || ws.Closed)
          return StrictFailure("window_changed", "the authorized window identity, bounds or DPI changed during capture");
        string hash = HashSoftwareBitmap(chosen);
        if (!Hex(hash ?? "", 16)) return StrictFailure("hash_failed", "fresh frame pixels could not be verified");
        if (ws.Sequence >= MaxSafeSequence) return StrictFailure("fresh_unsupported", "fresh frame sequence exhausted");
        long sequence = ws.Sequence + 1;
        bool unchanged = sameBaseline && fields[9].Length > 0 && fields[9] == hash;
        bool wantShm = fields[4] == "shm" && !unchanged;
        bool image = fields[4] == "image" && !unchanged;
        int width = chosen.PixelWidth, height = chosen.PixelHeight;
        string shmJson = null;
        if (wantShm) {
          if (!WriteBgraToShm(chosen, maxDim, out shmJson, out shmId, out width, out height)) {
            shmJson = null; shmId = null; image = true;
          }
        }
        string png = image ? Convert.ToBase64String(EncodeFramePng(chosen, maxDim, ScaleMode() != SCALE_LEGACY, out width, out height)) : null;
        if (!inBudget() || QueuedAt100ns() - capturedAt > MaxDeliveredAge100ns) {
          if (shmId != null) { ReleaseShm(shmId); shmId = null; }
          return StrictFailure("no_fresh_frame", "fresh frame processing exceeded the capture budget");
        }
        if (!TryCaptureIdentity(hwnd, trustedExecutable, out current) || !SameCaptureIdentity(before, current) || ws.Closed) {
          if (shmId != null) { ReleaseShm(shmId); shmId = null; }
          return StrictFailure("window_changed", "the authorized window identity, bounds or DPI changed before delivery");
        }
        if (!inBudget() || QueuedAt100ns() - capturedAt > MaxDeliveredAge100ns) {
          if (shmId != null) { ReleaseShm(shmId); shmId = null; }
          return StrictFailure("no_fresh_frame", "fresh frame authorization checks exceeded the capture budget");
        }
        ws.TryAttempt = null;
        ws.Sequence = sequence;
        ws.CapturedAt100ns = capturedAt;
        keep = true;
        refreshTtl = true;
        string deliveredShm = shmId;
        shmId = null;
        return "{\"ok\":true,\"method\":\"wgc\",\"fresh\":true,\"sessionGeneration\":\"" + ws.Generation +
          "\",\"sequence\":" + sequence + ",\"hwnd\":" + hwndVal + ",\"leaseId\":\"" + lease +
          "\"" + (nonblocking ? ",\"attemptId\":\"" + attemptId + "\"" : "") +
          ",\"hashScheme\":\"" + StrictHashScheme + "\",\"hash\":\"" + hash + "\"" +
          (unchanged ? ",\"unchanged\":true" : "") + ",\"width\":" + width + ",\"height\":" + height +
          ",\"nativeWidth\":" + chosen.PixelWidth + ",\"nativeHeight\":" + chosen.PixelHeight +
          ",\"rect\":{\"x\":" + current.Bounds.Left + ",\"y\":" + current.Bounds.Top + ",\"w\":" +
          (current.Bounds.Right - current.Bounds.Left) + ",\"h\":" + (current.Bounds.Bottom - current.Bounds.Top) + "}" +
          (shmJson != null ? ",\"shm\":" + shmJson : "") +
          (image ? ",\"pngBase64\":\"" + png + "\"" : "") + "}";
      }
    } catch (CaptureCapacityException) {
      if (shmId != null) { ReleaseShm(shmId); shmId = null; }
      return StrictFailure("capture_capacity", "WGC session or native surface budget is exhausted");
    } catch (Exception ex) {
      if (shmId != null) { ReleaseShm(shmId); shmId = null; }
      ResetDeviceIfLost(ex);
      DropStrictLease(lease);
      return StrictFailure("fresh_unsupported", "the helper could not verify a fresh WGC sample");
    } finally {
      if (shmId != null) { ReleaseShm(shmId); shmId = null; }
      if (ws != null) {
        lock (s_sessionLock) {
          if (!object.ReferenceEquals(s_warm, ws) || !keep) {
            if (object.ReferenceEquals(s_warm, ws)) DisposeWarmSessionLocked();
            else ws.Dispose();
          } else {
            if (refreshTtl) ws.LastUsedTicks = Stopwatch.GetTimestamp();
            ws.InUse = false;
          }
        }
      }
      ReturnWarmSlot();
    }
  }

  static string CaptureRoiHash(string line) {
    string[] p = line.Split('|');
    long hwndVal = 0; int maxDim = 0; int timeoutMs = 4000;
    if (p.Length < 5 || p.Length > 6) return StrictFailure("bad_arg", "expected CAPROIH|<hwnd>|<maxDim>|<timeoutMs>|<x,y,w,h>|[expectedHash]");
    if (!long.TryParse(p[1], out hwndVal) || hwndVal <= 0 || hwndVal > uint.MaxValue) return StrictFailure("window_not_found", "invalid hwnd");
    int.TryParse(p[2], out maxDim);
    int.TryParse(p[3], out timeoutMs);
    if (timeoutMs < 500) timeoutMs = 500;
    if (timeoutMs > 15000) timeoutMs = 15000;
    string[] rc = p[4].Split(',');
    int rx, ry, rw, rh;
    if (rc.Length != 4 || !int.TryParse(rc[0], out rx) || !int.TryParse(rc[1], out ry)
        || !int.TryParse(rc[2], out rw) || !int.TryParse(rc[3], out rh)
        || rx < 0 || ry < 0 || rw <= 0 || rh <= 0) return StrictFailure("bad_arg", "invalid roi");
    string expected = p.Length >= 6 ? p[5] : "";
    if (expected.Length != 0 && !Hex(expected.ToLowerInvariant(), 16)) return StrictFailure("bad_arg", "invalid expectedHash");
    SelectWarmSlot(hwndVal, null);
    try {
      IntPtr hwnd = new IntPtr(hwndVal);
      if (!IsWindow(hwnd)) return StrictFailure("window_not_found", "invalid hwnd");
      if (IsIconic(hwnd)) return StrictFailure("window_minimized", "cannot capture minimized window");
      RECT rBefore;
      if (!GetBounds(hwnd, out rBefore)) return StrictFailure("no_rect", "cannot read window bounds");
      int bw = rBefore.Right - rBefore.Left, bh = rBefore.Bottom - rBefore.Top;
      if (bw <= 1 || bh <= 1) return StrictFailure("no_rect", "empty window bounds");
      if (!GraphicsCaptureSession.IsSupported()) return StrictFailure("wgc_unsupported", "Windows Graphics Capture not supported");
      SoftwareBitmap sb = null; bool ownsSb = false; string hash; int natW, natH;
      try {
        string fast = AcquireFrame(hwnd, hwndVal, bw, bh, timeoutMs, null, false, out sb, out ownsSb, out hash, out natW, out natH);
        if (fast == "__FALLBACK_PRINTWINDOW__") return StrictFailure("no_frame", "no WGC frame arrived");
        if (fast != null) return fast;
        int outW, outH;
        TargetDims(natW, natH, maxDim, out outW, out outH);
        if (rx >= outW || ry >= outH) return StrictFailure("bad_arg", "roi outside frame bounds");
        double sx = (double)natW / outW, sy = (double)natH / outH;
        int cx = Math.Max(0, Math.Min(natW - 1, (int)Math.Floor(rx * sx)));
        int cy = Math.Max(0, Math.Min(natH - 1, (int)Math.Floor(ry * sy)));
        int cw = Math.Max(1, Math.Min(natW - cx, (int)Math.Ceiling(rw * sx)));
        int ch = Math.Max(1, Math.Min(natH - cy, (int)Math.Ceiling(rh * sy)));
        string roiHash = HashSoftwareBitmapRect(sb, new Rectangle(cx, cy, cw, ch));
        if (!Hex(roiHash ?? "", 16)) return StrictFailure("hash_failed", "roi hash failed");
        bool unchanged = expected.Length == 16 && string.Equals(roiHash, expected, StringComparison.OrdinalIgnoreCase);
        return CheckLegacyDelivery(hwndVal, "{\"ok\":true,\"roiHash\":\"" + roiHash + "\",\"hash\":\"" + (hash ?? "") + "\""
          + ",\"unchanged\":" + (unchanged ? "true" : "false")
          + ",\"width\":" + outW + ",\"height\":" + outH
          + ",\"nativeWidth\":" + natW + ",\"nativeHeight\":" + natH + "}");
      } finally {
        if (ownsSb && sb != null) { try { sb.Dispose(); } catch { } }
        lock (s_sessionLock) { if (s_warm != null) { s_warm.InUse = false; s_warm.LastUsedTicks = Stopwatch.GetTimestamp(); } }
      }
    } catch (Exception ex) {
      ResetDeviceIfLost(ex);
      return StrictFailure("wgc_error", ex.Message);
    } finally { ReturnWarmSlot(); }
  }

  static bool DropStrictLease(string lease) {
    lock (s_sessionLock) {
      if (s_warm != null && s_warm.Lease == lease) { DisposeWarmSessionLocked(); return true; }
      for (int i = 0; i < s_parked.Count; i++)
        if (s_parked[i].Lease == lease) { RemoveParkedLocked(i); return true; }
      return false;
    }
  }


  static int Main(string[] args) {
    Console.OutputEncoding = new UTF8Encoding(false);
    Console.InputEncoding = new UTF8Encoding(false);
    try { SetProcessDpiAwarenessContext(new IntPtr(-4)); } catch { try { SetProcessDPIAware(); } catch { } }
    if (args.Length >= 1 && string.Equals(args[0], "--daemon", StringComparison.OrdinalIgnoreCase)) {
      bool warmAllowed = AllowWarmSession();
      if (warmAllowed) EnsureIdleTimer();
      Console.WriteLine("{\"ready\":true,\"wgc\":true,\"capV2Try\":" + (warmAllowed ? "true" : "false") + ",\"capRaw\":" + (warmAllowed ? "true" : "false") + ",\"capV2Shm\":" + (warmAllowed ? "true" : "false") + ",\"wgcRoiHash\":true}");
      Console.Out.Flush();
      string line;
      while ((line = Console.ReadLine()) != null) {
        if (line.Length == 0) continue;
        if (line == "QUIT") break;
        if (line.StartsWith("CAPV2TRY|", StringComparison.Ordinal)) {
          Console.WriteLine(CaptureStrict(line, true));
          Console.Out.Flush();
        } else if (line.StartsWith("CAPV2|", StringComparison.Ordinal)) {
          Console.WriteLine(CaptureStrict(line, false));
          Console.Out.Flush();
        } else if (line.StartsWith("CAPV2DROP|", StringComparison.Ordinal)) {
          string lease = line.Substring("CAPV2DROP|".Length);
          Console.WriteLine(Hex(lease, 32)
            ? "{\"ok\":true,\"dropped\":" + (DropStrictLease(lease) ? "true" : "false") + "}"
            : StrictFailure("bad_arg", "invalid fresh capture lease"));
          Console.Out.Flush();
        } else if (line.StartsWith("CAPROIH|", StringComparison.Ordinal)) {
          Console.WriteLine(CaptureRoiHash(line));
          Console.Out.Flush();
        } else if (line.StartsWith("CAPHASH|", StringComparison.Ordinal)) {
          // Tested before CAP| so the two request families can never be confused.
          string[] ph = line.Split('|');
          long hwndH = 0; int maxDimH = 0; int timeoutH = 4000;
          if (ph.Length >= 2) long.TryParse(ph[1], out hwndH);
          if (ph.Length >= 3) int.TryParse(ph[2], out maxDimH);
          if (ph.Length >= 4) int.TryParse(ph[3], out timeoutH);
          if (timeoutH < 500) timeoutH = 500;
          if (timeoutH > 15000) timeoutH = 15000;
          string answer;
          try {
            answer = CaptureHash(hwndH, maxDimH, timeoutH);
          } catch (Exception ex) {
            // A hash request must never take the resident daemon down.
            answer = "{\"ok\":false,\"code\":\"hash_failed\",\"error\":\"" + J(ex.Message) + "\"}";
          }
          Console.WriteLine(answer);
          Console.Out.Flush();
        } else if (line.StartsWith("SHMREL|", StringComparison.Ordinal)) {
          string id = line.Substring("SHMREL|".Length);
          Console.WriteLine(Hex(id, 16)
            ? "{\"ok\":true,\"released\":" + (ReleaseShm(id) ? "true" : "false") + "}"
            : StrictFailure("bad_arg", "invalid shm id"));
          Console.Out.Flush();
        } else if (line.StartsWith("CAPRAW|", StringComparison.Ordinal) || line.StartsWith("CAP|", StringComparison.Ordinal)) {
          bool isRaw = line.StartsWith("CAPRAW|", StringComparison.Ordinal);
          string[] p = line.Split('|');
          long hwnd = 0; int maxDim = 0; int timeoutMs = 4000;
          string expectedHash = null;
          if (p.Length >= 2) long.TryParse(p[1], out hwnd);
          if (p.Length >= 3) int.TryParse(p[2], out maxDim);
          if (p.Length >= 4) int.TryParse(p[3], out timeoutMs);
          // 5th field: the hash from the previous capture. An empty field means "not provided".
          if (p.Length >= 5 && p[4].Length > 0) expectedHash = p[4];
          if (timeoutMs < 500) timeoutMs = 500;
          if (timeoutMs > 15000) timeoutMs = 15000;
          Console.WriteLine(CaptureOne(hwnd, maxDim, timeoutMs, expectedHash, isRaw));
          Console.Out.Flush();
        } else {
          Console.WriteLine("{\"ok\":false,\"code\":\"bad_cmd\",\"error\":\"expected CAP|<hwnd>|<maxDim>|<timeoutMs>|[expectedHash], CAPHASH|<hwnd>|<maxDim>|<timeoutMs> or QUIT\"}");
          Console.Out.Flush();
        }
      }
      try { if (s_idleTimer != null) { s_idleTimer.Dispose(); s_idleTimer = null; } } catch { }
      lock (s_sessionLock) { ClearSessionsLocked(); }
      lock (s_shmLock) { ClearShmLocked(); }
      try { if (s_device != null) s_device.Dispose(); } catch { }
      return 0;
    }
    if (args.Length < 1) {
      Console.WriteLine("{\"ok\":false,\"code\":\"bad_arg\",\"error\":\"usage: wgc.exe --daemon | wgc.exe <hwnd> [maxDim] [timeoutMs] [expectedHash]\"}");
      return 1;
    }
    long h0 = 0; int md0 = 0; int tm0 = 4000;
    string exp0 = null;
    long.TryParse(args[0], out h0);
    if (args.Length >= 2) int.TryParse(args[1], out md0);
    if (args.Length >= 3) int.TryParse(args[2], out tm0);
    if (args.Length >= 4 && args[3].Length > 0) exp0 = args[3];
    Console.WriteLine(CaptureOne(h0, md0, tm0, exp0));
    return 0;
  }
}
