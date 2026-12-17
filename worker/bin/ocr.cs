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

  [ComImport]
  [Guid("5B0D3235-4DBA-4D44-865E-8F1D0E4FD04D")]
  [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IMemoryBufferByteAccess {
    [PreserveSig] int GetBuffer(out IntPtr buffer, out uint capacity);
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
    OcrEngine cached;
    if (s_engines.TryGetValue(key, out cached) && cached != null) return cached;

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
      try {
        var zh = new Language("zh-Hans-CN");
        if (OcrEngine.IsLanguageSupported(zh)) eng = OcrEngine.TryCreateFromLanguage(zh);
      } catch { }
    }
    if (eng == null) {
      try { eng = OcrEngine.TryCreateFromUserProfileLanguages(); } catch { }
    }
    if (eng == null) {
      try {
        foreach (var avail in OcrEngine.AvailableRecognizerLanguages) {
          eng = OcrEngine.TryCreateFromLanguage(avail);
          if (eng != null) break;
        }
      } catch { }
    }
    if (eng != null) s_engines[key] = eng;
    return eng;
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

  /** Long-edge ceiling for the upscaled bitmap: env override, else the default, capped by the engine. */
  static int OcrTargetMaxEdge() {
    int engineMax = (int)OcrEngine.MaxImageDimension;
    if (engineMax <= 0) engineMax = 2600;
    int edge = DefaultTargetMaxEdge;
    string raw = null;
    try { raw = Environment.GetEnvironmentVariable(TargetMaxEdgeEnv); } catch { }
    if (!string.IsNullOrEmpty(raw)) {
      int parsed;
      if (int.TryParse(raw.Trim(), out parsed) && parsed >= 0) edge = parsed;
    }
    if (edge <= 0 || edge > engineMax) return engineMax;
    return edge;
  }

  static byte[] MaybeUpscale(byte[] pngBytes, int requestedScale, out double effScale) {
    effScale = 1.0;
    if (requestedScale <= 1) return pngBytes;
    if (requestedScale > 3) requestedScale = 3;
    int maxDim = OcrTargetMaxEdge();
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
  // Measured with benchmark/ocr-accuracy.mjs (3 repeats, mean normalized Levenshtein similarity of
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
    int maxDim = OcrTargetMaxEdge();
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
    int maxDim = OcrTargetMaxEdge();
    try {
      using (var msIn = new MemoryStream(pngBytes))
      using (var src = Image.FromStream(msIn)) {
        int sw = src.Width, sh = src.Height;
        if (sw <= 0 || sh <= 0) return DecodeOriginal(pngBytes);
        double s = (double)requestedScale;
        if (sw * s > maxDim) s = (double)maxDim / (double)sw;
        if (sh * s > maxDim) s = Math.Min(s, (double)maxDim / (double)sh);
        if (s <= 1.05) return DecodeOriginal(pngBytes);
        int dw = Math.Max(1, (int)Math.Round(sw * s));
        int dh = Math.Max(1, (int)Math.Round(sh * s));
        effScale = (double)dw / (double)sw;
        using (var dst = new Bitmap(dw, dh, PixelFormat.Format32bppPArgb)) {
          using (var g = Graphics.FromImage(dst)) {
            g.InterpolationMode = InterpolationMode.HighQualityBicubic;
            g.SmoothingMode = SmoothingMode.HighQuality;
            g.PixelOffsetMode = PixelOffsetMode.HighQuality;
            g.CompositingQuality = CompositingQuality.HighQuality;
            g.DrawImage(src, new Rectangle(0, 0, dw, dh));
          }
          SoftwareBitmap sb = new SoftwareBitmap(BitmapPixelFormat.Bgra8, dw, dh, BitmapAlphaMode.Premultiplied);
          BitmapData bd = dst.LockBits(new Rectangle(0, 0, dw, dh), ImageLockMode.ReadOnly, PixelFormat.Format32bppPArgb);
          try {
            int rowBytes = dw * 4;
            byte[] rowBuf = new byte[rowBytes];
            using (BitmapBuffer buf = sb.LockBuffer(BitmapBufferAccessMode.Write))
            using (IMemoryBufferReference refObj = buf.CreateReference()) {
              BitmapPlaneDescription desc = buf.GetPlaneDescription(0);
              IMemoryBufferByteAccess access = (IMemoryBufferByteAccess)refObj;
              IntPtr dstPtr; uint cap;
              Marshal.ThrowExceptionForHR(access.GetBuffer(out dstPtr, out cap));
              if (dstPtr == IntPtr.Zero || desc.Stride < rowBytes || (long)desc.StartIndex + (long)desc.Stride * dh > (long)cap) {
                throw new InvalidOperationException("SoftwareBitmap buffer layout mismatch");
              }
              for (int y = 0; y < dh; y++) {
                Marshal.Copy(IntPtr.Add(bd.Scan0, y * bd.Stride), rowBuf, 0, rowBytes);
                Marshal.Copy(rowBuf, 0, IntPtr.Add(dstPtr, desc.StartIndex + y * desc.Stride), rowBytes);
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

  static void DrawSetOfMark(byte[] pngBytes, List<LineBox> lines, string outPath) {
    using (var msIn = new MemoryStream(pngBytes))
    using (var src = Image.FromStream(msIn))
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
          int cap = Math.Min(lines.Count, 80);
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

  static string RunOcrBytes(byte[] rawData, string langReq, int upscale, string somOutPath) {
    if (rawData == null || rawData.Length == 0) return "{\"ok\":false,\"error\":\"empty image\"}";
    OcrEngine eng = GetEngine(langReq);
    if (eng == null) return "{\"ok\":false,\"error\":\"no engine\"}";

    double effScale;
    string scaler;
    using (var bmp = PrepareBitmap(rawData, upscale, out effScale, out scaler)) {
      var res = WaitOp(eng.RecognizeAsync(bmp));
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
          words.Add("{\"t\":\"" + J(wt) + "\",\"x\":" + rx +
            ",\"y\":" + ry + ",\"w\":" + rw + ",\"h\":" + rh + "}");
          lineWords.Add(new WordBox { Text = wt, X = rx, Y = ry, W = rw, H = rh });
        }
        if (lineWords.Count == 0) continue;
        lineWords.Sort((a, b) => a.X.CompareTo(b.X));
        double sumH = 0;
        foreach (var wb in lineWords) sumH += wb.H;
        double avgH = sumH / lineWords.Count;
        double splitGap = Math.Max(avgH * 2.5, 42.0);

        var segments = new List<List<WordBox>>();
        var curSeg = new List<WordBox>();
        foreach (var wb in lineWords) {
          if (curSeg.Count > 0) {
            var prev = curSeg[curSeg.Count - 1];
            if (wb.X - (prev.X + prev.W) > splitGap) {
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
            int lw = Math.Max(1, maxX - minX);
            int lh = Math.Max(1, maxY - minY);
            lineBoxes.Add(new LineBox { Text = lt, X = minX, Y = minY, W = lw, H = lh });
            linesJson.Add("{\"text\":\"" + J(lt) + "\",\"x\":" + minX +
              ",\"y\":" + minY + ",\"w\":" + lw + ",\"h\":" + lh + "}");
            allTexts.Add(lt);
          }
        }
      }
      bool annotated = false;
      if (!string.IsNullOrEmpty(somOutPath)) {
        DrawSetOfMark(rawData, lineBoxes, somOutPath);
        annotated = true;
      }
      string langTag = eng.RecognizerLanguage != null ? eng.RecognizerLanguage.LanguageTag : "";
      string fullText = allTexts.Count > 0 ? string.Join("\n", allTexts.ToArray()) : (res.Text ?? "");
      return "{\"ok\":true,\"lang\":\"" + J(langTag) + "\",\"scale\":" +
        effScale.ToString("0.##", System.Globalization.CultureInfo.InvariantCulture) +
        ",\"scaler\":\"" + J(scaler) + "\"" +
        ",\"annotated\":" + (annotated ? "true" : "false") +
        ",\"text\":\"" + J(fullText) + "\",\"lines\":[" +
        string.Join(",", linesJson.ToArray()) + "],\"words\":[" +
        string.Join(",", words.ToArray()) + "]}";
    }
  }

  static int RunDaemon() {
    Console.InputEncoding = new UTF8Encoding(false);
    // Warm up default OCR engine on startup so the first call pays zero model-load latency.
    try { GetEngine("auto"); } catch { }
    // Strictly one request at a time, in arrival order (the FIFO LineDaemon client relies on
    // that). No background workers: they would only duplicate engine warm-up and, if replies
    // ever interleaved, make an in-order protocol mis-associate them.
    Console.WriteLine("{\"ok\":true,\"ready\":true}");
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
   *   FILE|<lang>|<upscale>|<path>
   *   SOM|<lang>|<upscale>|<outPath>|<base64Png>
   */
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
    if (mode == "B64") {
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
    return RunOcrBytes(bytes, lang, upscale, somOut);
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
