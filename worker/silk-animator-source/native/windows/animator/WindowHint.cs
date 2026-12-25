using System.Diagnostics;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Media;
using System.Windows.Media.Animation;
using System.Windows.Media.Effects;
using System.Windows.Media.Imaging;
using System.Windows.Shapes;
using System.Windows.Threading;
using Brush = System.Windows.Media.Brush;
using Color = System.Windows.Media.Color;
using Point = System.Windows.Point;
using Size = System.Windows.Size;
using Path = System.Windows.Shapes.Path;
using Image = System.Windows.Controls.Image;
using HorizontalAlignment = System.Windows.HorizontalAlignment;
using VerticalAlignment = System.Windows.VerticalAlignment;

namespace DeepSeek.Cua.Animations;

// YuPing's private visual surface, downstream of the original per-target owner Presence.
// The small, soft texture renders the 1:1 IndSmoke counter-phased mist into one reusable 160x32
// bitmap; the rim, glyphs, rounded clipping and typography remain vector/WPF at target display DPI.
internal sealed class WindowHint : Canvas
{
    internal enum Variant { Full, Short }
    internal const double FullMinWidth = 360, ShortMinWidth = 180;
    internal const double PillWidth = 160, PillHeight = 32, BottomGap = 14;
    internal const double HorizontalMargin = 24, MinimumPillWidth = 64, MinimumWindowHeight = 80;
    internal const double BoxPadX = 12, BoxPadY = 14;
    internal const double IconSize = 11, PauseIconSize = 10.5;
    internal const double PauseSeconds = .55, ResumeSeconds = .52;
    internal readonly record struct Box(double X, double Y, double Width, double Height);
    internal readonly record struct State(string? Text, string? ShortText, bool Paused)
    {
        internal static readonly State Automating = new(null, null, false);
    }

    private const int TextureWidth = 160, TextureHeight = 32;
    private const int SmokeWidth = 256, SmokeHeight = 20;

    private static readonly double[] FarMask = BakeSmoke(SmokeWidth, SmokeHeight, 7309u, 4.0, 2.0, 4, 0.26, 0.30, 0.20, 0.12, 1.9, 0.14, 1.15, 1.00, 1.80, 0.16);
    private static readonly double[] NearMask = BakeSmoke(SmokeWidth, SmokeHeight, 4421u, 6.0, 2.6, 4, 0.34, 0.38, 0.30, 0.32, 1.7, 0.22, 1.22, 1.00, 1.90, 0.06);
    private static readonly double[] NearBMask = BakeSmoke(SmokeWidth, SmokeHeight, 9157u, 5.0, 2.4, 4, 0.32, 0.36, 0.26, 0.28, 1.7, 0.20, 1.20, 1.00, 1.88, 0.06);
    private static readonly double[] LateralMask = BuildLateralMask();

    private readonly Border pill;
    private readonly ScaleTransform pillScale = new(1, 1);
    private readonly Grid body, row, iconSlot;
    private readonly TextBlock brand, runText, pauseText;
    private readonly Path runIcon, pauseIcon;
    private readonly DropShadowEffect shadow;
    private readonly WriteableBitmap texture;
    private readonly byte[] pixels = new byte[TextureWidth * TextureHeight * 4];
    private readonly DispatcherTimer timer = new(DispatcherPriority.Render);
    private readonly Stopwatch clock = Stopwatch.StartNew();
    private bool shown, animated, paused, inverse;
    private bool returningVisual;
    private double pauseBlend, fromBlend, toBlend, transitionAt, lastTick, motionClock;
    private string runFull = "正在操作", runShort = "操作中", pauseFull = "已暂停", pauseShort = "已暂停";
    private Variant variant;
    private double currentWidth = PillWidth;
    private bool initialized;

    private static T Freeze<T>(T value) where T : Freezable { value.Freeze(); return value; }
    private static double Clamp(double t) => Math.Max(0, Math.Min(1, t));
    private static double Smooth(double t) { t = Clamp(t); return t * t * (3 - 2 * t); }
    private static double Ease(double t) { t = Clamp(t); return t * t * t * (10 + t * (-15 + 6 * t)); }
    private static double Mix(double a, double b, double t) => a + (b - a) * t;
    private static byte Byte(double v) => (byte)Math.Max(0, Math.Min(255, Math.Round(v)));
    private static Color Tint(byte r, byte g, byte b, byte a = 255) => Color.FromArgb(a, r, g, b);

