
$ErrorActionPreference='Stop';$ProgressPreference='SilentlyContinue'
Add-Type -AssemblyName PresentationCore,PresentationFramework,WindowsBase,System.Xaml
$src=[IO.File]::ReadAllText((Join-Path (Get-Location) 'worker/assets/silk-motion.cs'));$mark=$src.IndexOf('// The original renderer')
if($mark -lt 0){$mark=$src.IndexOf('namespace YupingSilk {',[Math]::Min(50,$src.Length))}
$probe=@'
public static class Probe {
 static double X(System.Windows.Rect r){return r.X+r.Width*.5;}static double Y(System.Windows.Rect r){return r.Y+r.Height*.5;}
 static double Area(YupingSilk.CapsuleShape x){if(x.Outline==null){double r=x.Rounded;return x.Bounds.Width*x.Bounds.Height-(4-Math.PI)*r*r;}
 double a=0;for(int i=0;i<x.Outline.Length;i++){System.Windows.Point u=x.Outline[i],v=x.Outline[(i+1)%x.Outline.Length];a+=(u.X-X(x.Bounds))*(v.Y-Y(x.Bounds))-(u.Y-Y(x.Bounds))*(v.X-X(x.Bounds));}return Math.Abs(a)*.5;}
 static double D(double x,double y){return Math.Sqrt(x*x+y*y);}
 static string S(double x){return x.ToString("F3",System.Globalization.CultureInfo.InvariantCulture);}
 public static string Run() {
 var sb=new System.Text.StringBuilder();double[] dpis={1,1.25,1.5,2};int cases=0,n=0;
 foreach(double dpi in dpis){foreach(bool back in new[]{false,true}){
 double cx=1280*dpi;var top=new System.Windows.Rect((1280-86)*dpi,24,172*dpi,36*dpi);
 foreach(double dx in new[]{800.0,320.0,180.0}){foreach(double dy in new[]{974.0,25.0}){
 var monitor=new System.Windows.Rect(0,0,2560*dpi,1528*dpi);var left=new System.Windows.Rect(cx-dx*dpi-80*dpi,Y(top)+dy*dpi-16*dpi,160*dpi,32*dpi);var right=new System.Windows.Rect(cx+dx*dpi-80*dpi,Y(top)+dy*dpi-16*dpi,160*dpi,32*dpi);
 var a=new YupingSilk.CapsuleFlight(back?left:top,back?top:left,monitor,back,dpi/1.7);var b=new YupingSilk.CapsuleFlight(back?right:top,back?top:right,monitor,back,dpi/1.7);
 double maxH=0,maxW=0,maxA=0,maxX=0,maxY=0,dipA=1,dipB=1,minArea=1;
 var from=back?left:top;var to=back?top:left;
 for(int i=0;i<=180;i++){double t=a.Total*i/180.0;var f=a.Sample(t);var g=b.Sample(t);
 if(i==0&&(f.Bounds!=from||g.Bounds!=(back?right:top)))throw new Exception("start");
 if(i==180&&(f.Bounds!=to||g.Bounds!=(back?top:right)))throw new Exception("end");
 if(f.Bounds.IsEmpty||g.Bounds.IsEmpty)throw new Exception("empty");
 double fa=Area(f),ga=Area(g);maxA=Math.Max(maxA,Math.Abs(fa-ga)/Math.Max(fa,ga));
 maxH=Math.Max(maxH,Math.Abs(f.Bounds.Height-g.Bounds.Height)/dpi);maxW=Math.Max(maxW,Math.Abs(f.Bounds.Width-g.Bounds.Width)/dpi);
 maxX=Math.Max(maxX,Math.Abs(X(f.Bounds)+X(g.Bounds)-2*cx)/dpi);maxY=Math.Max(maxY,Math.Abs(Y(f.Bounds)-Y(g.Bounds))/dpi);
 if(t>=a.SettleAt-(a.SettleAt-(a.Back?0:YupingSilk.CapsuleFlight.ReleaseSeconds))*.27){dipA=Math.Min(dipA,f.Bounds.Height/to.Height);dipB=Math.Min(dipB,g.Bounds.Height/to.Height);}
 minArea=Math.Min(minArea,Math.Min(fa,ga)/Area(a.Sample(0)));
 n+=2;
 }
 if(dpi==1)sb.AppendLine("mirror back="+back+" dx="+dx+" dy="+dy+" maxH="+S(maxH)+" maxW="+S(maxW)+" areaDiff="+S(maxA)+" centerXerror="+S(maxX)+" centerYerror="+S(maxY)+" minLandHratio="+S(Math.Min(dipA,dipB))+" minArea="+S(minArea));
 cases++;
 }}
 foreach(double dx in new[]{0.0,2.0,14.0}){foreach(double dy in new[]{0.0,2.0,25.0}){
 var to=new System.Windows.Rect(cx+dx*dpi-80*dpi,Y(top)+dy*dpi-16*dpi,160*dpi,32*dpi);var monitor=new System.Windows.Rect(0,0,2560*dpi,1528*dpi);
 var a=new YupingSilk.CapsuleFlight(back?to:top,back?top:to,monitor,back,dpi/1.7);
 double lateral=0,turn=0,path=0,over=0,reverse=0,prevProj=0;double prevX=0,prevY=0,prevDx=0,prevDy=0; double span=D(dx,dy),sx=X(back?to:top),sy=Y(back?to:top),ux=span>0?(back?-dx:dx)/span:0,uy=span>0?(back?-dy:dy)/span:0;
 for(int i=0;i<=180;i++){var f=a.Sample(a.Total*i/180.0);double x=X(f.Bounds),y=Y(f.Bounds),ddx=x-prevX,ddy=y-prevY,proj=((x-sx)*ux+(y-sy)*uy)/dpi; if(i>0){reverse+=Math.Max(0,prevProj-proj);}prevProj=proj;over=Math.Max(over,Math.Max(0,proj-span));
 lateral=Math.Max(lateral,span>0?Math.Abs((x-sx)*uy-(y-sy)*ux)/dpi:D(x-sx,y-sy)/dpi);
 if(i>=1)path+=D(ddx,ddy)/dpi;
 if(i>=2){double ab=D(ddx,ddy)*D(prevDx,prevDy);if(ab>.05*.05){turn=Math.Max(turn,Math.Acos(Math.Min(1,Math.Max(-1,(ddx*prevDx+ddy*prevDy)/ab)))*180/Math.PI);}}
 prevX=x;prevY=y;prevDx=ddx;prevDy=ddy;n++;
 }
 if(dpi==1)sb.AppendLine("short back="+back+" dx="+dx+" dy="+dy+" lateral="+S(lateral)+" centerPath="+S(path)+" maxFrameTurn="+S(turn)+" overshoot="+S(over)+" reversePath="+S(reverse));
 cases++;
 }}
 }}
 sb.AppendLine("trajectory cases="+cases+" samples="+n);return sb.ToString();
 }
}
'@
$probe="using System;"+ $probe
# probe namespace imports are already fully-qualified; wrap separately via class inside namespace 
Add-Type -TypeDefinition ($src.Substring(0,$mark)+"`n"+"namespace AuditGeom { using System; "+$probe.Replace("using System;","")+"}") -ReferencedAssemblies @([System.Windows.Media.CompositionTarget].Assembly.Location,[System.Windows.Threading.Dispatcher].Assembly.Location,[System.Windows.Window].Assembly.Location,[System.Windows.Markup.XamlReader].Assembly.Location)
[AuditGeom.Probe]::Run()
