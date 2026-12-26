// One Host instruction per JSON line, and the one-line answer to it.
using System.Globalization;
using System.Text.Json;
using System.Text.Json.Serialization;
using Point = System.Windows.Point;

namespace DeepSeek.Cua.Animations;

/// <summary>Pointer input in the target window's physical pixels: a move when <c>Count</c> is 0, otherwise
/// <c>Count</c> presses held for <c>Hold</c> ms, or a press dragged to <c>Destination</c> over <c>Duration</c> ms.</summary>
internal readonly record struct Cue(double X, double Y, int Count = 0, int Hold = 0, Point? Destination = null,
                                    int Duration = 0);

/// <summary>One JSON line from the Host. <c>configure</c> carries <c>ReducedMotion</c> and optional <c>DefaultHint</c>;
/// <c>point</c> carries <c>Owner</c>, <c>Window</c>, <c>Cue</c> and <c>TimeoutMs</c>; <c>settle</c> carries
/// <c>Owner</c> and <c>Window</c>; <c>hint</c> carries <c>Owner</c>, optional <c>HintText</c> and optional
/// <c>Paused</c>; <c>clear</c> carries <c>Owner</c>. <c>watch</c> requires <c>Watch</c>, <c>Owner</c> and
/// <c>Window</c>, with an optional <c>Document</c> for a transient. <c>unwatch</c> requires only <c>Watch</c> besides
/// the ID and method.</summary>
internal sealed record Instruction(long Id, string Method, string Owner = "", nint Window = 0, Cue Cue = default,
                                   int TimeoutMs = 0, bool ReducedMotion = false, long Watch = 0, nint? Document = null,
                                   string? HintText = null, string? HintShortText = null, string? DefaultHint = null,
                                   string? DefaultShortHint = null, bool Paused = false, int DeferHintMs = 0, uint? TargetPid = null, long? DeferRevision = null, string? Appearance = null, bool ReturnVisual = false, long? ReturnRevision = null)
{
    private static readonly JsonSerializerOptions Json = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        AllowOutOfOrderMetadataProperties = true,
    };

    [JsonPolymorphic(TypeDiscriminatorPropertyName = "method")]
    [JsonDerivedType(typeof(ConfigureRequest), "configure")]
    [JsonDerivedType(typeof(PointRequest), "point")]
    [JsonDerivedType(typeof(SettleRequest), "settle")]
    [JsonDerivedType(typeof(HintRequest), "hint")]
    [JsonDerivedType(typeof(ClearRequest), "clear")]
    [JsonDerivedType(typeof(ShowHintRequest), "show-hint")]
    [JsonDerivedType(typeof(ClearWindowRequest), "clear-window")]
    [JsonDerivedType(typeof(HideReturnRequest), "hide-return")]
    [JsonDerivedType(typeof(WatchRequest), "watch")]
    [JsonDerivedType(typeof(UnwatchRequest), "unwatch")]
    private record Request
    {
        public long? Id { get; init; }
        public string? Owner { get; init; }
    }

    private sealed record ConfigureRequest(bool? ReducedMotion, string? DefaultHint, string? DefaultShortHint, string? Appearance) : Request;
    private sealed record WatchRequest(string? Window, long? Watch, string? Document) : Request;
    private sealed record UnwatchRequest(long? Watch) : Request;
    private sealed record ClearRequest(bool? ReturnVisual) : Request;
    private sealed record HideReturnRequest(string? Window, uint? Pid, long? ReturnRevision) : Request;
    private sealed record HintRequest(string? Text, string? ShortText, bool? Paused) : Request;
    private sealed record SettleRequest(string? Window, int? DeferHintMs = null) : Request;
    private sealed record ShowHintRequest(string? Window, uint? Pid, long? DeferRevision) : Request;
    private sealed record ClearWindowRequest(string? Window, uint? Pid) : Request;
    private sealed record PointRequest(string? Window, int? TimeoutMs, Pointer? Pointer) : Request;
    private sealed record Pointer(double? X, double? Y, Gesture? Gesture);

    [JsonPolymorphic(TypeDiscriminatorPropertyName = "kind")]
    [JsonDerivedType(typeof(Move), "move")]
    [JsonDerivedType(typeof(Click), "click")]
    [JsonDerivedType(typeof(Drag), "drag")]
    private record Gesture;
    private sealed record Move : Gesture;
    private sealed record Click(int? Count, int? HoldMs) : Gesture;
    private sealed record Drag(double? ToX, double? ToY, int? DurationMs) : Gesture;

    private sealed record RequestId(long? Id);

    /// <summary>Reads one line and preserves the integer id of a refused instruction for its error reply.</summary>
    internal static Instruction? Parse(string line, out long? id)
    {
        id = null;
        Request? request;
        try { request = JsonSerializer.Deserialize<Request>(line, Json); }
        catch (JsonException)
        {
            try { id = JsonSerializer.Deserialize<RequestId>(line, Json)?.Id; }
            catch (JsonException) { return null; } // Malformed JSON or an invalid id has no recipient.
            return null;
        }
        id = request?.Id;
        if (id is not long value) return null;
        if (request is ConfigureRequest configure)
            return configure.ReducedMotion is bool reducedMotion
                ? new(value, "configure", ReducedMotion: reducedMotion, DefaultHint: configure.DefaultHint,
                      DefaultShortHint: configure.DefaultShortHint, Appearance: configure.Appearance)
                : null;
        if (request is UnwatchRequest { Watch: long remove and > 0 }) return new(value, "unwatch", Watch: remove);
        if (request?.Owner is not { } owner) return null;
        return request switch
        {
            PointRequest point when Handle(point.Window) is { } window && point.TimeoutMs is int timeout and > 0
                && ReadCue(point.Pointer) is { } cue => new(value, "point", owner, window, cue, timeout),
            SettleRequest settle when Handle(settle.Window) is { } window => new(value, "settle", owner, window,
                DeferHintMs: Math.Max(0, Math.Min(3500, settle.DeferHintMs ?? 0))),
            ShowHintRequest show when Handle(show.Window) is { } window && show.Pid is uint pid and > 0 && show.DeferRevision is long def and > 0 =>
                new(value, "show-hint", owner, window, TargetPid: pid, DeferRevision: def),
            ClearWindowRequest clear when Handle(clear.Window) is { } window && clear.Pid != 0 =>
                new(value, "clear-window", owner, window, TargetPid: clear.Pid),
            WatchRequest { Watch: long key and > 0 } sub when Handle(sub.Window) is { } window
                && (sub.Document == null || Handle(sub.Document) != null) =>
                new(value, "watch", owner, window, Watch: key, Document: Handle(sub.Document)),
            HintRequest hint => new(value, "hint", owner, HintText: hint.Text, HintShortText: hint.ShortText,
                                    Paused: hint.Paused ?? false),
            ClearRequest clear => new(value, "clear", owner, ReturnVisual: clear.ReturnVisual == true),
            HideReturnRequest hide when Handle(hide.Window) is { } window && window > 0 && hide.Pid is uint pid and > 0
                && hide.ReturnRevision is long rev and > 0 => new(value, "hide-return", owner, window, TargetPid: pid, ReturnRevision: rev),
            _ => null,
        };
    }

    /// <summary>The answer line to instruction <paramref name="id"/>; <paramref name="error"/> reports a refused instruction.</summary>
    internal static string Answer(long id, string? error = null) =>
        error is null ? JsonSerializer.Serialize(new { id }) : JsonSerializer.Serialize(new { id, error });

    private static nint? Handle(string? window) =>
        long.TryParse(window, NumberStyles.Integer, CultureInfo.InvariantCulture, out var handle)
            && handle == (nint)handle ? (nint)handle : null;

    private static Cue? ReadCue(Pointer? pointer)
    {
        if (pointer is not { X: double x, Y: double y } || !Finite(x) || !Finite(y)) return null;
        return pointer.Gesture switch
        {
            Move => new Cue(x, y),
            Click { Count: int count and > 0, HoldMs: int hold and >= 0 } => new Cue(x, y, count, hold),
            Drag { ToX: double toX, ToY: double toY, DurationMs: int duration and >= 0 } when Finite(toX) && Finite(toY)
                => new Cue(x, y, 1, 0, new Point(toX, toY), duration),
            _ => null,
        };
    }

    private static bool Finite(double value) => value is >= double.MinValue and <= double.MaxValue;
}
