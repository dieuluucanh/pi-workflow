using AppPilot.Helper;

namespace AppPilot.Observation.Tests;

/// <summary>
/// Offline foreground-takeover policy tests for every native foreground action and refusal path.
/// Uses only injected fake platform/postcondition/guardian ports: no live desktop window, hook,
/// SendInput, focus or helper process is touched.
/// </summary>
internal static class ForegroundPolicyTests
{
    private sealed class AllowAll : IInputAuthorization
    {
        internal bool Allowed = true;
        public bool Allows(InputRequest request) => Allowed;
    }

    private sealed class Probe(PostconditionState state, PostconditionPreparation? preparation = null) : IPostconditionProbe
    {
        public PostconditionPreparation Prepare(InputRequest request) => preparation ?? PostconditionPreparation.Allow;
        public PostconditionState Verify(InputRequest request, PostconditionPreparation prepared) => state;
    }

    private sealed class Guardian : IGuardianInputBinding
    {
        internal bool Ready = true, ArmOk = true;
        internal int Arms, Disarms;
        internal const ulong Tag = 0x123456789abcdef0;
        public bool IsReady => Ready;
        public ulong VerifiedTag => Tag;
        public bool Arm(InputRequest request) { Arms++; return Ready && ArmOk; }
        public void Disarm() { Disarms++; }
    }

    private sealed class Platform(WindowEntry entry) : IInputPlatform
    {
        internal WindowEntry Entry = entry;
        internal bool FocusOk = true, CloseOk = true;
        internal Action? OnWait;
        internal bool ThrowOnSend;
        internal uint Accepted = uint.MaxValue;
        internal int Sends, Waits, Focuses, Closes;
        internal List<NativeInput.InputRecord> Last = [];
        public void EnsureSafeDesktop(WindowIdentity target) { }
        public void EnsureNoUnapprovedModal(WindowIdentity target) { }
        public WindowEntry? Current(WindowIdentity identity) => Entry;
        public void EnsureInteractionSurface(WindowEntry window, InputRequest request) { }
        public bool Focus(long hwnd) { Focuses++; return FocusOk; }
        public uint Send(IReadOnlyList<NativeInput.InputRecord> records)
        {
            Sends++; Last = records.ToList();
            if (ThrowOnSend) throw new InvalidOperationException("send-failed");
            return Accepted == uint.MaxValue ? (uint)records.Count : Accepted;
        }
        public void Wait(int milliseconds, CancellationToken cancellationToken) { Waits++; OnWait?.Invoke(); cancellationToken.ThrowIfCancellationRequested(); }
        public bool Close(long hwnd) { Closes++; return CloseOk; }
    }

    private static readonly WindowIdentity Identity = new(7, 77, 700, new AppIdentity("win32", @"C:\fixture.exe", @"C:\fixture.exe", null));
    private static WindowEntry Entry(bool foreground = true, PhysicalRect? bounds = null) =>
        new(Identity, "[REDACTED]", true, false, foreground, false, bounds ?? new PhysicalRect(-100, 20, 300, 200), new MonitorInfo("test", new PhysicalRect(-1920, 0, 1920, 1080), 144, 144));
    private static InputFrame Frame(long ageTicks = 0) => new(Identity, new PhysicalRect(-100, 20, 300, 200), 144, 144, "foreground-frame", DateTime.UtcNow.Ticks - ageTicks);

    private static void Expect(bool condition, string name)
    {
        if (!condition) throw new Exception("FAIL foreground policy: " + name);
    }

    private static void ExpectCode(string code, Action action)
    {
        try { action(); }
        catch (InvalidOperationException ex) when (ex.Message == code) { return; }
        throw new Exception($"FAIL foreground policy: expected {code}");
    }

    internal static void Run()
    {
        Expect(GuardianDesktopUi.BusyIndicatorText.Contains("foreground takeover", StringComparison.OrdinalIgnoreCase)
            && GuardianDesktopUi.BusyIndicatorText.Contains("Ctrl+Alt+Pause", StringComparison.Ordinal)
            && GuardianDesktopUi.BusyIndicatorText.Contains("/app-pilot stop", StringComparison.Ordinal),
            "visible busy/takeover indicator names foreground takeover and both independent stop channels");
        string[] expectedActions = ["focus", "move", "click", "doubleClick", "rightClick", "drag", "scroll", "type", "chord", "wait", "close", "detach"];
        Expect(expectedActions.All(action => GuardianControl.InputActions.Contains(action)), "all foreground actions are in the guardian action vocabulary");
        foreach (string injected in new[] { "move", "click", "doubleClick", "rightClick", "drag", "scroll", "type", "chord" })
            Expect(GuardianControl.RequiresGuardianArm(injected), $"{injected} requires an independent guardian arm");
        foreach (string lifecycle in new[] { "focus", "wait", "close", "detach" })
            Expect(!GuardianControl.RequiresGuardianArm(lifecycle), $"{lifecycle} is a signed host lifecycle action");

        ActionRecords();
        Refusals();
        UncertainAndCleanup();
        Console.WriteLine("PASS: native foreground policy covers focus/move/click variants/drag midpoint/scroll/type/chord/wait/close/detach, refusals, uncertain delivery cleanup and stop/indicator wiring");
    }

