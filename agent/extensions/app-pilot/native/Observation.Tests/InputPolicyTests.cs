using AppPilot.Helper;
using System.Security.Cryptography;
using System.Text;

namespace AppPilot.Observation.Tests;

internal static class InputPolicyTests
{
    private sealed class Permit(bool allow = true) : IInputAuthorization
    {
        internal bool Allowed = allow;
        public bool Allows(InputRequest request) => Allowed && request.Frame.Target.ProcessId == Identity.ProcessId && request.Frame.Target.ProcessStartUtcTicks == Identity.ProcessStartUtcTicks && request.Operation is "focus" or "move" or "click" or "doubleClick" or "rightClick" or "drag" or "scroll" or "type" or "chord" or "wait" or "close" or "detach";
    }
    private sealed class FakePostcondition(PostconditionState state, PostconditionPreparation? preparation = null, PostconditionPreparation? reconfirmedPreparation = null) : IPostconditionProbe
    {
        private int _preparations;
        public PostconditionPreparation Prepare(InputRequest request) => _preparations++ == 0
            ? preparation ?? PostconditionPreparation.Allow
            : reconfirmedPreparation ?? preparation ?? PostconditionPreparation.Allow;
        public PostconditionState Verify(InputRequest request, PostconditionPreparation prepared) => state;
    }
    private sealed class FakeGuardian : IGuardianInputBinding
    {
        internal bool Ready = true, ArmAccepted = true;
        internal int Arms, Disarms;
        internal const ulong Tag = 0x123456789abcdef0;
        public bool IsReady => Ready;
        public ulong VerifiedTag => Tag;
        public bool Arm(InputRequest request) { Arms++; return Ready && ArmAccepted; }
        public void Disarm() { Disarms++; }
    }
    private sealed class FakePlatform(WindowEntry entry) : IInputPlatform
    {
        public WindowEntry Entry = entry;
        public bool Safe = true;
        public bool Modal;
        public Action? OnSurface;
        public Action? OnSend;
        public Action? OnFocus;
        public uint Accepted = uint.MaxValue;
        public int Sends;
        public int SurfaceCalls;
        public List<NativeInput.InputRecord> Last = [];
        public void EnsureSafeDesktop(WindowIdentity target) { if (!Safe) throw new InvalidOperationException("SECURE_DESKTOP"); }
        public void EnsureNoUnapprovedModal(WindowIdentity target) { if (Modal) throw new InvalidOperationException("UNAPPROVED_MODAL_OR_WINDOW"); }
        public WindowEntry? Current(WindowIdentity identity) => Entry;
        public void EnsureInteractionSurface(WindowEntry window, InputRequest request) { SurfaceCalls++; OnSurface?.Invoke(); }
        public bool Focus(long hwnd) { OnFocus?.Invoke(); return true; }
        public uint Send(IReadOnlyList<NativeInput.InputRecord> records) { Sends++; Last = records.ToList(); OnSend?.Invoke(); return Accepted == uint.MaxValue ? (uint)records.Count : Accepted; }
        public void Wait(int milliseconds, CancellationToken cancellationToken) { }
        public bool Close(long hwnd) => true;
    }
    private static readonly WindowIdentity Identity = new(7, 77, 700, new AppIdentity("win32", @"C:\fixture.exe", @"C:\fixture.exe", null));
    private static WindowEntry Entry(bool foreground = true, PhysicalRect? bounds = null) => new(Identity, "[REDACTED]", true, false, foreground, false, bounds ?? new PhysicalRect(-100, 20, 300, 200), new MonitorInfo("test", new PhysicalRect(-1920, 0, 1920, 1080), 144, 144));
    private static InputFrame Frame(long ageTicks = 0) => new(Identity, new PhysicalRect(-100, 20, 300, 200), 144, 144, "fixture-frame", DateTime.UtcNow.Ticks - ageTicks);
    private static void Expect(string code, Action action) { try { action(); } catch (InvalidOperationException ex) when (ex.Message == code) { return; } throw new Exception($"expected input refusal {code}"); }

