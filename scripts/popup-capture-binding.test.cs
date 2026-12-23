// Headless fixture compiled together with the production helper. Never opens or captures a window.
using System;

class PopupCaptureBindingEntry {
  const string Image = "{\"ok\":true,\"pngBase64\":\"synthetic-frame\"}";
  static readonly string Binding = new string('a', 64);

  static void Check(bool value, string label) {
    if (!value) throw new Exception(label);
  }

  static void Refused(string result, string label) {
    Check(result.Contains("\"ok\":false") && result.Contains("TARGET_CHANGED"), label);
    Check(!result.Contains("pngBase64") && !result.Contains("synthetic-frame"), label + " must not publish pixels");
  }

  static int Main() {
    int reads = 0, checks = 0;
    Func<string, int, string> capture = (raw, dim) => {
      Check(raw == "42" && dim == 1440, "exact capture request");
      reads++;
      return Image;
    };
    Func<IntPtr, int, string, bool> stable = (h, pid, binding) => {
      checks++;
      Check(h.ToInt64() == 42 && pid == 123 && binding == Binding, "exact identity forwarded to both checks");
      return true;
    };

    Refused(PopupTool.CaptureBound("0", 1440, 123, Binding, stable, capture), "invalid HWND");
    Check(reads == 0 && checks == 0, "invalid HWND does no work");

    Refused(PopupTool.CaptureBound("42", 1440, 123, Binding,
      (h, pid, binding) => pid == 124, capture), "foreign process before capture");
    Check(reads == 0, "foreign process is not captured");

    Refused(PopupTool.CaptureBound("42", 1440, 123, new string('b', 64),
      (h, pid, binding) => binding == Binding, capture), "stale fingerprint before capture");
    Check(reads == 0, "stale target is not captured");

    string result = PopupTool.CaptureBound("42", 1440, 123, Binding, stable, capture);
    Check(result == Image && reads == 1 && checks == 2, "stable target publishes the captured frame after both checks");

    int actualPid = 123;
    Refused(PopupTool.CaptureBound("42", 1440, 123, Binding,
      (h, pid, binding) => actualPid == pid,
      (raw, dim) => { actualPid = 124; return Image; }), "PID replaced during capture");

    string actualBinding = Binding;
    Refused(PopupTool.CaptureBound("42", 1440, 123, Binding,
      (h, pid, binding) => actualBinding == binding,
      (raw, dim) => { actualBinding = new string('c', 64); return Image; }), "fingerprint changed during capture");

    const string failure = "{\"ok\":false,\"code\":\"CAPTURE\"}";
    checks = 0;
    Check(PopupTool.CaptureBound("42", 1440, 123, Binding, stable, (raw, dim) => failure) == failure,
      "stable target preserves the capture error");
    Check(checks == 2, "failed capture is also rechecked");

    Console.WriteLine("PASS popup bound capture: 7 headless scenarios; preflight mismatch skips capture, mid-capture PID/fingerprint change discards pixels, stable target preserves image/error.");
    return 0;
  }
}
