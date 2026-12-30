using System;
using System.IO;
using System.Text;
using System.Threading;
using System.Drawing;
using System.Drawing.Imaging;
using System.Drawing.Drawing2D;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using Windows.Foundation;
using Windows.Storage.Streams;
using Windows.Graphics.Imaging;
using Windows.Media.Ocr;
using Windows.Globalization;

class OcrTool {
  // The daemon resolves one request at a time on the main thread, so a single recognizer cache is
  // all that is needed. The only client (LineDaemon) keeps exactly one request in flight and
  // matches replies in order, so a worker pool would add threads and duplicate OcrEngine warm-up
  // without adding throughput.
  static Dictionary<string, OcrEngine> s_engines = new Dictionary<string, OcrEngine>(StringComparer.OrdinalIgnoreCase);
  static Dictionary<string, string> s_langAliases = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
  static List<string> s_engineOrder = new List<string>();
  const int MaxCachedEngines = 6;
  const int MaxLangAliases = 16;

  [ComImport]
  [Guid("5B0D3235-4DBA-4D44-865E-8F1D0E4FD04D")]
  [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IMemoryBufferByteAccess {
    [PreserveSig] int GetBuffer(out IntPtr buffer, out uint capacity);
  }
  [DllImport("kernel32.dll", EntryPoint = "RtlMoveMemory", ExactSpelling = true)]
  static extern void CopyMemory(IntPtr dst, IntPtr src, UIntPtr count);
  const uint ShmMagicBgra = 0x41524742u;
  const int ShmHeaderBytes = 16;
  const long MaxShmBytes = 64L * 1024 * 1024;

  static bool IsValidShmName(string name) {
    const string prefix = "Local\\yp_bgra_";
    if (string.IsNullOrEmpty(name) || !name.StartsWith(prefix, StringComparison.Ordinal)) return false;
    string[] parts = name.Substring(prefix.Length).Split('_');
    if (parts.Length != 3 || parts[0].Length == 0 || parts[1].Length == 0 || parts[2].Length != 16) return false;
    foreach (char c in parts[0]) if (c < '0' || c > '9') return false;
    foreach (char c in parts[1]) if (c < '0' || c > '9') return false;
    foreach (char c in parts[2]) if (!((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f'))) return false;
    return true;
  }

  static SoftwareBitmap DrawBitmapDirectToSoftwareBitmap(Bitmap src, Rectangle srcRect, int dw, int dh, bool highQualityModes) {
    SoftwareBitmap sb = new SoftwareBitmap(BitmapPixelFormat.Bgra8, dw, dh, BitmapAlphaMode.Premultiplied);
    try {
      using (BitmapBuffer buf = sb.LockBuffer(BitmapBufferAccessMode.Write))
      using (IMemoryBufferReference refObj = buf.CreateReference()) {
        BitmapPlaneDescription desc = buf.GetPlaneDescription(0);
        IMemoryBufferByteAccess access = (IMemoryBufferByteAccess)refObj;
        IntPtr dstPtr; uint cap;
        Marshal.ThrowExceptionForHR(access.GetBuffer(out dstPtr, out cap));
        if (dstPtr == IntPtr.Zero || desc.Stride < dw * 4 || (long)desc.StartIndex + (long)desc.Stride * dh > (long)cap)
          throw new InvalidOperationException("SoftwareBitmap buffer layout mismatch");
        using (var dst = new Bitmap(dw, dh, desc.Stride, PixelFormat.Format32bppPArgb, IntPtr.Add(dstPtr, desc.StartIndex)))
        using (var g = Graphics.FromImage(dst)) {
          g.CompositingMode = CompositingMode.SourceCopy;
          g.InterpolationMode = InterpolationMode.HighQualityBicubic;
          g.PixelOffsetMode = PixelOffsetMode.HighQuality;
          if (highQualityModes) {
            g.SmoothingMode = SmoothingMode.HighQuality;
            g.CompositingQuality = CompositingQuality.HighQuality;
          }
          g.DrawImage(src, new Rectangle(0, 0, dw, dh), srcRect, GraphicsUnit.Pixel);
        }
      }
      return sb;
    } catch {
      sb.Dispose();
      using (var dst = new Bitmap(dw, dh, PixelFormat.Format32bppPArgb)) {
        using (var g = Graphics.FromImage(dst)) {
          g.InterpolationMode = InterpolationMode.HighQualityBicubic;
          g.PixelOffsetMode = PixelOffsetMode.HighQuality;
          if (highQualityModes) {
            g.SmoothingMode = SmoothingMode.HighQuality;
            g.CompositingQuality = CompositingQuality.HighQuality;
          }
          g.DrawImage(src, new Rectangle(0, 0, dw, dh), srcRect, GraphicsUnit.Pixel);
        }
        return GdiToSoftwareBitmap(dst);
      }
    }
  }

  static SoftwareBitmap PrepareShmBitmap(string shmName, int width, int height, int stride, long totalBytes,
      Rectangle? crop, int upscale, out double effScale, out string scaler) {
    effScale = 1.0;
    if (!IsValidShmName(shmName) || width <= 0 || height <= 0 || width > 8192 || height > 8192
      || stride < width * 4 || totalBytes != ShmHeaderBytes + (long)stride * height || totalBytes > MaxShmBytes) {
      throw new InvalidOperationException("shm_open_failed: invalid shm descriptor");
    }
    Rectangle srcRect = crop.HasValue ? crop.Value : new Rectangle(0, 0, width, height);
    if (srcRect.X < 0 || srcRect.Y < 0 || srcRect.Width <= 0 || srcRect.Height <= 0
      || (long)srcRect.X + srcRect.Width > width || (long)srcRect.Y + srcRect.Height > height) {
      throw new ArgumentException("invalid OCR crop");
    }
    System.IO.MemoryMappedFiles.MemoryMappedFile mmf;
    try {
      mmf = System.IO.MemoryMappedFiles.MemoryMappedFile.OpenExisting(shmName, System.IO.MemoryMappedFiles.MemoryMappedFileRights.Read);
    } catch (Exception ex) {
      throw new InvalidOperationException("shm_open_failed: " + ex.Message);
    }
    using (mmf)
    using (var accessor = mmf.CreateViewAccessor(0, totalBytes, System.IO.MemoryMappedFiles.MemoryMappedFileAccess.Read)) {
      uint magic = accessor.ReadUInt32(0);
      int hw = accessor.ReadInt32(4), hh = accessor.ReadInt32(8), hs = accessor.ReadInt32(12);
      if (magic != ShmMagicBgra || hw != width || hh != height || hs != stride) {
        throw new InvalidOperationException("shm_open_failed: shm header mismatch");
      }
      int req = Math.Max(1, Math.Min(3, upscale));
      int maxDim = OcrTargetMaxEdge(req);
      double s = (double)req;
      if (srcRect.Width * s > maxDim) s = (double)maxDim / srcRect.Width;
      if (srcRect.Height * s > maxDim) s = Math.Min(s, (double)maxDim / srcRect.Height);
      bool added = false;
      try {
        accessor.SafeMemoryMappedViewHandle.DangerousAddRef(ref added);
        IntPtr pixelPtr = IntPtr.Add(accessor.SafeMemoryMappedViewHandle.DangerousGetHandle(), checked((int)accessor.PointerOffset + ShmHeaderBytes));
        if (!crop.HasValue && s <= 1.05) {
          scaler = "shm-none";
          SoftwareBitmap sb = new SoftwareBitmap(BitmapPixelFormat.Bgra8, width, height, BitmapAlphaMode.Premultiplied);
          try {
            int rowBytes = width * 4;
            using (BitmapBuffer buf = sb.LockBuffer(BitmapBufferAccessMode.Write))
            using (IMemoryBufferReference refObj = buf.CreateReference()) {
              BitmapPlaneDescription desc = buf.GetPlaneDescription(0);
              IMemoryBufferByteAccess access = (IMemoryBufferByteAccess)refObj;
              IntPtr dstPtr; uint cap;
              Marshal.ThrowExceptionForHR(access.GetBuffer(out dstPtr, out cap));
              if (dstPtr == IntPtr.Zero || desc.Stride < rowBytes || (long)desc.StartIndex + (long)desc.Stride * height > (long)cap)
                throw new InvalidOperationException("SoftwareBitmap buffer layout mismatch");
              IntPtr dstBase = IntPtr.Add(dstPtr, desc.StartIndex);
              if (desc.Stride == stride && stride == rowBytes) {
                CopyMemory(dstBase, pixelPtr, new UIntPtr((ulong)rowBytes * (ulong)height));
              } else {
                UIntPtr rowLen = new UIntPtr((ulong)rowBytes);
                for (int y = 0; y < height; y++) {
                  CopyMemory(IntPtr.Add(dstBase, y * desc.Stride), IntPtr.Add(pixelPtr, y * stride), rowLen);
                }
              }
            }
            return sb;
          } catch { sb.Dispose(); throw; }
        }
        int dw = Math.Max(1, (int)Math.Round(srcRect.Width * s));
        int dh = Math.Max(1, (int)Math.Round(srcRect.Height * s));
        effScale = (double)dw / srcRect.Width;
        scaler = crop.HasValue ? "shm-gdi-roi" : "shm-gdi";
        using (var src = new Bitmap(width, height, stride, PixelFormat.Format32bppPArgb, pixelPtr)) {
          return DrawBitmapDirectToSoftwareBitmap(src, srcRect, dw, dh, !crop.HasValue);
        }
      } finally {
        if (added) accessor.SafeMemoryMappedViewHandle.DangerousRelease();
      }
    }
  }

  static string J(string s) {
    if (s == null) return "";
    var sb = new StringBuilder(s.Length + 16);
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

  static TRes WaitOp<TRes>(IAsyncOperation<TRes> op) {
    if (op.Status == AsyncStatus.Started) {
      using (var mre = new ManualResetEventSlim(false)) {
        op.Completed = (info, status) => mre.Set();
        mre.Wait();
      }
    }
    if (op.Status == AsyncStatus.Error) throw op.ErrorCode;
    return op.GetResults();
  }

  static void WaitStore(DataWriterStoreOperation op) {
    if (op.Status == AsyncStatus.Started) {
      using (var mre = new ManualResetEventSlim(false)) {
        op.Completed = (info, status) => mre.Set();
        mre.Wait();
      }
    }
    if (op.Status == AsyncStatus.Error) throw op.ErrorCode;
    op.GetResults();
  }

  static OcrEngine GetEngine(string langReq) {
    string key = string.IsNullOrEmpty(langReq) ? "auto" : langReq.Trim();
    string resolved;
    OcrEngine cached;
    if (s_langAliases.TryGetValue(key, out resolved) && s_engines.TryGetValue(resolved, out cached) && cached != null) {
      return cached;
    }

    OcrEngine eng = null;
    if (!string.Equals(key, "auto", StringComparison.OrdinalIgnoreCase)) {
      try {
        var lang = new Language(key);
        if (OcrEngine.IsLanguageSupported(lang)) eng = OcrEngine.TryCreateFromLanguage(lang);
      } catch { }
      if (eng == null) {
        try {
          foreach (var avail in OcrEngine.AvailableRecognizerLanguages) {
            if (avail.LanguageTag.StartsWith(key, StringComparison.OrdinalIgnoreCase)) {
              eng = OcrEngine.TryCreateFromLanguage(avail);
              if (eng != null) break;
            }
          }
        } catch { }
      }
    }
    if (eng == null) {
      try { eng = OcrEngine.TryCreateFromUserProfileLanguages(); } catch { }
    }
    if (eng == null) {
      try {
        var zh = new Language("zh-Hans-CN");
        if (OcrEngine.IsLanguageSupported(zh)) eng = OcrEngine.TryCreateFromLanguage(zh);
      } catch { }
    }
    if (eng == null) {
      try {
        foreach (var avail in OcrEngine.AvailableRecognizerLanguages) {
          eng = OcrEngine.TryCreateFromLanguage(avail);
          if (eng != null) break;
        }
      } catch { }
    }
    if (eng != null) {
      string tag = eng.RecognizerLanguage != null && !string.IsNullOrEmpty(eng.RecognizerLanguage.LanguageTag)
        ? eng.RecognizerLanguage.LanguageTag : key;
      if (!s_engines.ContainsKey(tag)) {
        while (s_engineOrder.Count >= MaxCachedEngines) {
          string victim = s_engineOrder[0];
          s_engineOrder.RemoveAt(0);
          s_engines.Remove(victim);
        }
        s_engineOrder.Add(tag);
      }
      s_engines[tag] = eng;
      if (s_langAliases.Count >= MaxLangAliases && !s_langAliases.ContainsKey(key)) {
        s_langAliases.Clear();
      }
      s_langAliases[key] = tag;
    }
    return eng;
  }

  static string AvailableLanguagesJson() {
    var items = new List<string>();
    try {
      foreach (var avail in OcrEngine.AvailableRecognizerLanguages) {
        if (avail != null && !string.IsNullOrEmpty(avail.LanguageTag)) items.Add("\"" + J(avail.LanguageTag) + "\"");
      }
    } catch { }
    return "[" + string.Join(",", items.ToArray()) + "]";
  }

  // ---------------------------------------------------------------------------
  // Target long edge for upscaling.
  //
  // OcrEngine.MaxImageDimension (10000 on the benchmark host) is far above the useful resolution for
  // upscaled window captures: past ~2048 the extra pixels mostly cost recognition time without
  // improving small-text accuracy. DSH_NATIVE_UIA_OCR_MAX_EDGE overrides the target: unset ->
  // DefaultTargetMaxEdge, 0 -> the engine's MaxImageDimension (old behaviour), any other positive
  // value -> that ceiling (never above the engine limit). All upscale paths (GDI+ direct, WinRT
  // decode-time scaling, MaybeUpscale fallback) read the same target, and effScale stays dw/sw so
  // line/word coordinates keep dividing by the realized factor.
  // ---------------------------------------------------------------------------
  const string TargetMaxEdgeEnv = "DSH_NATIVE_UIA_OCR_MAX_EDGE";

  /** Default target long edge; set to 0 to keep the old OcrEngine.MaxImageDimension behaviour. */
  const int DefaultTargetMaxEdge = 2048;

  /** Long-edge ceiling for the upscaled bitmap: env override, else default (explicit upscale 3 allowed up to 3840), capped by the engine. */
  static int OcrTargetMaxEdge(int requestedScale = 2) {
    int engineMax = (int)OcrEngine.MaxImageDimension;
    if (engineMax <= 0) engineMax = 2600;
    int edge = DefaultTargetMaxEdge;
    bool hasEnv = false;
    string raw = null;
    try { raw = Environment.GetEnvironmentVariable(TargetMaxEdgeEnv); } catch { }
    if (!string.IsNullOrEmpty(raw)) {
      int parsed;
      if (int.TryParse(raw.Trim(), out parsed) && parsed >= 0) { edge = parsed; hasEnv = true; }
    }
    if (!hasEnv && requestedScale >= 3 && edge < 3840) edge = 3840;
    if (edge <= 0 || edge > engineMax) return engineMax;
    return edge;
  }

  static bool TryReadPngSize(byte[] png, out int width, out int height) {
    width = 0; height = 0;
    if (png == null || png.Length < 24) return false;
    if (png[0] != 137 || png[1] != 80 || png[2] != 78 || png[3] != 71) return false;
    if (png[4] != 13 || png[5] != 10 || png[6] != 26 || png[7] != 10) return false;
    if (png[12] != 'I' || png[13] != 'H' || png[14] != 'D' || png[15] != 'R') return false;
    long w = ((long)png[16] << 24) | ((long)png[17] << 16) | ((long)png[18] << 8) | png[19];
    long h = ((long)png[20] << 24) | ((long)png[21] << 16) | ((long)png[22] << 8) | png[23];
    if (w <= 0 || h <= 0 || w > 100000 || h > 100000) return false;
    width = (int)w; height = (int)h;
    return true;
  }

  static byte[] MaybeUpscale(byte[] pngBytes, int requestedScale, out double effScale) {
    if (requestedScale < 1) requestedScale = 1;
    if (requestedScale > 3) requestedScale = 3;
    effScale = 1.0;
    if (requestedScale <= 1) return pngBytes;
    int maxDim = OcrTargetMaxEdge(requestedScale);
    try {
      using (var msIn = new MemoryStream(pngBytes))
      using (var src = Image.FromStream(msIn)) {
        int sw = src.Width, sh = src.Height;
        if (sw <= 0 || sh <= 0) return pngBytes;
        double s = (double)requestedScale;
        if (sw * s > maxDim) s = (double)maxDim / (double)sw;
        if (sh * s > maxDim) s = Math.Min(s, (double)maxDim / (double)sh);
        if (s <= 1.05) return pngBytes;
        int dw = Math.Max(1, (int)Math.Round(sw * s));
        int dh = Math.Max(1, (int)Math.Round(sh * s));
        effScale = (double)dw / (double)sw;
        using (var dst = new Bitmap(dw, dh, PixelFormat.Format32bppArgb)) {
          using (var g = Graphics.FromImage(dst)) {
            g.InterpolationMode = InterpolationMode.HighQualityBicubic;
            g.SmoothingMode = SmoothingMode.HighQuality;
            g.PixelOffsetMode = PixelOffsetMode.HighQuality;
            g.CompositingQuality = CompositingQuality.HighQuality;
            g.DrawImage(src, new Rectangle(0, 0, dw, dh));
          }
          using (var msOut = new MemoryStream()) {
            dst.Save(msOut, ImageFormat.Png);
            return msOut.ToArray();
          }
        }
      }
    } catch {
      effScale = 1.0;
      return pngBytes;
    }
  }

  // ---------------------------------------------------------------------------
  // Scaling strategy: decode-time WinRT scaling vs direct GDI+ upscale.
  //
  // Default `auto` for window-sized images uses `UpscaleGdiToSoftwareBitmap`: GDI+ HighQualityBicubic
  // upscale directly into a SoftwareBitmap, skipping the old PNG encode + BitmapDecoder re-decode
  // (that round-trip cost ~300ms of a 1600x1111 capture's ~470ms). `DSH_NATIVE_UIA_OCR_GDI_DIRECT=0`
  // falls back to the old MaybeUpscale + decode path. For full-desktop images (>= 2500 long edge)
  // `auto` uses WinRT decode-time scaling (`BitmapTransform`, Fant), which is faster there and
  // passed the accuracy gate (see WinRtScaleAutoBands and the table below).
  //
  // DSH_NATIVE_UIA_OCR_SCALE selects the path:
  //   legacy        -> direct GDI+ upscale (same path as `auto` for window captures; never WinRT)
  //   winrt         -> decode-time scaling everywhere, no gate (A/B measurement / troubleshooting)
  //   unset / auto  -> direct GDI+ upscale, except the size bands that actually passed the
  //                    accuracy gate (WinRtScaleAutoBands below).
  //
  // Measured locally (3 repeats, mean normalized Levenshtein similarity of
  // the 9 known labels, upscale 2, the same real capture fed to both paths, 2560x1600 desktop):
  //     1440x1000   GDI 0.870 /  414ms    WinRT 0.850 / 170ms    (-0.020  fails -0.01)
  //     1600x1111   GDI 0.880 /  496ms    WinRT 0.830 / 182ms    (-0.050  fails -0.01)
  //     1928x1339   GDI 0.900 /  715ms    WinRT 0.870 / 227ms    (-0.030  fails -0.02)
  //     2560x1600   GDI 0.870 / 1312ms    WinRT 0.890 / 418ms    (+0.020  passes -0.02)
  // i.e. the decode-time scaler is ~3x cheaper but loses small-text accuracy on window captures
  // ("small8 Delta Echo Foxtrot" 0.68 -> 0.46), and only the full-desktop band improved. `auto`
  // therefore keeps GDI+ for window-sized images and enables decoder scaling for full-desktop
  // ones. upscale <= 1 never scales, so both paths are identical there.
  // Any WinRT failure on the scaled decode falls back to the GDI+ path; a failed decode is never
  // reported as a successful recognition.
  // ---------------------------------------------------------------------------

  const string ScaleModeEnv = "DSH_NATIVE_UIA_OCR_SCALE";

  /**
   * Source long-edge bands, {min, max} inclusive, where `auto` may hand the image to the
   * decode-time scaler. First matching band wins; an EMPTY array disables decoder scaling
   * completely.
   *
   * Only one band is enabled: full-desktop captures (>= 2500 long edge), the only tier that
   * passed the accuracy gate (+0.02 similarity, ~3x faster). Window captures (1440 / 1600 / 1928)
   * measured -0.02 / -0.05 / -0.03 with WinRT scaling and keep the GDI+ path.
   */
  static readonly int[][] WinRtScaleAutoBands = new int[][] {
    new int[] { 2500, int.MaxValue },
  };

  /** True when `auto` mode may scale this source image in the decoder instead of with GDI+. */
  static bool AutoAllowsWinRtScale(int srcLongEdge) {
    for (int i = 0; i < WinRtScaleAutoBands.Length; i++) {
      int[] band = WinRtScaleAutoBands[i];
      if (srcLongEdge >= band[0] && srcLongEdge <= band[1]) return true;
    }
    return false;
  }

  static string ReadScaleMode() {
    string raw = null;
    try { raw = Environment.GetEnvironmentVariable(ScaleModeEnv); } catch { }
    if (string.IsNullOrEmpty(raw)) return "auto";
    raw = raw.Trim().ToLowerInvariant();
    if (raw == "legacy" || raw == "gdi" || raw == "auto") return raw == "auto" ? "auto" : "legacy";
    if (raw == "winrt") return "winrt";
    return "auto";
  }

  /** Decode the PNG at its native size, no scaling. */
  static SoftwareBitmap DecodeOriginal(byte[] pngBytes) {
    using (var stream = new InMemoryRandomAccessStream()) {
      using (var dw = new DataWriter(stream.GetOutputStreamAt(0))) {
        dw.WriteBytes(pngBytes);
        WaitStore(dw.StoreAsync());
        dw.DetachStream();
      }
      stream.Seek(0);
      var dec = WaitOp(BitmapDecoder.CreateAsync(stream));
      return WaitOp(dec.GetSoftwareBitmapAsync(BitmapPixelFormat.Bgra8, BitmapAlphaMode.Premultiplied));
    }
  }

  /**
   * Decode straight into the upscaled bitmap: BitmapTransform asks the decoder for the target size,
   * so the pixels are never materialized at 1x and never re-encoded as PNG.
   *
   * Returns null when the auto gate says this image keeps the GDI+ path (no decode wasted: the source
   * dimensions come from the decoder header). Throws on genuine WinRT failures so the caller falls back.
   * effScale is the realized factor (scaled width / source width) the coordinate mapping divides by.
   */
  static SoftwareBitmap DecodeScaledWinRt(byte[] pngBytes, int requestedScale, string mode, out double effScale) {
    effScale = 1.0;
    int pw, ph;
    if (!string.Equals(mode, "winrt", StringComparison.OrdinalIgnoreCase)
        && TryReadPngSize(pngBytes, out pw, out ph)
        && !AutoAllowsWinRtScale(Math.Max(pw, ph))) {
      return null;
    }
    int maxDim = OcrTargetMaxEdge(requestedScale);
    using (var stream = new InMemoryRandomAccessStream()) {
      using (var dw = new DataWriter(stream.GetOutputStreamAt(0))) {
        dw.WriteBytes(pngBytes);
        WaitStore(dw.StoreAsync());
        dw.DetachStream();
      }
      stream.Seek(0);
      var dec = WaitOp(BitmapDecoder.CreateAsync(stream));
      int sw = (int)dec.PixelWidth;
      int sh = (int)dec.PixelHeight;
      if (sw <= 0 || sh <= 0) return null;
      if (!string.Equals(mode, "winrt", StringComparison.OrdinalIgnoreCase)
          && !AutoAllowsWinRtScale(Math.Max(sw, sh))) {
        return null;
      }
      double s = (double)requestedScale;
      if (sw * s > maxDim) s = (double)maxDim / (double)sw;
      if (sh * s > maxDim) s = Math.Min(s, (double)maxDim / (double)sh);
      if (s <= 1.05) {
        // The engine's own pixel ceiling (or the source itself) already forbids growing the image.
        return WaitOp(dec.GetSoftwareBitmapAsync(BitmapPixelFormat.Bgra8, BitmapAlphaMode.Premultiplied));
      }
      int dw2 = Math.Max(1, (int)Math.Round(sw * s));
      int dh2 = Math.Max(1, (int)Math.Round(sh * s));
      double eff = (double)dw2 / (double)sw;
      var transform = new BitmapTransform();
      transform.ScaledWidth = (uint)dw2;
      transform.ScaledHeight = (uint)dh2;
      transform.InterpolationMode = BitmapInterpolationMode.Fant;
      var bmp = WaitOp(dec.GetSoftwareBitmapAsync(BitmapPixelFormat.Bgra8, BitmapAlphaMode.Premultiplied,
        transform, ExifOrientationMode.IgnoreExifOrientation, ColorManagementMode.DoNotColorManage));
      if (bmp == null) return null;
      effScale = eff;
      return bmp;
    }
  }

  /**
   * Direct GDI+ HighQualityBicubic upscale -> WinRT SoftwareBitmap in memory, skipping the legacy
   * intermediate PNG encode + BitmapDecoder re-decode. Falls back cleanly to MaybeUpscale +
   * DecodeOriginal when disabled (`DSH_NATIVE_UIA_OCR_GDI_DIRECT=0`) or on error.
   */
  static SoftwareBitmap UpscaleGdiToSoftwareBitmap(byte[] pngBytes, int requestedScale, out double effScale) {
    effScale = 1.0;
    string directFlag = null;
    try { directFlag = Environment.GetEnvironmentVariable("DSH_NATIVE_UIA_OCR_GDI_DIRECT"); } catch { }
    if (string.Equals(directFlag, "0", StringComparison.OrdinalIgnoreCase) || requestedScale <= 1) {
      byte[] leg = MaybeUpscale(pngBytes, requestedScale, out effScale);
      return DecodeOriginal(leg);
    }
    int maxDim = OcrTargetMaxEdge(requestedScale);
    try {
      using (var msIn = new MemoryStream(pngBytes))
      using (var src = Image.FromStream(msIn)) {
        Bitmap srcBmp = src as Bitmap;
        int sw = src.Width, sh = src.Height;
        if (sw <= 0 || sh <= 0) return DecodeOriginal(pngBytes);
        double s = (double)requestedScale;
        if (sw * s > maxDim) s = (double)maxDim / (double)sw;
        if (sh * s > maxDim) s = Math.Min(s, (double)maxDim / (double)sh);
        if (s <= 1.05) return DecodeOriginal(pngBytes);
        int dw = Math.Max(1, (int)Math.Round(sw * s));
        int dh = Math.Max(1, (int)Math.Round(sh * s));
        effScale = (double)dw / (double)sw;
        if (srcBmp != null) {
          return DrawBitmapDirectToSoftwareBitmap(srcBmp, new Rectangle(0, 0, sw, sh), dw, dh, true);
        }
        using (var dst = new Bitmap(dw, dh, PixelFormat.Format32bppPArgb)) {
          using (var g = Graphics.FromImage(dst)) {
            g.InterpolationMode = InterpolationMode.HighQualityBicubic;
            g.SmoothingMode = SmoothingMode.HighQuality;
            g.PixelOffsetMode = PixelOffsetMode.HighQuality;
            g.CompositingQuality = CompositingQuality.HighQuality;
            g.DrawImage(src, new Rectangle(0, 0, dw, dh));
          }
          return GdiToSoftwareBitmap(dst);
        }
      }
    } catch {
      effScale = 1.0;
      byte[] fallback = MaybeUpscale(pngBytes, requestedScale, out effScale);
      return DecodeOriginal(fallback);
    }
  }

  /**
   * The bitmap the recognizer reads plus the factor its coordinates are divided by.
   * scaler records the path actually used: "none" (upscale <= 1, both paths are the same decode),
   * "winrt" (decode-time scaling) or "gdi" (direct GDI+ upscale -> SoftwareBitmap, zero PNG re-encode).
   */
  static SoftwareBitmap PrepareBitmap(byte[] rawData, int upscale, out double effScale, out string scaler) {
    int requested = upscale;
    if (requested < 1) requested = 1;
    if (requested > 3) requested = 3;
    effScale = 1.0;
    if (requested <= 1) {
      scaler = "none";
      return DecodeOriginal(rawData);
    }

    string mode = ReadScaleMode();
    if (!string.Equals(mode, "legacy", StringComparison.OrdinalIgnoreCase)) {
      try {
        double winrtEff;
        SoftwareBitmap scaled = DecodeScaledWinRt(rawData, requested, mode, out winrtEff);
        if (scaled != null) {
          effScale = winrtEff;
          scaler = "winrt";
          return scaled;
        }
      } catch {
        // Older WinRT, a missing BitmapTransform/InterpolationMode member, no Fant support or a
        // decode-time scaling failure: keep the image and let the legacy path recognize it.
      }
    }
    scaler = "gdi";
    return UpscaleGdiToSoftwareBitmap(rawData, requested, out effScale);
  }

  static SoftwareBitmap GdiToSoftwareBitmap(Bitmap dst) {
    int dw = dst.Width, dh = dst.Height;
    SoftwareBitmap sb = new SoftwareBitmap(BitmapPixelFormat.Bgra8, dw, dh, BitmapAlphaMode.Premultiplied);
    BitmapData bd = dst.LockBits(new Rectangle(0, 0, dw, dh), ImageLockMode.ReadOnly, PixelFormat.Format32bppPArgb);
    try {
      int rowBytes = dw * 4;
      using (BitmapBuffer buf = sb.LockBuffer(BitmapBufferAccessMode.Write))
      using (IMemoryBufferReference refObj = buf.CreateReference()) {
        BitmapPlaneDescription desc = buf.GetPlaneDescription(0);
        IMemoryBufferByteAccess access = (IMemoryBufferByteAccess)refObj;
        IntPtr dstPtr; uint cap;
        Marshal.ThrowExceptionForHR(access.GetBuffer(out dstPtr, out cap));
        if (dstPtr == IntPtr.Zero || desc.Stride < rowBytes || (long)desc.StartIndex + (long)desc.Stride * dh > (long)cap) {
          throw new InvalidOperationException("SoftwareBitmap buffer layout mismatch");
        }
        IntPtr dstBase = IntPtr.Add(dstPtr, desc.StartIndex);
        if (bd.Stride == rowBytes && desc.Stride == rowBytes) {
          CopyMemory(dstBase, bd.Scan0, new UIntPtr((ulong)rowBytes * (ulong)dh));
        } else {
          UIntPtr rowLen = new UIntPtr((ulong)rowBytes);
          for (int y = 0; y < dh; y++) {
            CopyMemory(IntPtr.Add(dstBase, y * desc.Stride), IntPtr.Add(bd.Scan0, y * bd.Stride), rowLen);
          }
        }
      }
      return sb;
    } catch {
      sb.Dispose();
      throw;
    } finally {
      dst.UnlockBits(bd);
    }
  }

  static ulong Mix64(ulong h, ulong v) {
    h ^= v * 0x9E3779B97F4A7C15UL;
    h = ((h << 29) | (h >> 35)) * 0xC2B2AE3D27D4EB4FUL;
    return h;
  }

  static string HashBitmapRect(Bitmap src, Rectangle crop) {
    int rowBytes = crop.Width * 4;
    if (rowBytes <= 0 || crop.Height <= 0) return null;
    BitmapData bd = src.LockBits(crop, ImageLockMode.ReadOnly, PixelFormat.Format32bppPArgb);
    try {
      byte[] row = new byte[rowBytes];
      ulong hash = 0x9E3779B97F4A7C15UL;
      for (int y = 0; y < crop.Height; y++) {
        Marshal.Copy(IntPtr.Add(bd.Scan0, y * bd.Stride), row, 0, rowBytes);
        int i = 0;
        for (; i + 8 <= rowBytes; i += 8) hash = Mix64(hash, BitConverter.ToUInt64(row, i));
        for (; i < rowBytes; i++) hash = Mix64(hash, row[i]);
      }
      hash = Mix64(hash, ((ulong)(uint)crop.Width << 32) | (uint)crop.Height);
      hash ^= hash >> 33; hash *= 0xFF51AFD7ED558CCDUL;
      hash ^= hash >> 33; hash *= 0xC4CEB9FE1A85EC53UL;
      hash ^= hash >> 33;
      return hash.ToString("x16");
    } finally {
      src.UnlockBits(bd);
    }
  }

  // Decode the captured PNG once and render only the verified padded region to the upscaled
  // BGRA bitmap passed to WinRT. Do not allocate or OCR an upscaled frame-sized surface.
  static SoftwareBitmap PrepareCropBitmap(byte[] rawData, Rectangle crop, int upscale, out double effScale) {
    string unusedHash;
    return PrepareCropBitmap(rawData, crop, upscale, null, out effScale, out unusedHash);
  }

  static SoftwareBitmap PrepareCropBitmap(byte[] rawData, Rectangle crop, int upscale, string expectedRoiHash, out double effScale, out string roiHash) {
    effScale = 1.0;
    roiHash = null;
    using (var memory = new MemoryStream(rawData))
    using (var source = Image.FromStream(memory)) {
      if (crop.X < 0 || crop.Y < 0 || crop.Width <= 0 || crop.Height <= 0
        || (long)crop.X + crop.Width > source.Width || (long)crop.Y + crop.Height > source.Height)
        throw new ArgumentException("invalid OCR crop");
      if (expectedRoiHash != null) {
        Bitmap srcBmp = source as Bitmap;
        if (srcBmp != null) {
          roiHash = HashBitmapRect(srcBmp, crop);
          if (roiHash != null && expectedRoiHash.Length == 16 && string.Equals(roiHash, expectedRoiHash, StringComparison.OrdinalIgnoreCase)) {
            return null;
          }
        }
      }
      int req = Math.Max(1, Math.Min(3, upscale));
      int maxDim = OcrTargetMaxEdge(req);
      double scale = Math.Min(req,
        Math.Min((double)maxDim / crop.Width, (double)maxDim / crop.Height));
      int width = Math.Max(1, (int)Math.Round(crop.Width * scale));
      int height = Math.Max(1, (int)Math.Round(crop.Height * scale));
      effScale = (double)width / crop.Width;
      Bitmap srcDirect = source as Bitmap;
      if (srcDirect != null) {
        return DrawBitmapDirectToSoftwareBitmap(srcDirect, crop, width, height, false);
      }
      using (var dst = new Bitmap(width, height, PixelFormat.Format32bppPArgb)) {
        using (var graphics = Graphics.FromImage(dst)) {
          graphics.InterpolationMode = InterpolationMode.HighQualityBicubic;
          graphics.PixelOffsetMode = PixelOffsetMode.HighQuality;
          graphics.DrawImage(source, new Rectangle(0, 0, width, height), crop, GraphicsUnit.Pixel);
        }
        return GdiToSoftwareBitmap(dst);
      }
    }
  }

  struct WordBox {
    public string Text;
    public int X, Y, W, H;
  }

  struct LineBox {
    public string Text;
    public int X, Y, W, H;
  }

  static bool IsCjkOrFullwidth(char c) {
    return (c >= '\u3000' && c <= '\u303F')
      || (c >= '\u3400' && c <= '\u4DBF')
      || (c >= '\u4E00' && c <= '\u9FFF')
      || (c >= '\uF900' && c <= '\uFAFF')
      || (c >= '\uFF00' && c <= '\uFFEF');
  }

  static string JoinWordTexts(List<WordBox> seg, double avgH) {
    if (seg == null || seg.Count == 0) return "";
    var sb = new StringBuilder();
    WordBox prev = new WordBox();
    bool hasPrev = false;
    foreach (var w in seg) {
      string t = (w.Text ?? "").Trim();
      if (t.Length == 0) continue;
      if (hasPrev) {
        char prevEnd = prev.Text[prev.Text.Length - 1];
        char curStart = t[0];
        int gap = w.X - (prev.X + prev.W);
        bool tightCjk = IsCjkOrFullwidth(prevEnd) && IsCjkOrFullwidth(curStart) && gap <= Math.Max(2.5, avgH * 0.28);
        if (!tightCjk) sb.Append(' ');
      }
      sb.Append(t);
      prev = new WordBox { Text = t, X = w.X, Y = w.Y, W = w.W, H = w.H };
      hasPrev = true;
    }
    return sb.ToString();
  }

  static void DrawSetOfMarkImage(Image src, List<LineBox> lines, string outPath, int maxMarks = 80) {
    if (maxMarks < 1) maxMarks = 1;
    if (maxMarks > 200) maxMarks = 200;
    using (var bmp = new Bitmap(src.Width, src.Height, PixelFormat.Format32bppArgb)) {
      using (var g = Graphics.FromImage(bmp)) {
        g.SmoothingMode = SmoothingMode.AntiAlias;
        g.TextRenderingHint = System.Drawing.Text.TextRenderingHint.ClearTypeGridFit;
        g.DrawImage(src, 0, 0, src.Width, src.Height);

        Color[] palette = new Color[] {
          Color.FromArgb(230, 239, 68, 68),
          Color.FromArgb(230, 249, 115, 22),
          Color.FromArgb(230, 14, 165, 233),
          Color.FromArgb(230, 16, 185, 129),
          Color.FromArgb(230, 168, 85, 247),
        };
        using (var font = new Font("Segoe UI", 9.5f, FontStyle.Bold, GraphicsUnit.Point))
        using (var whiteBrush = new SolidBrush(Color.White)) {
          int cap = Math.Min(lines.Count, maxMarks);
          for (int i = 0; i < cap; i++) {
            LineBox lb = lines[i];
            Color col = palette[i % palette.Length];
            using (var pen = new Pen(col, 1.8f))
            using (var badgeBrush = new SolidBrush(col)) {
              g.DrawRectangle(pen, lb.X, lb.Y, lb.W, lb.H);
              string tag = "#" + (i + 1).ToString();
              SizeF sz = g.MeasureString(tag, font);
              int bw = (int)Math.Ceiling(sz.Width) + 4;
              int bh = (int)Math.Ceiling(sz.Height);
              int bx = Math.Max(0, Math.Min(src.Width - bw, lb.X));
              int by = lb.Y >= bh ? (lb.Y - bh) : Math.Min(src.Height - bh, lb.Y);
              g.FillRectangle(badgeBrush, bx, by, bw, bh);
              g.DrawString(tag, font, whiteBrush, bx + 2, by);
            }
          }
        }
      }
      bmp.Save(outPath, ImageFormat.Png);
    }
  }

  static void DrawSetOfMark(byte[] pngBytes, List<LineBox> lines, string outPath, int maxMarks = 80) {
    using (var msIn = new MemoryStream(pngBytes))
    using (var src = Image.FromStream(msIn)) {
      DrawSetOfMarkImage(src, lines, outPath, maxMarks);
    }
  }

  static void DrawSetOfMarkShm(string shmName, int width, int height, int stride, long totalBytes, List<LineBox> lines, string outPath, int maxMarks = 80) {
    using (var mmf = System.IO.MemoryMappedFiles.MemoryMappedFile.OpenExisting(shmName, System.IO.MemoryMappedFiles.MemoryMappedFileRights.Read))
    using (var accessor = mmf.CreateViewAccessor(0, totalBytes, System.IO.MemoryMappedFiles.MemoryMappedFileAccess.Read)) {
      uint magic = accessor.ReadUInt32(0);
      int hw = accessor.ReadInt32(4), hh = accessor.ReadInt32(8), hs = accessor.ReadInt32(12);
      if (magic != ShmMagicBgra || hw != width || hh != height || hs != stride) {
        throw new InvalidOperationException("shm_open_failed: shm header mismatch");
      }
      bool added = false;
      try {
        accessor.SafeMemoryMappedViewHandle.DangerousAddRef(ref added);
        IntPtr pixelPtr = IntPtr.Add(accessor.SafeMemoryMappedViewHandle.DangerousGetHandle(), checked((int)accessor.PointerOffset + ShmHeaderBytes));
        using (var src = new Bitmap(width, height, stride, PixelFormat.Format32bppPArgb, pixelPtr)) {
          DrawSetOfMarkImage(src, lines, outPath, maxMarks);
        }
      } finally {
        if (added) accessor.SafeMemoryMappedViewHandle.DangerousRelease();
      }
    }
  }

  static string HashShmRect(string shmName, int width, int height, int stride, long totalBytes, Rectangle crop, string expectedHash) {
    if (!IsValidShmName(shmName) || width <= 0 || height <= 0 || width > 8192 || height > 8192
      || stride < width * 4 || totalBytes != ShmHeaderBytes + (long)stride * height || totalBytes > MaxShmBytes) {
      return "{\"ok\":false,\"error\":\"shm_open_failed: invalid shm descriptor\"}";
    }
    if (crop.X < 0 || crop.Y < 0 || crop.Width <= 0 || crop.Height <= 0
      || (long)crop.X + crop.Width > width || (long)crop.Y + crop.Height > height) {
      return "{\"ok\":false,\"error\":\"invalid OCR crop\"}";
    }
    using (var mmf = System.IO.MemoryMappedFiles.MemoryMappedFile.OpenExisting(shmName, System.IO.MemoryMappedFiles.MemoryMappedFileRights.Read))
    using (var accessor = mmf.CreateViewAccessor(0, totalBytes, System.IO.MemoryMappedFiles.MemoryMappedFileAccess.Read)) {
      uint magic = accessor.ReadUInt32(0);
      int hw = accessor.ReadInt32(4), hh = accessor.ReadInt32(8), hs = accessor.ReadInt32(12);
      if (magic != ShmMagicBgra || hw != width || hh != height || hs != stride) {
        return "{\"ok\":false,\"error\":\"shm_open_failed: shm header mismatch\"}";
      }
      bool added = false;
      try {
        accessor.SafeMemoryMappedViewHandle.DangerousAddRef(ref added);
        IntPtr pixelPtr = IntPtr.Add(accessor.SafeMemoryMappedViewHandle.DangerousGetHandle(), checked((int)accessor.PointerOffset + ShmHeaderBytes));
        int rowBytes = crop.Width * 4;
        byte[] row = new byte[rowBytes];
        ulong hash = 0x9E3779B97F4A7C15UL;
        int offsetX = crop.X * 4;
        for (int y = 0; y < crop.Height; y++) {
          Marshal.Copy(IntPtr.Add(pixelPtr, (crop.Y + y) * stride + offsetX), row, 0, rowBytes);
          int i = 0;
          for (; i + 8 <= rowBytes; i += 8) hash = Mix64(hash, BitConverter.ToUInt64(row, i));
          for (; i < rowBytes; i++) hash = Mix64(hash, row[i]);
        }
        hash = Mix64(hash, ((ulong)(uint)crop.Width << 32) | (uint)crop.Height);
        hash ^= hash >> 33; hash *= 0xFF51AFD7ED558CCDUL;
        hash ^= hash >> 33; hash *= 0xC4CEB9FE1A85EC53UL;
        hash ^= hash >> 33;
        string roiHash = hash.ToString("x16");
        bool unchanged = !string.IsNullOrEmpty(expectedHash) && expectedHash.Length == 16
          && string.Equals(roiHash, expectedHash, StringComparison.OrdinalIgnoreCase);
        return "{\"ok\":true,\"roi\":[" + crop.X + "," + crop.Y + "," + crop.Width + "," + crop.Height + "]"
          + ",\"roiHash\":\"" + roiHash + "\""
          + (unchanged ? ",\"roiUnchanged\":true" : "")
          + ",\"lines\":[]}";
      } finally {
        if (added) accessor.SafeMemoryMappedViewHandle.DangerousRelease();
      }
    }
  }

  static bool IsRtlEngine(OcrEngine eng) {
    try {
      return eng != null && eng.RecognizerLanguage != null
        && eng.RecognizerLanguage.LayoutDirection == LanguageLayoutDirection.Rtl;
    } catch { return false; }
  }

  static string RecognizeSoftwareBitmap(OcrEngine eng, SoftwareBitmap bmp, byte[] somBytes, string somOutPath, double effScale, string scaler, Rectangle? crop, string roiHash = null, int maxMarks = 80, Action<List<LineBox>> customSomDraw = null) {
    var res = WaitOp(eng.RecognizeAsync(bmp));
    bool rtl = IsRtlEngine(eng);
    var words = new List<string>();
    var linesJson = new List<string>();
    var lineBoxes = new List<LineBox>();
    var allTexts = new List<string>();
    foreach (var line in res.Lines) {
      var lineWords = new List<WordBox>();
      foreach (var w in line.Words) {
        string wt = (w.Text ?? "").Trim();
        if (wt.Length == 0) continue;
        var r = w.BoundingRect;
        int rx = (int)Math.Round(r.X / effScale);
        int ry = (int)Math.Round(r.Y / effScale);
        int rw = Math.Max(1, (int)Math.Round(r.Width / effScale));
        int rh = Math.Max(1, (int)Math.Round(r.Height / effScale));
        lineWords.Add(new WordBox { Text = wt, X = rx, Y = ry, W = rw, H = rh });
      }
      if (lineWords.Count == 0) continue;
      lineWords.Sort((a, b) => rtl ? b.X.CompareTo(a.X) : a.X.CompareTo(b.X));
      double sumH = 0;
      foreach (var wb in lineWords) sumH += wb.H;
      double avgH = sumH / lineWords.Count;
      double splitGap = Math.Max(avgH * 2.5, 42.0);

      var segments = new List<List<WordBox>>();
      var curSeg = new List<WordBox>();
      foreach (var wb in lineWords) {
        if (curSeg.Count > 0) {
          var prev = curSeg[curSeg.Count - 1];
          int gap = rtl ? (prev.X - (wb.X + wb.W)) : (wb.X - (prev.X + prev.W));
          if (gap > splitGap) {
            segments.Add(curSeg);
            curSeg = new List<WordBox>();
          }
        }
        curSeg.Add(wb);
      }
      if (curSeg.Count > 0) segments.Add(curSeg);

      foreach (var seg in segments) {
        int minX = int.MaxValue, minY = int.MaxValue, maxX = int.MinValue, maxY = int.MinValue;
        foreach (var wb in seg) {
          if (wb.X < minX) minX = wb.X;
          if (wb.Y < minY) minY = wb.Y;
          if (wb.X + wb.W > maxX) maxX = wb.X + wb.W;
          if (wb.Y + wb.H > maxY) maxY = wb.Y + wb.H;
        }
        string lt = JoinWordTexts(seg, avgH);
        if (lt.Length > 0 && minX <= maxX && minY <= maxY) {
          int lineIdx = lineBoxes.Count;
          int lw = Math.Max(1, maxX - minX);
          int lh = Math.Max(1, maxY - minY);
          lineBoxes.Add(new LineBox { Text = lt, X = minX, Y = minY, W = lw, H = lh });
          linesJson.Add("{\"text\":\"" + J(lt) + "\",\"x\":" + minX +
            ",\"y\":" + minY + ",\"w\":" + lw + ",\"h\":" + lh + "}");
          allTexts.Add(lt);
          foreach (var wb in seg) {
            words.Add("{\"t\":\"" + J(wb.Text) + "\",\"x\":" + wb.X +
              ",\"y\":" + wb.Y + ",\"w\":" + wb.W + ",\"h\":" + wb.H + ",\"lineIndex\":" + lineIdx + "}");
          }
        }
      }
    }
    bool annotated = false;
    if (customSomDraw != null && !string.IsNullOrEmpty(somOutPath)) {
      customSomDraw(lineBoxes);
      annotated = true;
    } else if (!string.IsNullOrEmpty(somOutPath) && somBytes != null) {
      DrawSetOfMark(somBytes, lineBoxes, somOutPath, maxMarks);
      annotated = true;
    }
    string angleField = "";
    try {
      if (res.TextAngle.HasValue) {
        angleField = ",\"textAngle\":" + res.TextAngle.Value.ToString("0.##", System.Globalization.CultureInfo.InvariantCulture);
      }
    } catch { }
    string langTag = eng.RecognizerLanguage != null ? eng.RecognizerLanguage.LanguageTag : "";
    string fullText = allTexts.Count > 0 ? string.Join("\n", allTexts.ToArray()) : (res.Text ?? "");
    return "{\"ok\":true,\"lang\":\"" + J(langTag) + "\",\"scale\":" +
      effScale.ToString("0.##", System.Globalization.CultureInfo.InvariantCulture) +
      ",\"scaler\":\"" + J(scaler) + "\"" + angleField +
      (crop.HasValue ? ",\"roi\":[" + crop.Value.X + "," + crop.Value.Y + "," + crop.Value.Width + "," + crop.Value.Height + "]" : "") +
      (!string.IsNullOrEmpty(roiHash) ? ",\"roiHash\":\"" + J(roiHash) + "\"" : "") +
      ",\"annotated\":" + (annotated ? "true" : "false") +
      ",\"text\":\"" + J(fullText) + "\",\"lines\":[" +
      string.Join(",", linesJson.ToArray()) + "],\"words\":[" +
      string.Join(",", words.ToArray()) + "]}";
  }

  static string RunOcrShm(string shmName, int width, int height, int stride, long totalBytes, string langReq, int upscale, Rectangle? crop = null, string somOutPath = null, int maxMarks = 80) {
    OcrEngine eng = GetEngine(langReq);
    if (eng == null) return "{\"ok\":false,\"error\":\"no engine\"}";
    double effScale;
    string scaler;
    using (var bmp = PrepareShmBitmap(shmName, width, height, stride, totalBytes, crop, upscale, out effScale, out scaler)) {
      Action<List<LineBox>> somDraw = null;
      if (!string.IsNullOrEmpty(somOutPath)) {
        somDraw = (boxes) => {
          if (crop.HasValue) {
            var shifted = new List<LineBox>(boxes.Count);
            foreach (var b in boxes) shifted.Add(new LineBox { Text = b.Text, X = b.X + crop.Value.X, Y = b.Y + crop.Value.Y, W = b.W, H = b.H });
            DrawSetOfMarkShm(shmName, width, height, stride, totalBytes, shifted, somOutPath, maxMarks);
          } else {
            DrawSetOfMarkShm(shmName, width, height, stride, totalBytes, boxes, somOutPath, maxMarks);
          }
        };
      }
      return RecognizeSoftwareBitmap(eng, bmp, null, somOutPath, effScale, scaler, crop, null, maxMarks, somDraw);
    }
  }

  static string RunOcrBytes(byte[] rawData, string langReq, int upscale, string somOutPath, Rectangle? crop = null, string expectedRoiHash = null, int maxMarks = 80) {
    if (rawData == null || rawData.Length == 0) return "{\"ok\":false,\"error\":\"empty image\"}";
    OcrEngine eng = GetEngine(langReq);
    if (eng == null) return "{\"ok\":false,\"error\":\"no engine\"}";

    double effScale;
    string scaler = "gdi-roi";
    string roiHash = null;
    SoftwareBitmap bmp = crop.HasValue
      ? PrepareCropBitmap(rawData, crop.Value, upscale, expectedRoiHash, out effScale, out roiHash)
      : PrepareBitmap(rawData, upscale, out effScale, out scaler);
    if (bmp == null && crop.HasValue && !string.IsNullOrEmpty(roiHash)) {
      return "{\"ok\":true,\"roi\":[" + crop.Value.X + "," + crop.Value.Y + "," + crop.Value.Width + "," + crop.Value.Height + "]"
        + ",\"roiUnchanged\":true,\"roiHash\":\"" + J(roiHash) + "\",\"lines\":[]}";
    }
    using (bmp) {
      Action<List<LineBox>> somDraw = null;
      if (!string.IsNullOrEmpty(somOutPath) && crop.HasValue) {
        somDraw = (boxes) => {
          var shifted = new List<LineBox>(boxes.Count);
          foreach (var b in boxes) shifted.Add(new LineBox { Text = b.Text, X = b.X + crop.Value.X, Y = b.Y + crop.Value.Y, W = b.W, H = b.H });
          DrawSetOfMark(rawData, shifted, somOutPath, maxMarks);
        };
      }
      return RecognizeSoftwareBitmap(eng, bmp, rawData, somOutPath, effScale, scaler, crop, roiHash, maxMarks, somDraw);
    }
  }

  static int RunDaemon() {
    Console.InputEncoding = new UTF8Encoding(false);
    // Warm up default OCR engine on startup so the first call pays zero model-load latency.
    try { GetEngine("auto"); } catch { }
    // Strictly one request at a time, in arrival order (the FIFO LineDaemon client relies on
    // that). No background workers: they would only duplicate engine warm-up and, if replies
    // ever interleaved, make an in-order protocol mis-associate them.
    Console.WriteLine("{\"ok\":true,\"ready\":true,\"shm\":true,\"roiHash\":true,\"shmSom\":true,\"shmRoiHash\":true,\"fileRoi\":true,\"lineWords\":true,\"som2\":true,\"langs\":" + AvailableLanguagesJson() + "}");
    Console.Out.Flush();
    string line;
    while ((line = Console.In.ReadLine()) != null) {
      if (line.Length > 0 && line[0] == '\uFEFF') line = line.Substring(1);
      if (line.Length == 0) continue;
      if (line == "QUIT") break;
      try {
        WriteDaemonReply(HandleDaemonLine(line));
      } catch (Exception e) {
        WriteDaemonReply("{\"ok\":false,\"error\":\"" + J(e.GetType().Name + ": " + e.Message) + "\"}");
      }
    }
    return 0;
  }

  static void WriteDaemonReply(string json) {
    Console.WriteLine(json);
    Console.Out.Flush();
  }

  /**
   * One daemon request line -> one JSON reply string.
   *   B64|<lang>|<upscale>|<base64Png>
   *   B64R|<lang>|<upscale>|<left,top,width,height>|<base64Png>
   *   FILE|<lang>|<upscale>|<path>
   *   SOM|<lang>|<upscale>|<outPath>|<base64Png>
   *   SOM2|<lang>|<upscale>|<maxMarks>|<roiField>|<outPath>|<base64Png>
   */
  static bool TryParseCrop(string raw, out Rectangle crop) {
    crop = new Rectangle();
    string[] coords = (raw ?? "").Split(',');
    int x, y, width, height;
    if (coords.Length != 4 || !int.TryParse(coords[0], out x) || !int.TryParse(coords[1], out y)
      || !int.TryParse(coords[2], out width) || !int.TryParse(coords[3], out height)
      || x < 0 || y < 0 || width <= 0 || height <= 0 || width > 8192 || height > 8192)
      return false;
    crop = new Rectangle(x, y, width, height);
    return true;
  }

  static string HandleDaemonLine(string line) {
    int p1 = line.IndexOf('|');
    int p2 = p1 >= 0 ? line.IndexOf('|', p1 + 1) : -1;
    int p3 = p2 >= 0 ? line.IndexOf('|', p2 + 1) : -1;
    if (p1 < 0 || p2 < 0 || p3 < 0) return "{\"ok\":false,\"error\":\"bad protocol line\"}";
    string mode = line.Substring(0, p1);
    string lang = line.Substring(p1 + 1, p2 - p1 - 1);
    int upscale = 1;
    int.TryParse(line.Substring(p2 + 1, p3 - p2 - 1), out upscale);
    string payload = line.Substring(p3 + 1);
    byte[] bytes;
    string somOut = null;
    Rectangle? crop = null;
    string expectedRoiHash = null;
    if (mode == "SHM" || mode == "SHMR") {
      string[] rest = payload.Split('|');
      int idx = 0;
      if (mode == "SHMR") {
        if (rest.Length != 6) return "{\"ok\":false,\"error\":\"bad SHMR protocol line\"}";
        Rectangle parsedCrop;
        if (!TryParseCrop(rest[idx++], out parsedCrop)) return "{\"ok\":false,\"error\":\"invalid OCR crop\"}";
        crop = parsedCrop;
      } else if (rest.Length != 5) {
        return "{\"ok\":false,\"error\":\"bad SHM protocol line\"}";
      }
      string shmName = rest[idx++];
      int sw, sh, st; long total;
      if (!int.TryParse(rest[idx++], out sw) || !int.TryParse(rest[idx++], out sh)
        || !int.TryParse(rest[idx++], out st) || !long.TryParse(rest[idx++], out total))
        return "{\"ok\":false,\"error\":\"shm_open_failed: bad shm dimensions\"}";
      return RunOcrShm(shmName, sw, sh, st, total, lang, upscale, crop);
    }
    if (mode == "SHMSOM") {
      string[] rest = payload.Split('|');
      if (rest.Length < 6 || rest.Length > 8) return "{\"ok\":false,\"error\":\"bad SHMSOM protocol line\"}";
      string outPath = rest[0];
      string shmName = rest[1];
      int sw, sh, st; long total;
      if (!int.TryParse(rest[2], out sw) || !int.TryParse(rest[3], out sh)
        || !int.TryParse(rest[4], out st) || !long.TryParse(rest[5], out total))
        return "{\"ok\":false,\"error\":\"shm_open_failed: bad shm dimensions\"}";
      int maxMarks = 80;
      if (rest.Length >= 7 && rest[6].Length > 0 && !int.TryParse(rest[6], out maxMarks))
        return "{\"ok\":false,\"error\":\"bad SHMSOM maxMarks\"}";
      if (rest.Length >= 8 && rest[7].Length > 0) {
        Rectangle parsedCrop;
        if (!TryParseCrop(rest[7], out parsedCrop)) return "{\"ok\":false,\"error\":\"invalid OCR crop\"}";
        crop = parsedCrop;
      }
      return RunOcrShm(shmName, sw, sh, st, total, lang, upscale, crop, outPath, maxMarks);
    }
    if (mode == "SOM2") {
      string[] rest = payload.Split('|');
      if (rest.Length != 4) return "{\"ok\":false,\"error\":\"bad SOM2 protocol line\"}";
      int maxMarks;
      if (!int.TryParse(rest[0], out maxMarks)) return "{\"ok\":false,\"error\":\"bad SOM2 maxMarks\"}";
      if (maxMarks < 1) maxMarks = 1;
      else if (maxMarks > 200) maxMarks = 200;
      Rectangle? somCrop = null;
      if (rest[1] != "-") {
        Rectangle parsedCrop;
        if (!TryParseCrop(rest[1], out parsedCrop)) return "{\"ok\":false,\"error\":\"invalid OCR crop\"}";
        somCrop = parsedCrop;
      }
      string somPath = rest[2];
      if (string.IsNullOrEmpty(somPath)) return "{\"ok\":false,\"error\":\"bad SOM2 output path\"}";
      if (string.IsNullOrEmpty(rest[3])) return "{\"ok\":false,\"error\":\"bad SOM2 base64\"}";
      byte[] somBytes;
      try { somBytes = Convert.FromBase64String(rest[3]); }
      catch { return "{\"ok\":false,\"error\":\"bad SOM2 base64\"}"; }
      if (somCrop.HasValue) {
        int imageWidth, imageHeight;
        if (!TryReadPngSize(somBytes, out imageWidth, out imageHeight)) return "{\"ok\":false,\"error\":\"invalid SOM2 image\"}";
        if ((long)somCrop.Value.X + somCrop.Value.Width > imageWidth
          || (long)somCrop.Value.Y + somCrop.Value.Height > imageHeight)
          return "{\"ok\":false,\"error\":\"invalid OCR crop\"}";
      }
      return RunOcrBytes(somBytes, lang, upscale, somPath, somCrop, null, maxMarks);
    }
    if (mode == "SHMRH") {
      string[] rest = payload.Split('|');
      if (rest.Length != 7) return "{\"ok\":false,\"error\":\"bad SHMRH protocol line\"}";
      Rectangle parsedCrop;
      if (!TryParseCrop(rest[0], out parsedCrop)) return "{\"ok\":false,\"error\":\"invalid OCR crop\"}";
      string h = rest[1];
      if (h.Length != 0 && h.Length != 16) return "{\"ok\":false,\"error\":\"invalid ROI hash\"}";
      foreach (char c in h) if (!((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f'))) return "{\"ok\":false,\"error\":\"invalid ROI hash\"}";
      string shmName = rest[2];
      int sw, sh, st; long total;
      if (!int.TryParse(rest[3], out sw) || !int.TryParse(rest[4], out sh)
        || !int.TryParse(rest[5], out st) || !long.TryParse(rest[6], out total))
        return "{\"ok\":false,\"error\":\"shm_open_failed: bad shm dimensions\"}";
      return HashShmRect(shmName, sw, sh, st, total, parsedCrop, h);
    }
    if (mode == "FILER") {
      int sep = payload.IndexOf('|');
      if (sep < 0) return "{\"ok\":false,\"error\":\"bad FILER protocol line\"}";
      Rectangle parsedCrop;
      if (!TryParseCrop(payload.Substring(0, sep), out parsedCrop)) return "{\"ok\":false,\"error\":\"invalid OCR crop\"}";
      crop = parsedCrop;
      bytes = File.ReadAllBytes(payload.Substring(sep + 1));
    } else if (mode == "B64RH") {
      int sep1 = payload.IndexOf('|');
      int sep2 = sep1 >= 0 ? payload.IndexOf('|', sep1 + 1) : -1;
      if (sep1 < 0 || sep2 < 0) return "{\"ok\":false,\"error\":\"bad ROI hash protocol line\"}";
      Rectangle parsedCrop;
      if (!TryParseCrop(payload.Substring(0, sep1), out parsedCrop)) return "{\"ok\":false,\"error\":\"invalid OCR crop\"}";
      string h = payload.Substring(sep1 + 1, sep2 - sep1 - 1);
      if (h.Length != 0 && h.Length != 16) return "{\"ok\":false,\"error\":\"invalid ROI hash\"}";
      foreach (char c in h) if (!((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f'))) return "{\"ok\":false,\"error\":\"invalid ROI hash\"}";
      crop = parsedCrop;
      expectedRoiHash = h;
      bytes = Convert.FromBase64String(payload.Substring(sep2 + 1));
    } else if (mode == "B64R") {
      int separator = payload.IndexOf('|');
      if (separator < 0) return "{\"ok\":false,\"error\":\"bad ROI protocol line\"}";
      Rectangle parsedCrop;
      if (!TryParseCrop(payload.Substring(0, separator), out parsedCrop)) return "{\"ok\":false,\"error\":\"invalid OCR crop\"}";
      crop = parsedCrop;
      bytes = Convert.FromBase64String(payload.Substring(separator + 1));
    } else if (mode == "B64") {
      bytes = Convert.FromBase64String(payload);
    } else if (mode == "FILE") {
      bytes = File.ReadAllBytes(payload);
    } else if (mode == "SOM") {
      int p4 = payload.IndexOf('|');
      if (p4 < 0) return "{\"ok\":false,\"error\":\"bad SOM protocol line\"}";
      somOut = payload.Substring(0, p4);
      bytes = Convert.FromBase64String(payload.Substring(p4 + 1));
    } else {
      return "{\"ok\":false,\"error\":\"unknown mode\"}";
    }
    return RunOcrBytes(bytes, lang, upscale, somOut, crop, expectedRoiHash);
  }

  static int Main(string[] args) {
    Console.OutputEncoding = new UTF8Encoding(false);
    try {
      if (args.Length < 1) { Console.WriteLine("{\"ok\":false,\"error\":\"no path\"}"); return 2; }
      if (args[0] == "--daemon") return RunDaemon();
      string path = args[0];
      string lang = args.Length >= 2 ? args[1] : "auto";
      int upscale = 1;
      if (args.Length >= 3) int.TryParse(args[2], out upscale);
      byte[] data = File.ReadAllBytes(path);
      string json = RunOcrBytes(data, lang, upscale, null);
      Console.WriteLine(json);
      return json.Contains("\"ok\":true") ? 0 : 3;
    } catch (Exception e) {
      Console.WriteLine("{\"ok\":false,\"error\":\"" + J(e.GetType().Name + ": " + e.Message) + "\"}");
      return 1;
    }
  }
}
