using System.Buffers.Binary;
using System.Globalization;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace AppPilot.Helper;

// Native transport v2. Signed grant MAC layout/version is independent of the transport.
internal static class NativeWire
{
    internal const int Version = 2, MaxRequest = 64 * 1024, MaxResponse = 12 * 1024 * 1024, MaxGuardianFrame = 4096;
    private static readonly JsonSerializerOptions Json = new()
    {
        MaxDepth = 16,
        UnmappedMemberHandling = JsonUnmappedMemberHandling.Disallow,
        RespectRequiredConstructorParameters = true,
        RespectNullableAnnotations = true,
        DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull
    };
    internal static T Read<T>(ReadOnlyMemory<byte> bytes, int depth = 8)
    {
        using var doc = JsonDocument.Parse(bytes, new JsonDocumentOptions { MaxDepth = depth, AllowDuplicateProperties = false });
        return Read<T>(doc.RootElement);
    }
    internal static T Read<T>(JsonElement element) => element.Deserialize<T>(Json) ?? throw new JsonException();
    internal static byte[] Encode<T>(T value) => JsonSerializer.SerializeToUtf8Bytes(value, Json);
    internal static string Decimal(long ticks) => ticks.ToString(CultureInfo.InvariantCulture);
    internal static string Handle(long handle) => unchecked((ulong)handle).ToString(CultureInfo.InvariantCulture);
    internal static bool Tick(string value, out long ticks, bool allowZero = false) =>
        long.TryParse(value, NumberStyles.None, CultureInfo.InvariantCulture, out ticks) && (ticks > 0 || allowZero && ticks == 0) && value == Decimal(ticks);
    internal static bool Hex(string value, int length) => value.Length == length && value.All(c => c is >= '0' and <= '9' or >= 'a' and <= 'f');
    internal static bool SafeSequence(long sequence) => sequence is > 0 and <= 9007199254740991;

    internal static async Task<byte[]?> ReadFrame(Stream input, int maximum, CancellationToken signal = default)
    {
        byte[] header = new byte[4];
        if (await input.ReadAsync(header.AsMemory(0, 1), signal) == 0) return null;
        await input.ReadExactlyAsync(header.AsMemory(1), signal);
        uint length = BinaryPrimitives.ReadUInt32BigEndian(header);
        if (length == 0 || length > maximum) throw new InvalidDataException();
        byte[] body = new byte[length];
        await input.ReadExactlyAsync(body, signal);
        return body;
    }
    internal static async Task WriteFrame<T>(Stream output, T value, int maximum, CancellationToken signal = default)
    {
        byte[] body = Encode(value);
        if (body.Length == 0 || body.Length > maximum) throw new InvalidDataException();
        byte[] header = new byte[4];
        BinaryPrimitives.WriteUInt32BigEndian(header, (uint)body.Length);
        await output.WriteAsync(header, signal);
        await output.WriteAsync(body, signal);
        await output.FlushAsync(signal);
    }
}

internal sealed record WorkerRequest([property: JsonPropertyName("version")] int Version, [property: JsonPropertyName("id")] string Id,
    [property: JsonPropertyName("operation")] string Operation, [property: JsonPropertyName("sessionId")] string SessionId,
    [property: JsonPropertyName("owner")] string Owner, [property: JsonPropertyName("payload")] JsonElement Payload = default)
{
    internal bool HasPayload => Payload.ValueKind != JsonValueKind.Undefined;
}
internal sealed record WorkerResponse([property: JsonPropertyName("version")] int Version, [property: JsonPropertyName("id")] string Id,
    [property: JsonPropertyName("status")] string Status, [property: JsonPropertyName("code")] string Code,
    [property: JsonPropertyName("owner")] string Owner, [property: JsonPropertyName("sessionId")] string SessionId,
    [property: JsonPropertyName("payload")] object? Payload = null, [property: JsonPropertyName("admission")] AdmissionReceipt? Admission = null);
internal sealed record AdmissionReceipt([property: JsonPropertyName("kind")] string Kind, [property: JsonPropertyName("outcome")] string Outcome,
    // Null means this request consumed no sequence; it never reports a previous request's consumption.
    [property: JsonPropertyName("consumedSequence"), JsonIgnore(Condition = JsonIgnoreCondition.Never)] int? ConsumedSequence,
    [property: JsonPropertyName("stagedGuardianSequence"), JsonIgnore(Condition = JsonIgnoreCondition.Never)] long? StagedGuardianSequence,
    [property: JsonPropertyName("postcondition"), JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? Postcondition = null);
internal sealed record HelloPayload([property: JsonPropertyName("workerStartUtcTicks")] string WorkerStartUtcTicks);
internal sealed record StatusPayload([property: JsonPropertyName("grants")] int Grants, [property: JsonPropertyName("supportedOperations")] string[] SupportedOperations);
internal sealed record GrantInitialization([property: JsonPropertyName("version")] int Version, [property: JsonPropertyName("owner")] string Owner,
    [property: JsonPropertyName("session")] string Session, [property: JsonPropertyName("task")] string Task, [property: JsonPropertyName("attempt")] string Attempt,
    [property: JsonPropertyName("environment")] string Environment, [property: JsonPropertyName("generation")] string Generation,
    [property: JsonPropertyName("workerPid")] int WorkerPid, [property: JsonPropertyName("workerStartUtcTicks")] string WorkerStartUtcTicks,
    [property: JsonPropertyName("guardianGeneration")] long GuardianGeneration, [property: JsonPropertyName("guardianTag")] string GuardianTag,
    [property: JsonPropertyName("guardianPid")] int GuardianPid, [property: JsonPropertyName("guardianStartUtcTicks")] string GuardianStartUtcTicks,
    [property: JsonPropertyName("key")] string Key);
internal sealed record GuardianArm([property: JsonPropertyName("generation")] long Generation, [property: JsonPropertyName("sequence")] long Sequence,
    [property: JsonPropertyName("grantSequence")] int GrantSequence, [property: JsonPropertyName("action")] string Action,
    [property: JsonPropertyName("frameId")] string FrameId, [property: JsonPropertyName("payloadDigest")] string PayloadDigest, [property: JsonPropertyName("tag")] string Tag);
internal sealed record GrantEnvelope([property: JsonPropertyName("message")] AuthenticatedGrantVerifier.GrantWire Message,
    [property: JsonPropertyName("signature")] string Signature, [property: JsonPropertyName("guardianArm")] GuardianArm? GuardianArm = null);
