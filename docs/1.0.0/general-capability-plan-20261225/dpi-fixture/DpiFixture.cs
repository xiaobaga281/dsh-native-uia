using System;
using System.Drawing;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Web.Script.Serialization;
using System.Windows.Forms;

// A receiving window only: no discovery, injection, automation client or global hooks.
internal static class DpiFixture
{
    internal const int Down = 0x0201, Up = 0x0202;
    internal static readonly IntPtr PMv2 = new IntPtr(-4), Unaware = new IntPtr(-1);
    [StructLayout(LayoutKind.Sequential)] internal struct Rect { public int left, top, right, bottom; }
    [StructLayout(LayoutKind.Sequential)] internal struct Pt { public int x,y; }
    [DllImport("user32")] static extern bool SetProcessDpiAwarenessContext(IntPtr value);
    [DllImport("user32")] static extern IntPtr GetThreadDpiAwarenessContext();
    [DllImport("user32")] static extern bool AreDpiAwarenessContextsEqual(IntPtr a, IntPtr b);
    [DllImport("user32")] static extern IntPtr GetWindowDpiAwarenessContext(IntPtr hwnd);
    [DllImport("user32")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr value);
    [DllImport("user32")] static extern bool GetWindowRect(IntPtr hwnd, out Rect r);
    [DllImport("user32")] static extern bool ClientToScreen(IntPtr hwnd, ref Pt p);
    [DllImport("user32")] internal static extern uint GetDpiForWindow(IntPtr hwnd);
    [DllImport("user32")] static extern IntPtr MonitorFromWindow(IntPtr hwnd, uint flags);
    [DllImport("shcore")] static extern int GetScaleFactorForMonitor(IntPtr monitor, out int factor);
    internal static string run, mode, density;
    internal static StreamWriter log;
    static readonly JavaScriptSerializer json = new JavaScriptSerializer();
    static int seq;
    internal static void Emit(string kind, object data)
    {
        log.WriteLine(json.Serialize(new { schema=1, run=run, seq=++seq, utc=DateTime.UtcNow.ToString("o"), kind=kind, data=data }));
    }
    internal static object PhysicalGeometry(IntPtr hwnd)
    {
        Rect native;
        if (!GetWindowRect(hwnd, out native)) throw new InvalidOperationException("Cannot read receiver-native geometry.");
        IntPtr prev = SetThreadDpiAwarenessContext(PMv2);
        if (prev == IntPtr.Zero) throw new InvalidOperationException("Cannot sample physical geometry.");
        try {
            Rect r; Pt p = new Pt();
            if (!GetWindowRect(hwnd, out r) || !ClientToScreen(hwnd, ref p)) throw new InvalidOperationException("Cannot read receiver geometry.");
            return new { windowRectNative=new int[]{native.left,native.top,native.right,native.bottom}, windowRectPx=new int[]{r.left,r.top,r.right,r.bottom}, clientOriginScreenPx=new int[]{p.x,p.y} };
        } finally { SetThreadDpiAwarenessContext(prev); }
    }
    internal static int MonitorScale(IntPtr hwnd)
    {
        int n; return GetScaleFactorForMonitor(MonitorFromWindow(hwnd,2),out n)==0 ? n : 0;
    }
    [STAThread] static int Main(string[] args)
    {
        if (args.Length!=3 || (args[0]!="unaware" && args[0]!="pmv2") || (args[1]!="compact" && args[1]!="tall") || !Path.IsPathRooted(args[2])) {
            Console.Error.WriteLine("DpiFixture.exe <unaware|pmv2> <compact|tall> <new absolute .jsonl>"); return 2;
        }
        mode=args[0]; density=args[1]; run=Guid.NewGuid().ToString("N");
        IntPtr expected=mode=="pmv2"?PMv2:Unaware;
        SetProcessDpiAwarenessContext(expected);
        if (!AreDpiAwarenessContextsEqual(GetThreadDpiAwarenessContext(),expected)) {
            Console.Error.WriteLine("Requested awareness not in effect; aborting."); return 3;
        }
        using (log=new StreamWriter(new FileStream(args[2],FileMode.CreateNew,FileAccess.Write,FileShare.Read),new UTF8Encoding(false))) {
            log.AutoFlush=true;
            Application.EnableVisualStyles(); Application.SetCompatibleTextRenderingDefault(false);
            using (Form form=new QaForm()) {
                if (!AreDpiAwarenessContextsEqual(GetWindowDpiAwarenessContext(form.Handle),expected)) { Emit("invalid",new {reason="HWND awareness mismatch"}); return 4; }
                Application.Run(form);
            }
            Emit("closed",new {}); return 0;
        }
    }
    internal sealed class ReceiverList : ListBox
    {
        protected override void WndProc(ref Message m)
        {
            int msg=m.Msg; object sample=null;
            if ((msg==Down || msg==Up) && Items.Count>0) {
                uint raw=unchecked((uint)m.LParam.ToInt64()); int x=(short)(raw&65535), y=(short)(raw>>16);
                int i=IndexFromPoint(x,y);
                Rectangle rr=i>=0?GetItemRectangle(i):Rectangle.Empty;
                sample=new { lParam=raw,x=x,y=y,row=i<0?null:GetItemText(Items[i]),clientRow=new int[]{rr.X,rr.Y,rr.Width,rr.Height},
                    list=PhysicalGeometry(Handle),form=PhysicalGeometry(FindForm().Handle),monitorScale=MonitorScale(Handle),dpi=GetDpiForWindow(Handle) };
                if (msg==Down) Emit("row-down",sample);
            }
            base.WndProc(ref m);
            if (msg==Up && sample!=null) Emit("row-up",sample);
        }
    }
    internal sealed class QaForm : Form
    {
        readonly TextBox[] fields=new TextBox[3];
        readonly ReceiverList list=new ReceiverList();
        bool ready;
        string[] Values() { return Array.ConvertAll(fields,delegate(TextBox t){return t.Text;}); }
        string Selection() { return list.SelectedItem as string; }
        internal QaForm()
        {
            Text="YuPing DPI QA "+run; AccessibleName=Text; StartPosition=FormStartPosition.CenterScreen;
            AutoScaleMode=AutoScaleMode.None; FormBorderStyle=FormBorderStyle.FixedDialog; MaximizeBox=false; ClientSize=new Size(410,330);
            Button click=new Button(){Text="Button Alpha",AccessibleName="Button Alpha",Bounds=new Rectangle(12,12,123,28)};
            click.Click+=delegate { if(ready) Emit("clicked",new {name="Alpha"}); }; Controls.Add(click);
            string[] names={"Alpha","Beta","Gamma"};
            for(int i=0;i<3;i++) {
                Controls.Add(new Label(){Text="Field "+names[i],Bounds=new Rectangle(12,58+i*34,95,24)});
                fields[i]=new TextBox(){AccessibleName="Field "+names[i],Bounds=new Rectangle(110,56+i*34,245,26)};
                Controls.Add(fields[i]);
            }
            list.AccessibleName="Rows"; list.Bounds=new Rectangle(12,159,230,96); list.IntegralHeight=false;
            list.DrawMode=DrawMode.OwnerDrawFixed; list.ItemHeight=density=="compact"?12:26;
            list.DrawItem+=delegate(object sender,DrawItemEventArgs e){
                if(e.Index<0)return; e.DrawBackground();
                TextRenderer.DrawText(e.Graphics,(string)list.Items[e.Index],e.Font,e.Bounds,e.ForeColor,TextFormatFlags.Left|TextFormatFlags.VerticalCenter|TextFormatFlags.NoPadding);
                e.DrawFocusRectangle();
            };
            list.Items.AddRange(names); Controls.Add(list);
            list.SelectedIndexChanged+=delegate { if(ready) Emit("selected",new {row=Selection()}); };
            Button batch=new Button(){Text="Record Batch",AccessibleName="Record Batch",Bounds=new Rectangle(12,274,135,30)};
            batch.Click+=delegate { if(ready) Emit("batch",new {fields=Values(),row=Selection()}); }; Controls.Add(batch);
            Shown+=delegate {
                ready=true;
                Emit("ready",new { mode=mode,density=density,monitorScale=MonitorScale(Handle),dpi=GetDpiForWindow(Handle),
                    title=Text,hwnd=Handle.ToInt64(),listHwnd=list.Handle.ToInt64(),rowHeight=list.GetItemRectangle(1).Height,
                    form=PhysicalGeometry(Handle),list=PhysicalGeometry(list.Handle),row=Selection(),fields=Values() });
            };
        }
    }
}