    internal static void Run()
    {
        var ledger = new GuardianLedger(2, 4);
        ledger.SetBaseline([]);
        if (ledger.Observe(0x11, true, false, true, true) || ledger.HeldCount != 1 || !ledger.ReleaseSnapshot().SequenceEqual([0x11])) throw new Exception("tagged down was not ledgered");
        if (ledger.Observe(0x11, false, true, true, true) || ledger.HeldCount != 0) throw new Exception("tagged up was not removed");
        ledger.Observe(0x12, true, false, true, true);
        if (!ledger.Observe(0x12, false, false, false, false) || ledger.ReleaseSnapshot().Length != 0) throw new Exception("genuine input conflict did not suppress release");
        var foreignInjection = new GuardianLedger(2);
        if (!foreignInjection.Observe(0x200, false, false, true, false) || foreignInjection.ReleaseSnapshot().Length != 0) throw new Exception("foreign injected pointer movement did not signal conflict");
        var ownMove = new GuardianLedger(2);
        if (ownMove.Observe(0x200, false, false, true, true) || ownMove.ReleaseSnapshot().Length != 0) throw new Exception("verified tagged own movement was misclassified as takeover");
        var baseline = new GuardianLedger(2);
        baseline.SetBaseline([0x10]);
        if (!baseline.Observe(0x10, true, false, true, true) || baseline.ReleaseSnapshot().Length != 0) throw new Exception("baseline-held input was claimed or blanket-released");
        var overflow = new GuardianLedger(1);
        overflow.Observe(1, true, false, true, true);
        if (!overflow.Observe(2, true, false, true, true) || overflow.ReleaseSnapshot().Length != 0) throw new Exception("ledger cap did not fail closed");
        foreach (int button in new[] { GuardianInputCodes.LeftButton, GuardianInputCodes.RightButton, GuardianInputCodes.MiddleButton, GuardianInputCodes.XButton1, GuardianInputCodes.XButton2 })
        {
            var mouse = new GuardianLedger(4);
            if (mouse.Observe(button, true, false, true, true) || mouse.HeldCount != 1 || mouse.Conflicted || !mouse.ReleaseSnapshot().SequenceEqual([button])) throw new Exception($"owned mouse button 0x{button:X2} hold was not accountable");
            if (mouse.Observe(button, false, true, true, true) || mouse.HeldCount != 0 || mouse.Conflicted) throw new Exception($"owned mouse button 0x{button:X2} release was not cleared");
        }
        var mixedHolds = new GuardianLedger(4);
        mixedHolds.Observe(GuardianInputCodes.LeftButton, true, false, true, true);
        mixedHolds.Observe(0x11, true, false, true, true);
        if (!mixedHolds.ReleaseSnapshot().SequenceEqual([0x11, GuardianInputCodes.LeftButton]) || mixedHolds.HeldCount != 2) throw new Exception("mixed keyboard/mouse holds were not both tracked for release");
        var outOfOrder = new GuardianLedger(4);
        if (outOfOrder.Observe(GuardianInputCodes.LeftButton, false, true, true, true) || outOfOrder.HeldCount != 0 || outOfOrder.Conflicted) throw new Exception("out-of-order release fabricated or conflicted a hold");
        var tagMismatch = new GuardianLedger(4);
        if (!tagMismatch.Observe(GuardianInputCodes.LeftButton, true, false, true, false) || tagMismatch.ReleaseSnapshot().Length != 0) throw new Exception("wrong tag on a mouse hold was claimed for release");
        var transient = new GuardianLedger(4);
        if (transient.Observe(GuardianInputCodes.Wheel, false, false, true, true) || transient.Observe(GuardianInputCodes.HorizontalWheel, false, false, true, true) || transient.Observe(GuardianInputCodes.Motion, false, false, true, true) || transient.HeldCount != 0 || transient.Conflicted) throw new Exception("own tagged transient mouse events became holds or conflicts");
        if (!GuardianInputCodes.IsLateOwnEvent(true, true, false, 100, 101) || GuardianInputCodes.IsLateOwnEvent(true, true, false, 100, 100) || GuardianInputCodes.IsLateOwnEvent(true, true, true, 100, 101) || GuardianInputCodes.IsLateOwnEvent(true, false, false, 100, 101)) throw new Exception("one-second arm expiry classification widened or narrowed late own events");
        (int Code, bool Down, bool Up)[] routes =
        [
            (GuardianInputCodes.Motion, false, false), (GuardianInputCodes.LeftButton, true, false), (GuardianInputCodes.LeftButton, false, true),
            (GuardianInputCodes.RightButton, true, false), (GuardianInputCodes.RightButton, false, true), (GuardianInputCodes.MiddleButton, true, false),
            (GuardianInputCodes.MiddleButton, false, true), (GuardianInputCodes.XButton1, true, false), (GuardianInputCodes.XButton2, true, false),
            (GuardianInputCodes.XButton2, false, true), (GuardianInputCodes.Wheel, false, false), (GuardianInputCodes.HorizontalWheel, false, false)
        ];
        int[] messages = [0x0200, 0x0201, 0x0202, 0x0204, 0x0205, 0x0207, 0x0208, 0x020B, 0x020B, 0x020C, 0x020A, 0x020E];
        int[] mouseData = [0, 0, 0, 0, 0, 0, 0, 1 << 16, 2 << 16, 2 << 16, 120 << 16, 120 << 16];
        for (int i = 0; i < messages.Length; i++)
        {
            var route = GuardianInputCodes.MapMouseMessage(messages[i], mouseData[i]);
            if ((route.Code, route.Down, route.Up) != routes[i]) throw new Exception($"mouse message 0x{messages[i]:X4} mapped to wrong identity");
        }
        if (GuardianInputCodes.MapMouseMessage(0x0299, 0).Code != 0) throw new Exception("unknown mouse message mapped to a hold identity");
        Console.WriteLine("PASS: guardian ledger tracks tagged down/up (keyboard and mouse buttons), separates scan domain from mouse identities, maps wheel/motion/X buttons, expires late own events, and fails closed at capacity");

        if (!InputBaseline.ScanCodes().SequenceEqual(Enumerable.Range(0x01, 0xFE))) throw new Exception("baseline scan domain is not exactly 0x01..0xFE");
        if (InputBaseline.Conflict([0xFF]) is not null || InputBaseline.Conflict([0x10]) != 0x10) throw new Exception("baseline conflict classification accepted an out-of-domain code or missed a real key");
        var syntheticKeys = new Dictionary<int, short> { [0x10] = unchecked((short)0x8000), [0x11] = 0x0001, [0xFF] = unchecked((short)0x8000) };
        if (!InputBaseline.DownCodes(vk => syntheticKeys.GetValueOrDefault(vk, (short)0)).SequenceEqual([0x10])) throw new Exception("baseline scan did not isolate the high currently-down bit or leaked 0xFF/low-bit state");
        var oddCode = new GuardianLedger(2);
        if (oddCode.Observe(0xFF, true, false, false, false) || oddCode.HeldCount != 0 || oddCode.ReleaseSnapshot().Length != 0) throw new Exception("out-of-domain 0xFF was tracked as held input");
        foreach (int invalid in new[] { 0, 0xFF }) { try { new GuardianLedger(2).SetBaseline([invalid]); throw new Exception($"baseline accepted out-of-domain {invalid}"); } catch (ArgumentOutOfRangeException) { } }
        Console.WriteLine("PASS: baseline scans exactly 0x01..0xFE; 0xFF is never a held key; ledger refuses out-of-domain baselines");

        if (!GuardianControl.RequiresGuardianArm("click") || !GuardianControl.RequiresGuardianArm("type") || GuardianControl.RequiresGuardianArm("focus") || GuardianControl.RequiresGuardianArm("wait") || GuardianControl.RequiresGuardianArm("close") || GuardianControl.RequiresGuardianArm("detach")) throw new Exception("guardian arm action classification does not separate injected input from signed host lifecycle actions");
        foreach (string lifecycle in new[] { "focus", "wait", "close", "detach" })
        {
            if (!GuardianControl.InputActions.Contains(lifecycle) || GuardianControl.RequiresGuardianArm(lifecycle)) throw new Exception($"host lifecycle action {lifecycle} is not consistently classified");
        }
        foreach (string injected in new[] { "move", "click", "doubleClick", "rightClick", "drag", "scroll", "type", "chord" })
        {
            if (!GuardianControl.InputActions.Contains(injected) || !GuardianControl.RequiresGuardianArm(injected)) throw new Exception($"injected action {injected} is not consistently classified");
        }
        var colonSetup = GuardianDispatcher.SetupFailureCode(new InvalidOperationException("BASELINE_INPUT_CONFLICT_11_12: raw:detail"));
        if (colonSetup != "GUARDIAN_SETUP_BASELINE_INPUT_CONFLICT_11_12" || !System.Text.RegularExpressions.Regex.IsMatch(colonSetup, "^[A-Z0-9_]{1,64}$")) throw new Exception($"guardian setup code did not survive colon/bounded formatting: {colonSetup}");
        var rawSetup = GuardianDispatcher.SetupFailureCode(new InvalidOperationException("raw detail: with colon"));
        if (rawSetup != "GUARDIAN_SETUP_INVALIDOPERATIONEXCEPTION" || !System.Text.RegularExpressions.Regex.IsMatch(rawSetup, "^[A-Z0-9_]{1,64}$")) throw new Exception($"raw setup exception was not reduced to a bounded code: {rawSetup}");
        var longSetup = GuardianDispatcher.SetupFailureCode(new System.ComponentModel.Win32Exception(5, new string('A', 48) + ": detail"));
        if (longSetup.Length != 64 || !System.Text.RegularExpressions.Regex.IsMatch(longSetup, "^[A-Z0-9_]{1,64}$") || !longSetup.StartsWith("GUARDIAN_SETUP_", StringComparison.Ordinal) || !longSetup.EndsWith("_W32_5", StringComparison.Ordinal)) throw new Exception($"long setup code exceeded the bounded frame code: len={longSetup.Length}");
        var win32Setup = GuardianDispatcher.SetupFailureCode(new System.ComponentModel.Win32Exception(5, "access: denied"));
        if (win32Setup != "GUARDIAN_SETUP_WIN32EXCEPTION_W32_5" || !System.Text.RegularExpressions.Regex.IsMatch(win32Setup, "^[A-Z0-9_]{1,64}$")) throw new Exception($"win32 setup suffix was not preserved: {win32Setup}");
        Console.WriteLine("PASS: guardian action classification matches advertised injected/lifecycle operations and setup refusals stay bounded upstream");

        if (!GuardianShieldPolicy.IsShieldBypassKey(0x13, true, true) || !GuardianShieldPolicy.IsShieldBypassKey(0x5B, false, false) || !GuardianShieldPolicy.IsShieldBypassKey(0x5C, false, false) || !GuardianShieldPolicy.IsShieldBypassKey(0x09, false, false) || !GuardianShieldPolicy.IsShieldBypassKey(0x1B, true, false)) throw new Exception("shield swallowed the emergency hotkey or system bypass shortcut");
        if (GuardianShieldPolicy.IsShieldBypassKey(0x0D, false, false) || GuardianShieldPolicy.IsShieldBypassKey(0x1B, false, false) || GuardianShieldPolicy.IsShieldBypassKey(0x41, false, false)) throw new Exception("shield bypass classification whitelisted an ordinary key");
        if (GuardianShieldPolicy.Evaluate(armed: true, own: false, injected: false, targetsShield: false) != ShieldAction.PassThrough) throw new Exception("shielded operator input outside the target was not passed through (or was classified as takeover)");
        if (GuardianShieldPolicy.Evaluate(armed: true, own: false, injected: false, targetsShield: true) != ShieldAction.Suppress || GuardianShieldPolicy.Evaluate(armed: true, own: false, injected: true, targetsShield: true) != ShieldAction.Suppress) throw new Exception("shielded target intervention was not suppressed");
        if (GuardianShieldPolicy.Evaluate(armed: false, own: false, injected: false, targetsShield: false) != ShieldAction.Observe || GuardianShieldPolicy.Evaluate(armed: true, own: true, injected: true, targetsShield: false) != ShieldAction.Observe) throw new Exception("shield decision hid unshielded or own tagged events from the ledger");
        var outsideOperator = new GuardianLedger(4);
        // Simulated hook path: shield classification passes unrelated physical input without consulting the ledger.
        var outsideAction = GuardianShieldPolicy.Evaluate(armed: true, own: false, injected: false, targetsShield: false);
        if (outsideAction != ShieldAction.PassThrough || outsideOperator.Conflicted || outsideOperator.HeldCount != 0) throw new Exception("operator key outside the reserved target caused a guardian conflict");
        var targetIntervention = new GuardianLedger(4);
        if (!targetIntervention.Observe(0x0D, true, false, false, false) || targetIntervention.ReleaseSnapshot().Length != 0) throw new Exception("unshielded physical target intervention was not reported as takeover");
        var emergencyOperator = new GuardianLedger(4);
        if (!GuardianShieldPolicy.IsShieldBypassKey(0x13, true, true) || emergencyOperator.Conflicted) throw new Exception("emergency hotkey was not independent of the shield/ledger policy");
        Console.WriteLine("PASS: shielded operator input outside the target passes without takeover, target intervention is suppressed, and emergency/system shortcuts stay available");

        string processTicks = System.Diagnostics.Process.GetCurrentProcess().StartTime.ToUniversalTime().Ticks.ToString(System.Globalization.CultureInfo.InvariantCulture);
        using (var binding = new PrivateGuardianBinding(new string('a', 64), "fixture", 9, "123456789abcdef0", Environment.ProcessId, processTicks, Environment.ProcessId, processTicks))
        {
            if (binding.Stage(new string('a', 64), "fixture", 8, 1, 1, "click", "frame", new string('b', 64), "123456789abcdef0") || binding.IsReady || binding.VerifiedTag != 0) throw new Exception("stale guardian generation was accepted");
        }
        Console.WriteLine("PASS: live private guardian binding rejects stale generation before native input");

        var verifiedReadback = new NativeInput(new Permit(), new FakePlatform(Entry()), new FakeGuardian(), new FakePostcondition(PostconditionState.Verified)).Execute(new("click", Frame(), 0, 30));
        if (verifiedReadback.Postcondition != PostconditionState.Verified) throw new Exception("host read-back verified state was not returned");
        var failedReadback = new NativeInput(new Permit(), new FakePlatform(Entry()), new FakeGuardian(), new FakePostcondition(PostconditionState.Failed)).Execute(new("click", Frame(), 0, 30));
        if (failedReadback.Postcondition != PostconditionState.Failed) throw new Exception("host read-back failed state was not returned");
        if (failedReadback.Delivery != InputDelivery.Delivered) throw new Exception("a sent input with changed state must stay delivered, never uncertain");
        Console.WriteLine("PASS: native input carries a separate host postcondition state; delivery and read-back are not conflated");

        var platform = new FakePlatform(Entry());
        var guardian = new FakeGuardian();
        var input = new NativeInput(new Permit(), platform, guardian);
        Expect("NO_LIVE_INPUT_GRANT", () => new NativeInput(new Permit(false), platform).Execute(new("click", Frame(), 0, 30)));
        Expect("STALE_INPUT_FRAME", () => input.Execute(new("click", Frame(TimeSpan.FromSeconds(6).Ticks), 0, 30)));
        platform.Entry = Entry(bounds: new PhysicalRect(-99, 20, 300, 200));
        Expect("INPUT_GEOMETRY_CHANGED", () => input.Execute(new("click", Frame(), 0, 30)));
        platform.Entry = Entry(foreground: false);
        Expect("FOREGROUND_OR_WINDOW_STATE_DRIFT", () => input.Execute(new("click", Frame(), 0, 30)));
        platform.Safe = false;
        Expect("SECURE_DESKTOP", () => input.Execute(new("click", Frame(), 0, 30)));
        platform.Safe = true; platform.Entry = Entry(); platform.Modal = true;
        Expect("UNAPPROVED_MODAL_OR_WINDOW", () => input.Execute(new("click", Frame(), 0, 30)));
        platform.Modal = false;
        Expect("INPUT_POINT_OUT_OF_BOUNDS", () => input.Execute(new("click", Frame(), 300, 30)));
        Expect("CHORD_NOT_APPROVED", () => input.Execute(new("chord", Frame(), Chord: ["CTRL", "ALT", "DELETE"])));
        AssertPartialSingleSend(new("drag", Frame(), 0, 30, 50, 40), expectedRecords: 5);
        AssertPartialSingleSend(new("chord", Frame(), Chord: ["CTRL", "V"]), expectedRecords: 4);
        Console.WriteLine("PASS: partial drag and chord each send one armed, tagged batch, return uncertain, and leave release to the guardian");
        guardian.Ready = false; platform.Sends = 0;
        var lost = input.Execute(new("click", Frame(), 0, 30));
        if (lost.Code != "GUARDIAN_NOT_READY" || platform.Sends != 0) throw new Exception("lost guardian allowed input injection");
        guardian.Ready = true; guardian.ArmAccepted = false; platform.Sends = 0;
        var armFailure = input.Execute(new("click", Frame(), 0, 30));
        if (armFailure.Code != "GUARDIAN_ARM_FAILED" || platform.Sends != 0) throw new Exception("failed guardian arm allowed input injection");
        platform.Sends = 0; platform.Entry = Entry();
        var revocable = new Permit();
        var revokedPlatform = new FakePlatform(Entry());
        revokedPlatform.OnSurface = () => revocable.Allowed = false;
        Expect("NO_LIVE_INPUT_GRANT", () => new NativeInput(revocable, revokedPlatform, new FakeGuardian()).Execute(new("click", Frame(), 0, 30)));
        if (revokedPlatform.Sends != 0) throw new Exception("revoked authority during target preparation still reached SendInput");
        Console.WriteLine("PASS: injected native input policy rejects stale frame, changed geometry, focus drift, unsupported desktop, invalid point/chord, requires guardian arm/tag, and rechecks revocation before send");
        TestFocusContainment();
        TestTextAndChordSupport();
        TestAuthenticatedDispatcherInput();
        ForegroundPolicyTests.Run();
    }

