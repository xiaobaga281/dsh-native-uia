// Headless-ish fixture for generic popup child surfaces. Creates one offscreen WinForms form;
// no user window is shown or activated. Compiled together with the production popup helper.
using System;
using System.Drawing;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Windows.Forms;

class SurfaceProbe : Control {
  public int moves, downs, ups;
  public SurfaceProbe() {
    SetStyle(ControlStyles.UserPaint | ControlStyles.AllPaintingInWmPaint | ControlStyles.OptimizedDoubleBuffer, true);
    BackColor = Color.White;
    Size = new Size(280, 170);
    Location = new Point(24, 24);
  }
  protected override void OnPaint(PaintEventArgs e) {
    using (var bg = new SolidBrush(Color.FromArgb(245, 248, 250))) e.Graphics.FillRectangle(bg, ClientRectangle);
    for (int i = 0; i < 10; i++) {
      using (var b = new SolidBrush(Color.FromArgb(30 + i * 12, 70 + i * 14, 160 - i * 8)))
        e.Graphics.FillRectangle(b, 12 + i * 25, 14, 22, 60);
    }
    using (var pen = new Pen(Color.FromArgb(60, 70, 90), 2)) e.Graphics.DrawRectangle(pen, 8, 8, Width - 17, Height - 17);
    using (var font = new Font("Segoe UI", 14)) e.Graphics.DrawString("Surface", font, Brushes.Black, 20, 100);
  }
  protected override void WndProc(ref Message m) {
    if (m.Msg == 0x0200) moves++;
    else if (m.Msg == 0x0201) downs++;
    else if (m.Msg == 0x0202) ups++;
    base.WndProc(ref m);
  }
}

class PopupChildSurfaceEntry {
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder sb, int n);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder sb, int n);
  [DllImport("user32.dll")] static extern bool GetClientRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] static extern bool ClientToScreen(IntPtr h, ref POINT p);
  [DllImport("user32.dll")] static extern int GetWindowThreadProcessId(IntPtr h, out int pid);
  [StructLayout(LayoutKind.Sequential)] struct RECT { public int Left, Top, Right, Bottom; }
  [StructLayout(LayoutKind.Sequential)] struct POINT { public int X, Y; }

  static void Check(bool ok, string label) { if (!ok) throw new Exception(label); }
  static string Binding(IntPtr h) {
    var cn = new StringBuilder(512); GetClassName(h, cn, cn.Capacity);
    var tx = new StringBuilder(512); GetWindowText(h, tx, tx.Capacity);
    RECT cr; GetClientRect(h, out cr); POINT p = new POINT(); ClientToScreen(h, ref p);
    int pid; GetWindowThreadProcessId(h, out pid);
    string[] parts = { h.ToInt64().ToString(), pid.ToString(), cn.ToString(), tx.ToString(), p.X.ToString(), p.Y.ToString(), (cr.Right - cr.Left).ToString(), (cr.Bottom - cr.Top).ToString() };
    using (var sha = SHA256.Create())
      return BitConverter.ToString(sha.ComputeHash(Encoding.UTF8.GetBytes(string.Join("\0", parts)))).Replace("-", "").ToLowerInvariant();
  }

  [STAThread]
  static int Main() {
    Application.EnableVisualStyles();
    var form = new Form { Text = "SurfaceFixture", ClientSize = new Size(420, 320), StartPosition = FormStartPosition.Manual, Location = new Point(-6000, -6000), ShowInTaskbar = false };
    form.BackColor = Color.FromArgb(40, 44, 52);
    var probe = new SurfaceProbe();
    var grandchild = new Panel { Location = new Point(30, 100), Size = new Size(120, 40), BackColor = Color.SteelBlue };
    probe.Controls.Add(grandchild);
    int buttonClicks = 0;
    var button = new Button { Text = "Activate", Location = new Point(20, 110), Size = new Size(130, 38) };
    button.Click += delegate { buttonClicks++; };
    probe.Controls.Add(button);
    form.Controls.Add(probe);
    form.Show();
    Application.DoEvents();
    try {
      string list = PopupTool.Handle("LIST|" + form.Handle.ToInt64());
      string id = "\"hwnd\":\"" + probe.Handle.ToInt64() + "\"";
      Check(list.Contains("\"surface\":\"top\""), "top surface flag missing");
      Check(list.Contains(id) && list.Contains("\"surface\":\"child\"") && list.Contains("\"parent\":\"" + form.Handle.ToInt64() + "\""), "child surface missing from listing");
      string binding = Binding(probe.Handle);
      int pid; GetWindowThreadProcessId(probe.Handle, out pid);
      string cap = PopupTool.Handle("CAP_BOUND|" + probe.Handle.ToInt64() + "|800|" + pid + "|" + binding);
      Console.WriteLine("CAP=" + (cap.Length > 220 ? cap.Substring(0, 220) : cap));
      Check(cap.Contains("\"ok\":true") && cap.Contains("\"source\":\"printwindow\""), "child PrintWindow capture failed: " + cap);
      string move = PopupTool.Handle("MOVE_BOUND|" + probe.Handle.ToInt64() + "|60|150|message|" + binding);
      Check(move.Contains("\"ok\":true"), "child move failed: " + move);
      Application.DoEvents();
      string click = PopupTool.Handle("CLICK_BOUND|" + probe.Handle.ToInt64() + "|60|150|1|message|" + binding + "|left|0");
      Application.DoEvents();
      Check(click.Contains("\"ok\":true") && click.Contains("\"hwnd\":\"" + probe.Handle.ToInt64() + "\""), "child click failed: " + click);
      Check(probe.moves >= 1, "move messages not received");
      Check(probe.downs == 1 && probe.ups == 1, "click messages not received: d=" + probe.downs + " u=" + probe.ups);
      string buttonBinding = Binding(button.Handle);
      string buttonClick = PopupTool.Handle("CLICK_BOUND|" + button.Handle.ToInt64() + "|65|19|1|message|" + buttonBinding + "|left|0");
      Application.DoEvents();
      if (!buttonClick.Contains("\"ok\":true")) throw new Exception("standard button activation failed: " + buttonClick);
      for (int i = 0; i < 20 && buttonClicks == 0; i++) { Application.DoEvents(); System.Threading.Thread.Sleep(5); }
      Check(buttonClicks == 1, "WinForms Button.Click did not fire exactly once: " + buttonClicks);
      probe.Location = new Point(40, 30);
      Application.DoEvents();
      string stale = PopupTool.Handle("CAP_BOUND|" + probe.Handle.ToInt64() + "|800|" + pid + "|" + binding);
      Check(stale.Contains("\"ok\":false") && stale.Contains("TARGET_CHANGED") && !stale.Contains("pngBase64"), "stale child geometry was not rejected");
      Console.WriteLine("PASS popup child surface: listed, captured, message move/click delivered, stale geometry refused.");
      return 0;
    } finally { form.Close(); }
  }
}
