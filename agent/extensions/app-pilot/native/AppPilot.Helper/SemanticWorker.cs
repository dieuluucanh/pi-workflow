using System.Diagnostics;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;
using System.Text.Json.Serialization;
using System.Windows.Automation;

namespace AppPilot.Helper;

/// <summary>Closed local semantic protocol helpers shared with the TypeScript client and contract tests.</summary>
internal static class LocalSemanticProtocol
{
    internal const int Version = 1;
    internal const string Method = "local-uia";
    internal static readonly string[] Commands = ["hello", "status", "reserve", "inspect", "act-set-empty-text", "compare", "verify", "release", "cancel"];
    internal static readonly string[] ForegroundCommands = ["input", "type", "key", "chord", "click", "doubleClick", "rightClick", "drag", "scroll", "move", "focus", "pointer", "clipboard", "screenshot", "SetForegroundWindow", "window-message"];
    private static readonly JsonSerializerOptions CanonicalJson = new() { Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping, DefaultIgnoreCondition = JsonIgnoreCondition.Never };

    internal static string Canonical(LocalSemanticRequest request)
    {
        object?[]? payload = request.Payload is null ? null : new object?[] { request.Payload.Text, request.Payload.ExpectedValue, request.Payload.CompareValue, request.Payload.Action };
        object?[] value =
        [
            request.Version, request.Session, request.Owner, request.Sequence, request.Command, request.Method,
            request.Environment, request.Operation,
            new object?[] { request.Target.App, request.Target.ProcessId, request.Target.ProcessStartUtcTicks, request.Target.WindowHandle },
            request.DocumentRef, request.ControlRef, request.LeaseId, request.LeaseGeneration,
            request.ActionDigest, request.DeadlineMonoMs, payload
        ];
        return JsonSerializer.Serialize(value, CanonicalJson);
    }
    internal static string Sign(LocalSemanticRequest request, byte[] key)
    {
        using var hmac = new HMACSHA256(key);
        return Convert.ToHexString(hmac.ComputeHash(Encoding.UTF8.GetBytes(Canonical(request)))).ToLowerInvariant();
    }
    internal static string Sha256Hex(string text) => Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(text))).ToLowerInvariant();
    internal static string TargetIdentity(LocalSemanticTargetDto target)
    {
        object?[] value = [target.App.ToUpperInvariant(), target.ProcessId, target.ProcessStartUtcTicks, target.WindowHandle];
        return Sha256Hex(JsonSerializer.Serialize(value, CanonicalJson));
    }
    internal static bool Text(string? value, int max = 256) => !string.IsNullOrEmpty(value) && value.Length <= max && value.All(c => c >= 0x20 && c != 0x7f);
    internal static bool Hex(string? value, int length) => value is not null && value.Length == length && value.All(c => c is >= '0' and <= '9' or >= 'a' and <= 'f');
    internal static bool SafePositive(long value, long max = int.MaxValue) => value > 0 && value <= max;
    internal static bool Handle(string value, out long handle)
    {
        handle = 0;
        if (!ulong.TryParse(value, NumberStyles.None, CultureInfo.InvariantCulture, out ulong parsed) || parsed == 0) return false;
        handle = unchecked((long)parsed);
        return true;
    }
    internal static bool Ticks(string value, out long ticks) => long.TryParse(value, NumberStyles.None, CultureInfo.InvariantCulture, out ticks) && ticks > 0 && value == ticks.ToString(CultureInfo.InvariantCulture);
}

internal sealed record LocalSemanticTargetDto(
    [property: JsonPropertyName("app")] string App,
    [property: JsonPropertyName("processId")] int ProcessId,
    [property: JsonPropertyName("processStartUtcTicks")] string ProcessStartUtcTicks,
    [property: JsonPropertyName("windowHandle")] string WindowHandle);
internal sealed record LocalSemanticPayloadDto(
    [property: JsonPropertyName("text")] string? Text = null,
    [property: JsonPropertyName("expectedValue")] string? ExpectedValue = null,
    [property: JsonPropertyName("compareValue")] string? CompareValue = null,
    [property: JsonPropertyName("action")] string? Action = null);
internal sealed record LocalSemanticRequest(
    [property: JsonPropertyName("version")] int Version,
    [property: JsonPropertyName("session")] string Session,
    [property: JsonPropertyName("owner")] string Owner,
    [property: JsonPropertyName("sequence")] int Sequence,
    [property: JsonPropertyName("command")] string Command,
    [property: JsonPropertyName("method")] string Method,
    [property: JsonPropertyName("environment")] string Environment,
    [property: JsonPropertyName("operation")] string Operation,
    [property: JsonPropertyName("target")] LocalSemanticTargetDto Target,
    [property: JsonPropertyName("documentRef")] string DocumentRef,
    [property: JsonPropertyName("controlRef")] string ControlRef,
    [property: JsonPropertyName("leaseId")] string? LeaseId = null,
    [property: JsonPropertyName("leaseGeneration")] long? LeaseGeneration = null,
    [property: JsonPropertyName("actionDigest")] string? ActionDigest = null,
    [property: JsonPropertyName("deadlineMonoMs")] long DeadlineMonoMs = 0,
    [property: JsonPropertyName("payload")] LocalSemanticPayloadDto? Payload = null);
