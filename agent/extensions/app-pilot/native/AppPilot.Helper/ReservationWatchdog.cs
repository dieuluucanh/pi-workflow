using System.Buffers.Binary;
using System.Diagnostics;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace AppPilot.Helper;

internal sealed record ReservationWatchdogRequest(
    [property: JsonPropertyName("version")] int Version,
    [property: JsonPropertyName("owner")] string Owner,
    [property: JsonPropertyName("sequence")] int Sequence,
    [property: JsonPropertyName("command")] string Command,
    [property: JsonPropertyName("leaseId")] string LeaseId,
    [property: JsonPropertyName("actionDigest")] string ActionDigest,
    [property: JsonPropertyName("deadlineMonoMs")] long DeadlineMonoMs,
    [property: JsonPropertyName("ttlMs")] long TtlMs,
    [property: JsonPropertyName("target")] ReservationExclusionTarget Target,
    [property: JsonPropertyName("binding")] ReservationWatchdogBinding Binding,
    [property: JsonPropertyName("surfaceSet")] string[] SurfaceSet,
    [property: JsonPropertyName("disableTarget")] bool DisableTarget = false);

internal sealed record ReservationWatchdogResponse(
    [property: JsonPropertyName("version")] int Version,
    [property: JsonPropertyName("status")] string Status,
    [property: JsonPropertyName("code")] string Code,
    [property: JsonPropertyName("sequence")] int Sequence,
    [property: JsonPropertyName("command")] string Command,
    [property: JsonPropertyName("payload")] object? Payload = null);

/// <summary>
/// Independent reservation watchdog state machine. It owns only a process-local
/// provider-preserving target shield; it never calls EnableWindow, so restoration can
/// never re-enable a window the application disabled itself or alter a replacement
/// owner's window. Expiry uses a monotonic clock independent of the host's wall clock.
/// </summary>
internal sealed class ReservationWatchdogEngine : IDisposable
{
    internal const int Version = 1;
    internal const long MaxLeaseTtlMs = 60_000;
    private static readonly JsonSerializerOptions Json = new() { UnmappedMemberHandling = JsonUnmappedMemberHandling.Disallow, RespectRequiredConstructorParameters = true, RespectNullableAnnotations = true, DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull };
    private static readonly string[] Commands = ["reserve", "heartbeat", "release", "fence", "status"];

    private sealed class OwnedLease
    {
        internal required string LeaseId { get; init; }
        internal required string ActionDigest { get; init; }
        internal required ReservationWatchdogBinding Binding { get; init; }
        internal required ReservationExclusionTarget Target { get; init; }
        internal required IReservationExclusionGuard Guard { get; init; }
        internal required string[] Surfaces { get; init; }
        internal required string TargetIdentity { get; init; }
        internal required string TargetRef { get; init; }
        internal required string Digest { get; init; }
        internal required bool PreviousEnabled { get; init; }
        internal long ExpiresAtMonoMs { get; set; }
        internal long DeadlineWallMs { get; set; }
    }

    private readonly Func<long> _monotonicMs;
    private readonly Func<long> _wallMs;
    private readonly Func<ReservationExclusionTarget, TargetCheck> _verifyTarget;
    private readonly Func<ReservationExclusionTarget, IReservationExclusionGuard> _guardFactory;
    private OwnedLease? _owned;
    private int _lastSequence;
    private string? _pendingExpiryCode;
    private string? _expiredLeaseId;
    private string? _expiredBindingKey;
    private bool _restoreUncertain;

    internal ReservationWatchdogEngine(
        Func<long> monotonicMs,
        Func<long> wallMs,
        Func<ReservationExclusionTarget, TargetCheck> verifyTarget,
        Func<ReservationExclusionTarget, IReservationExclusionGuard> guardFactory)
    {
        _monotonicMs = monotonicMs;
        _wallMs = wallMs;
        _verifyTarget = verifyTarget;
        _guardFactory = guardFactory;
    }

    internal static long DefaultMonotonicMs() => (long)(Stopwatch.GetTimestamp() * 1000.0 / Stopwatch.Frequency);
    internal bool HasOwned => _owned is not null;
    internal bool EmergencyStopRequested => _owned is { Guard.EmergencyStop.IsCompleted: true };

