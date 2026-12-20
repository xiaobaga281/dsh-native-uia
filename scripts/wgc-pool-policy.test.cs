// Policy test compiled INTO a temporary copy of WgcTool using an alternate entry point.
// Never calls WGC, Win32 window enumeration, screen capture, or any input API.
using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
using Windows.Graphics;
using Windows.Graphics.Imaging;
using System.Threading;
partial class WgcTool {
  static int n;
  static void Check(bool ok, string why) { if (!ok) throw new Exception(why); n++; }
  static WarmSession Insert(long hwnd, string lease, int width, int height) {
    Check(RoomForNew(width, height), "slot reservation failed");
    var w = new WarmSession { Hwnd = hwnd, Lease = lease, Generation = Guid.NewGuid().ToString("N"),
      Size = new SizeInt32 { Width = width, Height = height }, LastUsedTicks = Stopwatch.GetTimestamp() };
    s_warm = w; ReturnWarmSlot(); return w;
  }
  public static int RunPoolTests() {
    Environment.SetEnvironmentVariable("DSH_NATIVE_UIA_WGC_SESSION", null);
    var a = Insert(10, "a", 640, 480); var b = Insert(20, "b", 640, 480);
    // Test the exact production QPC attempt bookkeeping without constructing WGC capture items.
    TryAdmission firstAttempt, resumed, independent;
    long admit = 10 * TimeSpan.TicksPerSecond;
    Check(ContinueTryAttempt(a, "A", "", "hash|960", admit, 250, out firstAttempt), "first attempt stores fixed admission");
    Check(!ContinueTryAttempt(a, "A", "", "hash|960", admit+1000, 250, out resumed), "cannot resume first no-proof attempt without generation");
    Check(ContinueTryAttempt(b, "B", "", "image|640", admit+5000, 200, out independent), "A pending does not replace B's independent slot");
    Check(independent.At100ns == admit+5000 && independent.Deadline100ns == admit+5000+200*TimeSpan.TicksPerMillisecond,
      "other slot has its own admission and bound");
    Check(!ContinueTryAttempt(a, "A", b.Generation, "hash|960", admit+6000, 250, out resumed), "wrong generation rejected");
    Check(!ContinueTryAttempt(a, "A", a.Generation, "image|640", admit+6000, 250, out resumed), "mode and shape cannot mutate a pending attempt");
    Check(ContinueTryAttempt(a, "A", a.Generation, "hash|960", admit+6000, 10, out resumed) &&
      resumed == firstAttempt && resumed.At100ns == admit && resumed.Deadline100ns == admit+250*TimeSpan.TicksPerMillisecond,
      "valid retry preserves first admission and deadline without resetting clocks");
    a.CapturedAt100ns = admit-100;
    Check(FreshThreshold(a, false, resumed.At100ns)==admit && FreshThreshold(a,true,resumed.At100ns)==admit-100,
      "fresh first evidence uses attempt time; later proof obeys the last captured timestamp");
    string pending = TryPending(a.Hwnd, a.Lease, firstAttempt, a.Generation);
    Check(pending.Contains("\"fresh\":false") && !pending.Contains("\"hash\":") && !pending.Contains("\"sequence\":")
      && !pending.Contains("pngBase64") && pending.Contains(a.Generation), "pending is a continuity ticket, never frame evidence");
    var legacy = Insert(10, null, 640, 480);
    legacy.LatestHash = "not-fresh";
    SelectWarmSlot(10, "a"); Check(s_warm == a && s_parked.Count == 2, "lease isolation"); ReturnWarmSlot();
    Check(legacy.RequireNewFrame && legacy.LatestHash == null, "interleaved legacy bitmap/hash not reusable");
    SelectWarmSlot(10, null); Check(s_warm == legacy, "legacy/strict partition"); ReturnWarmSlot();
    SelectWarmSlot(20, "a"); Check(s_warm == a && s_warm.Hwnd != 20, "no silent old-lease HWND rebind"); ReturnWarmSlot();
    SelectWarmSlot(10, "unknown"); Check(s_warm == null, "unknown lease"); ReturnWarmSlot();
    a.LastUsedTicks = Stopwatch.GetTimestamp() - Stopwatch.Frequency;
    legacy.LastUsedTicks = Stopwatch.GetTimestamp() - Stopwatch.Frequency;
    var tiny = Insert(40, null, 40, 40); var c = Insert(30, "c", 64, 64);
    Check(legacy.Disposed && !a.Disposed && !b.Disposed && !tiny.Disposed && s_parked.Count == 4, "one LRU legacy victim only");
    SelectWarmSlot(20, "b"); Check(!RoomForNew(16, 16) && s_warm == b, "active session never evicted"); ReturnWarmSlot();
    var e = Insert(50, "e", 30, 30);
    Check(tiny.Disposed && !e.Disposed && !RoomForNew(10, 10) && s_parked.Count == 4, "full leased pool denies without eviction");
    Check(!DropStrictLease("wrong") && DropStrictLease("a") && a.Disposed && !b.Disposed, "targeted drop only");
    var d = Insert(60, null, 100, 100);
    Check(!RoomForNew(100000,100000) && !d.Disposed, "unreasonable native pixels rejected without eviction");
    Check(!RoomForNew(4096,4096) && !d.Disposed, "pinned aggregate over budget; no speculative eviction");
    Check(DropStrictLease("e") && DropStrictLease("c") && DropStrictLease("b"), "drain leases");
    var large = Insert(70, "big", 4096, 4096);
    Check(d.Disposed && s_parked.Count == 1 && !RoomForNew(1,1), "aggregate native-pixel cap");
    large.LastUsedTicks = Stopwatch.GetTimestamp() - IdleTicks - 1;
    ReapParkedLocked(Stopwatch.GetTimestamp()); Check(large.Disposed && s_parked.Count == 0, "idle TTL frees lease and wait handle");
    var closed = Insert(10, "closed", 2, 2); closed.Closed = true;
    ReapParkedLocked(Stopwatch.GetTimestamp()); Check(closed.Disposed, "closed parked slot reclaimed");
    var live = Insert(80, "live", 10,10);
    ResetDeviceIfLost(new Exception("not graphics loss")); Check(!live.Disposed, "unrelated exception retained other slots");
    ResetDeviceIfLost(new COMException("device removed", unchecked((int)0x887A0005))); Check(live.Disposed && s_parked.Count == 0, "device loss invalidates all slots");
    var invalid = Insert(100, "no-rebind", 10,10);
    var first = new CaptureIdentity { Hwnd = new IntPtr(100), Process = 42, Thread = 71, Dpi = 96, ProcessStarted = 2, ClassAtom = 11 };
    var other = first; other.ProcessStarted++;
    Check(!SameCaptureIdentity(first, other), "process generation mismatch");
    other = first; other.Dpi++; Check(!SameCaptureIdentity(first, other), "DPI mismatch");
    other = first; other.Bounds.Right++; Check(!SameCaptureIdentity(first, other), "native resize mismatch");
    var bitmapSlot = Insert(110, null, 16, 16);
    var dummy = new SoftwareBitmap(BitmapPixelFormat.Bgra8, 16, 16);
    bitmapSlot.LatestSb = dummy;
    invalid.LastUsedTicks = bitmapSlot.LastUsedTicks = Stopwatch.GetTimestamp() - IdleTicks - 1;
    // A real WinRT allocation containing only blank synthetic pixels; no WGC capture item.
    var apartment = ApartmentState.Unknown;
    using (var observed = new ManualResetEventSlim()) {
      using (var sampleTimer = new Timer(delegate {
        apartment = Thread.CurrentThread.GetApartmentState(); observed.Set();
      }, null, 1, Timeout.Infinite)) {
        Check(observed.Wait(1500) && apartment == ApartmentState.MTA, "native fixture runtime Timer is MTA");
      }
    }
    EnsureIdleTimer(); var wait = Stopwatch.StartNew();
    bool reaped = false;
    while (wait.ElapsedMilliseconds < 3500) {
      lock (s_sessionLock) { reaped = invalid.Disposed; }
      if (reaped) break;
      System.Threading.Thread.Sleep(30);
    }
    Check(reaped, "actual maintenance timer reaps with no commands in flight");
    bool closedBitmap = false;
    try { using (var pixelBuffer = dummy.LockBuffer(BitmapBufferAccessMode.Read)) {} }
    catch (Exception ex) { closedBitmap = ex is ObjectDisposedException || unchecked((uint)ex.HResult) == 0x80000013u; }
    Check(bitmapSlot.Disposed && closedBitmap, "idle native timer closed real synthetic WinRT bitmap across MTA threads");
    s_idleTimer.Dispose(); s_idleTimer = null;
    Environment.SetEnvironmentVariable("DSH_NATIVE_UIA_WGC_SESSION","oneshot");
    var one = new WarmSession { Hwnd=999, LastUsedTicks=Stopwatch.GetTimestamp() };
    s_warm = one; ReturnWarmSlot(); Check(one.Disposed && s_parked.Count == 0, "oneshot cannot retain a pool");
    Console.WriteLine("PASS WGC pool: "+n+" headless native policy checks; no desktop or GPU frame captured."); return 0;
  }
}
class WgcPoolPolicyEntry { public static int Main() { return WgcTool.RunPoolTests(); } }