internal sealed record LocalSemanticReceiptDto(
    [property: JsonPropertyName("method")] string Method,
    [property: JsonPropertyName("command")] string Command,
    [property: JsonPropertyName("sequence")] int Sequence,
    [property: JsonPropertyName("targetIdentity")] string TargetIdentity,
    [property: JsonPropertyName("environment")] string Environment,
    [property: JsonPropertyName("leaseId")] string? LeaseId = null,
    [property: JsonPropertyName("leaseGeneration")] long? LeaseGeneration = null,
    [property: JsonPropertyName("actionDigest")] string? ActionDigest = null);
internal sealed record LocalSemanticResponse(
    [property: JsonPropertyName("version")] int Version,
    [property: JsonPropertyName("session")] string Session,
    [property: JsonPropertyName("owner")] string Owner,
    [property: JsonPropertyName("sequence")] int Sequence,
    [property: JsonPropertyName("command")] string Command,
    [property: JsonPropertyName("method")] string Method,
    [property: JsonPropertyName("status")] string Status,
    [property: JsonPropertyName("code")] string Code,
    [property: JsonPropertyName("receipt")] LocalSemanticReceiptDto? Receipt = null,
    [property: JsonPropertyName("payload")] object? Payload = null);
internal sealed record LocalSemanticObservationDto(
    [property: JsonPropertyName("targetIdentity")] string TargetIdentity,
    [property: JsonPropertyName("documentRef")] string DocumentRef,
    [property: JsonPropertyName("controlRef")] string ControlRef,
    [property: JsonPropertyName("controlType")] string ControlType,
    [property: JsonPropertyName("unique")] bool Unique,
    [property: JsonPropertyName("writable")] bool Writable,
    [property: JsonPropertyName("empty")] bool Empty,
    [property: JsonPropertyName("password")] bool Password,
    [property: JsonPropertyName("modal")] bool Modal,
    [property: JsonPropertyName("valueLength")] int ValueLength,
    [property: JsonPropertyName("valueDigest")] string ValueDigest,
    [property: JsonPropertyName("ancestryDigest")] string AncestryDigest,
    [property: JsonPropertyName("observedAtMonoMs")] long ObservedAtMonoMs,
    [property: JsonPropertyName("expiresAtMonoMs")] long ExpiresAtMonoMs);
internal sealed class LocalSemanticEditorSnapshot
{
    internal required string DocumentRef { get; init; }
    internal required string ControlRef { get; init; }
    internal required string ControlType { get; init; }
    internal required bool Unique { get; init; }
    internal required bool Writable { get; init; }
    internal required string Value { get; init; }
    internal required bool Password { get; init; }
    internal required bool Modal { get; init; }
    internal required string AncestryDigest { get; init; }
    internal int ValueLength => Value.EnumerateRunes().Count();
    internal string ValueDigest => LocalSemanticProtocol.Sha256Hex(Value);
    internal bool Empty => Value.Length == 0;
}

/// <summary>Local semantic UIA worker. No input guardian, foreground activation, hooks, injected input or screenshots.</summary>
internal static class SemanticWorkerHost
{
    private const int MaxNodes = 256, MaxDepth = 12;
    private static readonly TimeSpan OperationBudget = TimeSpan.FromMilliseconds(2000);
    private static readonly JsonSerializerOptions RequestJson = new() { UnmappedMemberHandling = JsonUnmappedMemberHandling.Disallow, RespectRequiredConstructorParameters = true, RespectNullableAnnotations = true };
    private static readonly JsonSerializerOptions ResponseJson = new() { UnmappedMemberHandling = JsonUnmappedMemberHandling.Disallow, RespectRequiredConstructorParameters = true, RespectNullableAnnotations = true, DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull };
    [DllImport("user32.dll")] private static extern bool IsWindow(IntPtr hWnd);
    [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);

    internal sealed class SessionState
    {
        internal byte[]? Key;
        internal int LastSequence;
        internal string? Owner;
        internal string? SessionId;
        internal ReservationState? Lease;
    }
    internal sealed class ReservationState
    {
        internal required string LeaseId { get; init; }
        internal required long LeaseGeneration { get; init; }
        internal required string ActionDigest { get; init; }
        internal required string TargetIdentity { get; init; }
        internal required string DocumentRef { get; init; }
        internal required string ControlRef { get; init; }
        internal required long ExpiresAtMonoMs { get; init; }
    }

    internal static async Task<int> RunAsync(Stream input, Stream output)
    {
        var state = new SessionState();
        try
        {
            while (await NativeWire.ReadFrame(input, 64 * 1024) is { } bytes)
            {
                var response = Dispatch(bytes, state);
                await WriteResponse(output, response);
            }
            return 0;
        }
        catch (Exception ex) when (ex is IOException or InvalidDataException or JsonException or ArgumentException) { return 4; }
        finally { if (state.Key is not null) CryptographicOperations.ZeroMemory(state.Key); }
    }

