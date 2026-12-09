using System.Diagnostics;
using System.Security.Cryptography;
using System.Windows.Automation;
using AppPilot.Helper;

namespace AppPilot.Observation.Tests;

internal sealed class FixtureAuthorization(int pid, long start) : IObservationAuthorization, IInputAuthorization
{
    public bool Allows(string operation, string canonicalAppId, int processId, long processStartUtcTicks) =>
        processId == pid && processStartUtcTicks == start && operation is "enumerate" or "observe" or "capture" or "focus" or "move" or "click" or "doubleClick" or "rightClick" or "drag" or "scroll" or "type" or "chord" or "wait" or "close" or "detach";
}

internal static class Program
{
    private sealed class FakeObservationBackend(WindowIdentity identity) : IAuthenticatedObservationBackend
    {
        internal int Invocations;
        internal void ResetValidationCount() => _validationCount = 0;
        internal bool ReplaceTarget;
        internal bool MoveDuringObserve;
        internal int WindowCount = 1;
        private int _validationCount;
        private PhysicalRect Bounds => new(MoveDuringObserve && _validationCount >= 2 ? 1 : 0, 0, 100, 100);
        IReadOnlyList<WindowEntry> IAuthenticatedObservationBackend.EnumerateProcess(string app, int processId, long start) =>
            ReplaceTarget ? Array.Empty<WindowEntry>() : Enumerable.Range(0, WindowCount).Select(_ => new WindowEntry(identity, "", true, false, true, false, new PhysicalRect(0, 0, 100, 100), new MonitorInfo("fake", new PhysicalRect(0, 0, 100, 100), 96, 96))).ToArray();
        WindowEntry IAuthenticatedObservationBackend.ValidateCurrent(WindowIdentity target) { if (target != identity || ReplaceTarget) throw new InvalidOperationException("STALE_OR_REUSED_WINDOW_HANDLE"); _validationCount++; return new WindowEntry(identity, "", true, false, true, false, Bounds, new MonitorInfo("fake", new PhysicalRect(0, 0, 100, 100), 96, 96)); }
        void IAuthenticatedObservationBackend.EnsureTargetSet(WindowIdentity target) { if (ReplaceTarget || WindowCount != 1 || target != identity) throw new InvalidOperationException("APPROVED_TARGET_SET_CHANGED"); }
        Snapshot IAuthenticatedObservationBackend.Observe(WindowIdentity target) { Invocations++; return new Snapshot(((IAuthenticatedObservationBackend)this).ValidateCurrent(target), Array.Empty<UiaNode>(), false, null); }
        CapturedFrame IAuthenticatedObservationBackend.Capture(WindowIdentity target) { Invocations++; var w = ((IAuthenticatedObservationBackend)this).ValidateCurrent(target); return new CapturedFrame("fake-frame", 1, w.Bounds, w.Monitor, 100, 100, "image/png", [1, 2, 3], 1, Array.Empty<PhysicalRect>(), "uia-only; non-hwnd-overlay-and-custom-canvas-coverage-unknown"); }
    }

