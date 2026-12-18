using System.Buffers.Binary;
using System.Runtime.InteropServices;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace AppPilot.Helper;

/// <summary>
/// Independent reservation watchdog. It owns only the reversible per-window state
/// it changed, restores that state on release/fence/expiry/pipe-close and never
/// enables a window the application had already disabled by itself.
/// </summary>
internal static class ReservationWatchdog
{
    internal const int Version = 1;
    [DllImport("user32.dll", SetLastError = true)] private static extern bool EnableWindow(IntPtr hWnd, bool enable);
    [DllImport("user32.dll", SetLastError = true)] private static extern bool IsWindow(IntPtr hWnd);
    [DllImport("user32.dll")] private static extern bool IsWindowEnabled(IntPtr hWnd);
    [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);

    private sealed record Target([property: JsonPropertyName("app")] string App, [property: JsonPropertyName("processId")] int ProcessId,
        [property: JsonPropertyName("processStartUtcTicks")] string ProcessStartUtcTicks, [property: JsonPropertyName("windowHandle")] string WindowHandle);
    private sealed record Request([property: JsonPropertyName("version")] int Version, [property: JsonPropertyName("owner")] string Owner,
        [property: JsonPropertyName("sequence")] int Sequence, [property: JsonPropertyName("command")] string Command,
        [property: JsonPropertyName("leaseId")] string LeaseId, [property: JsonPropertyName("actionDigest")] string ActionDigest,
        [property: JsonPropertyName("deadlineMonoMs")] long DeadlineMonoMs, [property: JsonPropertyName("target")] Target Target,
        [property: JsonPropertyName("surfaceSet")] string[] SurfaceSet, [property: JsonPropertyName("disableTarget")] bool DisableTarget = false);
    private sealed record Response([property: JsonPropertyName("version")] int Version, [property: JsonPropertyName("status")] string Status,
        [property: JsonPropertyName("code")] string Code, [property: JsonPropertyName("sequence")] int Sequence,
        [property: JsonPropertyName("command")] string Command, [property: JsonPropertyName("payload")] object? Payload = null);
    private sealed class Owned
    {
        internal required string LeaseId { get; init; }
        internal required string ActionDigest { get; init; }
        internal required string TargetIdentity { get; init; }
        internal required IntPtr Handle { get; init; }
        internal required int ProcessId { get; init; }
        internal required string ProcessStartUtcTicks { get; init; }
        internal required bool PreviousEnabled { get; init; }
        internal required bool ChangedByWatchdog { get; init; }
        internal required string[] Surfaces { get; init; }
        internal required long ExpiresAtMonoMs { get; init; }
    }
    private static readonly JsonSerializerOptions Json = new() { UnmappedMemberHandling = JsonUnmappedMemberHandling.Disallow, RespectRequiredConstructorParameters = true, RespectNullableAnnotations = true, DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull };

    internal static async Task<int> RunAsync(Stream input, Stream output)
    {
        Owned? owned = null;
        int lastSequence = 0;
        try
        {
            while (await NativeWire.ReadFrame(input, 16 * 1024) is { } bytes)
            {
                Response response;
                try
                {
                    using var doc = JsonDocument.Parse(bytes, new JsonDocumentOptions { MaxDepth = 8, AllowDuplicateProperties = false });
                    var request = doc.RootElement.Deserialize<Request>(Json) ?? throw new InvalidOperationException("WATCHDOG_REQUEST_INVALID");
                    long now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
                    if (owned is not null && owned.ExpiresAtMonoMs <= now)
                    {
                        var expired = Restore(owned);
                        owned = null;
                        if (request.Command == "status") { await WriteResponse(output, new Response(Version, "ok", expired ? "EXPIRED_RESTORED" : "EXPIRY_RESTORE_UNCERTAIN", request.Sequence, request.Command, new { reserved = false })); continue; }
                    }
                    response = Handle(request, ref owned, now, ref lastSequence);
                }
                catch (JsonException) { response = new Response(Version, "denied", "REQUEST_INVALID", 0, "unknown"); }
                catch (InvalidOperationException ex) when (LocalSemanticProtocol.Text(ex.Message, 64)) { response = new Response(Version, "denied", ex.Message, 0, "unknown"); }
                await WriteResponse(output, response);
            }
            return 0;
        }
        catch (IOException) { return 0; }
        catch (InvalidDataException) { return 4; }
        finally { if (owned is not null) Restore(owned); }
    }