    private static void TestTextAndChordSupport()
    {
        var platform = new FakePlatform(Entry());
        var input = new NativeInput(new Permit(), platform, new FakeGuardian(), new FakePostcondition(PostconditionState.Unverified));
        var multiline = input.Execute(new("type", Frame(), Text: "a\n\tb"));
        if (multiline.Delivery != InputDelivery.Delivered || platform.Last.Count != 8 ||
            platform.Last[2].Vk != 0x0D || platform.Last[3].Vk != 0x0D || platform.Last[4].Vk != 0x09 || platform.Last[5].Vk != 0x09)
            throw new Exception("multi-line type did not map newline/tab characters to Enter/Tab key records");
        Expect("TEXT_LIMIT_OR_CONTROL_CHARACTER", () => input.Execute(new("type", Frame(), Text: "a\rb")));

        var chord = input.Execute(new("chord", Frame(), Chord: ["CTRL", "N"]));
        if (chord.Delivery != InputDelivery.Delivered || platform.Last.Count != 4)
            throw new Exception("Ctrl+N chord was not delivered as four key records");

        platform.Entry = Entry(foreground: false);
        platform.OnFocus = () => platform.Entry = Entry(foreground: true);
        var focused = input.Execute(new("focus", Frame()));
        if (focused.Delivery != InputDelivery.Delivered || focused.Code != "FOCUSED")
            throw new Exception($"focusing a background target did not use the focus-drift allowance: {focused.Delivery}/{focused.Code}");
        Console.WriteLine("PASS: type maps newline/tab to Enter/Tab and rejects other controls; Ctrl+N and background-window focus are supported");
    }

