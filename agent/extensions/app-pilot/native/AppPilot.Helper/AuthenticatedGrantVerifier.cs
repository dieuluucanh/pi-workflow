using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace AppPilot.Helper;

/// <summary>Verifier for the bounded v2 signed grant. Not an authorization issuer.</summary>
internal sealed class AuthenticatedGrantVerifier : IDisposable
{
    internal sealed record GrantWire([property: JsonPropertyName("version")] int Version, [property: JsonPropertyName("session")] string Session,
        [property: JsonPropertyName("task")] string Task, [property: JsonPropertyName("attempt")] string Attempt,
        [property: JsonPropertyName("environment")] string Environment, [property: JsonPropertyName("generation")] string Generation,
        [property: JsonPropertyName("workerPid")] int WorkerPid, [property: JsonPropertyName("workerStartUtcTicks")] string WorkerStartUtcTicks,
        [property: JsonPropertyName("app")] string App, [property: JsonPropertyName("processId")] int ProcessId,
        [property: JsonPropertyName("processStartUtcTicks")] string ProcessStartUtcTicks, [property: JsonPropertyName("provider")] string Provider,
        [property: JsonPropertyName("model")] string Model, [property: JsonPropertyName("operation")] string Operation,
        [property: JsonPropertyName("frame")] string Frame, [property: JsonPropertyName("nonce")] string Nonce,
        [property: JsonPropertyName("sequence")] int Sequence, [property: JsonPropertyName("issuedAtMs")] long IssuedAtMs,
        [property: JsonPropertyName("expiresAtMs")] long ExpiresAtMs,
        [property: JsonPropertyName("purpose"), JsonRequired] string Purpose = "discovery",
        [property: JsonPropertyName("windowHandle"), JsonRequired] string WindowHandle = "0",
        [property: JsonPropertyName("frameId"), JsonRequired] string FrameId = "", [property: JsonPropertyName("x"), JsonRequired] int X = 0,
        [property: JsonPropertyName("y"), JsonRequired] int Y = 0, [property: JsonPropertyName("width"), JsonRequired] int Width = 0,
        [property: JsonPropertyName("height"), JsonRequired] int Height = 0, [property: JsonPropertyName("dpiX"), JsonRequired] uint DpiX = 0,
        [property: JsonPropertyName("dpiY"), JsonRequired] uint DpiY = 0, [property: JsonPropertyName("capturedAtUtcTicks"), JsonRequired] string CapturedAtUtcTicks = "0",
        [property: JsonPropertyName("payload"), JsonRequired] string Payload = "{}",
        [property: JsonPropertyName("payloadDigest"), JsonRequired] string PayloadDigest = "44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a");
    private readonly byte[] _key;
    private readonly GrantWire _binding;
    private readonly Func<long> _now;
    private readonly long _maxLifetimeMs;
    private int _sequence;
    private GrantWire? _admitted;
    internal event Action? Disposed;

    internal AuthenticatedGrantVerifier(ReadOnlySpan<byte> key, GrantWire binding, Func<long>? now = null, long maxLifetimeMs = 60_000)
    {
        if (key.Length != 32 || maxLifetimeMs is < 1 or > 60_000) throw new ArgumentException("invalid private grant verifier configuration");
        _key = key.ToArray(); _binding = binding; _now = now ?? (() => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()); _maxLifetimeMs = maxLifetimeMs;
    }

    internal bool Accept(GrantWire message, string signature)
    {
        try
        {
            if (!Valid(message) || !NativeWire.Hex(signature, 64)) return false;
            byte[] supplied = Convert.FromHexString(signature);
            byte[] expected = HMACSHA256.HashData(_key, Canonical(message));
            if (!CryptographicOperations.FixedTimeEquals(expected, supplied) || !SameBinding(message)) return false;
            long now = _now();
            if (message.Sequence != _sequence + 1 || message.IssuedAtMs > now + 1000 || message.ExpiresAtMs <= now || message.ExpiresAtMs <= message.IssuedAtMs || message.ExpiresAtMs - message.IssuedAtMs > _maxLifetimeMs) return false;
            _sequence = message.Sequence;
            _admitted = message;
            return true;
        }
        catch { return false; }
    }

    internal bool TryGetLiveAdmission(out GrantWire? message)
    {
        message = _admitted;
        return message is not null && _now() < message.ExpiresAtMs;
    }