    internal ReservationWatchdogResponse Handle(ReservationWatchdogRequest request)
    {
        if (request.Version != Version) return Deny(request, "PROTOCOL_VERSION_MISMATCH");
        if (!LocalSemanticProtocol.Hex(request.Owner, 32) || !LocalSemanticProtocol.SafePositive(request.Sequence) || request.Sequence <= _lastSequence) return Deny(request, "SEQUENCE_INVALID");
        if (request.Command is null || !Commands.Contains(request.Command, StringComparer.Ordinal)) return Deny(request, "UNKNOWN_COMMAND");
        if (!LocalSemanticProtocol.Hex(request.LeaseId, 64) || !LocalSemanticProtocol.Hex(request.ActionDigest, 64)) return Deny(request, "LEASE_BINDING_REQUIRED");
        if (request.Target is null || !LocalSemanticProtocol.Text(request.Target.App, 256) || !LocalSemanticProtocol.SafePositive(request.Target.ProcessId) ||
            !LocalSemanticProtocol.Ticks(request.Target.ProcessStartUtcTicks, out _) || !LocalSemanticProtocol.Handle(request.Target.WindowHandle, out _))
            return Deny(request, "TARGET_INVALID");
        if (!ValidBinding(request.Binding)) return Deny(request, "BINDING_INVALID");
        if (!ValidSurfaces(request.SurfaceSet)) return Deny(request, "SURFACES_INVALID");
        if (!LocalSemanticProtocol.SafePositive(request.TtlMs, MaxLeaseTtlMs) || !LocalSemanticProtocol.SafePositive(request.DeadlineMonoMs, 9_007_199_254_740_991L)) return Deny(request, "DEADLINE_INVALID");
        _lastSequence = request.Sequence;
        if (request.DisableTarget) return Deny(request, "ENABLEWINDOW_EXCLUSION_FORBIDDEN");
        long nowMono = _monotonicMs();
        long wallNow = _wallMs();
        Tick(nowMono);
        if (request.Command == "status")
        {
            if (_pendingExpiryCode is not null)
            {
                string code = _pendingExpiryCode;
                _pendingExpiryCode = null;
                return new ReservationWatchdogResponse(Version, "ok", code, request.Sequence, request.Command, new { reserved = false });
            }
            if (_restoreUncertain && _owned is null)
                return new ReservationWatchdogResponse(Version, "error", "RESTORE_UNCERTAIN", request.Sequence, request.Command, new { reserved = false });
            return new ReservationWatchdogResponse(Version, "ok", _owned is null ? "IDLE" : "RESERVED", request.Sequence, request.Command, new { reserved = _owned is not null });
        }
        if (request.Command == "reserve")
        {
            if (_restoreUncertain) return Deny(request, "RESERVATION_RESTORE_UNCERTAIN");
            if (_owned is not null) return Deny(request, "RESERVATION_BUSY");
            if (request.DeadlineMonoMs <= wallNow) return Deny(request, "DEADLINE_INVALID");
            TargetCheck check;
            try { check = _verifyTarget(request.Target); }
            catch { check = new TargetCheck(false, false, "APPROVED_TARGET_IDENTITY_MISMATCH"); }
            if (!check.Valid) return Deny(request, check.Code ?? "APPROVED_TARGET_IDENTITY_MISMATCH");
            IReservationExclusionGuard? guard;
            try { guard = _guardFactory(request.Target); }
            catch { return Deny(request, "LOCAL_EXCLUSION_FAILED"); }
            if (guard is null) return Deny(request, "LOCAL_EXCLUSION_FAILED");
            string armCode;
            bool armed;
            try { armed = guard.Arm(out armCode); }
            catch { armed = false; armCode = "LOCAL_EXCLUSION_FAILED"; }
            if (!armed)
            {
                try { guard.Dispose(); } catch { }
                return Deny(request, LocalSemanticProtocol.Text(armCode, 64) ? armCode : "LOCAL_EXCLUSION_FAILED");
            }
            string identity = LocalSemanticProtocol.TargetIdentity(new LocalSemanticTargetDto(request.Target.App, request.Target.ProcessId, request.Target.ProcessStartUtcTicks, request.Target.WindowHandle));
            string targetRef = $"{request.Target.App}:{request.Target.ProcessId}:{request.Target.ProcessStartUtcTicks}:{request.Target.WindowHandle}";
            string digest = LocalSemanticProtocol.Sha256Hex($"{request.Target.WindowHandle}:{request.Target.ProcessId}:{request.Target.ProcessStartUtcTicks}:{ReservationExclusionPolicy.Method}");
            string previousState = check.Enabled ? "enabled" : "disabled";
            var owned = new OwnedLease
            {
                LeaseId = request.LeaseId, ActionDigest = request.ActionDigest, Binding = request.Binding, Target = request.Target,
                Guard = guard, Surfaces = request.SurfaceSet.ToArray(), TargetIdentity = identity, TargetRef = targetRef, Digest = digest,
                PreviousEnabled = check.Enabled, ExpiresAtMonoMs = nowMono + request.TtlMs, DeadlineWallMs = request.DeadlineMonoMs,
            };
            _owned = owned;
            _pendingExpiryCode = null;
            _expiredLeaseId = null;
            _expiredBindingKey = null;
            return new ReservationWatchdogResponse(Version, "ok", "RESERVATION_RESERVED", request.Sequence, request.Command, new
            {
                leaseId = owned.LeaseId,
                targetIdentity = owned.TargetIdentity,
                targetRef = owned.TargetRef,
                generation = owned.Binding.Generation,
                taskId = owned.Binding.TaskId,
                attemptId = owned.Binding.AttemptId,
                routeRef = owned.Binding.RouteRef,
                routeMode = owned.Binding.RouteMode,
                environmentId = owned.Binding.EnvironmentId,
                expiresAtMonoMs = owned.DeadlineWallMs,
                ttlMs = owned.ExpiresAtMonoMs - nowMono,
                surfaces = owned.Surfaces,
                previousState,
                ownedChanges = new[]
                {
                    new { kind = "target-shield", @ref = owned.Target.WindowHandle, previousState, surfaces = owned.Surfaces, digest = owned.Digest }
                },
                exclusionMethod = ReservationExclusionPolicy.Method,
                enableWindowUsed = false,
            });
        }
        if (!MatchesOwnedInstance(request))
        {
            string bindingKey = BindingKey(request.Binding, request.Target, request.SurfaceSet);
            if (_expiredLeaseId == request.LeaseId && _expiredBindingKey == bindingKey) return Deny(request, "LEASE_EXPIRED");
            return Deny(request, "LEASE_SCOPE_MISMATCH");
        }
        var current = _owned!;
        if (request.Command == "heartbeat")
        {
            if (request.DeadlineMonoMs <= wallNow || request.TtlMs <= 0)
            {
                RestoreOwned("expiry");
                return Deny(request, "LEASE_EXPIRED");
            }
            current.ExpiresAtMonoMs = nowMono + request.TtlMs;
            current.DeadlineWallMs = request.DeadlineMonoMs;
            return new ReservationWatchdogResponse(Version, "ok", "HEARTBEAT_ACCEPTED", request.Sequence, request.Command, new { reserved = true, expiresAtMonoMs = current.DeadlineWallMs });
        }
        if (request.Command == "fence")
        {
            var restored = RestoreOwned("fence");
            if (!restored.Verified)
                return new ReservationWatchdogResponse(Version, "error", "FENCE_RESTORE_UNCERTAIN", request.Sequence, request.Command,
                    new { released = false, verified = false, targetUsable = false, heldInput = false });
            return new ReservationWatchdogResponse(Version, "ok", "FENCED_RESTORED", request.Sequence, request.Command,
                new { released = true, verified = true, targetUsable = restored.TargetUsable, heldInput = restored.HeldInput });
        }
        if (request.Command == "release")
        {
            var restored = RestoreOwned("release");
            if (!restored.Verified)
                return new ReservationWatchdogResponse(Version, "error", "RELEASE_UNCERTAIN", request.Sequence, request.Command,
                    new { released = false, verified = false, targetUsable = false, heldInput = false });
            TargetCheck usable;
            try { usable = _verifyTarget(current.Target); }
            catch { usable = new TargetCheck(false, false, "APPROVED_TARGET_IDENTITY_MISMATCH"); }
            if (!usable.Valid)
                return new ReservationWatchdogResponse(Version, "error", "RELEASED_TARGET_REPLACED", request.Sequence, request.Command,
                    new { released = true, verified = true, targetUsable = false, heldInput = false });
            if (!restored.TargetUsable)
                return new ReservationWatchdogResponse(Version, "error", "RELEASE_UNCERTAIN", request.Sequence, request.Command,
                    new { released = false, verified = false, targetUsable = false, heldInput = false });
            return new ReservationWatchdogResponse(Version, "ok", "RELEASED_RESTORED", request.Sequence, request.Command,
                new { released = true, verified = true, targetUsable = true, heldInput = false });
        }
        return Deny(request, "UNKNOWN_COMMAND");
    }