    private static async Task WriteResponse(Stream output, LocalSemanticResponse response)
    {
        byte[] body = JsonSerializer.SerializeToUtf8Bytes(response, ResponseJson);
        if (body.Length is 0 or > 256 * 1024) throw new InvalidDataException();
        byte[] header = new byte[4];
        System.Buffers.Binary.BinaryPrimitives.WriteUInt32BigEndian(header, (uint)body.Length);
        await output.WriteAsync(header);
        await output.WriteAsync(body);
        await output.FlushAsync();
    }

    private static LocalSemanticResponse Refuse(string session, string owner, int sequence, string command, string code, string status = "denied")
        => new(LocalSemanticProtocol.Version, session, owner, sequence, command, LocalSemanticProtocol.Method, status, code);

    internal static LocalSemanticResponse Dispatch(byte[] bytes, SessionState state)
    {
        int sequence = 0; string command = "unknown", session = "", owner = "";
        try
        {
            using var doc = JsonDocument.Parse(bytes, new JsonDocumentOptions { MaxDepth = 16, AllowDuplicateProperties = false });
            var root = doc.RootElement;
            if (root.ValueKind != JsonValueKind.Object) return Refuse(session, owner, sequence, command, "ENVELOPE_INVALID");
            foreach (var property in root.EnumerateObject()) if (property.Name is not ("request" or "signature" or "channelKey")) return Refuse(session, owner, sequence, command, "ENVELOPE_EXTRA_FIELD");
            if (!root.TryGetProperty("request", out var requestElement) || requestElement.ValueKind != JsonValueKind.Object) return Refuse(session, owner, sequence, command, "ENVELOPE_INVALID");
            if (!ValidateRequestShape(requestElement, out var shapeError)) return Refuse(session, owner, sequence, command, shapeError);
            var request = requestElement.Deserialize<LocalSemanticRequest>(RequestJson)!;
            session = request.Session; owner = request.Owner; sequence = request.Sequence; command = request.Command;
            if (request.Version != LocalSemanticProtocol.Version) return Refuse(session, owner, sequence, command, "PROTOCOL_VERSION_MISMATCH");
            if (LocalSemanticProtocol.ForegroundCommands.Contains(request.Command)) return Refuse(session, owner, sequence, command, "FOREGROUND_INPUT_NOT_ALLOWED");
            if (!LocalSemanticProtocol.Commands.Contains(request.Command)) return Refuse(session, owner, sequence, command, "UNKNOWN_COMMAND");
            if (request.Method != LocalSemanticProtocol.Method) return Refuse(session, owner, sequence, command, "METHOD_MISMATCH");
            if (!LocalSemanticProtocol.Text(request.Session, 128) || !LocalSemanticProtocol.Text(request.Owner, 128) || !LocalSemanticProtocol.Hex(request.Owner, 32) || !LocalSemanticProtocol.SafePositive(request.Sequence))
                return Refuse(session, owner, sequence, command, "IDENTITY_INVALID");
            if (!LocalSemanticProtocol.Text(request.Environment, 128) || !LocalSemanticProtocol.Text(request.Operation, 64) || !LocalSemanticProtocol.Text(request.DocumentRef, 160) || !LocalSemanticProtocol.Text(request.ControlRef, 160))
                return Refuse(session, owner, sequence, command, "BINDING_INVALID");
            if (request.Target is null || !LocalSemanticProtocol.Text(request.Target.App, 256) || !LocalSemanticProtocol.SafePositive(request.Target.ProcessId) ||
                !LocalSemanticProtocol.Ticks(request.Target.ProcessStartUtcTicks, out _) || !LocalSemanticProtocol.Handle(request.Target.WindowHandle, out _))
                return Refuse(session, owner, sequence, command, "TARGET_INVALID");
            if (request.DeadlineMonoMs <= 0) return Refuse(session, owner, sequence, command, "DEADLINE_INVALID");
            long now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
            if (command == "hello")
            {
                if (state.Owner is not null) return Refuse(session, owner, sequence, command, "ALREADY_GREETED");
                if (!root.TryGetProperty("channelKey", out var keyEl) || keyEl.ValueKind != JsonValueKind.String || !LocalSemanticProtocol.Hex(keyEl.GetString(), 64)) return Refuse(session, owner, sequence, command, "KEY_REQUIRED");
                if (request.Sequence != 1) return Refuse(session, owner, sequence, command, "SEQUENCE_MISMATCH");
                state.Key = Convert.FromHexString(keyEl.GetString()!);
                state.Owner = request.Owner; state.SessionId = request.Session; state.LastSequence = request.Sequence;
                return new(LocalSemanticProtocol.Version, request.Session, request.Owner, request.Sequence, request.Command, request.Method, "ok", "LOCAL_SEMANTIC_READY",
                    Receipt(request), new { method = LocalSemanticProtocol.Method, version = LocalSemanticProtocol.Version, zeroGrant = true, capabilities = new { method = LocalSemanticProtocol.Method, inspect = true, setEmptyText = true, compare = true, verify = true, reserve = true, release = true, keyboardFidelity = false, pointer = false, foreground = false, clipboard = false, screenshots = false } });
            }
            if (command == "status")
            {
                if (request.Sequence != state.LastSequence + 1) return Refuse(session, owner, sequence, command, "SEQUENCE_MISMATCH");
                state.LastSequence = request.Sequence;
                return new(LocalSemanticProtocol.Version, request.Session, request.Owner, request.Sequence, request.Command, request.Method, "ok", "ZERO_GRANT_STATUS", Receipt(request), new { grants = 0, method = LocalSemanticProtocol.Method, supportedOperations = Array.Empty<string>() });
            }
            if (request.DeadlineMonoMs <= now) return Refuse(session, owner, sequence, command, "DEADLINE_EXPIRED");
            if (request.DeadlineMonoMs - now > 30_000) return Refuse(session, owner, sequence, command, "DEADLINE_TOO_FAR");
            if (state.Key is null || state.Owner != request.Owner || state.SessionId != request.Session) return Refuse(session, owner, sequence, command, "NOT_GREETED");
            if (!root.TryGetProperty("signature", out var sigEl) || sigEl.ValueKind != JsonValueKind.String || !LocalSemanticProtocol.Hex(sigEl.GetString(), 64)) return Refuse(session, owner, sequence, command, "AUTHENTICATION_FAILED");
            string signature = sigEl.GetString()!;
            string expected = LocalSemanticProtocol.Sign(request, state.Key);
            if (!CryptographicOperations.FixedTimeEquals(Encoding.ASCII.GetBytes(expected), Encoding.ASCII.GetBytes(signature))) return Refuse(session, owner, sequence, command, "AUTHENTICATION_FAILED");
            if (request.Sequence == state.LastSequence) return Refuse(session, owner, sequence, command, "REPLAY_REJECTED");
            if (request.Sequence != state.LastSequence + 1) return Refuse(session, owner, sequence, command, "SEQUENCE_MISMATCH");
            if (command == "reserve")
            {
                if (!LocalSemanticProtocol.Hex(request.LeaseId, 64) || request.LeaseGeneration is not > 0 || !LocalSemanticProtocol.Hex(request.ActionDigest, 64)) return Refuse(session, owner, sequence, command, "LEASE_BINDING_REQUIRED");
            }
            else if (command is "act-set-empty-text" or "compare" or "verify" or "release" or "cancel")
            {
                if (!LocalSemanticProtocol.Hex(request.LeaseId, 64) || request.LeaseGeneration is not > 0) return Refuse(session, owner, sequence, command, "LEASE_BINDING_REQUIRED");
                if (state.Lease is null || state.Lease.LeaseId != request.LeaseId || state.Lease.LeaseGeneration != request.LeaseGeneration || state.Lease.ActionDigest != request.ActionDigest) return Refuse(session, owner, sequence, command, "LEASE_SCOPE_MISMATCH");
                if (state.Lease.ExpiresAtMonoMs <= now) return Refuse(session, owner, sequence, command, "LEASE_EXPIRED");
            }
            if (command == "act-set-empty-text" && (request.Payload is null || string.IsNullOrEmpty(request.Payload.Text) || request.Payload.Text.Length > 4096 || request.Payload.Text.Contains('\0'))) return Refuse(session, owner, sequence, command, "PAYLOAD_INVALID");
            if (command == "act-set-empty-text" && request.Payload?.ExpectedValue != "") return Refuse(session, owner, sequence, command, "SET_TEXT_REQUIRES_CONFIRMED_EMPTY");
            state.LastSequence = request.Sequence;
            return Execute(request, state, now);
        }
        catch (JsonException) { return Refuse(session, owner, sequence, command, "MALFORMED_FRAME"); }
        catch (InvalidOperationException ex) when (LocalSemanticProtocol.Text(ex.Message, 64)) { return Refuse(session, owner, sequence, command, ex.Message); }
        catch { return Refuse(session, owner, sequence, command, "SEMANTIC_WORKER_FAILED", "error"); }
    }