    private static void ActionRecords()
    {
        var platform = new Platform(Entry());
        var guardian = new Guardian();
        var input = new NativeInput(new AllowAll(), platform, guardian, new Probe(PostconditionState.Verified));

        var focus = input.Execute(new("focus", Frame()));
        Expect(focus.Delivery == InputDelivery.Delivered && focus.Code == "FOCUSED" && platform.Focuses == 1, "focus requests foreground focus once");

        var move = input.Execute(new("move", Frame(), 10, 40));
        Expect(move.Delivery == InputDelivery.Delivered && platform.Last.Count == 1 && (platform.Last[0].Flags & 0x0001) != 0, "move sends one absolute movement record");

        var click = input.Execute(new("click", Frame(), 10, 40));
        Expect(click.Delivery == InputDelivery.Delivered && click.Postcondition == PostconditionState.Verified && platform.Last.Count == 2, "click sends press/release with independent read-back");

        var doubleClick = input.Execute(new("doubleClick", Frame(), 10, 40));
        Expect(doubleClick.Delivery == InputDelivery.Delivered && doubleClick.Postcondition == PostconditionState.Verified && platform.Last.Count == 4, "doubleClick sends two complete click pairs");

        var rightClick = input.Execute(new("rightClick", Frame(), 10, 40));
        Expect(rightClick.Delivery == InputDelivery.Delivered && rightClick.Postcondition == PostconditionState.Verified && platform.Last.Count == 2 && (platform.Last[0].Flags & 0x0008) != 0 && (platform.Last[1].Flags & 0x0010) != 0, "rightClick sends right-button press/release");

        var drag = input.Execute(new("drag", Frame(), 0, 30, 50, 70));
        Expect(drag.Delivery == InputDelivery.Delivered && platform.Last.Count == 5, "drag sends move/press/mid-move/end-move/release");
        Expect((platform.Last[1].Flags & 0x0002) != 0 && platform.Last[2].X != platform.Last[1].X && platform.Last[3].X != platform.Last[2].X && (platform.Last[4].Flags & 0x0004) != 0, "drag has real midpoint movement and ends with release");

        var scroll = input.Execute(new("scroll", Frame(), 10, 40, Amount: 240));
        Expect(scroll.Delivery == InputDelivery.Delivered && platform.Last.Count == 1 && (platform.Last[0].Flags & 0x0800) != 0 && platform.Last[0].MouseData == 240, "scroll sends bounded wheel movement at the point");
        ExpectCode("SCROLL_LIMIT", () => input.Execute(new("scroll", Frame(), 10, 40, Amount: 0)));
        ExpectCode("SCROLL_LIMIT", () => input.Execute(new("scroll", Frame(), 10, 40, Amount: 1201)));

        var typed = input.Execute(new("type", Frame(), Text: "Aé\n\tZ"));
        var unicodeRecords = platform.Last.Where(r => r.Type == 1 && (r.Flags & 0x0004) != 0).ToList();
        Expect(typed.Delivery == InputDelivery.Delivered && typed.Postcondition == PostconditionState.Verified, "type delivers with independent read-back");
        Expect(unicodeRecords.Any(r => r.Scan == 'é' && (r.Flags & 0x0002) == 0) && unicodeRecords.Any(r => r.Scan == 'é' && (r.Flags & 0x0002) != 0), "Unicode characters are mapped as one down/up pair");
        Expect(platform.Last.Any(r => r.Type == 1 && r.Vk == 0x0D) && platform.Last.Any(r => r.Type == 1 && r.Vk == 0x09), "newline/tab map to Enter/Tab key records");
        ExpectCode("TEXT_LIMIT_OR_CONTROL_CHARACTER", () => input.Execute(new("type", Frame(), Text: "a\rb")));
        ExpectCode("TEXT_LIMIT_OR_CONTROL_CHARACTER", () => input.Execute(new("type", Frame(), Text: new string('x', 513))));

        var chord = input.Execute(new("chord", Frame(), Chord: ["CTRL", "V"]));
        Expect(chord.Delivery == InputDelivery.Delivered && platform.Last.Count == 4, "approved chord pairs modifier down/up");
        Expect(platform.Last[0].Flags == 0 && platform.Last[1].Flags == 0 && platform.Last[2].Flags == 0x0002 && platform.Last[3].Flags == 0x0002, "chord releases keys in reverse order");
        ExpectCode("CHORD_NOT_APPROVED", () => input.Execute(new("chord", Frame(), Chord: ["CTRL", "ALT", "DELETE"])));

        var sendsBeforeWait = platform.Sends;
        var wait = input.Execute(new("wait", Frame(), WaitMs: 25));
        Expect(wait.Delivery == InputDelivery.NoInput && wait.Code == "WAITED" && platform.Sends == sendsBeforeWait && platform.Waits == 1, "bounded wait sends no input and reports no-input");
        ExpectCode("WAIT_LIMIT", () => input.Execute(new("wait", Frame(), WaitMs: 5001)));

        var sendsBeforeClose = platform.Sends;
        var close = input.Execute(new("close", Frame()));
        Expect(close.Delivery == InputDelivery.Delivered && close.Code == "CLOSE_REQUEST_SENT" && platform.Closes == 1 && platform.Sends == sendsBeforeClose, "close sends a bounded close request without injected input");
        var detach = input.Execute(new("detach", Frame()));
        Expect(detach.Delivery == InputDelivery.NoInput && detach.Code == "DETACHED" && platform.Sends == sendsBeforeClose, "detach performs no input");

        Expect(platform.Last.All(r => r.ExtraInfo == Guardian.Tag), "every injected record carries the independent guardian tag");
        Expect(guardian.Arms == 8 && guardian.Disarms == 8, $"each injected action armed and disarmed exactly once (arms={guardian.Arms}, disarms={guardian.Disarms})");
    }

