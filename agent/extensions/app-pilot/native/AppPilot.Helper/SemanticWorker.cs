using System.Diagnostics;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;
using System.Windows.Automation;

namespace AppPilot.Helper;

/// <summary>Closed local semantic protocol v2 helpers shared with the TypeScript client and contract tests.</summary>
internal static class LocalSemanticProtocol
{
    internal const int Version = 2;
    internal const string Method = "local-uia";
    internal static readonly string[] BackgroundActions = ["invoke", "toggle", "select", "expand-collapse", "set-value", "scroll", "read", "wait"];
    internal static readonly string[] Commands = ["hello", "status", "reserve", "inspect", "act-set-empty-text", "compare", "verify", "release", "cancel", .. BackgroundActions];
    internal static readonly string[] ForegroundCommands = ["input", "type", "key", "chord", "click", "doubleClick", "rightClick", "drag", "move", "focus", "pointer", "clipboard", "screenshot", "SetForegroundWindow", "window-message", "pointer-scroll", "wheelScroll"];
    // The peer signs JSON.stringify of a fixed array. Even UnsafeRelaxedJsonEscaping
    // escapes astral characters and some spaces, producing different UTF-8 bytes.
    // Apply the peer's exact string escaping rules only to these canonical arrays.
    private static readonly JsonSerializerOptions CanonicalJson = new() { Converters = { new CanonicalStringConverter() } };

    private sealed class CanonicalStringConverter : JsonConverter<string>
    {
        public override string? Read(ref Utf8JsonReader reader, Type type, JsonSerializerOptions options) => reader.GetString();

        public override void Write(Utf8JsonWriter writer, string value, JsonSerializerOptions options)
        {
            var text = new StringBuilder(value.Length + 2).Append('"');
            foreach (char c in value)
            {
                switch (c)
                {
                    case '"': text.Append("\\\""); break;
                    case '\\': text.Append("\\\\"); break;
                    case '\b': text.Append("\\b"); break;
                    case '\f': text.Append("\\f"); break;
                    case '\n': text.Append("\\n"); break;
                    case '\r': text.Append("\\r"); break;
                    case '\t': text.Append("\\t"); break;
                    case < ' ': text.Append("\\u").Append(((int)c).ToString("x4", CultureInfo.InvariantCulture)); break;
                    default: text.Append(c); break;
                }
            }
            writer.WriteRawValue(text.Append('"').ToString());
        }
    }

