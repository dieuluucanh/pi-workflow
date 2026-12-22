using AppPilot.Helper;

namespace AppPilot.Observation.Tests;

/// <summary>
/// M6 offline native reliability policy/contract checks. Everything here is pure or
/// source-contract based: no live window, provider hook, SendInput, fixture launch
/// or real desktop interaction is executed.
/// </summary>
internal static class M6ReliabilityPolicyTests
{
    private static void Expect(bool condition, string name)
    {
        if (!condition) throw new Exception("FAIL M6 native policy: " + name);
    }

    private static void ExpectCode(string code, Action action)
    {
        try { action(); }
        catch (InvalidOperationException error) when (error.Message == code) { return; }
        throw new Exception("FAIL M6 native policy: expected " + code);
    }

    private static string HelperSource(string fileName) =>
        File.ReadAllText(Path.Combine(AppContext.BaseDirectory, "..", "..", "..", "..", "AppPilot.Helper", fileName));

    private static void ExpectSourceContains(string fileName, params string[] required)
    {
        string source = HelperSource(fileName);
        foreach (string token in required)
            Expect(source.Contains(token, StringComparison.Ordinal), $"{fileName} must contain {token}");
    }

    internal static void Run()
    {
        LaunchAttachAndReinspectionPolicy();
        UiaTreeModalAndTextPolicy();
        PointerKeyboardDpiAndDesktopPolicy();
        ReservationGuardianRecoveryAndNoIdleWaitPolicy();
        Console.WriteLine("PASS: M6 native reliability policy covers launch/attach identity, UIA bounds/modals/text, DPI/pointer mapping, protected/elevated refusal, reservation/guardian recovery and bounded waits");
    }

    private static void LaunchAttachAndReinspectionPolicy()
    {
        var app = new AppIdentity("win32", @"C:\fixture.exe", @"C:\fixture.exe", null);
        var identity = new WindowIdentity(42, 1000, 700, app);
        var reusedPid = new WindowIdentity(42, 1001, 700, app);
        var reusedHwnd = new WindowIdentity(43, 1000, 700, app);
        Expect(identity != reusedPid && identity != reusedHwnd, "PID reuse on a different process start and HWND reuse for another process are distinct identities");

        var monitor = new MonitorInfo("primary", new PhysicalRect(0, 0, 1920, 1080), 96, 96);
        WindowEntry Entry(bool visible = true, bool minimized = false, bool foreground = true, bool cloaked = false, PhysicalRect? bounds = null, MonitorInfo? monitorInfo = null) =>
            new(identity, "[REDACTED]", visible, minimized, foreground, cloaked, bounds ?? new PhysicalRect(100, 100, 800, 600), monitorInfo ?? monitor);
        Expect(WindowObservation.EvaluateCaptureWindow(Entry()) is null, "exact current window on a verified monitor is eligible");
        Expect(WindowObservation.EvaluateCaptureWindow(Entry(visible: false)) == "WINDOW_NOT_VISIBLE", "invisible/windowless owner refused");
        Expect(WindowObservation.EvaluateCaptureWindow(Entry(minimized: true)) == "WINDOW_MINIMIZED", "minimized target refused");
        Expect(WindowObservation.EvaluateCaptureWindow(Entry(cloaked: true)) == "WINDOW_CLOAKED", "cloaked target refused");
        Expect(WindowObservation.EvaluateCaptureWindow(Entry(bounds: new PhysicalRect(-1, 100, 800, 600))) == "WINDOW_NOT_FULLY_ON_VERIFIED_MONITOR", "stale/off-monitor geometry refused");
        Expect(WindowObservation.EvaluateCaptureWindow(new WindowEntry(identity, "[REDACTED]", true, false, true, false, new PhysicalRect(100, 100, 800, 600), null)) == "GEOMETRY_UNVERIFIABLE", "unverifiable monitor geometry refused");

        var withoutModal = new List<WindowObservation.InputPoint> { new(200, 200, true, true) };
        Expect(WindowObservation.EvaluateInputSurface(Entry(), true, withoutModal, false) is null, "eligible foreground input surface accepted");
        Expect(WindowObservation.EvaluateInputSurface(Entry(foreground: false), true, withoutModal, false) == "FOREGROUND_DRIFT", "slow/lost activation is refused rather than retried blind");
        Expect(WindowObservation.EvaluateInputSurface(Entry(), true, withoutModal, true) == "UNAPPROVED_MODAL_OR_WINDOW", "owned modal appearing before dispatch blocks input");
        Expect(WindowObservation.EvaluateInputSurface(Entry(), true, new List<WindowObservation.InputPoint> { new(200, 200, false, true) }, false) == "INPUT_POINT_OUT_OF_BOUNDS", "stale bounds point refused");
        Expect(WindowObservation.EvaluateInputSurface(Entry(), true, new List<WindowObservation.InputPoint> { new(200, 200, true, false) }, false) == "POINT_COVERED", "covered pointer point refused");

        ExpectSourceContains("WindowObservation.cs",
            "STALE_OR_REUSED_WINDOW_HANDLE", "APPROVED_TARGET_SET_CHANGED", "APPROVED_WINDOW_ENUMERATION_UNVERIFIABLE_OR_AMBIGUOUS",
            "PACKAGED_IDENTITY_UNAVAILABLE", "UNSUPPORTED:PACKAGED_IDENTITY", "GetPackageFamilyName", "GetApplicationUserModelId",
            "process.StartTime.ToUniversalTime().Ticks", "current.Identity.ProcessStartUtcTicks != expected.ProcessStartUtcTicks",
            "EligibleWindow", "GwOwner", "GetWindow(hwnd, GwOwner) != IntPtr.Zero");
        Console.WriteLine("PASS: M6 native launch/attach identity checks exact PID/start/HWND/app identity, packaged vs classic classification, eligible single window and bounded reinspection");
    }