    private static double[] BuildLateralMask()
    {
        var lat = new double[TextureWidth];
        double[] stops = [0.00, 0.06, 0.14, 0.24, 0.76, 0.86, 0.94, 1.00];
        double[] vals  = [0.00, 28.0 / 255.0, 132.0 / 255.0, 1.00, 1.00, 132.0 / 255.0, 28.0 / 255.0, 0.00];
        for (int x = 0; x < TextureWidth; x++)
        {
            double u = (x + 0.5) / TextureWidth;
            double v = vals[vals.Length - 1];
            for (int k = 0; k < stops.Length - 1; k++)
            {
                if (u <= stops[k + 1])
                {
                    double f = (u - stops[k]) / Math.Max(1e-8, stops[k + 1] - stops[k]);
                    v = Mix(vals[k], vals[k + 1], f);
                    break;
                }
            }
            lat[x] = v;
        }
        return lat;
    }

    private struct FbmOct
    {
        public int Lw, Lh;
        public double BaseY, Amp;
        public double[] D;
    }

    private static double NextRand(ref uint s)
    {
        s = unchecked(s + 0x6D2B79F5u);
        uint t = unchecked((s ^ (s >> 15)) * (1u | s));
        t = unchecked(t + ((t ^ (t >> 7)) * (61u | t))) ^ t;
        return (t ^ (t >> 14)) / 4294967296.0;
    }

    private static FbmOct[] BuildOctaves(uint seed, double cellsX, double cellsY, int octaves, double gain, out double norm)
    {
        var arr = new FbmOct[octaves];
        uint st = seed;
        norm = 0.0;
        double amp = 1.0;
        for (int o = 0; o < octaves; o++)
        {
            double f = Math.Pow(2.0, o);
            int lw = Math.Max(2, (int)Math.Round(cellsX * f));
            int lh = Math.Max(6, (int)Math.Round(cellsY * f) + 6);
            double[] d = new double[lw * lh];
            for (int i = 0; i < d.Length; i++) d[i] = NextRand(ref st);
            arr[o] = new FbmOct { Lw = lw, Lh = lh, BaseY = Math.Max(1.5, cellsY * f), Amp = amp, D = d };
            norm += amp;
            amp *= gain;
        }
        return arr;
    }

    private static double SampleFbm(FbmOct[] octs, double norm, double u, double v)
    {
        double sum = 0.0;
        double um = u - Math.Floor(u);
        for (int o = 0; o < octs.Length; o++)
        {
            var oc = octs[o];
            double ux = um * oc.Lw;
            double vy = 2.0 + v * oc.BaseY;
            int i0 = (int)Math.Floor(ux), j0 = (int)Math.Floor(vy);
            double fx = ux - i0, fy = vy - j0;
            double sx = fx * fx * fx * (fx * (fx * 6.0 - 15.0) + 10.0);
            double sy = fy * fy * fy * (fy * (fy * 6.0 - 15.0) + 10.0);
            int x0 = i0 % oc.Lw; if (x0 < 0) x0 += oc.Lw;
            int x1 = (x0 + 1) % oc.Lw;
            int y0 = j0 < 0 ? 0 : (j0 >= oc.Lh ? oc.Lh - 1 : j0);
            int y1 = j0 + 1 < 0 ? 0 : (j0 + 1 >= oc.Lh ? oc.Lh - 1 : j0 + 1);
            double[] d = oc.D;
            double top = d[y0 * oc.Lw + x0] + (d[y0 * oc.Lw + x1] - d[y0 * oc.Lw + x0]) * sx;
            double bot = d[y1 * oc.Lw + x0] + (d[y1 * oc.Lw + x1] - d[y1 * oc.Lw + x0]) * sx;
            sum += oc.Amp * (top + (bot - top) * sy);
        }
        return sum / norm;
    }