    internal static string Canonical(LocalSemanticRequest request)
    {
        object?[]? payload = request.Payload is null ? null : new object?[]
        {
            request.Payload.Text, request.Payload.ExpectedValue, request.Payload.CompareValue,
            request.Payload.Action, request.Payload.Value, request.Payload.Option, request.Payload.Amount
        };
        object?[] value =
        [
            request.Version, request.Session, request.Owner, request.Sequence, request.Command, request.Method,
            request.Environment, request.Operation,
            new object?[] { request.Target.App, request.Target.ProcessId, request.Target.ProcessStartUtcTicks, request.Target.WindowHandle },
            request.DocumentRef, request.ControlRef, request.SceneRevision, request.NodeRef, request.TargetIdentity,
            request.LeaseId, request.LeaseGeneration,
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
    internal static bool OptionalText(string? value, int max = 256) => value is null || Text(value, max);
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

    /// <summary>Bounded, control-character-free label/value text; passwords are always redacted.</summary>
    internal static (string Text, bool Truncated) BoundedText(string? value, int maxChars, bool password)
    {
        if (password) return ("[REDACTED]", false);
        if (string.IsNullOrEmpty(value)) return ("", false);
        var builder = new StringBuilder(Math.Min(value.Length, maxChars));
        int runes = 0;
        bool truncated = false;
        foreach (var rune in value.EnumerateRunes())
        {
            if (rune.Value is < 0x20 or 0x7f) continue;
            if (runes >= maxChars) { truncated = true; break; }
            builder.Append(rune.ToString());
            runes++;
        }
        return (builder.ToString(), truncated);
    }

    internal static string? ValidateCommandPayload(LocalSemanticRequest request)
    {
        var payload = request.Payload;
        switch (request.Command)
        {
            case "act-set-empty-text":
                if (payload is null || string.IsNullOrEmpty(payload.Text) || payload.Text.Length > 4096 || payload.Text.Contains('\0')) return "PAYLOAD_INVALID";
                if (payload.ExpectedValue != "") return "SET_TEXT_REQUIRES_CONFIRMED_EMPTY";
                return null;
            case "set-value":
                if (payload is null || payload.Value is null || payload.ExpectedValue is null || payload.Value.Length > 4096 || payload.ExpectedValue.Length > 4096) return "PAYLOAD_INVALID";
                return null;
            case "scroll":
                if (payload is null || payload.Amount is null || payload.Amount == 0 || Math.Abs(payload.Amount.Value) > 10_000) return "PAYLOAD_INVALID";
                if (payload.Action is not null && payload.Action is not ("vertical" or "horizontal")) return "PAYLOAD_INVALID";
                return null;
            case "wait":
                if (payload?.Amount is < 0 or > 30_000) return "PAYLOAD_INVALID";
                if (payload?.Action is not null && !Text(payload.Action, 32)) return "PAYLOAD_INVALID";
                return null;
            case "expand-collapse":
                if (payload?.Action is not null && payload.Action is not ("expand" or "collapse" or "toggle")) return "PAYLOAD_INVALID";
                return null;
            case "select":
                if (payload?.Option is not null && (payload.Option.Length == 0 || payload.Option.Length > 4096)) return "PAYLOAD_INVALID";
                if (payload?.Value is not null && payload.Value.Length > 4096) return "PAYLOAD_INVALID";
                if (payload?.Action is not null && !Text(payload.Action, 32)) return "PAYLOAD_INVALID";
                return null;
            case "invoke":
            case "toggle":
            case "read":
                if (payload?.Action is not null && !Text(payload.Action, 32)) return "PAYLOAD_INVALID";
                return null;
            default:
                return null;
        }
    }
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
    [property: JsonPropertyName("action")] string? Action = null,
    [property: JsonPropertyName("value")] string? Value = null,
    [property: JsonPropertyName("option")] string? Option = null,
    [property: JsonPropertyName("amount")] long? Amount = null);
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
    [property: JsonPropertyName("sceneRevision")] string? SceneRevision = null,
    [property: JsonPropertyName("nodeRef")] string? NodeRef = null,
    [property: JsonPropertyName("targetIdentity")] string? TargetIdentity = null,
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
internal sealed record LocalSemanticBoundsDto(
    [property: JsonPropertyName("x")] int X,
    [property: JsonPropertyName("y")] int Y,
    [property: JsonPropertyName("width")] int Width,
    [property: JsonPropertyName("height")] int Height);
internal sealed record LocalSemanticNodeDto(
    [property: JsonPropertyName("nodeRef")] string NodeRef,
    [property: JsonPropertyName("parentRef")] string? ParentRef,
    [property: JsonPropertyName("controlType")] string ControlType,
    [property: JsonPropertyName("role")] string Role,
    [property: JsonPropertyName("name")] string Name,
    [property: JsonPropertyName("nameTruncated")] bool NameTruncated,
    [property: JsonPropertyName("bounds")] LocalSemanticBoundsDto? Bounds,
    [property: JsonPropertyName("enabled")] bool Enabled,
    [property: JsonPropertyName("offscreen")] bool Offscreen,
    [property: JsonPropertyName("focused")] bool Focused,
    [property: JsonPropertyName("password")] bool Password,
    [property: JsonPropertyName("editable")] bool Editable,
    [property: JsonPropertyName("readOnly")] bool ReadOnly,
    [property: JsonPropertyName("patterns")] string[] Patterns,
    [property: JsonPropertyName("toggleState")] string? ToggleState,
    [property: JsonPropertyName("selectionState")] string? SelectionState,
    [property: JsonPropertyName("expandState")] string? ExpandState,
    [property: JsonPropertyName("modal")] bool Modal,
    [property: JsonPropertyName("ownedDialog")] bool OwnedDialog,
    [property: JsonPropertyName("documentRef")] string DocumentRef,
    [property: JsonPropertyName("tabRef")] string? TabRef,
    [property: JsonPropertyName("ancestryDigest")] string AncestryDigest,
    [property: JsonPropertyName("depth")] int Depth,
    [property: JsonPropertyName("value")] string? Value,
    [property: JsonPropertyName("valueRedacted")] bool ValueRedacted,
    [property: JsonPropertyName("valueTruncated")] bool ValueTruncated,
    [property: JsonPropertyName("valueAccessible")] bool ValueAccessible,
    [property: JsonPropertyName("valueLength")] int ValueLength,
    [property: JsonPropertyName("valueDigest")] string ValueDigest);
internal sealed record LocalSemanticTreeLimitsDto(
    [property: JsonPropertyName("maxNodes")] int MaxNodes,
    [property: JsonPropertyName("maxDepth")] int MaxDepth,
    [property: JsonPropertyName("maxTextChars")] int MaxTextChars,
    [property: JsonPropertyName("maxResponseBytes")] int MaxResponseBytes,
    [property: JsonPropertyName("timeMs")] int TimeMs);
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
    [property: JsonPropertyName("expiresAtMonoMs")] long ExpiresAtMonoMs,
    [property: JsonPropertyName("sceneRevision")] string SceneRevision,
    [property: JsonPropertyName("nodes")] LocalSemanticNodeDto[] Nodes,
    [property: JsonPropertyName("nodeCount")] int NodeCount,
    [property: JsonPropertyName("truncated")] bool Truncated,
    [property: JsonPropertyName("truncation")] string[] Truncation,
    [property: JsonPropertyName("modalPresent")] bool ModalPresent,
    [property: JsonPropertyName("modalRef")] string? ModalRef,
    [property: JsonPropertyName("limits")] LocalSemanticTreeLimitsDto Limits);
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

internal sealed class SemanticTreeNode
{
    internal required AutomationElement Element { get; init; }
    internal required LocalSemanticNodeDto Dto { get; init; }
    internal required string RuntimeText { get; init; }
    internal required string? Value { get; init; }
    internal required bool ValueAccessible { get; init; }
    internal required bool ValueTruncated { get; init; }
    internal required bool InsideModal { get; init; }
}

internal sealed class SemanticTreeSnapshot
{
    internal required string SceneRevision { get; init; }
    internal required IReadOnlyList<SemanticTreeNode> Nodes { get; init; }
    internal required bool Truncated { get; init; }
    internal required string[] Truncation { get; init; }
    internal required bool ModalPresent { get; init; }
    internal required string? ModalRef { get; init; }
    internal required LocalSemanticObservationDto Observation { get; init; }
    internal required LocalSemanticEditorSnapshot Legacy { get; init; }
}

/// <summary>Local semantic UIA worker. No input guardian, foreground activation, hooks, injected input or screenshots.</summary>
internal static class SemanticWorkerHost
{
    internal const int MaxNodes = 256, MaxDepth = 12, MaxTextChars = 80, MaxValueChars = 256;
    internal const int MaxTreeBytes = 128 * 1024;
    internal static readonly TimeSpan OperationBudget = TimeSpan.FromMilliseconds(2000);
    private static readonly string[] ClosedPatternNames = ["invoke", "toggle", "selection-item", "selection", "expand-collapse", "value", "scroll", "window", "text", "range-value"];
    private static readonly JsonSerializerOptions RequestJson = new() { UnmappedMemberHandling = JsonUnmappedMemberHandling.Disallow, RespectRequiredConstructorParameters = true, RespectNullableAnnotations = true };
    private static readonly JsonSerializerOptions ResponseJson = new() { UnmappedMemberHandling = JsonUnmappedMemberHandling.Disallow, RespectRequiredConstructorParameters = true, RespectNullableAnnotations = true, DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull, PropertyNamingPolicy = JsonNamingPolicy.CamelCase };
    [DllImport("user32.dll")] private static extern bool IsWindow(IntPtr hWnd);
    [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);
    [DllImport("user32.dll")] private static extern IntPtr GetWindow(IntPtr hWnd, uint uCmd);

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
            if (!LocalSemanticProtocol.OptionalText(request.SceneRevision, 160) || !LocalSemanticProtocol.OptionalText(request.NodeRef, 160) || (request.TargetIdentity is not null && !LocalSemanticProtocol.Hex(request.TargetIdentity, 64)))
                return Refuse(session, owner, sequence, command, "REFERENCE_INVALID");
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
                    Receipt(request), new { method = LocalSemanticProtocol.Method, version = LocalSemanticProtocol.Version, zeroGrant = true, capabilities = new { method = LocalSemanticProtocol.Method, inspect = true, semanticTree = true, setEmptyText = true, invoke = true, toggle = true, select = true, expandCollapse = true, setValue = true, scroll = true, compare = true, verify = true, read = true, wait = true, reserve = true, release = true, keyboardFidelity = false, pointer = false, foreground = false, clipboard = false, screenshots = false } });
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
            else if (command is "act-set-empty-text" or "compare" or "verify" or "release" or "cancel" || LocalSemanticProtocol.BackgroundActions.Contains(command))
            {
                if (!LocalSemanticProtocol.Hex(request.LeaseId, 64) || request.LeaseGeneration is not > 0) return Refuse(session, owner, sequence, command, "LEASE_BINDING_REQUIRED");
                if (state.Lease is null || state.Lease.LeaseId != request.LeaseId || state.Lease.LeaseGeneration != request.LeaseGeneration || state.Lease.ActionDigest != request.ActionDigest) return Refuse(session, owner, sequence, command, "LEASE_SCOPE_MISMATCH");
                if (state.Lease.TargetIdentity != LocalSemanticProtocol.TargetIdentity(request.Target) ||
                    state.Lease.DocumentRef != request.DocumentRef || state.Lease.ControlRef != request.ControlRef)
                    return Refuse(session, owner, sequence, command, "LEASE_SCOPE_MISMATCH");
                if (state.Lease.ExpiresAtMonoMs <= now) return Refuse(session, owner, sequence, command, "LEASE_EXPIRED");
            }
            var payloadError = LocalSemanticProtocol.ValidateCommandPayload(request);
            if (payloadError is not null) return Refuse(session, owner, sequence, command, payloadError);
            if (LocalSemanticProtocol.BackgroundActions.Contains(command) && command is not ("wait" or "read"))
            {
                if (!LocalSemanticProtocol.Text(request.NodeRef, 160)) return Refuse(session, owner, sequence, command, "NODE_REFERENCE_REQUIRED");
                if (!LocalSemanticProtocol.Text(request.SceneRevision, 160) || !LocalSemanticProtocol.Hex(request.TargetIdentity, 64)) return Refuse(session, owner, sequence, command, "SCENE_BINDING_REQUIRED");
            }
            state.LastSequence = request.Sequence;
            return Execute(request, state, now);
        }
        catch (JsonException) { return Refuse(session, owner, sequence, command, "MALFORMED_FRAME"); }
        catch (InvalidOperationException ex) when (LocalSemanticProtocol.Text(ex.Message, 64)) { return Refuse(session, owner, sequence, command, ex.Message); }
        catch { return Refuse(session, owner, sequence, command, "SEMANTIC_WORKER_FAILED", "error"); }
    }

    private static bool ValidateRequestShape(JsonElement element, out string code)
    {
        string[] allowed = ["version", "session", "owner", "sequence", "command", "method", "environment", "operation", "target", "documentRef", "controlRef", "sceneRevision", "nodeRef", "targetIdentity", "leaseId", "leaseGeneration", "actionDigest", "deadlineMonoMs", "payload"];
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
            string[] payloadFields = ["text", "expectedValue", "compareValue", "action", "value", "option", "amount"];
            var payloadNames = new HashSet<string>();
            foreach (var property in payload.EnumerateObject())
            {
                if (!payloadFields.Contains(property.Name) || !payloadNames.Add(property.Name)) { code = "PAYLOAD_INVALID"; return false; }
                if (property.Name != "amount" && property.Value.ValueKind is not (JsonValueKind.String or JsonValueKind.Null)) { code = "PAYLOAD_INVALID"; return false; }
                if (property.Name == "amount" && property.Value.ValueKind is not (JsonValueKind.Number or JsonValueKind.Null)) { code = "PAYLOAD_INVALID"; return false; }
            }
            if (!payload.EnumerateObject().Any()) { code = "PAYLOAD_INVALID"; return false; }
        }
        code = ""; return true;
    }

    private static LocalSemanticReceiptDto Receipt(LocalSemanticRequest request) => new(
        request.Method, request.Command, request.Sequence, LocalSemanticProtocol.TargetIdentity(request.Target),
        request.Environment, request.LeaseId, request.LeaseGeneration, request.ActionDigest);

    private static LocalSemanticResponse Ok(LocalSemanticRequest request, string code, object? payload) =>
        new(LocalSemanticProtocol.Version, request.Session, request.Owner, request.Sequence, request.Command, request.Method, "ok", code, Receipt(request), payload);
    private static LocalSemanticResponse Uncertain(LocalSemanticRequest request, string code) =>
        new(LocalSemanticProtocol.Version, request.Session, request.Owner, request.Sequence, request.Command, request.Method, "error", code, Receipt(request));

    private static LocalSemanticResponse Execute(LocalSemanticRequest request, SessionState state, long now)
    {
        switch (request.Command)
        {
            case "inspect":
            {
                var tree = RunUia(() => ObserveSemanticTree(request, now), out var error);
                if (tree is null) return Refuse(request.Session, request.Owner, request.Sequence, request.Command, error ?? "LOCAL_UI_UNAVAILABLE");
                if (!ReferenceMatches(request, tree.Legacy)) return Refuse(request.Session, request.Owner, request.Sequence, request.Command, "REFERENCE_MISMATCH");
                return Ok(request, "LOCAL_SEMANTIC_OBSERVED", new { observation = tree.Observation });
            }
            case "reserve":
            {
                var tree = RunUia(() => ObserveSemanticTree(request, now), out var error);
                if (tree is null) return Refuse(request.Session, request.Owner, request.Sequence, request.Command, error ?? "LOCAL_UI_UNAVAILABLE");
                bool semanticReserve = request.Payload?.Action == "semantic";
                if (!semanticReserve)
                {
                    if (!ReferenceMatches(request, tree.Legacy)) return Refuse(request.Session, request.Owner, request.Sequence, request.Command, "REFERENCE_MISMATCH");
                    if (!tree.Legacy.Unique) return Refuse(request.Session, request.Owner, request.Sequence, request.Command, "LOCAL_EDITOR_AMBIGUOUS");
                }
                long expires = Math.Min(request.DeadlineMonoMs, now + 30_000);
                var documentRef = semanticReserve ? (IsDiscover(request.DocumentRef) ? tree.Observation.DocumentRef : request.DocumentRef) : tree.Legacy.DocumentRef;
                var controlRef = semanticReserve ? (IsDiscover(request.ControlRef) ? tree.Observation.ControlRef : request.ControlRef) : tree.Legacy.ControlRef;
                var lease = new ReservationState
                {
                    LeaseId = request.LeaseId!, LeaseGeneration = request.LeaseGeneration!.Value, ActionDigest = request.ActionDigest!,
                    TargetIdentity = LocalSemanticProtocol.TargetIdentity(request.Target), DocumentRef = documentRef, ControlRef = controlRef,
                    ExpiresAtMonoMs = expires
                };
                state.Lease = lease;
                return Ok(request, "LOCAL_SEMANTIC_RESERVED", new { ack = new { leaseId = lease.LeaseId, leaseGeneration = lease.LeaseGeneration, targetIdentity = lease.TargetIdentity, documentRef = lease.DocumentRef, controlRef = lease.ControlRef, sceneRevision = tree.SceneRevision, expiresAtMonoMs = lease.ExpiresAtMonoMs, surfaces = semanticReserve ? new[] { "window", "semantic-tree" } : new[] { "window", "editor" }, previousState = "enabled" } });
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
                if (applied is null) return Uncertain(request, writeError ?? "LOCAL_SEMANTIC_WRITE_UNCERTAIN");
                var after = RunUia(() => ObserveLocalEditor(request), out var verifyError);
                if (after is null) return Uncertain(request, verifyError ?? "LOCAL_VERIFY_OBSERVATION_FAILED");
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
            case "invoke":
            case "toggle":
            case "select":
            case "expand-collapse":
            case "set-value":
            case "scroll":
            case "read":
            case "wait":
                return ExecuteNodeAction(request, now);
            case "cancel":
            {
                state.Lease = null;
                return Ok(request, "LOCAL_SEMANTIC_CANCELLED", new { cancelled = true });
            }
            case "release":
            {
                if (state.Lease is null) return Ok(request, "LOCAL_SEMANTIC_RELEASED", new { released = true, targetUsable = true, heldInput = false, verified = true });
                var snapshot = RunUia(() => ObserveSemanticTree(request, now), out _);
                state.Lease = null;
                bool usable = snapshot is not null;
                return Ok(request, "LOCAL_SEMANTIC_RELEASED", new { released = true, targetUsable = usable, heldInput = false, verified = usable });
            }
            default: return Refuse(request.Session, request.Owner, request.Sequence, request.Command, "UNKNOWN_COMMAND");
        }
    }

    private static bool IsDiscover(string value) => value is "discover" or "auto";
    private static bool ReferenceMatches(LocalSemanticRequest request, LocalSemanticEditorSnapshot snapshot) =>
        (IsDiscover(request.DocumentRef) || request.DocumentRef == snapshot.DocumentRef) &&
        (IsDiscover(request.ControlRef) || request.ControlRef == snapshot.ControlRef);

    private static LocalSemanticResponse ExecuteNodeAction(LocalSemanticRequest request, long now)
    {
        if (request.Command == "wait")
        {
            long waitMs = Math.Clamp(request.Payload?.Amount ?? 0, 0, 5_000);
            var waited = RunUia(() => WaitForNode(request, now, waitMs), out var waitError);
            if (waited is null) return new(LocalSemanticProtocol.Version, request.Session, request.Owner, request.Sequence, request.Command, request.Method, "error", waitError ?? "LOCAL_UI_UNAVAILABLE", Receipt(request));
            return Ok(request, "LOCAL_SEMANTIC_WAIT_VERIFIED", waited);
        }
        bool[] dispatched = { false };
        var result = RunUia(() => ExecuteResolvedNodeAction(request, now, dispatched), out var error);
        if (result is null)
        {
            var (status, code) = ClassifyRunFailure(dispatched[0], request.Command, error);
            return status == "denied"
                ? Refuse(request.Session, request.Owner, request.Sequence, request.Command, code)
                : new(LocalSemanticProtocol.Version, request.Session, request.Owner, request.Sequence, request.Command, request.Method, status, code, Receipt(request));
        }
        if (!result.Dispatched && result.Refusal is not null)
            return Refuse(request.Session, request.Owner, request.Sequence, request.Command, result.Refusal);
        return Ok(request, result.Code, result.Payload);
    }

    /// <summary>
    /// Classifies a null <see cref="RunUia{T}"/> result. A failure before any pattern call
    /// is a refusal with no effect, not an uncertain delivery; only an exception after
    /// dispatch may be uncertain. A timed-out write is always uncertain, even before the
    /// dispatch flag is set: <see cref="RunUia{T}"/> abandons a still-running thread on
    /// timeout and that thread can still reach a pattern call afterwards. A timeout of a
    /// read is not a refusal either (nothing was written, but the thread may still be
    /// running), so it stays an error. Unbounded or empty error text cannot be reported
    /// verbatim and is not evidence that anything reached UIA.
    /// </summary>
    internal static (string Status, string Code) ClassifyRunFailure(bool dispatched, string command, string? error)
    {
        if (!LocalSemanticProtocol.Text(error, 64)) return ("error", "LOCAL_UI_UNAVAILABLE");
        if (error == "LOCAL_UI_TIMEOUT" && command is "invoke" or "toggle" or "select" or "expand-collapse" or "set-value" or "scroll")
            return ("error", "LOCAL_SEMANTIC_ACTION_UNCERTAIN");
        if (!dispatched && error != "LOCAL_UI_TIMEOUT") return ("denied", error!);
        return ("error", error!);
    }

    internal sealed record ActionOutcome(bool Dispatched, string? Refusal, string Code, object? Payload);

    private static ActionOutcome RefuseAction(string code) => new(false, code, code, null);

    private static object WaitForNode(LocalSemanticRequest request, long now, long waitMs)
    {
        var deadline = Stopwatch.StartNew();
        if (waitMs > 0) Thread.Sleep((int)waitMs);
        var tree = ObserveSemanticTree(request, now);
        if (!string.IsNullOrEmpty(request.NodeRef))
        {
            if (request.TargetIdentity is not null && request.TargetIdentity != LocalSemanticProtocol.TargetIdentity(request.Target)) throw new InvalidOperationException("TARGET_IDENTITY_MISMATCH");
            var node = tree.Nodes.FirstOrDefault(candidate => candidate.Dto.NodeRef == request.NodeRef);
            if (node is null) return new { waitedMs = waitMs, nodeResolved = false, sceneRevision = tree.SceneRevision, verified = false };
            if (!string.IsNullOrEmpty(request.SceneRevision) && request.SceneRevision != tree.SceneRevision)
                return new { waitedMs = waitMs, nodeResolved = true, sceneRevision = tree.SceneRevision, verified = false, changed = true };
            return new { waitedMs = waitMs, nodeResolved = true, sceneRevision = tree.SceneRevision, verified = true, enabled = node.Dto.Enabled, elapsedMs = deadline.ElapsedMilliseconds };
        }
        return new { waitedMs = waitMs, nodeResolved = true, sceneRevision = tree.SceneRevision, verified = true, modalPresent = tree.ModalPresent };
    }

    private static (SemanticTreeSnapshot Tree, SemanticTreeNode Node) ResolveActionNode(LocalSemanticRequest request, long now)
    {
        if (request.TargetIdentity is not null && request.TargetIdentity != LocalSemanticProtocol.TargetIdentity(request.Target))
            throw new InvalidOperationException("TARGET_IDENTITY_MISMATCH");
        var tree = ObserveSemanticTree(request, now);
        if (!string.IsNullOrEmpty(request.SceneRevision) && request.SceneRevision != tree.SceneRevision)
            throw new InvalidOperationException("LOCAL_SCENE_STALE");
        if (!string.IsNullOrEmpty(request.NodeRef))
        {
            var matches = tree.Nodes.Where(candidate => candidate.Dto.NodeRef == request.NodeRef).ToList();
            if (matches.Count == 0) throw new InvalidOperationException("LOCAL_NODE_STALE");
            if (matches.Count > 1) throw new InvalidOperationException("LOCAL_NODE_AMBIGUOUS");
            var node = matches[0];
            // NodeRef is a digest over the exact window, document, tab, ancestry, runtime,
            // control type and depth, and it matched exactly once above. Window chrome
            // (menu bar, toolbar, tab strip) legitimately has a different document identity
            // than the primary editor the lease was opened on, so the editor-level request
            // document must not reject an otherwise exact node match.
            if (tree.ModalPresent && !node.InsideModal && node.Dto.NodeRef != tree.ModalRef) throw new InvalidOperationException("LOCAL_MODAL_PRESENT");
            return (tree, node);
        }
        // read/wait may omit nodeRef and target the approved window root.
        if (tree.Nodes.Count == 0) throw new InvalidOperationException("LOCAL_NODE_STALE");
        return (tree, tree.Nodes[0]);
    }

    private static ActionOutcome ExecuteResolvedNodeAction(LocalSemanticRequest request, long now, bool[] dispatched)
    {
        if (request.Command == "read")
        {
            var (_, readNode) = ResolveActionNode(request, now);
            string? compareText = request.Payload?.CompareValue ?? request.Payload?.ExpectedValue;
            bool? matches = compareText is null ? null : readNode.ValueAccessible && !readNode.ValueTruncated && readNode.Value == compareText;
            return new ActionOutcome(false, null, "LOCAL_SEMANTIC_READ", new
            {
                nodeRef = readNode.Dto.NodeRef, controlType = readNode.Dto.ControlType, role = readNode.Dto.Role, name = readNode.Dto.Name,
                valueRedacted = readNode.ValueAccessible == false, valueTruncated = readNode.ValueTruncated || readNode.Dto.ValueTruncated,
                valueDigest = readNode.Dto.ValueDigest, valueLength = readNode.Dto.ValueLength, matches,
                enabled = readNode.Dto.Enabled, patterns = readNode.Dto.Patterns, sceneRevision = ObserveSemanticTree(request, now).SceneRevision,
                verified = matches ?? readNode.ValueAccessible
            });
        }
        var (tree, node) = ResolveActionNode(request, now);
        var element = node.Element;
        var info = element.Current;
        if (!info.IsEnabled && request.Command is not "read") return RefuseAction("LOCAL_CONTROL_DISABLED");
        // From here a pattern call may have reached the provider: an exception is
        // uncertain delivery. Refusals returned before this point stay non-effects.
        if (request.Command is "invoke" or "toggle" or "select" or "expand-collapse" or "set-value" or "scroll") dispatched[0] = true;
        switch (request.Command)
        {
            case "invoke":
            {
                if (!element.TryGetCurrentPattern(InvokePattern.Pattern, out var pattern)) return RefuseAction("LOCAL_PATTERN_UNSUPPORTED");
                ((InvokePattern)pattern).Invoke();
                var after = RunUia(() => ObserveSemanticTree(request, now), out _);
                bool verified = after is not null;
                return new ActionOutcome(true, null, verified ? "LOCAL_SEMANTIC_ACTION_VERIFIED" : "LOCAL_SEMANTIC_ACTION_UNVERIFIED", new { dispatched = true, verified, postcondition = verified ? "verified" : "unverified", nodeRef = node.Dto.NodeRef, action = "invoke", sceneRevision = after?.SceneRevision });
            }
            case "toggle":
            {
                if (!element.TryGetCurrentPattern(TogglePattern.Pattern, out var pattern)) return RefuseAction("LOCAL_PATTERN_UNSUPPORTED");
                var toggle = (TogglePattern)pattern;
                string beforeState = toggle.Current.ToggleState.ToString();
                toggle.Toggle();
                bool verified = VerifyStateByNodeRef(request, now, candidate => candidate.TryGetCurrentPattern(TogglePattern.Pattern, out var p) && ((TogglePattern)p).Current.ToggleState.ToString() != beforeState, out var afterState);
                if (!verified && !VerifyStateByNodeRef(request, now, candidate => candidate.TryGetCurrentPattern(TogglePattern.Pattern, out var p) && ((TogglePattern)p).Current.ToggleState.ToString() == beforeState, out _))
                    return new ActionOutcome(true, null, "LOCAL_SEMANTIC_ACTION_UNVERIFIED", new { dispatched = true, verified = false, postcondition = "failed", nodeRef = node.Dto.NodeRef, action = "toggle", beforeState });
                return new ActionOutcome(true, null, "LOCAL_SEMANTIC_ACTION_VERIFIED", new { dispatched = true, verified, postcondition = verified ? "verified" : "unverified", nodeRef = node.Dto.NodeRef, action = "toggle", toggleState = afterState ?? toggle.Current.ToggleState.ToString() });
            }
            case "select":
            {
                if (!string.IsNullOrEmpty(request.Payload?.Option) || !string.IsNullOrEmpty(request.Payload?.Value))
                {
                    string wanted = (request.Payload?.Option ?? request.Payload?.Value ?? "").Trim();
                    var items = FindSelectionItems(tree, node);
                    var matches = items.Where(item => !item.Dto.NameTruncated && !item.Dto.Password &&
                        string.Equals(item.Dto.Name, wanted, StringComparison.OrdinalIgnoreCase)).ToList();
                    if (matches.Count == 0) return RefuseAction("LOCAL_SELECT_OPTION_NOT_FOUND");
                    if (matches.Count > 1) return RefuseAction("LOCAL_SELECT_OPTION_AMBIGUOUS");
                    var target = matches[0].Element;
                    if (!target.Current.IsEnabled || target.Current.IsPassword ||
                        !string.Equals(target.Current.Name, wanted, StringComparison.OrdinalIgnoreCase)) return RefuseAction("LOCAL_NODE_STALE");
                    if (!target.TryGetCurrentPattern(SelectionItemPattern.Pattern, out var itemPattern)) return RefuseAction("LOCAL_PATTERN_UNSUPPORTED");
                    ((SelectionItemPattern)itemPattern).Select();
                    bool verified = VerifyStateByNodeRef(request, now, candidate => candidate.TryGetCurrentPattern(SelectionItemPattern.Pattern, out var p) &&
                        ((SelectionItemPattern)p).Current.IsSelected && string.Equals(candidate.Current.Name, wanted, StringComparison.OrdinalIgnoreCase),
                        out _, matches[0].Dto.NodeRef);
                    return new ActionOutcome(true, null, verified ? "LOCAL_SEMANTIC_ACTION_VERIFIED" : "LOCAL_SEMANTIC_ACTION_UNVERIFIED", new { dispatched = true, verified, postcondition = verified ? "verified" : "unverified", nodeRef = node.Dto.NodeRef, action = "select", option = wanted, selectionState = verified ? "selected" : "unselected" });
                }
                if (!element.TryGetCurrentPattern(SelectionItemPattern.Pattern, out var pattern)) return RefuseAction("LOCAL_PATTERN_UNSUPPORTED");
                ((SelectionItemPattern)pattern).Select();
                bool selected = VerifyStateByNodeRef(request, now, candidate => candidate.TryGetCurrentPattern(SelectionItemPattern.Pattern, out var p) && ((SelectionItemPattern)p).Current.IsSelected, out _);
                return new ActionOutcome(true, null, selected ? "LOCAL_SEMANTIC_ACTION_VERIFIED" : "LOCAL_SEMANTIC_ACTION_UNVERIFIED", new { dispatched = true, verified = selected, postcondition = selected ? "verified" : "unverified", nodeRef = node.Dto.NodeRef, action = "select", selectionState = selected ? "selected" : "unselected" });
            }
            case "expand-collapse":
            {
                if (!element.TryGetCurrentPattern(ExpandCollapsePattern.Pattern, out var pattern)) return RefuseAction("LOCAL_PATTERN_UNSUPPORTED");
                var expand = (ExpandCollapsePattern)pattern;
                string action = request.Payload?.Action ?? (expand.Current.ExpandCollapseState == ExpandCollapseState.Expanded ? "collapse" : "expand");
                if (action == "expand") expand.Expand(); else if (action == "collapse") expand.Collapse(); else
                {
                    if (expand.Current.ExpandCollapseState == ExpandCollapseState.Expanded) expand.Collapse(); else expand.Expand();
                    action = expand.Current.ExpandCollapseState == ExpandCollapseState.Expanded ? "expand" : "collapse";
                }
                bool verified = VerifyStateByNodeRef(request, now, candidate => candidate.TryGetCurrentPattern(ExpandCollapsePattern.Pattern, out var p) &&
                    (action == "expand" ? ((ExpandCollapsePattern)p).Current.ExpandCollapseState == ExpandCollapseState.Expanded : ((ExpandCollapsePattern)p).Current.ExpandCollapseState == ExpandCollapseState.Collapsed), out _);
                return new ActionOutcome(true, null, verified ? "LOCAL_SEMANTIC_ACTION_VERIFIED" : "LOCAL_SEMANTIC_ACTION_UNVERIFIED", new { dispatched = true, verified, postcondition = verified ? "verified" : "unverified", nodeRef = node.Dto.NodeRef, action = "expand-collapse", expandAction = action });
            }
            case "set-value":
            {
                if (info.IsPassword || node.Dto.Password) return RefuseAction("LOCAL_EDITOR_PASSWORD_PROTECTED");
                if (!node.ValueAccessible || node.ValueTruncated || node.Dto.ValueTruncated) return RefuseAction("LOCAL_VALUE_READBACK_UNAVAILABLE");
                if (!element.TryGetCurrentPattern(ValuePattern.Pattern, out var pattern)) return RefuseAction("LOCAL_PATTERN_UNSUPPORTED");
                var valuePattern = (ValuePattern)pattern;
                if (valuePattern.Current.IsReadOnly || node.Dto.ReadOnly) return RefuseAction("LOCAL_EDITOR_NOT_WRITABLE");
                string oldValue = valuePattern.Current.Value ?? "";
                if (request.Payload?.ExpectedValue is null || oldValue != request.Payload.ExpectedValue) return RefuseAction("LOCAL_VALUE_BINDING_MISMATCH");
                string newValue = request.Payload.Value ?? "";
                valuePattern.SetValue(newValue);
                // Fresh full read-back at the write boundary; compare the complete value. Never replay.
                var readBack = RunUia(() => ReadValueExact(request, now, node.Dto.NodeRef), out var readError);
                if (readBack is null) return new ActionOutcome(true, null, "LOCAL_SEMANTIC_ACTION_UNVERIFIED", new { dispatched = true, verified = false, postcondition = "unverified", nodeRef = node.Dto.NodeRef, action = "set-value", error = readError ?? "LOCAL_VERIFY_OBSERVATION_FAILED" });
                bool verified = readBack.Exact && readBack.Value == newValue;
                return new ActionOutcome(true, null, verified ? "LOCAL_SEMANTIC_VALUE_VERIFIED" : "LOCAL_SEMANTIC_ACTION_UNVERIFIED", new
                {
                    dispatched = true, verified, postcondition = verified ? "verified" : "failed", nodeRef = node.Dto.NodeRef, action = "set-value",
                    oldValueDigest = LocalSemanticProtocol.Sha256Hex(oldValue), valueDigest = LocalSemanticProtocol.Sha256Hex(readBack.Value),
                    expectedDigest = LocalSemanticProtocol.Sha256Hex(newValue), length = readBack.Value.EnumerateRunes().Count(),
                    valueTruncated = readBack.Truncated, nodeRefAfter = readBack.NodeRef, sceneRevision = readBack.SceneRevision
                });
            }
            case "scroll":
            {
                AutomationElement scrollTarget = element;
                if (!scrollTarget.TryGetCurrentPattern(ScrollPattern.Pattern, out var pattern))
                {
                    var ancestor = TryFindAncestorPattern(element, ScrollPattern.Pattern);
                    if (ancestor is null || !ancestor.TryGetCurrentPattern(ScrollPattern.Pattern, out pattern)) return RefuseAction("LOCAL_PATTERN_UNSUPPORTED");
                    scrollTarget = ancestor;
                }
                var scroll = (ScrollPattern)pattern;
                long amount = request.Payload?.Amount ?? 0;
                bool horizontal = request.Payload?.Action == "horizontal";
                double beforePercent = horizontal ? scroll.Current.HorizontalScrollPercent : scroll.Current.VerticalScrollPercent;
                if (amount > 0) { if (horizontal) scroll.Scroll(ScrollAmount.NoAmount, ScrollAmount.LargeIncrement); else scroll.Scroll(ScrollAmount.LargeIncrement, ScrollAmount.NoAmount); }
                else { if (horizontal) scroll.Scroll(ScrollAmount.NoAmount, ScrollAmount.LargeDecrement); else scroll.Scroll(ScrollAmount.LargeDecrement, ScrollAmount.NoAmount); }
                double afterPercent = horizontal ? scroll.Current.HorizontalScrollPercent : scroll.Current.VerticalScrollPercent;
                bool verified = !double.IsNaN(afterPercent) && afterPercent >= 0;
                return new ActionOutcome(true, null, verified ? "LOCAL_SEMANTIC_ACTION_VERIFIED" : "LOCAL_SEMANTIC_ACTION_UNVERIFIED", new { dispatched = true, verified, postcondition = verified ? "verified" : "unverified", nodeRef = node.Dto.NodeRef, action = "scroll", amount, horizontal, beforePercent, afterPercent, sceneRevision = ObserveSemanticTree(request, now).SceneRevision });
            }
            default: return RefuseAction("UNKNOWN_COMMAND");
        }
    }

    private sealed record ReadBack(string Value, bool Exact, bool Truncated, string NodeRef, string SceneRevision);

    private static ReadBack? ReadValueExact(LocalSemanticRequest request, long now, string nodeRef)
    {
        var tree = ObserveSemanticTree(request, now);
        var node = tree.Nodes.SingleOrDefault(candidate => candidate.Dto.NodeRef == nodeRef);
        if (node is null) throw new InvalidOperationException("LOCAL_NODE_STALE");
        // The serialized preview is sanitized and capped. Verify against the live
        // full value and the digest taken during the independent tree walk.
        if (tree.Observation.Truncated || !node.ValueAccessible || node.Dto.Password || node.Element.Current.IsPassword ||
            !node.Element.TryGetCurrentPattern(ValuePattern.Pattern, out var pattern)) throw new InvalidOperationException("LOCAL_VALUE_READBACK_UNAVAILABLE");
        string value = ((ValuePattern)pattern).Current.Value ?? throw new InvalidOperationException("LOCAL_VALUE_READBACK_UNAVAILABLE");
        return new ReadBack(value, LocalSemanticProtocol.Sha256Hex(value) == node.Dto.ValueDigest, false, node.Dto.NodeRef, tree.SceneRevision);
    }

    private static bool VerifyStateByNodeRef(LocalSemanticRequest request, long now, Func<AutomationElement, bool> predicate, out string? state, string? nodeRef = null)
    {
        state = null;
        var tree = ObserveSemanticTree(request, now);
        var node = tree.Nodes.SingleOrDefault(candidate => candidate.Dto.NodeRef == (nodeRef ?? request.NodeRef));
        if (node is null) return false;
        try { state = node.Dto.ToggleState ?? node.Dto.SelectionState ?? node.Dto.ExpandState; return predicate(node.Element); }
        catch { return false; }
    }

    private static IReadOnlyList<SemanticTreeNode> FindSelectionItems(SemanticTreeSnapshot tree, SemanticTreeNode container)
    {
        // Ancestry hashes cannot prove descent. Only accept the exact requested
        // item or items whose UIA selection container is the requested element.
        if (!container.Dto.Patterns.Contains("selection"))
            return container.Dto.Patterns.Contains("selection-item") ? [container] : [];
        var result = new List<SemanticTreeNode>();
        foreach (var item in tree.Nodes.Where(candidate => candidate.Dto.Patterns.Contains("selection-item")))
        {
            if (!item.Element.TryGetCurrentPattern(SelectionItemPattern.Pattern, out var pattern)) continue;
            var owner = ((SelectionItemPattern)pattern).Current.SelectionContainer;
            if (owner is not null && Automation.Compare(owner, container.Element)) result.Add(item);
        }
        return result;
    }

    private static AutomationElement? TryFindAncestorPattern(AutomationElement element, AutomationPattern pattern)
    {
        var current = element;
        for (int depth = 0; depth < 12; depth++)
        {
            try
            {
                if (current.TryGetCurrentPattern(pattern, out _)) return current;
                current = TreeWalker.ControlViewWalker.GetParent(current);
                if (current is null || Equals(current, AutomationElement.RootElement)) return null;
            }
            catch { return null; }
        }
        return null;
    }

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

    private static string RoleOf(ControlType? type)
    {
        string full = type?.ProgrammaticName ?? "ControlType.Custom";
        int dot = full.LastIndexOf('.');
        return dot >= 0 && dot < full.Length - 1 ? full[(dot + 1)..].ToLowerInvariant() : full.ToLowerInvariant();
    }

    private static string[] SupportedPatterns(AutomationElement element)
    {
        var patterns = new List<string>();
        void Add(string name, AutomationPattern pattern) { try { if (element.TryGetCurrentPattern(pattern, out _)) patterns.Add(name); } catch { } }
        Add("invoke", InvokePattern.Pattern);
        Add("toggle", TogglePattern.Pattern);
        Add("selection-item", SelectionItemPattern.Pattern);
        Add("selection", SelectionPattern.Pattern);
        Add("expand-collapse", ExpandCollapsePattern.Pattern);
        Add("value", ValuePattern.Pattern);
        Add("scroll", ScrollPattern.Pattern);
        Add("window", WindowPattern.Pattern);
        Add("text", TextPattern.Pattern);
        Add("range-value", RangeValuePattern.Pattern);
        return patterns.ToArray();
    }

    private static string? ReadToggleState(AutomationElement element)
    {
        try { return element.TryGetCurrentPattern(TogglePattern.Pattern, out var p) ? ((TogglePattern)p).Current.ToggleState.ToString().ToLowerInvariant() : null; } catch { return null; }
    }
    private static string? ReadSelectionState(AutomationElement element)
    {
        try { return element.TryGetCurrentPattern(SelectionItemPattern.Pattern, out var p) ? (((SelectionItemPattern)p).Current.IsSelected ? "selected" : "unselected") : null; } catch { return null; }
    }
    private static string? ReadExpandState(AutomationElement element)
    {
        try
        {
            if (!element.TryGetCurrentPattern(ExpandCollapsePattern.Pattern, out var p)) return null;
            return ((ExpandCollapsePattern)p).Current.ExpandCollapseState switch
            {
                ExpandCollapseState.Expanded => "expanded",
                ExpandCollapseState.Collapsed => "collapsed",
                ExpandCollapseState.PartiallyExpanded => "partially-expanded",
                ExpandCollapseState.LeafNode => "leaf",
                _ => null
            };
        }
        catch { return null; }
    }

    private static LocalSemanticBoundsDto? BoundsOf(AutomationElement element)
    {
        try
        {
            var rect = element.Current.BoundingRectangle;
            if (rect.IsEmpty || double.IsInfinity(rect.X) || double.IsNaN(rect.X) || double.IsInfinity(rect.Y) || double.IsNaN(rect.Y) || double.IsInfinity(rect.Width) || double.IsNaN(rect.Width) || double.IsInfinity(rect.Height) || double.IsNaN(rect.Height)) return null;
            int x = ClampInt(rect.X), y = ClampInt(rect.Y), width = ClampInt(rect.Width), height = ClampInt(rect.Height);
            if (width <= 0 || height <= 0 || Math.Abs(x) > 1_000_000 || Math.Abs(y) > 1_000_000 || width > 100_000 || height > 100_000) return null;
            return new LocalSemanticBoundsDto(x, y, width, height);
        }
        catch { return null; }
    }
    private static int ClampInt(double value) => (int)Math.Max(-1_000_000, Math.Min(1_000_000, Math.Round(value)));

    internal static SemanticTreeSnapshot ObserveSemanticTree(LocalSemanticRequest request, long now)
    {
        ValidateBoundTarget(request.Target);
        var root = AutomationElement.FromHandle(new IntPtr(LocalSemanticProtocol.Handle(request.Target.WindowHandle, out long hwnd) ? hwnd : throw new InvalidOperationException("TARGET_INVALID")));
        if (root is null) throw new InvalidOperationException("APPROVED_TARGET_WINDOW_NOT_FOUND");
        if (root.Current.ProcessId != request.Target.ProcessId) throw new InvalidOperationException("APPROVED_TARGET_IDENTITY_MISMATCH");
        string appUpper = request.Target.App.ToUpperInvariant();
        var timer = Stopwatch.StartNew();
        int visited = 0, bytes = 0;
        bool nodeLimit = false, depthLimit = false, timeLimit = false, byteLimit = false;
        bool modalPresent = false, anyPassword = false;
        string? modalRef = null;
        var nodes = new List<SemanticTreeNode>();
        var legacyControls = new List<SemanticTreeNode>();
        // Keep the exact editor value in the worker only. The model-facing node value
        // is a bounded, sanitized preview and cannot prove emptiness or exact equality.
        string? editorValue = null;

        SemanticTreeNode? Walk(AutomationElement element, int depth, string? parentRef, string parentPath, string? parentDocRef, string? parentTabRef, bool parentInsideModal)
        {
            if (visited >= MaxNodes) { nodeLimit = true; return null; }
            if (timer.Elapsed > OperationBudget) { timeLimit = true; return null; }
            if (bytes >= MaxTreeBytes) { byteLimit = true; return null; }
            AutomationElement.AutomationElementInformation info;
            try { info = element.Current; } catch (ElementNotAvailableException) { throw new InvalidOperationException("STALE_WINDOW"); }
            visited++;
            string runtimeText = RuntimeTextOf(element, $"{parentPath}/{visited}");
            string controlType = info.ControlType?.ProgrammaticName ?? "ControlType.Custom";
            string role = RoleOf(info.ControlType);
            bool password = false;
            try { password = info.IsPassword; } catch { }
            if (password) anyPassword = true;
            string rawName = ""; try { rawName = info.Name ?? ""; } catch { }
            var (name, nameTruncated) = LocalSemanticProtocol.BoundedText(rawName, MaxTextChars, password);
            var bounds = BoundsOf(element);
            bool enabled = false, offscreen = false, focused = false, readOnly = false, editable = false;
            try { enabled = info.IsEnabled; } catch { }
            try { offscreen = info.IsOffscreen; } catch { }
            try { focused = info.HasKeyboardFocus; } catch { }
            var patterns = SupportedPatterns(element);
            string? value = null; bool valueAccessible = false, valueTruncated = false; bool valueRedacted = false; int valueLength = 0; string valueDigest = LocalSemanticProtocol.Sha256Hex("");
            if (patterns.Contains("value"))
            {
                try
                {
                    var vp = (ValuePattern)element.GetCurrentPattern(ValuePattern.Pattern);
                    bool ro;
                    try { ro = vp.Current.IsReadOnly; } catch { ro = true; }
                    readOnly = ro; editable = !ro && enabled && !password;
                    if (password)
                    {
                        valueRedacted = true; valueAccessible = false;
                        // Never read or fingerprint a protected value.
                    }
                    else
                    {
                        string raw = vp.Current.Value ?? throw new InvalidOperationException("LOCAL_VALUE_READBACK_UNAVAILABLE");
                        if (controlType is "ControlType.Edit" or "ControlType.Document") editorValue = raw;
                        valueAccessible = true; valueLength = raw.EnumerateRunes().Count();
                        valueDigest = LocalSemanticProtocol.Sha256Hex(raw);
                        var bounded = LocalSemanticProtocol.BoundedText(raw, MaxValueChars, false);
                        value = bounded.Text; valueTruncated = bounded.Truncated;
                        if (valueLength > MaxValueChars) valueTruncated = true;
                    }
                }
                catch { valueAccessible = false; valueRedacted = password; }
            }
            else
            {
                readOnly = true;
            }
            string ownType = controlType;
            string ownRuntime = runtimeText;
            string ancestryPath = parentPath.Length == 0 ? ownRuntime + ":" + ownType : parentPath + "/" + ownRuntime + ":" + ownType;
            string ancestryDigest = LocalSemanticProtocol.Sha256Hex($"{appUpper}:{request.Target.WindowHandle}:{ancestryPath}");
            string? tabRef = controlType == "ControlType.TabItem" ? LocalSemanticProtocol.Sha256Hex($"{request.Target.WindowHandle}:{ancestryPath}") : parentTabRef;
            string documentRef = parentDocRef ?? LocalSemanticProtocol.Sha256Hex($"{request.Target.WindowHandle}:{request.Target.ProcessId}:{request.Target.ProcessStartUtcTicks}:{ancestryPath}");
            if (controlType == "ControlType.Document" || controlType == "ControlType.TabItem") documentRef = LocalSemanticProtocol.Sha256Hex($"{request.Target.WindowHandle}:{request.Target.ProcessId}:{request.Target.ProcessStartUtcTicks}:{ancestryPath}");
            string nodeRef = LocalSemanticProtocol.Sha256Hex($"{request.Target.WindowHandle}:{documentRef}:{tabRef ?? "root"}:{ancestryDigest}:{ownRuntime}:{ownType}:{depth}");
            bool modal = false, ownedDialog = false;
            if (depth > 0 && controlType == "ControlType.Window")
            {
                bool isModal = false;
                try { if (element.TryGetCurrentPattern(WindowPattern.Pattern, out var wp)) isModal = ((WindowPattern)wp).Current.IsModal; } catch { }
                bool owned = false;
                try { owned = GetWindow(new IntPtr((long)info.NativeWindowHandle), 4) == new IntPtr(hwnd); } catch { }
                modal = isModal; ownedDialog = isModal || owned;
                if (modal || owned) { modalPresent = modalPresent || isModal; modalRef ??= nodeRef; }
            }
            bool insideModal = parentInsideModal || modal || ownedDialog;
            string toggleState = ReadToggleState(element) ?? "";
            string selectionState = ReadSelectionState(element) ?? "";
            string expandState = ReadExpandState(element) ?? "";
            var dto = new LocalSemanticNodeDto(
                nodeRef, parentRef, controlType, role, name, nameTruncated, bounds, enabled, offscreen, focused, password, editable, readOnly,
                patterns, toggleState == "" ? null : toggleState, selectionState == "" ? null : selectionState, expandState == "" ? null : expandState,
                modal, ownedDialog, documentRef, tabRef, ancestryDigest, depth, value, valueRedacted, valueTruncated, valueAccessible, valueLength, valueDigest);
            bytes += 160 + name.Length * 2 + (value?.Length ?? 0) * 2 + patterns.Length * 12;
            var capture = new SemanticTreeNode { Element = element, Dto = dto, RuntimeText = runtimeText, Value = value, ValueAccessible = valueAccessible, ValueTruncated = valueTruncated, InsideModal = insideModal };
            nodes.Add(capture);
            if ((controlType == "ControlType.Edit" || controlType == "ControlType.Document") && patterns.Contains("value")) legacyControls.Add(capture);
            if (depth >= MaxDepth)
            {
                try
                {
                    if (TreeWalker.ControlViewWalker.GetFirstChild(element) is not null) depthLimit = true;
                }
                catch { }
                return capture;
            }
            var walker = TreeWalker.ControlViewWalker;
            for (var child = walker.GetFirstChild(element); child is not null; child = walker.GetNextSibling(child))
            {
                if (visited >= MaxNodes) { nodeLimit = true; break; }
                if (timer.Elapsed > OperationBudget) { timeLimit = true; break; }
                if (bytes >= MaxTreeBytes) { byteLimit = true; break; }
                Walk(child, depth + 1, nodeRef, ancestryPath, documentRef, tabRef, insideModal);
            }
            return capture;
        }
        Walk(root, 0, null, "", null, null, false);
        var truncation = new List<string>();
        if (nodeLimit) truncation.Add("node-limit");
        if (depthLimit) truncation.Add("depth-limit");
        if (timeLimit) truncation.Add("time-limit");
        if (byteLimit) truncation.Add("byte-limit");
        bool truncated = truncation.Count > 0;
        var primary = !modalPresent && !truncated && legacyControls.Count == 1 ? legacyControls[0] : null;
        string zero = new('0', 64);
        var legacy = new LocalSemanticEditorSnapshot
        {
            DocumentRef = primary?.Dto.DocumentRef ?? zero,
            ControlRef = primary?.Dto.NodeRef ?? zero,
            ControlType = primary?.Dto.ControlType ?? "none",
            Unique = primary is not null,
            Writable = primary is not null && primary.ValueAccessible && primary.Dto.Editable && !primary.Dto.ReadOnly && !primary.Dto.Password,
            Value = primary is not null && primary.ValueAccessible ? editorValue ?? "" : "",
            Password = anyPassword || (primary?.Dto.Password ?? false),
            Modal = modalPresent,
            AncestryDigest = primary?.Dto.AncestryDigest ?? zero,
        };
        string sceneMaterial = string.Join("|", new object?[]
        {
            legacy.DocumentRef, legacy.ControlRef, modalPresent ? 1 : 0, modalRef ?? "",
            string.Join(";", nodes.Select(node => $"{node.Dto.NodeRef}:{string.Join(",", node.Dto.Patterns)}:{node.Dto.Enabled}:{node.Dto.ToggleState}:{node.Dto.SelectionState}:{node.Dto.ExpandState}:{node.Dto.ValueDigest}:{node.Dto.Name}"))
        }.Select(item => Convert.ToString(item, CultureInfo.InvariantCulture)));
        string sceneRevision = LocalSemanticProtocol.Sha256Hex(sceneMaterial);
        var limits = new LocalSemanticTreeLimitsDto(MaxNodes, MaxDepth, MaxTextChars, 256 * 1024, (int)OperationBudget.TotalMilliseconds);
        var observation = new LocalSemanticObservationDto(
            LocalSemanticProtocol.TargetIdentity(request.Target), legacy.DocumentRef, legacy.ControlRef, legacy.ControlType,
            legacy.Unique, legacy.Writable, primary?.ValueAccessible == true && legacy.Empty, legacy.Password, legacy.Modal, legacy.ValueLength, legacy.ValueDigest,
            legacy.AncestryDigest, now, now + 10_000, sceneRevision, nodes.Select(node => node.Dto).ToArray(), nodes.Count,
            truncated, truncation.ToArray(), modalPresent, modalRef, limits);
        return new SemanticTreeSnapshot
        {
            SceneRevision = sceneRevision, Nodes = nodes, Truncated = truncated, Truncation = truncation.ToArray(),
            ModalPresent = modalPresent, ModalRef = modalRef, Observation = observation, Legacy = legacy
        };
    }

    private static string RuntimeTextOf(AutomationElement element, string fallback)
    {
        try
        {
            int[] runtimeId = element.GetRuntimeId() ?? [];
            string runtimeText = string.Join(".", runtimeId);
            return string.IsNullOrEmpty(runtimeText) ? fallback : runtimeText;
        }
        catch { return fallback; }
    }

    // Inspect, reserve, mutation and verification must derive exactly the same
    // document/control identity. Rebuild the tree on each pass, never reuse a UIA object.
    private static SemanticTreeSnapshot ResolveEditorTree(LocalSemanticRequest request)
    {
        var tree = ObserveSemanticTree(request, DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());
        if (tree.Observation.Truncated) throw new InvalidOperationException("LOCAL_UIA_BOUNDS_EXCEEDED");
        if (tree.Legacy.Modal) throw new InvalidOperationException("LOCAL_MODAL_PRESENT");
        if (tree.Legacy.Password) throw new InvalidOperationException("LOCAL_EDITOR_PASSWORD_PROTECTED");
        if (!tree.Legacy.Unique) throw new InvalidOperationException("LOCAL_EDITOR_AMBIGUOUS");
        var editor = tree.Nodes.Single(n => n.Dto.NodeRef == tree.Legacy.ControlRef);
        if (!editor.ValueAccessible) throw new InvalidOperationException("LOCAL_VALUE_READBACK_UNAVAILABLE");
        if (RuntimeTextOf(editor.Element, "") != editor.RuntimeText) throw new InvalidOperationException("LOCAL_EDITOR_IDENTITY_MISSING");
        return tree;
    }

    private static LocalSemanticEditorSnapshot ObserveLocalEditor(LocalSemanticRequest request) =>
        ResolveEditorTree(request).Legacy;

    private static LocalSemanticEditorSnapshot SetLocalEditorText(LocalSemanticRequest request, LocalSemanticEditorSnapshot before, string text)
    {
        var tree = ResolveEditorTree(request);
        var current = tree.Legacy;
        if (current.ControlRef != before.ControlRef || current.DocumentRef != before.DocumentRef ||
            current.AncestryDigest != before.AncestryDigest) throw new InvalidOperationException("LOCAL_DOCUMENT_IDENTITY_CHANGED");
        var control = tree.Nodes.Single(n => n.Dto.NodeRef == current.ControlRef).Element;
        var info = control.Current;
        if (!current.Writable || info.IsPassword || !info.IsEnabled) throw new InvalidOperationException("LOCAL_EDITOR_NOT_WRITABLE");
        var pattern = (ValuePattern)control.GetCurrentPattern(ValuePattern.Pattern);
        if (!current.Empty || pattern.Current.IsReadOnly || pattern.Current.Value != "") throw new InvalidOperationException("SET_TEXT_REQUIRES_CONFIRMED_EMPTY");
        if (DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() >= request.DeadlineMonoMs) throw new InvalidOperationException("DEADLINE_EXPIRED");
        pattern.SetValue(text);
        return current;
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
