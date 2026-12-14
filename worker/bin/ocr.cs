using System;
using System.IO;
using System.Text;
using System.Threading;
using System.Drawing;
using System.Drawing.Imaging;
using System.Drawing.Drawing2D;
using System.Collections.Generic;
using Windows.Foundation;
using Windows.Storage.Streams;
using Windows.Graphics.Imaging;
using Windows.Media.Ocr;
using Windows.Globalization;

class OcrTool {
  static Dictionary<string, OcrEngine> s_engines = new Dictionary<string, OcrEngine>(StringComparer.OrdinalIgnoreCase);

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

  static byte[] MaybeUpscale(byte[] pngBytes, int requestedScale, out double effScale) {
    effScale = 1.0;
    if (requestedScale <= 1) return pngBytes;
    if (requestedScale > 3) requestedScale = 3;
    int maxDim = (int)OcrEngine.MaxImageDimension;
    if (maxDim <= 0) maxDim = 2600;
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

  struct LineBox {
    public string Text;
    public int X, Y, W, H;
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
    byte[] data = MaybeUpscale(rawData, upscale, out effScale);

    using (var stream = new InMemoryRandomAccessStream()) {
      using (var dw = new DataWriter(stream.GetOutputStreamAt(0))) {
        dw.WriteBytes(data);
        WaitStore(dw.StoreAsync());
        dw.DetachStream();
      }
      stream.Seek(0);
      var dec = WaitOp(BitmapDecoder.CreateAsync(stream));
      using (var bmp = WaitOp(dec.GetSoftwareBitmapAsync(BitmapPixelFormat.Bgra8, BitmapAlphaMode.Premultiplied))) {
        var res = WaitOp(eng.RecognizeAsync(bmp));
        var words = new List<string>();
        var linesJson = new List<string>();
        var lineBoxes = new List<LineBox>();
        foreach (var line in res.Lines) {
          int minX = int.MaxValue, minY = int.MaxValue, maxX = int.MinValue, maxY = int.MinValue;
          foreach (var w in line.Words) {
            var r = w.BoundingRect;
            int rx = (int)Math.Round(r.X / effScale);
            int ry = (int)Math.Round(r.Y / effScale);
            int rw = Math.Max(1, (int)Math.Round(r.Width / effScale));
            int rh = Math.Max(1, (int)Math.Round(r.Height / effScale));
            words.Add("{\"t\":\"" + J(w.Text) + "\",\"x\":" + rx +
              ",\"y\":" + ry + ",\"w\":" + rw + ",\"h\":" + rh + "}");
            if (rx < minX) minX = rx;
            if (ry < minY) minY = ry;
            if (rx + rw > maxX) maxX = rx + rw;
            if (ry + rh > maxY) maxY = ry + rh;
          }
          string lt = (line.Text ?? "").Trim();
          if (lt.Length > 0 && minX <= maxX && minY <= maxY) {
            int lw = Math.Max(1, maxX - minX);
            int lh = Math.Max(1, maxY - minY);
            lineBoxes.Add(new LineBox { Text = lt, X = minX, Y = minY, W = lw, H = lh });
            linesJson.Add("{\"text\":\"" + J(lt) + "\",\"x\":" + minX +
              ",\"y\":" + minY + ",\"w\":" + lw + ",\"h\":" + lh + "}");
          }
        }
        bool annotated = false;
        if (!string.IsNullOrEmpty(somOutPath)) {
          DrawSetOfMark(rawData, lineBoxes, somOutPath);
          annotated = true;
        }
        string langTag = eng.RecognizerLanguage != null ? eng.RecognizerLanguage.LanguageTag : "";
        return "{\"ok\":true,\"lang\":\"" + J(langTag) + "\",\"scale\":" +
          effScale.ToString("0.##", System.Globalization.CultureInfo.InvariantCulture) +
          ",\"annotated\":" + (annotated ? "true" : "false") +
          ",\"text\":\"" + J(res.Text) + "\",\"lines\":[" +
          string.Join(",", linesJson.ToArray()) + "],\"words\":[" +
          string.Join(",", words.ToArray()) + "]}";
      }
    }
  }

  static int RunDaemon() {
    Console.InputEncoding = new UTF8Encoding(false);
    // Warm up default OCR engine on startup so the first call pays zero model-load latency.
    try { GetEngine("auto"); } catch { }
    Console.WriteLine("{\"ok\":true,\"ready\":true}");
    Console.Out.Flush();
    string line;
    while ((line = Console.In.ReadLine()) != null) {
      if (line.Length > 0 && line[0] == '\uFEFF') line = line.Substring(1);
      if (line.Length == 0) continue;
      if (line == "QUIT") break;
      try {
        // Protocol:
        //   B64|<lang>|<upscale>|<base64Png>
        //   FILE|<lang>|<upscale>|<path>
        //   SOM|<lang>|<upscale>|<outPath>|<base64Png>
        int p1 = line.IndexOf('|');
        int p2 = p1 >= 0 ? line.IndexOf('|', p1 + 1) : -1;
        int p3 = p2 >= 0 ? line.IndexOf('|', p2 + 1) : -1;
        if (p1 < 0 || p2 < 0 || p3 < 0) {
          Console.WriteLine("{\"ok\":false,\"error\":\"bad protocol line\"}");
          Console.Out.Flush();
          continue;
        }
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
          if (p4 < 0) { Console.WriteLine("{\"ok\":false,\"error\":\"bad SOM protocol line\"}"); Console.Out.Flush(); continue; }
          somOut = payload.Substring(0, p4);
          bytes = Convert.FromBase64String(payload.Substring(p4 + 1));
        } else {
          Console.WriteLine("{\"ok\":false,\"error\":\"unknown mode\"}");
          Console.Out.Flush();
          continue;
        }
        Console.WriteLine(RunOcrBytes(bytes, lang, upscale, somOut));
      } catch (Exception e) {
        Console.WriteLine("{\"ok\":false,\"error\":\"" + J(e.GetType().Name + ": " + e.Message) + "\"}");
      }
      Console.Out.Flush();
    }
    return 0;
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
