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
   * replacing the old "encode native PNG -> decode -> GDI+ resize -> encode PNG again" chain
   * (which copied every pixel through three full-size buffers). No transform is attached when
   * maxDim<=0 or the frame already fits, so that case stays byte-identical to the old encoder.
   * Callers must treat a thrown exception as "transform unsupported" and fall back to
   * EncodeNativePng + DownscalePng.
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
   *   - `legacy` (default): encode the native PNG, then GDI+ HighQualityBicubic downscale it —
   *     exactly the pre-0.10.0 pipeline, i.e. byte-identical output (and therefore identical OCR).
   *   - `winrt`: one encoder pass with BitmapTransform(Fant). 1.3-2.2x faster on scaled captures,
   *     but a different resampler: benchmark/capture-parity.mjs measures the resulting OCR text
   *     drift (mean pixel delta < 1/255, yet some sub-10px label lines segment differently).
   *   - `auto`: try `winrt`, fall back to `legacy` whenever the transform is unavailable.
   * The default is `legacy` because OCR text stability outweighs ~40-120 ms per capture; pass
   * `DSH_NATIVE_UIA_WGC_SCALE=winrt` to opt in. The returned width/height/hash/PNG protocol is
   * identical in every mode.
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
   * Encode the frame at the requested size. `allowWinrt` false reproduces the pre-0.10.0 pipeline
   * (native PNG -> GDI+ HighQualityBicubic downscale); true tries the single-pass encoder first and
   * always falls back when the transform is refused or silently ignored. With no scaling required
   * both modes attach no transform, so their bytes are identical.
   */
  static byte[] EncodeFramePng(SoftwareBitmap sb, int maxDim, bool allowWinrt, out int outW, out int outH) {
    if (allowWinrt) {
      try {
        byte[] scaled = EncodeSoftwareBitmapPng(sb, maxDim, out outW, out outH);
        if (outW == sb.PixelWidth && outH == sb.PixelHeight) return scaled;
        int pngW, pngH;
        // Trust but verify: if the encoder ignored BitmapTransform we would report a size the image
        // does not have, so read the real size back out of the PNG IHDR before accepting it.
        if (TryReadPngSize(scaled, out pngW, out pngH) && pngW == outW && pngH == outH) return scaled;
      } catch {
        // Transform unsupported for this frame: fall through to the classic path.
      }
    }
    return DownscalePng(EncodeNativePng(sb), maxDim, out outW, out outH);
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
   * `CAP|<hwnd>|<maxDim>|<timeoutMs>|<expectedHash>` — the optional 5th field is the `hash` the
   * caller saw last time. When it still matches the current frame, this answers
   * `{"ok":true,"unchanged":true,"hash":...}` with no PNG encode, no Base64 and no resize, so a
   * same-frame poll costs one frame grab plus one hash instead of a full capture. An empty 5th
   * field means "not provided", i.e. exactly the old 4-field full capture. The PrintWindow
   * fallback ignores `expectedHash` (it has no hashable WGC frame).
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

    try {
      IDirect3DDevice dev = GetDevice();
      GraphicsCaptureItem item = CreateItemForWindow(hwnd);
      SizeInt32 sz = item.Size;
      if (sz.Width <= 0 || sz.Height <= 0) return "{\"ok\":false,\"code\":\"window_changed\",\"error\":\"empty WGC item size\"}";

      using (Direct3D11CaptureFramePool pool = Direct3D11CaptureFramePool.CreateFreeThreaded(
          dev, DirectXPixelFormat.B8G8R8A8UIntNormalized, 2, sz))
      using (GraphicsCaptureSession session = pool.CreateCaptureSession(item)) {
        try { session.IsCursorCaptureEnabled = false; } catch { }
        try {
          var prop = session.GetType().GetProperty("IsBorderRequired");
          if (prop != null && prop.CanWrite) prop.SetValue(session, false, null);
        } catch { }
        session.StartCapture();
        Stopwatch sw = Stopwatch.StartNew();
        SoftwareBitmap sb = null;
        while (sw.ElapsedMilliseconds < timeoutMs) {
          if (IsIconic(hwnd)) return "{\"ok\":false,\"code\":\"window_minimized\",\"error\":\"window minimized during capture\"}";
          using (Direct3D11CaptureFrame frame = pool.TryGetNextFrame()) {
            if (frame != null) {
              SizeInt32 csz = frame.ContentSize;
              if (csz.Width != sz.Width || csz.Height != sz.Height) {
                return "{\"ok\":false,\"code\":\"window_changed\",\"error\":\"window resized during capture\"}";
              }
              sb = WaitOp(SoftwareBitmap.CreateCopyFromSurfaceAsync(frame.Surface));
              break;
            }
          }
          // 5 ms (was 20 ms): the first frame of a fresh session lands on a vsync boundary, so a
          // 20 ms poll grain cost ~15 ms of every request. Sleeping only while waiting for a frame.
          Thread.Sleep(5);
        }
        if (sb == null) return CapturePrintWindow(hwnd, rBefore, bw, bh, maxDim, "no WGC frame arrived");
        int natW = sb.PixelWidth;
        int natH = sb.PixelHeight;
        // Hash the native pixels before encoding: one value backs both CAP's fast `unchanged`
        // reply and CAPHASH, and it is what the caller feeds back as `expectedHash`.
        string hash = null;
        try { hash = HashSoftwareBitmap(sb); } catch { hash = null; }
        if (hash != null && expectedHash != null && expectedHash.Length > 0
            && string.Equals(hash, expectedHash, StringComparison.OrdinalIgnoreCase)) {
          sb.Dispose();
          // Fast path: no PNG, no Base64. width/height are the native frame size the hash covers.
          return "{\"ok\":true,\"unchanged\":true,\"hash\":\"" + hash + "\""
            + ",\"width\":" + natW + ",\"height\":" + natH
            + ",\"nativeWidth\":" + natW + ",\"nativeHeight\":" + natH + "}";
        }
        int outW, outH;
        byte[] finalPng;
        int scaleMode = ScaleMode();
        try {
          finalPng = EncodeFramePng(sb, maxDim, scaleMode != SCALE_LEGACY, out outW, out outH);
        } finally {
          sb.Dispose();
        }
        RECT rAfter;
        if (GetBounds(hwnd, out rAfter)) {
          if ((rAfter.Right - rAfter.Left) != bw || (rAfter.Bottom - rAfter.Top) != bh) {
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
      }
    } catch (Exception ex) {
      // Reset device on graphics error, then fall back seamlessly to PrintWindow(PW_RENDERFULLCONTENT).
      try { if (s_device != null) { s_device.Dispose(); s_device = null; } } catch { s_device = null; }
      return CapturePrintWindow(hwnd, rBefore, bw, bh, maxDim, ex.Message);
    }
  }

  /**
   * `CAPHASH|<hwnd>|<maxDim>|<timeoutMs>`: grab one frame and answer with its pixel hash only —
   * no PNG encode, no Base64, no scaling (the hash always covers the native pixels, so the same
   * window at any maxDim yields the same hash). Used when a caller wants just "did it change?"
   * without any of the encode cost. `maxDim` is accepted for protocol symmetry but must not
   * influence the hash. Any failure returns the usual `{ok:false,code,error}` shape and never
   * terminates the daemon; PrintWindow is not attempted (it cannot produce a comparable hash).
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
      IDirect3DDevice dev = GetDevice();
      GraphicsCaptureItem item = CreateItemForWindow(hwnd);
      SizeInt32 sz = item.Size;
      if (sz.Width <= 0 || sz.Height <= 0) return "{\"ok\":false,\"code\":\"window_changed\",\"error\":\"empty WGC item size\"}";
      using (Direct3D11CaptureFramePool pool = Direct3D11CaptureFramePool.CreateFreeThreaded(
          dev, DirectXPixelFormat.B8G8R8A8UIntNormalized, 2, sz))
      using (GraphicsCaptureSession session = pool.CreateCaptureSession(item)) {
        try { session.IsCursorCaptureEnabled = false; } catch { }
        try {
          var prop = session.GetType().GetProperty("IsBorderRequired");
          if (prop != null && prop.CanWrite) prop.SetValue(session, false, null);
        } catch { }
        session.StartCapture();
        Stopwatch sw = Stopwatch.StartNew();
        SoftwareBitmap sb = null;
        while (sw.ElapsedMilliseconds < timeoutMs) {
          if (IsIconic(hwnd)) return "{\"ok\":false,\"code\":\"window_minimized\",\"error\":\"window minimized during capture\"}";
          using (Direct3D11CaptureFrame frame = pool.TryGetNextFrame()) {
            if (frame != null) {
              SizeInt32 csz = frame.ContentSize;
              if (csz.Width != sz.Width || csz.Height != sz.Height) {
                return "{\"ok\":false,\"code\":\"window_changed\",\"error\":\"window resized during capture\"}";
              }
              sb = WaitOp(SoftwareBitmap.CreateCopyFromSurfaceAsync(frame.Surface));
              break;
            }
          }
          // 5 ms (was 20 ms): the first frame of a fresh session lands on a vsync boundary, so a
          // 20 ms poll grain cost ~15 ms of every request. Sleeping only while waiting for a frame.
          Thread.Sleep(5);
        }
        if (sb == null) return "{\"ok\":false,\"code\":\"no_frame\",\"error\":\"no WGC frame arrived within " + timeoutMs + "ms\"}";
        int natW, natH;
        string hash;
        try {
          natW = sb.PixelWidth;
          natH = sb.PixelHeight;
          hash = HashSoftwareBitmap(sb);
        } finally {
          sb.Dispose();
        }
        if (hash == null) {
          return "{\"ok\":false,\"code\":\"hash_failed\",\"error\":\"cannot read the pixel buffer of a " + natW + "x" + natH + " frame\"}";
        }
        return "{\"ok\":true,\"hash\":\"" + hash + "\""
          + ",\"width\":" + natW + ",\"height\":" + natH
          + ",\"nativeWidth\":" + natW + ",\"nativeHeight\":" + natH + "}";
      }
    } catch (Exception ex) {
      try { if (s_device != null) { s_device.Dispose(); s_device = null; } } catch { s_device = null; }
      return "{\"ok\":false,\"code\":\"wgc_error\",\"error\":\"" + J(ex.Message) + "\"}";
    }
  }

  static int Main(string[] args) {
    Console.OutputEncoding = new UTF8Encoding(false);
    Console.InputEncoding = new UTF8Encoding(false);
    try { SetProcessDpiAwarenessContext(new IntPtr(-4)); } catch { try { SetProcessDPIAware(); } catch { } }
    if (args.Length >= 1 && string.Equals(args[0], "--daemon", StringComparison.OrdinalIgnoreCase)) {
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