    /// <summary>Independent monotonic expiry restoration; safe to call while waiting on the owner pipe.</summary>
    internal bool Tick(long? monotonicNowMs = null)
    {
        if (_owned is null) return false;
        long now = monotonicNowMs ?? _monotonicMs();
        if (now >= _owned.ExpiresAtMonoMs)
        {
            RestoreOwned("expiry");
            return true;
        }
        return false;
    }

    internal bool CheckTarget()
    {
        if (_owned is null) return false;
        bool usable;
        try { usable = _owned.Guard.VerifyTargetUsable(); }
        catch { usable = false; }
        if (usable) return false;
        RestoreOwned("target-lost");
        return true;
    }

    /// <summary>Owner pipe closed or watchdog is terminating: restore only state this watchdog owns.</summary>
    internal bool OnPipeClosed()
    {
        if (_owned is null) return true;
        var restored = RestoreOwned("pipe-close");
        return restored.Verified;
    }

    private ExclusionRestoreResult RestoreOwned(string reason)
    {
        var owned = _owned;
        if (owned is null) return new ExclusionRestoreResult(true, true, false, null);
        _owned = null;
        ExclusionRestoreResult result;
        try { result = owned.Guard.Restore(); }
        catch { result = new ExclusionRestoreResult(false, false, false, "EXCLUSION_RESTORE_UNCERTAIN"); }
        try { owned.Guard.Dispose(); } catch { }
        if (!result.Verified) _restoreUncertain = true;
        if (reason is "expiry" or "target-lost")
        {
            _expiredLeaseId = owned.LeaseId;
            _expiredBindingKey = BindingKey(owned.Binding, owned.Target, owned.Surfaces);
            _pendingExpiryCode = result.Verified
                ? (reason == "expiry" ? "EXPIRED_RESTORED" : "TARGET_LOST_RESTORED")
                : "EXPIRY_RESTORE_UNCERTAIN";
        }
        return result;
    }

