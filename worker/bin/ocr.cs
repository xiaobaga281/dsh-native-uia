using System;
using System.IO;
using System.Text;
using System.Collections.Generic;
using Windows.Storage.Streams;
using Windows.Graphics.Imaging;
using Windows.Media.Ocr;
using Windows.Globalization;

class OcrTool {
  static string J(string s) {
    var sb = new StringBuilder();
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

  static T Wait<T>(Windows.Foundation.IAsyncOperation<T> op) {
    return op.AsTask().GetAwaiter().GetResult();
  }

  static int Main(string[] args) {
    Console.OutputEncoding = new UTF8Encoding(false);
    try {
      if (args.Length < 1) { Console.WriteLine("{\"ok\":false,\"error\":\"no path\"}"); return 2; }
      byte[] data = File.ReadAllBytes(args[0]);
      var stream = new InMemoryRandomAccessStream();
      var dw = new DataWriter(stream.GetOutputStreamAt(0));
      dw.WriteBytes(data);
      dw.StoreAsync().AsTask().GetAwaiter().GetResult();
      dw.DetachStream();
      stream.Seek(0);
      var dec = Wait(BitmapDecoder.CreateAsync(stream));
      var bmp = Wait(dec.GetSoftwareBitmapAsync(BitmapPixelFormat.Bgra8, BitmapAlphaMode.Premultiplied));

      OcrEngine eng = null;
      try {
        var lang = new Language("zh-Hans-CN");
        if (OcrEngine.IsLanguageSupported(lang)) eng = OcrEngine.TryCreateFromLanguage(lang);
      } catch { }
      if (eng == null) eng = OcrEngine.TryCreateFromUserProfileLanguages();
      if (eng == null) { Console.WriteLine("{\"ok\":false,\"error\":\"no engine\"}"); return 3; }

      var res = Wait(eng.RecognizeAsync(bmp));
      var words = new List<string>();
      foreach (var line in res.Lines) {
        foreach (var w in line.Words) {
          var r = w.BoundingRect;
          words.Add("{\"t\":\"" + J(w.Text) + "\",\"x\":" + ((int)Math.Round(r.X)) +
            ",\"y\":" + ((int)Math.Round(r.Y)) + ",\"w\":" + ((int)Math.Round(r.Width)) +
            ",\"h\":" + ((int)Math.Round(r.Height)) + "}");
        }
      }
      Console.WriteLine("{\"ok\":true,\"text\":\"" + J(res.Text) + "\",\"words\":[" +
        string.Join(",", words.ToArray()) + "]}");
      return 0;
    } catch (Exception e) {
      Console.WriteLine("{\"ok\":false,\"error\":\"" + J(e.GetType().Name + ": " + e.Message) + "\"}");
      return 1;
    }
  }
}
