using System.Text.Json.Serialization;

namespace AppPilot.Helper;

internal sealed record GuardianControl([property: JsonPropertyName("version")] int Version, [property: JsonPropertyName("command")] string Command,
    [property: JsonPropertyName("owner")] string Owner, [property: JsonPropertyName("session")] string Session,
    [property: JsonPropertyName("generation")] long Generation, [property: JsonPropertyName("ownerPid")] int OwnerPid,
    [property: JsonPropertyName("ownerStartUtcTicks")] string OwnerStartUtcTicks, [property: JsonPropertyName("workerPid")] int WorkerPid,
    [property: JsonPropertyName("workerStartUtcTicks")] string WorkerStartUtcTicks, [property: JsonPropertyName("sequence")] long? Sequence = null,
    [property: JsonPropertyName("action")] string? Action = null, [property: JsonPropertyName("frameId")] string? FrameId = null,
    [property: JsonPropertyName("grantSequence")] int? GrantSequence = null, [property: JsonPropertyName("payloadDigest")] string? PayloadDigest = null,
    [property: JsonPropertyName("targetWindowHandle")] string? TargetWindowHandle = null,
    [property: JsonPropertyName("targetProcessId")] int? TargetProcessId = null,
    [property: JsonPropertyName("targetProcessStartUtcTicks")] string? TargetProcessStartUtcTicks = null)
{
    // Only actions that inject tagged SendInput records require a guardian arm/tag. Focus,
    // wait, close and detach are signed host lifecycle operations with no tagged input stream.
    internal static readonly HashSet<string> InjectedActions = new(StringComparer.Ordinal) { "move", "click", "doubleClick", "rightClick", "drag", "scroll", "type", "chord" };
    internal static readonly HashSet<string> LifecycleActions = new(StringComparer.Ordinal) { "focus", "wait", "close", "detach" };
    internal static readonly HashSet<string> InputActions = new(InjectedActions.Concat(LifecycleActions), StringComparer.Ordinal);
    internal static bool RequiresGuardianArm(string action) => InjectedActions.Contains(action);
    internal static GuardianControl Parse(byte[] bytes)
    {
        var c = NativeWire.Read<GuardianControl>(bytes, depth: 4);
        if (c.Version != NativeWire.Version || !NativeWire.SafeSequence(c.Generation) || c.OwnerPid <= 0 || c.WorkerPid <= 0 ||
            !NativeWire.Tick(c.OwnerStartUtcTicks, out _, allowZero: c.Command == "arm") || !NativeWire.Tick(c.WorkerStartUtcTicks, out _) ||
            !NativeWire.Hex(c.Owner, 64) || c.Session.Length is < 1 or > 128) throw new InvalidDataException();
        bool armed = c.Sequence is long seq && NativeWire.SafeSequence(seq) && c.Action is not null && RequiresGuardianArm(c.Action) &&
            c.FrameId is { Length: > 0 and <= 256 } && c.GrantSequence is > 0 && c.PayloadDigest is not null && NativeWire.Hex(c.PayloadDigest, 64);
        bool empty = c.Sequence is null && c.Action is null && c.FrameId is null && c.GrantSequence is null && c.PayloadDigest is null &&
            c.TargetWindowHandle is null && c.TargetProcessId is null && c.TargetProcessStartUtcTicks is null;
        bool shieldArm = c.Command == "shield-arm" && c.Sequence is null && c.Action is null && c.FrameId is null && c.GrantSequence is null && c.PayloadDigest is null &&
            c.TargetWindowHandle is { Length: > 0 and <= 20 } && ulong.TryParse(c.TargetWindowHandle, out var h) && h > 0 &&
            c.TargetProcessId is > 0 && c.TargetProcessStartUtcTicks is not null && NativeWire.Tick(c.TargetProcessStartUtcTicks, out _);
        if (!(c.Command == "arm-sequence" ? armed : shieldArm ? true : (c.Command is "arm" or "heartbeat" or "stop" or "shield-disarm") && empty)) throw new InvalidDataException();
        return c;
    }
    internal bool Matches(GuardianControl pinned) => Owner == pinned.Owner && Session == pinned.Session && Generation == pinned.Generation &&
        OwnerPid == pinned.OwnerPid && WorkerPid == pinned.WorkerPid && OwnerStartUtcTicks == pinned.OwnerStartUtcTicks && WorkerStartUtcTicks == pinned.WorkerStartUtcTicks;
}
internal sealed record GuardianReply([property: JsonPropertyName("version")] int Version, [property: JsonPropertyName("status")] string Status,
    [property: JsonPropertyName("code")] string Code, [property: JsonPropertyName("owner")] string Owner,
    [property: JsonPropertyName("session")] string Session, [property: JsonPropertyName("generation")] long Generation,
    [property: JsonPropertyName("tag")] string? Tag = null, [property: JsonPropertyName("held")] int? Held = null,
    [property: JsonPropertyName("consumedSequence")] long? ConsumedSequence = null, [property: JsonPropertyName("action")] string? Action = null,
    [property: JsonPropertyName("frameId")] string? FrameId = null, [property: JsonPropertyName("grantSequence")] int? GrantSequence = null,
    [property: JsonPropertyName("payloadDigest")] string? PayloadDigest = null, [property: JsonPropertyName("guardianPid")] int? GuardianPid = null,
    [property: JsonPropertyName("guardianStartUtcTicks")] string? GuardianStartUtcTicks = null,
    [property: JsonPropertyName("ownerStartUtcTicks")] string? OwnerStartUtcTicks = null,
    [property: JsonPropertyName("workerStartUtcTicks")] string? WorkerStartUtcTicks = null);
