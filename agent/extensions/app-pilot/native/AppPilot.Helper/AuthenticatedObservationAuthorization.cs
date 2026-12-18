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
        // It may carry either the legacy process-wide handle "0" or the approved exact HWND.
        if (grant.Purpose == "discovery")
        {
            if (grant.Operation == "observe") return operation is "enumerate" or "observe";
            // A signed probe performs only the identity/geometry enumeration needed to mint
            // a one-use input frame. It grants no semantic tree read, pixels or mutation.
            if (grant.Operation == "probe") return operation == "enumerate";
            return false;
        }
        return grant.Purpose == "observed-target" && grant.Operation == "capture" && grant.FrameId.Length > 0 &&
            grant.WindowHandle != "0" && (operation == "enumerate" || operation == "capture" || operation == "observe");
    }
}