    private static bool ValidateRequestShape(JsonElement element, out string code)
    {
        string[] allowed = ["version", "session", "owner", "sequence", "command", "method", "environment", "operation", "target", "documentRef", "controlRef", "leaseId", "leaseGeneration", "actionDigest", "deadlineMonoMs", "payload"];
        string[] required = ["version", "session", "owner", "sequence", "command", "method", "environment", "operation", "target", "documentRef", "controlRef", "deadlineMonoMs"];
        var names = new HashSet<string>();
        foreach (var property in element.EnumerateObject())
        {
            if (!allowed.Contains(property.Name)) { code = "EXTRA_FIELD"; return false; }
            if (!names.Add(property.Name)) { code = "DUPLICATE_FIELD"; return false; }
        }
        if (required.Any(name => !names.Contains(name))) { code = "MISSING_FIELD"; return false; }
        if (!element.TryGetProperty("target", out var target) || target.ValueKind != JsonValueKind.Object) { code = "TARGET_INVALID"; return false; }
        string[] targetFields = ["app", "processId", "processStartUtcTicks", "windowHandle"];
        var targetNames = new HashSet<string>();
        foreach (var property in target.EnumerateObject())
        {
            if (!targetFields.Contains(property.Name) || !targetNames.Add(property.Name)) { code = "TARGET_INVALID"; return false; }
        }
        if (targetFields.Any(name => !targetNames.Contains(name))) { code = "TARGET_INVALID"; return false; }
        if (element.TryGetProperty("payload", out var payload) && payload.ValueKind != JsonValueKind.Null)
        {
            if (payload.ValueKind != JsonValueKind.Object) { code = "PAYLOAD_INVALID"; return false; }
            string[] payloadFields = ["text", "expectedValue", "compareValue", "action"];
            foreach (var property in payload.EnumerateObject()) if (!payloadFields.Contains(property.Name)) { code = "PAYLOAD_INVALID"; return false; }
            if (!payload.EnumerateObject().Any()) { code = "PAYLOAD_INVALID"; return false; }
        }
        code = ""; return true;
    }

