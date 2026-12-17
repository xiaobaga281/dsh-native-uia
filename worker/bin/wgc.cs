using System;
using System.IO;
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

class WgcTool {
  const uint RO_INIT_MULTITHREADED = 1;
  const int RPC_E_CHANGED_MODE = unchecked((int)0x80010106);
  const uint D3D_DRIVER_TYPE_HARDWARE = 1;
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

  static IDirect3DDevice s_device = null;
  static readonly object s_sessionLock = new object();
  static WarmSession s_warm = null;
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
    public long LastUsedTicks;
    public bool InUse;
    public volatile bool Closed;
    public bool Disposed;
    public readonly ManualResetEventSlim FrameArrivedEvent = new ManualResetEventSlim(false);

    public void Dispose() {
      if (Disposed) return;
      Disposed = true;
      Closed = true;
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

  static bool AllowWarmSession() {
    string raw = null;
    try { raw = Environment.GetEnvironmentVariable("DSH_NATIVE_UIA_WGC_SESSION"); } catch { }
    return !string.Equals((raw ?? "").Trim(), "oneshot", StringComparison.OrdinalIgnoreCase);
  }

  static void EnsureIdleTimer() {
    if (s_idleTimer != null) return;
    s_idleTimer = new System.Threading.Timer(delegate(object state) {
      lock (s_sessionLock) {
        if (s_warm != null && !s_warm.InUse) {
          long elapsedTicks = Stopwatch.GetTimestamp() - s_warm.LastUsedTicks;
          if (elapsedTicks > Stopwatch.Frequency * 3L) {
            DisposeWarmSessionLocked();
          }
        }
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
      Marshal.ThrowExceptionForHR(D3D11CreateDevice(
        IntPtr.Zero, D3D_DRIVER_TYPE_HARDWARE, IntPtr.Zero, D3D11_CREATE_DEVICE_BGRA_SUPPORT,
        IntPtr.Zero, 0u, D3D11_SDK_VERSION, out d3dDevice, out fl, out immediateContext));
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
    int w = sb.PixelWidth, h = sb.PixelHeight;
    int rowBytes = w * 4;
    if (rowBytes <= 0 || h <= 0) return null;
    byte[] row = new byte[rowBytes];
    ulong hash = 0x9E3779B97F4A7C15UL;
    using (BitmapBuffer buffer = sb.LockBuffer(BitmapBufferAccessMode.Read))
    using (IMemoryBufferReference reference = buffer.CreateReference()) {
      BitmapPlaneDescription desc = buffer.GetPlaneDescription(0);
      // WinRT names this plane offset `StartIndex` (it is 0 for every WGC frame); a non-zero value
      // is treated as a byte offset and only accepted when the buffer is provably large enough.
      if (desc.Stride < rowBytes || desc.StartIndex < 0) return null;
      IMemoryBufferByteAccess access = (IMemoryBufferByteAccess)reference;
      IntPtr basePtr; uint capacity;
      Marshal.ThrowExceptionForHR(access.GetBuffer(out basePtr, out capacity));
      if (basePtr == IntPtr.Zero) return null;
      if ((long)desc.StartIndex + (long)desc.Stride * h > (long)capacity) return null;
      for (int y = 0; y < h; y++) {
        Marshal.Copy(IntPtr.Add(basePtr, desc.StartIndex + y * desc.Stride), row, 0, rowBytes);
        int i = 0;
        for (; i + 8 <= rowBytes; i += 8) hash = Mix64(hash, BitConverter.ToUInt64(row, i));
        for (; i < rowBytes; i++) hash = Mix64(hash, row[i]);
      }
    }
    // Fold the geometry in so a resized frame cannot collide with a same-content smaller one.
    hash = Mix64(hash, ((ulong)(uint)w << 32) | (uint)h);
    hash ^= hash >> 33; hash *= 0xFF51AFD7ED558CCDUL;
    hash ^= hash >> 33; hash *= 0xC4CEB9FE1A85EC53UL;
    hash ^= hash >> 33;
    return hash.ToString("x16");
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

    lock (s_sessionLock) {
      if (allowWarm && s_warm != null && !s_warm.Disposed && !s_warm.Closed
          && s_warm.Hwnd == hwndVal && s_warm.BoundsW == bw && s_warm.BoundsH == bh) {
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
        SoftwareBitmap drained = DrainLatestFrame(active, out resized);
        if (!resized && drained == null && string.IsNullOrEmpty(expectedHash)) {
          // Non-hash capture call right after an action: wait briefly (<= 12ms) in case a vsync commit is in flight.
          active.FrameArrivedEvent.Wait(12);
          drained = DrainLatestFrame(active, out resized);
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
      } catch {
        lock (s_sessionLock) {
          if (object.ReferenceEquals(s_warm, active)) DisposeWarmSessionLocked();
          else if (active != null) { active.InUse = false; active.Dispose(); }
        }
        active = null;
      }
    }

    // Cold session path (first capture for this window or after resize/close/idle reap).
    IDirect3DDevice dev = GetDevice();
    GraphicsCaptureItem item = CreateItemForWindow(hwnd);
    SizeInt32 sz = item.Size;
    if (sz.Width <= 0 || sz.Height <= 0) return "{\"ok\":false,\"code\":\"window_changed\",\"error\":\"empty WGC item size\"}";

    WarmSession ws = new WarmSession {
      Hwnd = hwndVal,
      BoundsW = bw,
      BoundsH = bh,
      Item = item,
      Size = sz,
      InUse = true,
      LastUsedTicks = Stopwatch.GetTimestamp(),
    };
    ws.Pool = Direct3D11CaptureFramePool.CreateFreeThreaded(
      dev, DirectXPixelFormat.B8G8R8A8UIntNormalized, 2, sz);
    ws.Session = ws.Pool.CreateCaptureSession(item);
    try { ws.Session.IsCursorCaptureEnabled = false; } catch { }
    try {
      var prop = ws.Session.GetType().GetProperty("IsBorderRequired");
      if (prop != null && prop.CanWrite) prop.SetValue(ws.Session, false, null);
    } catch { }
    ws.Pool.FrameArrived += delegate(Direct3D11CaptureFramePool sender, object args) {
      try { ws.FrameArrivedEvent.Set(); } catch { }
    };
    ws.Item.Closed += delegate(GraphicsCaptureItem sender, object args) {
      ws.Closed = true;
      try { ws.FrameArrivedEvent.Set(); } catch { }
    };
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
  }

  static SoftwareBitmap DrainLatestFrame(WarmSession ws, out bool resized) {
    resized = false;
    SoftwareBitmap latest = null;
    while (true) {
      Direct3D11CaptureFrame frame = ws.Pool.TryGetNextFrame();
      if (frame == null) break;
      using (frame) {
        SizeInt32 csz = frame.ContentSize;
        if (csz.Width != ws.Size.Width || csz.Height != ws.Size.Height) {
          resized = true;
          if (latest != null) { latest.Dispose(); latest = null; }
          break;
        }
        SoftwareBitmap copy = WaitOp(SoftwareBitmap.CreateCopyFromSurfaceAsync(frame.Surface));
        if (latest != null) latest.Dispose();
        latest = copy;
      }
    }
    ws.FrameArrivedEvent.Reset();
    return latest;
  }

  /**
   * `CAP|<hwnd>|<maxDim>|<timeoutMs>|<expectedHash>` — the optional 5th field is the `hash` the
   * caller saw last time. Uses the warm session cache when valid and event-driven FrameArrived
   * when cold; PrintWindow fallback ignores `expectedHash`.
   */
  static string CaptureOne(long hwndVal, int maxDim, int timeoutMs, string expectedHash) {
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
      byte[] finalPng;
      int scaleMode = ScaleMode();
      try {
        finalPng = EncodeFramePng(sb, maxDim, scaleMode != SCALE_LEGACY, out outW, out outH);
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
          lock (s_sessionLock) { DisposeWarmSessionLocked(); }
          return "{\"ok\":false,\"code\":\"window_changed\",\"error\":\"window bounds changed during capture\"}";
        }
      }
      string b64 = Convert.ToBase64String(finalPng);
      return "{\"ok\":true,\"method\":\"wgc\",\"width\":" + outW + ",\"height\":" + outH
        + ",\"nativeWidth\":" + natW + ",\"nativeHeight\":" + natH
        + (hash != null ? ",\"hash\":\"" + hash + "\"" : "")
        + ",\"scaleMode\":\"" + ScaleModeName(scaleMode) + "\""
        + ",\"rect\":{\"x\":" + rBefore.Left + ",\"y\":" + rBefore.Top + ",\"w\":" + bw + ",\"h\":" + bh + "}"
        + ",\"pngBase64\":\"" + b64 + "\"}";
    } catch (Exception ex) {
      if (ownsSb && sb != null) { try { sb.Dispose(); } catch { } }
      lock (s_sessionLock) {
        if (s_warm != null) s_warm.InUse = false;
        DisposeWarmSessionLocked();
      }
      if (!IsWindow(hwnd)) return "{\"ok\":false,\"code\":\"window_not_found\",\"error\":\"window closed during capture\"}";
      // Reset device only on genuine graphics error, then fall back seamlessly to PrintWindow.
      try { if (s_device != null) { s_device.Dispose(); s_device = null; } } catch { s_device = null; }
      return CapturePrintWindow(hwnd, rBefore, bw, bh, maxDim, ex.Message);
    }
  }

  /**
   * `CAPHASH|<hwnd>|<maxDim>|<timeoutMs>`: grab one frame and answer with its pixel hash only —
   * no PNG encode, no Base64, no scaling.
   */
  static string CaptureHash(long hwndVal, int maxDim, int timeoutMs) {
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
      try { if (s_device != null) { s_device.Dispose(); s_device = null; } } catch { s_device = null; }
      return "{\"ok\":false,\"code\":\"wgc_error\",\"error\":\"" + J(ex.Message) + "\"}";
    }
  }

  static int Main(string[] args) {
    Console.OutputEncoding = new UTF8Encoding(false);
    Console.InputEncoding = new UTF8Encoding(false);
    try { SetProcessDpiAwarenessContext(new IntPtr(-4)); } catch { try { SetProcessDPIAware(); } catch { } }
    if (args.Length >= 1 && string.Equals(args[0], "--daemon", StringComparison.OrdinalIgnoreCase)) {
      if (AllowWarmSession()) EnsureIdleTimer();
      Console.WriteLine("{\"ready\":true,\"wgc\":true}");
      Console.Out.Flush();
      string line;
      while ((line = Console.ReadLine()) != null) {
        if (line.Length == 0) continue;
        if (line == "QUIT") break;
        if (line.StartsWith("CAPHASH|", StringComparison.Ordinal)) {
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
        } else if (line.StartsWith("CAP|", StringComparison.Ordinal)) {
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
          Console.WriteLine(CaptureOne(hwnd, maxDim, timeoutMs, expectedHash));
          Console.Out.Flush();
        } else {
          Console.WriteLine("{\"ok\":false,\"code\":\"bad_cmd\",\"error\":\"expected CAP|<hwnd>|<maxDim>|<timeoutMs>|[expectedHash], CAPHASH|<hwnd>|<maxDim>|<timeoutMs> or QUIT\"}");
          Console.Out.Flush();
        }
      }
      try { if (s_idleTimer != null) { s_idleTimer.Dispose(); s_idleTimer = null; } } catch { }
      lock (s_sessionLock) { DisposeWarmSessionLocked(); }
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