    private static void UiaTreeModalAndTextPolicy()
    {
        var unicode = LocalSemanticProtocol.BoundedText("😀漢字\n\tend\u0007", 6, false);
        Expect(unicode.Text == "😀漢字end" && !unicode.Truncated, "bounded text preserves Unicode runes and strips multiline/control characters");
        var truncated = LocalSemanticProtocol.BoundedText("😀😀😀", 2, false);
        Expect(truncated.Text == "😀😀" && truncated.Truncated, "bounded text truncates by Unicode rune, never by UTF-16 code unit");
        Expect(LocalSemanticProtocol.BoundedText("secret", 80, true).Text == "[REDACTED]", "password text is always redacted");
        Expect(LocalSemanticProtocol.Text("héllo 漢字") && !LocalSemanticProtocol.Text("bad\u0001"), "protocol text validation accepts Unicode and refuses control characters");
        Expect(!LocalSemanticProtocol.Text("line\nbreak"), "protocol field text refuses newlines");

        var target = new LocalSemanticTargetDto("fixture", 42, "1234", "77");
        LocalSemanticRequest Request(string command, LocalSemanticPayloadDto? payload) =>
            new(2, "session", "owner", 1, command, "local-uia", "env", command, target, "doc", "control", null, null, null, null, null, null, 5000, payload);
        Expect(LocalSemanticProtocol.ValidateCommandPayload(Request("act-set-empty-text", new LocalSemanticPayloadDto(Text: "bad\0text", ExpectedValue: ""))) == "PAYLOAD_INVALID", "embedded NUL set-text refused");
        Expect(LocalSemanticProtocol.ValidateCommandPayload(Request("act-set-empty-text", new LocalSemanticPayloadDto(Text: new string('a', 4097), ExpectedValue: ""))) == "PAYLOAD_INVALID", "oversized set-text refused");
        Expect(LocalSemanticProtocol.ValidateCommandPayload(Request("set-value", new LocalSemanticPayloadDto(Value: "héllo 漢字\nsecond line", ExpectedValue: "old"))) is null, "Unicode/multiline set-value remains bounded and accepted");
        Expect(LocalSemanticProtocol.ValidateCommandPayload(Request("set-value", new LocalSemanticPayloadDto(Value: new string('z', 4097), ExpectedValue: "old"))) == "PAYLOAD_INVALID", "oversized set-value refused");

        var focused = new WindowsPostconditionProbe.FocusedElementSnapshot(42, 701, 700, false, false, RuntimeId: "42.701");
        Expect(!WindowsPostconditionProbe.EvaluatePreparedFocus(700, focused with { RuntimeId = null }, () => "").FocusAllowed, "missing runtime identity refuses recipient binding");
        Expect(WindowsPostconditionProbe.EvaluatePreparedFocus(700, focused with { RuntimeId = null }, () => "").Failure == "RECIPIENT_IDENTITY_MISSING", "missing runtime identity has bounded refusal code");
        Expect(WindowsPostconditionProbe.EvaluatePreparedFocus(700, focused, () => "before").FocusAllowed, "exact runtime-bound recipient accepted");
        Expect(WindowsPostconditionProbe.RecipientOf(focused) != WindowsPostconditionProbe.RecipientOf(focused with { RuntimeId = "42.702" }), "swapped same-HWND control gets a distinct recipient identity");
        Expect(!WindowsPostconditionProbe.EvaluateFocus(700, focused with { IsPassword = true }, () => "secret").FocusAllowed, "password recipient refused");
        Expect(!WindowsPostconditionProbe.EvaluateFocus(700, focused with { TopLevelWindowHandle = 0 }, () => "").FocusAllowed, "missing top-level handle refuses focus");
        Expect(WindowsPostconditionProbe.EvaluateTypedText("héllo 漢字 😀", "\nline", "héllo 漢字 😀\r\nline") == PostconditionState.Verified, "exact Unicode/multiline readback verified");
        Expect(WindowsPostconditionProbe.EvaluateTypedText("prefix", "typed", "prefix typed extra") == PostconditionState.Failed, "prefix/duplicate substring readback fails closed");
        Expect(WindowsPostconditionProbe.EvaluateTypedText("", "typed", null) == PostconditionState.Unverified, "truncated/unreadable text readback stays unverified");
        Expect(WindowsPostconditionProbe.TextReadCap == 65536, "text readback cap stays bounded");

        ExpectSourceContains("WindowObservation.cs",
            "NodeLimit = 256", "DepthLimit = 12", "SnapshotBudget = TimeSpan.FromSeconds(2)", "UIA_TIME_LIMIT_OR_UNVERIFIABLE",
            "UIA_ACCESS_DENIED", "UIA_UNAVAILABLE", "ElementNotAvailableException", "UIA_BYTE_LIMIT", "UIA_SNAPSHOT_INCOMPLETE",
            "HasOwnedModal", "MODAL_STATE_UNVERIFIABLE", "UNAPPROVED_MODAL_OR_WINDOW");
        ExpectSourceContains("SemanticWorker.cs",
            "MaxNodes = 256", "MaxDepth = 12", "MaxTextChars = 80", "MaxValueChars = 256", "MaxTreeBytes = 128 * 1024",
            "OperationBudget", "LOCAL_UI_TIMEOUT", "LOCAL_EDITOR_PASSWORD_PROTECTED", "LOCAL_VALUE_READBACK_UNAVAILABLE",
            "ReadValueExact", "IsPassword", "WindowPattern", "IsModal", "tabRef", "documentRef", "LOCAL_MODAL_PRESENT");
        ExpectSourceContains("NativeInput.cs", "TextReadCap = 65536", "RECIPIENT_IDENTITY_MISSING", "RECIPIENT_CHANGED_BEFORE_SEND", "EvaluateTypedText");
        Console.WriteLine("PASS: M6 native UIA bounds/timeouts/modal/tab-document-recipient identity and Unicode/multiline/control/truncated readback policies");
    }