    private static void TestFocusContainment()
    {
        const long target = 700;
        var child = new WindowsPostconditionProbe.FocusedElementSnapshot(999, 701, target, false, false);
        var allowed = WindowsPostconditionProbe.EvaluateFocus(target, child, () => "before");
        if (!allowed.FocusAllowed || allowed.BeforeText != "before" || allowed.Failure is not null)
            throw new Exception("a child control whose PID differs from the top-level window was not accepted by top-level HWND containment");

        var topLevel = new WindowsPostconditionProbe.FocusedElementSnapshot(7, target, target, false, false);
        if (!WindowsPostconditionProbe.EvaluateFocus(target, topLevel, () => "").FocusAllowed)
            throw new Exception("the target's own top-level window was not accepted");

        var password = new WindowsPostconditionProbe.FocusedElementSnapshot(7, 701, target, true, false);
        var passwordResult = WindowsPostconditionProbe.EvaluateFocus(target, password, () => "secret");
        if (passwordResult.FocusAllowed || passwordResult.Failure != "FOCUS_OUTSIDE_TARGET")
            throw new Exception("a password field was not refused");

        var offscreen = new WindowsPostconditionProbe.FocusedElementSnapshot(7, 701, target, false, true);
        if (WindowsPostconditionProbe.EvaluateFocus(target, offscreen, () => "").FocusAllowed)
            throw new Exception("an offscreen focused element was not refused");

        var unavailable = new WindowsPostconditionProbe.FocusedElementSnapshot(7, 701, 0, false, false);
        var unavailableResult = WindowsPostconditionProbe.EvaluateFocus(target, unavailable, () => "");
        if (unavailableResult.FocusAllowed || unavailableResult.Failure != "FOCUS_UNVERIFIED")
            throw new Exception("unavailable UIA focus did not return bounded FOCUS_UNVERIFIED");

        var foreign = new WindowsPostconditionProbe.FocusedElementSnapshot(7, 701, 999, false, false);
        var foreignResult = WindowsPostconditionProbe.EvaluateFocus(target, foreign, () => "");
        if (foreignResult.FocusAllowed || foreignResult.Failure != "FOCUS_OUTSIDE_TARGET")
            throw new Exception("focus in a foreign top-level window was not refused");

        var unreadable = WindowsPostconditionProbe.EvaluateFocus(target, child, () => throw new InvalidOperationException("uia-reading-failed"));
        if (unreadable.FocusAllowed || unreadable.Failure != "FOCUS_UNVERIFIED")
            throw new Exception("unreadable UIA focus did not return bounded FOCUS_UNVERIFIED");

        var noRuntimeId = new WindowsPostconditionProbe.FocusedElementSnapshot(999, 701, target, false, false);
        var refusedIdentity = WindowsPostconditionProbe.EvaluatePreparedFocus(target, noRuntimeId, () => "before");
        if (refusedIdentity.FocusAllowed || refusedIdentity.Failure != "RECIPIENT_IDENTITY_MISSING")
            throw new Exception("empty runtime identity was not refused at the write boundary");

        var platform = new FakePlatform(Entry());
        var input = new NativeInput(new Permit(), platform, new FakeGuardian(), new FakePostcondition(PostconditionState.Unverified, new(false, Failure: "FOCUS_UNVERIFIED")));
        var result = input.Execute(new("type", Frame(), Text: "x"));
        if (result.Code != "FOCUS_UNVERIFIED" || platform.Sends != 0)
            throw new Exception($"bounded focus failure did not propagate before SendInput: {result.Code}, sends={platform.Sends}");
        Console.WriteLine("PASS: type focus containment requires the target top-level HWND (not PID), refuses password/offscreen/foreign focus, and returns FOCUS_UNVERIFIED when UIA focus is unavailable");

        var editorA = new WindowsPostconditionProbe.FocusedElementSnapshot(999, 701, target, false, false, "42.1");
        var editorB = new WindowsPostconditionProbe.FocusedElementSnapshot(999, 702, target, false, false, "42.2");
        var prepA = WindowsPostconditionProbe.EvaluateFocus(target, editorA, () => "alpha");
        var prepB = WindowsPostconditionProbe.EvaluateFocus(target, editorB, () => "alpha");
        if (prepA.Recipient == prepB.Recipient || !PostconditionPreparation.SameContext(prepA, prepA) || PostconditionPreparation.SameContext(prepA, prepB)) throw new Exception("two editors in the same top-level HWND were not bound to distinct recipients");
        var focusPlatform = new FakePlatform(Entry());
        var focusGuardian = new FakeGuardian();
        var focusChanged = new NativeInput(new Permit(), focusPlatform, focusGuardian, new FakePostcondition(PostconditionState.Unverified, new(true, "before", null, "7:701:700:42.1"), new(true, "before", null, "7:702:700:42.2"))).Execute(new("type", Frame(), Text: "x"));
        if (focusChanged.Delivery != InputDelivery.NotDelivered || focusChanged.Code != "RECIPIENT_CHANGED_BEFORE_SEND" || focusPlatform.Sends != 0 || focusGuardian.Arms != 1 || focusGuardian.Disarms != 1) throw new Exception($"focus change between preparation and dispatch was not refused cleanly: {focusChanged.Delivery}/{focusChanged.Code}, sends={focusPlatform.Sends}");
        var textChanged = new NativeInput(new Permit(), new FakePlatform(Entry()), new FakeGuardian(), new FakePostcondition(PostconditionState.Unverified, new(true, "alpha", null, "7:701:700:42.1"), new(true, "alphabeta", null, "7:701:700:42.1"))).Execute(new("type", Frame(), Text: "x"));
        if (textChanged.Delivery != InputDelivery.NotDelivered || textChanged.Code != "RECIPIENT_CHANGED_BEFORE_SEND") throw new Exception("changed read-back baseline between preparation and dispatch was not refused");
        Console.WriteLine("PASS: two editors in one top-level window have distinct recipient identity; a focus/read-back change before send refuses with zero input");

        if (WindowsPostconditionProbe.EvaluateTypedText("", "token", "token") != PostconditionState.Verified ||
            WindowsPostconditionProbe.EvaluateTypedText("a", "b", "ab") != PostconditionState.Verified ||
            WindowsPostconditionProbe.EvaluateTypedText("before", "héllo 漢字", "beforehéllo 漢字") != PostconditionState.Verified ||
            WindowsPostconditionProbe.EvaluateTypedText("", "a\n\tb", "a\n\tb") != PostconditionState.Verified ||
            WindowsPostconditionProbe.EvaluateTypedText("", "a\nb", "a\r\nb") != PostconditionState.Verified ||
            WindowsPostconditionProbe.EvaluateTypedText("", "x", null) != PostconditionState.Unverified ||
            WindowsPostconditionProbe.EvaluateTypedText("", "token", "token\ntoken") != PostconditionState.Failed ||
            WindowsPostconditionProbe.EvaluateTypedText("", "token", "token\nsecond-token-different") != PostconditionState.Failed ||
            WindowsPostconditionProbe.EvaluateTypedText("", "token", "") != PostconditionState.Failed ||
            WindowsPostconditionProbe.EvaluateTypedText("", "token", "tok") != PostconditionState.Failed ||
            WindowsPostconditionProbe.EvaluateTypedText("", "token", "prefix-token-suffix") != PostconditionState.Failed ||
            WindowsPostconditionProbe.EvaluateTypedText("", "token", "token\u00a0") != PostconditionState.Failed)
            throw new Exception("typed-text read-back accepted a duplicate/truncated/reverted/extra-text state or rejected Unicode/multiline exact equality");
        Console.WriteLine("PASS: exact full read-back equality rejects duplicate token, truncation, reverted edit and substring/suffix drift while accepting Unicode and multiline input");

        var surfaceEntry = Entry();
        if (WindowObservation.EvaluateInputSurface(surfaceEntry, true, Array.Empty<WindowObservation.InputPoint>(), false) is not null) throw new Exception("keyboard input with no full-window occlusion check was refused");
        var hiddenEntry = Entry(foreground: false);
        if (WindowObservation.EvaluateInputSurface(hiddenEntry, true, Array.Empty<WindowObservation.InputPoint>(), false) != "FOREGROUND_DRIFT") throw new Exception("keyboard input without foreground was not refused");
        if (WindowObservation.EvaluateInputSurface(hiddenEntry, false, Array.Empty<WindowObservation.InputPoint>(), false) is not null) throw new Exception("focus/detach drift exception was not honored");
        if (WindowObservation.EvaluateInputSurface(surfaceEntry, true, [new WindowObservation.InputPoint(0, 30, false, true)], false) != "INPUT_POINT_OUT_OF_BOUNDS") throw new Exception("outside pointer was not refused");
        if (WindowObservation.EvaluateInputSurface(surfaceEntry, true, [new WindowObservation.InputPoint(0, 30, true, false)], false) != "POINT_COVERED") throw new Exception("covered pointer was not refused");
        if (WindowObservation.EvaluateInputSurface(surfaceEntry, true, Array.Empty<WindowObservation.InputPoint>(), true) != "UNAPPROVED_MODAL_OR_WINDOW") throw new Exception("owned modal was not refused");
        Console.WriteLine("PASS: input surface allows keyboard input without full-window unocclusion, refuses covered points/owned modals, and keeps the focus drift exception");

        var surfacePlatform = new FakePlatform(Entry());
        var surfaceInput = new NativeInput(new Permit(), surfacePlatform, new FakeGuardian(), new FakePostcondition(PostconditionState.Unverified));
        surfaceInput.Execute(new("type", Frame(), Text: "x"));
        if (surfacePlatform.SurfaceCalls < 1) throw new Exception($"type did not use the input surface: {surfacePlatform.SurfaceCalls}");
        surfacePlatform.SurfaceCalls = 0;
        surfaceInput.Execute(new("focus", Frame()));
        if (surfacePlatform.SurfaceCalls != 1) throw new Exception($"focus did not use the input surface after focus: {surfacePlatform.SurfaceCalls}");
        surfacePlatform.SurfaceCalls = 0;
        surfaceInput.Execute(new("detach", Frame()));
        if (surfacePlatform.SurfaceCalls != 0) throw new Exception("detach did not keep the drift exception");
        Console.WriteLine("PASS: type uses the input surface; focus/detach keep the drift exception");
    }

