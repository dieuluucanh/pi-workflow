namespace AppPilot.Helper;

/// <summary>
/// The virtual-key domain a physical input can occupy. GetAsyncKeyState is only defined
/// for 0x01..0xFE; 0 and 0xFF are not keys, so the guardian must never treat them as held
/// input (0xFF reads "down" on some hosts).
/// </summary>
internal static class InputBaseline
{
    internal const int MinCode = 0x01;
    internal const int MaxCode = 0xFE;

    internal static bool InDomain(int code) => code is >= MinCode and <= MaxCode;

    internal static IEnumerable<int> ScanCodes()
    {
        for (int code = MinCode; code <= MaxCode; code++) yield return code;
    }

    /// <summary>First down code inside the domain, or null when no physical input is held.</summary>
    internal static int? Conflict(IEnumerable<int> downCodes)
    {
        foreach (int code in downCodes)
            if (InDomain(code)) return code;
        return null;
    }
}