    private static void Refusals()
    {
        var platform = new Platform(Entry());
        var input = new NativeInput(new AllowAll(), platform, new Guardian(), new Probe(PostconditionState.Unverified));
        ExpectCode("INPUT_OPERATION_UNSUPPORTED", () => input.Execute(new("delete", Frame())));
        ExpectCode("INPUT_POINT_OUT_OF_BOUNDS", () => input.Execute(new("click", Frame(), 300, 30)));
        ExpectCode("INPUT_POINT_OUT_OF_BOUNDS", () => input.Execute(new("drag", Frame(), 0, 30, 300, 30)));
        ExpectCode("STALE_INPUT_FRAME", () => input.Execute(new("click", Frame(TimeSpan.FromSeconds(6).Ticks), 0, 30)));

        // Target substitution / reused window handle.
        platform.Entry = Entry(foreground: true);
        var substituted = Entry(foreground: true);
        platform.Entry = substituted with { Identity = Identity with { ProcessId = 8 } };
        ExpectCode("STALE_OR_REUSED_WINDOW_HANDLE", () => input.Execute(new("click", Frame(), 0, 30)));

        // Geometry and DPI drift plus foreground drift/overlay.
        platform.Entry = Entry(bounds: new PhysicalRect(-99, 20, 300, 200));
        ExpectCode("INPUT_GEOMETRY_CHANGED", () => input.Execute(new("click", Frame(), 0, 30)));
        platform.Entry = new WindowEntry(Identity, "[REDACTED]", true, false, true, false, new PhysicalRect(-100, 20, 300, 200), new MonitorInfo("test", new PhysicalRect(-1920, 0, 1920, 1080), 120, 120));
        ExpectCode("INPUT_GEOMETRY_CHANGED", () => input.Execute(new("click", Frame(), 0, 30)));
        platform.Entry = Entry(foreground: false);
        ExpectCode("FOREGROUND_OR_WINDOW_STATE_DRIFT", () => input.Execute(new("click", Frame(), 0, 30)));
        platform.Entry = Entry();

        // Password/offscreen focused recipient is refused before any SendInput.
        platform = new Platform(Entry());
        var password = new NativeInput(new AllowAll(), platform, new Guardian(), new Probe(PostconditionState.Unverified, new(false, Failure: "FOCUS_OUTSIDE_TARGET")));
        Expect(password.Execute(new("type", Frame(), Text: "secret")).Code == "FOCUS_OUTSIDE_TARGET", "password/offscreen focused recipient refuses before input");
        Expect(platform.Sends == 0, "refused focus recipient sent no input");

        // Modal/overlay and focus failure boundaries.
        var modal = new Platform(Entry());
        var modalInput = new NativeInput(new AllowAll(), modal, new Guardian(), new Probe(PostconditionState.Unverified));
        modal.Entry = Entry();
        var focusedOutside = new NativeInput(new AllowAll(), modal, new Guardian(), new Probe(PostconditionState.Unverified, new(false, Failure: "FOCUS_UNVERIFIED")));
        Expect(focusedOutside.Execute(new("type", Frame(), Text: "x")).Code == "FOCUS_UNVERIFIED" && modal.Sends == 0, "focus failure before send refuses with zero input");

        // Authority revoked, guardian missing/arm failure, focus/close uncertainty.
        var denied = new AllowAll { Allowed = false };
        ExpectCode("NO_LIVE_INPUT_GRANT", () => new NativeInput(denied, new Platform(Entry()), new Guardian()).Execute(new("click", Frame(), 0, 30)));
        var notReady = new Guardian { Ready = false };
        var readyPlatform = new Platform(Entry());
        var notReadyResult = new NativeInput(new AllowAll(), readyPlatform, notReady).Execute(new("click", Frame(), 0, 30));
        Expect(notReadyResult.Code == "GUARDIAN_NOT_READY" && readyPlatform.Sends == 0, "missing guardian refuses injected input");
        var armFail = new Guardian { ArmOk = false };
        var armPlatform = new Platform(Entry());
        var armResult = new NativeInput(new AllowAll(), armPlatform, armFail).Execute(new("click", Frame(), 0, 30));
        Expect(armResult.Code == "GUARDIAN_ARM_FAILED" && armPlatform.Sends == 0, "guardian arm failure refuses injected input");

        var focusPlatform = new Platform(Entry(foreground: false)) { FocusOk = false };
        var focusInput = new NativeInput(new AllowAll(), focusPlatform, new Guardian(), new Probe(PostconditionState.Unverified));
        var focusResult = focusInput.Execute(new("focus", Frame()));
        Expect(focusResult.Delivery == InputDelivery.Uncertain && focusResult.Code == "FOCUS_NOT_CONFIRMED", "unconfirmed focus is uncertain, never delivered");
        var closePlatform = new Platform(Entry()) { CloseOk = false };
        var closeInput = new NativeInput(new AllowAll(), closePlatform, new Guardian(), new Probe(PostconditionState.Unverified));
        var closeResult = closeInput.Execute(new("close", Frame()));
        Expect(closeResult.Delivery == InputDelivery.Uncertain && closeResult.Code == "CLOSE_NOT_CONFIRMED", "unconfirmed close is uncertain, never delivered");

        // Bounded wait cancellation returns not-delivered (no input) and never retries.
        var cancelSource = new CancellationTokenSource();
        var waitPlatform = new Platform(Entry()) { OnWait = () => cancelSource.Cancel() };
        var waitInput = new NativeInput(new AllowAll(), waitPlatform, new Guardian(), new Probe(PostconditionState.Unverified));
        var waitResult = waitInput.Execute(new("wait", Frame(), WaitMs: 100), cancelSource.Token);
        Expect(waitResult.Delivery == InputDelivery.NotDelivered && waitResult.Code == "CANCELLED" && waitPlatform.Sends == 0, "cancelled wait stops without input");
        cancelSource.Dispose();
    }

