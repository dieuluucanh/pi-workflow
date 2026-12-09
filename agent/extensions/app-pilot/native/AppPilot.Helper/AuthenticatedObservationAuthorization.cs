namespace AppPilot.Helper;

/// <summary>Live observation authority projected from one HMAC-verified native command.</summary>
internal sealed class AuthenticatedObservationAuthorization(AuthenticatedGrantVerifier verifier) : IObservationAuthorization
{
    public bool Allows(string operation, string canonicalAppId, int processId, long processStartUtcTicks)
    {
        if (!verifier.TryGetLiveAdmission(out var grant) || grant is null) return false;
        if (!StringComparer.OrdinalIgnoreCase.Equals(grant.App, canonicalAppId) || grant.ProcessId != processId ||
            !long.TryParse(grant.ProcessStartUtcTicks, System.Globalization.NumberStyles.None,
                System.Globalization.CultureInfo.InvariantCulture, out long start) || start != processStartUtcTicks) return false;

        // A discovery grant can enumerate and read a bounded snapshot, never capture pixels.
        // Observed-target capture is a distinct purpose and must name the exact helper-issued frame.
        if (grant.Purpose == "discovery") return grant.WindowHandle == "0" && grant.Operation == "observe" && (operation == "enumerate" || operation == "observe");
        return grant.Purpose == "observed-target" && grant.Operation == "capture" && grant.FrameId.Length > 0 &&
            grant.WindowHandle != "0" && (operation == "enumerate" || operation == "capture" || operation == "observe");
    }
}
