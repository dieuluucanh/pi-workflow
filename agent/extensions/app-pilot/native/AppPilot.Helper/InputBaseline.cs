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

    /// <summary>Scan the physical keyboard domain; only the high (currently-down) bit is authoritative.</summary>
    internal static int[] DownCodes(Func<int, short> state) =>
        ScanCodes().Where(vk => (state(vk) & 0x8000) != 0).ToArray();
}

/// <summary>
/// Guardian ledger identities are separate from the keyboard scan domain. Keyboard virtual keys
/// keep the 0x01..0xFE domain; mouse buttons, motion and wheel have explicit identities so a
/// tagged mouse hold can be accounted for and released without pretending it is a scan code.
/// </summary>
internal static class GuardianInputCodes
{
    internal const int LeftButton = 0x101;
    internal const int RightButton = 0x102;
    internal const int MiddleButton = 0x104;
    internal const int XButton1 = 0x105;
    internal const int XButton2 = 0x106;
    internal const int Motion = 0x200;
    internal const int Wheel = 0x201;
    internal const int HorizontalWheel = 0x202;

    internal static bool IsKeyboard(int code) => InputBaseline.InDomain(code);
    internal static bool IsMouseButton(int code) => code is LeftButton or RightButton or MiddleButton or XButton1 or XButton2;
    internal static bool IsTransient(int code) => code is Motion or Wheel or HorizontalWheel;
    internal static bool IsLedgerIdentity(int code) => IsKeyboard(code) || IsMouseButton(code);

    /// <summary>A tagged event after the one-second arm window is a late own event, never a takeover.</summary>
    internal static bool IsLateOwnEvent(bool injected, bool tagged, bool cleanupReleaseMode, long armedUntilUtcTicks, long nowTicks) =>
        injected && tagged && !cleanupReleaseMode && nowTicks > armedUntilUtcTicks;

    /// <summary>Map a low-level mouse hook message (WM_MOUSE*) to one distinct ledger identity.</summary>
    // Keep this pure so the same mapping can be exercised with synthetic hook messages.
    internal static MouseRoute MapMouseMessage(int message, int mouseData)
    {
        int xButton = unchecked((short)(mouseData >> 16)) == 2 ? XButton2 : XButton1;
        return message switch
        {
            0x0200 => new(Motion, false, false),
            0x0201 => new(LeftButton, true, false),
            0x0202 => new(LeftButton, false, true),
            0x0204 => new(RightButton, true, false),
            0x0205 => new(RightButton, false, true),
            0x0207 => new(MiddleButton, true, false),
            0x0208 => new(MiddleButton, false, true),
            0x020B => new(xButton, true, false),
            0x020C => new(xButton, false, true),
            0x020A => new(Wheel, false, false),
            0x020E => new(HorizontalWheel, false, false),
            _ => new(0, false, false)
        };
    }
}

internal readonly record struct MouseRoute(int Code, bool Down, bool Up);

internal enum ShieldAction { Observe, Suppress, PassThrough }

/// <summary>
/// Shield classification shared by the low-level hook and offline policy tests. While the target
/// is shielded, a physical event outside the target passes to the operator without becoming a
/// takeover; target-directed input is suppressed; emergency/system shortcuts remain available.
/// </summary>
internal static class GuardianShieldPolicy
{
    internal static bool IsShieldBypassKey(int vk, bool ctrlDown, bool altDown) =>
        (vk == 0x13 && ctrlDown && altDown) || vk is 0x5B or 0x5C or 0x09 || (vk == 0x1B && ctrlDown);

    internal static ShieldAction Evaluate(bool armed, bool own, bool injected, bool targetsShield)
    {
        if (!armed || own) return ShieldAction.Observe;
        if (targetsShield) return ShieldAction.Suppress;
        return injected ? ShieldAction.Observe : ShieldAction.PassThrough;
    }
}
