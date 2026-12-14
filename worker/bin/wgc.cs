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

  static byte[] EncodeSoftwareBitmapPng(SoftwareBitmap sb) {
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

  static byte[] DownscalePng(byte[] pngBytes, int maxDim, out int outW, out int outH) {
    using (MemoryStream ms = new MemoryStream(pngBytes))
    using (Image src = Image.FromStream(ms)) {
      int sw = src.Width, sh = src.Height;
      int w = sw, h = sh;
      if (maxDim > 0) {
        if (w > maxDim) { h = (int)((long)h * maxDim / w); w = maxDim; }
        if (h > maxDim) { w = (int)((long)w * maxDim / h); h = maxDim; }
      }
      if (w < 2) w = 2;
      if (h < 2) h = 2;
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

  static string CaptureOne(long hwndVal, int maxDim, int timeoutMs) {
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
          Thread.Sleep(20);
        }
        if (sb == null) return CapturePrintWindow(hwnd, rBefore, bw, bh, maxDim, "no WGC frame arrived");
        byte[] rawPng;
        int natW, natH;
        try {
          natW = sb.PixelWidth;
          natH = sb.PixelHeight;
          rawPng = EncodeSoftwareBitmapPng(sb);
        } finally {
          sb.Dispose();
        }
        RECT rAfter;
        if (GetBounds(hwnd, out rAfter)) {
          if ((rAfter.Right - rAfter.Left) != bw || (rAfter.Bottom - rAfter.Top) != bh) {
            return "{\"ok\":false,\"code\":\"window_changed\",\"error\":\"window bounds changed during capture\"}";
          }
        }
        int outW, outH;
        byte[] finalPng = DownscalePng(rawPng, maxDim, out outW, out outH);
        string b64 = Convert.ToBase64String(finalPng);
        return "{\"ok\":true,\"method\":\"wgc\",\"width\":" + outW + ",\"height\":" + outH
          + ",\"nativeWidth\":" + natW + ",\"nativeHeight\":" + natH
          + ",\"rect\":{\"x\":" + rBefore.Left + ",\"y\":" + rBefore.Top + ",\"w\":" + bw + ",\"h\":" + bh + "}"
          + ",\"pngBase64\":\"" + b64 + "\"}";
      }
    } catch (Exception ex) {
      // Reset device on graphics error, then fall back seamlessly to PrintWindow(PW_RENDERFULLCONTENT).
      try { if (s_device != null) { s_device.Dispose(); s_device = null; } } catch { s_device = null; }
      return CapturePrintWindow(hwnd, rBefore, bw, bh, maxDim, ex.Message);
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
        if (line.StartsWith("CAP|", StringComparison.Ordinal)) {
          string[] p = line.Split('|');
          long hwnd = 0; int maxDim = 0; int timeoutMs = 4000;
          if (p.Length >= 2) long.TryParse(p[1], out hwnd);
          if (p.Length >= 3) int.TryParse(p[2], out maxDim);
          if (p.Length >= 4) int.TryParse(p[3], out timeoutMs);
          if (timeoutMs < 500) timeoutMs = 500;
          if (timeoutMs > 15000) timeoutMs = 15000;
          Console.WriteLine(CaptureOne(hwnd, maxDim, timeoutMs));
          Console.Out.Flush();
        } else {
          Console.WriteLine("{\"ok\":false,\"code\":\"bad_cmd\",\"error\":\"expected CAP|<hwnd>|<maxDim>|<timeoutMs> or QUIT\"}");
          Console.Out.Flush();
        }
      }
      try { if (s_device != null) s_device.Dispose(); } catch { }
      return 0;
    }
    if (args.Length < 1) {
      Console.WriteLine("{\"ok\":false,\"code\":\"bad_arg\",\"error\":\"usage: wgc.exe --daemon | wgc.exe <hwnd> [maxDim] [timeoutMs]\"}");
      return 1;
    }
    long h0 = 0; int md0 = 0; int tm0 = 4000;
    long.TryParse(args[0], out h0);
    if (args.Length >= 2) int.TryParse(args[1], out md0);
    if (args.Length >= 3) int.TryParse(args[2], out tm0);
    Console.WriteLine(CaptureOne(h0, md0, tm0));
    return 0;
  }
}
