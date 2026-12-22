using System.Globalization;
using System.Text.Json.Serialization;

namespace AppPilot.Helper;

internal sealed record SignedInputPayload([property: JsonPropertyName("operation")] string Operation, [property: JsonPropertyName("x")] int X = 0,
    [property: JsonPropertyName("y")] int Y = 0, [property: JsonPropertyName("endX")] int EndX = 0, [property: JsonPropertyName("endY")] int EndY = 0,
    [property: JsonPropertyName("amount")] int Amount = 0, [property: JsonPropertyName("text")] string? Text = null,
    [property: JsonPropertyName("chord")] string[]? Chord = null, [property: JsonPropertyName("waitMs")] int WaitMs = 0);

/// <summary>Consumes only a verifier-admitted, exact v2 input command. Guardian remains independent.</summary>
internal static class AuthenticatedInputDispatcher
{
    internal static InputResult Dispatch(AuthenticatedGrantVerifier verifier, AuthenticatedGrantVerifier.GrantWire wire, IGuardianInputBinding? guardian = null, IInputPlatform? platform = null, IPostconditionProbe? postcondition = null)
    {
        if (!verifier.TryGetLiveAdmission(out var live) || live is null || !Equals(live, wire) || wire.Purpose != "input" || wire.Operation != "input") return new(InputDelivery.NotDelivered, "NO_LIVE_INPUT_GRANT");
        SignedInputPayload payload;
        try { payload = NativeWire.Read<SignedInputPayload>(System.Text.Encoding.UTF8.GetBytes(wire.Payload)); }
        catch { return new(InputDelivery.NotDelivered, "INVALID_SIGNED_INPUT_PAYLOAD"); }
        if (!ulong.TryParse(wire.WindowHandle, NumberStyles.None, CultureInfo.InvariantCulture, out ulong hwnd) || !NativeWire.Tick(wire.ProcessStartUtcTicks, out long start) ||
            !NativeWire.Tick(wire.CapturedAtUtcTicks, out long captured)) return new(InputDelivery.NotDelivered, "INVALID_SIGNED_INPUT_TARGET");
        var target = new WindowIdentity(wire.ProcessId, start, unchecked((long)hwnd), new AppIdentity("win32", wire.App, wire.App, null));
        var frame = new InputFrame(target, new PhysicalRect(wire.X, wire.Y, wire.Width, wire.Height), wire.DpiX, wire.DpiY, wire.FrameId, captured);
        // The helper ledger, not the host's self-assertion, proves this exact frame was captured
        // by this verifier and is consumed once here.
        try { AuthenticatedObservationDispatcher.RequireCapturedInputFrame(verifier, wire, DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()); }
        catch (InvalidOperationException ex) { return new(InputDelivery.NotDelivered, ex.Message); }
        var request = new InputRequest(payload.Operation, frame, payload.X, payload.Y, payload.EndX, payload.EndY, payload.Amount, payload.Text, payload.Chord?.ToArray(), payload.WaitMs);
        var authorization = new AuthenticatedInputAuthorization(verifier, wire, request);
        // Expected validation errors are exclusively before delivery. NativeInput handles
        // failures after crossing the platform delivery boundary as uncertain outcomes.
        try { return new NativeInput(authorization, platform, guardian, postcondition).Execute(request); }
        catch (InvalidOperationException) { return new(InputDelivery.NotDelivered, "NATIVE_INPUT_BLOCKED"); }
    }
}