    private static LocalSemanticReceiptDto Receipt(LocalSemanticRequest request) => new(
        request.Method, request.Command, request.Sequence, LocalSemanticProtocol.TargetIdentity(request.Target),
        request.Environment, request.LeaseId, request.LeaseGeneration, request.ActionDigest);

    private static LocalSemanticResponse Ok(LocalSemanticRequest request, string code, object? payload) =>
        new(LocalSemanticProtocol.Version, request.Session, request.Owner, request.Sequence, request.Command, request.Method, "ok", code, Receipt(request), payload);

    private static LocalSemanticResponse Execute(LocalSemanticRequest request, SessionState state, long now)
    {
        switch (request.Command)
        {
            case "inspect":
            {
                var snapshot = RunUia(() => ObserveLocalEditor(request), out var error);
                if (snapshot is null) return Refuse(request.Session, request.Owner, request.Sequence, request.Command, error ?? "LOCAL_UI_UNAVAILABLE");
                if (!ReferenceMatches(request, snapshot)) return Refuse(request.Session, request.Owner, request.Sequence, request.Command, "REFERENCE_MISMATCH");
                return Ok(request, "LOCAL_SEMANTIC_OBSERVED", new { observation = Observation(request, snapshot, now) });
            }
            case "reserve":
            {
                var snapshot = RunUia(() => ObserveLocalEditor(request), out var error);
                if (snapshot is null) return Refuse(request.Session, request.Owner, request.Sequence, request.Command, error ?? "LOCAL_UI_UNAVAILABLE");
                if (!ReferenceMatches(request, snapshot)) return Refuse(request.Session, request.Owner, request.Sequence, request.Command, "REFERENCE_MISMATCH");
                if (!snapshot.Unique) return Refuse(request.Session, request.Owner, request.Sequence, request.Command, "LOCAL_EDITOR_AMBIGUOUS");
                long expires = Math.Min(request.DeadlineMonoMs, now + 30_000);
                var lease = new ReservationState
                {
                    LeaseId = request.LeaseId!, LeaseGeneration = request.LeaseGeneration!.Value, ActionDigest = request.ActionDigest!,
                    TargetIdentity = LocalSemanticProtocol.TargetIdentity(request.Target), DocumentRef = snapshot.DocumentRef, ControlRef = snapshot.ControlRef,
                    ExpiresAtMonoMs = expires
                };
                state.Lease = lease;
                return Ok(request, "LOCAL_SEMANTIC_RESERVED", new { ack = new { leaseId = lease.LeaseId, leaseGeneration = lease.LeaseGeneration, targetIdentity = lease.TargetIdentity, documentRef = lease.DocumentRef, controlRef = lease.ControlRef, expiresAtMonoMs = lease.ExpiresAtMonoMs, surfaces = new[] { "window", "editor" }, previousState = "enabled" } });
            }
            case "act-set-empty-text":
            {
                var before = RunUia(() => ObserveLocalEditor(request), out var error);
                if (before is null) return Refuse(request.Session, request.Owner, request.Sequence, request.Command, error ?? "LOCAL_UI_UNAVAILABLE");
                if (!ReferenceMatches(request, before)) return Refuse(request.Session, request.Owner, request.Sequence, request.Command, "REFERENCE_MISMATCH");
                if (!before.Unique) return Refuse(request.Session, request.Owner, request.Sequence, request.Command, "LOCAL_EDITOR_AMBIGUOUS");
                if (before.Password) return Refuse(request.Session, request.Owner, request.Sequence, request.Command, "LOCAL_EDITOR_PASSWORD_PROTECTED");
                if (before.Modal) return Refuse(request.Session, request.Owner, request.Sequence, request.Command, "LOCAL_MODAL_PRESENT");
                if (!before.Writable) return Refuse(request.Session, request.Owner, request.Sequence, request.Command, "LOCAL_EDITOR_NOT_WRITABLE");
                if (!before.Empty || before.Value.Length != 0) return Refuse(request.Session, request.Owner, request.Sequence, request.Command, "SET_TEXT_REQUIRES_CONFIRMED_EMPTY");
                var applied = RunUia(() => SetLocalEditorText(request, before, request.Payload!.Text!), out var writeError);
                if (applied is null) return new(LocalSemanticProtocol.Version, request.Session, request.Owner, request.Sequence, request.Command, request.Method, "error", writeError ?? "LOCAL_SEMANTIC_WRITE_UNCERTAIN", Receipt(request));
                var after = RunUia(() => ObserveLocalEditor(request), out var verifyError);
                if (after is null) return new(LocalSemanticProtocol.Version, request.Session, request.Owner, request.Sequence, request.Command, request.Method, "error", verifyError ?? "LOCAL_VERIFY_OBSERVATION_FAILED", Receipt(request));
                bool verified = after.Unique && after.ControlRef == before.ControlRef && after.DocumentRef == before.DocumentRef && after.Value == request.Payload!.Text;
                string digest = LocalSemanticProtocol.Sha256Hex(after.Value);
                return Ok(request, verified ? "LOCAL_TEXT_VERIFIED" : "LOCAL_TEXT_UNVERIFIED", new { dispatched = true, verified, valueDigest = digest, length = after.ValueLength, postcondition = verified ? "verified" : "failed" });
            }
            case "compare":
            case "verify":
            {
                var snapshot = RunUia(() => ObserveLocalEditor(request), out var error);
                if (snapshot is null) return Refuse(request.Session, request.Owner, request.Sequence, request.Command, error ?? "LOCAL_UI_UNAVAILABLE");
                if (!ReferenceMatches(request, snapshot)) return Refuse(request.Session, request.Owner, request.Sequence, request.Command, "REFERENCE_MISMATCH");
                string expected = request.Command == "compare" ? (request.Payload?.CompareValue ?? "") : (request.Payload?.ExpectedValue ?? "");
                bool matches = snapshot.Unique && snapshot.Value == expected;
                return Ok(request, matches ? "LOCAL_SEMANTIC_MATCH" : "LOCAL_SEMANTIC_MISMATCH", new
                {
                    matches, empty = snapshot.Empty, valueDigest = snapshot.ValueDigest, length = snapshot.ValueLength,
                    documentRef = snapshot.DocumentRef, controlRef = snapshot.ControlRef, verified = matches && snapshot.Unique
                });
            }
            case "cancel":
            {
                state.Lease = null;
                return Ok(request, "LOCAL_SEMANTIC_CANCELLED", new { cancelled = true });
            }
            case "release":
            {
                if (state.Lease is null) return Ok(request, "LOCAL_SEMANTIC_RELEASED", new { released = true, targetUsable = true, heldInput = false, verified = true });
                var snapshot = RunUia(() => ObserveLocalEditor(request), out _);
                state.Lease = null;
                bool usable = snapshot is not null;
                return Ok(request, "LOCAL_SEMANTIC_RELEASED", new { released = true, targetUsable = usable, heldInput = false, verified = usable });
            }
            default: return Refuse(request.Session, request.Owner, request.Sequence, request.Command, "UNKNOWN_COMMAND");
        }
    }