    private static void TestInjectableAuthenticatedDispatcher()
    {
        byte[] key = Enumerable.Range(1, 32).Select(i => (byte)i).ToArray();
        long issued = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        var baseWire = new AuthenticatedGrantVerifier.GrantWire(2, "s", "t", "a", "e", "g", 7, "9223372036854775807", "C:/fixture.exe", 42, "9223372036854775806", "p", "m", "observe", "discover", "0123456789abcdef0123456789abcdef", 1, issued, issued + 10_000);
        var binding = baseWire with { App = "init", ProcessId = 1, ProcessStartUtcTicks = "1", Provider = "provider", Model = "model", Operation = "capture", Frame = "init", Nonce = "00000000000000000000000000000000", Sequence = 1, IssuedAtMs = 1, ExpiresAtMs = 2 };
        var app = new AppIdentity("win32", baseWire.App, baseWire.App, null); var target = new WindowIdentity(42, long.Parse(baseWire.ProcessStartUtcTicks), 123, app);
        var backend = new FakeObservationBackend(target); var wire = baseWire;
        string Sign(AuthenticatedGrantVerifier.GrantWire value) => Convert.ToHexString(HMACSHA256.HashData(key, AuthenticatedGrantVerifier.Canonical(value))).ToLowerInvariant();
        using var verifier = new AuthenticatedGrantVerifier(key, binding);
        if (!verifier.Accept(wire, Sign(wire))) throw new Exception("fake dispatcher grant rejected");
        var dispatcher = new AuthenticatedObservationDispatcher(backend);
        var discovery = dispatcher.Dispatch(verifier, wire);
        if (backend.Invocations != 1) throw new Exception("exact fake observation backend was not invoked once");
        using (var doc = System.Text.Json.JsonDocument.Parse(System.Text.Json.JsonSerializer.Serialize(discovery)))
        {
            var targetData = doc.RootElement.GetProperty("target");
            var capture = wire with { Purpose = "observed-target", Operation = "capture", WindowHandle = targetData.GetProperty("windowHandle").GetString()!, FrameId = targetData.GetProperty("frameId").GetString()!,
                X = targetData.GetProperty("x").GetInt32(), Y = targetData.GetProperty("y").GetInt32(), Width = targetData.GetProperty("width").GetInt32(), Height = targetData.GetProperty("height").GetInt32(),
                DpiX = targetData.GetProperty("dpiX").GetUInt32(), DpiY = targetData.GetProperty("dpiY").GetUInt32(), CapturedAtUtcTicks = targetData.GetProperty("capturedAtUtcTicks").GetString()!, Sequence = 2,
                Nonce = "1123456789abcdef0123456789abcdef", IssuedAtMs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(), ExpiresAtMs = DateTimeOffset.UtcNow.AddSeconds(10).ToUnixTimeMilliseconds() };
            if (!verifier.Accept(capture, Sign(capture))) throw new Exception("signed exact observed-target grant rejected");
            var captured = dispatcher.Dispatch(verifier, capture);
            if (captured is not CapturedFrame exact || exact.Bounds != new PhysicalRect(0, 0, 100, 100) || exact.Monitor?.DpiX != 96 || backend.Invocations != 2) throw new Exception("exact helper-issued frame did not reach capture backend");
            Console.WriteLine("PASS: signed discovery metadata bound to one exact helper-frame capture");
            var altered = capture with { Sequence = 3, Nonce = "2123456789abcdef0123456789abcdef", X = 1 };
            if (!verifier.Accept(altered, Sign(altered))) throw new Exception("tamper fixture grant admission failed");
            try { _ = dispatcher.Dispatch(verifier, altered); throw new Exception("tampered geometry accepted"); }
            catch (InvalidOperationException ex) when (ex.Message == "UNKNOWN_OR_STALE_OBSERVED_FRAME") { }
        }
        Console.WriteLine("PASS: injectable authenticated dispatcher executed exact fake observation backend");

        var secondVerifier = new AuthenticatedGrantVerifier(key, binding, () => 1500);
        var second = wire with { Sequence = 1, IssuedAtMs = 1000, ExpiresAtMs = 2000, Nonce = "1123456789abcdef0123456789abcdef" };
        if (!secondVerifier.Accept(second, Sign(second))) throw new Exception("second fake dispatcher grant rejected");
        backend.WindowCount = 2;
        int beforeAmbiguous = backend.Invocations;
        try { _ = dispatcher.Dispatch(secondVerifier, second); throw new Exception("additional window was accepted"); }
        catch (InvalidOperationException ex) when (ex.Message.Contains("AMBIGUOUS")) { }
        if (backend.Invocations != beforeAmbiguous) throw new Exception("ambiguous target invoked observation backend");
        secondVerifier.Dispose();
        var thirdVerifier = new AuthenticatedGrantVerifier(key, binding, () => 1500);
        var third = wire with { Sequence = 1, IssuedAtMs = 1000, ExpiresAtMs = 2000, Nonce = "2123456789abcdef0123456789abcdef" };
        if (!thirdVerifier.Accept(third, Sign(third))) throw new Exception("movement test grant rejected");
        backend.WindowCount = 1; backend.MoveDuringObserve = true; backend.ReplaceTarget = false; backend.Invocations = 0; backend.ResetValidationCount();
        try { _ = dispatcher.Dispatch(thirdVerifier, third); throw new Exception("moved target was accepted"); }
        catch (InvalidOperationException ex) when (ex.Message == "FRAME_CHANGED_DURING_OBSERVATION") { }
        if (backend.Invocations != 1) throw new Exception("movement fixture did not exercise observation before drift detection");
        thirdVerifier.Dispose();
    }
    // This fixture-only adapter exercises real SendInput effects without claiming to
    // validate the separate guardian process. Production uses PrivateGuardianBinding.
    private sealed class FixtureGuardianBinding : IGuardianInputBinding
    {
        internal const ulong TestTag = 0x123456789abcdef0;
        public bool IsReady => true;
        public ulong VerifiedTag => TestTag;
        public bool Arm(InputRequest request) => true;
        public void Disarm() { }
    }
    [System.Runtime.InteropServices.DllImport("user32.dll")]
    private static extern bool ShowWindow(IntPtr hwnd, int command);
    [System.Runtime.InteropServices.DllImport("user32.dll")]
    private static extern uint GetGuiResources(IntPtr process, uint flags);

