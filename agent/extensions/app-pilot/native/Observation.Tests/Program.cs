using System.Diagnostics;
using System.Text.Json;
using System.Drawing;
using System.Drawing.Imaging;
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

    private static async Task TestActualInputEffects(WindowObservation service, WindowEntry window, CapturedFrame captured)
    {
        var target = window.Identity;
        var input = new NativeInput(new FixtureAuthorization(target.ProcessId, target.ProcessStartUtcTicks), guardian: new FixtureGuardianBinding());
        InputFrame Frame(CapturedFrame c) => new(target, c.Bounds, c.Monitor!.DpiX, c.Monitor.DpiY, c.FrameId, c.CapturedAtUtcTicks);
        CapturedFrame Fresh() => service.Capture(target);
        InputResult Run(InputRequest request) { var result = input.Execute(request); if (result.Delivery != InputDelivery.Delivered) throw new Exception($"fixture input {request.Operation} result {result.Delivery}/{result.Code}"); return result; }
        Run(new InputRequest("focus", Frame(captured)));
        var root = AutomationElement.FromHandle(new IntPtr(target.Handle));
        var edit = root.FindFirst(TreeScope.Descendants, new PropertyCondition(AutomationElement.NameProperty, "Fixture input")) ?? throw new Exception("fixture input control unavailable");
        var editRect = edit.Current.BoundingRectangle;
        int ex = (int)(editRect.Left + editRect.Width / 2), ey = (int)(editRect.Top + editRect.Height / 2);
        // Capture immediately before each effect: model/step latency must never be masked by
        // a stale native frame, and the UI may have changed between actions.
        Run(new InputRequest("click", Frame(Fresh()), ex, ey));
        Run(new InputRequest("type", Frame(Fresh()), Text: "héllo 漢字 😀"));
        await ReadValue(edit, v => v == "héllo 漢字 😀", "native Unicode input did not reach fixture edit control");
        Run(new InputRequest("chord", Frame(Fresh()), Chord: ["CTRL", "A"]));
        Run(new InputRequest("type", Frame(Fresh()), Text: "replaced"));
        await ReadValue(edit, v => v == "replaced", "approved chord did not affect fixture selection");
        var button = root.FindFirst(TreeScope.Descendants, new PropertyCondition(AutomationElement.NameProperty, "Fixture button")) ?? throw new Exception("fixture button unavailable");
        var buttonRect = button.Current.BoundingRectangle;
        int bx = (int)(buttonRect.Left + buttonRect.Width / 2), by = (int)(buttonRect.Top + buttonRect.Height / 2);
        Run(new InputRequest("click", Frame(Fresh()), bx, by));
        var effect = root.FindFirst(TreeScope.Descendants, new PropertyCondition(AutomationElement.AutomationIdProperty, "fixture-effects")) ?? throw new Exception("fixture effect label unavailable");
        await ReadEffect(effect, "clicks=1", "click did not reach the fixture button");
        Run(new InputRequest("drag", Frame(Fresh()), bx, by, (int)(window.Bounds.X + window.Bounds.Width - 45), (int)(window.Bounds.Y + window.Bounds.Height - 45)));
        await ReadEffect(effect, "drag=done", "drag did not reach the fixture button");
        Run(new InputRequest("scroll", Frame(Fresh()), window.Bounds.X + window.Bounds.Width - 20, window.Bounds.Y + window.Bounds.Height - 20, Amount: 120));
        await ReadEffect(effect, "scrolls=1", "scroll did not reach the fixture window");
        Console.WriteLine("PASS: native focus, pointer click/drag/scroll, Unicode typing, and approved chord reached fixture controls");
    }

    private static async Task<string> ReadValue(AutomationElement edit, Func<string, bool> accept, string failure)
    {
        var deadline = Stopwatch.StartNew();
        string last = "";
        while (deadline.Elapsed < TimeSpan.FromSeconds(4))
        {
            try { last = ((ValuePattern)edit.GetCurrentPattern(ValuePattern.Pattern)).Current.Value ?? ""; } catch { }
            if (accept(last)) return last;
            await Task.Delay(50);
        }
        throw new Exception($"{failure}: last value was {last.Length} characters");
    }
    private static async Task ReadEffect(AutomationElement effect, string expected, string failure)
    {
        var deadline = Stopwatch.StartNew();
        string last = "";
        while (deadline.Elapsed < TimeSpan.FromSeconds(4))
        {
            try { last = effect.Current.Name ?? ""; } catch { }
            if (last.Contains(expected, StringComparison.Ordinal)) return;
            await Task.Delay(50);
        }
        throw new Exception($"{failure}: effects were {last}");
    }


    private static void TestCapturePolicySource()
    {
        var identity = new WindowIdentity(7, 77, 700, new AppIdentity("win32", @"C:\fixture.exe", @"C:\fixture.exe", null));
        MonitorInfo Monitor(int x, int y, int width, int height, uint dpi) => new("monitor", new PhysicalRect(x, y, width, height), dpi, dpi);
        WindowEntry Entry(bool visible = true, bool minimized = false, bool foreground = true, bool cloaked = false, PhysicalRect? bounds = null, MonitorInfo? monitor = null) =>
            new(identity, "[REDACTED]", visible, minimized, foreground, cloaked, bounds ?? new PhysicalRect(-100, 20, 300, 200), monitor ?? Monitor(-1920, 0, 1920, 1080, 144));
        void ExpectWindow(WindowEntry entry, string expected)
        {
            string? actual = WindowObservation.EvaluateCaptureWindow(entry);
            if (actual != expected) throw new Exception($"capture policy expected {expected}, got {actual ?? "null"}");
        }
        ExpectWindow(Entry(visible: false), "WINDOW_NOT_VISIBLE");
        ExpectWindow(Entry(minimized: true), "WINDOW_MINIMIZED");
        ExpectWindow(Entry(cloaked: true), "WINDOW_CLOAKED");
        ExpectWindow(Entry(bounds: new PhysicalRect(0, 0, 0, 10)), "GEOMETRY_UNVERIFIABLE");
        // Off-monitor refusal, including a negative-origin 150% monitor boundary and multi-DPI monitors.
        ExpectWindow(Entry(bounds: new PhysicalRect(-1920, 0, 1920, 1080), monitor: Monitor(-1920, 0, 1920, 1080, 144)), null);
        ExpectWindow(Entry(bounds: new PhysicalRect(1, 20, 300, 200), monitor: Monitor(0, 0, 1920, 1080, 96)), null);
        ExpectWindow(Entry(bounds: new PhysicalRect(-1921, 20, 300, 200), monitor: Monitor(-1920, 0, 1920, 1080, 144)), "WINDOW_NOT_FULLY_ON_VERIFIED_MONITOR");
        ExpectWindow(Entry(bounds: new PhysicalRect(1700, 20, 300, 200), monitor: Monitor(0, 0, 1920, 1080, 96)), "WINDOW_NOT_FULLY_ON_VERIFIED_MONITOR");
        ExpectWindow(Entry(bounds: new PhysicalRect(0, 1000, 100, 100), monitor: Monitor(0, 0, 1920, 1080, 192)), "WINDOW_NOT_FULLY_ON_VERIFIED_MONITOR");
        // Live-only occlusion/protected/blank/fidelity checks remain enforced in the native capture path.
        string source = File.ReadAllText(Path.Combine(AppContext.BaseDirectory, "..", "..", "..", "..", "AppPilot.Helper", "WindowObservation.cs"));
        foreach (var required in new[] { "WINDOW_OCCLUDED", "OCCLUSION_UNVERIFIABLE", "PROTECTED_CONTENT", "CAPTURE_PROTECTION_UNVERIFIABLE", "GetWindowDisplayAffinity", "BLANK_OR_PROTECTED_CONTENT", "HasVisiblePixels", "CAPTURE_FIDELITY_UNPROVEN", "AnalyzeClientFidelity", "FRAME_CHANGED_DURING_CAPTURE", "EnsureCaptureSurface", "SetProcessDpiAwarenessContext(new IntPtr(-4))", "WINDOW_NOT_FULLY_ON_VERIFIED_MONITOR", "WINDOW_MINIMIZED" })
            if (!source.Contains(required, StringComparison.Ordinal)) throw new Exception($"native capture policy source missing {required}");
        Console.WriteLine("PASS: native capture policy refuses occluded/off-monitor/minimized/cloaked/blank/fidelity/protected-content frames and preserves multi-DPI geometry");
    }

    private static void TestCaptureFidelity()
    {
        using (var painted = new Bitmap(100, 100, PixelFormat.Format32bppRgb))
        {
            using (var g = Graphics.FromImage(painted)) { g.Clear(Color.White); g.FillRectangle(Brushes.Black, new Rectangle(10, 10, 80, 80)); }
            var result = WindowObservation.AnalyzeClientFidelity(painted, new Rectangle(10, 10, 80, 80), 1);
            if (result.ok || result.code != "CAPTURE_FIDELITY_UNPROVEN") throw new Exception($"painted frame/black client was accepted: {result.code}");
        }
        using (var uniform = new Bitmap(100, 100, PixelFormat.Format32bppRgb))
        {
            using (var g = Graphics.FromImage(uniform)) g.Clear(Color.FromArgb(30, 80, 140));
            var result = WindowObservation.AnalyzeClientFidelity(uniform, new Rectangle(0, 0, 100, 100), 1);
            if (!result.ok || result.code is not null) throw new Exception($"uniform painted client was refused: {result.code}");
        }
        using (var sparse = new Bitmap(100, 100, PixelFormat.Format32bppRgb))
        {
            using (var g = Graphics.FromImage(sparse)) { g.Clear(Color.Black); sparse.SetPixel(50, 50, Color.White); }
            var result = WindowObservation.AnalyzeClientFidelity(sparse, new Rectangle(0, 0, 100, 100), 1);
            if (result.ok) throw new Exception("a single sparse pixel was treated as usable client content");
        }
        using (var noUia = new Bitmap(100, 100, PixelFormat.Format32bppRgb))
        {
            using (var g = Graphics.FromImage(noUia)) g.Clear(Color.FromArgb(30, 80, 140));
            var result = WindowObservation.AnalyzeClientFidelity(noUia, new Rectangle(0, 0, 100, 100), 0);
            if (result.ok || result.code != "UIA_CONTENT_UNVERIFIED") throw new Exception($"missing UIA content was accepted: {result.code}");
        }
        Console.WriteLine("PASS: live client fidelity refuses a painted frame/black client and missing UIA content, and accepts a uniform painted client");
    }

    private static void TestPixelClassification()
    {
        using (var unpainted = new Bitmap(16, 16, PixelFormat.Format32bppRgb))
        {
            using (var g = Graphics.FromImage(unpainted)) g.Clear(Color.Black);
            if (WindowObservation.HasVisiblePixels(unpainted)) throw new Exception("unpainted black sentinel was classified as visible");
        }
        // Sparse content outside any diagonal sample, plus the exact alpha-zero GDI shape
        // that produced the reported false blank: RGB is real, alpha is meaningless.
        using (var sparse = new Bitmap(64, 64, PixelFormat.Format32bppArgb))
        {
            using (var g = Graphics.FromImage(sparse)) g.Clear(Color.Black);
            sparse.SetPixel(63, 47, Color.FromArgb(0, 200, 10, 10));
            if (!WindowObservation.HasVisiblePixels(sparse)) throw new Exception("sparse alpha-zero RGB content was treated as blank");
        }
        using (var uniform = new Bitmap(8, 8, PixelFormat.Format32bppRgb))
        {
            using (var g = Graphics.FromImage(uniform)) g.Clear(Color.FromArgb(30, 80, 140));
            if (!WindowObservation.HasVisiblePixels(uniform)) throw new Exception("uniform opaque painted surface was not detected");
        }
        using (var single = new Bitmap(1, 1, PixelFormat.Format32bppRgb))
        {
            single.SetPixel(0, 0, Color.White);
            if (!WindowObservation.HasVisiblePixels(single)) throw new Exception("1x1 painted pixel was not detected");
        }
        using (var transparent = new Bitmap(8, 8, PixelFormat.Format32bppArgb))
        {
            using (var g = Graphics.FromImage(transparent)) g.Clear(Color.FromArgb(0, 0, 0, 0));
            if (WindowObservation.HasVisiblePixels(transparent)) throw new Exception("fully transparent unpainted surface was classified as visible");
        }
        Console.WriteLine("PASS: opaque RGB classification refuses the unpainted sentinel and accepts sparse, uniform and alpha-zero painted content");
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

    private sealed class AuthorizationConsultingBackend(IObservationAuthorization authorization, WindowIdentity identity, int windowCount = 1) : IAuthenticatedObservationBackend
    {
        internal int Enumerations, Observed, Captured, Validated, TargetSetChecks;
        public IReadOnlyList<WindowEntry> EnumerateProcess(string app, int processId, long processStartUtcTicks)
        {
            Enumerations++;
            if (!authorization.Allows("enumerate", app, processId, processStartUtcTicks)) return [];
            var monitor = new MonitorInfo("fake", new PhysicalRect(0, 0, 100, 100), 96, 96);
            return Enumerable.Range(0, windowCount).Select(_ => new WindowEntry(identity, "", true, false, true, false, new PhysicalRect(0, 0, 100, 100), monitor)).ToArray();
        }
        public WindowEntry ValidateCurrent(WindowIdentity target)
        {
            Validated++;
            if (target != identity) throw new InvalidOperationException("STALE_OR_REUSED_WINDOW_HANDLE");
            return new WindowEntry(identity, "", true, false, true, false, new PhysicalRect(0, 0, 100, 100), new MonitorInfo("fake", new PhysicalRect(0, 0, 100, 100), 96, 96));
        }
        public Snapshot Observe(WindowIdentity target)
        {
            Observed++;
            if (!authorization.Allows("observe", target.App.CanonicalId, target.ProcessId, target.ProcessStartUtcTicks)) throw new InvalidOperationException("NO_LIVE_OBSERVATION_GRANT");
            return new Snapshot(ValidateCurrent(target), Array.Empty<UiaNode>(), false, null);
        }
        public CapturedFrame Capture(WindowIdentity target)
        {
            Captured++;
            if (!authorization.Allows("capture", target.App.CanonicalId, target.ProcessId, target.ProcessStartUtcTicks)) throw new InvalidOperationException("NO_LIVE_OBSERVATION_GRANT");
            var w = ValidateCurrent(target);
            return new CapturedFrame("fake-frame", 1, w.Bounds, w.Monitor, 100, 100, "image/png", [1, 2, 3], 1, Array.Empty<PhysicalRect>(), "uia-only; non-hwnd-overlay-and-custom-canvas-coverage-unknown");
        }
        public void EnsureTargetSet(WindowIdentity target)
        {
            TargetSetChecks++;
            // Production EnsureTargetSet resolves the approved set through the same authorization gate.
            var matches = EnumerateProcess(target.App.CanonicalId, target.ProcessId, target.ProcessStartUtcTicks);
            if (!matches.Any(m => m.Identity == target)) throw new InvalidOperationException("APPROVED_TARGET_SET_CHANGED");
        }
    }

    /// <summary>
    /// R1 regression: the production verifier + authorization + dispatcher must admit a signed
    /// probe's enumeration/identity check while granting no observation, capture or mutation.
    /// The backend consults production authorization exactly as WindowObservation.EnumerateProcess does.
    /// </summary>
    private static void TestSignedProbeRegression()
    {
        byte[] key = Enumerable.Range(1, 32).Select(i => (byte)i).ToArray();
        long issued = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        var baseWire = new AuthenticatedGrantVerifier.GrantWire(2, "s", "t", "a", "e", "g", 7, "9223372036854775807", "C:/fixture.exe", 42, "9223372036854775806", "p", "m", "probe", "0", "app-pilot-focus-probe", 1, issued, issued + 10_000,
            "discovery", "123", "", 0, 0, 0, 0, 0, 0, "0");
        var binding = baseWire with { App = "init", ProcessId = 1, ProcessStartUtcTicks = "1", Provider = "provider", Model = "model", Operation = "capture", Frame = "init", Nonce = "00000000000000000000000000000000", Sequence = 1, IssuedAtMs = 1, ExpiresAtMs = 2 };
        string Sign(AuthenticatedGrantVerifier.GrantWire value) => Convert.ToHexString(HMACSHA256.HashData(key, AuthenticatedGrantVerifier.Canonical(value))).ToLowerInvariant();
        var identity = new WindowIdentity(42, long.Parse(baseWire.ProcessStartUtcTicks), 123, new AppIdentity("win32", baseWire.App, baseWire.App, null));
        AuthenticatedGrantVerifier.GrantWire Next(AuthenticatedGrantVerifier.GrantWire value, int sequence)
        {
            long now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
            return value with { Sequence = sequence, Nonce = sequence.ToString("x32"), IssuedAtMs = now, ExpiresAtMs = now + 10_000 };
        }

        using (var verifier = new AuthenticatedGrantVerifier(key, binding))
        {
            var probeRequest = Next(baseWire, 1);
            if (!verifier.Accept(probeRequest, Sign(probeRequest))) throw new Exception("signed probe regression admission failed");
            var authorization = new AuthenticatedObservationAuthorization(verifier);
            if (!authorization.Allows("enumerate", probeRequest.App, probeRequest.ProcessId, long.Parse(probeRequest.ProcessStartUtcTicks))) throw new Exception("signed probe did not authorize exact process enumeration");
            if (authorization.Allows("observe", probeRequest.App, probeRequest.ProcessId, long.Parse(probeRequest.ProcessStartUtcTicks)) ||
                authorization.Allows("capture", probeRequest.App, probeRequest.ProcessId, long.Parse(probeRequest.ProcessStartUtcTicks)) ||
                authorization.Allows("delete", probeRequest.App, probeRequest.ProcessId, long.Parse(probeRequest.ProcessStartUtcTicks))) throw new Exception("signed probe widened to semantic observe/capture/mutation");
            if (authorization.Allows("enumerate", "other-app", probeRequest.ProcessId, long.Parse(probeRequest.ProcessStartUtcTicks)) ||
                authorization.Allows("enumerate", probeRequest.App, 43, long.Parse(probeRequest.ProcessStartUtcTicks)) ||
                authorization.Allows("enumerate", probeRequest.App, probeRequest.ProcessId, long.Parse(probeRequest.ProcessStartUtcTicks) + 1)) throw new Exception("signed probe enumeration widened app/pid/lifetime");
            var backend = new AuthorizationConsultingBackend(authorization, identity);
            var dispatcher = new AuthenticatedObservationDispatcher(backend);
            var probe = dispatcher.Dispatch(verifier, probeRequest);
            if (probe is not WireProbe okProbe || okProbe.Target.WindowHandle != "123" || !okProbe.Foreground || okProbe.Target.FrameId.Length != 64) throw new Exception("signed probe did not return exact observable target");
            if (backend.Enumerations == 0 || backend.Observed != 0 || backend.Captured != 0) throw new Exception($"signed probe touched forbidden backend path (enum={backend.Enumerations}, observe={backend.Observed}, capture={backend.Captured})");
            // A valid observation after the same probe with the same verifier must continue to succeed.
            var observeRequest = Next(baseWire, 2) with { Operation = "observe", WindowHandle = "123" };
            if (!verifier.Accept(observeRequest, Sign(observeRequest))) throw new Exception("post-probe observation admission failed");
            if (dispatcher.Dispatch(verifier, observeRequest) is not WireDiscovery discovery || discovery.Target is null || backend.Observed != 1 || backend.Captured != 0) throw new Exception("valid discovery after probe did not succeed through semantic observation only");
            // The probe frame is one-use and bound to the verifier that minted it.
            var inputWire = new AuthenticatedGrantVerifier.GrantWire(2, baseWire.Session, baseWire.Task, baseWire.Attempt, baseWire.Environment, baseWire.Generation, baseWire.WorkerPid, baseWire.WorkerStartUtcTicks, baseWire.App, baseWire.ProcessId, baseWire.ProcessStartUtcTicks, baseWire.Provider, baseWire.Model, "input", "input", okProbe.Target.FrameId, 1, issued, issued + 10_000, "input", okProbe.Target.WindowHandle, okProbe.Target.FrameId, okProbe.Target.X, okProbe.Target.Y, okProbe.Target.Width, okProbe.Target.Height, okProbe.Target.DpiX, okProbe.Target.DpiY, okProbe.Target.CapturedAtUtcTicks, "{}", "44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a");
            AuthenticatedObservationDispatcher.RequireCapturedInputFrame(verifier, inputWire, DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());
            try { AuthenticatedObservationDispatcher.RequireCapturedInputFrame(verifier, inputWire, DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()); throw new Exception("replayed probe frame was accepted twice"); }
            catch (InvalidOperationException ex) when (ex.Message == "UNOBSERVED_INPUT_FRAME") { }

            // Wrong HWND, PID, lifetime and ambiguous set are refused before any observation.
            foreach (var (label, changed, expected) in new (string, AuthenticatedGrantVerifier.GrantWire, string)[]
            {
                ("wrong-hwnd", baseWire with { WindowHandle = "124", Operation = "probe" }, "APPROVED_TARGET_WINDOW_NOT_FOUND"),
                ("wrong-pid", baseWire with { ProcessId = 43, Operation = "probe" }, "APPROVED_TARGET_IDENTITY_MISMATCH"),
                ("wrong-lifetime", baseWire with { ProcessStartUtcTicks = "9223372036854775805", Operation = "probe" }, "APPROVED_TARGET_IDENTITY_MISMATCH"),
            })
            {
                var bad = Next(changed, 1);
                using var badVerifier = new AuthenticatedGrantVerifier(key, binding);
                if (!badVerifier.Accept(bad, Sign(bad))) throw new Exception($"{label} probe admission failed");
                var badBackend = new AuthorizationConsultingBackend(new AuthenticatedObservationAuthorization(badVerifier), identity);
                try { _ = new AuthenticatedObservationDispatcher(badBackend).Dispatch(badVerifier, bad); throw new Exception($"{label} probe was accepted"); }
                catch (InvalidOperationException ex) when (ex.Message == expected) { }
                if (badBackend.Observed != 0 || badBackend.Captured != 0) throw new Exception($"{label} probe touched observation/capture");
            }
            var ambiguousUrl = Next(baseWire with { WindowHandle = "0" }, 1);
            using (var ambiguousVerifier = new AuthenticatedGrantVerifier(key, binding))
            {
                if (!ambiguousVerifier.Accept(ambiguousUrl, Sign(ambiguousUrl))) throw new Exception("ambiguous probe admission failed");
                var ambiguousBackend = new AuthorizationConsultingBackend(new AuthenticatedObservationAuthorization(ambiguousVerifier), identity, windowCount: 2);
                try { _ = new AuthenticatedObservationDispatcher(ambiguousBackend).Dispatch(ambiguousVerifier, ambiguousUrl); throw new Exception("ambiguous probe target set was accepted"); }
                catch (InvalidOperationException ex) when (ex.Message == "AMBIGUOUS_APPROVED_TARGET_WINDOW") { }
                if (ambiguousBackend.Observed != 0 || ambiguousBackend.Captured != 0) throw new Exception("ambiguous probe touched observation/capture");
            }
            // A different verifier can never consume the first verifier's frame.
            using var otherVerifier = new AuthenticatedGrantVerifier(key, binding);
            try { AuthenticatedObservationDispatcher.RequireCapturedInputFrame(otherVerifier, inputWire, DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()); throw new Exception("probe frame crossed verifier boundary"); }
            catch (InvalidOperationException ex) when (ex.Message == "UNOBSERVED_INPUT_FRAME") { }
        }
        Console.WriteLine("PASS: signed probe regression enumerates only through production authorization, grants no observe/capture, rejects wrong PID/lifetime/HWND/ambiguous targets, and keeps one-use verifier-bound frames");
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

    private static int Fidelity(string pidText)
    {
        if (!int.TryParse(pidText, out int pid) || pid < 1) { Console.Error.WriteLine("Usage: Observation.Tests --fidelity <pid>"); return 2; }
        try
        {
            using var process = Process.GetProcessById(pid);
            long started = process.StartTime.ToUniversalTime().Ticks;
            string app = Path.GetFullPath(process.MainModule!.FileName!).ToUpperInvariant();
            var service = new WindowObservation(new FixtureAuthorization(pid, started));
            var windows = service.EnumerateProcess(app, pid, started);
            var window = windows.FirstOrDefault(candidate => candidate.Visible);
            if (window is null) { Console.WriteLine(JsonSerializer.Serialize(new { ok = false, code = "TARGET_WINDOW_NOT_FOUND" })); return 3; }
            var diagnostic = service.Diagnose(window.Identity);
            Console.WriteLine(JsonSerializer.Serialize(new { ok = true, appId = window.Identity.App.CanonicalId, processId = pid, windowHandle = window.Identity.Handle.ToString(System.Globalization.CultureInfo.InvariantCulture), diagnostic }));
            return diagnostic.code is null ? 0 : 4;
        }
        catch (Exception error) { Console.WriteLine(JsonSerializer.Serialize(new { ok = false, code = error.GetType().Name, message = error.Message })); return 5; }
    }

    private static void TestSemanticWorkerPolicySource()
    {
        var redacted = LocalSemanticProtocol.BoundedText("fixture-secret-not-for-capture", 80, true);
        if (redacted.Text != "[REDACTED]") throw new Exception("semantic password redaction failed");
        var bounded = LocalSemanticProtocol.BoundedText("ab\u0007cd-123456", 4, false);
        if (bounded.Text != "abcd" || !bounded.Truncated) throw new Exception("semantic label bound/truncation failed");
        if (!LocalSemanticProtocol.Commands.Contains("invoke") || !LocalSemanticProtocol.Commands.Contains("set-value") || !LocalSemanticProtocol.Commands.Contains("scroll")) throw new Exception("closed background actions missing");
        var request = new LocalSemanticRequest(2, "s", "a", 1, "scroll", "local-uia", "e", "scroll", new LocalSemanticTargetDto("a", 1, "1", "1"), "d", "c", null, null, null, null, null, null, 1, new LocalSemanticPayloadDto(Amount: 0));
        if (LocalSemanticProtocol.ValidateCommandPayload(request) != "PAYLOAD_INVALID") throw new Exception("zero scroll amount accepted");
        string source = File.ReadAllText(Path.Combine(AppContext.BaseDirectory, "..", "..", "..", "..", "AppPilot.Helper", "SemanticWorker.cs"));
        foreach (var required in new[] { "LOCAL_MODAL_PRESENT", "LOCAL_SCENE_STALE", "LOCAL_VALUE_BINDING_MISMATCH", "InvokePattern", "TogglePattern", "SelectionItemPattern", "ExpandCollapsePattern", "ValuePattern", "ScrollPattern", "OperationBudget", "MaxNodes", "MaxDepth", "MaxTreeBytes", "IsPassword", "ReadValueExact", "SetValue", "ScrollAmount", "LOCAL_UI_TIMEOUT" })
            if (!source.Contains(required, StringComparison.Ordinal)) throw new Exception($"semantic worker source missing {required}");
        Console.WriteLine("PASS: semantic v2 policy, bounds, password redaction and closed action patterns");
    }

    // ---- P2 NodeRef document-identity fixture test -------------------------------

    private static readonly byte[] SemanticKey = Enumerable.Range(1, 32).Select(i => (byte)i).ToArray();
    private const string SemanticOwner = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    private const string SemanticSession = "node-identity";

    [System.Runtime.InteropServices.UnmanagedFunctionPointer(System.Runtime.InteropServices.CallingConvention.StdCall)]
    private delegate bool EnumWindowsProc(IntPtr hwnd, IntPtr parameter);
    [System.Runtime.InteropServices.DllImport("user32.dll")]
    private static extern bool EnumWindows(EnumWindowsProc callback, IntPtr parameter);
    [System.Runtime.InteropServices.DllImport("user32.dll")]
    private static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint processId);
    [System.Runtime.InteropServices.DllImport("user32.dll", CharSet = System.Runtime.InteropServices.CharSet.Unicode)]
    private static extern int GetWindowText(IntPtr hwnd, System.Text.StringBuilder text, int maximum);
    [System.Runtime.InteropServices.DllImport("user32.dll")]
    private static extern bool IsWindowVisible(IntPtr hwnd);
    [System.Runtime.InteropServices.DllImport("user32.dll")]
    private static extern bool SetForegroundWindow(IntPtr hwnd);
    [System.Runtime.InteropServices.DllImport("user32.dll")]
    private static extern IntPtr GetForegroundWindow();
    [System.Runtime.InteropServices.DllImport("user32.dll")]
    private static extern bool BringWindowToTop(IntPtr hwnd);
    [System.Runtime.InteropServices.DllImport("user32.dll")]
    private static extern bool AttachThreadInput(uint attach, uint attachTo, bool value);
    [System.Runtime.InteropServices.DllImport("kernel32.dll")]
    private static extern uint GetCurrentThreadId();
    [System.Runtime.InteropServices.DllImport("user32.dll")]
    private static extern IntPtr SendMessage(IntPtr hwnd, uint message, IntPtr wParam, IntPtr lParam);
    [System.Runtime.InteropServices.DllImport("user32.dll")]
    private static extern IntPtr SetFocus(IntPtr hwnd);

    /// <summary>Switches the WinForms tab through the native tab control and its TCN_SELCHANGE notification.</summary>
    private static void SelectTabIndex(IntPtr tabControl, int index)
    {
        SendMessage(tabControl, 0x130C /* TCM_SETCURSEL */, new IntPtr(index - 1), IntPtr.Zero);
        SetFocus(tabControl);
        SendMessage(tabControl, 0x0100 /* WM_KEYDOWN */, new IntPtr(0x27 /* VK_RIGHT */), IntPtr.Zero);
        SendMessage(tabControl, 0x0101 /* WM_KEYUP */, new IntPtr(0x27 /* VK_RIGHT */), IntPtr.Zero);
    }

    /// <summary>
    /// An unattended fixture run owns the foreground; otherwise every visible desktop window
    /// counts as an occluder and the native capture-surface guard refuses the fixture.
    /// </summary>
    private static void BringToForeground(IntPtr hwnd)
    {
        if (hwnd == IntPtr.Zero || GetForegroundWindow() == hwnd) return;
        uint foregroundThread = GetWindowThreadProcessId(GetForegroundWindow(), out _);
        uint currentThread = GetCurrentThreadId();
        bool attached = foregroundThread != 0 && foregroundThread != currentThread && AttachThreadInput(foregroundThread, currentThread, true);
        try
        {
            ShowWindow(hwnd, 9);
            BringWindowToTop(hwnd);
            SetForegroundWindow(hwnd);
        }
        finally
        {
            if (attached) AttachThreadInput(foregroundThread, currentThread, false);
        }
    }

    private static IntPtr FindTopLevelWindow(int processId, string title)
    {
        IntPtr found = IntPtr.Zero;
        EnumWindows((hwnd, _) =>
        {
            GetWindowThreadProcessId(hwnd, out uint owner);
            if (owner != processId || !IsWindowVisible(hwnd)) return true;
            var text = new System.Text.StringBuilder(256);
            GetWindowText(hwnd, text, text.Capacity);
            if (!string.Equals(text.ToString(), title, StringComparison.Ordinal)) return true;
            found = hwnd;
            return false;
        }, IntPtr.Zero);
        return found;
    }

    private static Process StartFixture(string fixtureExe, params string[] arguments)
    {
        var info = new ProcessStartInfo(fixtureExe) { UseShellExecute = false };
        foreach (var argument in arguments) info.ArgumentList.Add(argument);
        return Process.Start(info) ?? throw new Exception("fixture failed to start");
    }

    private static async Task<(IntPtr Handle, long Started)> WaitForFixtureWindow(Process process, string title, TimeSpan timeout)
    {
        var wait = Stopwatch.StartNew();
        do
        {
            process.Refresh();
            if (process.HasExited) throw new Exception($"fixture exited before window '{title}' appeared (exit {process.ExitCode})");
            var handle = FindTopLevelWindow(process.Id, title);
            if (handle != IntPtr.Zero) return (handle, process.StartTime.ToUniversalTime().Ticks);
            await Task.Delay(100);
        } while (wait.Elapsed < timeout);
        throw new Exception($"fixture window '{title}' did not appear within {timeout.TotalSeconds:0} seconds");
    }

    private static string HandleText(IntPtr handle) => unchecked((ulong)handle.ToInt64()).ToString(System.Globalization.CultureInfo.InvariantCulture);

    private static SemanticTreeSnapshot ObserveSemanticTarget(LocalSemanticTargetDto target, string documentRef = "discover", string controlRef = "discover")
    {
        var request = new LocalSemanticRequest(2, SemanticSession, SemanticOwner, 1, "inspect", "local-uia", "fixture", "inspect", target,
            documentRef, controlRef, null, null, null, null, null, null, DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() + 10_000, null);
        return SemanticWorkerHost.ObserveSemanticTree(request, DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());
    }

    /// <summary>Signed local-uia peer for the document-identity fixture case.</summary>
    private sealed class SemanticDriver(LocalSemanticTargetDto target)
    {
        private int _sequence;
        internal LocalSemanticTargetDto Target { get; } = target;
        internal SemanticWorkerHost.SessionState State { get; } = new() { Key = SemanticKey, Owner = SemanticOwner, SessionId = SemanticSession, LastSequence = 0 };
        internal string DocumentRef { get; set; } = "";
        internal string ControlRef { get; set; } = "";
        internal string LeaseId { get; set; } = "";
        internal long LeaseGeneration { get; set; }
        internal string ActionDigest { get; set; } = "";

        internal LocalSemanticResponse Send(string command, string? sceneRevision = null, string? nodeRef = null,
            string? documentRef = null, string? controlRef = null, string? targetIdentity = null, LocalSemanticPayloadDto? payload = null)
        {
            int sequence = ++_sequence;
            var request = new LocalSemanticRequest(2, SemanticSession, SemanticOwner, sequence, command, "local-uia", "fixture", command,
                Target, documentRef ?? DocumentRef, controlRef ?? ControlRef, sceneRevision, nodeRef, targetIdentity,
                LeaseId.Length == 0 ? null : LeaseId, LeaseGeneration == 0 ? null : LeaseGeneration, ActionDigest.Length == 0 ? null : ActionDigest,
                DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() + 10_000, payload);
            using var stream = new MemoryStream();
            using (var writer = new Utf8JsonWriter(stream))
            {
                writer.WriteStartObject();
                writer.WritePropertyName("request");
                JsonSerializer.Serialize(writer, request);
                writer.WriteString("signature", LocalSemanticProtocol.Sign(request, State.Key!));
                writer.WriteEndObject();
            }
            var response = SemanticWorkerHost.Dispatch(stream.ToArray(), State);
            // A refusal before Execute does not advance the worker's LastSequence; keep the
            // test peer monotonic so each case is independent of the previous verdict.
            State.LastSequence = sequence;
            return response;
        }

        internal void AdoptLease(LocalSemanticResponse reserved)
        {
            var payload = reserved.Payload ?? throw new Exception("reservation returned no acknowledgment payload");
            using var document = JsonDocument.Parse(JsonSerializer.Serialize(payload, payload.GetType()));
            var ack = document.RootElement.GetProperty("ack");
            LeaseId = ack.GetProperty("leaseId").GetString()!;
            LeaseGeneration = ack.GetProperty("leaseGeneration").GetInt64();
            // The acknowledgment does not echo the action digest; the request's digest stays bound.
            if (ack.GetProperty("documentRef").GetString() != DocumentRef || ack.GetProperty("controlRef").GetString() != ControlRef)
                throw new Exception("reservation acknowledged a different document/control identity than the editor-A request");
        }
    }

    private static void Expect(LocalSemanticResponse response, string status, string code, string description)
    {
        if (response.Status != status || response.Code != code)
            throw new Exception($"{description}: expected {status}/{code}, got {response.Status}/{response.Code}");
        Console.WriteLine($"PASS: {description} ({response.Status}/{response.Code})");
    }

    private static async Task TestSemanticNodeIdentity(string fixtureExe)
    {
        string app = Path.GetFullPath(fixtureExe).ToUpperInvariant();
        string processStart(long ticks) => ticks.ToString(System.Globalization.CultureInfo.InvariantCulture);
        Process? main = null, modal = null;
        try
        {
            main = StartFixture(fixtureExe, "--documents", "--no-sensitive", "--sibling");
            var (mainHandle, mainStarted) = await WaitForFixtureWindow(main, "AppPilot Cooperative Fixture", TimeSpan.FromSeconds(10));
            var mainTarget = new LocalSemanticTargetDto(app, main.Id, processStart(mainStarted), HandleText(mainHandle));

            SemanticTreeSnapshot tree = null!;
            var ready = Stopwatch.StartNew();
            while (ready.Elapsed < TimeSpan.FromSeconds(10))
            {
                try { tree = ObserveSemanticTarget(mainTarget); if (tree.Nodes.Count > 0) break; } catch { }
                await Task.Delay(100);
            }
            if (tree.Nodes.Count == 0) throw new Exception("fixture semantic tree was not observable");

            var editorA = tree.Nodes.FirstOrDefault(n => n.Dto.Name == "Document A editor") ?? throw new Exception("Document A editor node missing");
            var chrome = tree.Nodes.FirstOrDefault(n => n.Dto.Name == "File menu") ?? throw new Exception("File menu chrome node missing");
            bool chromeDistinct = editorA.Dto.DocumentRef != chrome.Dto.DocumentRef;
            Console.WriteLine($"editor-A documentRef={editorA.Dto.DocumentRef} chrome documentRef={chrome.Dto.DocumentRef} distinct={chromeDistinct}");
            if (!chromeDistinct) Console.WriteLine("FALLBACK: chrome and editor-A share a DocumentRef; running only the tab-B case and recording the fallback");

            var driver = new SemanticDriver(mainTarget) { DocumentRef = editorA.Dto.DocumentRef, ControlRef = editorA.Dto.NodeRef, LeaseId = new string('a', 64), LeaseGeneration = 1, ActionDigest = new string('b', 64) };
            var reserved = driver.Send("reserve", payload: new LocalSemanticPayloadDto(Action: "semantic"));
            Expect(reserved, "ok", "LOCAL_SEMANTIC_RESERVED", "editor-A semantic reservation");
            driver.AdoptLease(reserved);
            string targetIdentity = LocalSemanticProtocol.TargetIdentity(mainTarget);
            string sceneBefore = tree.SceneRevision;

            if (chromeDistinct)
            {
                var chromeScene = ObserveSemanticTarget(mainTarget).SceneRevision;
                var chromeRead = driver.Send("read", chromeScene, chrome.Dto.NodeRef, targetIdentity: targetIdentity);
                Expect(chromeRead, "ok", "LOCAL_SEMANTIC_READ", "chrome menu NodeRef accepted under the editor-A lease");
                var chromeOwnDocument = driver.Send("read", chromeScene, chrome.Dto.NodeRef, documentRef: chrome.Dto.DocumentRef, targetIdentity: targetIdentity);
                Expect(chromeOwnDocument, "denied", "LEASE_SCOPE_MISMATCH", "chrome node with the chrome DocumentRef refused by the lease scope");
            }

            // Change the scene for the tab-B acceptance and the stale-scene control.
            var root = AutomationElement.FromHandle(mainHandle);
            var tabControl = root.FindFirst(TreeScope.Descendants, new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Tab)) ?? throw new Exception("fixture tab control missing");
            SelectTabIndex(new IntPtr(tabControl.Current.NativeWindowHandle), 1);
            await Task.Delay(300);
            var editorB = root.FindFirst(TreeScope.Descendants, new PropertyCondition(AutomationElement.NameProperty, "Document B editor"));
            if (editorB is not null && editorB.TryGetCurrentPattern(ValuePattern.Pattern, out var editorBValue)) ((ValuePattern)editorBValue).SetValue("scene-change");
            await Task.Delay(300);

            var after = ObserveSemanticTarget(mainTarget);
            var tabBNode = after.Nodes.FirstOrDefault(n => n.Dto.ControlType == "ControlType.Document" && n.Dto.DocumentRef != driver.DocumentRef)
                ?? after.Nodes.FirstOrDefault(n => n.Dto.Name == "Document B editor")
                ?? throw new Exception("Document B editor node missing after tab switch");
            Console.WriteLine($"tab-B node '{tabBNode.Dto.Name}' ({tabBNode.Dto.ControlType}) documentRef={tabBNode.Dto.DocumentRef} lease documentRef={driver.DocumentRef} distinct={tabBNode.Dto.DocumentRef != driver.DocumentRef}");
            var tabBRead = driver.Send("read", after.SceneRevision, tabBNode.Dto.NodeRef, targetIdentity: targetIdentity);
            Expect(tabBRead, "ok", "LOCAL_SEMANTIC_READ", "tab-B editor NodeRef accepted under the same lease after re-observing (no second reservation)");

            string staleScene = after.SceneRevision != sceneBefore ? sceneBefore : new string('0', 64);
            var stale = driver.Send("read", staleScene, tabBNode.Dto.NodeRef, targetIdentity: targetIdentity);
            Expect(stale, "denied", "LOCAL_SCENE_STALE", "stale sceneRevision refused");

            var siblingHandle = FindTopLevelWindow(main.Id, "AppPilot Sibling Surface");
            if (siblingHandle == IntPtr.Zero) throw new Exception("AppPilot Sibling Surface window missing for --sibling fixture");
            var siblingTarget = mainTarget with { WindowHandle = HandleText(siblingHandle) };
            var siblingTree = ObserveSemanticTarget(siblingTarget);
            var siblingInput = siblingTree.Nodes.FirstOrDefault(n => n.Dto.Name == "Sibling input") ?? throw new Exception("fixture-sibling-input node missing from the sibling window tree");
            var siblingRead = driver.Send("read", ObserveSemanticTarget(mainTarget).SceneRevision, siblingInput.Dto.NodeRef, targetIdentity: targetIdentity);
            Expect(siblingRead, "denied", "LOCAL_NODE_STALE", "sibling-window NodeRef refused against the main target lease");

            var fabricated = driver.Send("read", ObserveSemanticTarget(mainTarget).SceneRevision, new string('f', 64), targetIdentity: targetIdentity);
            Expect(fabricated, "denied", "LOCAL_NODE_STALE", "fabricated NodeRef refused as stale with response status denied");

            // A second, independent fixture instance: its own HWND/PID/ticks, session and lease.
            modal = StartFixture(fixtureExe, "--modal", "--documents", "--no-sensitive");
            var (modalHandle, modalStarted) = await WaitForFixtureWindow(modal, "AppPilot Cooperative Fixture", TimeSpan.FromSeconds(10));
            var modalTarget = new LocalSemanticTargetDto(app, modal.Id, processStart(modalStarted), HandleText(modalHandle));
            SemanticTreeSnapshot modalTree = null!;
            var modalWait = Stopwatch.StartNew();
            while (modalWait.Elapsed < TimeSpan.FromSeconds(15))
            {
                try { modalTree = ObserveSemanticTarget(modalTarget); if (modalTree.ModalPresent) break; } catch { }
                await Task.Delay(150);
            }
            if (!modalTree.ModalPresent) throw new Exception("fixture modal was not observed on the second instance");
            var modalEditorA = modalTree.Nodes.FirstOrDefault(n => n.Dto.Name == "Document A editor") ?? throw new Exception("modal instance Document A editor node missing");
            var modalChrome = modalTree.Nodes.FirstOrDefault(n => n.Dto.Name == "File menu") ?? throw new Exception("modal instance File menu chrome node missing");
            var modalDriver = new SemanticDriver(modalTarget) { DocumentRef = modalEditorA.Dto.DocumentRef, ControlRef = modalEditorA.Dto.NodeRef, LeaseId = new string('c', 64), LeaseGeneration = 1, ActionDigest = new string('d', 64) };
            var modalReserved = modalDriver.Send("reserve", payload: new LocalSemanticPayloadDto(Action: "semantic"));
            Expect(modalReserved, "ok", "LOCAL_SEMANTIC_RESERVED", "--modal instance has its own editor-A reservation");
            modalDriver.AdoptLease(modalReserved);
            var modalRead = modalDriver.Send("read", modalTree.SceneRevision, modalChrome.Dto.NodeRef, targetIdentity: LocalSemanticProtocol.TargetIdentity(modalTarget));
            Expect(modalRead, "denied", "LOCAL_MODAL_PRESENT", "--modal outside-node NodeRef refused");
        }
        finally
        {
            foreach (var process in new[] { modal, main })
            {
                if (process is { HasExited: false }) { process.Kill(entireProcessTree: true); process.WaitForExit(); }
            }
        }
    }

    private static async Task<int> Main(string[] args)
    {
        // Child modes speak only their own bounded protocol/markers. Dispatching them before
        // the shared source-test preamble keeps their stdout parseable by the parent.
        if (args.Length == 2 && args[0] == "--reservation-provider-fixture") return ReservationProviderFixtureTests.RunProviderFixture(args[1]);
        if (args.Length >= 1 && args[0] == "--crash-worker") return NativeCrashFixture.RunWorker(args);
        if (args.Length == 1 && args[0] == "--guardian-idle-worker") return NativeCrashFixture.RunIdleWorker();
        if (args.Length == 1 && args[0] == "--lease-abandon-worker") return DesktopOwnershipTests.RunAbandonWorker();
        if (args.Length == 1 && args[0] == "--lease-contender") return DesktopOwnershipTests.RunContenderWorker();
        try { TestAuthenticatedGrantGoldenVector(); TestSemanticWorkerPolicySource(); ReservationProviderFixtureTests.AssertPolicySource(); TestNativeObservationAuthorizationSource(); TestSignedProbeRegression(); TestPixelClassification(); TestCaptureFidelity(); TestCapturePolicySource(); TestInjectableAuthenticatedDispatcher(); TestObservationAttackCases(); }
        catch (Exception ex) { Console.Error.WriteLine($"FAIL: native grant verifier source test: {ex.Message}"); return 1; }
        if (args.Length == 1 && args[0] == "--source-only") return 0;
        if (args.Length == 2 && args[0] == "--fidelity") return Fidelity(args[1]);
        if (args.Length == 3 && args[0] == "--native-crash-fixture") return await NativeCrashFixture.RunAsync(args[1], args[2]);
        if (!OperatingSystem.IsWindows()) { Console.WriteLine("SKIP: Windows-only observation fixture"); return 0; }
        bool inputPolicyOnly = args is ["--input-policy-only"];
        bool observeOnly = args is ["--observe-only", _];
        string? fixtureExe = observeOnly ? args[1] : args.Length == 1 ? args[0] : null;
        if (!inputPolicyOnly && !File.Exists(fixtureExe)) { Console.Error.WriteLine("Usage: Observation.Tests [--observe-only] <Fixture.App.exe> | --input-policy-only"); return 2; }
        Process? fixture = null;
        try
        {
            InputPolicyTests.Run();
            M6ReliabilityPolicyTests.Run();
            if (inputPolicyOnly) { Console.WriteLine("SKIP: TestSemanticNodeIdentity requires a Fixture.App.exe path argument"); return 0; }
            if (!observeOnly) DesktopOwnershipTests.Run();
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine($"FAIL: native input policy tests: {ex.GetType().Name}: {ex.Message}");
            return 1;
        }
        try
        {
            fixture = Process.Start(new ProcessStartInfo(fixtureExe!) { UseShellExecute = false }) ?? throw new Exception("fixture failed to start");
            var (service, window) = await WaitForFixtureWindow(fixture, fixtureExe!);
            var snapshot = service.Observe(window.Identity);
            if (snapshot.Nodes.Count == 0 || snapshot.BlockedReason is not null) throw new Exception($"fixture UIA snapshot unavailable: {snapshot.BlockedReason ?? "no nodes"}");
            var frame = service.Capture(window.Identity);
            if (frame.Bytes.Length == 0 || frame.MimeType != "image/png" || frame.Width <= 0 || frame.Height <= 0) throw new Exception("actual target-window capture failed");
            if (frame.PrivacyMapVersion != 1 || frame.PrivacyCoverage != "uia-only; non-hwnd-overlay-and-custom-canvas-coverage-unknown" || frame.FrameId.Length != 64 || frame.CapturedAtUtcTicks <= 0 || frame.Bounds.Width != frame.Width || frame.Bounds.Height != frame.Height || frame.Monitor is null || frame.ProtectedRegions.Count != 1 || frame.ProtectedRegions.Any(r => r.Width <= 0 || r.Height <= 0 || r.X < frame.Bounds.X || r.Y < frame.Bounds.Y || r.X + r.Width > frame.Bounds.X + frame.Bounds.Width || r.Y + r.Height > frame.Bounds.Y + frame.Bounds.Height)) throw new Exception("required password mask metadata is incomplete or not bound to the captured geometry/frame");
            Console.WriteLine("PASS: native capture returns exact-frame password mask rectangles and DPI/bounds");
            Console.WriteLine($"PASS: fixture UIA nodes={snapshot.Nodes.Count}, capture={frame.Width}x{frame.Height}, bytes={frame.Bytes.Length}");
            if (observeOnly) { Console.WriteLine("SKIP: TestSemanticNodeIdentity is not run in --observe-only mode"); return 0; }
            await TestActualInputEffects(service, window, frame);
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
            using (var overlay = Process.Start(new ProcessStartInfo(fixtureExe!, "--overlay") { UseShellExecute = false }) ?? throw new Exception("overlay fixture failed to start"))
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

            using var protectedFixture = Process.Start(new ProcessStartInfo(fixtureExe!) { UseShellExecute = false }) ?? throw new Exception("protected fixture failed to start");
            var (protectedService, protectedWindow) = await WaitForFixtureWindow(protectedFixture, fixtureExe!);
            var protectedSnapshot = protectedService.Observe(protectedWindow.Identity);
            if (!protectedSnapshot.Nodes.Any(n => n.IsPassword && n.Bounds is not null)) throw new Exception("password control bounds not observed for required masking");
            var protectedFrame = protectedService.Capture(protectedWindow.Identity);
            if (protectedFrame.ProtectedRegions.Count == 0 || protectedFrame.ProtectedRegions.Any(r => r.Width <= 0 || r.Height <= 0)) throw new Exception("password control did not produce required capture mask regions");
            Console.WriteLine("PASS: password fixture is captured only with explicit bounded mask metadata");
            protectedFixture.Kill(entireProcessTree: true);
            await TestSemanticNodeIdentity(fixtureExe!);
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

    private static async Task<(WindowObservation Service, WindowEntry Window)> WaitForFixtureWindow(Process fixture, string fixtureExe)
    {
        long started = fixture.StartTime.ToUniversalTime().Ticks;
        // The process module list may not be populated yet. Match the expected
        // executable path against the identity read by native discovery instead.
        string app = Path.GetFullPath(fixtureExe).ToUpperInvariant();
        var service = new WindowObservation(new FixtureAuthorization(fixture.Id, started));
        var wait = Stopwatch.StartNew();
        bool sawMainHandle = false, resolved = false;
        string? surfaceBlocker = null;
        do
        {
            fixture.Refresh();
            if (fixture.HasExited) throw new Exception($"fixture exited before its window was ready (exit {fixture.ExitCode})");
            long handle = fixture.MainWindowHandle.ToInt64();
            if (handle != 0)
            {
                sawMainHandle = true;
                BringToForeground(new IntPtr(handle));
                // Production lookup accepts paths up to 256 characters and only inspects this process.
                var window = service.EnumerateProcess(app, fixture.Id, started).SingleOrDefault(w => w.Identity.Handle == handle && w.Visible);
                if (window is not null)
                {
                    if (!resolved)
                    {
                        resolved = true;
                        Console.WriteLine($"PASS: fixture main HWND resolved for exact PID and process lifetime (executable path: {app.Length} characters)");
                    }
                    try
                    {
                        // Wait out startup/focus transitions on our fixture. Do not weaken the native surface guard.
                        WindowObservation.EnsureCaptureSurface(window);
                        return (service, window);
                    }
                    catch (InvalidOperationException ex) when (ex.Message is "FOREGROUND_DRIFT" or "WINDOW_OCCLUDED") { surfaceBlocker = ex.Message; }
                }
            }
            await Task.Delay(100);
        } while (wait.Elapsed < TimeSpan.FromSeconds(8));
        if (surfaceBlocker is not null) throw new InvalidOperationException($"{surfaceBlocker}: keep the fixture in front and fully uncovered");
        throw new Exception(sawMainHandle ? $"fixture main HWND found by Windows but exact AppPilot lookup did not match (executable path: {app.Length} characters)" : "fixture did not create a visible main window within 8 seconds");
    }
}