    // 1:1 port of IndSmoke density field (worker/indicator-server.ps1), baked once per process.
    private static double[] BakeSmoke(
        int w, int h, uint seed, double cellsX, double cellsY, int octaves,
        double warpX, double warpY, double shear, double ridgeMix, double ridgePow,
        double cut, double gamma, double peak, double densPow, double bottomFloor)
    {
        var baseO = BuildOctaves(seed, cellsX, cellsY, octaves, 0.52, out double normB);
        var wxO = BuildOctaves(unchecked(seed + 137u), Math.Max(2.0, cellsX * 0.65), Math.Max(1.4, cellsY * 0.8), 2, 0.5, out double normWx);
        var wyO = BuildOctaves(unchecked(seed + 293u), Math.Max(2.0, cellsX * 0.65), Math.Max(1.4, cellsY * 0.8), 2, 0.5, out double normWy);

        var fld = new double[w * h];
        for (int y = 0; y < h; y++)
        {
            double ny = h > 1 ? y / (double)(h - 1) : 1.0;
            for (int x = 0; x < w; x++)
            {
                double u0 = (x + 0.5) / w;
                double uS = u0 + shear * (1.0 - ny);
                double wx = (SampleFbm(wxO, normWx, uS, ny) - 0.5) * 2.0;
                double wy = (SampleFbm(wyO, normWy, uS + 0.37, ny) - 0.5) * 2.0;
                double raw = SampleFbm(baseO, normB, uS + warpX * wx * 0.22, ny + warpY * wy * 0.32);
                double val = raw;
                if (ridgeMix > 0.0)
                {
                    double r = Math.Max(0.0, 1.0 - Math.Abs(2.0 * raw - 1.0));
                    val = raw * (1.0 - ridgeMix) + Math.Pow(r, ridgePow) * ridgeMix;
                }
                fld[y * w + x] = val;
            }
        }

        double[] colMean = new double[w];
        int yEqStart = h / 4, yEqCount = Math.Max(1, h - yEqStart);
        double gMean = 0.0;
        for (int x = 0; x < w; x++)
        {
            double s = 0.0;
            for (int y = yEqStart; y < h; y++) s += fld[y * w + x];
            colMean[x] = s / yEqCount;
            gMean += colMean[x];
        }
        gMean /= w;
        int eqRad = Math.Max(4, w / 14);
        double eqSpan = 2 * eqRad + 1;
        for (int x = 0; x < w; x++)
        {
            double s = 0.0;
            for (int k = -eqRad; k <= eqRad; k++)
            {
                int xx = (x + k) % w; if (xx < 0) xx += w;
                s += colMean[xx];
            }
            double dev = s / eqSpan - gMean;
            for (int y = 0; y < h; y++) fld[y * w + x] -= 0.82 * dev;
        }

        double[] sorted = new double[fld.Length];
        Array.Copy(fld, sorted, fld.Length);
        Array.Sort(sorted);
        double lo = sorted[Math.Min(sorted.Length - 1, Math.Max(0, (int)(sorted.Length * cut)))];
        double hi = sorted[Math.Min(sorted.Length - 1, Math.Max(0, (int)(sorted.Length * 0.992)))];
        double span = Math.Max(0.0001, hi - lo);

        double[] alphaFld = new double[w * h];
        for (int y = 0; y < h; y++)
        {
            double ny = h > 1 ? y / (double)(h - 1) : 1.0;
            double tf = Math.Min(1.0, ny / 0.28);
            double topSmooth = tf * tf * (3.0 - 2.0 * tf);
            double dens = topSmooth * Math.Pow(ny, densPow);
            double floorLift = bottomFloor * Math.Pow(ny, densPow + 1.1);
            for (int x = 0; x < w; x++)
            {
                double t = Clamp((fld[y * w + x] - lo) / span);
                t = Math.Pow(t * t * (3.0 - 2.0 * t), gamma);
                alphaFld[y * w + x] = Clamp(peak * (dens * t + floorLift));
            }
        }

        double[] tmp = new double[w * h];
        const int rx = 2, ry = 1;
        for (int pass = 0; pass < 2; pass++)
        {
            for (int y = 0; y < h; y++)
            {
                int row = y * w;
                for (int x = 0; x < w; x++)
                {
                    double s = 0.0;
                    for (int k = -rx; k <= rx; k++)
                    {
                        int xx = (x + k) % w; if (xx < 0) xx += w;
                        s += alphaFld[row + xx];
                    }
                    tmp[row + x] = s / (2 * rx + 1);
                }
            }
            for (int y = 0; y < h; y++)
            {
                for (int x = 0; x < w; x++)
                {
                    double s = 0.0;
                    for (int k = -ry; k <= ry; k++)
                    {
                        int yy = y + k < 0 ? 0 : (y + k >= h ? h - 1 : y + k);
                        s += tmp[yy * w + x];
                    }
                    alphaFld[y * w + x] = s / (2 * ry + 1);
                }
            }
        }
        return alphaFld;
    }