    private static async Task TestActualInputEffects(WindowEntry window, CapturedFrame captured)
    {
        var target = window.Identity;
        var frame = new InputFrame(target, captured.Bounds, captured.Monitor!.DpiX, captured.Monitor.DpiY, captured.FrameId, captured.CapturedAtUtcTicks);
        var input = new NativeInput(new FixtureAuthorization(target.ProcessId, target.ProcessStartUtcTicks), guardian: new FixtureGuardianBinding());
        InputResult Run(InputRequest request) { var result = input.Execute(request); if (result.Delivery != InputDelivery.Delivered) throw new Exception($"fixture input {request.Operation} result {result.Delivery}/{result.Code}"); return result; }
        Run(new InputRequest("focus", frame));
        var root = AutomationElement.FromHandle(new IntPtr(target.Handle));
        var edit = root.FindFirst(TreeScope.Descendants, new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Edit)) ?? throw new Exception("fixture input control unavailable");
        var editRect = edit.Current.BoundingRectangle;
        int ex = (int)(editRect.Left + editRect.Width / 2), ey = (int)(editRect.Top + editRect.Height / 2);
        Run(new InputRequest("click", frame, ex, ey));
        Run(new InputRequest("type", frame, Text: "héllo 漢字 😀"));
        string typed = ((ValuePattern)edit.GetCurrentPattern(ValuePattern.Pattern)).Current.Value;
        if (typed != "héllo 漢字 😀") throw new Exception("native Unicode input did not reach fixture edit control");
        Run(new InputRequest("chord", frame, Chord: ["CTRL", "A"]));
        Run(new InputRequest("type", frame, Text: "replaced"));
        if (((ValuePattern)edit.GetCurrentPattern(ValuePattern.Pattern)).Current.Value != "replaced") throw new Exception("approved chord did not affect fixture selection");
        var button = root.FindFirst(TreeScope.Descendants, new PropertyCondition(AutomationElement.NameProperty, "Fixture button")) ?? throw new Exception("fixture button unavailable");
        var buttonRect = button.Current.BoundingRectangle;
        int bx = (int)(buttonRect.Left + buttonRect.Width / 2), by = (int)(buttonRect.Top + buttonRect.Height / 2);
        Run(new InputRequest("click", frame, bx, by));
        await Task.Delay(150);
        Run(new InputRequest("drag", frame, bx, by, (int)(window.Bounds.X + window.Bounds.Width - 45), (int)(window.Bounds.Y + window.Bounds.Height - 45)));
        await Task.Delay(150);
        var effect = root.FindFirst(TreeScope.Descendants, new PropertyCondition(AutomationElement.AutomationIdProperty, "fixture-effects")) ?? throw new Exception("fixture effect label unavailable");
        string effects = effect.Current.Name;
        if (!effects.Contains("clicks=1", StringComparison.Ordinal) || !effects.Contains("drag=done", StringComparison.Ordinal)) throw new Exception($"actual pointer effects missing: {effects}");
        Run(new InputRequest("scroll", frame, window.Bounds.X + window.Bounds.Width - 20, window.Bounds.Y + window.Bounds.Height - 20, Amount: 120));
        await Task.Delay(150);
        effects = effect.Current.Name;
        if (!effects.Contains("scrolls=1", StringComparison.Ordinal)) throw new Exception($"actual scroll effect missing: {effects}");
        Console.WriteLine("PASS: native focus, pointer click/drag/scroll, Unicode typing, and approved chord reached fixture controls");
    }

    private static void TestObservationAttackCases()
    {
        byte[] key = Enumerable.Range(1, 32).Select(i => (byte)i).ToArray();
        long now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        var discovery = new AuthenticatedGrantVerifier.GrantWire(2, "s", "t", "a", "e", "g", 7, "9223372036854775807", "C:/fixture.exe", 42, "9223372036854775806", "p", "m", "observe", "discover", "0123456789abcdef0123456789abcdef", 1, now, now + 10_000);
        var binding = discovery with { App = "init", ProcessId = 1, ProcessStartUtcTicks = "1", Provider = "provider", Model = "model", Operation = "capture", Frame = "init", Nonce = "00000000000000000000000000000000", Sequence = 1, IssuedAtMs = 1, ExpiresAtMs = 2 };
        var identity = new WindowIdentity(42, long.Parse(discovery.ProcessStartUtcTicks), 123, new AppIdentity("win32", discovery.App, discovery.App, null));
        var backend = new FakeObservationBackend(identity); var dispatcher = new AuthenticatedObservationDispatcher(backend); int sequence = 0;
        string Sign(AuthenticatedGrantVerifier.GrantWire wire) => Convert.ToHexString(HMACSHA256.HashData(key, AuthenticatedGrantVerifier.Canonical(wire))).ToLowerInvariant();
        using var verifier = new AuthenticatedGrantVerifier(key, binding);
        AuthenticatedGrantVerifier.GrantWire Next(AuthenticatedGrantVerifier.GrantWire value) { long issued = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(); return value with { Sequence = ++sequence, Nonce = sequence.ToString("x32"), IssuedAtMs = issued, ExpiresAtMs = issued + 10_000 }; }
        AuthenticatedGrantVerifier.GrantWire FindFrame()
        {
            var request = Next(discovery);
            if (!verifier.Accept(request, Sign(request))) throw new Exception("attack discovery signature rejected");
            var result = dispatcher.Dispatch(verifier, request);
            using var json = System.Text.Json.JsonDocument.Parse(System.Text.Json.JsonSerializer.Serialize(result));
            var t = json.RootElement.GetProperty("target");
            return request with { Purpose = "observed-target", Operation = "capture", WindowHandle = t.GetProperty("windowHandle").GetString()!, FrameId = t.GetProperty("frameId").GetString()!,
                X = t.GetProperty("x").GetInt32(), Y = t.GetProperty("y").GetInt32(), Width = t.GetProperty("width").GetInt32(), Height = t.GetProperty("height").GetInt32(),
                DpiX = t.GetProperty("dpiX").GetUInt32(), DpiY = t.GetProperty("dpiY").GetUInt32(), CapturedAtUtcTicks = t.GetProperty("capturedAtUtcTicks").GetString()! };
        }
        void RejectWithoutCapture(AuthenticatedGrantVerifier.GrantWire altered, string expected)
        {
            var request = Next(altered);
            if (!verifier.Accept(request, Sign(request))) throw new Exception($"{expected}: authenticated attack fixture rejected before dispatcher");
            int calls = backend.Invocations;
            try { _ = dispatcher.Dispatch(verifier, request); throw new Exception($"{expected}: malicious target accepted"); }
            catch (InvalidOperationException ex) when (ex.Message == expected) { }
            if (backend.Invocations != calls) throw new Exception($"{expected}: denied command invoked observation/capture backend");
        }
        foreach (var (alter, reason) in new (Func<AuthenticatedGrantVerifier.GrantWire, AuthenticatedGrantVerifier.GrantWire>, string)[] {
            (w => w with { WindowHandle = "124" }, "OBSERVED_TARGET_CONTEXT_MISMATCH"),
            (w => w with { X = w.X + 1 }, "OBSERVED_TARGET_CONTEXT_MISMATCH"),
            (w => w with { DpiY = w.DpiY + 1 }, "OBSERVED_TARGET_CONTEXT_MISMATCH"),
            (w => w with { ProcessStartUtcTicks = "9223372036854775805" }, "OBSERVED_TARGET_CONTEXT_MISMATCH")
        }) RejectWithoutCapture(alter(FindFrame()), reason);
        var knownFrame = FindFrame();
        RejectWithoutCapture(knownFrame with { FrameId = "missing-frame" }, "UNKNOWN_OR_STALE_OBSERVED_FRAME");
        var knownCapture = Next(knownFrame);
        if (!verifier.Accept(knownCapture, Sign(knownCapture)) || dispatcher.Dispatch(verifier, knownCapture) is not CapturedFrame)
            throw new Exception("unknown frame request affected a separately known frame");
        var replay = FindFrame();
        var wrongPurpose = replay with { Purpose = "discovery", Sequence = sequence + 1 };
        if (verifier.Accept(wrongPurpose, Sign(wrongPurpose))) throw new Exception("mismatched purpose/operation consumed admission");
        var firstUse = Next(replay);
        if (!verifier.Accept(firstUse, Sign(firstUse)) || dispatcher.Dispatch(verifier, firstUse) is not CapturedFrame) throw new Exception("one-use frame could not be consumed");
        var replayCommand = Next(firstUse);
        if (!verifier.Accept(replayCommand, Sign(replayCommand))) throw new Exception("replay command signature rejected");
        int beforeReplay = backend.Invocations;
        try { _ = dispatcher.Dispatch(verifier, replayCommand); throw new Exception("consumed frame replay accepted"); }
        catch (InvalidOperationException ex) when (ex.Message == "UNKNOWN_OR_STALE_OBSERVED_FRAME") { }
        if (backend.Invocations != beforeReplay) throw new Exception("consumed frame replay invoked capture backend");
        var finalFrame = FindFrame(); var valid = Next(finalFrame);
        if (!verifier.Accept(valid, Sign(valid)) || dispatcher.Dispatch(verifier, valid) is not CapturedFrame || backend.Invocations < 2)
            throw new Exception("valid protocol did not continue after denied one-use frame commands");
        if (AuthenticatedObservationDispatcher.FrameStateCountForTests(verifier) != 0) throw new Exception("consumed/denied frame state was not cleared");
        var boundedBackend = new FakeObservationBackend(identity); var boundedDispatcher = new AuthenticatedObservationDispatcher(boundedBackend); int boundedSequence = 0;
        using var boundedVerifier = new AuthenticatedGrantVerifier(key, binding);
        for (int i = 0; i < 33; i++)
        {
            long issued = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
            var request = discovery with { Sequence = ++boundedSequence, Nonce = (i + 1).ToString("x32"), IssuedAtMs = issued, ExpiresAtMs = issued + 10_000 };
            if (!boundedVerifier.Accept(request, Sign(request))) throw new Exception("frame-ledger bound fixture admission failed");
            try { _ = boundedDispatcher.Dispatch(boundedVerifier, request); if (i == 32) throw new Exception("33rd outstanding frame was admitted"); }
            catch (InvalidOperationException ex) when (i == 32 && ex.Message == "OBSERVED_FRAME_STATE_LIMIT") { }
        }
        if (AuthenticatedObservationDispatcher.FrameStateCountForTests(boundedVerifier) != 32) throw new Exception("native frame state did not remain within the 32-entry cap");

        long frameClock = 10_000;
        AuthenticatedObservationDispatcher.SetClockForTests(() => frameClock);
        using (var expiryVerifier = new AuthenticatedGrantVerifier(key, binding, () => frameClock))
        {
            var expiring = discovery with { Sequence = 1, Nonce = "3123456789abcdef0123456789abcdef", IssuedAtMs = frameClock, ExpiresAtMs = frameClock + 10 };
            if (!expiryVerifier.Accept(expiring, Sign(expiring))) throw new Exception("expiry fixture admission failed");
            _ = dispatcher.Dispatch(expiryVerifier, expiring);
            if (AuthenticatedObservationDispatcher.FrameStateCountForTests(expiryVerifier) != 1) throw new Exception("discovery did not record helper frame");
            frameClock += 11;
            if (AuthenticatedObservationDispatcher.FrameStateCountForTests(expiryVerifier) != 0) throw new Exception("expired native frame remained in the session ledger");
        }
        AuthenticatedObservationDispatcher.SetClockForTests(null);
        using (var cleanupVerifier = new AuthenticatedGrantVerifier(key, binding))
        {
            var cleanup = discovery with { Sequence = 1, Nonce = "4123456789abcdef0123456789abcdef", IssuedAtMs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(), ExpiresAtMs = DateTimeOffset.UtcNow.AddSeconds(10).ToUnixTimeMilliseconds() };
            if (!cleanupVerifier.Accept(cleanup, Sign(cleanup))) throw new Exception("session cleanup fixture admission failed");
            _ = dispatcher.Dispatch(cleanupVerifier, cleanup);
            if (AuthenticatedObservationDispatcher.FrameStateCountForTests(cleanupVerifier) != 1) throw new Exception("session cleanup fixture omitted frame");
            cleanupVerifier.Dispose();
            if (AuthenticatedObservationDispatcher.FrameStateCountForTests(cleanupVerifier) != 0) throw new Exception("disposed previous-session ledger retained authorizing frame");
        }
        Console.WriteLine("PASS: signed native attack cases reject foreign HWND/PID lifetime/moved bounds/DPI/missing and replayed frames before capture; valid subsequent sequence succeeds; frame state is one-use/capped, expires, and clears on session teardown");
    }

    private static void TestNativeObservationAuthorizationSource()
    {
        byte[] key = Enumerable.Range(1, 32).Select(i => (byte)i).ToArray();
        long now = 1500;
        var wire = new AuthenticatedGrantVerifier.GrantWire(2, "s", "t", "a", "e", "g", 7, "9223372036854775807", "C:/fixture.exe", 42, "9223372036854775806", "p", "m", "capture", "frame-1", "0123456789abcdef0123456789abcdef", 1, 1000, 2000, "observed-target", "123", "frame-1", 0, 0, 100, 100, 96, 96, "1000");
        var binding = wire with { App = "init", ProcessId = 1, ProcessStartUtcTicks = "1", Provider = "provider", Model = "model", Operation = "capture", Frame = "init", Nonce = "00000000000000000000000000000000", Sequence = 1, IssuedAtMs = 1, ExpiresAtMs = 2 };
        string signature = Convert.ToHexString(HMACSHA256.HashData(key, AuthenticatedGrantVerifier.Canonical(wire))).ToLowerInvariant();
        using var verifier = new AuthenticatedGrantVerifier(key, binding, () => now);
        var authorization = new AuthenticatedObservationAuthorization(verifier);
        if (!verifier.Accept(wire, signature) || !authorization.Allows("capture", wire.App, wire.ProcessId, long.Parse(wire.ProcessStartUtcTicks))) throw new Exception("verified capture did not authorize exact process lifetime");
        if (authorization.Allows("capture", "other-app", wire.ProcessId, long.Parse(wire.ProcessStartUtcTicks)) || authorization.Allows("capture", wire.App, 43, long.Parse(wire.ProcessStartUtcTicks)) || authorization.Allows("delete", wire.App, wire.ProcessId, long.Parse(wire.ProcessStartUtcTicks))) throw new Exception("native observation authorization widened signed target/operation");
        now = 2000;
        if (authorization.Allows("capture", wire.App, wire.ProcessId, long.Parse(wire.ProcessStartUtcTicks))) throw new Exception("expired native observation authorization remained live");
        Console.WriteLine("PASS: source-only native observation authorizer exact app/process/operation/expiry checks");
    }

    private static void TestAuthenticatedGrantGoldenVector()
    {
        byte[] key = Enumerable.Range(0, 32).Select(i => (byte)i).ToArray();
        var wire = new AuthenticatedGrantVerifier.GrantWire(2, "s", "t", "a", "e", "g", 7, "9223372036854775807", "app", 42, "9223372036854775806", "p", "m", "observe", "f", "0123456789abcdef0123456789abcdef", 1, 1000, 2000);
        const string canonical = "[2,\"s\",\"t\",\"a\",\"e\",\"g\",7,\"9223372036854775807\",\"app\",42,\"9223372036854775806\",\"p\",\"m\",\"discovery\",\"observe\",\"0\",\"\",\"f\",0,0,0,0,0,0,\"0\",\"{}\",\"44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a\",\"0123456789abcdef0123456789abcdef\",1,1000,2000]";
        const string signature = "b0eff36edb3600ac72a07103d4eca7fa86f584a5e31efa99d224bcf4a46f1e33";
        if (System.Text.Encoding.UTF8.GetString(AuthenticatedGrantVerifier.Canonical(wire)) != canonical) throw new Exception("native canonical grant differs from shared wire vector");
        using var verifier = new AuthenticatedGrantVerifier(key, wire, () => 1500, 1000);
        if (!verifier.Accept(wire, signature) || verifier.Accept(wire, signature) || verifier.Accept(wire with { Operation = "delete", Sequence = 2 }, signature)) throw new Exception("native grant verifier accepted forgery or replay");
        using var wrongIdentity = new AuthenticatedGrantVerifier(key, wire with { Task = "other" }, () => 1500, 1000);
        if (wrongIdentity.Accept(wire, signature)) throw new Exception("native admission accepted a wrong task binding");
        using var expired = new AuthenticatedGrantVerifier(key, wire with { Sequence = 0 }, () => 2000, 1000);
        if (expired.Accept(wire, signature)) throw new Exception("native admission accepted an expired capability");
        Console.WriteLine("PASS: source-level native grant initialization/admission binding, expiry, replay, and shared large-identity vector");
    }

    private static async Task<int> Main(string[] args)
    {
        try { TestAuthenticatedGrantGoldenVector(); TestNativeObservationAuthorizationSource(); TestInjectableAuthenticatedDispatcher(); TestObservationAttackCases(); }
        catch (Exception ex) { Console.Error.WriteLine($"FAIL: native grant verifier source test: {ex.Message}"); return 1; }
        if (args.Length == 1 && args[0] == "--source-only") return 0;
        if (args.Length == 3 && args[0] == "--native-crash-fixture") return await NativeCrashFixture.RunAsync(args[1], args[2]);
        if (args.Length >= 1 && args[0] == "--crash-worker") return NativeCrashFixture.RunWorker(args);
        if (args.Length == 1 && args[0] == "--guardian-idle-worker") return NativeCrashFixture.RunIdleWorker();
        if (args.Length == 1 && args[0] == "--lease-abandon-worker") return DesktopOwnershipTests.RunAbandonWorker();
        if (args.Length == 1 && args[0] == "--lease-contender") return DesktopOwnershipTests.RunContenderWorker();
        if (!OperatingSystem.IsWindows()) { Console.WriteLine("SKIP: Windows-only observation fixture"); return 0; }
        if (args.Length != 1 || !File.Exists(args[0])) { Console.Error.WriteLine("Usage: Observation.Tests <Fixture.App.exe>"); return 2; }
        Process? fixture = null;
        try
        {
            InputPolicyTests.Run();
            DesktopOwnershipTests.Run();
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine($"FAIL: native input policy tests: {ex.GetType().Name}: {ex.Message}");
            return 1;
        }
        try
        {
            fixture = Process.Start(new ProcessStartInfo(args[0]) { UseShellExecute = false }) ?? throw new Exception("fixture failed to start");
            await Task.Delay(1200);
            fixture.Refresh();
            long started = fixture.StartTime.ToUniversalTime().Ticks;
            var service = new WindowObservation(new FixtureAuthorization(fixture.Id, started));
            string app = Path.GetFullPath(fixture.MainModule!.FileName!).ToUpperInvariant();
            var windows = service.Enumerate(app);
            var window = windows.SingleOrDefault(w => w.Identity.ProcessId == fixture.Id) ?? throw new Exception("fixture window not enumerated");
            var snapshot = service.Observe(window.Identity);
            if (snapshot.Nodes.Count == 0 || snapshot.BlockedReason is not null) throw new Exception("fixture UIA snapshot unavailable or unexpectedly protected");
            var frame = service.Capture(window.Identity);
            if (frame.Bytes.Length == 0 || frame.MimeType != "image/png" || frame.Width <= 0 || frame.Height <= 0) throw new Exception("actual target-window capture failed");
            if (frame.PrivacyMapVersion != 1 || frame.PrivacyCoverage != "uia-only; non-hwnd-overlay-and-custom-canvas-coverage-unknown" || frame.FrameId.Length != 64 || frame.CapturedAtUtcTicks <= 0 || frame.Bounds.Width != frame.Width || frame.Bounds.Height != frame.Height || frame.Monitor is null || frame.ProtectedRegions.Count != 1 || frame.ProtectedRegions.Any(r => r.Width <= 0 || r.Height <= 0 || r.X < frame.Bounds.X || r.Y < frame.Bounds.Y || r.X + r.Width > frame.Bounds.X + frame.Bounds.Width || r.Y + r.Height > frame.Bounds.Y + frame.Bounds.Height)) throw new Exception("required password mask metadata is incomplete or not bound to the captured geometry/frame");
            Console.WriteLine("PASS: native capture returns exact-frame password mask rectangles and DPI/bounds");
            Console.WriteLine($"PASS: fixture UIA nodes={snapshot.Nodes.Count}, capture={frame.Width}x{frame.Height}, bytes={frame.Bytes.Length}");
            await TestActualInputEffects(window, frame);
            using (var current = Process.GetCurrentProcess())
            {
                uint gdiBefore = GetGuiResources(current.Handle, 0);
                for (int i = 0; i < 3; i++) service.Capture(window.Identity);
                uint gdiAfter = GetGuiResources(current.Handle, 0);
                if (gdiAfter > gdiBefore + 2) throw new Exception("capture leaked GDI resources");
                Console.WriteLine("PASS: repeated target captures bounded GDI resource use");
            }
            var hwnd = new IntPtr(window.Identity.Handle);
            ShowWindow(hwnd, 6);
            await Task.Delay(250);
            try { service.Capture(window.Identity); throw new Exception("minimized target capture was accepted"); }
            catch (InvalidOperationException ex) when (ex.Message == "WINDOW_MINIMIZED") { Console.WriteLine("PASS: minimized fixture capture blocked"); }
            ShowWindow(hwnd, 9);
            using (var overlay = Process.Start(new ProcessStartInfo(args[0], "--overlay") { UseShellExecute = false }) ?? throw new Exception("overlay fixture failed to start"))
            {
                await Task.Delay(1000);
                try { service.Capture(window.Identity); throw new Exception("partially covered target capture was accepted"); }
                catch (InvalidOperationException ex) when (ex.Message == "WINDOW_OCCLUDED") { Console.WriteLine("PASS: partially covered fixture capture blocked"); }
                overlay.Kill(entireProcessTree: true);
                overlay.WaitForExit();
            }

            fixture.Kill(entireProcessTree: true);
            fixture.WaitForExit();
            try { service.Observe(window.Identity); throw new Exception("stale window identity was accepted"); }
            catch (InvalidOperationException ex) when (ex.Message.Contains("STALE")) { Console.WriteLine("PASS: stale window/PID lifetime rejected"); }

            using var protectedFixture = Process.Start(new ProcessStartInfo(args[0]) { UseShellExecute = false }) ?? throw new Exception("protected fixture failed to start");
            await Task.Delay(1000);
            long protectedStart = protectedFixture.StartTime.ToUniversalTime().Ticks;
            var protectedService = new WindowObservation(new FixtureAuthorization(protectedFixture.Id, protectedStart));
            string protectedApp = Path.GetFullPath(protectedFixture.MainModule!.FileName!).ToUpperInvariant();
            var protectedWindow = protectedService.Enumerate(protectedApp).Single(w => w.Identity.ProcessId == protectedFixture.Id);
            var protectedSnapshot = protectedService.Observe(protectedWindow.Identity);
            if (!protectedSnapshot.Nodes.Any(n => n.IsPassword && n.Bounds is not null)) throw new Exception("password control bounds not observed for required masking");
            var protectedFrame = protectedService.Capture(protectedWindow.Identity);
            if (protectedFrame.ProtectedRegions.Count == 0 || protectedFrame.ProtectedRegions.Any(r => r.Width <= 0 || r.Height <= 0)) throw new Exception("password control did not produce required capture mask regions");
            Console.WriteLine("PASS: password fixture is captured only with explicit bounded mask metadata");
            protectedFixture.Kill(entireProcessTree: true);
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine($"FAIL: native observation fixture: {ex.GetType().Name}: {ex.Message}");
            return 1;
        }
        finally
        {
            if (fixture is { HasExited: false }) { fixture.Kill(entireProcessTree: true); fixture.WaitForExit(); }
        }
        return 0;
    }
}