    private static void UncertainAndCleanup()
    {
        var platform = new Platform(Entry()) { Accepted = 1 };
        var guardian = new Guardian();
        var partial = new NativeInput(new AllowAll(), platform, guardian, new Probe(PostconditionState.Unverified)).Execute(new("type", Frame(), Text: "bounded"));
        Expect(partial.Delivery == InputDelivery.Uncertain && partial.Code == "SENDINPUT_PARTIAL_UNCERTAIN", "partial SendInput acceptance is uncertain");
        Expect(platform.Sends == 1 && guardian.Arms == 1 && guardian.Disarms == 1, "partial delivery never replays and always disarms the guardian");

        platform = new Platform(Entry()) { ThrowOnSend = true };
        guardian = new Guardian();
        var thrown = new NativeInput(new AllowAll(), platform, guardian, new Probe(PostconditionState.Unverified)).Execute(new("type", Frame(), Text: "bounded"));
        Expect(thrown.Delivery == InputDelivery.Uncertain && thrown.Code == "SENDINPUT_EXCEPTION_UNCERTAIN" && guardian.Disarms == 1, "SendInput exception is uncertain and arms/disarms cleanup");

        var failedReadback = new NativeInput(new AllowAll(), new Platform(Entry()), new Guardian(), new Probe(PostconditionState.Failed)).Execute(new("type", Frame(), Text: "x"));
        Expect(failedReadback.Delivery == InputDelivery.Delivered && failedReadback.Postcondition == PostconditionState.Failed, "visible outcome verification is independent from input acceptance");

        // Operator physical input during foreground takeover is detected by the guardian ledger as a
        // takeover conflict; the emergency stop hotkey remains usable independently of the shield.
        var ledger = new GuardianLedger(4);
        Expect(ledger.Observe(0x41, true, false, false, false), "physical operator key during takeover signals guardian takeover");
        Expect(ledger.Conflicted, "guardian conflict is latched into the fence first cause");
        Expect(GuardianShieldPolicy.IsShieldBypassKey(0x13, true, true), "Ctrl+Alt+Pause emergency stop stays reachable independently of the model");
    }
}