    private static double SampleMask(double[] mask, double uNorm, double yCoord)
    {
        double u = uNorm - Math.Floor(uNorm);
        double fx = u * SmokeWidth - 0.5;
        if (fx < 0) fx += SmokeWidth;
        double fy = Math.Max(0.0, Math.Min(SmokeHeight - 1.0, yCoord));
        int x0 = (int)Math.Floor(fx) % SmokeWidth;
        if (x0 < 0) x0 += SmokeWidth;
        int x1 = (x0 + 1) % SmokeWidth;
        int y0 = (int)Math.Floor(fy);
        int y1 = Math.Min(SmokeHeight - 1, y0 + 1);
        double tx = fx - Math.Floor(fx), ty = fy - y0;
        double v0 = Mix(mask[y0 * SmokeWidth + x0], mask[y0 * SmokeWidth + x1], tx);
        double v1 = Mix(mask[y1 * SmokeWidth + x0], mask[y1 * SmokeWidth + x1], tx);
        return Mix(v0, v1, ty);
    }

    internal static Variant? VariantFor(double windowWidth, double windowHeight, double radius)
    {
        if (windowWidth < MinimumWindowHeight || windowHeight < MinimumWindowHeight) return null;
        var clampedRadius = Math.Max(0, Math.Min(radius, Math.Min(windowWidth, windowHeight) / 2));
        var maxWidth = Math.Floor(windowWidth - 2 * clampedRadius - HorizontalMargin);
        if (maxWidth < MinimumPillWidth) return null;
        if (windowWidth >= FullMinWidth) return Variant.Full;
        if (windowWidth >= ShortMinWidth) return Variant.Short;
        return null;
    }

    // Fixed width across running/paused; narrow targets may use the original short-label breakpoints.
    internal static Box? Placement(double windowWidth, double windowHeight, double radius, double textWidth = 0)
    {
        if (VariantFor(windowWidth, windowHeight, radius) == null) return null;
        var clampedRadius = Math.Max(0, Math.Min(radius, Math.Min(windowWidth, windowHeight) / 2));
        var width = Math.Min(PillWidth, Math.Floor(windowWidth - 2 * clampedRadius - HorizontalMargin));
        return new Box(Math.Round((windowWidth - width) / 2, MidpointRounding.AwayFromZero),
            Math.Round(windowHeight - BottomGap - PillHeight, MidpointRounding.AwayFromZero), width, PillHeight);
    }

    internal static Win32.Rect HostBounds(Win32.Rect target, double displayScale, Box box)
    {
        var left = target.Left + (int)Math.Round((box.X - BoxPadX) * displayScale);
        var top = target.Top + (int)Math.Round((box.Y - BoxPadY) * displayScale);
        var width = Math.Max(1, (int)Math.Round((box.Width + 2 * BoxPadX) * displayScale));
        var height = Math.Max(1, (int)Math.Round((box.Height + 2 * BoxPadY) * displayScale));
        return new Win32.Rect { Left = left, Top = top, Right = left + width, Bottom = top + height };
    }

    // The material stays on the exact shell, not on the padded shadow HWND.
    internal static Win32.Rect ShellBounds(Win32.Rect target, double scale, Box box)
    {
        var host = HostBounds(target, scale, box);
        // Use the host's rounded origin plus the logical local padding, as WPF actually lays it out.
        var x = host.Left + BoxPadX * scale; var y = host.Top + BoxPadY * scale;
        return new Win32.Rect { Left = (int)Math.Round(x), Top = (int)Math.Round(y),
            Right = (int)Math.Round(x + box.Width * scale), Bottom = (int)Math.Round(y + box.Height * scale) };
    }

    private static Geometry Glyph(bool pause)
    {
        Geometry g;
        if (!pause)
        {
            g = Geometry.Parse("M1.833,4.652 Q0,0 4.652,1.833 L27.883,10.984 Q33,13 27.945,15.167 " +
                "L21.941,17.739 Q19,19 17.739,21.941 L15.167,27.945 Q13,33 10.984,27.883 Z");
            g = g.Clone(); var b = g.Bounds; var k = IconSize / Math.Max(b.Width,b.Height);
            g.Transform = new MatrixTransform(k,0,0,k,-b.X*k+(IconSize-b.Width*k)/2,-b.Y*k+(IconSize-b.Height*k)/2+.25);
        }
        else
        {
            var gg = new GeometryGroup();
            gg.Children.Add(new RectangleGeometry(new Rect(2.2,1.8,2.7,8.4),1.05,1.05));
            gg.Children.Add(new RectangleGeometry(new Rect(7.1,1.8,2.7,8.4),1.05,1.05));
            var k = PauseIconSize/12.0;
            // Optically flush the left pause bar with the pointer arrow edge (x=0.25 DIP) so
            // running and paused states share the same visual left margin.
            gg.Transform = new MatrixTransform(k,0,0,k,0.25-2.2*k,(IconSize-PauseIconSize)/2);
            g=gg;
        }
        return Freeze(g);
    }

