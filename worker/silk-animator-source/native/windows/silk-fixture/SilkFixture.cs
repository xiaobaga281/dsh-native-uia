using System.Reflection;
using System.Windows;
using System.Windows.Media;
using System.Windows.Media.Imaging;
using System.Windows.Threading;
using Size=System.Windows.Size;

namespace DeepSeek.Cua.Animations;
internal static class SilkFixture
{
    private static int checks;
    private static void Check(bool value,string name) { if(!value)throw new Exception(name); checks++; Console.WriteLine("PASS "+name); }
    private static Instruction? Parse(string s) => Instruction.Parse(s,out _);
    private static T Field<T>(object o,string name) => (T)o.GetType().GetField(name,BindingFlags.NonPublic|BindingFlags.Instance)!.GetValue(o)!;
    private static void Pump(int milliseconds)
    {
        var f=new DispatcherFrame();var t=new DispatcherTimer(DispatcherPriority.Background){Interval=TimeSpan.FromMilliseconds(milliseconds)};
        t.Tick+=(_,_)=>{t.Stop();f.Continue=false;};t.Start();Dispatcher.PushFrame(f);
    }
    private static void Render(WindowHint hint,double width,double scale,string path)
    {
        double w=width+2*WindowHint.BoxPadX,h=WindowHint.PillHeight+2*WindowHint.BoxPadY;
        hint.Measure(new Size(w,h));hint.Arrange(new Rect(0,0,w,h));hint.UpdateLayout();
        var bitmap=new RenderTargetBitmap((int)Math.Ceiling(w*scale),(int)Math.Ceiling(h*scale),96*scale,96*scale,PixelFormats.Pbgra32);
        bitmap.Render(hint);
        using var f=File.Create(path);var enc=new PngBitmapEncoder();enc.Frames.Add(BitmapFrame.Create(bitmap));enc.Save(f);
    }
    private static byte[] RenderPillPixels(WindowHint h)
    {
        const double pillW = WindowHint.PillWidth, pillH = WindowHint.PillHeight;
        double w = pillW + 2 * WindowHint.BoxPadX, ht = pillH + 2 * WindowHint.BoxPadY;
        h.Measure(new Size(w, ht)); h.Arrange(new Rect(0, 0, w, ht)); h.UpdateLayout();
        int pw = (int)Math.Ceiling(w), ph = (int)Math.Ceiling(ht);
        var bmp = new RenderTargetBitmap(pw, ph, 96, 96, PixelFormats.Pbgra32);
        bmp.Render(h);
        int x0 = (int)WindowHint.BoxPadX, y0 = (int)WindowHint.BoxPadY, rw = (int)pillW, rh = (int)pillH;
        var p = new byte[rw * rh * 4];
        bmp.CopyPixels(new Int32Rect(x0, y0, rw, rh), p, rw * 4, 0);
        return p;
    }
    private static double BlueBalance(WindowHint h)
    {
        var p = RenderPillPixels(h);
        double sum = 0; for (int i = 0; i < p.Length; i += 4) sum += p[i] - p[i + 2]; return sum / (p.Length / 4);
    }
    // Average lower-floor (bottom 18 rows) mist deviation against top glass rows.
    private static double MistSignal(WindowHint h)
    {
        const int w = (int)WindowHint.PillWidth, ht = (int)WindowHint.PillHeight;
        var p = RenderPillPixels(h);
        double topLum = 0, botDiff = 0; int topN = 0, botN = 0;
        for (int y = 2; y < 7; y++) for (int x = 16; x < w - 16; x++) { int k = (y * w + x) * 4; double a = p[k + 3] / 255.0; if (a > 0.5) { topLum += (p[k] + p[k + 1] + p[k + 2]) / (3.0 * a); topN++; } }
        topLum /= Math.Max(1, topN);
        for (int y = ht - 18; y < ht - 1; y++) for (int x = 16; x < w - 16; x++) { int k = (y * w + x) * 4; double a = p[k + 3] / 255.0; if (a > 0.5) { double lum = (p[k] + p[k + 1] + p[k + 2]) / (3.0 * a); botDiff += Math.Abs(lum - topLum); botN++; } }
        return botDiff / Math.Max(1, botN);
    }
    private static (double Delta, double LeftDip, double RightDip) HorizontalInkDelta(WindowHint hint, double width, double scale, bool inverse)
    {
        double w=width+2*WindowHint.BoxPadX,h=WindowHint.PillHeight+2*WindowHint.BoxPadY;
        hint.Measure(new Size(w,h));hint.Arrange(new Rect(0,0,w,h));hint.UpdateLayout();
        int pw=(int)Math.Ceiling(w*scale),ph=(int)Math.Ceiling(h*scale);
        var bitmap=new RenderTargetBitmap(pw,ph,96*scale,96*scale,PixelFormats.Pbgra32);
        bitmap.Render(hint);
        var px=new byte[pw*ph*4];bitmap.CopyPixels(px,pw*4,0);
        int padX=(int)Math.Round(WindowHint.BoxPadX*scale),padY=(int)Math.Round(WindowHint.BoxPadY*scale);
        int pillW=(int)Math.Round(width*scale);
        int x0=padX+(int)(6*scale),x1=padX+pillW-(int)(6*scale);
        int y0=padY+(int)(7*scale),y1=padY+(int)(24*scale);
        int minX=int.MaxValue,maxX=-1;
        for(int x=x0;x<x1;x++)for(int y=y0;y<=y1;y++)
        {
            int k=(y*pw+x)*4;double a=px[k+3]/255.0;if(a<0.5)continue;
            double lum=(px[k]+px[k+1]+px[k+2])/(3.0*a);
            if(inverse ? lum<150 : lum>130){if(x<minX)minX=x;if(x>maxX)maxX=x;}
        }
        double leftDip=(minX-padX)/scale,rightDip=(padX+pillW-1-maxX)/scale;
        return (Math.Abs(leftDip-rightDip),leftDip,rightDip);
    }
    [STAThread] internal static void Main(string[] args)
    {
        var o=args.Single();Directory.CreateDirectory(o);
        Check(Parse("{\"id\":1,\"method\":\"settle\",\"owner\":\"A\",\"window\":\"42\"}") is {DeferHintMs:0}, "official settle compatible");
        Check(Parse("{\"id\":2,\"method\":\"settle\",\"owner\":\"A\",\"window\":\"42\",\"deferHintMs\":3000}") is {DeferHintMs:3000}, "private visual defer");
        Check(Parse("{\"id\":3,\"method\":\"settle\",\"owner\":\"A\",\"window\":\"42\",\"deferHintMs\":99999}") is {DeferHintMs:3500}, "defer clamp");
        Check(Parse("{\"id\":4,\"method\":\"settle\",\"owner\":\"A\",\"window\":\"42\",\"deferHintMs\":-1}") is {DeferHintMs:0}, "defer negative");
        Check(Parse("{\"id\":5,\"method\":\"show-hint\",\"owner\":\"A\",\"window\":\"42\",\"pid\":123,\"deferRevision\":2}") is {TargetPid:123,DeferRevision:2}, "show hint bound pid and revision");
        Check(Parse("{\"id\":6,\"method\":\"show-hint\",\"owner\":\"A\",\"window\":\"42\"}")==null, "show hint rejects missing pid");
        Check(Parse("{\"id\":7,\"method\":\"clear-window\",\"owner\":\"A\",\"window\":\"42\"}") is {TargetPid:null}, "clear pending window pid optional");
        Check(Parse("{\"id\":8,\"method\":\"clear-window\",\"owner\":\"A\",\"window\":\"42\",\"pid\":0}")==null, "clear rejects zero pid");
        Check(Parse("{\"id\":9,\"method\":\"hint\",\"owner\":\"A\",\"text\":\"已暂停\",\"shortText\":\"已暂停\",\"paused\":true}") is {Paused:true}, "official pause message");
        Check(Parse("{\"id\":10,\"method\":\"configure\",\"reducedMotion\":true}") is {ReducedMotion:true}, "official reduced motion");
        Check(Parse("{\"id\":11,\"method\":\"configure\",\"reducedMotion\":false,\"appearance\":\"inverse\"}") is {Appearance:"inverse"}, "private appearance config");
        Check(Parse("{\"id\":12,\"method\":\"configure\",\"reducedMotion\":false}") is {Appearance:null}, "missing appearance compatible");
        Check(Parse("{\"id\":20,\"method\":\"clear\",\"owner\":\"A\"}") is {ReturnVisual:false}, "ordinary clear cannot return");
        Check(Parse("{\"id\":21,\"method\":\"clear\",\"owner\":\"A\",\"returnVisual\":true}") is {ReturnVisual:true}, "normal clear explicit visual intent");
        Check(Parse("{\"id\":22,\"method\":\"hide-return\",\"owner\":\"123:42\",\"window\":\"42\",\"pid\":123,\"returnRevision\":21}") is {TargetPid:123,ReturnRevision:21}, "handoff ack parse exact identity");
        Check(Parse("{\"id\":23,\"method\":\"hide-return\",\"owner\":\"123:42\",\"window\":\"42\",\"pid\":123}")==null,"handoff missing revision rejected");
        Check(Parse("{\"id\":24,\"method\":\"hide-return\",\"owner\":\"123:42\",\"window\":\"0\",\"pid\":123,\"returnRevision\":21}")==null,"handoff zero hwnd rejected");
        Check(Parse("{\"id\":25,\"method\":\"hide-return\",\"owner\":\"123:42\",\"window\":\"42\",\"pid\":0,\"returnRevision\":21}")==null,"handoff zero pid rejected");
        var retirement=new WindowFeedback.ReturnDefer();
        var record=new WindowFeedback.PresenceWindow("42",123,"running",new[]{"A"},new WindowFeedback.Region(10,20,160,32),new WindowFeedback.Anchor(90,36),new WindowFeedback.Region(0,0,200,100),true,null);
        Check(!retirement.Begin(0,40,record with {Visible=false})&&!retirement.Active,"unseen shell cannot retire");
        Check(!retirement.Begin(0,40,record with {Bounds=null}),"unknown frame cannot retire");
        Check(retirement.Begin(100,41,record)&&retirement.Deadline==400,"last shell bounded visual deadline");
        Check(retirement.Valid(399,true,record.Bounds,true,true)&&!retirement.Valid(400,true,record.Bounds,true,true)&&!retirement.Valid(480,true,record.Bounds,true,true),"handoff exact deadline 300ms and 380ms late rejection");
        Check(!retirement.Valid(101,false,record.Bounds,true,true),"hidden/minimized/invalid target cancels handoff");
        Check(!retirement.Valid(101,true,new WindowFeedback.Region(1,0,200,100),true,true),"moved/resized target cancels handoff");
        Check(!retirement.Valid(101,true,record.Bounds,false,true),"DPI change cancels handoff");
        Check(!retirement.Valid(101,true,record.Bounds,true,false),"new owner cancels handoff");
        Check(!retirement.Matches("124:42",42,123,41)&&!retirement.Matches("123:42",42,124,41)&&!retirement.Matches("123:42",42,123,40)&&!retirement.Matches("123:42",43,123,41),"wrong owner PID HWND or old revision cannot hide new shell");
        Check(retirement.Matches("123:42",42,123,41),"only exact hide-return accepted");
        retirement.Reset();Check(!retirement.Active&&!retirement.Matches("123:42",42,123,41),"cancellation and late ack idempotent");
        var a=new Presence();var b=new Presence();
        a.Hold("A",1000);b.Hold("B",1000);
        a.Pause("A",100);Check(!a.HasRunningOwners&&b.HasRunningOwners,"different windows independently paused/running");
        a.Hold("B",1000);Check(a.HasRunningOwners,"mixed owners running dominates");
        a.Pause("B",100);Check(!a.HasRunningOwners&&a.ActiveOwners.Count()==2,"all owners paused");
        a.Resume("A",200);Check(a.HasRunningOwners,"one owner resume");
        a.Release("A");Check(!a.HasRunningOwners&&a.ActiveOwners.SequenceEqual(new[]{"B"}),"release one holder preserves other");
        a.Release("B");Check(a.At(300,false).Stage==Stage.Gone&&b.HasRunningOwners,"last window holder removed only");
        b.At(1001,false);Check(!b.ActiveOwners.Any(),"running expiry removes holder");
        Check(new Presence().At(0,false).Stage==Stage.Gone,"fresh helper no prior holder");
        var gate = new WindowFeedback.HintDefer();
        gate.Begin(0,3000,11,"A",true);Check(gate.Deadline==3000&&gate.Revision==11,"first-window presentation defer");
        Check(!gate.Show("A",10)&&gate.Deadline==3000,"stale presentation completion rejected");
        Check(!gate.Show("B",11),"other owner presentation completion rejected");
        gate.Sync(100,true,true,new[]{"A"});Check(gate.Deadline==0&&!gate.Show("A",11),"pause releases defer immediately");
        gate.Begin(200,3000,12,"A",true);gate.Sync(201,true,false,new[]{"B"});Check(gate.Deadline==0,"deferred owner left other remains");
        gate.Begin(300,3000,13,"A",true);gate.Sync(301,true,false,Array.Empty<string>());Check(gate.Deadline==0,"last holder clear cancels defer");
        gate.Begin(400,3000,14,"A",true);gate.Sync(3400,true,false,new[]{"A"});Check(gate.Deadline==0,"visual deadline only");
        gate.Begin(500,3000,15,"A",true);gate.Sync(501,false,false,new[]{"A"});Check(gate.Deadline==0,"reduced motion bypass");
        gate.Begin(510,3000,17,"A",true);gate.Sync(511,false,false,new[]{"A"});Check(gate.Deadline==0&&!gate.Show("A",17),"hidden target visual gate cancelled");
        gate.Begin(600,3000,16,"A",true);Check(gate.Show("A",16)&&gate.Deadline==0,"current revision reveal");
        var list=new List<WindowFeedback.PresenceSnapshot>();
        var feedback=new WindowFeedback((_,_)=>{},s=>list.Add(s));
        feedback.BeginInstruction(100);feedback.Configure(true,"正在操作","操作中");feedback.EndInstruction();
        feedback.BeginInstruction(101);feedback.ShowHint("not-held",0,123,99);feedback.ClearWindow("not-held",0,null);feedback.EndInstruction();
        feedback.BeginInstruction(102);feedback.Clear("not-held");feedback.EndInstruction();
        Check(list.Select(s=>s.Revision).SequenceEqual(new long[]{100,101,102}),"forced snapshots monotonic revision");
        Check(list.All(s=>s.Windows.Length==0&&s.Returned==null),"unbound commands cannot create target or fake return");
        feedback.BeginInstruction(107);feedback.Clear("not-held",true);feedback.EndInstruction();
        feedback.BeginInstruction(108);feedback.HideReturn("123:42",42,123,107);feedback.EndInstruction();
        Check(list.All(s=>s.Returned==null&&s.ReturnRevision==null),"unbound normal clear and hide-return cannot create visual");
        feedback.BeginInstruction(103);feedback.Configure(true,appearance:"inverse");feedback.EndInstruction();
        Check(Field<bool>(feedback,"inverse"),"private configured inverse");
        feedback.BeginInstruction(104);feedback.Configure(true,appearance:"wave");feedback.EndInstruction();
        Check(!Field<bool>(feedback,"inverse"),"invalid/missing default orb");
        feedback.BeginInstruction(105);feedback.Configure(true,appearance:"inverse");feedback.EndInstruction();
        feedback.BeginInstruction(106);feedback.Configure(true);feedback.EndInstruction();
        Check(!Field<bool>(feedback,"inverse"),"missing config restores orb");
        var wide=WindowHint.Placement(680,400,16);
        Check(wide is {Width:160,Height:32,X:260,Y:354},"wide official target fixed shell geometry");
        Check(WindowHint.Placement(180,120,8) is {Width:140,Height:32},"narrow shell short variant");
        Check(WindowHint.VariantFor(180,120,8)==WindowHint.Variant.Short,"short label breakpoint");
        Check(WindowHint.Placement(179,120,8)==null&&WindowHint.Placement(220,70,8)==null,"no undersize or clipping");
        Check(WindowHint.Placement(220,220,100)==null,"too much radius cannot fit");
        foreach(double dpi in new[]{1d,1.25,1.5,2d})
        {
            var target=new Win32.Rect {Left=-1200,Top=100,Right=-1200+(int)(680*dpi),Bottom=100+(int)(400*dpi)};
            var shell=WindowHint.ShellBounds(target,dpi,wide!.Value);var host=WindowHint.HostBounds(target,dpi,wide.Value);
            Check(shell.Left>=host.Left&&shell.Right<=host.Right&&shell.Top>=host.Top&&shell.Bottom<=host.Bottom,"shell within host "+dpi);
            Check(Math.Abs((target.Bottom-shell.Bottom)-14*dpi)<=1.1&&Math.Abs(shell.Width-160*dpi)<=1.1,"physical DPI/bottom gap "+dpi);
        }
        Check(WindowHint.PauseSeconds==.55&&WindowHint.ResumeSeconds==.52,"approved transition durations");
        var w=new WindowHint();
        Check(typeof(WindowHint).GetField("texture",BindingFlags.NonPublic|BindingFlags.Instance)==null,"GPU mist removes per-frame WriteableBitmap texture");
        Check(Field<DispatcherTimer>(w,"timer").Interval.TotalMilliseconds<=17.0,"60fps timer interval");
        w.SetState("正在操作","操作中",false,WindowHint.Variant.Full,false);w.Layout(160,false,false);
        double blue=BlueBalance(w), runMist=MistSignal(w);Render(w,160,1,Path.Combine(o,"running100.png"));
        Render(w,160,1.5,Path.Combine(o,"running150.png"));Render(w,160,2,Path.Combine(o,"running200.png"));
        Check(!Field<DispatcherTimer>(w,"timer").IsEnabled,"reduced static stops timer");
        w.SetState("已暂停","已暂停",true,WindowHint.Variant.Full,false);w.Layout(160,false,false);
        double gray=BlueBalance(w), pausedMist=MistSignal(w);Render(w,160,1.5,Path.Combine(o,"paused150.png"));
        Check(blue>gray+0.25 && runMist>pausedMist+5,"actual running mist richer and cooler than paused");
        w.SetState("正在操作","操作中",false,WindowHint.Variant.Short,false);w.Layout(140,false,false);
        Render(w,140,1.25,Path.Combine(o,"short125.png"));
        w.Hide();Check(!Field<DispatcherTimer>(w,"timer").IsEnabled,"hidden stops timer");
        w.SetState("正在操作","操作中",false,WindowHint.Variant.Full,true);w.Layout(160,true,false);
        Check(Field<DispatcherTimer>(w,"timer").IsEnabled,"visible running timer");
        int shadowWritesBefore=Field<int>(w,"shadowColorWrites");
        Pump(90);double motion=Field<double>(w,"motionClock");Check(motion>0,"visible running phase advances");
        Check(Field<int>(w,"shadowColorWrites")==shadowWritesBefore,"steady-state running never dirties DropShadowEffect color");
        w.SetState("已暂停","已暂停",true,WindowHint.Variant.Full,true);Pump(650);
        double frozen=Field<double>(w,"motionClock");Check(!Field<DispatcherTimer>(w,"timer").IsEnabled,"paused freezes timer");
        Pump(110);Check(Field<double>(w,"motionClock")==frozen,"paused motion phase held");
        w.SetState("正在操作","操作中",false,WindowHint.Variant.Full,true);Pump(650);
        Check(Field<double>(w,"motionClock")>frozen&&Field<DispatcherTimer>(w,"timer").IsEnabled,"resume continues phase");
        w.Hide();Check(!Field<DispatcherTimer>(w,"timer").IsEnabled,"closed/hidden drains animated timer");
        w.SetState("正在操作","操作中",false,WindowHint.Variant.Full,false);w.Layout(160,false,false);
        byte[] PixelBytes() => RenderPillPixels(w);
        var dark=PixelBytes();var clockBefore=Field<double>(w,"motionClock");
        w.SetAppearance(true);Check(BlueBalance(w)>0,"inverse running blue accent");
        Render(w,160,1,Path.Combine(o,"inverse-running100.png"));
        Render(w,160,1.5,Path.Combine(o,"inverse-running150.png"));
        Render(w,160,2,Path.Combine(o,"inverse-running200.png"));
        w.SetState("已暂停","已暂停",true,WindowHint.Variant.Full,false);w.Layout(160,false,false);
        Render(w,160,1,Path.Combine(o,"inverse-paused100.png"));Render(w,160,1.5,Path.Combine(o,"inverse-paused150.png"));Render(w,160,2,Path.Combine(o,"inverse-paused200.png"));
        w.SetState("正在操作","操作中",false,WindowHint.Variant.Short,false);w.Layout(140,false,false);
        Render(w,140,1.25,Path.Combine(o,"inverse-short125.png"));w.SetState("已暂停","已暂停",true,WindowHint.Variant.Short,false);
        Render(w,140,1.25,Path.Combine(o,"inverse-short-paused125.png"));
        w.Layout(84,false,false);Render(w,84,1,Path.Combine(o,"inverse-compact100.png"));
        w.Layout(64,false,false);Render(w,64,1,Path.Combine(o,"inverse-minimum100.png"));
        Check(Field<double>(w,"motionClock")==clockBefore&&!Field<DispatcherTimer>(w,"timer").IsEnabled,"appearance changes only presentation, frozen phase");
        w.SetState("正在操作","操作中",false,WindowHint.Variant.Full,false);w.Layout(160,false,false);w.SetAppearance(false);
        Check(PixelBytes().SequenceEqual(dark),"dark exact pixel round-trip after inverse");
        foreach(bool paper in new[]{false,true})foreach(bool isPaused in new[]{false,true})
        {
            w.Hide();w.SetAppearance(paper);
            w.SetState(isPaused?"已暂停":"正在操作",isPaused?"已暂停":"操作中",isPaused,WindowHint.Variant.Full,false);
            w.Layout(160,false,false);
            var m=HorizontalInkDelta(w,160,2.0,paper);
            string tag=(paper?"inverse":"dark")+"-"+(isPaused?"paused":"running");
            Check(m.Delta<=1.0,$"horizontal ink symmetry {tag} (L={m.LeftDip:F2}, R={m.RightDip:F2}, d={m.Delta:F2})");
        }
        // Render the actual new retirement shell in both themes, without creating a window.
        foreach(bool paper in new[]{false,true})
        {
            w.Hide();w.SetAppearance(paper);w.SetState(null,null,false,WindowHint.Variant.Full,true);w.Layout(160,true,false);
            Pump(50);var activeSignal=MistSignal(w);w.RetireVisual();double heldClock=Field<double>(w,"motionClock");var frozenPixels=PixelBytes();
            Render(w,160,1.5,Path.Combine(o,paper?"inverse-retired150.png":"retired150.png"));
            Check(!Field<DispatcherTimer>(w,"timer").IsEnabled&&Field<System.Windows.Controls.Grid>(w,"row").Opacity==0,"retired visual has no status or motion "+paper);
            Check(activeSignal>MistSignal(w)+3,"retired visual neutralizes active mist "+paper);
            Pump(90);Check(Field<double>(w,"motionClock")==heldClock&&frozenPixels.SequenceEqual(PixelBytes()),"retired neutral material holds exactly "+paper);
            w.SetState(null,null,true,WindowHint.Variant.Full,true);w.Layout(160,true,false);
            Check(Field<System.Windows.Controls.Grid>(w,"row").Opacity==1&&!Field<bool>(w,"returningVisual"),"new holder restores valid native state "+paper);
        }
        w.Hide();
        Console.WriteLine("BLUE_BALANCE="+blue+" PAUSED="+gray);
        Console.WriteLine("PASS_TOTAL="+checks);
    }
}