    private static bool ReferenceMatches(LocalSemanticRequest request, LocalSemanticEditorSnapshot snapshot) =>
        (request.DocumentRef is "discover" or "auto" || request.DocumentRef == snapshot.DocumentRef) &&
        (request.ControlRef is "discover" or "auto" || request.ControlRef == snapshot.ControlRef);

    private static object Observation(LocalSemanticRequest request, LocalSemanticEditorSnapshot snapshot, long now) => new LocalSemanticObservationDto(
        LocalSemanticProtocol.TargetIdentity(request.Target), snapshot.DocumentRef, snapshot.ControlRef, snapshot.ControlType,
        snapshot.Unique, snapshot.Writable, snapshot.Empty, snapshot.Password, snapshot.Modal, snapshot.ValueLength, snapshot.ValueDigest,
        snapshot.AncestryDigest, now, now + 10_000);

    private static T? RunUia<T>(Func<T?> operation, out string? error) where T : class
    {
        T? result = null; string? failure = null;
        var thread = new Thread(() =>
        {
            try { result = operation(); }
            catch (ElementNotAvailableException) { failure = "STALE_WINDOW"; }
            catch (UnauthorizedAccessException) { failure = "UIA_ACCESS_DENIED"; }
            catch (InvalidOperationException ex) when (LocalSemanticProtocol.Text(ex.Message, 64)) { failure = ex.Message; }
            catch (COMException) { failure = "UIA_UNAVAILABLE"; }
            catch { failure = "LOCAL_UI_UNAVAILABLE"; }
        });
        thread.SetApartmentState(ApartmentState.MTA);
        thread.IsBackground = true;
        thread.Start();
        if (!thread.Join(OperationBudget)) { error = "LOCAL_UI_TIMEOUT"; return null; }
        error = failure;
        return result;
    }