    private TextBlock NewStateText() => new()
    {
        FontSize=13, FontWeight=FontWeights.Normal, Foreground=Freeze(new SolidColorBrush(Tint(223,232,242,232))),
        VerticalAlignment=VerticalAlignment.Center, HorizontalAlignment=HorizontalAlignment.Stretch,
        TextAlignment=TextAlignment.Right, TextTrimming=TextTrimming.CharacterEllipsis, TextWrapping=TextWrapping.NoWrap,
        IsHitTestVisible=false,
    };

    internal WindowHint(Action? onSwap = null)
    {
        _ = onSwap; IsHitTestVisible=false;
        texture = new WriteableBitmap(TextureWidth,TextureHeight,96,96,PixelFormats.Pbgra32,null);
        var material = new Image { Source=texture, Stretch=Stretch.Fill, IsHitTestVisible=false };
        RenderOptions.SetBitmapScalingMode(material,BitmapScalingMode.HighQuality);
        runIcon = new Path { Width=IconSize,Height=IconSize,Data=Glyph(false),Stretch=Stretch.None,
            Fill=Freeze(new SolidColorBrush(Tint(230,238,248))),HorizontalAlignment=HorizontalAlignment.Left,
            VerticalAlignment=VerticalAlignment.Center,IsHitTestVisible=false };
        pauseIcon = new Path { Width=IconSize,Height=IconSize,Data=Glyph(true),Stretch=Stretch.None,
            Fill=Freeze(new SolidColorBrush(Tint(238,245,251,248))),HorizontalAlignment=HorizontalAlignment.Left,
            VerticalAlignment=VerticalAlignment.Center,Opacity=0,IsHitTestVisible=false };
        iconSlot=new Grid { Width=16.5,VerticalAlignment=VerticalAlignment.Center,IsHitTestVisible=false };
        iconSlot.Children.Add(runIcon);iconSlot.Children.Add(pauseIcon);
        brand=new TextBlock { Text="DSH",FontSize=13,FontWeight=FontWeights.Bold,
            Foreground=Freeze(new SolidColorBrush(Tint(242,245,250))),VerticalAlignment=VerticalAlignment.Center,
            TextWrapping=TextWrapping.NoWrap,IsHitTestVisible=false };
        runText=NewStateText();pauseText=NewStateText();pauseText.Opacity=0;
        var labels=new Grid { VerticalAlignment=VerticalAlignment.Center,IsHitTestVisible=false };
        labels.Children.Add(runText);labels.Children.Add(pauseText);
        row=new Grid { Margin=new Thickness(15,0,15,0),VerticalAlignment=VerticalAlignment.Center,IsHitTestVisible=false };
        row.ColumnDefinitions.Add(new ColumnDefinition { Width=GridLength.Auto });
        row.ColumnDefinitions.Add(new ColumnDefinition { Width=GridLength.Auto });
        row.ColumnDefinitions.Add(new ColumnDefinition { Width=new GridLength(1,GridUnitType.Star) });
        Grid.SetColumn(brand,1);Grid.SetColumn(labels,2);
        row.Children.Add(iconSlot);row.Children.Add(brand);row.Children.Add(labels);
        body=new Grid { IsHitTestVisible=false,ClipToBounds=true };
        body.Children.Add(material);body.Children.Add(row);
        shadow=new DropShadowEffect { Color=Color.FromRgb(176,198,228),Opacity=.20,BlurRadius=9,ShadowDepth=0 };
        pill=new Border { Width=PillWidth,Height=PillHeight,CornerRadius=new CornerRadius(PillHeight/2),
            BorderThickness=new Thickness(1),BorderBrush=Freeze(new LinearGradientBrush(Tint(235,242,252,54),Tint(235,242,252,10),90)),
            Child=body,Effect=shadow,RenderTransform=pillScale,RenderTransformOrigin=new Point(0.5,0.5),IsHitTestVisible=false };
        SetLeft(pill,BoxPadX);SetTop(pill,BoxPadY);Children.Add(pill);
        timer.Interval=TimeSpan.FromMilliseconds(1000.0/30);
        timer.Tick+=(_,_)=> { TickVisual(); };
        SetLabels();Resize(PillWidth);Paint();
    }

