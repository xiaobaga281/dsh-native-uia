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
// Pre-baked 1:1 IndSmoke tile sheets are composited on the GPU via TranslateTransform at 60 fps
// (zero per-frame CPU pixel loops, zero WritePixels, shadow color updated only on change).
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

    private const int SmokeWidth = 256, SmokeHeight = 20;
    private const double FarTileW = 224, NearTileW = 154, NearBTileW = 188;

    private readonly record struct MistPalette(
        Color Far, Color Near, Color Rim,
        double FarOp, double NearOp, double NearBOp, double RimOp);

    private readonly record struct MistBrushSet(
        ImageBrush Far, ImageBrush Near, ImageBrush NearB, RadialGradientBrush Rim, MistPalette Palette);

    private static readonly double[] FarMask = BakeSmoke(SmokeWidth, SmokeHeight, 7309u, 4.0, 2.0, 4, 0.26, 0.30, 0.20, 0.12, 1.9, 0.14, 1.15, 1.00, 1.80, 0.16);
    private static readonly double[] NearMask = BakeSmoke(SmokeWidth, SmokeHeight, 4421u, 6.0, 2.6, 4, 0.34, 0.38, 0.30, 0.32, 1.7, 0.22, 1.22, 1.00, 1.90, 0.06);
    private static readonly double[] NearBMask = BakeSmoke(SmokeWidth, SmokeHeight, 9157u, 5.0, 2.4, 4, 0.32, 0.36, 0.26, 0.28, 1.7, 0.20, 1.20, 1.00, 1.88, 0.06);

    private static readonly MistBrushSet DarkRunBrushes = BuildBrushSet(new(
        Tint(216, 230, 248), Tint(242, 248, 255), Tint(226, 238, 252), 0.36, 0.26, 0.22, 0.28));
    private static readonly MistBrushSet DarkPausedBrushes = BuildBrushSet(new(
        Tint(202, 212, 226), Tint(220, 226, 233), Tint(207, 214, 224), 0.20, 0.14, 0.12, 0.16));
    private static readonly MistBrushSet PaperRunBrushes = BuildBrushSet(new(
        Tint(104, 111, 123), Tint(52, 58, 68), Tint(135, 143, 155), 0.24, 0.34, 0.28, 0.20));
    private static readonly MistBrushSet PaperPausedBrushes = BuildBrushSet(new(
        Tint(114, 120, 129), Tint(70, 75, 83), Tint(140, 146, 155), 0.14, 0.19, 0.16, 0.11));

    private static readonly Brush DarkGlassBrush = Freeze(new LinearGradientBrush(
        new GradientStopCollection
        {
            new(Tint(11, 13, 16, 248), 0.0),
            new(Tint(14, 17, 22, 239), 1.0),
        }, new Point(0.5, 0.0), new Point(0.5, 1.0)));
    private static readonly Brush PaperGlassBrush = Freeze(new LinearGradientBrush(
        new GradientStopCollection
        {
            new(Tint(255, 255, 255, 252), 0.0),
            new(Tint(235, 239, 245, 246), 1.0),
        }, new Point(0.5, 0.0), new Point(0.5, 1.0)));
    private static readonly Brush LateralFeatherBrush = Freeze(new LinearGradientBrush(
        new GradientStopCollection
        {
            new(Tint(0, 0, 0, 0), 0.00),
            new(Tint(0, 0, 0, 28), 0.06),
            new(Tint(0, 0, 0, 132), 0.14),
            new(Tint(0, 0, 0, 255), 0.24),
            new(Tint(0, 0, 0, 255), 0.76),
            new(Tint(0, 0, 0, 132), 0.86),
            new(Tint(0, 0, 0, 28), 0.94),
            new(Tint(0, 0, 0, 0), 1.00),
        }, new Point(0.0, 0.5), new Point(1.0, 0.5)));

    private readonly Border pill, glassBg;
    private readonly Grid body, row, iconSlot, mistFloor, runMistGroup, pauseMistGroup;
    private readonly Border runRim, runFar, runNear, runNearB;
    private readonly Border pauseRim, pauseFar, pauseNear, pauseNearB;
    private readonly TranslateTransform farShift = new(), nearShift = new(), nearBShift = new();
    private readonly ScaleTransform pillScale = new(1, 1);
    private readonly TranslateTransform pillOffset = new();
    private readonly ScaleTransform runIconScale = new(1, 1), pauseIconScale = new(1, 1);
    private readonly TextBlock brand, runText, pauseText;
    private readonly Path runIcon, pauseIcon;
    private readonly DropShadowEffect shadow;
    private Color lastShadowColor = Color.FromRgb(176, 198, 228);
    private int shadowColorWrites;
    private readonly DispatcherTimer timer = new(DispatcherPriority.Render);
    private readonly Stopwatch clock = Stopwatch.StartNew();
    private bool shown, animated, paused, inverse;
    private bool returningVisual, crossFading;
    private double pauseBlend, fromBlend, toBlend, transitionAt, lastTick, motionClock;
    private double transitionProgress = 1;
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

    private static BitmapSource BuildMistBitmap(double[] mask, Color rgb)
    {
        var px = new byte[SmokeWidth * SmokeHeight * 4];
        for (int i = 0; i < mask.Length; i++)
        {
            double a = Clamp(mask[i]);
            int k = i * 4;
            px[k] = Byte(rgb.B * a);
            px[k + 1] = Byte(rgb.G * a);
            px[k + 2] = Byte(rgb.R * a);
            px[k + 3] = Byte(255.0 * a);
        }
        var bmp = BitmapSource.Create(SmokeWidth, SmokeHeight, 96, 96, PixelFormats.Pbgra32, null, px, SmokeWidth * 4);
        bmp.Freeze();
        return bmp;
    }

    private static ImageBrush BuildTileBrush(double[] mask, Color rgb, double tileW, double tileH)
    {
        var brush = new ImageBrush(BuildMistBitmap(mask, rgb))
        {
            TileMode = TileMode.Tile,
            Stretch = Stretch.Fill,
            ViewportUnits = BrushMappingMode.Absolute,
            Viewport = new Rect(0, 0, tileW, tileH),
            AlignmentX = AlignmentX.Left,
            AlignmentY = AlignmentY.Top,
        };
        return Freeze(brush);
    }

    private static RadialGradientBrush BuildRimBrush(Color rgb)
    {
        var brush = new RadialGradientBrush(new GradientStopCollection
        {
            new(Tint(rgb.R, rgb.G, rgb.B, Byte(255 * 0.72)), 0.00),
            new(Tint(rgb.R, rgb.G, rgb.B, Byte(255 * 0.30)), 0.38),
            new(Tint(rgb.R, rgb.G, rgb.B, Byte(255 * 0.08)), 0.75),
            new(Tint(rgb.R, rgb.G, rgb.B, 0), 1.00),
        })
        {
            Center = new Point(0.5, 1.0),
            GradientOrigin = new Point(0.5, 1.0),
            RadiusX = 0.5,
            RadiusY = 6.2 / SmokeHeight,
        };
        return Freeze(brush);
    }

    private static MistBrushSet BuildBrushSet(MistPalette p) => new(
        BuildTileBrush(FarMask, p.Far, FarTileW, SmokeHeight),
        BuildTileBrush(NearMask, p.Near, NearTileW, SmokeHeight),
        BuildTileBrush(NearBMask, p.Near, NearBTileW, SmokeHeight),
        BuildRimBrush(p.Rim),
        p);

    private static Border MakeTileLayer(double tileW, double extraBottom, TranslateTransform shift)
    {
        var b = new Border
        {
            Width = PillWidth + tileW * 2.0,
            Height = SmokeHeight,
            IsHitTestVisible = false,
            RenderTransform = shift,
        };
        SetLeft(b, 0.0);
        SetBottom(b, -extraBottom);
        return b;
    }

    private static Grid MakeMistGroup(out Border rim, out Border far, out Border near, out Border nearB,
        TranslateTransform farT, TranslateTransform nearT, TranslateTransform nearBT)
    {
        var g = new Grid { IsHitTestVisible = false, ClipToBounds = true };
        rim = new Border
        {
            Height = SmokeHeight,
            HorizontalAlignment = HorizontalAlignment.Stretch,
            VerticalAlignment = VerticalAlignment.Bottom,
            IsHitTestVisible = false,
        };
        var host = new Canvas { IsHitTestVisible = false, ClipToBounds = true };
        far = MakeTileLayer(FarTileW, 0.0, farT);
        near = MakeTileLayer(NearTileW, 0.6, nearT);
        nearB = MakeTileLayer(NearBTileW, 0.5, nearBT);
        host.Children.Add(far);
        host.Children.Add(near);
        host.Children.Add(nearB);
        g.Children.Add(rim);
        g.Children.Add(host);
        return g;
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
        glassBg = new Border { Background = DarkGlassBrush, IsHitTestVisible = false };
        runMistGroup = MakeMistGroup(out runRim, out runFar, out runNear, out runNearB, farShift, nearShift, nearBShift);
        pauseMistGroup = MakeMistGroup(out pauseRim, out pauseFar, out pauseNear, out pauseNearB, farShift, nearShift, nearBShift);
        mistFloor = new Grid
        {
            Height = SmokeHeight,
            HorizontalAlignment = HorizontalAlignment.Stretch,
            VerticalAlignment = VerticalAlignment.Bottom,
            ClipToBounds = true,
            OpacityMask = LateralFeatherBrush,
            IsHitTestVisible = false,
        };
        RenderOptions.SetBitmapScalingMode(mistFloor, BitmapScalingMode.HighQuality);
        mistFloor.Children.Add(runMistGroup);
        mistFloor.Children.Add(pauseMistGroup);
        ApplyMistBrushes(false);
        runIcon = new Path { Width=IconSize,Height=IconSize,Data=Glyph(false),Stretch=Stretch.None,
            Fill=Freeze(new SolidColorBrush(Tint(230,238,248))),HorizontalAlignment=HorizontalAlignment.Left,
            VerticalAlignment=VerticalAlignment.Center,RenderTransform=runIconScale,
            RenderTransformOrigin=new Point(0.5,0.5),IsHitTestVisible=false };
        pauseIcon = new Path { Width=IconSize,Height=IconSize,Data=Glyph(true),Stretch=Stretch.None,
            Fill=Freeze(new SolidColorBrush(Tint(238,245,251,248))),HorizontalAlignment=HorizontalAlignment.Left,
            VerticalAlignment=VerticalAlignment.Center,Opacity=0,RenderTransform=pauseIconScale,
            RenderTransformOrigin=new Point(0.5,0.5),IsHitTestVisible=false };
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
        body.Children.Add(glassBg);body.Children.Add(mistFloor);body.Children.Add(row);
        shadow=new DropShadowEffect { Color=lastShadowColor,Opacity=.20,BlurRadius=9,ShadowDepth=0 };
        var pillTransform=new TransformGroup();
        pillTransform.Children.Add(pillScale);
        pillTransform.Children.Add(pillOffset);
        pill=new Border { Width=PillWidth,Height=PillHeight,CornerRadius=new CornerRadius(PillHeight/2),
            BorderThickness=new Thickness(1),BorderBrush=Freeze(new LinearGradientBrush(Tint(235,242,252,54),Tint(235,242,252,10),90)),
            Child=body,Effect=shadow,RenderTransform=pillTransform,RenderTransformOrigin=new Point(0.5,0.5),IsHitTestVisible=false };
        SetLeft(pill,BoxPadX);SetTop(pill,BoxPadY);Children.Add(pill);
        timer.Interval=TimeSpan.FromMilliseconds(1000.0/60);
        timer.Tick+=(_,_)=> { TickVisual(); };
        SetLabels();Resize(PillWidth);Paint();
    }

    private void ApplyMistBrushes(bool paper)
    {
        var run = paper ? PaperRunBrushes : DarkRunBrushes;
        var pau = paper ? PaperPausedBrushes : DarkPausedBrushes;
        glassBg.Background = paper ? PaperGlassBrush : DarkGlassBrush;
        runRim.Background = run.Rim; runFar.Background = run.Far; runNear.Background = run.Near; runNearB.Background = run.NearB;
        pauseRim.Background = pau.Rim; pauseFar.Background = pau.Far; pauseNear.Background = pau.Near; pauseNearB.Background = pau.NearB;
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
        ApplyMistBrushes(value);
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
            paused=pause;pauseBlend=fromBlend=toBlend=pause?1:0;transitionProgress=1;transitionAt=lastTick=now;initialized=true;
            Paint();UpdateTimer();return NaturalTextWidth;
        }
        if(changed)
        {
            // Read the in-progress blend before retargeting; never hide or rebuild the whole shell.
            paused=pause;fromBlend=pauseBlend;toBlend=pause?1:0;transitionProgress=0;transitionAt=lastTick=now;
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
        pillOffset.BeginAnimation(TranslateTransform.YProperty, null);
        pill.Opacity = 1;
        row.Opacity = returningVisual ? 0 : 1;
        pillScale.ScaleX = pillScale.ScaleY = 1;
        pillOffset.Y = 0;
    }

    internal void Layout(double width,bool animated,bool playEntrance=true)
    {
        if(Math.Abs(currentWidth-width)>.001)Resize(width);
        crossFading=false;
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
                pill.BeginAnimation(OpacityProperty, new DoubleAnimation(0, 1, new Duration(TimeSpan.FromMilliseconds(180))) { EasingFunction = ease });
                pillOffset.BeginAnimation(TranslateTransform.YProperty, new DoubleAnimation(4, 0, new Duration(TimeSpan.FromMilliseconds(180))) { EasingFunction = ease });
                row.BeginAnimation(OpacityProperty, new DoubleAnimation(0, 1, new Duration(TimeSpan.FromMilliseconds(220))) { BeginTime = TimeSpan.FromMilliseconds(40), EasingFunction = ease });
            }
            else ResetEntrance();
        }
        else if(!animated||returningVisual) ResetEntrance();
        else { pillOffset.BeginAnimation(TranslateTransform.YProperty, null); pillOffset.Y = 0; pill.BeginAnimation(OpacityProperty, null); pill.Opacity = 1; }
        UpdateTimer();
    }

    // Smoothly dismisses an outgoing window hint during cross-window relay without resetting the phase.
    internal void SetCrossFadeOut(double alpha)
    {
        if (returningVisual) return;
        crossFading = true;
        timer.Stop();
        pill.BeginAnimation(OpacityProperty, null);
        pillOffset.BeginAnimation(TranslateTransform.YProperty, null);
        double a = Clamp(alpha);
        pill.Opacity = a;
        pillOffset.Y = (1.0 - a) * 4.0;
    }

    // The last business owner is already retired. Keep only neutral glass for the
    // bounded handoff to the first actual ribbon frame; no status/glyph or active clock.
    internal void RetireVisual(){returningVisual=true;crossFading=false;timer.Stop();row.Opacity=0;transitionProgress=1;ResetEntrance();Paint();}
    internal void Hide(){shown=false;crossFading=false;timer.Stop();returningVisual=false;row.Opacity=1;transitionProgress=1;ResetEntrance();}
    private void UpdateTimer()
    {
        bool active=shown&&!returningVisual&&!crossFading&&animated&&(toBlend!=1||Math.Abs(pauseBlend-toBlend)>.0001);
        if(active&&!timer.IsEnabled){lastTick=clock.Elapsed.TotalSeconds;timer.Start();}
        else if(!active&&timer.IsEnabled)timer.Stop();
    }

    private void TickVisual()
    {
        if(!shown||!animated||returningVisual||crossFading){timer.Stop();return;}
        var now=clock.Elapsed.TotalSeconds;var old=pauseBlend;
        var u=Clamp((now-transitionAt)/(toBlend==1?PauseSeconds:ResumeSeconds));
        transitionProgress=u;
        pauseBlend=Mix(fromBlend,toBlend,Ease(u));
        // Integrate motion velocity to/from zero. No phase reset on pause/resume or reversal.
        motionClock+=Math.Max(0,Math.Min(.12,now-lastTick))*(1-(old+pauseBlend)/2);
        lastTick=now;
        if(u>=1){pauseBlend=toBlend;transitionProgress=1;}
        Paint();
        if(u>=1&&paused){timer.Stop();}
    }

    private void Paint()
    {
        var p=returningVisual?0:Clamp(pauseBlend);var mt=motionClock;
        mistFloor.Visibility=returningVisual?Visibility.Collapsed:Visibility.Visible;
        if(!returningVisual)
        {
            double farOff = (mt / 43.0) - Math.Floor(mt / 43.0);
            double nearOff = (mt / 19.0) - Math.Floor(mt / 19.0);
            double nearBOff = (mt / 29.0) - Math.Floor(mt / 29.0);
            double buoyNear = Math.Sin(mt / 9.5 * Math.PI * 2.0) * 0.55;
            double buoyNearB = Math.Sin(mt / 12.5 * Math.PI * 2.0) * 0.45;
            double breathNear = Mix(0.46, 1.0, 0.5 + 0.5 * Math.Sin(mt / 11.0 * Math.PI * 2.0));
            double breathNearB = Mix(0.46, 1.0, 0.5 + 0.5 * Math.Sin((mt + 5.5) / 11.0 * Math.PI * 2.0));
            double rimPulse = 0.90 + 0.10 * Math.Sin(mt * 1.3);

            farShift.X = -farOff * FarTileW;
            nearShift.X = -nearOff * NearTileW;
            nearShift.Y = -buoyNear;
            nearBShift.X = -nearBOff * NearBTileW;
            nearBShift.Y = -buoyNearB;

            var runP = inverse ? PaperRunBrushes.Palette : DarkRunBrushes.Palette;
            var pauP = inverse ? PaperPausedBrushes.Palette : DarkPausedBrushes.Palette;

            runMistGroup.Visibility = p >= 0.999 ? Visibility.Collapsed : Visibility.Visible;
            pauseMistGroup.Visibility = p <= 0.001 ? Visibility.Collapsed : Visibility.Visible;
            runMistGroup.Opacity = 1.0 - p;
            pauseMistGroup.Opacity = p;

            if (runMistGroup.Visibility == Visibility.Visible)
            {
                runFar.Opacity = runP.FarOp;
                runNear.Opacity = runP.NearOp * breathNear;
                runNearB.Opacity = runP.NearBOp * breathNearB;
                runRim.Opacity = runP.RimOp * rimPulse;
            }
            if (pauseMistGroup.Visibility == Visibility.Visible)
            {
                pauseFar.Opacity = pauP.FarOp;
                pauseNear.Opacity = pauP.NearOp * breathNear;
                pauseNearB.Opacity = pauP.NearBOp * breathNearB;
                pauseRim.Opacity = pauP.RimOp * rimPulse;
            }
        }

        Color nextShadow = returningVisual ? Color.FromRgb(169,180,196)
            : inverse ? Color.FromRgb(Byte(Mix(140,148,p)),Byte(Mix(152,152,p)),Byte(Mix(168,158,p)))
            : Color.FromRgb(Byte(Mix(176,144,p)),Byte(Mix(198,150,p)),Byte(Mix(228,158,p)));
        if (nextShadow != lastShadowColor)
        {
            shadow.Color = nextShadow;
            lastShadowColor = nextShadow;
            shadowColorWrites++;
        }

        double breath = animated && !returningVisual ? Mix(0.78 + 0.22 * (0.5 + 0.5 * Math.Sin(mt * 2.2)), 1.0, p) : 1.0;
        runIcon.Opacity=(1-Smooth(p/.55))*breath;pauseIcon.Opacity=Smooth((p-.43)/.57);
        runText.Opacity=1-Smooth(p/.53);pauseText.Opacity=Smooth((p-.46)/.54);

        // Micro-bounce only during active animated transitions; steady/static states remain strictly 1.0.
        if (animated && !returningVisual && transitionProgress > 0.0 && transitionProgress < 1.0)
        {
            double bounce = 1.0 + 0.07 * Math.Sin(transitionProgress * Math.PI) - 0.18 * Math.Pow(1.0 - transitionProgress, 2.0);
            if (toBlend >= 0.5) { pauseIconScale.ScaleX = pauseIconScale.ScaleY = bounce; runIconScale.ScaleX = runIconScale.ScaleY = 1.0; }
            else { runIconScale.ScaleX = runIconScale.ScaleY = bounce; pauseIconScale.ScaleX = pauseIconScale.ScaleY = 1.0; }
        }
        else
        {
            runIconScale.ScaleX = runIconScale.ScaleY = 1.0;
            pauseIconScale.ScaleX = pauseIconScale.ScaleY = 1.0;
        }
    }
}