    private bool MatchesOwnedInstance(ReservationWatchdogRequest request) => _owned is { } owned &&
        owned.LeaseId == request.LeaseId && owned.ActionDigest == request.ActionDigest &&
        BindingEquals(owned.Binding, request.Binding) && TargetEquals(owned.Target, request.Target) &&
        owned.Surfaces.SequenceEqual(request.SurfaceSet, StringComparer.Ordinal);

    private static bool BindingEquals(ReservationWatchdogBinding a, ReservationWatchdogBinding b) =>
        a.TaskId == b.TaskId && a.AttemptId == b.AttemptId && a.Generation == b.Generation &&
        a.RouteRef == b.RouteRef && a.RouteMode == b.RouteMode && a.EnvironmentId == b.EnvironmentId;

    private static bool TargetEquals(ReservationExclusionTarget a, ReservationExclusionTarget b) =>
        a.App == b.App && a.ProcessId == b.ProcessId && a.ProcessStartUtcTicks == b.ProcessStartUtcTicks && a.WindowHandle == b.WindowHandle;

    private static bool ValidBinding(ReservationWatchdogBinding? binding) =>
        binding is not null && LocalSemanticProtocol.Text(binding.TaskId, 160) && LocalSemanticProtocol.Text(binding.AttemptId, 160) &&
        LocalSemanticProtocol.Text(binding.Generation, 160) && LocalSemanticProtocol.Text(binding.RouteRef, 160) &&
        binding.RouteMode is "background-uia" or "foreground-takeover" && LocalSemanticProtocol.Text(binding.EnvironmentId, 160);