    private void SetLabels()
    {
        runText.Text=variant==Variant.Short ? runShort : runFull;
        pauseText.Text=variant==Variant.Short ? pauseShort : pauseFull;
    }

    // A preference update changes only colors. Geometry, owner state, active motion
    // clock and paused transition continue unchanged; no entrance or owner reset.
    internal void SetAppearance(bool value)
    {
        if (inverse == value) return;
        inverse = value;
        brand.Foreground = Freeze(new SolidColorBrush(value ? Tint(8,9,11) : Tint(242,245,250)));
        var ink = Freeze(new SolidColorBrush(value ? Tint(8,9,11,232) : Tint(223,232,242,232)));
        runText.Foreground = ink; pauseText.Foreground = ink;
        runIcon.Fill = Freeze(new SolidColorBrush(value ? Tint(42,51,66) : Tint(230,238,248)));
        pauseIcon.Fill = Freeze(new SolidColorBrush(value ? Tint(43,46,52) : Tint(238,245,251,248)));
        pill.BorderBrush = Freeze(new LinearGradientBrush(value ? Tint(0,0,0,44) : Tint(235,242,252,54),
            value ? Tint(0,0,0,10) : Tint(235,242,252,10),90));
        Paint();
    }

    internal double NaturalTextWidth => PillWidth;
    internal double SetState(string? text,string? shortText,bool pause,Variant variant=Variant.Full,bool animated=false)
    {
        // Host supplies status only; remove upstream brand if an older caller passed the full label.
        static string Label(string? value,string fallback)
        {
            if (string.IsNullOrWhiteSpace(value)) return fallback;
            var s=value!.Trim();
            if(s.StartsWith("DeepSeek Harness ",StringComparison.Ordinal))s=s.Substring(17).Trim();
            if(s.StartsWith("DSH ",StringComparison.Ordinal))s=s.Substring(4).Trim();
            return s.Length==0?fallback:s;
        }
        if(returningVisual){returningVisual=false;row.Opacity=1;shown=false;}
        var changed=!initialized||paused!=pause;
        this.variant=variant;
        if(pause){pauseFull=Label(text,"已暂停");pauseShort=Label(shortText,pauseFull);}
        else {runFull=Label(text,"正在操作");runShort=Label(shortText,"操作中");}
        SetLabels();
        var priorAnimated=this.animated;this.animated=animated;
        var now=clock.Elapsed.TotalSeconds;
        if(!initialized || !shown || !animated)
        {
            paused=pause;pauseBlend=fromBlend=toBlend=pause?1:0;transitionAt=lastTick=now;initialized=true;
            Paint();UpdateTimer();return NaturalTextWidth;
        }
        if(changed)
        {
            // Read the in-progress blend before retargeting; never hide or rebuild the whole shell.
            paused=pause;fromBlend=pauseBlend;toBlend=pause?1:0;transitionAt=lastTick=now;
            Paint();UpdateTimer();
        } else if(priorAnimated!=animated) { lastTick=now;UpdateTimer(); }
        return NaturalTextWidth;
    }

    private void Resize(double width)
    {
        currentWidth=width; pill.Width=width;
        body.Clip=new RectangleGeometry(new Rect(0,0,Math.Max(1,width-2),PillHeight-2),PillHeight/2-1,PillHeight/2-1);
        brand.Visibility=width<112 ? Visibility.Collapsed : Visibility.Visible;
        // Very compact short variants need room for the state and glyph, not a clipped brand.
        iconSlot.Width=width<112?12:16.5;
        row.Margin=new Thickness(width<112?4:15,0,width<112?4:15,0);
    }

    private void ResetEntrance()
    {
        pill.BeginAnimation(OpacityProperty, null);
        row.BeginAnimation(OpacityProperty, null);
        pillScale.BeginAnimation(ScaleTransform.ScaleXProperty, null);
        pillScale.BeginAnimation(ScaleTransform.ScaleYProperty, null);
        pill.Opacity = 1;
        row.Opacity = returningVisual ? 0 : 1;
        pillScale.ScaleX = pillScale.ScaleY = 1;
    }