    private static string AncestryPath(AutomationElement element)
    {
        var parts = new List<string>();
        try
        {
            var node = element;
            for (int depth = 0; depth < 16 && node is not null; depth++)
            {
                string rid = string.Join(".", node.GetRuntimeId() ?? Array.Empty<int>());
                string type = "unknown";
                bool selected = false;
                try { type = node.Current.ControlType?.ProgrammaticName ?? "unknown"; } catch { }
                try
                {
                    if (node.TryGetCurrentPattern(SelectionItemPattern.Pattern, out var selection))
                        selected = ((SelectionItemPattern)selection).Current.IsSelected;
                }
                catch { }
                parts.Add($"{rid}:{type}:{(selected ? "selected" : "")}");
                try { node = TreeWalker.ControlViewWalker.GetParent(node); } catch { break; }
                if (node is null || Equals(node, AutomationElement.RootElement)) break;
            }
        }
        catch { }
        return string.Join("/", parts);
    }

    private static LocalSemanticEditorSnapshot? ObserveLocalEditor(LocalSemanticRequest request)
    {
        ValidateBoundTarget(request.Target);
        var root = AutomationElement.FromHandle(new IntPtr(LocalSemanticProtocol.Handle(request.Target.WindowHandle, out long hwnd) ? hwnd : throw new InvalidOperationException("TARGET_INVALID")));
        if (root is null) throw new InvalidOperationException("APPROVED_TARGET_WINDOW_NOT_FOUND");
        if (root.Current.ProcessId != request.Target.ProcessId) throw new InvalidOperationException("APPROVED_TARGET_IDENTITY_MISMATCH");
        var controls = new List<AutomationElement>();
        bool password = false, modal = false, truncated = false;
        var timer = Stopwatch.StartNew();
        int visited = 0;
        void Walk(AutomationElement element, int depth)
        {
            if (depth > MaxDepth || visited >= MaxNodes || timer.Elapsed > OperationBudget) { truncated = true; return; }
            visited++;
            try
            {
                var info = element.Current;
                if (info.IsPassword) password = true;
                if (depth > 0 && info.ControlType == ControlType.Window && element.TryGetCurrentPattern(WindowPattern.Pattern, out var windowPattern))
                {
                    try { if (((WindowPattern)windowPattern).Current.IsModal) modal = true; } catch { }
                }
                if ((info.ControlType == ControlType.Edit || info.ControlType == ControlType.Document) && element.TryGetCurrentPattern(ValuePattern.Pattern, out _)) controls.Add(element);
                var walker = TreeWalker.ControlViewWalker;
                for (var child = walker.GetFirstChild(element); child is not null; child = walker.GetNextSibling(child))
                {
                    if (visited >= MaxNodes) { truncated = true; break; }
                    Walk(child, depth + 1);
                }
            }
            catch (ElementNotAvailableException) { truncated = true; }
        }
        Walk(root, 0);
        if (truncated) throw new InvalidOperationException("LOCAL_UIA_BOUNDS_EXCEEDED");
        string zero = new('0', 64);
        if (modal) return new LocalSemanticEditorSnapshot { DocumentRef = zero, ControlRef = zero, ControlType = "none", Unique = false, Writable = false, Value = "", Password = password, Modal = true, AncestryDigest = zero };
        if (controls.Count != 1) return new LocalSemanticEditorSnapshot { DocumentRef = zero, ControlRef = zero, ControlType = "none", Unique = false, Writable = false, Value = "", Password = password, Modal = modal, AncestryDigest = zero };
        var control = controls[0];
        var c = control.Current;
        var valuePattern = (ValuePattern)control.GetCurrentPattern(ValuePattern.Pattern);
        string value = valuePattern.Current.Value ?? "";
        int[] runtimeId = control.GetRuntimeId() ?? [];
        string runtimeText = string.Join(".", runtimeId);
        // Empty runtime identity cannot bind a recipient across writes; refuse rather than write blind.
        if (runtimeId.Length == 0 || string.IsNullOrEmpty(runtimeText)) throw new InvalidOperationException("LOCAL_EDITOR_IDENTITY_MISSING");
        string ancestryPath = AncestryPath(control);
        string ancestry = LocalSemanticProtocol.Sha256Hex($"{request.Target.App.ToUpperInvariant()}:{request.Target.WindowHandle}:{ancestryPath}");
        string controlRef = LocalSemanticProtocol.Sha256Hex($"{request.Target.WindowHandle}:{runtimeText}:{c.ControlType?.ProgrammaticName}:{ancestry}");
        string documentRef = LocalSemanticProtocol.Sha256Hex($"{request.Target.WindowHandle}:{request.Target.ProcessId}:{request.Target.ProcessStartUtcTicks}:{c.ControlType?.ProgrammaticName}:{ancestryPath}");
        bool writable = c.IsEnabled && !valuePattern.Current.IsReadOnly;
        return new LocalSemanticEditorSnapshot { DocumentRef = documentRef, ControlRef = controlRef, ControlType = c.ControlType?.ProgrammaticName ?? "Edit", Unique = true, Writable = writable, Value = value, Password = password || c.IsPassword, Modal = modal, AncestryDigest = ancestry };
    }