    private static bool ValidSurfaces(string[]? surfaces)
    {
        if (surfaces is null || surfaces.Length is 0 or > 32) return false;
        var seen = new HashSet<string>(StringComparer.Ordinal);
        foreach (string surface in surfaces)
            if (!LocalSemanticProtocol.Text(surface, 64) || !seen.Add(surface)) return false;
        return true;
    }

    private static string BindingKey(ReservationWatchdogBinding binding, ReservationExclusionTarget target, string[] surfaces) =>
        string.Join("|", binding.TaskId, binding.AttemptId, binding.Generation, binding.RouteRef, binding.RouteMode, binding.EnvironmentId,
            target.App, target.ProcessId, target.ProcessStartUtcTicks, target.WindowHandle, string.Join(",", surfaces));

    private static ReservationWatchdogResponse Deny(ReservationWatchdogRequest request, string code) =>
        new(Version, "denied", code, request.Sequence, request.Command);

    internal static async Task<int> RunAsync(Stream input, Stream output)
    {
        using var engine = new ReservationWatchdogEngine(
            DefaultMonotonicMs,
            () => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(),
            ReservationTargetVerify,
            target => new TargetExclusionGuard(target));
        try
        {
            Task<byte[]?>? readTask = null;
            while (true)
            {
                readTask ??= NativeWire.ReadFrame(input, 16 * 1024);
                while (!readTask.IsCompleted)
                {
                    var wait = Task.WhenAny(readTask, Task.Delay(25));
                    _ = await wait;
                    engine.Tick();
                    engine.CheckTarget();
                    if (engine.EmergencyStopRequested)
                    {
                        engine.OnPipeClosed();
                        return 0;
                    }
                    if (readTask.IsCompleted) break;
                }
                byte[]? bytes = await readTask;
                readTask = null;
                if (bytes is null) break;
                ReservationWatchdogResponse response;
                try
                {
                    using var doc = JsonDocument.Parse(bytes, new JsonDocumentOptions { MaxDepth = 10, AllowDuplicateProperties = false });
                    var request = doc.RootElement.Deserialize<ReservationWatchdogRequest>(Json) ?? throw new InvalidOperationException("WATCHDOG_REQUEST_INVALID");
                    response = engine.Handle(request);
                }
                catch (JsonException) { response = new ReservationWatchdogResponse(Version, "denied", "REQUEST_INVALID", 0, "unknown"); }
                catch (InvalidOperationException ex) when (LocalSemanticProtocol.Text(ex.Message, 64))
                {
                    response = new ReservationWatchdogResponse(Version, "denied", ex.Message, 0, "unknown");
                }
                await WriteResponse(output, response);
            }
            engine.OnPipeClosed();
            return 0;
        }
        catch (IOException) { engine.OnPipeClosed(); return 0; }
        catch (InvalidDataException) { engine.OnPipeClosed(); return 4; }
        finally { engine.OnPipeClosed(); }
    }

    private static TargetCheck ReservationTargetVerify(ReservationExclusionTarget target) => ReservationTargetVerifier.Check(target);

    internal static async Task WriteResponse(Stream output, ReservationWatchdogResponse response)
    {
        byte[] body = JsonSerializer.SerializeToUtf8Bytes(response, Json);
        if (body.Length is 0 or > 64 * 1024) throw new InvalidDataException();
        byte[] header = new byte[4];
        BinaryPrimitives.WriteUInt32BigEndian(header, (uint)body.Length);
        await output.WriteAsync(header);
        await output.WriteAsync(body);
        await output.FlushAsync();
    }

    public void Dispose() { OnPipeClosed(); }
}

internal static class ReservationWatchdog
{
    internal static Task<int> RunAsync(Stream input, Stream output) => ReservationWatchdogEngine.RunAsync(input, output);
}