    internal void Layout(double width,bool animated,bool playEntrance=true)
    {
        if(Math.Abs(currentWidth-width)>.001)Resize(width);
        this.animated=animated;
        if(!shown)
        {
            shown=true;lastTick=clock.Elapsed.TotalSeconds;Paint();
            if(animated&&playEntrance&&!returningVisual)
            {
                // Keep perimeter 1:1 with the condensed incoming silk shell while illuminating inner status.
                pillScale.BeginAnimation(ScaleTransform.ScaleXProperty, null);
                pillScale.BeginAnimation(ScaleTransform.ScaleYProperty, null);
                pillScale.ScaleX = pillScale.ScaleY = 1;
                var ease = new CubicEase { EasingMode = EasingMode.EaseOut };
                pill.BeginAnimation(OpacityProperty, new DoubleAnimation(0, 1, new Duration(TimeSpan.FromMilliseconds(200))) { EasingFunction = ease });
                row.BeginAnimation(OpacityProperty, new DoubleAnimation(0, 1, new Duration(TimeSpan.FromMilliseconds(240))) { BeginTime = TimeSpan.FromMilliseconds(50), EasingFunction = ease });
            }
            else ResetEntrance();
        }
        else if(!animated||returningVisual) ResetEntrance();
        UpdateTimer();
    }

    // The last business owner is already retired. Keep only neutral glass for the
    // bounded handoff to the first actual ribbon frame; no status/glyph or active clock.
    internal void RetireVisual(){returningVisual=true;timer.Stop();row.Opacity=0;ResetEntrance();Paint();}
    internal void Hide(){shown=false;timer.Stop();returningVisual=false;row.Opacity=1;ResetEntrance();}
    private void UpdateTimer()
    {
        bool active=shown&&!returningVisual&&animated&&(toBlend!=1||Math.Abs(pauseBlend-toBlend)>.0001);
        if(active&&!timer.IsEnabled){lastTick=clock.Elapsed.TotalSeconds;timer.Start();}
        else if(!active&&timer.IsEnabled)timer.Stop();
    }

    private void TickVisual()
    {
        if(!shown||!animated||returningVisual){timer.Stop();return;}
        var now=clock.Elapsed.TotalSeconds;var old=pauseBlend;
        var u=Clamp((now-transitionAt)/(toBlend==1?PauseSeconds:ResumeSeconds));
        pauseBlend=Mix(fromBlend,toBlend,Ease(u));
        // Integrate motion velocity to/from zero. No phase reset on pause/resume or reversal.
        motionClock+=Math.Max(0,Math.Min(.12,now-lastTick))*(1-(old+pauseBlend)/2);
        lastTick=now;Paint();
        if(u>=1){pauseBlend=toBlend;if(paused){timer.Stop();} }
    }