    internal static byte[] Canonical(GrantWire m)
    {
        using var stream = new MemoryStream();
        using (var json = new Utf8JsonWriter(stream, new JsonWriterOptions { Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping }))
        {
            json.WriteStartArray(); json.WriteNumberValue(m.Version); json.WriteStringValue(m.Session); json.WriteStringValue(m.Task);
            json.WriteStringValue(m.Attempt); json.WriteStringValue(m.Environment); json.WriteStringValue(m.Generation);
            json.WriteNumberValue(m.WorkerPid); json.WriteStringValue(m.WorkerStartUtcTicks); json.WriteStringValue(m.App);
            json.WriteNumberValue(m.ProcessId); json.WriteStringValue(m.ProcessStartUtcTicks); json.WriteStringValue(m.Provider);
            json.WriteStringValue(m.Model); json.WriteStringValue(m.Purpose); json.WriteStringValue(m.Operation); json.WriteStringValue(m.WindowHandle);
            json.WriteStringValue(m.FrameId); json.WriteStringValue(m.Frame); json.WriteNumberValue(m.X); json.WriteNumberValue(m.Y);
            json.WriteNumberValue(m.Width); json.WriteNumberValue(m.Height); json.WriteNumberValue(m.DpiX); json.WriteNumberValue(m.DpiY);
            json.WriteStringValue(m.CapturedAtUtcTicks); json.WriteStringValue(m.Payload); json.WriteStringValue(m.PayloadDigest);
            json.WriteStringValue(m.Nonce); json.WriteNumberValue(m.Sequence); json.WriteNumberValue(m.IssuedAtMs); json.WriteNumberValue(m.ExpiresAtMs); json.WriteEndArray();
        }
        return stream.ToArray();
    }

    private bool SameBinding(GrantWire m) => m.Session == _binding.Session && m.Task == _binding.Task && m.Attempt == _binding.Attempt &&
        m.Environment == _binding.Environment && m.Generation == _binding.Generation && m.WorkerPid == _binding.WorkerPid &&
        m.WorkerStartUtcTicks == _binding.WorkerStartUtcTicks;
    private static bool Valid(GrantWire m) => m.Version == 2 && Text(m.Session, 128) && Text(m.Task, 128) && Text(m.Attempt, 128) &&
        Text(m.Environment, 128) && Text(m.Generation, 128) && m.WorkerPid > 0 && NativeWire.Tick(m.WorkerStartUtcTicks, out _) && Text(m.App, 256) &&
        m.ProcessId > 0 && NativeWire.Tick(m.ProcessStartUtcTicks, out _) && Text(m.Provider, 128) && Text(m.Model, 128) && ((m.Purpose, m.Operation) is ("discovery", "observe") or ("discovery", "probe") or ("observed-target", "capture") or ("input", "input")) && HandleString(m.WindowHandle) &&
        Text(m.Frame, 256) && (m.Purpose == "discovery"
            ? m.FrameId == "" && m.X == 0 && m.Y == 0 && m.Width == 0 && m.Height == 0 && m.DpiX == 0 && m.DpiY == 0 && m.CapturedAtUtcTicks == "0"
            : m.WindowHandle != "0" && Text(m.FrameId, 256) && m.Width > 0 && m.Height > 0 && m.DpiX > 0 && m.DpiY > 0 && NativeWire.Tick(m.CapturedAtUtcTicks, out _)) &&
        Text(m.Payload, 1024) && NativeWire.Hex(m.PayloadDigest, 64) &&
        CryptographicOperations.FixedTimeEquals(SHA256.HashData(Encoding.UTF8.GetBytes(m.Payload)), Convert.FromHexString(m.PayloadDigest)) && m.Nonce.Length == 32 && m.Nonce.All(c => c is >= '0' and <= '9' or >= 'a' and <= 'f') &&
        m.Sequence > 0 && NativeWire.SafeSequence(m.IssuedAtMs) && NativeWire.SafeSequence(m.ExpiresAtMs);
    private static bool Text(string s, int max, bool allowEmpty = false) => (allowEmpty || s.Length > 0) && s.Length <= max && !s.Any(char.IsControl);
    private static bool HandleString(string s) => ulong.TryParse(s, NumberStyles.None, CultureInfo.InvariantCulture, out ulong handle) && s == handle.ToString(CultureInfo.InvariantCulture);
    public void Dispose()
    {
        CryptographicOperations.ZeroMemory(_key);
        _admitted = null;
        Disposed?.Invoke();
        Disposed = null;
    }
}