    private static void AssertPartialSingleSend(InputRequest request, int expectedRecords)
    {
        var guardian = new FakeGuardian();
        bool armedAtSend = false;
        var platform = new FakePlatform(Entry()) { Accepted = 1, OnSend = () => armedAtSend = guardian.Arms == 1 && guardian.Disarms == 0 };
        var result = new NativeInput(new Permit(), platform, guardian).Execute(request);
        // The worker must not replay or send a second release batch. The independent
        // guardian's hook ledger, not the accepted count, determines release ownership.
        if (result.Delivery != InputDelivery.Uncertain || result.Code != "SENDINPUT_PARTIAL_UNCERTAIN" ||
            platform.Sends != 1 || platform.Last.Count != expectedRecords || platform.Last.Any(r => r.ExtraInfo != FakeGuardian.Tag) ||
            platform.Last.Where(r => r.Type == 0).Any(r => (r.Flags & 0x0001) == 0) ||
            !armedAtSend || guardian.Arms != 1 || guardian.Disarms != 1)
            throw new Exception($"partial {request.Operation}: expected one armed, tagged send, then disarm and uncertain delivery; got {result.Delivery}/{result.Code}, sends={platform.Sends}, records={platform.Last.Count}, armedAtSend={armedAtSend}, arms={guardian.Arms}, disarms={guardian.Disarms}");
    }

