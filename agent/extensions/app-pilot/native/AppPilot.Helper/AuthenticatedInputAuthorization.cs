using System.Globalization;
using System.Text.Json;
using System.Text.Encodings.Web;

namespace AppPilot.Helper;

/// <summary>One exact command admitted by the native HMAC verifier; never a generic input scope.</summary>
internal sealed class AuthenticatedInputAuthorization : IInputAuthorization
{
    private readonly AuthenticatedGrantVerifier _verifier;
    private readonly AuthenticatedGrantVerifier.GrantWire _grant;
    private readonly InputRequest _request;
    private readonly string _requestSnapshot;
    private readonly string _payload;
    private static readonly JsonSerializerOptions PayloadJson = new() { Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping };

    internal AuthenticatedInputAuthorization(AuthenticatedGrantVerifier verifier, AuthenticatedGrantVerifier.GrantWire grant, InputRequest request)
    {
        _verifier = verifier; _grant = grant;
        _request = request with { Chord = request.Chord?.ToArray() };
        _requestSnapshot = JsonSerializer.Serialize(new SignedInputPayload(_request.Operation, _request.X, _request.Y, _request.EndX, _request.EndY, _request.Amount, _request.Text, _request.Chord, _request.WaitMs), PayloadJson);
        _payload = grant.Payload;
    }

    public bool Allows(InputRequest request)
    {
        if (request is null || request.Frame != _request.Frame) return false;
        if (!_verifier.TryGetLiveAdmission(out var live) || live is null || !Equals(live, _grant) ||
            _grant.Version != 2 || _grant.Purpose != "input" || _grant.Operation != "input" ||
            !StringComparer.OrdinalIgnoreCase.Equals(_grant.App, _request.Frame.Target.App.CanonicalId) ||
            _grant.ProcessId != _request.Frame.Target.ProcessId ||
            !long.TryParse(_grant.ProcessStartUtcTicks, NumberStyles.None, CultureInfo.InvariantCulture, out long started) || started != _request.Frame.Target.ProcessStartUtcTicks ||
            _grant.WindowHandle != NativeWire.Handle(_request.Frame.Target.Handle) ||
            _grant.FrameId != _request.Frame.FrameId || _grant.X != _request.Frame.Bounds.X || _grant.Y != _request.Frame.Bounds.Y ||
            _grant.Width != _request.Frame.Bounds.Width || _grant.Height != _request.Frame.Bounds.Height || _grant.DpiX != _request.Frame.DpiX || _grant.DpiY != _request.Frame.DpiY ||
            _grant.CapturedAtUtcTicks != _request.Frame.CapturedAtUtcTicks.ToString(CultureInfo.InvariantCulture)) return false;
        try
        {
            string serialized = JsonSerializer.Serialize(new SignedInputPayload(request.Operation, request.X, request.Y, request.EndX, request.EndY, request.Amount, request.Text, request.Chord, request.WaitMs), PayloadJson);
            return serialized == _requestSnapshot && _requestSnapshot == _payload;
        }
        catch { return false; }
    }
}