    private void Paint()
    {
        var p=returningVisual?0:Clamp(pauseBlend);var mt=motionClock;
        const int floorTop = TextureHeight - SmokeHeight;

        double farOff = mt / 43.0;
        double nearOff = mt / 19.0;
        double nearBOff = mt / 29.0;
        double buoyNear = Math.Sin(mt / 9.5 * Math.PI * 2.0) * 0.55;
        double buoyNearB = Math.Sin(mt / 12.5 * Math.PI * 2.0) * 0.45;
        double breathNear = Mix(0.46, 1.0, 0.5 + 0.5 * Math.Sin(mt / 11.0 * Math.PI * 2.0));
        double breathNearB = Mix(0.46, 1.0, 0.5 + 0.5 * Math.Sin((mt + 5.5) / 11.0 * Math.PI * 2.0));
        double rimPulse = 0.90 + 0.10 * Math.Sin(mt * 1.3);

        // V2 1:1 IndSmoke palette (orb = moonlit cool silver obsidian, inverse = layered gray storm clouds).
        double farR = inverse ? Mix(104, 124, p * 0.5) : Mix(216, 184, p * 0.45);
        double farG = inverse ? Mix(111, 128, p * 0.5) : Mix(230, 190, p * 0.45);
        double farB = inverse ? Mix(123, 134, p * 0.5) : Mix(248, 200, p * 0.45);

        double nearR = inverse ? Mix(52, 88, p * 0.5) : Mix(242, 192, p * 0.45);
        double nearG = inverse ? Mix(58, 92, p * 0.5) : Mix(248, 198, p * 0.45);
        double nearB = inverse ? Mix(68, 98, p * 0.5) : Mix(255, 206, p * 0.45);

        double rimR = inverse ? Mix(135, 145, p * 0.4) : Mix(226, 184, p * 0.45);
        double rimG = inverse ? Mix(143, 149, p * 0.4) : Mix(238, 192, p * 0.45);
        double rimB = inverse ? Mix(155, 156, p * 0.4) : Mix(252, 204, p * 0.45);

        double farOpBase = inverse ? Mix(0.24, 0.14, p) : Mix(0.36, 0.20, p);
        double nearOpBase = (inverse ? Mix(0.34, 0.19, p) : Mix(0.26, 0.14, p)) * breathNear;
        double nearBOpBase = (inverse ? Mix(0.28, 0.16, p) : Mix(0.22, 0.12, p)) * breathNearB;
        double rimOpBase = (inverse ? Mix(0.20, 0.11, p) : Mix(0.28, 0.16, p)) * rimPulse;

        for(int iy=0;iy<TextureHeight;iy++)
        {
            double sy = (iy + 0.5) / TextureHeight;
            double a = inverse ? Mix(252, 246, sy) / 255.0 : (0.972 - 0.034 * sy);
            double baseR = inverse ? Mix(255, 235, sy) : Mix(11, 14, sy);
            double baseG = inverse ? Mix(255, 239, sy) : Mix(13, 17, sy);
            double baseB = inverse ? Mix(255, 245, sy) : Mix(16, 22, sy);

            int fyInt = iy - floorTop;
            double rimDy = Math.Max(0.0, (TextureHeight - 0.5 - iy) / 6.2);

            for(int ix=0;ix<TextureWidth;ix++)
            {
                double vr = baseR, vg = baseG, vb = baseB;
                if(!returningVisual && fyInt >= 0)
                {
                    double lat = LateralMask[ix];
                    if(lat > 0.001)
                    {
                        double ux = (ix + 0.5) / TextureWidth;
                        double rx = (ux - 0.5) * 2.0;
                        double dist = Math.Sqrt(rx * rx + rimDy * rimDy);
                        double rimFall = dist < 0.38 ? Mix(0.72, 0.30, dist / 0.38)
                            : (dist < 0.75 ? Mix(0.30, 0.08, (dist - 0.38) / 0.37)
                            : (dist < 1.00 ? Mix(0.08, 0.00, (dist - 0.75) / 0.25) : 0.0));
                        double ra = rimFall * rimOpBase * lat;

                        double fSample = SampleMask(FarMask, (ix + 0.5) / 224.0 + farOff, fyInt);
                        double nSample = SampleMask(NearMask, (ix + 0.5) / 154.0 + nearOff, fyInt + buoyNear);
                        double nbSample = SampleMask(NearBMask, (ix + 0.5) / 188.0 + nearBOff, fyInt + buoyNearB);

                        double aFar = Clamp(fSample * farOpBase * lat);
                        double aNear = Clamp(nSample * nearOpBase * lat);
                        double aNearB = Clamp(nbSample * nearBOpBase * lat);

                        vr = Mix(vr, rimR, ra); vg = Mix(vg, rimG, ra); vb = Mix(vb, rimB, ra);
                        vr = Mix(vr, farR, aFar); vg = Mix(vg, farG, aFar); vb = Mix(vb, farB, aFar);
                        vr = Mix(vr, nearR, aNear); vg = Mix(vg, nearG, aNear); vb = Mix(vb, nearB, aNear);
                        vr = Mix(vr, nearR, aNearB); vg = Mix(vg, nearG, aNearB); vb = Mix(vb, nearB, aNearB);
                    }
                }
                int i=(iy*TextureWidth+ix)*4;
                pixels[i]=Byte(vb*a);
                pixels[i+1]=Byte(vg*a);
                pixels[i+2]=Byte(vr*a);
                pixels[i+3]=Byte(255*a);
            }
        }
        texture.WritePixels(new Int32Rect(0,0,TextureWidth,TextureHeight),pixels,TextureWidth*4,0);
        shadow.Color = returningVisual ? Color.FromRgb(169,180,196)
            : inverse ? Color.FromRgb(Byte(Mix(140,148,p)),Byte(Mix(152,152,p)),Byte(Mix(168,158,p)))
            : Color.FromRgb(Byte(Mix(176,144,p)),Byte(Mix(198,150,p)),Byte(Mix(228,158,p)));
        double breath = animated && !returningVisual ? Mix(0.78 + 0.22 * (0.5 + 0.5 * Math.Sin(mt * 2.2)), 1.0, p) : 1.0;
        runIcon.Opacity=(1-Smooth(p/.55))*breath;pauseIcon.Opacity=Smooth((p-.43)/.57);
        runText.Opacity=1-Smooth(p/.53);pauseText.Opacity=Smooth((p-.46)/.54);
    }
}