    private static Response Handle(Request request, ref Owned? owned, long now, ref int lastSequence)
    {
        if (request.Version != Version) return new Response(Version, "denied", "PROTOCOL_VERSION_MISMATCH", request.Sequence, request.Command);
        if (LocalSemanticProtocol.Hex(request.Owner, 32) is false || !LocalSemanticProtocol.SafePositive(request.Sequence) || request.Sequence <= lastSequence) return new Response(Version, "denied", "SEQUENCE_INVALID", request.Sequence, request.Command);
        if (request.Command is not ("reserve" or "heartbeat" or "release" or "fence" or "status")) return new Response(Version, "denied", "UNKNOWN_COMMAND", request.Sequence, request.Command);
        if (!LocalSemanticProtocol.Hex(request.LeaseId, 64) || !LocalSemanticProtocol.Hex(request.ActionDigest, 64)) return new Response(Version, "denied", "LEASE_BINDING_REQUIRED", request.Sequence, request.Command);
        if (request.Target is null || !LocalSemanticProtocol.Handle(request.Target.WindowHandle, out long hwnd) || !LocalSemanticProtocol.Ticks(request.Target.ProcessStartUtcTicks, out _) || !LocalSemanticProtocol.SafePositive(request.Target.ProcessId))
            return new Response(Version, "denied", "TARGET_INVALID", request.Sequence, request.Command);
        lastSequence = request.Sequence;
        if (request.Command == "status") return new Response(Version, "ok", owned is null ? "IDLE" : "RESERVED", request.Sequence, request.Command, new { reserved = owned is not null });
        if (request.Command == "reserve")
        {
            if (owned is not null) return new Response(Version, "denied", "RESERVATION_BUSY", request.Sequence, request.Command);
            if (request.DeadlineMonoMs <= now || request.DeadlineMonoMs - now > 60_000) return new Response(Version, "denied", "DEADLINE_INVALID", request.Sequence, request.Command);
            var handle = new IntPtr(hwnd);
            if (!IsWindow(handle)) return new Response(Version, "denied", "APPROVED_TARGET_WINDOW_NOT_FOUND", request.Sequence, request.Command);
            GetWindowThreadProcessId(handle, out uint pid);
            if (pid != request.Target.ProcessId) return new Response(Version, "denied", "APPROVED_TARGET_IDENTITY_MISMATCH", request.Sequence, request.Command);
            string identity = LocalSemanticProtocol.TargetIdentity(new LocalSemanticTargetDto(request.Target.App, request.Target.ProcessId, request.Target.ProcessStartUtcTicks, request.Target.WindowHandle));
            bool previouslyEnabled = IsWindowEnabled(handle);
            bool changed = false;
            if (request.DisableTarget)
            {
                if (!previouslyEnabled) return new Response(Version, "denied", "LOCAL_TARGET_ALREADY_DISABLED", request.Sequence, request.Command);
                if (!EnableWindow(handle, false)) return new Response(Version, "denied", "LOCAL_EXCLUSION_FAILED", request.Sequence, request.Command);
                // The return value describes the previous state; read the actual state independently.
                if (IsWindowEnabled(handle)) { EnableWindow(handle, true); return new Response(Version, "denied", "LOCAL_EXCLUSION_UNVERIFIED", request.Sequence, request.Command); }
                changed = true;
            }
            owned = new Owned
            {
                LeaseId = request.LeaseId, ActionDigest = request.ActionDigest, TargetIdentity = identity, Handle = handle,
                ProcessId = request.Target.ProcessId, ProcessStartUtcTicks = request.Target.ProcessStartUtcTicks,
                PreviousEnabled = previouslyEnabled, ChangedByWatchdog = changed,
                Surfaces = request.SurfaceSet ?? ["window"], ExpiresAtMonoMs = request.DeadlineMonoMs
            };
            return new Response(Version, "ok", "RESERVATION_RESERVED", request.Sequence, request.Command, new
            {
                leaseId = owned.LeaseId, targetIdentity = owned.TargetIdentity, expiresAtMonoMs = owned.ExpiresAtMonoMs,
                surfaces = owned.Surfaces, previousState = owned.PreviousEnabled ? "enabled" : "disabled",
                ownedChanges = owned.ChangedByWatchdog ? new[] { new { kind = "window-disable", @ref = request.Target.WindowHandle, previousState = "enabled", surfaces = owned.Surfaces, digest = LocalSemanticProtocol.Sha256Hex($"{request.Target.WindowHandle}:{request.Target.ProcessId}:{request.Target.ProcessStartUtcTicks}") } } : Array.Empty<object>()
            });
        }
        if (owned is null || owned.LeaseId != request.LeaseId || owned.ActionDigest != request.ActionDigest) return new Response(Version, "denied", "LEASE_SCOPE_MISMATCH", request.Sequence, request.Command);
        if (request.Command == "heartbeat")
        {
            if (request.DeadlineMonoMs <= now) { Restore(owned); owned = null; return new Response(Version, "denied", "LEASE_EXPIRED", request.Sequence, request.Command); }
            owned = new Owned { LeaseId = owned.LeaseId, ActionDigest = owned.ActionDigest, TargetIdentity = owned.TargetIdentity, Handle = owned.Handle, ProcessId = owned.ProcessId, ProcessStartUtcTicks = owned.ProcessStartUtcTicks, PreviousEnabled = owned.PreviousEnabled, ChangedByWatchdog = owned.ChangedByWatchdog, Surfaces = owned.Surfaces, ExpiresAtMonoMs = request.DeadlineMonoMs };
            return new Response(Version, "ok", "HEARTBEAT_ACCEPTED", request.Sequence, request.Command, new { reserved = true, expiresAtMonoMs = owned.ExpiresAtMonoMs });
        }
        if (request.Command == "fence")
        {
            bool restored = owned.ChangedByWatchdog ? Restore(owned) : true;
            owned = null;
            return new Response(Version, restored ? "ok" : "error", restored ? "FENCED_RESTORED" : "FENCE_RESTORE_UNCERTAIN", request.Sequence, request.Command, new { released = restored, verified = restored, targetUsable = restored, heldInput = false });
        }
        if (request.Command == "release")
        {
            bool restored = owned.ChangedByWatchdog ? Restore(owned) : true;
            bool targetUsable = restored && IsWindow(owned.Handle);
            owned = null;
            return new Response(Version, restored ? "ok" : "error", restored ? "RELEASED_RESTORED" : "RELEASE_UNCERTAIN", request.Sequence, request.Command, new { released = restored, verified = restored, targetUsable, heldInput = false });
        }
        return new Response(Version, "denied", "UNKNOWN_COMMAND", request.Sequence, request.Command);
    }

    private static bool Restore(Owned owned)
    {
        if (!owned.ChangedByWatchdog || !owned.PreviousEnabled) return true;
        if (!IsWindow(owned.Handle)) return true;
        GetWindowThreadProcessId(owned.Handle, out uint pid);
        if (pid != owned.ProcessId) return false;
        try
        {
            using var process = System.Diagnostics.Process.GetProcessById(owned.ProcessId);
            if (!LocalSemanticProtocol.Ticks(owned.ProcessStartUtcTicks, out long expected) || process.StartTime.ToUniversalTime().Ticks != expected) return false;
        }
        catch { return false; }
        if (IsWindowEnabled(owned.Handle)) return true;
        EnableWindow(owned.Handle, true);
        return IsWindowEnabled(owned.Handle);
    }

    private static async Task WriteResponse(Stream output, Response response)
    {
        byte[] body = JsonSerializer.SerializeToUtf8Bytes(response, Json);
        if (body.Length is 0 or > 64 * 1024) throw new InvalidDataException();
        byte[] header = new byte[4];
        BinaryPrimitives.WriteUInt32BigEndian(header, (uint)body.Length);
        await output.WriteAsync(header);
        await output.WriteAsync(body);
        await output.FlushAsync();
    }
}