    private static void PointerKeyboardDpiAndDesktopPolicy()
    {
        Expect(NativeInput.VirtualDesktopAbsolute(-1920, 0, 3840, 2160, -1920, 0) == (0, 0), "negative-origin monitor top-left maps to 0,0");
        Expect(NativeInput.VirtualDesktopAbsolute(-1920, 0, 3840, 2160, 1919, 2159) == (65535, 65535), "virtual desktop bottom-right maps to 65535,65535");
        Expect(NativeInput.VirtualDesktopAbsolute(-1920, 0, 3841, 2161, 0, 1080) == (32768, 32768), "virtual desktop center maps across mixed-DPI/KVM span");
        ExpectCode("VIRTUAL_DESKTOP_GEOMETRY_UNVERIFIABLE", () => NativeInput.VirtualDesktopAbsolute(-1920, 0, 3840, 2160, 1920, 0));
        ExpectCode("VIRTUAL_DESKTOP_GEOMETRY_UNVERIFIABLE", () => NativeInput.VirtualDesktopAbsolute(-1920, 0, 3840, 2160, -1921, 0));
        ExpectCode("VIRTUAL_DESKTOP_GEOMETRY_UNVERIFIABLE", () => NativeInput.VirtualDesktopAbsolute(0, 0, 0, 1080, 0, 0));

        ExpectSourceContains("NativeInput.cs",
            "VirtualDesktopAbsolute", "GetSystemMetrics(76)", "GetSystemMetrics(77)", "GetSystemMetrics(78)", "GetSystemMetrics(79)",
            "0x0001 | 0x8000 | 0x4000", "INPUT_GEOMETRY_CHANGED", "STALE_INPUT_FRAME",
            "0x0002", "0x0004", "0x0008", "0x0010", "0x0800", "mid",
            "FOCUS_NOT_CONFIRMED", "FOCUS_UNVERIFIED");
        ExpectSourceContains("WindowObservation.cs",
            "PHYSICAL_DPI_CONTEXT_UNVERIFIABLE", "DPI_AWARENESS_SYSTEM_UNSUPPORTED", "SECURE_DESKTOP", "INPUT_DESKTOP_UNAVAILABLE",
            "SESSION_DISCONNECTED_OR_MISMATCH", "INTEGRITY_MISMATCH", "ELEVATED_PROCESS_BLOCKED",
            "GetWindowDisplayAffinity", "PROTECTED_CONTENT", "CAPTURE_PROTECTION_UNVERIFIABLE", "WINDOW_OCCLUDED", "FOREGROUND_DRIFT");
        ExpectSourceContains("InputGuardianHost.cs",
            "SECURE_DESKTOP_OR_UNVERIFIABLE", "SESSION_DISCONNECTED", "BASELINE_INPUT_CONFLICT_", "GuardianLedger", "GuardianShieldPolicy",
            "GuardianDesktopUi", "StopOwnedWorker", "ReleaseSnapshot", "SendTagged");
        Console.WriteLine("PASS: M6 native pointer/keyboard virtual-desktop/DPI mapping, click variants/drag midpoint/scroll/focus and non-elevated/non-secure/protected-content refusal policies");
    }

