// Capsule material morph; physical pixels, with original capsule geometry and IndSmoke.
// No desktop sampling or input calls. All native handles below belong to transient visual surfaces.
namespace YupingSilk {
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Interop;
using System.Windows.Media;
using System.Windows.Media.Animation;
using System.Windows.Media.Effects;
using System.Windows.Media.Imaging;
using System.Windows.Shapes;

struct V {
 public readonly double X,Y;
 public V(double x,double y){X=x;Y=y;}
 public static V operator +(V a,V b){return new V(a.X+b.X,a.Y+b.Y);}
 public static V operator -(V a,V b){return new V(a.X-b.X,a.Y-b.Y);}
 public static V operator *(V a,double s){return new V(a.X*s,a.Y*s);}
 public double Len{get{return Math.Sqrt(X*X+Y*Y);}}
}
public static class MathS {
 public const double DesignS=1.7;
 public static double C(double x,double a=0,double b=1){return Math.Min(b,Math.Max(a,x));}
 public static double E(double x){x=C(x);return x*x*x*(10+x*(-15+6*x));}
 public static double S(double x){x=C(x);return x*x*(3-2*x);}
 public static double L(double a,double b,double u){return a+(b-a)*u;}
}
// Capsule morph: one convex liquid-like contour with the original IndSmoke material.
// Physical coordinates; no screen pixels, lens, refraction or input path.
public sealed class CapsuleShape {
 public readonly Point[] Outline;
 public readonly Rect Bounds;
 public readonly double Rounded,Bottomness,Fog,Time;
 // Normal short completion only: preserve the last frame's center and material, without inventing a bottom anchor.
 public CapsuleShape Contract(double progress){
  if(progress<=0)return this;
  double k=1-.84*MathS.E(progress);
  Point center=new Point(Bounds.X+Bounds.Width*.5,Bounds.Y+Bounds.Height*.5);
  Point[] contour=null;
  if(Outline!=null){contour=new Point[Outline.Length];for(int i=0;i<contour.Length;i++)
    contour[i]=new Point(center.X+(Outline[i].X-center.X)*k,center.Y+(Outline[i].Y-center.Y)*k);}
  Rect r=new Rect(center.X-Bounds.Width*k*.5,center.Y-Bounds.Height*k*.5,Bounds.Width*k,Bounds.Height*k);
  return new CapsuleShape(contour,r,Rounded<0?Rounded:Rounded*k,Bottomness,Fog,Time);
 }
 public CapsuleShape(Point[] pts,Rect bounds,double rounded,double bottomness,double fog,double time){
  Outline=pts;Bounds=bounds;Rounded=rounded;Bottomness=bottomness;Fog=fog;Time=time;
 }
}
public sealed class CapsuleFlight {
 public const double OutDuration=1.35,ReturnDuration=1.45,JoinSeconds=.18,ReleaseSeconds=.14;
 const double LeadingGatherPortion=.30;
 public const double OutboundGatherSeconds=LeadingGatherPortion*(OutDuration-ReleaseSeconds);
 const double TravelFinish=.86,ContactStart=.72,ContactFull=.80,SpreadStart=.735;
 public const double ReturnShoulderStart=SpreadStart*(ReturnDuration-JoinSeconds);
 public readonly bool Back;public readonly double Total,Scale,SettleAt;
 readonly Rect from,to;
 readonly V a,b,c,d,launch;
 readonly double departureSide,arrivalSide,launchReach,contactAxis;
 public CapsuleFlight(Rect from,Rect to,Rect screen,bool back,double scale){
  this.from=from;this.to=to;Scale=scale;Back=back;Total=back?ReturnDuration:OutDuration;
  SettleAt=back?Total-JoinSeconds:Total;
  a=new V(from.X+from.Width*.5,from.Y+from.Height*.5);
  d=new V(to.X+to.Width*.5,to.Y+to.Height*.5);
  double dx=d.X-a.X,dy=d.Y-a.Y,span=(d-a).Len;
  double margin=Math.Min(90*scale,screen.Width*.06),min=screen.Left+margin,max=screen.Right-margin;
  if(min>max)min=max=(screen.Left+screen.Right)*.5;
  // A nearly horizontal/short journey follows the actual displacement. Do not
  // introduce the old same-sided arch that can reverse the tangent on a tiny route.
  if(Math.Abs(dy)<120*scale||span<180*scale){
   b=a+(d-a)*.31;c=d-(d-a)*.31;
  }else if(Math.Abs(dx)>=240*scale){
   double lead=Math.Min(Math.Abs(dx)*.46,210*scale),dir=Math.Sign(dx);
   b=new V(MathS.C(a.X+dir*lead,min,max),a.Y+dy*.08);
   c=new V(MathS.C(d.X-dir*lead,min,max),d.Y-dy*.08);
  }else{
   // Choose the bend from the outbound direction in both cases. Returning
   // reverses the same four control points even when the anchors are aligned.
   double arch=Math.Min(165*scale,span*.22)*(Math.Abs(dx)>24*scale?Math.Sign(back?-dx:dx):1);
   b=new V(MathS.C(a.X+arch*(back?.92:1),min,max),a.Y+dy*.1);
   c=new V(MathS.C(d.X+arch*(back?1:.92),min,max),d.Y-dy*.1);
  }
  V dep=b-a,arr=d-c;
  launch=dep.Len>1e-6?dep*(1/dep.Len):new V(0,dy>=0?1:-1);
  // Left/right shoulders use the true signed path orientation at their joints.
  // A vertical approach can spread both shoulders together with no arbitrary handedness.
  // On an almost overlapping anchor, directional shoulder lead must scale with
  // the actual tiny travel distance; otherwise the shell centre appears to step
  // backward by more than the journey itself while the core gathers.
  double directionStrength=MathS.E(span/(1.2*Math.Max(from.Height,to.Height)));
  departureSide=MathS.C(launch.X,-1,1)*directionStrength;
  arrivalSide=arr.Len>1e-6?MathS.C(arr.X/arr.Len,-1,1)*directionStrength:0;
  double sa=Math.Max(0,(from.Width-from.Height)*.5);
  double free=Math.Abs(launch.X)<1e-6?sa:(launch.X>0?screen.Right-a.X:a.X-screen.Left)/Math.Abs(launch.X);
  launchReach=Math.Max(0,Math.Min(Math.Min(sa*.72,Math.Max(0,free-from.Height*.65)),span*.27))*Math.Abs(departureSide);
  // Contact is with the destination boundary facing the direction of travel. Most
  // bottom/upward routes meet the lower/upper lip; near-horizontal routes meet a side.
  Rect intersection=Rect.Intersect(from,to);
  bool overlap=span<Math.Max(from.Height,to.Height)||(!intersection.IsEmpty&&
   intersection.Width*intersection.Height>=.33*Math.Min(from.Width*from.Height,to.Width*to.Height));
  contactAxis=overlap?0:Math.Abs(dy)>=Math.Max(1e-6,Math.Abs(dx)*.18)?(dy>=0?2:-2):(dx>=0?1:-1);
 }
 static double EaseVelocity(double u,double start,double duration){
  double p=MathS.C((u-start)/duration);return 30*p*p*(1-p)*(1-p)/duration;
 }
 static double Cross(Point o,Point a,Point b){return (a.X-o.X)*(b.Y-o.Y)-(a.Y-o.Y)*(b.X-o.X);}
 static Point[] Hull(Point[] pts){
  Array.Sort(pts,delegate(Point p,Point q){int x=p.X.CompareTo(q.X);return x==0?p.Y.CompareTo(q.Y):x;});
  Point[] hull=new Point[pts.Length*2];int n=0;
  foreach(Point p in pts){while(n>=2&&Cross(hull[n-2],hull[n-1],p)<=1e-9)n--;hull[n++]=p;}
  int k=n+1;
  for(int i=pts.Length-2;i>=0;i--){Point p=pts[i];while(n>=k&&Cross(hull[n-2],hull[n-1],p)<=1e-9)n--;hull[n++]=p;}
  Array.Resize(ref hull,n-1);return hull;
 }
 public CapsuleShape Sample(double elapsed){
  double release=Back?0:ReleaseSeconds;
  double u=MathS.C((elapsed-release)/(SettleAt-release));
  double fog=Back?MathS.E(u/.38):1.0,bd=Back?1-MathS.E(u):MathS.E(u);
  if(u<=0)return new CapsuleShape(null,from,from.Height*.5,Back?1:0,fog,elapsed);
  if(u>=1)return new CapsuleShape(null,to,to.Height*.5,Back?0:1,fog,elapsed);
  // Take off from the material's own leading shoulder. The adjacent core advances
  // as that shoulder is consumed; the opposite shoulder follows with a small lag.
  // The launch offset decays continuously as the guide carries the released drop.
  double delayLeft=Math.Max(0,departureSide),delayRight=Math.Max(0,-departureSide);
  double gather=MathS.E(u/.33),gLeft=MathS.E((u-.032*delayLeft)/(LeadingGatherPortion+.045*delayLeft));
  double gRight=MathS.E((u-.032*delayRight)/(LeadingGatherPortion+.045*delayRight));
  double leadGather=MathS.E(u/LeadingGatherPortion);
  double dropBias=1-MathS.E((u-.23)/.42),bias=launchReach*leadGather*dropBias;
  double biasVelocity=launchReach*(EaseVelocity(u,0,LeadingGatherPortion)*dropBias-leadGather*EaseVelocity(u,.23,.42));
  double travelU=MathS.C(u/TravelFinish),travel=MathS.E(travelU),v=1-travel;
  V center=a*(v*v*v)+b*(3*v*v*travel)+c*(3*v*travel*travel)+d*(travel*travel*travel)+launch*bias;
  V tangent=(b-a)*(3*v*v)+(c-b)*(6*v*travel)+(d-c)*(3*travel*travel);
  // The true center velocity includes the advancing/relaxing source material.
  // Keep pitch continuous through contact and align it with the destination shell.
  V velocity=tangent*EaseVelocity(u,0,TravelFinish)+launch*biasVelocity;
  V heading=velocity.Len>1e-6?velocity:tangent;
  if(heading.Len<1e-6)heading=d-a;
  double phi=Math.Atan2(heading.Y,heading.X),landingPitch=MathS.E((u-.69)/.26);
  double flat=arrivalSide<0?Math.PI:0;
  phi+=Math.Atan2(Math.Sin(flat-phi),Math.Cos(flat-phi))*landingPitch;
  double cs=Math.Cos(phi),sn=Math.Sin(phi);
  double speed=MathS.C(velocity.Len/((SettleAt-release)*1100*Scale));
  // Begin softening and opening the shoulders during the final approach. The
  // contact constraint below still keeps the leading edge on the real target lip.
  double land=MathS.E((u-.75)/.25);
  double leftStart=SpreadStart+.035*Math.Max(0,arrivalSide),rightStart=SpreadStart+.035*Math.Max(0,-arrivalSide);
  double lLeft=MathS.E((u-leftStart)/(1-leftStart)),lRight=MathS.E((u-rightStart)/(1-rightStart));
  double ra=from.Height*.5,rb=to.Height*.5,sa=Math.Max(0,from.Width*.5-ra),sb=Math.Max(0,to.Width*.5-rb);
  double le=sa*(1-gLeft)+sb*lLeft,re=sa*(1-gRight)+sb*lRight;
  double rad=(31.9+1.5*Math.Pow(Math.Sin(Math.PI*u),2))*Scale;
  double ex=rad*(1+.29*speed),ey=rad*(.97-.13*speed);
  double impact=Math.Pow(Math.Sin(Math.PI*MathS.C((u-.78)/.22)),2);
  Point[] pts=new Point[256];
  for(int i=0;i<128;i++){
   // Critical: the capsule core and turning drop must share WORLD-angle support.
   // Blending same local index after rotation cancels opposite points when flying left.
   double world=2*Math.PI*i/128,q=world-phi,co=Math.Cos(q),s=Math.Sin(q),tail=.5*(1-co);
   double wc=Math.Cos(world),ws=Math.Sin(world);
   double x=ex*(co-.19*tail*tail*tail*speed+.055*(1-co*co));
   double y=ey*s*(1+.24*co*speed);
   double xx=x*cs-y*sn,yy=x*sn+y*cs;
   xx=MathS.L(MathS.L(ra*wc,xx,gather),rb*wc,land);
   yy=MathS.L(MathS.L(ra*ws,yy,gather),rb*ws,land);
   xx*=1+.070*impact;yy*=1-.055*impact;
   pts[i]=new Point(center.X+xx+re,center.Y+yy);
   pts[i+128]=new Point(center.X+xx-le,center.Y+yy);
  }
  Point[] hull=Hull(pts);Rect bounds=new Rect(hull[0],hull[0]);foreach(Point p in hull)bounds.Union(p);
  // Absorb the last slip into a bounded contact constraint. For near-horizontal arrivals,
  // pin the middle, rather than pull a small drop past its destination to the far edge.
  // On a vertical join, the
  // leading edge remains on the target lip while the other shoulder unfolds.
  double lockIn=MathS.E((u-ContactStart)/(ContactFull-ContactStart)),shiftX=0,shiftY=0;
  if(contactAxis==2)shiftY=(to.Bottom-bounds.Bottom)*lockIn;
  else if(contactAxis==-2)shiftY=(to.Top-bounds.Top)*lockIn;
  else if(Math.Abs(contactAxis)==1)shiftX=(d.X-(bounds.Left+bounds.Right)*.5)*lockIn;
  if(shiftX!=0||shiftY!=0){for(int i=0;i<hull.Length;i++)hull[i]=new Point(hull[i].X+shiftX,hull[i].Y+shiftY);bounds.Offset(shiftX,shiftY);}
  return new CapsuleShape(hull,bounds,-1,bd,fog,elapsed);
 }
}

}
// The original renderer's same three IndSmoke seeds, source wavelengths, opacity and pigment.
// Only the enclosing geometry deforms; the clouds never become a second material.
namespace YupingSilk {
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Interop;
using System.Windows.Media;
using System.Windows.Media.Animation;
using System.Windows.Media.Effects;
using System.Windows.Media.Imaging;
using System.Windows.Shapes;
public sealed class CapsuleRaster {
 public readonly Int32Rect Bounds;
 public readonly BitmapSource Image;
 CapsuleRaster(Int32Rect bounds,BitmapSource bitmap){Bounds=bounds;Image=bitmap;}
 public const int Width=160,Height=32;
 const int W=Width,H=Height,TW=256,TH=20;
 static byte[] far,near,nearB;
 static readonly double[] LateralLut=BuildLateralLut();
 static double[] BuildLateralLut(){
  double[] lut=new double[W];
  for(int x=0;x<W;x++)lut[x]=Lateral((x+.5)/W);
  return lut;
 }
 public static void SetMasks(byte[] a,byte[] b,byte[] c){
  if(a==null||b==null||c==null||a.Length!=TW*TH*4||b.Length!=a.Length||c.Length!=a.Length)
   throw new ArgumentException("IndSmoke masks");
  far=a;near=b;nearB=c;
 }
 static readonly Color darkTop=Color.FromArgb(248,11,13,16),darkBottom=Color.FromArgb(236,11,13,16);
 static readonly Color paperTop=Color.FromArgb(252,255,255,255),paperBottom=Color.FromArgb(245,233,237,242);
 static readonly Pen darkRim=CreateRimPen(false),paperRim=CreateRimPen(true);
 static Pen CreateRimPen(bool inverse){
  Color e0=inverse?Color.FromArgb(44,0,0,0):Color.FromArgb(54,235,242,252);
  Color e1=inverse?Color.FromArgb(10,0,0,0):Color.FromArgb(10,235,242,252);
  LinearGradientBrush edge=new LinearGradientBrush(e0,e1,90);edge.Freeze();
  Pen rim=new Pen(edge,1.0);rim.LineJoin=PenLineJoin.Round;rim.Freeze();return rim;
 }
 public static Pen RimPen(bool inverse,double strokeWidth){
  if(Math.Abs(strokeWidth-1.0)<.001)return inverse?paperRim:darkRim;
  Color e0=inverse?Color.FromArgb(44,0,0,0):Color.FromArgb(54,235,242,252);
  Color e1=inverse?Color.FromArgb(10,0,0,0):Color.FromArgb(10,235,242,252);
  LinearGradientBrush edge=new LinearGradientBrush(e0,e1,90);edge.Freeze();
  Pen rim=new Pen(edge,strokeWidth);rim.LineJoin=PenLineJoin.Round;rim.Freeze();return rim;
 }
 static double M(double a,double b,double t){return MathS.L(a,b,t);}
 static byte Byte(double c){return (byte)Math.Round(MathS.C(c,0,255));}
 static double Field(byte[] f,double u,double y){
  double x=(u-Math.Floor(u))*TW-.5,fy=MathS.C(y,0,TH-1);
  int i=(int)Math.Floor(x),j=(int)Math.Floor(fy),i0=(i+TW)%TW,i1=(i+1+TW)%TW,j1=Math.Min(j+1,TH-1);
  double a=M(f[(j*TW+i0)*4+3],f[(j*TW+i1)*4+3],x-i);
  double b=M(f[(j1*TW+i0)*4+3],f[(j1*TW+i1)*4+3],x-i);
  return M(a,b,fy-j)/255.0;
 }
 static double Lateral(double u){
  double x=Math.Min(u,1-u);
  return x<.06?M(0,28,x/.06)/255:x<.14?M(28,132,(x-.06)/.08)/255:x<.24?M(132,255,(x-.14)/.10)/255:1;
 }
 public static Color[] DefaultColors(bool inverse){return inverse?new[]{paperTop,paperBottom}:new[]{darkTop,darkBottom};}
 public static void FillPixels(CapsuleShape f,bool inverse,double warm,Color[] source,bool mist,byte[] pixels){
  if(far==null||near==null||nearB==null)throw new InvalidOperationException("IndSmoke not initialized");
  Color[] src=source??DefaultColors(inverse);
  Color bottomTop=inverse?paperTop:darkTop;
  Color bottomEnd=inverse?Color.FromArgb(246,235,239,245):Color.FromArgb(239,14,17,22);
  double b=f.Bottomness,t=f.Time,topMist=mist?1:0,opacity=f.Fog*M(topMist,1,b);
  double stop=MathS.C(warm)*(1-b);
  double fr=inverse?M(104,112,stop):M(216,255,stop),fg=inverse?M(111,98,stop):M(230,116,stop),fb=inverse?M(123,105,stop):M(248,120,stop);
  double nr=inverse?M(52,59,stop):M(242,255,stop),ng=inverse?M(58,50,stop):M(248,196,stop),nb=inverse?M(68,56,stop):M(255,198,stop);
  double rr=inverse?M(135,179,stop):M(226,255,stop),rg=inverse?M(143,102,stop):M(238,98,stop),rb=inverse?M(155,110,stop):M(252,102,stop);
  double fo=M(inverse?.22:.34,inverse?.24:.36,b),no=M(inverse?.32:.24,inverse?.34:.26,b),nbo=M(inverse?.26:.20,inverse?.28:.22,b),ro=M(inverse?.18:.30,inverse?.20:.28,b);
  fo=M(fo,inverse?.22:.32,stop)*opacity;
  no=M(no,inverse?.30:.22,stop)*opacity*M(.46,1,.5+.5*Math.Sin(t/11*2*Math.PI));
  nbo=M(nbo,inverse?.24:.18,stop)*opacity*M(.46,1,.5+.5*Math.Sin((t+5.5)/11*2*Math.PI));
  ro=M(ro,inverse?.18:.30,stop)*opacity*(.9+.1*Math.Sin(t*1.3));
  double buoy=Math.Sin(t/9.5*2*Math.PI)*.55,buoyB=Math.Sin(t/12.5*2*Math.PI)*.45;
  for(int y=0;y<H;y++){
   double sy=(y+.5)/H;
   double ar=M(M(src[0].A,src[1].A,sy),M(bottomTop.A,bottomEnd.A,sy),b)/255.0;
   double br=M(M(src[0].R,src[1].R,sy),M(bottomTop.R,bottomEnd.R,sy),b),bg=M(M(src[0].G,src[1].G,sy),M(bottomTop.G,bottomEnd.G,sy),b),bb=M(M(src[0].B,src[1].B,sy),M(bottomTop.B,bottomEnd.B,sy),b);
   int fy=y-H+TH;
   for(int x=0;x<W;x++){
    double r=br,g=bg,c=bb;
    if(fy>=0&&opacity>.001){
     double lat=LateralLut[x],rx=2*(x+.5)/W-1,dy=(H-.5-y)/6.2,di=Math.Sqrt(rx*rx+dy*dy);
     double a=(di<.38?M(.72,.30,di/.38):di<.75?M(.30,.08,(di-.38)/.37):di<1?M(.08,0,(di-.75)/.25):0)*ro*lat;
     r=M(r,rr,a);g=M(g,rg,a);c=M(c,rb,a);
     a=Field(far,(x+.5)/224+t/43,fy)*fo*lat;r=M(r,fr,a);g=M(g,fg,a);c=M(c,fb,a);
     a=Field(near,(x+.5)/154+t/19,fy+buoy)*no*lat;r=M(r,nr,a);g=M(g,ng,a);c=M(c,nb,a);
     a=Field(nearB,(x+.5)/188+t/29,fy+buoyB)*nbo*lat;r=M(r,nr,a);g=M(g,ng,a);c=M(c,nb,a);
    }
    int ix=(y*W+x)*4;pixels[ix]=Byte(c*ar);pixels[ix+1]=Byte(g*ar);pixels[ix+2]=Byte(r*ar);pixels[ix+3]=Byte(255*ar);
   }
  }
 }
 // The destination remains the original WindowHint gradient. The return starts with that
 // neutral retired shell, then the original active/stopped cloud palette reappears.
 public static BitmapSource Material(CapsuleShape f,bool inverse,double warm,Color[] source,bool mist){
  byte[] pixels=new byte[W*H*4];
  FillPixels(f,inverse,warm,source,mist,pixels);
  BitmapSource bitmap=BitmapSource.Create(W,H,96,96,PixelFormats.Pbgra32,null,pixels,W*4);bitmap.Freeze();return bitmap;
 }
 public static Geometry BuildShapeGeometry(CapsuleShape f,double ox,double oy){
  Geometry path;
  if(f.Outline==null){
   Rect box=new Rect(f.Bounds.X-ox,f.Bounds.Y-oy,f.Bounds.Width,f.Bounds.Height);
   path=new RectangleGeometry(box,f.Rounded,f.Rounded);
  }else{
   StreamGeometry poly=new StreamGeometry();
   using(StreamGeometryContext ctx=poly.Open()){
    Point p=f.Outline[0];ctx.BeginFigure(new Point(p.X-ox,p.Y-oy),true,true);
    for(int i=1;i<f.Outline.Length;i++){p=f.Outline[i];ctx.LineTo(new Point(p.X-ox,p.Y-oy),true,true);}
   }
   path=poly;
  }
  path.Freeze();return path;
 }
 public static CapsuleRaster Render(CapsuleShape f,double scale,bool inverse,double warm,Color[] source,bool mist){
  if(f==null||scale<=0||f.Bounds.IsEmpty||f.Bounds.Width<=0||f.Bounds.Height<=0)return null;
  int pad=(int)Math.Ceiling(scale*1.7)+2,x=(int)Math.Floor(f.Bounds.Left)-pad,y=(int)Math.Floor(f.Bounds.Top)-pad;
  int w=(int)Math.Ceiling(f.Bounds.Right)+pad-x,h=(int)Math.Ceiling(f.Bounds.Bottom)+pad-y;
  if(w<=0||h<=0||w>4096||h>4096||(long)w*h>400000)return null;
  Geometry path=BuildShapeGeometry(f,x,y);
  DrawingVisual drawing=new DrawingVisual();
  using(DrawingContext dc=drawing.RenderOpen()){
   var tex=Material(f,inverse,warm,source,mist);
   var brush=new ImageBrush(tex);brush.Stretch=Stretch.Fill;brush.Freeze();
   Pen rim=RimPen(inverse,scale*3.4);
   // Clip the stroke inside the exact stadium, as both real Border widgets do.
   dc.PushClip(path);dc.DrawGeometry(brush,rim,path);dc.Pop();
  }
  RenderTargetBitmap bm=new RenderTargetBitmap(w,h,96,96,PixelFormats.Pbgra32);bm.Render(drawing);bm.Freeze();
  return new CapsuleRaster(new Int32Rect(x,y,w,h),bm);
 }
}
sealed class FlightSurface:IDisposable {
 [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr h,IntPtr next,int x,int y,int w,int height,uint flags);
 [DllImport("user32.dll")] static extern bool SetWindowDisplayAffinity(IntPtr h,uint affinity);
 [DllImport("user32.dll")] static extern bool GetWindowDisplayAffinity(IntPtr h,out uint affinity);
 [DllImport("user32.dll",EntryPoint="GetWindowLongW")] static extern int GetWindowLong(IntPtr h,int n);
 [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr h,int command);
 const int Transparent=0x20,ToolWindow=0x80,NoActivate=0x08000000,Layered=0x80000,Topmost=8;
 HwndSource hwnd; readonly DrawingVisual visual=new DrawingVisual();
 Int32Rect last; bool shown,fadeReady;
 byte[] directPixels; WriteableBitmap directBitmap; ImageBrush directBrush;
 ScaleTransform fadeScale; TranslateTransform fadeMove; TransformGroup fadeGroup;
 public FlightSurface(Int32Rect rect){
  // Not shown until capture affinity and non-interactive styles are confirmed.
  HwndSourceParameters p=new HwndSourceParameters("dsh-yuping-silk",rect.Width,rect.Height);
  p.WindowStyle=unchecked((int)0x80000000);p.ExtendedWindowStyle=Transparent|ToolWindow|NoActivate|Topmost;
  p.PositionX=rect.X;p.PositionY=rect.Y;p.UsesPerPixelOpacity=true;
  try {
   hwnd=new HwndSource(p);hwnd.AddHook(Hook);hwnd.RootVisual=visual;
   int bits=GetWindowLong(hwnd.Handle,-20);uint affinity;
   int needed=Transparent|ToolWindow|NoActivate|Layered|Topmost;
   if((bits&needed)!=needed||!SetWindowDisplayAffinity(hwnd.Handle,0x11)||!GetWindowDisplayAffinity(hwnd.Handle,out affinity)||affinity!=0x11)
    throw new InvalidOperationException("silk surface styles/capture exclusion unconfirmed");
  }catch{Dispose();throw;}
 }
 static IntPtr Hook(IntPtr hwnd,int msg,IntPtr w,IntPtr l,ref bool handled){
  if(msg==0x84){handled=true;return new IntPtr(-1);} // HTTRANSPARENT
  if(msg==0x21){handled=true;return new IntPtr(3);} // MA_NOACTIVATE
  return IntPtr.Zero;
 }
 void Place(Int32Rect rect){
  if(!last.Equals(rect)||!shown){
   if(!SetWindowPos(hwnd.Handle,IntPtr.Zero,rect.X,rect.Y,rect.Width,rect.Height,0x0010|0x0004|0x0200))
    throw new InvalidOperationException("silk placement failed");
   last=rect;
  }
 }
 // Direct vector + reusable WriteableBitmap draw into the layered surface; skips per-frame RenderTargetBitmap.
 public void DrawDirect(CapsuleShape f,double scale,bool inverse,double warm,Color[] source,bool mist,Int32Rect rect){
  if(hwnd==null||f==null)return;
  if(fadeReady){visual.Transform=Transform.Identity;fadeReady=false;}
  Place(rect);
  if(directBitmap==null){
   directPixels=new byte[CapsuleRaster.Width*CapsuleRaster.Height*4];
   directBitmap=new WriteableBitmap(CapsuleRaster.Width,CapsuleRaster.Height,96,96,PixelFormats.Pbgra32,null);
   directBrush=new ImageBrush(directBitmap){Stretch=Stretch.Fill};
  }
  CapsuleRaster.FillPixels(f,inverse,warm,source,mist,directPixels);
  directBitmap.WritePixels(new Int32Rect(0,0,CapsuleRaster.Width,CapsuleRaster.Height),directPixels,CapsuleRaster.Width*4,0);
  Matrix m=hwnd.CompositionTarget.TransformFromDevice;
  Geometry path=CapsuleRaster.BuildShapeGeometry(f,rect.X,rect.Y);
  Pen rim=CapsuleRaster.RimPen(inverse,scale*3.4);
  using(DrawingContext dc=visual.RenderOpen()){
   dc.PushTransform(new MatrixTransform(m));
   dc.PushClip(path);dc.DrawGeometry(directBrush,rim,path);dc.Pop();
   dc.Pop();
  }
  if(!shown){ShowWindow(hwnd.Handle,4);shown=true;} // SW_SHOWNOACTIVATE
 }
 // Renders a static rounded glass card once for fade return; subsequent frames animate Transform + Opacity only.
 public void DrawFadeCard(Rect physBounds,double scale,bool inverse,Color[] source,Int32Rect rect){
  if(hwnd==null)return;
  bool needDraw=!fadeReady||!last.Equals(rect);
  Place(rect);
  Matrix m=hwnd.CompositionTarget.TransformFromDevice;
  if(needDraw){
   Color[] src=source??CapsuleRaster.DefaultColors(inverse);
   LinearGradientBrush fill=new LinearGradientBrush(src[0],src[1],90);fill.Freeze();
   Rect local=new Rect(physBounds.X-rect.X,physBounds.Y-rect.Y,physBounds.Width,physBounds.Height);
   double rad=physBounds.Height*.5;
   RectangleGeometry path=new RectangleGeometry(local,rad,rad);path.Freeze();
   Pen rim=CapsuleRaster.RimPen(inverse,scale*3.4);
   using(DrawingContext dc=visual.RenderOpen()){
    dc.PushTransform(new MatrixTransform(m));
    dc.PushClip(path);dc.DrawGeometry(fill,rim,path);dc.Pop();
    dc.Pop();
   }
   Point center=m.Transform(new Point(physBounds.X+physBounds.Width*.5-rect.X,physBounds.Y+physBounds.Height*.5-rect.Y));
   fadeScale=new ScaleTransform(1,1,center.X,center.Y);
   fadeMove=new TranslateTransform(0,0);
   fadeGroup=new TransformGroup();fadeGroup.Children.Add(fadeScale);fadeGroup.Children.Add(fadeMove);
   visual.Transform=fadeGroup;
   fadeReady=true;
  }
  if(!shown){ShowWindow(hwnd.Handle,4);shown=true;} // SW_SHOWNOACTIVATE
 }
 public void SetFadeTransform(double scaleFactor,double dyPhys,double opacity){
  if(hwnd==null||!fadeReady)return;
  Matrix m=hwnd.CompositionTarget.TransformFromDevice;
  fadeScale.ScaleX=fadeScale.ScaleY=scaleFactor;
  fadeMove.Y=dyPhys*m.M22;
  visual.Opacity=MathS.C(opacity);
 }
 public void Draw(CapsuleRaster raster,Int32Rect rect){
  if(hwnd==null)return;
  if(fadeReady){visual.Transform=Transform.Identity;fadeReady=false;}
  Place(rect);
  Matrix m=hwnd.CompositionTarget.TransformFromDevice;
  Point origin=m.Transform(new Point(raster.Bounds.X-rect.X,raster.Bounds.Y-rect.Y));
  Vector size=m.Transform(new Vector(raster.Bounds.Width,raster.Bounds.Height));
  using(DrawingContext dc=visual.RenderOpen())dc.DrawImage(raster.Image,new Rect(origin,new Size(size.X,size.Y)));
  if(!shown){ShowWindow(hwnd.Handle,4);shown=true;} // SW_SHOWNOACTIVATE
 }
 public void SetOpacity(double opacity){if(hwnd!=null)visual.Opacity=MathS.C(opacity);}
 public void Hide(){if(hwnd!=null&&shown){ShowWindow(hwnd.Handle,0);shown=false;}}
 public void Dispose(){if(hwnd!=null){try{Hide();hwnd.RemoveHook(Hook);hwnd.Dispose();}catch{}hwnd=null;}}
}

// Original mark's four path figures. Precomputed skinning weights run smoothly at 60 fps with subtle cross-window aim.
sealed class WhaleLife : AnimationTimeline {
 struct CachedPoint {
  public readonly Point Base,Live;
  public readonly double WagW,ChestW,Cx,Cy,EyeW;
  public readonly int Contour;
  public CachedPoint(Point b,Point l,int contour){
   Base=b;Live=l;Contour=contour;
   WagW=MathS.S((b.X-161)/4)*MathS.S((23.8-b.Y)/3.6);
   ChestW=Math.Exp(-Math.Pow((b.X-153.5)/7,2)-Math.Pow((b.Y-22.9)/5.8,2));
   Cx=(b.X-155.6)/12;Cy=(b.Y-20.3)/9;
   EyeW=contour==3?Math.Exp(-Math.Pow((b.X-158.4)/1.4,2)-Math.Pow((b.Y-19.45)/1.6,2)):0;
  }
 }
 readonly PathGeometry source,live;readonly double start;readonly Func<double> gaze,aim;
 readonly CachedPoint[][] figPts;readonly bool[] figClosed,figFilled;readonly bool[][] segIsBezier;
 public WhaleLife(PathGeometry source,PathGeometry live,double start,Func<double> gaze,Func<double> aim=null){
  this.source=source;this.live=live;this.start=start;this.gaze=gaze;this.aim=aim;
  Duration=System.Windows.Duration.Forever;Timeline.SetDesiredFrameRate(this,60);
  int fc=source.Figures.Count;
  figPts=new CachedPoint[fc][];figClosed=new bool[fc];figFilled=new bool[fc];segIsBezier=new bool[fc][];
  for(int f=0;f<fc;f++){
   PathFigure p=source.Figures[f],l=live.Figures[f];
   figClosed[f]=p.IsClosed;figFilled[f]=p.IsFilled;
   var list=new List<CachedPoint>{new CachedPoint(p.StartPoint,l.StartPoint,f)};
   segIsBezier[f]=new bool[p.Segments.Count];
   for(int i=0;i<p.Segments.Count;i++){
    BezierSegment bs=p.Segments[i] as BezierSegment,ls=l.Segments[i] as BezierSegment;
    if(bs!=null&&ls!=null){segIsBezier[f][i]=true;list.Add(new CachedPoint(bs.Point1,ls.Point1,f));list.Add(new CachedPoint(bs.Point2,ls.Point2,f));list.Add(new CachedPoint(bs.Point3,ls.Point3,f));}
    else{LineSegment ln=p.Segments[i] as LineSegment,ll=l.Segments[i] as LineSegment;if(ln!=null&&ll!=null)list.Add(new CachedPoint(ln.Point,ll.Point,f));}
   }
   figPts[f]=list.ToArray();
  }
 }
 public override Type TargetPropertyType{get{return typeof(Geometry);}}
 protected override Freezable CreateInstanceCore(){return new WhaleLife(source,live,start,gaze,aim);}
 static Point Wag(Point p,double a){
  double w=MathS.S((p.X-161)/4)*MathS.S((23.8-p.Y)/3.6),ang=a*w*Math.PI/180,x=p.X-163.8,y=p.Y-20.6;
  return new Point(163.8+x*Math.Cos(ang)-y*Math.Sin(ang),20.6+x*Math.Sin(ang)+y*Math.Cos(ang));
 }
 public static Point Body(Point p,int contour,double t,double gaze){
  double u=(t%2.4)/1.2;if(u>1)u=2-u;double k=.5-.5*Math.Cos(Math.PI*u);
  Point a=Wag(p,-20),b=Wag(p,20);p=new Point(MathS.L(a.X,b.X,k),MathS.L(a.Y,b.Y,k));
  double blink=0;double cycle=t%13.4;foreach(double at in new[]{.88,2.88,5.59,7.80,9.89,12.02}){
   if(cycle>=at-.085&&cycle<=at)blink=Math.Max(blink,MathS.E((cycle-at+.085)/.085));
   else if(cycle>at&&cycle<=at+.145)blink=Math.Max(blink,1-MathS.E((cycle-at)/.145));}
  if(contour==2){p.Y=19.78+(p.Y-19.78)*(1-.82*blink);p.X+=.11*Math.Max(gaze,0)+.095*Math.Min(gaze,0);p.Y+=.065*Math.Max(gaze,0)+.025*Math.Min(gaze,0);}
  else if(contour==3){double w=Math.Exp(-Math.Pow((p.X-158.4)/1.4,2)-Math.Pow((p.Y-19.45)/1.6,2));p.Y+=(19.65-p.Y)*.26*blink*w;}
  double ph=2*Math.PI*t/2.75,cx=(p.X-155.6)/12,cy=(p.Y-20.3)/9,chest=Math.Exp(-Math.Pow((p.X-153.5)/7,2)-Math.Pow((p.Y-22.9)/5.8,2));
  p.X+=.22*chest*Math.Sin(ph)*cx;p.Y+=.54*chest*Math.Sin(ph)*cy+.30*Math.Sin(ph+.85)*cx*cx*Math.Sign(cx);
  double pitch=3*Math.PI/180*Math.Sin(2*Math.PI*t/2.4+.35),x=p.X-155.6,y=p.Y-20.3;
  return new Point(155.6+x*Math.Cos(pitch)-y*Math.Sin(pitch),20.3+x*Math.Sin(pitch)+y*Math.Cos(pitch));
 }
 static Point Deform(CachedPoint cp,double k,double blink,double sinPh,double sinLag,double cosRot,double sinRot,double intent,double blend){
  Point p=cp.Base;
  if(cp.WagW>1e-5){
   double ang=20.0*cp.WagW*Math.PI/180.0,cw=Math.Cos(ang),sw=Math.Sin(ang),dx=p.X-163.8,dy=p.Y-20.6;
   double ax=163.8+dx*cw+dy*sw,ay=20.6-dx*sw+dy*cw;
   double bx=163.8+dx*cw-dy*sw,by=20.6+dx*sw+dy*cw;
   p=new Point(MathS.L(ax,bx,k),MathS.L(ay,by,k));
  }
  if(cp.Contour==2){p.Y=19.78+(p.Y-19.78)*(1-.82*blink);p.X+=.11*Math.Max(intent,0)+.095*Math.Min(intent,0);p.Y+=.065*Math.Max(intent,0)+.025*Math.Min(intent,0);}
  else if(cp.Contour==3){p.Y+=(19.65-p.Y)*.26*blink*cp.EyeW;}
  p.X+=.22*cp.ChestW*sinPh*cp.Cx;
  p.Y+=.54*cp.ChestW*sinPh*cp.Cy+.30*sinLag*cp.Cx*cp.Cx*Math.Sign(cp.Cx);
  double x=p.X-155.6,y=p.Y-20.3;
  double rx=155.6+x*cosRot-y*sinRot,ry=20.3+x*sinRot+y*cosRot;
  return new Point(MathS.L(cp.Live.X,rx,blend),MathS.L(cp.Live.Y,ry,blend));
 }
 public override object GetCurrentValue(object defaultOriginValue,object defaultDestinationValue,AnimationClock clock){
  double age=clock.CurrentTime.GetValueOrDefault().TotalSeconds,t=start+age,blend=MathS.E(age/.18);
  double intent=gaze==null?0:gaze(),aimAngle=aim==null?0:aim()*5.0;
  double u=(t%2.4)/1.2;if(u>1)u=2-u;double k=.5-.5*Math.Cos(Math.PI*u);
  double blink=0;double cycle=t%13.4;foreach(double at in new[]{.88,2.88,5.59,7.80,9.89,12.02}){
   if(cycle>=at-.085&&cycle<=at)blink=Math.Max(blink,MathS.E((cycle-at+.085)/.085));
   else if(cycle>at&&cycle<=at+.145)blink=Math.Max(blink,1-MathS.E((cycle-at)/.145));}
  double ph=2*Math.PI*t/2.75,sinPh=Math.Sin(ph),sinLag=Math.Sin(ph+.85);
  double rot=(3.0*Math.Sin(2*Math.PI*t/2.4+.35)+aimAngle)*Math.PI/180.0,cosRot=Math.Cos(rot),sinRot=Math.Sin(rot);
  StreamGeometry geo=new StreamGeometry();geo.FillRule=source.FillRule;geo.Transform=source.Transform;
  using(StreamGeometryContext ctx=geo.Open()){
   for(int f=0;f<figPts.Length;f++){
    CachedPoint[] pts=figPts[f];bool[] bez=segIsBezier[f];
    ctx.BeginFigure(Deform(pts[0],k,blink,sinPh,sinLag,cosRot,sinRot,intent,blend),figFilled[f],figClosed[f]);
    int idx=1;
    for(int i=0;i<bez.Length;i++){
     if(bez[i]){
      Point p1=Deform(pts[idx++],k,blink,sinPh,sinLag,cosRot,sinRot,intent,blend);
      Point p2=Deform(pts[idx++],k,blink,sinPh,sinLag,cosRot,sinRot,intent,blend);
      Point p3=Deform(pts[idx++],k,blink,sinPh,sinLag,cosRot,sinRot,intent,blend);
      ctx.BezierTo(p1,p2,p3,true,false);
     }else if(idx<pts.Length){
      ctx.LineTo(Deform(pts[idx++],k,blink,sinPh,sinLag,cosRot,sinRot,intent,blend),true,false);
     }
    }
   }
  }geo.Freeze();return geo;
 }
}
// Signature Ink (approved design). Font stays installed with Windows: never redistributes a font.
// The actual Segoe Script glyph geometry is rendered once and time-coded using the 22 approved
// centerline strokes, rather than a horizontal wipe or per-character reveal. The visual's own
// WPF clock is independent of native input, window handoff, and the flight director.
sealed class SignatureInk : FrameworkElement {
 const string BrandText="DeepSeek Harness";
 const string FontFace="Segoe Script";
 public const double FontDip=12.5;
 public const double WriteSeconds=1.78;
 const int MaskW=984,MaskH=124;const double SampleScale=8;
 const byte InkOpacity=229;
 static readonly DependencyProperty RevealProperty=DependencyProperty.Register("Reveal",typeof(double),
  typeof(SignatureInk),new FrameworkPropertyMetadata(0d,FrameworkPropertyMetadataOptions.AffectsRender));
 enum State { Hidden,Pending,Waiting,Writing,Stable,Frozen }
 State state;readonly bool inverse;int generation;int lastStep=-1;
 string fontStyle="segoe-script";Geometry styledGeometry;double styledDpi,styledW,styledH;double retract;
 WriteableBitmap bitmap;int[] pixels;
 static System.Threading.Tasks.Task<GlyphMask> sharedTask;static readonly object cacheGate=new object();
 public SignatureInk(bool inverse){
  this.inverse=inverse;Width=200;Height=MaskH/SampleScale;IsHitTestVisible=false;Opacity=0;
  RenderOptions.SetBitmapScalingMode(this,BitmapScalingMode.HighQuality);
 }
 public void SetRetract(double amount){
  double r=MathS.C(amount);
  if(Math.Abs(r-retract)<.002)return;
  retract=r;InvalidateVisual();
 }
 static string NormalizeFont(string id){
  if(id=="gabriola"||id=="palatino-italic"||id=="minimal-sans"||id=="segoe-script")return id;
  return "gabriola";
 }
 double WriteDuration(){
  if(fontStyle=="gabriola")return 1.45;
  if(fontStyle=="palatino-italic")return .78;
  if(fontStyle=="minimal-sans")return .65;
  return WriteSeconds;
 }
 public void SetFontStyle(string id){
  string next=NormalizeFont(id);
  if(fontStyle==next)return;
  fontStyle=next;styledGeometry=null;styledDpi=styledW=styledH=0;lastStep=-1;
  if(state==State.Waiting&&fontStyle!="segoe-script")BeginWrite(null);
  else InvalidateVisual();
 }
 double Reveal{get{return (double)GetValue(RevealProperty);}set{SetValue(RevealProperty,value);}}
 void StopClock(double value){generation++;BeginAnimation(RevealProperty,null);Reveal=MathS.C(value);}
 public void Warm(){if(fontStyle=="segoe-script")RequestMask();}
 public void Prepare(){retract=0;Warm();StopClock(0);state=State.Pending;}
 public void Start(){
  retract=0;
  if(state!=State.Pending)return;
  if(fontStyle!="segoe-script"){BeginWrite(null);return;}
  var pending=RequestMask();
  if(pending.IsCompleted){BeginWrite(pending.Result);return;}
  // Font shaping, rasterization, and centerline matching are not allowed on the input/flight
  // dispatcher. A late cache only delays optional ink, never a real action or a handoff.
  state=State.Waiting;int token=generation;
  pending.ContinueWith(t=>Dispatch(()=>{if(state==State.Waiting&&generation==token)BeginWrite(t.Result);}),System.Threading.Tasks.TaskScheduler.Default);
 }
 void Dispatch(Action action){
  try{if(!Dispatcher.HasShutdownStarted)Dispatcher.BeginInvoke(action,System.Windows.Threading.DispatcherPriority.Background);}catch{}
 }
 void BeginWrite(GlyphMask mask){
  if(fontStyle=="segoe-script"&&mask==null){Settle();return;}
  state=State.Writing;StopClock(0);
  int token=generation;
  var anim=new DoubleAnimation(0,1,TimeSpan.FromSeconds(WriteDuration()));
  Timeline.SetDesiredFrameRate(anim,60);anim.FillBehavior=FillBehavior.HoldEnd;
  anim.Completed+=(s,e)=>{if(state==State.Writing&&generation==token)Settle();};
  BeginAnimation(RevealProperty,anim,HandoffBehavior.SnapshotAndReplace);
 }
 public void Settle(){
  retract=0;
  if(state==State.Stable&&Reveal==1)return;StopClock(1);state=State.Stable;
  if(fontStyle!="segoe-script"){InvalidateVisual();return;}
  var pending=RequestMask();
  if(!pending.IsCompleted){int token=generation;pending.ContinueWith(t=>Dispatch(()=>{if(state==State.Stable&&generation==token)InvalidateVisual();}),System.Threading.Tasks.TaskScheduler.Default);}
 }
 public void Freeze(){
  if(state==State.Hidden||state==State.Stable||state==State.Frozen)return;
  double visible=Reveal;StopClock(visible);state=State.Frozen;
 }
 public void Hide(){retract=0;if(state==State.Hidden&&Reveal==0)return;StopClock(0);state=State.Hidden;}
 // A repeated held/window-focus notification must not restart an in-progress signature.
 // A native adopted shell/animation-disabled state has no outbound stroke to replay.
 public void EnsureHeld(bool motion){
  if(!motion){Settle();return;}
  if(state==State.Pending)Start();
  else if(state==State.Hidden||state==State.Frozen)Settle();
 }
 sealed class GlyphMask{
  public readonly byte[] Alpha;public readonly float[] Arrival;public readonly int[] Ink;
  public readonly double MaxTrace,ScaleX,ScaleY;public readonly int Unmapped;
  public GlyphMask(byte[] a,float[] t,int[] ink,double max,int holes,double sx,double sy){Alpha=a;Arrival=t;Ink=ink;MaxTrace=max;Unmapped=holes;ScaleX=sx;ScaleY=sy;}
 }
 struct Sample {public double X,Y,T;public Sample(double x,double y,double t){X=x;Y=y;T=t;}}
 static readonly double[][] Centerlines=new double[][]{
  new double[]{25,18,23,36,21,57,18,77},
  new double[]{23,18,45,20,65,24,81,34,83,45,75,57,61,66,44,73,19,78},
  new double[]{91,67,108,58,125,41,122,34,117,32,109,36,101,49,98,61,101,72,110,78,124,77,140,69,152,58},
  new double[]{144,67,162,57,177,41,175,34,170,32,161,36,154,49,151,61,154,72,163,78,177,77,193,69,208,56},
  new double[]{200,58,210,45,210,64,207,82,205,103},
  new double[]{208,75,219,60,232,45,243,38,248,43,247,53,239,63,224,71,210,74,235,72,255,59,263,54},
  new double[]{315,23,308,17,294,17,282,22,274,31,274,40,284,48,304,61,313,71,305,79,290,83,269,84},
  new double[]{323,66,343,55,360,40,357,33,352,32,344,36,334,50,333,64,337,73,348,78,362,77,379,71,390,59},
  new double[]{376,65,396,55,412,40,410,33,405,32,396,36,387,50,386,64,390,74,400,78,416,77,433,69,444,57},
  new double[]{438,85,443,63,448,39,452,16},
  new double[]{440,72,457,59,465,49,478,35},
  new double[]{451,63,460,69,469,77,480,81,492,76,504,66,513,52},
  new double[]{563,16,560,33,556,55,553,78,553,84},
  new double[]{613,10,610,31,607,52,604,72,603,83},
  new double[]{557,50,575,50,595,48,609,44},
  new double[]{663,44,656,39,648,40,640,48,632,61,628,74,631,79,642,76,654,64,661,51,661,41,658,61,660,71,669,75,680,70,695,60},
  new double[]{705,42,702,58,700,76,699,83},
  new double[]{701,68,711,52,724,44,735,45},
  new double[]{755,42,753,55,751,73,750,79,761,60,771,51,781,46,787,50,788,61,787,70,792,76,803,74,816,63,824,55},
  new double[]{820,64,837,54,848,42,847,35,842,33,835,35,827,44,822,56,821,67,824,74,835,78,850,75,864,68,876,55},
  new double[]{866,68,875,55,884,42,890,37,888,43,882,50,886,59,895,70,893,79,884,86,874,89,879,84,887,80,903,68,916,53},
  new double[]{908,70,921,53,929,41,934,36,931,44,925,51,929,59,936,70,934,78,925,85,916,89,921,83,932,78,948,66,962,52},
 };
 // Same natural cubic interpolant and pen timing as the accepted 100px design master.
 static double[] Second(double[] t,double[] y){
  int n=t.Length;var a=new double[n];var b=new double[n];var c=new double[n];var d=new double[n];b[0]=b[n-1]=1;
  for(int i=1;i<n-1;i++){double h=t[i]-t[i-1],j=t[i+1]-t[i];a[i]=h;b[i]=2*(h+j);c[i]=j;d[i]=6*((y[i+1]-y[i])/j-(y[i]-y[i-1])/h);}
  for(int i=1;i<n;i++){double k=a[i]/b[i-1];b[i]-=k*c[i-1];d[i]-=k*d[i-1];}
  var m=new double[n];m[n-1]=d[n-1]/b[n-1];for(int i=n-2;i>=0;i--)m[i]=(d[i]-c[i]*m[i+1])/b[i];return m;
 }
 static double Interp(double u,int i,double[] t,double[] y,double[] m){
  double h=t[i+1]-t[i],a=(t[i+1]-u)/h,b=(u-t[i])/h;
  return a*y[i]+b*y[i+1]+((a*a*a-a)*m[i]+(b*b*b-b)*m[i+1])*h*h/6;
 }
 static List<Sample> Trace(){
  var result=new List<Sample>();double start=0;
  foreach(double[] path in Centerlines){
   int n=path.Length/2;var t=new double[n];var x=new double[n];var y=new double[n];
   for(int i=0;i<n;i++){x[i]=path[i*2];y[i]=path[i*2+1];if(i>0){double dx=x[i]-x[i-1],dy=y[i]-y[i-1];t[i]=t[i-1]+Math.Sqrt(dx*dx+dy*dy);}}
   double[] mx=Second(t,x),my=Second(t,y);int count=Math.Max(6,(int)Math.Round(t[n-1]*2));var sampled=new Sample[count];var arc=new double[count];int seg=0;
   for(int j=0;j<count;j++){
    double u=t[n-1]*j/(count-1);while(seg<n-2&&u>t[seg+1])seg++;
    Sample p=new Sample(Interp(u,seg,t,x,mx),Interp(u,seg,t,y,my),0);sampled[j]=p;
    if(j>0){double dx=p.X-sampled[j-1].X,dy=p.Y-sampled[j-1].Y;arc[j]=arc[j-1]+Math.Sqrt(dx*dx+dy*dy);}
   }
   double length=arc[count-1],duration=Math.Pow(length,.84);
   for(int i=0;i<count;i++){Sample p=sampled[i];double tau=arc[i]/length;p.T=start+duration*(tau*.84+.16*tau*tau*(3-2*tau));result.Add(p);}
   start+=duration+5.8;
  }
  double total=result[result.Count-1].T;
  for(int i=0;i<result.Count;i++){Sample p=result[i];p.T/=total;result[i]=p;}
  return result;
 }
 static System.Threading.Tasks.Task<GlyphMask> RequestMask(){
  lock(cacheGate){
   if(sharedTask!=null)return sharedTask;
   var completion=new System.Threading.Tasks.TaskCompletionSource<GlyphMask>();
   sharedTask=completion.Task;
   try{
    var worker=new System.Threading.Thread(()=>{
     GlyphMask built=null;try{built=BuildMask();}catch{}
     completion.TrySetResult(built);
     try{System.Windows.Threading.Dispatcher.CurrentDispatcher.InvokeShutdown();}catch{}
    });worker.IsBackground=true;worker.SetApartmentState(System.Threading.ApartmentState.STA);worker.Start();
   }catch{completion.TrySetResult(null);}
   return sharedTask;
  }
 }
 static GlyphMask CurrentMask(){var task=sharedTask;return task!=null&&task.IsCompleted?task.Result:null;}
 static GlyphMask BuildMask(){
  Typeface type=new Typeface(new FontFamily(FontFace),FontStyles.Normal,FontWeights.Normal,FontStretches.Normal);GlyphTypeface face;
  if(!type.TryGetGlyphTypeface(out face))return null;
  bool actual=false;foreach(string name in face.FamilyNames.Values){if(String.Equals(name,FontFace,StringComparison.OrdinalIgnoreCase)){actual=true;break;}}
  if(!actual)return null;
  FormattedText ft=new FormattedText(BrandText,System.Globalization.CultureInfo.InvariantCulture,FlowDirection.LeftToRight,type,100,Brushes.White,1.0);
  Geometry outline=ft.BuildGeometry(new Point(0,0));Rect b=outline.Bounds;if(b.IsEmpty||b.Width<800||b.Height<75)return null;
  // Normalize the real installed font outline to the measured design master bounds
  // (15,5)..(968,109). Only subpixel rasterizer differences are absorbed.
  double sx=953/b.Width,sy=104/b.Height;if(Math.Abs(sx/sy-1)>.12||sx<.85||sx>1.15||sy<.85||sy>1.15)return null;
  var dv=new DrawingVisual();using(DrawingContext dc=dv.RenderOpen()){
   dc.PushTransform(new MatrixTransform(sx,0,0,sy,15-b.X*sx,5-b.Y*sy));dc.DrawGeometry(Brushes.White,null,outline);dc.Pop();
  }
  var raster=new RenderTargetBitmap(MaskW,MaskH,96,96,PixelFormats.Pbgra32);raster.Render(dv);
  var raw=new int[MaskW*MaskH];raster.CopyPixels(raw,MaskW*4,0);
  var alpha=new byte[raw.Length];var arrival=new float[raw.Length];var nearest=new float[raw.Length];var ink=new List<int>();
  for(int i=0;i<raw.Length;i++){alpha[i]=(byte)((uint)raw[i]>>24);nearest[i]=float.PositiveInfinity;if(alpha[i]>0)ink.Add(i);}
  var points=Trace();const int radius=19;
  foreach(Sample p in points){
   int x0=Math.Max(0,(int)Math.Floor(p.X)-radius),x1=Math.Min(MaskW-1,(int)Math.Ceiling(p.X)+radius);
   int y0=Math.Max(0,(int)Math.Floor(p.Y)-radius),y1=Math.Min(MaskH-1,(int)Math.Ceiling(p.Y)+radius);
   for(int y=y0;y<=y1;y++)for(int x=x0;x<=x1;x++){
    int i=y*MaskW+x;if(alpha[i]==0)continue;double dx=x-p.X,dy=y-p.Y;float d=(float)(dx*dx+dy*dy);
    if(d<nearest[i]){nearest[i]=d;arrival[i]=(float)p.T;}
   }
  }
  int holes=0;double max=0;
  foreach(int i in ink){
   if(float.IsPositiveInfinity(nearest[i])){
    holes++;int x=i%MaskW,y=i/MaskW;
    foreach(Sample p in points){double dx=x-p.X,dy=y-p.Y;float d=(float)(dx*dx+dy*dy);if(d<nearest[i]){nearest[i]=d;arrival[i]=(float)p.T;}}
   }max=Math.Max(max,Math.Sqrt(nearest[i]));
  }
  // On an unexpected face/layout, fall back to readable unscripted text, not a broken mask.
  if(ink.Count<10000||holes>ink.Count*.02||max>32)return null;
  return new GlyphMask(alpha,arrival,ink.ToArray(),max,holes,sx,sy);
 }
 Geometry BuildStyledGeometry(double dpi){
  if(styledGeometry!=null&&Math.Abs(styledDpi-dpi)<.01)return styledGeometry;
  Geometry g;
  if(fontStyle=="gabriola"){
   var ft=new FormattedText(BrandText,System.Globalization.CultureInfo.InvariantCulture,FlowDirection.LeftToRight,
    new Typeface(new FontFamily("Gabriola, Georgia"),FontStyles.Normal,FontWeights.Normal,FontStretches.Normal),18.5,Brushes.White,dpi);
   g=ft.BuildGeometry(new Point(0,0));
  }else{
   bool italic=fontStyle=="palatino-italic";
   var type=new Typeface(new FontFamily(italic?"Palatino Linotype, Book Antiqua, Georgia":"Segoe UI Variable Display, Segoe UI"),
    italic?FontStyles.Italic:FontStyles.Normal,italic?FontWeights.Normal:FontWeights.Light,FontStretches.Normal);
   double size=italic?13.5:11.5,extra=italic?size*.03:size*.10;
   var grp=new GeometryGroup{FillRule=FillRule.Nonzero};
   double x=0;
   for(int i=0;i<BrandText.Length;i++){
    var ft=new FormattedText(BrandText.Substring(i,1),System.Globalization.CultureInfo.InvariantCulture,FlowDirection.LeftToRight,type,size,Brushes.White,dpi);
    Geometry cg=ft.BuildGeometry(new Point(x,0));
    if(cg!=null&&!cg.Bounds.IsEmpty)grp.Children.Add(cg);
    x+=ft.WidthIncludingTrailingWhitespace+extra;
   }
   g=grp;
  }
  if(g!=null&&!g.Bounds.IsEmpty){
   Rect b=g.Bounds;
   double s=Math.Min(1.0,Math.Min(122.0/Math.Max(1.0,b.Width),15.0/Math.Max(1.0,b.Height)));
   g=g.CloneCurrentValue();
   g.Transform=new MatrixTransform(s,0,0,s,-b.X*s,-b.Y*s);
   if(g.CanFreeze)g.Freeze();
   styledW=b.Width*s;styledH=b.Height*s;
  }else{styledW=styledH=0;}
  styledGeometry=g;styledDpi=dpi;return g;
 }
 void RenderStyled(DrawingContext dc,double p){
  double dpi=VisualTreeHelper.GetDpi(this).PixelsPerDip;
  Geometry g=BuildStyledGeometry(dpi);
  if(g==null||styledW<=0||styledH<=0)return;
  double bw=styledW,bh=styledH,ox=(ActualWidth-bw)/2.0,oy=(ActualHeight-bh)/2.0;
  var brush=new SolidColorBrush(inverse?Color.FromArgb(InkOpacity,44,54,68):Color.FromArgb(InkOpacity,222,232,244));brush.Freeze();
  if(fontStyle=="gabriola"){
   dc.PushOpacity(Math.Min(1.0,p*4.5));
   if(p<1){
    double edge=p*1.18,tail=Math.Max(0,edge-.18);
    var mask=new LinearGradientBrush{MappingMode=BrushMappingMode.Absolute,StartPoint=new Point(ox,0),EndPoint=new Point(ox+bw,0)};
    mask.GradientStops.Add(new GradientStop(Colors.Black,0));
    mask.GradientStops.Add(new GradientStop(Colors.Black,tail));
    mask.GradientStops.Add(new GradientStop(Colors.Transparent,edge));
    dc.PushOpacityMask(mask);
    dc.PushTransform(new TranslateTransform(ox,oy));dc.DrawGeometry(brush,null,g);dc.Pop();dc.Pop();
   }else{
    dc.PushTransform(new TranslateTransform(ox,oy));dc.DrawGeometry(brush,null,g);dc.Pop();
   }
   dc.Pop();
  }else if(fontStyle=="palatino-italic"){
   double e=MathS.E(p);
   dc.PushOpacity(e);
   var tg=new TransformGroup();
   tg.Children.Add(new TranslateTransform(ox,oy+(1-e)*2.5));
   tg.Children.Add(new ScaleTransform(1+.035*(1-e),1,ActualWidth/2,ActualHeight/2));
   dc.PushTransform(tg);dc.DrawGeometry(brush,null,g);dc.Pop();dc.Pop();
  }else{
   double e=MathS.E(p);
   dc.PushOpacity(.15+.85*e);
   if(p<1){
    double edge=e*1.24,tail=Math.Max(0,edge-.24);
    var mask=new LinearGradientBrush{MappingMode=BrushMappingMode.Absolute,StartPoint=new Point(ox,0),EndPoint=new Point(ox+bw,0)};
    mask.GradientStops.Add(new GradientStop(Colors.Black,0));
    mask.GradientStops.Add(new GradientStop(Colors.Black,tail));
    mask.GradientStops.Add(new GradientStop(Color.FromArgb(72,0,0,0),Math.Max(tail,edge-.08)));
    mask.GradientStops.Add(new GradientStop(Colors.Transparent,edge));
    dc.PushOpacityMask(mask);
    dc.PushTransform(new TranslateTransform(ox,oy+(1-e)*1.5));dc.DrawGeometry(brush,null,g);dc.Pop();dc.Pop();
   }else{
    dc.PushTransform(new TranslateTransform(ox,oy+(1-e)*1.5));dc.DrawGeometry(brush,null,g);dc.Pop();
   }
   dc.Pop();
  }
 }
 protected override void OnRender(DrawingContext dc){
  base.OnRender(dc);double p=MathS.C(Reveal);if(p<=0||retract>=.999)return;
  bool retracting=retract>.001;
  if(retracting){
   double edge=1.0-retract*1.18,tail=Math.Min(1.0,edge+.18);
   var rMask=new LinearGradientBrush{MappingMode=BrushMappingMode.RelativeToBoundingBox,StartPoint=new Point(0,0),EndPoint=new Point(1,0)};
   rMask.GradientStops.Add(new GradientStop(Colors.Black,0));
   rMask.GradientStops.Add(new GradientStop(Colors.Black,Math.Max(0,edge)));
   rMask.GradientStops.Add(new GradientStop(Colors.Transparent,Math.Max(0,tail)));
   dc.PushOpacityMask(rMask);
   dc.PushTransform(new TranslateTransform(0,-2.0*retract));
  }
  if(fontStyle!="segoe-script"){
   RenderStyled(dc,p);
  }else{
   GlyphMask mask=CurrentMask();
   double w=MaskW/SampleScale,h=MaskH/SampleScale;
   if(mask==null){
    var brush=new SolidColorBrush(inverse?Color.FromArgb(InkOpacity,44,54,68):Color.FromArgb(InkOpacity,222,232,244));brush.Freeze();
    var ft=new FormattedText(BrandText,System.Globalization.CultureInfo.InvariantCulture,FlowDirection.LeftToRight,
     new Typeface(new FontFamily(FontFace+", Segoe UI"),FontStyles.Normal,FontWeights.Normal,FontStretches.Normal),FontDip,brush,VisualTreeHelper.GetDpi(this).PixelsPerDip);
    dc.DrawText(ft,new Point((ActualWidth-ft.WidthIncludingTrailingWhitespace)/2,0));
   }else{
    int step=(int)Math.Round(p*120);
    if(bitmap==null){bitmap=new WriteableBitmap(MaskW,MaskH,96,96,PixelFormats.Pbgra32,null);pixels=new int[MaskW*MaskH];lastStep=-1;}
    if(step!=lastStep){
     double progress=step/120.0;int r=inverse?44:222,g=inverse?54:232,b=inverse?68:244;
     foreach(int i in mask.Ink){
      double visibility=step>=120?1:MathS.C((progress-mask.Arrival[i])*70+.30);
      int a=(int)Math.Round(mask.Alpha[i]*(InkOpacity/255.0)*visibility);
      pixels[i]=unchecked((int)((uint)a<<24|(uint)((r*a+127)/255)<<16|(uint)((g*a+127)/255)<<8|(uint)((b*a+127)/255)));
     }
     bitmap.WritePixels(new Int32Rect(0,0,MaskW,MaskH),pixels,MaskW*4,0);lastStep=step;
    }
    dc.DrawImage(bitmap,new Rect((ActualWidth-w)/2,0,w,h));
   }
  }
  if(retracting){dc.Pop();dc.Pop();}
 }
}

// The mark leaves its slot on the same release and leading-shoulder easing as
// the capsule. Overlap the last part of the slide with growth at the center.
public struct TopMotionPose {
 public const double SlideStart=CapsuleFlight.ReleaseSeconds,SlideEnd=SlideStart+CapsuleFlight.OutboundGatherSeconds;
 public const double GrowStart=SlideEnd-.10,GrowEnd=.88,SignatureStart=GrowEnd;
 public const double FadeOutDuration=.68,FadeReturnDuration=.72;
 public const double FadeRelayAt=.26,FadeSignatureStart=.62;
 public const double ReturnShrinkStart=.52,ReturnShrinkEnd=1.04,ReturnSlideEnd=1.43;
 const double ReturnLiftStart=.79,ReturnLiftEnd=1.20;
 public readonly double Center,Vertical,Size,Text,Material,Logo;
 public TopMotionPose(double center,double size,double text,double material,double logo,double? vertical=null){
  Center=MathS.C(center);Vertical=MathS.C(vertical??center);Size=MathS.C(size,1,TopView.HeldWhaleScale);Text=MathS.C(text);Material=MathS.C(material);Logo=MathS.C(logo);
 }
 public void Apply(TopView view){view.Pose(Center,Size,Text,Material,Logo,Vertical);}
 public static TopMotionPose Outbound(double t){
  return new TopMotionPose(
    MathS.E((t-SlideStart)/CapsuleFlight.OutboundGatherSeconds),
    TopView.ScaleForDetach(MathS.E((t-GrowStart)/(GrowEnd-GrowStart))),
    1-MathS.S((t-.055)/.165),1-MathS.E((t-.09)/(CapsuleFlight.ReleaseSeconds-.09)),
    MathS.S((t-.74)/.28));
 }
 public static TopMotionPose FadeOutbound(double t){
  return new TopMotionPose(
    MathS.E((t-.08)/.22),
    TopView.ScaleForDetach(MathS.E((t-.24)/.38)),
    1-MathS.S(t/.16),
    1-MathS.E((t-.06)/.28),
    MathS.S((t-.50)/.18));
 }
 public static TopMotionPose FadeReturning(double t){
  return new TopMotionPose(
    1-MathS.E((t-.28)/.28),
    TopView.ScaleForDetach(1-MathS.E((t-.06)/.28)),
    MathS.S((t-.52)/.20),
    MathS.E((t-.36)/.30),
    1-MathS.S(t/.16));
 }
 public static TopMotionPose Returning(double t,double settleAt){
  // Lift into the height of the incoming shell before sliding into the slot.
  // Along the shell, the slide starts with the first arriving shoulder.
  double slideStart=CapsuleFlight.ReturnShoulderStart;
  double join=1-ReturnSurfaceOpacity(t,settleAt);
  // The shells are individually almost opaque. Opacity weights that simply add
  // to one would make their overlap briefly translucent over the desktop.
  double material=join/(1-.96*(1-join));
  return new TopMotionPose(
    1-MathS.E((t-slideStart)/(ReturnSlideEnd-slideStart)),
    TopView.ScaleForDetach(1-MathS.E((t-ReturnShrinkStart)/(ReturnShrinkEnd-ReturnShrinkStart))),
    MathS.S((t-1.31)/.14),
    material,
    1-MathS.S((t-.50)/.34),
    1-MathS.E((t-ReturnLiftStart)/(ReturnLiftEnd-ReturnLiftStart)));
 }
 public static double ReturnSurfaceOpacity(double t,double settleAt){
  return MathS.C(1-MathS.E((t-settleAt)/CapsuleFlight.JoinSeconds));
 }
 public static TopMotionPose Recovery(double t,double duration,double initialCenter,double initialSize,double initialText,double initialMaterial,double initialLogo,double initialVertical){
  // A known-short normal finish or an optional visual cancellation uses the
  // existing 200/220ms budget; no extra hold or fake destination. A mark that
  // has not started growing can glide back immediately.
  double q=MathS.C(t/Math.Max(.001,duration));
  bool large=initialSize>1.000001;
  double shrink=large?MathS.E(q/.62):1;
  double move=large?MathS.E((q-.37)/.63):MathS.E(q);
  double shell=large?MathS.E((q-.62)/.38):MathS.E((q-.25)/.75);
  double text=MathS.S((q-.78)/.22);
  return new TopMotionPose(
    MathS.L(initialCenter,0,move),MathS.L(initialSize,1,shrink),
    MathS.L(initialText,1,text),MathS.L(initialMaterial,1,shell),
    MathS.L(initialLogo,0,large?shrink:MathS.E(q/.52)),MathS.L(initialVertical,0,move));
 }
}

// Use a 60 Hz deadline grid instead of measuring from the last accepted callback.
// At 75 Hz, for example, a 14 ms minimum gap would discard every other callback.
public sealed class FlightFramePacer {
 const double Interval=1000.0/60,EarlyTolerance=1;
 double previous,next;
 public FlightFramePacer(){Reset();}
 public void Reset(){previous=double.NegativeInfinity;next=0;}
 public bool Accept(double stamp){
  if(stamp==previous)return false;
  if(stamp<previous)Reset();
  if(double.IsNegativeInfinity(previous))next=stamp;
  previous=stamp;
  double due=stamp+EarlyTolerance;
  if(due<next)return false;
  next+=Interval*(Math.Floor((due-next)/Interval)+1);
  return true;
 }
}

public sealed class TopView:IDisposable {
 // Detached mark only. All forward/return paths share one visual scale; the capsule itself remains 1x.
 public const double HeldWhaleScale=4.5;
 public static double ScaleForDetach(double phase){return MathS.L(1,HeldWhaleScale,MathS.C(phase));}
 readonly Canvas canvas;readonly Border shell;readonly FrameworkElement whale,heading,word,mist;
 readonly Transform original;readonly ScaleTransform grow=new ScaleTransform(1,1);readonly TranslateTransform slide=new TranslateTransform();
 readonly SignatureInk brand;bool showBrandSignature;readonly Path whalePath;readonly Geometry oldGeometry;readonly Brush oldFill;readonly Effect oldEffect;Effect shellEffect;readonly DropShadowEffect detachedHalo;readonly bool inverse;
 readonly LinearGradientBrush ink;readonly Color[] inkColors;readonly Stopwatch gazeClock=new Stopwatch(),aimClock=new Stopwatch();double gazeFrom,gazeTo,aimFrom,aimTo;bool lifeActive;
 public double Center{get;private set;}public double Vertical{get;private set;}public double Size{get;private set;}public double Text{get;private set;}public double Material{get;private set;}public double Logo{get;private set;}
 double shellAmount=1;readonly double mistOpacity;readonly double baseBackground,baseEdge;
 public TopView(Canvas canvas,Border shell,FrameworkElement whale,FrameworkElement heading,FrameworkElement word,FrameworkElement mist,bool inverse){
  this.inverse=inverse;Size=Text=Material=1;this.canvas=canvas;this.shell=shell;this.whale=whale;this.heading=heading;this.word=word;this.mist=mist;
  shellEffect=shell.Effect;
  baseBackground=shell.Background==null?1:shell.Background.Opacity;baseEdge=shell.BorderBrush==null?1:shell.BorderBrush.Opacity;mistOpacity=1;if(mist!=null){double current=mist.Opacity;mist.BeginAnimation(UIElement.OpacityProperty,null);mist.Opacity=current;}
  original=whale.RenderTransform;TransformGroup tg=new TransformGroup();tg.Children.Add(grow);tg.Children.Add(slide);whale.RenderTransform=tg;
  whalePath=FindWhale(whale);if(whalePath!=null){
   oldGeometry=whalePath.Data;oldFill=whalePath.Fill;oldEffect=whalePath.Effect;
   detachedHalo=new DropShadowEffect{Color=inverse?Color.FromRgb(255,255,255):Color.FromRgb(12,16,24),ShadowDepth=.35,Direction=270,BlurRadius=1.2,Opacity=0};
   whalePath.Effect=oldEffect;
   if(inverse&&oldFill is LinearGradientBrush){
    ink=((LinearGradientBrush)oldFill).CloneCurrentValue();inkColors=new Color[ink.GradientStops.Count];
    for(int i=0;i<inkColors.Length;i++)inkColors[i]=ink.GradientStops[i].Color;
    whalePath.Fill=ink;
   }
  }
  brand=new SignatureInk(inverse){Visibility=Visibility.Collapsed};
  canvas.Children.Add(brand);
 }
 static Path FindWhale(DependencyObject root){
  if(root==null)return null;Path p=root as Path;if(p!=null)return p;
  for(int i=0;i<VisualTreeHelper.GetChildrenCount(root);i++){p=FindWhale(VisualTreeHelper.GetChild(root,i));if(p!=null)return p;}return null;
 }
 public Color[] ShellColors(){
  LinearGradientBrush gradient=shell.Background as LinearGradientBrush;
  if(gradient!=null&&gradient.GradientStops.Count>=2)return new[]{gradient.GradientStops[0].Color,gradient.GradientStops[gradient.GradientStops.Count-1].Color};
  SolidColorBrush solid=shell.Background as SolidColorBrush;
  return solid!=null?new[]{solid.Color,solid.Color}:CapsuleRaster.DefaultColors(inverse);
 }
 public bool HasMist{get{return mist!=null;}}
 public void StartLife(int intent){
  SetGaze(intent);if(lifeActive)return;lifeActive=true;
  if(whalePath!=null&&oldGeometry is PathGeometry){
   PathGeometry pg=(PathGeometry)oldGeometry;
   PathGeometry live=pg.CloneCurrentValue(),baseG=pg.Clone();
   if(!baseG.IsFrozen)baseG.Freeze();if(!live.IsFrozen)live.Freeze();
   whalePath.BeginAnimation(Path.DataProperty,new WhaleLife(baseG,live,0,GetGaze,GetAim));
  }
 }
 double GetGaze(){return MathS.L(gazeFrom,gazeTo,MathS.E(gazeClock.Elapsed.TotalSeconds/.55));}
 double GetAim(){return MathS.L(aimFrom,aimTo,MathS.E(aimClock.Elapsed.TotalSeconds/.45));}
 public void SetGaze(int intent){if(gazeTo==intent)return;gazeFrom=GetGaze();gazeTo=intent;gazeClock.Restart();}
 public void SetAim(double normalized){double clamped=MathS.C(normalized,-1,1);if(Math.Abs(aimTo-clamped)<.01)return;aimFrom=GetAim();aimTo=clamped;aimClock.Restart();}
 public void SetSignatureRetract(double amount){brand.SetRetract(amount);}
 void Shell(double amount){
  shellAmount=amount;
  if(shell.Background!=null&&!shell.Background.IsFrozen)shell.Background.Opacity=amount*baseBackground;
  if(shell.BorderBrush!=null&&!shell.BorderBrush.IsFrozen)shell.BorderBrush.Opacity=amount*baseEdge;
  if(amount<=.001){
   if(shell.Effect!=null){shellEffect=shell.Effect;shell.Effect=null;}
   if(mist!=null){mist.Opacity=0;if(mist.Visibility!=Visibility.Collapsed)mist.Visibility=Visibility.Collapsed;}
  }else{
   if(shell.Effect==null&&shellEffect!=null)shell.Effect=shellEffect;
   if(mist!=null){if(mist.Visibility!=Visibility.Visible)mist.Visibility=Visibility.Visible;mist.Opacity=amount*mistOpacity;}
  }
 }
 public void Pose(double center,double size,double text,double material,double logo){
  Pose(center,size,text,material,logo,center);
 }
 public void Pose(double center,double size,double text,double material,double logo,double vertical){
  Center=center;Vertical=vertical;Size=size;Text=text;Material=material;Logo=logo;
  if(detachedHalo!=null)detachedHalo.Opacity=.52*(1-material);
  if(whalePath!=null){Effect wantFx=material<.999?detachedHalo:oldEffect;if(whalePath.Effect!=wantFx)whalePath.Effect=wantFx;}
  slide.X=(shell.Width/2-23)*center;slide.Y=26.0*vertical;grow.ScaleX=grow.ScaleY=size;heading.Opacity=word.Opacity=text;
  // The paper theme stays inked when its shell leaves. The dark theme never enters this
  // branch, and retains its original silver whale/wordmark on every frame.
  if(ink!=null){int[,] detached={{36,46,60},{44,54,69},{52,64,84},{70,83,101},{90,104,124}};for(int i=0;i<inkColors.Length&&i<5;i++){
   Color c=inkColors[i];ink.GradientStops[i].Color=Color.FromArgb(c.A,(byte)MathS.L(detached[i,0],c.R,material),(byte)MathS.L(detached[i,1],c.G,material),(byte)MathS.L(detached[i,2],c.B,material));}}

  Shell(material);brand.Opacity=showBrandSignature?logo:0;Canvas.SetLeft(brand,Canvas.GetLeft(shell)+(shell.Width-brand.Width)/2);
  Canvas.SetTop(brand,Canvas.GetTop(shell)+shell.ActualHeight/2+64.0-2.0*logo);
 }
 public void SetBrandSignatureFont(string id){brand.SetFontStyle(id);}
 public void SetBrandSignature(bool enabled,bool motion,bool active,bool ready){
  if(showBrandSignature==enabled)return;showBrandSignature=enabled;
  brand.Visibility=enabled?Visibility.Visible:Visibility.Collapsed;
  if(!enabled){brand.Opacity=0;brand.Hide();return;}
  brand.Opacity=Logo;brand.Warm();
  if(active){brand.Prepare();if(ready){if(motion)brand.Start();else brand.Settle();}}
  else brand.Hide();
 }
 public void PrepareSignature(){if(showBrandSignature)brand.Prepare();}
 public void StartSignature(){if(showBrandSignature)brand.Start();}
 public void EnsureHeldSignature(bool motion){if(showBrandSignature)brand.EnsureHeld(motion);}
 public void FreezeSignature(){brand.Freeze();}
 public void HideSignature(){brand.Hide();}
 public void Held(){SetGaze(0);Pose(1,ScaleForDetach(1),0,0,1);}
 public void Refresh(){if(shellAmount<1)Shell(shellAmount);}
 public void EndLife(){if(whalePath!=null&&lifeActive)whalePath.BeginAnimation(Path.DataProperty,null);lifeActive=false;}
 public void Dispose(){
  EndLife();HideSignature();
  Pose(0,1,1,1,0);whale.RenderTransform=original;if(shellEffect!=null)shell.Effect=shellEffect;if(mist!=null)mist.Visibility=Visibility.Visible;if(whalePath!=null){if(oldFill!=null)whalePath.Fill=oldFill;whalePath.Effect=oldEffect;}canvas.Children.Remove(brand);
 }
}
// Pure projection of the native hint's already selected visual owner and PHYSICAL rectangle.
// Used by the actual renderer and by offline fake snapshots. This never authorizes an input.
public static class VisualTarget {
 public static bool ShortMatches(bool outbound,bool framePainted,bool landed,bool finishing,bool reduced,double cursor,
      long epoch,long previousEpoch,string owner,string nextOwner,long targetHwnd,long hwnd,Rect lastAnchor,Rect anchor,Rect expectedWindow,Rect bounds){
  uint pid;
  return outbound&&framePainted&&!landed&&!finishing&&!reduced&&cursor>CapsuleFlight.ReleaseSeconds&&cursor<CapsuleFlight.OutDuration&&
    previousEpoch==epoch&&targetHwnd==hwnd&&nextOwner==owner&&TryOwner(owner,hwnd,out pid)&&
    !anchor.IsEmpty&&!bounds.IsEmpty&&anchor==lastAnchor&&bounds==expectedWindow;
 }
 public static bool TryOwner(string owner,long hwnd,out uint pid) {
  pid=0;if(hwnd<=0||String.IsNullOrEmpty(owner))return false;
  int colon=owner.IndexOf(':');long supplied;
  return colon>0&&colon==owner.LastIndexOf(':')&&
    uint.TryParse(owner.Substring(0,colon),System.Globalization.NumberStyles.None,System.Globalization.CultureInfo.InvariantCulture,out pid)&&pid>0&&
    long.TryParse(owner.Substring(colon+1),System.Globalization.NumberStyles.None,System.Globalization.CultureInfo.InvariantCulture,out supplied)&&supplied==hwnd;
 }
 public static Rect FrameBounds(bool dwmOk,Rect extended,bool windowOk,Rect window){
  // Native TargetWindow.TryBounds uses DWMWA_EXTENDED_FRAME_BOUNDS first; GetWindowRect
  // only if the DWM attribute fails, never mix two different DPI/frame definitions.
  return dwmOk?extended:windowOk?window:Rect.Empty;
 }
 public static bool Matches(string owner,long hwnd,uint pid,uint thread,bool exists,bool visible,bool minimized,bool cloaked,
                            Rect anchor,Rect expected,Rect actual){
  uint expectedPid;
  if(!TryOwner(owner,hwnd,out expectedPid)||pid!=expectedPid||thread==0||!exists||!visible||minimized||cloaked)return false;
  if(actual.IsEmpty||expected.IsEmpty||anchor.IsEmpty||actual.Width<=0||actual.Height<=0||anchor.Width<=0||anchor.Height<=0||
    actual!=expected)return false;
  // Preserve the original tiny shell rounding allowance, not a window geometry tolerance.
  return anchor.Left>=actual.Left-3&&anchor.Right<=actual.Right+3&&anchor.Top>=actual.Top-3&&anchor.Bottom<=actual.Bottom+3;
 }
}
public sealed class Director:IDisposable {
 [DllImport("user32.dll")] static extern bool IsWindow(IntPtr h);
 [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
 [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
 [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h,out uint pid);
 [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr h,int attr,out int value,int size);
 [StructLayout(LayoutKind.Sequential)] struct NativeRect{public int Left,Top,Right,Bottom;}
 [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h,out NativeRect r);
 [DllImport("dwmapi.dll",EntryPoint="DwmGetWindowAttribute")] static extern int DwmGetFrameBounds(IntPtr h,int attr,out NativeRect value,int size);
 readonly Rect[] monitors;readonly TopView view;readonly Rect top;readonly double scale;readonly bool inverse;
 readonly Dictionary<int,FlightSurface> surfaces=new Dictionary<int,FlightSurface>();
 CapsuleFlight ribbon;CapsuleShape shortShape;double shortScale;Rect lastAnchor,fadeReturnRect;double fadeReturnScale;long epoch=-1,targetHwnd,handoffDeadline;string owner="",phase="idle";Rect expectedWindow;
 bool stopped,disposed,armed,back,held,canceling,shortCompleting,finishPending,returnFrame,returnAck,landedEmitted,landConfirmed,fadeMode=true,activeFade;double landAt,confirmAt,stoppedAt,cc,cs,ct,cm,cl,cv;
 readonly Stopwatch clock=new Stopwatch();readonly FlightFramePacer framePacer=new FlightFramePacer();double cursor,previousWall;
 public Director(Canvas canvas,Border shell,FrameworkElement whale,FrameworkElement heading,FrameworkElement word,FrameworkElement mist,Rect top,Rect[] monitors,double scale,bool inverse){
  this.top=top;this.monitors=monitors;this.scale=scale;this.inverse=inverse;view=new TopView(canvas,shell,whale,heading,word,mist,inverse);
 }
 public long Epoch{get{return epoch;}}public string Phase{get{return phase;}}
 public bool Settled{get{return phase=="held"||phase=="idle"||phase=="returned";}}
 public double RemainingMs{get{return shortCompleting?Math.Max(0,200-clock.Elapsed.TotalMilliseconds):activeFade&&(phase=="outbound"||phase=="returning")?Math.Max(0,((back?TopMotionPose.FadeReturnDuration:TopMotionPose.FadeOutDuration)-cursor)*1000):ribbon!=null?Math.Max(0,(ribbon.Total-cursor)*1000):0;}}
 public bool IsInReturn{get{return phase=="returning"||phase=="short-complete";}}
 public void SetFadeMode(bool enabled){if(!disposed)fadeMode=enabled;}
 public void SetBrandSignatureFont(string id){if(!disposed)view.SetBrandSignatureFont(id);}
 // Visual preference only: no new operation, input barrier, or lane/handoff state.
 public void SetBrandSignature(bool enabled,bool noMotion){
  if(disposed)return;
  bool active=phase=="held"||phase=="outbound";
  double sigStart=activeFade?TopMotionPose.FadeSignatureStart:TopMotionPose.SignatureStart;
  bool ready=phase=="held"||phase=="outbound"&&cursor>=sigStart;
  view.SetBrandSignature(enabled,!noMotion&&SystemParameters.ClientAreaAnimation,active,ready);
 }
 public bool Update(string state,string nextOwner,long revision,long hwnd,Rect anchor,Rect bounds,bool noMotion,bool adoptNativeShell=false,long returnDeadline=0){
  if(disposed||revision<=epoch)return false;
  bool wasMoving=ribbon!=null||activeFade||canceling||shortCompleting;bool wasReturned=phase=="returned";
  if(wasMoving)CancelFlight();
  epoch=revision;handoffDeadline=returnDeadline;
  bool motion=!noMotion&&SystemParameters.ClientAreaAnimation;
  if(state=="standby"){StopFlight();held=true;phase="held";view.SetAim(0);view.SetSignatureRetract(0);if(motion)view.StartLife(0);else view.EndLife();view.EnsureHeldSignature(motion);view.Held();return false;}
  if(state=="idle"||(!motion&&!(state=="engaged"&&adoptNativeShell))){Reset();return false;}
  if((state!="engaged"&&state!="returned")||string.IsNullOrEmpty(nextOwner)||anchor.Width<=0||anchor.Height<=0){Reset();return false;}
  if(!Valid(nextOwner,hwnd,anchor,bounds)){Reset();return false;}
  bool wasHeld=held;
  owner=nextOwner;targetHwnd=hwnd;expectedWindow=bounds;
  if(state=="engaged"){
   lastAnchor=anchor;stopped=false;
   double dxNorm=MathS.C(((anchor.X+anchor.Width*.5)-(top.X+top.Width*.5))/Math.Max(320.0*scale,1.0),-1.0,1.0);
   view.SetAim(dxNorm);view.SetSignatureRetract(0);
   // No second top peel when another already-active window becomes selected, or when a window
   // moves. On interruption show the current settled state; never replay old owner animation.
   if(adoptNativeShell||wasHeld||wasMoving||wasReturned){StopFlight();held=true;phase="held";if(motion)view.StartLife(0);else view.EndLife();view.EnsureHeldSignature(motion);view.Held();return false;}
   return Begin(false,top,anchor);
  }
  if(!adoptNativeShell&&(!wasHeld||wasMoving)){Reset();return false;}
  if(adoptNativeShell)view.Held();
  view.SetAim(0);
  lastAnchor=anchor;return Begin(true,anchor,top);
 }
 static Rect Region(NativeRect r){
  return r.Right>r.Left&&r.Bottom>r.Top?new Rect(r.Left,r.Top,(double)r.Right-r.Left,(double)r.Bottom-r.Top):Rect.Empty;
 }
 static bool Valid(string owner,long hwnd,Rect anchor,Rect expected){
  uint expectedPid,pid;if(!VisualTarget.TryOwner(owner,hwnd,out expectedPid))return false;
  IntPtr h=new IntPtr(hwnd);uint thread=GetWindowThreadProcessId(h,out pid);
  if(thread==0||pid!=expectedPid||!IsWindow(h)||!IsWindowVisible(h)||IsIconic(h))return false;
  int cloak=0;
  try{if(DwmGetWindowAttribute(h,14,out cloak,4)==0&&cloak!=0)return false;}catch{}
  NativeRect r;bool dwmOk=false;Rect extended=Rect.Empty,window=Rect.Empty;bool windowOk=false;
  try{dwmOk=DwmGetFrameBounds(h,9,out r,16)==0;if(dwmOk)extended=Region(r);}catch{}
  if(!dwmOk){windowOk=GetWindowRect(h,out r);if(windowOk)window=Region(r);}
  Rect actual=VisualTarget.FrameBounds(dwmOk,extended,windowOk,window);
  // Bind the frame observation to the same native identity after reading it, too.
  uint afterPid;uint afterThread=GetWindowThreadProcessId(h,out afterPid);
  if(afterThread!=thread||afterPid!=pid)return false;
  return VisualTarget.Matches(owner,hwnd,pid,thread,true,true,false,false,anchor,expected,actual);
 }
 bool Begin(bool returning,Rect from,Rect to){
  StopFlight();if(monitors==null||monitors.Length==0)return false;
  if(fadeMode){
   activeFade=true;ribbon=null;back=returning;phase=returning?"returning":"outbound";
   fadeReturnRect=returning?from:Rect.Empty;fadeReturnScale=scale/MathS.DesignS;
   cursor=0;previousWall=0;returnFrame=returnAck=landedEmitted=landConfirmed=false;stoppedAt=stopped?0:double.PositiveInfinity;
   clock.Restart();
   if(returning){view.FreezeSignature();view.StartLife(-1);}else view.PrepareSignature();
   Attach();return true;
  }
  Rect range=Rect.Empty;foreach(Rect m in monitors)range.Union(m);
  // Physical desktop coordinates never borrow the DPI of another monitor.
  try{
   activeFade=false;ribbon=new CapsuleFlight(from,to,range,returning,scale/MathS.DesignS);back=returning;phase=returning?"returning":"outbound";
   cursor=0;previousWall=0;returnFrame=returnAck=landedEmitted=landConfirmed=false;stoppedAt=stopped?0:double.PositiveInfinity;
   clock.Restart();
   if(returning){view.FreezeSignature();view.StartLife(-1);}else view.PrepareSignature();
   Attach();return true;
  }catch{Reset();return false;}
 }
 void Attach(){if(!armed){CompositionTarget.Rendering+=Render;armed=true;}framePacer.Reset();}
 void Detach(){if(armed){CompositionTarget.Rendering-=Render;armed=false;}}
 void Render(object sender,EventArgs ev){
  if(disposed){Detach();return;}
  RenderingEventArgs re=ev as RenderingEventArgs;
  if(re!=null&&!framePacer.Accept(re.RenderingTime.TotalMilliseconds))return;
  try{
   if(!SystemParameters.ClientAreaAnimation){Reset();return;}
   if(shortCompleting){
    if(!Valid(owner,targetHwnd,lastAnchor,expectedWindow)){Reset();return;}
    double u=MathS.C(clock.Elapsed.TotalSeconds/.20),p=MathS.E(u);
    TopMotionPose sp=TopMotionPose.Recovery(clock.Elapsed.TotalSeconds,.20,cc,cs,ct,cm,cl,cv);
    sp.Apply(view);view.SetSignatureRetract(1.0-sp.Logo);
    if(u>=1){phase="idle";view.SetGaze(0);view.SetAim(0);view.EndLife();view.HideSignature();StopFlight();return;}
    if(shortShape!=null){
     DrawDirect(shortShape.Contract(u),shortScale,0,false);
     foreach(var surface in surfaces.Values)surface.SetOpacity(1-p);
    }
    return;
   }
   if(canceling){
    double p=MathS.E(clock.Elapsed.TotalSeconds/.22);
    TopMotionPose rp=TopMotionPose.Recovery(clock.Elapsed.TotalSeconds,.22,cc,cs,ct,cm,cl,cv);
    rp.Apply(view);view.SetSignatureRetract(1.0-rp.Logo);
    if(p>=1){canceling=false;phase="idle";view.SetGaze(0);view.SetAim(0);view.EndLife();view.HideSignature();Detach();clock.Reset();}
    return;
   }
   if(activeFade){
    if(back&&!returnFrame&&handoffDeadline>0&&DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()>=handoffDeadline){CancelSmooth();return;}
    if(!Valid(owner,targetHwnd,lastAnchor,expectedWindow)){CancelSmooth();return;}
    double fElapsed=clock.Elapsed.TotalSeconds;
    if(fElapsed-previousWall>.22||fElapsed-cursor>.25){CancelSmooth();return;}
    previousWall=fElapsed;
    if(!back){
     bool beforeSlide=cursor<.08;
     cursor=Math.Min(TopMotionPose.FadeOutDuration,fElapsed);
     if(beforeSlide&&cursor>=.08)view.StartLife(1);
     view.SetSignatureRetract(0);
     TopMotionPose.FadeOutbound(cursor).Apply(view);
     if(!landedEmitted&&cursor>=TopMotionPose.FadeRelayAt){landAt=fElapsed;landedEmitted=true;Emit("landed");}
     if(cursor>=TopMotionPose.FadeSignatureStart)view.StartSignature();
     if(cursor>=TopMotionPose.FadeOutDuration-1e-6){
      if(!landedEmitted){landAt=fElapsed;landedEmitted=true;Emit("landed");}
      held=true;phase="held";view.EnsureHeldSignature(true);view.Held();StopFlight();
     }
     return;
    }
    cursor=Math.Min(TopMotionPose.FadeReturnDuration,fElapsed);
    if(cursor<.26&&!fadeReturnRect.IsEmpty){
     double fadeOut=MathS.E((cursor-.04)/.22);
     double k=MathS.L(1.0,.94,fadeOut);
     double dy=5.0*fadeReturnScale*fadeOut;
     DrawFadeCard(fadeReturnRect,fadeReturnScale,k,dy,1.0-fadeOut);
     if(returnFrame&&!returnAck){returnAck=true;Emit("return-started");}
     if(surfaces.Count>0)returnFrame=true;
    }else{
     if(!returnAck){returnAck=true;Emit("return-started");}
     if(surfaces.Count>0){foreach(var s in surfaces.Values)s.Dispose();surfaces.Clear();}
    }
    TopMotionPose frp=TopMotionPose.FadeReturning(cursor);
    frp.Apply(view);view.SetSignatureRetract(1.0-frp.Logo);
    if(cursor>=TopMotionPose.FadeReturnDuration-1e-6){
     held=false;phase="returned";view.SetGaze(0);view.SetAim(0);view.EndLife();view.HideSignature();StopFlight();
    }
    return;
   }
   if(ribbon==null){Detach();return;}
   if(back&&!returnFrame&&handoffDeadline>0&&DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()>=handoffDeadline){CancelSmooth();return;}
   if(!Valid(owner,targetHwnd,lastAnchor,expectedWindow)){CancelSmooth();return;}
   if(finishPending){
    if(!back){
     // The endpoint was submitted on the preceding Rendering callback. Keep that same
     // finished capsule, not a second flying shape, until the visual-only native handoff.
     double now=clock.Elapsed.TotalSeconds;
     if(!landedEmitted){landAt=now;landedEmitted=true;Emit("landed");return;}
     double fade=landConfirmed?MathS.E((now-confirmAt)/.08):0;
     if(landConfirmed)foreach(var surface in surfaces.Values)surface.SetOpacity(1-fade);
     if(now-landAt>=.30||fade>=1){held=true;phase="held";view.EnsureHeldSignature(true);view.Held();StopFlight();}
     return;
    }
    // The last frame already handed the material to the fully assembled shell.
    held=false;phase="returned";view.SetGaze(0);view.SetAim(0);view.EndLife();view.HideSignature();StopFlight();
    return;
   }
   double elapsed=clock.Elapsed.TotalSeconds;
   // A starved UI thread cancels the optional visual instead of delaying real operations.
   if(elapsed-previousWall>.22 || elapsed-cursor>.25){CancelSmooth();return;}
   previousWall=elapsed;
   bool beforeRelease=cursor<CapsuleFlight.ReleaseSeconds;
   cursor=Math.Min(ribbon.Total,elapsed);
   double warm=stopped&&back?MathS.E((cursor-stoppedAt)/.35):0;
   DrawDirect(ribbon.Sample(cursor),ribbon.Scale,warm,view.HasMist);
   if(!back){
    double fo=MathS.E(cursor/CapsuleFlight.ReleaseSeconds);foreach(var s in surfaces.Values)s.SetOpacity(fo);
    // Landed is emitted only after submitting the final exact endpoint frame.
   }
   if(back&&returnFrame&&!returnAck){returnAck=true;Emit("return-started");}
   if(back&&surfaces.Count>0)returnFrame=true;
   if(!back){
    if(beforeRelease&&cursor>=CapsuleFlight.ReleaseSeconds)view.StartLife(1);
    view.SetSignatureRetract(0);
    TopMotionPose.Outbound(cursor).Apply(view);
    if(cursor>=TopMotionPose.SignatureStart)view.StartSignature();
   }else{
    // An accepted return carries the normal completion proof. A separate phase
    // message may recolor the materials, but must not restart the motion clock.
    TopMotionPose rPose=TopMotionPose.Returning(cursor,ribbon.SettleAt);
    rPose.Apply(view);view.SetSignatureRetract(1.0-rPose.Logo);
    if(cursor>=ribbon.SettleAt){
     double opacity=TopMotionPose.ReturnSurfaceOpacity(cursor,ribbon.SettleAt);
     foreach(var surface in surfaces.Values)surface.SetOpacity(opacity);
    }
   }
   if(cursor>=ribbon.Total-1e-6)finishPending=true;
  }catch{Reset();}
 }
 void DrawDirect(CapsuleShape f,double sc,double warm,bool mist){
  if(f==null||sc<=0||f.Bounds.IsEmpty||f.Bounds.Width<=0||f.Bounds.Height<=0)return;
  int pad=(int)Math.Ceiling(sc*1.7)+2;
  Rect r=new Rect(Math.Floor(f.Bounds.Left)-pad,Math.Floor(f.Bounds.Top)-pad,
   Math.Ceiling(f.Bounds.Right)+pad-(Math.Floor(f.Bounds.Left)-pad),
   Math.Ceiling(f.Bounds.Bottom)+pad-(Math.Floor(f.Bounds.Top)-pad));
  Color[] cols=view.ShellColors();
  for(int i=0;i<monitors.Length;i++){
   Rect inter=Rect.Intersect(r,monitors[i]);FlightSurface s;
   if(inter.IsEmpty||inter.Width<1||inter.Height<1){if(surfaces.TryGetValue(i,out s))s.Hide();continue;}
   Int32Rect dst=new Int32Rect((int)Math.Floor(inter.X),(int)Math.Floor(inter.Y),(int)Math.Ceiling(inter.Width),(int)Math.Ceiling(inter.Height));
   if(!surfaces.TryGetValue(i,out s)){s=new FlightSurface(dst);surfaces[i]=s;}
   s.DrawDirect(f,sc,inverse,warm,cols,mist,dst);
  }
 }
 void DrawFadeCard(Rect physBounds,double sc,double scaleFactor,double dyPhys,double opacity){
  int pad=(int)Math.Ceiling(sc*1.7)+2,extraY=(int)Math.Ceiling(5.0*sc)+2;
  Rect r=new Rect(Math.Floor(physBounds.Left)-pad,Math.Floor(physBounds.Top)-pad,
   Math.Ceiling(physBounds.Right)+pad-(Math.Floor(physBounds.Left)-pad),
   Math.Ceiling(physBounds.Bottom)+pad+extraY-(Math.Floor(physBounds.Top)-pad));
  Color[] cols=view.ShellColors();
  for(int i=0;i<monitors.Length;i++){
   Rect inter=Rect.Intersect(r,monitors[i]);FlightSurface s;
   if(inter.IsEmpty||inter.Width<1||inter.Height<1){if(surfaces.TryGetValue(i,out s))s.Hide();continue;}
   Int32Rect dst=new Int32Rect((int)Math.Floor(inter.X),(int)Math.Floor(inter.Y),(int)Math.Ceiling(inter.Width),(int)Math.Ceiling(inter.Height));
   if(!surfaces.TryGetValue(i,out s)){s=new FlightSurface(dst);surfaces[i]=s;}
   s.DrawFadeCard(physBounds,sc,inverse,cols,dst);
   s.SetFadeTransform(scaleFactor,dyPhys,opacity);
  }
 }
 public bool ShortComplete(long previousEpoch,string nextOwner,long hwnd,Rect anchor,Rect bounds){
  if(activeFade){
   uint pid;
   if(disposed||back||phase!="outbound"||landedEmitted||finishPending||!SystemParameters.ClientAreaAnimation||
      cursor<=0||cursor>=TopMotionPose.FadeOutDuration||epoch!=previousEpoch||targetHwnd!=hwnd||nextOwner!=owner||
      !VisualTarget.TryOwner(owner,hwnd,out pid)||anchor.IsEmpty||bounds.IsEmpty||anchor!=lastAnchor||bounds!=expectedWindow||
      !Valid(owner,targetHwnd,lastAnchor,expectedWindow))return false;
   activeFade=false;shortShape=null;
  }else{
   if(disposed||ribbon==null||back||phase!="outbound"||
      !VisualTarget.ShortMatches(true,surfaces.Count>0,landedEmitted,finishPending,!SystemParameters.ClientAreaAnimation,cursor,
        epoch,previousEpoch,owner,nextOwner,targetHwnd,hwnd,lastAnchor,anchor,expectedWindow,bounds)||
      !Valid(owner,targetHwnd,lastAnchor,expectedWindow))return false;
   shortShape=ribbon.Sample(cursor);shortScale=ribbon.Scale;ribbon=null;
  }
  held=false;shortCompleting=true;phase="short-complete";
  cc=view.Center;cs=view.Size;ct=view.Text;cm=view.Material;cl=view.Logo;cv=view.Vertical;view.SetGaze(0);view.SetAim(0);view.FreezeSignature();
  clock.Restart();Attach();return true;
 }
 public bool ConfirmLand(long revision,string nextOwner,long hwnd,Rect anchor,Rect bounds){
  if(disposed||back||ribbon==null||!finishPending||!landedEmitted||revision!=epoch||
     nextOwner!=owner||hwnd!=targetHwnd||anchor!=lastAnchor||bounds!=expectedWindow||
     !Valid(owner,targetHwnd,lastAnchor,expectedWindow)||clock.Elapsed.TotalSeconds-landAt>=.30)return false;
  if(!landConfirmed){landConfirmed=true;confirmAt=clock.Elapsed.TotalSeconds;}
  return true;
 }
 public void SetGlobal(bool stop,bool immediate){
  if(disposed)return;bool wasStopped=stopped;if(stop&&!stopped&&(ribbon!=null||activeFade)&&back)stoppedAt=cursor;stopped=stop;
  if(immediate||(!stop&&shortCompleting)){Reset();return;}
  if(stop&&phase=="outbound"){CancelSmooth();return;} // no landed lower shell to recover from
  if(!stop&&wasStopped&&(ribbon!=null||activeFade)&&back){CancelSmooth();}
 }
 void StopFlight(){Detach();foreach(var s in surfaces.Values)s.Dispose();surfaces.Clear();ribbon=null;activeFade=false;fadeReturnRect=Rect.Empty;shortShape=null;shortCompleting=false;canceling=false;finishPending=false;landedEmitted=landConfirmed=false;clock.Reset();}
 public void Refresh(){if(disposed)return;if(!SystemParameters.ClientAreaAnimation){if(held&&ribbon==null&&!activeFade){view.EndLife();view.EnsureHeldSignature(false);view.Held();}else Reset();return;}if(shortCompleting&&!Valid(owner,targetHwnd,lastAnchor,expectedWindow)){Reset();return;}if((ribbon!=null||activeFade)&&!Valid(owner,targetHwnd,lastAnchor,expectedWindow)){CancelSmooth();return;}view.Refresh();}
 static string Esc(string s){
  var b=new System.Text.StringBuilder("\"");
  foreach(char c in s){if(c=='"'||c=='\\')b.Append('\\').Append(c);
   else if(c<32||c>126)b.Append("\\u").Append(((int)c).ToString("x4"));else b.Append(c);}
  return b.Append('"').ToString();
 }
 void Emit(string mark){
  try{Console.Out.WriteLine("{\"event\":\"silk\",\"phase\":"+Esc(mark)+",\"epoch\":"+epoch.ToString(System.Globalization.CultureInfo.InvariantCulture)+",\"owner\":"+Esc(owner)+",\"targetHwnd\":"+targetHwnd.ToString(System.Globalization.CultureInfo.InvariantCulture)+"}");Console.Out.Flush();}catch{}
 }
 void CancelFlight(){if((ribbon!=null||activeFade)&&(!back?!landedEmitted:!returnAck))Emit("cancelled");StopFlight();}
 public void CancelSmooth(){
  if(disposed)return;CancelFlight();held=false;view.FreezeSignature();
  if(!SystemParameters.ClientAreaAnimation){Reset();return;}
  cc=view.Center;cs=view.Size;ct=view.Text;cm=view.Material;cl=view.Logo;cv=view.Vertical;
  if(cc==0&&cv==0&&cs==1&&ct==1&&cm==1&&cl==0){Reset();return;}
  phase="cancelling";canceling=true;view.SetGaze(0);view.SetAim(0);clock.Restart();Attach();
 }
 public void Reset(){CancelFlight();held=false;phase="idle";view.Pose(0,1,1,1,0);view.SetGaze(0);view.SetAim(0);view.SetSignatureRetract(0);view.EndLife();view.HideSignature();}
 public void Dispose(){if(disposed)return;disposed=true;CancelFlight();view.Dispose();}
}
}