    private static void TestAuthenticatedDispatcherInput()
    {
        byte[] key = Enumerable.Range(1, 32).Select(i => (byte)i).ToArray();
        long now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        const string payload = "{\"operation\":\"click\",\"x\":0,\"y\":30,\"endX\":0,\"endY\":0,\"amount\":0,\"text\":null,\"chord\":null,\"waitMs\":0}";
        string digest = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(payload))).ToLowerInvariant();
        var wire = new AuthenticatedGrantVerifier.GrantWire(2, "session", "task", "attempt", "env", "runtime-generation", 7, "9223372036854775807", Identity.App.CanonicalId, Identity.ProcessId, Identity.ProcessStartUtcTicks.ToString(), "provider", "model", "input", "input", "0123456789abcdef0123456789abcdef", 1, now, now + 30_000, "input", Identity.Handle.ToString(), "signed-frame", -100, 20, 300, 200, 144, 144, (DateTime.UtcNow.Ticks).ToString(), payload, digest);
        var init = wire with { App = "init", ProcessId = 1, ProcessStartUtcTicks = "1", Provider = "provider", Model = "model", Operation = "capture", Frame = "init", Nonce = "00000000000000000000000000000000", Sequence = 1, IssuedAtMs = 1, ExpiresAtMs = 2 };
        string Sign(AuthenticatedGrantVerifier.GrantWire value) => Convert.ToHexString(HMACSHA256.HashData(key, AuthenticatedGrantVerifier.Canonical(value))).ToLowerInvariant();
        var platform = new FakePlatform(Entry());
        using var verifier = new AuthenticatedGrantVerifier(key, init);
        string currentProcessTicks = System.Diagnostics.Process.GetCurrentProcess().StartTime.ToUniversalTime().Ticks.ToString(System.Globalization.CultureInfo.InvariantCulture);
        using var guardianBinding = new PrivateGuardianBinding(new string('a', 64), "session", 4, "123456789abcdef0", Environment.ProcessId, currentProcessTicks, Environment.ProcessId, currentProcessTicks);
        if (!guardianBinding.Stage(new string('a', 64), "session", 4, 1, 1, "click", "signed-frame", digest, "123456789abcdef0")) throw new Exception("matching guardian arm was rejected");
        // Refresh the capture timestamp immediately before admission/dispatch so process setup
        // latency cannot turn the bounded 5-second input frame into an accidental stale fixture.
        wire = wire with { CapturedAtUtcTicks = DateTime.UtcNow.Ticks.ToString(System.Globalization.CultureInfo.InvariantCulture) };
        var frame = new InputFrame(Identity, new PhysicalRect(-100, 20, 300, 200), 144, 144, "signed-frame", long.Parse(wire.CapturedAtUtcTicks));
        var request = new InputRequest("click", frame, 0, 30);
        if (!verifier.Accept(wire, Sign(wire))) throw new Exception("exact signed input request failed native verifier admission");
        // Production now requires the helper to have observed/captured this exact frame first.
        AuthenticatedObservationDispatcher.RegisterInputFrameForTests(verifier, wire, DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());
        var delivered = AuthenticatedInputDispatcher.Dispatch(verifier, wire, guardianBinding, platform, new FakePostcondition(PostconditionState.Unverified));
        if (delivered.Delivery != InputDelivery.Delivered || platform.Sends != 1 || platform.Last.Any(r => r.ExtraInfo != FakeGuardian.Tag)) throw new Exception("exact signed request did not reach tagged injected native backend");
        Console.WriteLine("PASS: exact authenticated input dispatcher reached injected OS backend only with matching signed request and independently staged guardian arm");
        var exactAuthorization = new AuthenticatedInputAuthorization(verifier, wire, request);
        void DenyMutation(string name, InputRequest changed)
        {
            // Assert at the authorizer itself: an already-consumed guardian arm
            // must not hide an authorization mistake or taint later test cases.
            if (exactAuthorization.Allows(changed)) throw new Exception($"authenticated authorizer accepted mutated {name}");
        }
        DenyMutation("action/payload", request with { Operation = "rightClick" });
        DenyMutation("frame", request with { Frame = frame with { FrameId = "other-frame" } });
        DenyMutation("window", request with { Frame = frame with { Target = Identity with { Handle = Identity.Handle + 1 } } });
        DenyMutation("process lifetime", request with { Frame = frame with { Target = Identity with { ProcessStartUtcTicks = Identity.ProcessStartUtcTicks + 1 } } });
        DenyMutation("geometry", request with { Frame = frame with { Bounds = new PhysicalRect(-99, 20, 300, 200) } });
        if (!exactAuthorization.Allows(request) || !guardianBinding.IsReady) throw new Exception($"valid signed authorizer and independent guardian readiness were not simultaneously live (authorized={exactAuthorization.Allows(request)}, guardianReady={guardianBinding.IsReady})");
        var noGuardianPlatform = new FakePlatform(Entry());
        var noGuardian = new NativeInput(exactAuthorization, noGuardianPlatform).Execute(request);
        if (noGuardian.Code != "GUARDIAN_NOT_READY" || noGuardianPlatform.Sends != 0) throw new Exception("valid signed authorizer bypassed independent guardian readiness");

        void AssertZero(string name, AuthenticatedGrantVerifier.GrantWire candidate, IGuardianInputBinding? binding)
        {
            var p = new FakePlatform(Entry());
            InputResult? result = null;
            try { result = AuthenticatedInputDispatcher.Dispatch(verifier, candidate, binding, p); } catch { }
            if (result?.Delivery == InputDelivery.Delivered || p.Sends != 0) throw new Exception($"{name} reached SendInput without valid independent admission");
        }
        AssertZero("mutation/replay", wire with { X = 1 }, guardianBinding);
        AssertZero("missing guardian", wire, null);
        using var wrongFrameBinding = new PrivateGuardianBinding(new string('a', 64), "session", 4, "123456789abcdef0", Environment.ProcessId, currentProcessTicks, Environment.ProcessId, currentProcessTicks);
        if (!wrongFrameBinding.Stage(new string('a', 64), "session", 4, 1, 1, "click", "wrong-frame", digest, "123456789abcdef0")) throw new Exception("wrong-frame test setup arm failed");
        // Register a distinct captured frame so this case reaches the guardian arm check instead
        // of being refused by the already-consumed one-use ledger entry.
        var wrongFrameWire = wire with { FrameId = "other-signed-frame", Nonce = "4123456789abcdef0123456789abcdef", IssuedAtMs = now, ExpiresAtMs = now + 30_000 };
        using var wrongVerifier = new AuthenticatedGrantVerifier(key, init);
        if (!wrongVerifier.Accept(wrongFrameWire, Sign(wrongFrameWire))) throw new Exception("wrong-frame test admission failed");
        AuthenticatedObservationDispatcher.RegisterInputFrameForTests(wrongVerifier, wrongFrameWire, DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());
        var pWrong = new FakePlatform(Entry());
        var wrongFrame = AuthenticatedInputDispatcher.Dispatch(wrongVerifier, wrongFrameWire, wrongFrameBinding, pWrong, new FakePostcondition(PostconditionState.Unverified));
        if (wrongFrame.Code != "GUARDIAN_ARM_FAILED" || pWrong.Sends != 0) throw new Exception($"wrong guardian frame was not refused at arm: {wrongFrame.Code}");
        DateTime guardianClock = DateTime.UtcNow;
        using var expiringBinding = new PrivateGuardianBinding(new string('a', 64), "session", 4, "123456789abcdef0", Environment.ProcessId, currentProcessTicks, Environment.ProcessId, currentProcessTicks, () => guardianClock);
        if (!expiringBinding.Stage(new string('a', 64), "session", 4, 1, 1, "click", "signed-frame", digest, "123456789abcdef0")) throw new Exception("expiring guardian arm setup failed");
        guardianClock = guardianClock.AddSeconds(2);
        var expiredArmPlatform = new FakePlatform(Entry());
        var expiredArm = new NativeInput(exactAuthorization, expiredArmPlatform, expiringBinding).Execute(request);
        if (expiredArm.Code != "GUARDIAN_ARM_FAILED" || expiredArmPlatform.Sends != 0) throw new Exception("expired one-use guardian arm reached SendInput");
        using var wrongGenerationBinding = new PrivateGuardianBinding(new string('a', 64), "session", 4, "123456789abcdef0", Environment.ProcessId, currentProcessTicks, Environment.ProcessId, currentProcessTicks);
        if (wrongGenerationBinding.Stage(new string('a', 64), "session", 5, 1, 1, "click", "signed-frame", digest, "123456789abcdef0") || wrongGenerationBinding.IsReady) throw new Exception("wrong guardian generation was retained");
        var generationPlatform = new FakePlatform(Entry());
        var generationDenied = new NativeInput(exactAuthorization, generationPlatform, wrongGenerationBinding).Execute(request);
        if (generationDenied.Code != "GUARDIAN_NOT_READY" || generationPlatform.Sends != 0) throw new Exception("wrong guardian generation reached SendInput");
        var expired = new AuthenticatedGrantVerifier(key, init, () => now + 31_000);
        if (expired.Accept(wire with { Nonce = "1123456789abcdef0123456789abcdef" }, Sign(wire with { Nonce = "1123456789abcdef0123456789abcdef" }))) throw new Exception("expired signed input verifier accepted stale request");
        var revoked = new AuthenticatedGrantVerifier(key, init);
        var revocable = wire with { Nonce = "2123456789abcdef0123456789abcdef" };
        if (!revoked.Accept(revocable, Sign(revocable))) throw new Exception("revocation test setup admission failed");
        revoked.Dispose();
        var pRevoked = new FakePlatform(Entry());
        var deny = AuthenticatedInputDispatcher.Dispatch(revoked, revocable, guardianBinding, pRevoked);
        if (deny.Delivery == InputDelivery.Delivered || pRevoked.Sends != 0) throw new Exception("revoked verifier still reached SendInput");
        expired.Dispose(); revoked.Dispose();
        // A fresh verifier proves the consumed capture frame is one-use: a new signed sequence
        // for the same frame is refused by the helper-local input ledger before guardian arming.
        using var replayVerifier = new AuthenticatedGrantVerifier(key, init);
        if (!replayVerifier.Accept(wire, Sign(wire))) throw new Exception("replay-frame initial admission failed");
        AuthenticatedObservationDispatcher.RegisterInputFrameForTests(replayVerifier, wire, DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());
        var first = AuthenticatedInputDispatcher.Dispatch(replayVerifier, wire, guardianBinding, new FakePlatform(Entry()), new FakePostcondition(PostconditionState.Unverified));
        if (first.Code != "GUARDIAN_ARM_FAILED" && first.Delivery == InputDelivery.Delivered) throw new Exception("replay-frame setup unexpectedly delivered");
        var replayWire = wire with { Sequence = 2, Nonce = "3123456789abcdef0123456789abcdef", IssuedAtMs = now, ExpiresAtMs = now + 30_000 };
        if (!replayVerifier.Accept(replayWire, Sign(replayWire))) throw new Exception("replay-frame second admission failed");
        var replayPlatform = new FakePlatform(Entry());
        var replayedFrame = AuthenticatedInputDispatcher.Dispatch(replayVerifier, replayWire, guardianBinding, replayPlatform);
        if (replayedFrame.Code != "UNOBSERVED_INPUT_FRAME" || replayPlatform.Sends != 0) throw new Exception($"consumed capture frame authorized a second input: {replayedFrame.Code}");
        Console.WriteLine("PASS: a consumed capture frame cannot authorize a second native input (one-use input frame ledger)");
        Console.WriteLine("PASS: authenticated input mutation, stale/replay, expiry, revocation, wrong frame and absent guardian all deny with zero injected SendInput calls");
    }
}