    private static void ReservationGuardianRecoveryAndNoIdleWaitPolicy()
    {
        ExpectSourceContains("ReservationWatchdog.cs",
            "ReservationExclusionPolicy.Method", "RestoreOwned", "OnPipeClosed", "Tick(", "CheckTarget()",
            "EmergencyStopRequested", "ENABLEWINDOW_EXCLUSION_FORBIDDEN",
            "RELEASED_TARGET_REPLACED", "EXPIRED_RESTORED", "TARGET_LOST_RESTORED", "EXCLUSION_RESTORE_UNCERTAIN");
        ExpectSourceContains("ReservationExclusion.cs",
            "provider-preserving-shield", "EnableWindowPreservesProvider", "RequiresProviderPreservingExclusion",
            "TargetExclusionGuard", "GuardianDesktopUi", "GuardianShieldPolicy.IsShieldBypassKey", "WmHotkey",
            "SetWinEventHook", "EventSystemForeground", "SetForegroundWindow", "IsTargetOrOwned", "GaRootOwner", "GwOwner",
            "Restore()", "VerifyTargetUsable()");
        ExpectSourceContains("InputGuardianHost.cs",
            "Cleanup()", "Interlocked.Exchange(ref _cleanupStarted", "HeldCount != 0", "TimeSpan.FromMilliseconds(500)",
            "AddSeconds(5)", "StopRequested", "TakeoverOrContextLost", "_cleanupComplete.Set()");
        ExpectSourceContains("GuardianDispatcher.cs", "EMERGENCY_STOP_", "USER_TAKEOVER_", "WorkerDied");

        // No idle-wait/polling-for-quiet may exist in reservation/action dispatch paths.
        string nativeInput = HelperSource("NativeInput.cs");
        string watchdog = HelperSource("ReservationWatchdog.cs");
        string exclusion = HelperSource("ReservationExclusion.cs");
        Expect(!nativeInput.Contains("Thread.Sleep", StringComparison.Ordinal), "NativeInput action path contains no idle sleep");
        Expect(!watchdog.Contains("Thread.Sleep", StringComparison.Ordinal), "reservation watchdog contains no Thread.Sleep idle wait");
        Expect(!exclusion.Contains("Thread.Sleep", StringComparison.Ordinal), "target exclusion/action path contains no Thread.Sleep idle wait");
        Expect(!ReservationExclusionPolicy.Method.Contains("enablewindow", StringComparison.OrdinalIgnoreCase), "reservation method is provider-preserving shield, not EnableWindow");
        Console.WriteLine("PASS: M6 native provider-preserving reservation, guardian/held-input cleanup, watchdog/pipe-close/stop-hotkey recovery and bounded non-idle-wait policies");
    }
}