    private static LocalSemanticEditorSnapshot? SetLocalEditorText(LocalSemanticRequest request, LocalSemanticEditorSnapshot before, string text)
    {
        ValidateBoundTarget(request.Target);
        var root = AutomationElement.FromHandle(new IntPtr(LocalSemanticProtocol.Handle(request.Target.WindowHandle, out long hwnd) ? hwnd : throw new InvalidOperationException("TARGET_INVALID")));
        if (root.Current.ProcessId != request.Target.ProcessId) throw new InvalidOperationException("APPROVED_TARGET_IDENTITY_MISMATCH");
        var controls = new List<AutomationElement>();
        void Walk(AutomationElement element, int depth)
        {
            if (depth > MaxDepth || controls.Count > 2) return;
            try
            {
                if ((element.Current.ControlType == ControlType.Edit || element.Current.ControlType == ControlType.Document) && element.TryGetCurrentPattern(ValuePattern.Pattern, out _)) controls.Add(element);
                var walker = TreeWalker.ControlViewWalker;
                for (var child = walker.GetFirstChild(element); child is not null; child = walker.GetNextSibling(child)) Walk(child, depth + 1);
            }
            catch (ElementNotAvailableException) { throw new InvalidOperationException("STALE_WINDOW"); }
        }
        Walk(root, 0);
        if (controls.Count != 1) throw new InvalidOperationException("LOCAL_EDITOR_AMBIGUOUS");
        var control = controls[0];
        var info = control.Current;
        // Re-resolve the exact recipient at the write boundary: a swapped control, tab
        // switch or changed document identity refuses before any value is written.
        int[] runtimeId = control.GetRuntimeId() ?? [];
        string runtimeText = string.Join(".", runtimeId);
        if (runtimeId.Length == 0 || string.IsNullOrEmpty(runtimeText)) throw new InvalidOperationException("LOCAL_EDITOR_IDENTITY_MISSING");
        string ancestryPath = AncestryPath(control);
        string ancestry = LocalSemanticProtocol.Sha256Hex($"{request.Target.App.ToUpperInvariant()}:{request.Target.WindowHandle}:{ancestryPath}");
        string controlRef = LocalSemanticProtocol.Sha256Hex($"{request.Target.WindowHandle}:{runtimeText}:{info.ControlType?.ProgrammaticName}:{ancestry}");
        string documentRef = LocalSemanticProtocol.Sha256Hex($"{request.Target.WindowHandle}:{request.Target.ProcessId}:{request.Target.ProcessStartUtcTicks}:{info.ControlType?.ProgrammaticName}:{ancestryPath}");
        if (controlRef != before.ControlRef || documentRef != before.DocumentRef) throw new InvalidOperationException("LOCAL_DOCUMENT_IDENTITY_CHANGED");
        if (info.IsPassword || !info.IsEnabled) throw new InvalidOperationException("LOCAL_EDITOR_NOT_WRITABLE");
        var pattern = (ValuePattern)control.GetCurrentPattern(ValuePattern.Pattern);
        if (pattern.Current.IsReadOnly || pattern.Current.Value != "") throw new InvalidOperationException("SET_TEXT_REQUIRES_CONFIRMED_EMPTY");
        pattern.SetValue(text);
        return before;
    }

    private static void ValidateBoundTarget(LocalSemanticTargetDto target)
    {
        if (!LocalSemanticProtocol.Handle(target.WindowHandle, out long hwnd)) throw new InvalidOperationException("TARGET_INVALID");
        var handle = new IntPtr(hwnd);
        if (!IsWindow(handle)) throw new InvalidOperationException("APPROVED_TARGET_WINDOW_NOT_FOUND");
        GetWindowThreadProcessId(handle, out uint pid);
        if (pid != target.ProcessId) throw new InvalidOperationException("APPROVED_TARGET_IDENTITY_MISMATCH");
        try
        {
            using var process = Process.GetProcessById(target.ProcessId);
            if (!LocalSemanticProtocol.Ticks(target.ProcessStartUtcTicks, out long expected) || process.StartTime.ToUniversalTime().Ticks != expected)
                throw new InvalidOperationException("APPROVED_TARGET_IDENTITY_MISMATCH");
        }
        catch (ArgumentException) { throw new InvalidOperationException("APPROVED_TARGET_WINDOW_NOT_FOUND"); }
    }
}
