using System.Buffers.Binary;
using System.Diagnostics;
using System.Text.Json;
using System.Windows.Automation;
using AppPilot.Helper;

namespace AppPilot.Observation.Tests;

/// <summary>Opt-in real-process test. This operates only on a newly launched AppPilot Fixture.App.</summary>
internal static class NativeCrashFixture
{
    private sealed record Frame(int Version, string Owner, string Session, long Generation, long Sequence = 0, string Action = "", string FrameId = "", string Tag = "", int WorkerPid = 0, string WorkerStartUtcTicks = "", int GuardianPid = 0, string GuardianStartUtcTicks = "", int GrantSequence = 0, string PayloadDigest = "", int X = 0, int Y = 0, int Width = 0, int Height = 0, uint DpiX = 0, uint DpiY = 0, string CapturedAtUtcTicks = "");
    [System.Runtime.InteropServices.DllImport("user32.dll")] private static extern bool SetForegroundWindow(IntPtr hwnd);
    [System.Runtime.InteropServices.DllImport("user32.dll")] private static extern IntPtr GetForegroundWindow();
    [System.Runtime.InteropServices.DllImport("user32.dll")] private static extern void keybd_event(byte key, byte scan, uint flags, UIntPtr extra);
    [System.Runtime.InteropServices.DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint processId);
    [System.Runtime.InteropServices.DllImport("user32.dll")] private static extern bool AttachThreadInput(uint attach, uint attachTo, bool doAttach);
    [System.Runtime.InteropServices.DllImport("kernel32.dll")] private static extern uint GetCurrentThreadId();
    [System.Runtime.InteropServices.DllImport("user32.dll")] private static extern bool ShowWindow(IntPtr hwnd, int command);
    [System.Runtime.InteropServices.DllImport("user32.dll")] private static extern bool SetWindowPos(IntPtr hwnd, IntPtr insertAfter, int x, int y, int cx, int cy, uint flags);
    [System.Runtime.InteropServices.DllImport("kernel32.dll", CharSet = System.Runtime.InteropServices.CharSet.Unicode)] private static extern int GetPackageFamilyName(IntPtr process, ref uint length, System.Text.StringBuilder? name);
    [System.Runtime.InteropServices.DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr hwnd);
    [System.Runtime.InteropServices.DllImport("user32.dll")] private static extern bool IsIconic(IntPtr hwnd);
    [System.Runtime.InteropServices.DllImport("user32.dll")] private static extern int GetWindowTextLength(IntPtr hwnd);
    [System.Runtime.InteropServices.DllImport("user32.dll")] private static extern IntPtr GetWindow(IntPtr hwnd, uint command);
    [System.Runtime.InteropServices.DllImport("dwmapi.dll")] private static extern int DwmGetWindowAttribute(IntPtr hwnd, int attribute, out int value, int size);

    private sealed class FixtureAuthorization(int pid, long start) : IObservationAuthorization, IInputAuthorization
    {
        public bool Allows(string operation, string canonicalAppId, int processId, long processStartUtcTicks) => processId == pid && processStartUtcTicks == start && operation is "enumerate" or "observe" or "capture" or "focus" or "move" or "click" or "doubleClick" or "rightClick" or "drag" or "scroll" or "type" or "chord" or "wait" or "close" or "detach";
    }

    private sealed class FirstEventBarrierPlatform(string mode) : IInputPlatform
    {
        private readonly NativeInput.WindowsInputPlatform _real = new();
        public void EnsureSafeDesktop(WindowIdentity target) => _real.EnsureSafeDesktop(target);
        public void EnsureNoUnapprovedModal(WindowIdentity target) => _real.EnsureNoUnapprovedModal(target);
        public WindowEntry? Current(WindowIdentity identity) => _real.Current(identity);
        public void EnsureInteractionSurface(WindowEntry window, InputRequest request) => _real.EnsureInteractionSurface(window, request);
        public bool Focus(long hwnd) => _real.Focus(hwnd);
        public bool Close(long hwnd) => _real.Close(hwnd);
        public void Wait(int milliseconds, CancellationToken cancellationToken) => _real.Wait(milliseconds, cancellationToken);
        private static bool IsDown(NativeInput.InputRecord record) => record.Type == 0
            ? (record.Flags & (0x0002u | 0x0008u | 0x0020u | 0x0080u)) != 0
            : (record.Flags & 0x0002u) == 0;
        private static int FirstDownCount(IReadOnlyList<NativeInput.InputRecord> records)
        {
            for (int i = 0; i < records.Count; i++) if (IsDown(records[i])) return i + 1;
            return records.Count;
        }
        private static int MidDragCount(IReadOnlyList<NativeInput.InputRecord> records)
        {
            int down = -1;
            for (int i = 0; i < records.Count; i++) if (IsDown(records[i])) { down = i; break; }
            if (down < 0) return FirstDownCount(records);
            for (int i = down + 1; i < records.Count; i++)
            {
                var r = records[i];
                if (r.Type == 0 && (r.Flags & 0x0001u) != 0 && (r.Flags & (0x0002u | 0x0004u | 0x0008u | 0x0010u | 0x0020u | 0x0040u | 0x0080u | 0x0100u)) == 0) return i + 1;
            }
            return records.Count;
        }
        public uint Send(IReadOnlyList<NativeInput.InputRecord> records)
        {
            int count = mode switch
            {
                "move-only" => Math.Min(1, records.Count),
                "mid-drag" => MidDragCount(records),
                "complete" => records.Count,
                _ => FirstDownCount(records)
            };
            // The drag sequence is move, down, move, up. Forward through the selected crash
            // point (never only the first move), then deliberately never return the accepted count.
            var prefix = records.Take(count).ToArray();
            uint accepted = _real.Send(prefix);
            if (accepted != (uint)prefix.Length)
            {
                Console.Out.WriteLine($"FIRST_NATIVE_EVENT_REJECTED accepted={accepted} expected={prefix.Length} err={System.Runtime.InteropServices.Marshal.GetLastWin32Error()}"); Console.Out.Flush();
                return accepted;
            }
            Console.Out.WriteLine("FIRST_NATIVE_EVENT_FORWARDED"); Console.Out.Flush();
            Thread.Sleep(Timeout.Infinite);
            return accepted;
        }
    }

    internal static async Task<int> RunAsync(string fixtureExe, string helperExe)
    {
        if (!OperatingSystem.IsWindows() || !Environment.Is64BitProcess) { Console.WriteLine("BLOCKED: native crash fixture requires Windows x64"); return 2; }
        if (Environment.GetEnvironmentVariable("APP_PILOT_LIVE_UI_CONSENT") != "1") { Console.WriteLine("BLOCKED: set APP_PILOT_LIVE_UI_CONSENT=1 only after consenting to visible fixture input and emergency-stop registration"); return 2; }
        DesktopOwnershipTests.Run();
        Process? fixture = null; Process? worker = null; Process? guardian = null;
        bool cleanupCertain = false;
        string stage = "start";
        try
        {
            fixture = Process.Start(new ProcessStartInfo(fixtureExe, "--no-sensitive") { UseShellExecute = false }) ?? throw new InvalidOperationException("FIXTURE_START_FAILED");
            await WaitForWindow(fixture, TimeSpan.FromSeconds(15));
            long fixtureStart = fixture.StartTime.ToUniversalTime().Ticks;
            var observation = new WindowObservation(new FixtureAuthorization(fixture.Id, fixtureStart));
            string app = Path.GetFullPath(fixture.MainModule!.FileName!).ToUpperInvariant();
            fixture.Refresh();
            var window = EnumerateFixtureWindow(observation, app, fixture.Id, fixture.MainWindowHandle.ToInt64(), fixtureStart);
            Console.WriteLine("PASS: crash fixture parent window resolved for exact PID and process lifetime");
            stage = "foreground";
            // The disposable fixture owns the screen for this test: topmost removes unrelated
            // desktop windows from the z-order above it without granting it any authority.
            SetWindowPos(new IntPtr(window.Identity.Handle), new IntPtr(-1), 0, 0, 0, 0, 0x0001 | 0x0002);
            stage = "capture";
            var frame = CaptureWithFocus(observation, window.Identity);
            stage = "button";
            var root = AutomationElement.FromHandle(new IntPtr(window.Identity.Handle));
            var button = root.FindFirst(TreeScope.Descendants, new PropertyCondition(AutomationElement.NameProperty, "Fixture button")) ?? throw new InvalidOperationException("FIXTURE_BUTTON_UNAVAILABLE");
            var buttonRect = button.Current.BoundingRectangle;
            if (buttonRect.IsEmpty) throw new InvalidOperationException("FIXTURE_BUTTON_GEOMETRY_UNAVAILABLE");

            // Two separate workers prove the modifier/key and mouse-down/drag prefix paths.
            foreach (var scenario in new[] {
                (Operation: "chord", Barrier: "first-down", OwnerPipeDeath: false),
                (Operation: "drag", Barrier: "move-only", OwnerPipeDeath: false),
                (Operation: "drag", Barrier: "first-down", OwnerPipeDeath: false),
                (Operation: "drag", Barrier: "first-down", OwnerPipeDeath: true),
                (Operation: "drag", Barrier: "mid-drag", OwnerPipeDeath: false),
                (Operation: "drag", Barrier: "complete", OwnerPipeDeath: false),
                (Operation: "chord", Barrier: "first-down", OwnerPipeDeath: true) })
            {
                string operation = scenario.Operation, barrier = scenario.Barrier;
                stage = $"scenario-{operation}-{barrier}-{(scenario.OwnerPipeDeath ? "owner-pipe-death" : "worker-kill")}-start";
                string owner = Guid.NewGuid().ToString("N").PadLeft(64, '0');
                string session = "native-crash-" + Guid.NewGuid().ToString("N");
                long generation = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
                int buttonX = (int)(buttonRect.Left + buttonRect.Width / 2), buttonY = (int)(buttonRect.Top + buttonRect.Height / 2);
                // Start the worker before the guardian handshake, then send it the fresh frame
                // only after READY/ARM. A frame captured before the handshake can exceed the
                // 5 s native input lifetime and be refused as STALE_INPUT_FRAME.
                worker = Process.Start(new ProcessStartInfo(Environment.ProcessPath!, $"--crash-worker {fixture.Id} {fixtureStart} {window.Identity.Handle} {frame.Bounds.X} {frame.Bounds.Y} {frame.Bounds.Width} {frame.Bounds.Height} {frame.Monitor!.DpiX} {frame.Monitor.DpiY} {frame.FrameId} {frame.CapturedAtUtcTicks} {operation} {buttonX} {buttonY} {barrier}") { UseShellExecute = false, RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true, CreateNoWindow = true }) ?? throw new InvalidOperationException("WORKER_START_FAILED");
                long ownerStart = Process.GetCurrentProcess().StartTime.ToUniversalTime().Ticks;
                guardian = Process.Start(new ProcessStartInfo(helperExe, "--input-guardian") { UseShellExecute = false, RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true, CreateNoWindow = true }) ?? throw new InvalidOperationException("GUARDIAN_START_FAILED");
                var control = new GuardianControl(NativeWire.Version, "arm", owner, session, generation, Environment.ProcessId, NativeWire.Decimal(ownerStart), worker.Id, NativeWire.Decimal(worker.StartTime.ToUniversalTime().Ticks));
                stage = $"scenario-{operation}-guardian-handshake";
                await NativeWire.WriteFrame(guardian.StandardInput.BaseStream, control, NativeWire.MaxGuardianFrame);
                GuardianReply ready = await ReadReply(guardian.StandardOutput.BaseStream, TimeSpan.FromSeconds(8));
                if (ready.Status != "ready" || ready.Code != "GUARDIAN_READY" || ready.Tag is null || ready.Version != NativeWire.Version || ready.Owner != owner || ready.Session != session || ready.Generation != generation || ready.GuardianPid != guardian.Id || ready.OwnerStartUtcTicks != control.OwnerStartUtcTicks || ready.WorkerStartUtcTicks != control.WorkerStartUtcTicks) throw new InvalidOperationException($"GUARDIAN_NOT_READY:{ready.Code}");
                frame = CaptureWithFocus(observation, window.Identity);
                (buttonX, buttonY) = ((int)(buttonRect.Left + buttonRect.Width / 2), (int)(buttonRect.Top + buttonRect.Height / 2));
                stage = $"scenario-{operation}-worker-initial-frame";
                await WriteFrame(worker.StandardInput.BaseStream, new Frame(1, owner, session, generation, Tag: ready.Tag, WorkerPid: worker.Id, WorkerStartUtcTicks: worker.StartTime.ToUniversalTime().Ticks.ToString(System.Globalization.CultureInfo.InvariantCulture), GuardianPid: guardian.Id, GuardianStartUtcTicks: guardian.StartTime.ToUniversalTime().Ticks.ToString(System.Globalization.CultureInfo.InvariantCulture), X: frame.Bounds.X, Y: frame.Bounds.Y, Width: frame.Bounds.Width, Height: frame.Bounds.Height, DpiX: frame.Monitor!.DpiX, DpiY: frame.Monitor.DpiY, FrameId: frame.FrameId, CapturedAtUtcTicks: frame.CapturedAtUtcTicks.ToString(System.Globalization.CultureInfo.InvariantCulture)));

                string action = operation == "chord" ? "chord" : "drag";
                string frameId = frame.FrameId;
                var fixtureRequest = operation == "chord" ? new SignedInputPayload("chord", Chord: ["CTRL", "A"]) : new SignedInputPayload("drag", buttonX, buttonY, window.Bounds.X + window.Bounds.Width - 40, window.Bounds.Y + window.Bounds.Height - 40);
                string fixturePayload = JsonSerializer.Serialize(fixtureRequest, new JsonSerializerOptions { PropertyNamingPolicy = System.Text.Json.JsonNamingPolicy.CamelCase });
                string fixtureDigest = Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(System.Text.Encoding.UTF8.GetBytes(fixturePayload))).ToLowerInvariant();
                stage = $"scenario-{operation}-guardian-arm";
                await NativeWire.WriteFrame(guardian.StandardInput.BaseStream, control with { Command = "arm-sequence", Sequence = 1, Action = action, FrameId = frameId, GrantSequence = 1, PayloadDigest = fixtureDigest }, NativeWire.MaxGuardianFrame);
                GuardianReply armed = await ReadReply(guardian.StandardOutput.BaseStream, TimeSpan.FromSeconds(3));
                if (armed.Status != "armed" || armed.Code != "INPUT_ARMED" || armed.ConsumedSequence != 1 || armed.GrantSequence != 1 || armed.Action != action || armed.FrameId != frameId || armed.PayloadDigest != fixtureDigest)
                    throw new InvalidOperationException($"GUARDIAN_ARM_REJECTED(status={armed.Status}, code={armed.Code}, sequence={armed.ConsumedSequence}, grant={armed.GrantSequence}, action={armed.Action == action}, frame={armed.FrameId == frameId}, digest={armed.PayloadDigest == fixtureDigest})");
                stage = $"scenario-{operation}-worker-arm-frame";
                await WriteFrame(worker.StandardInput.BaseStream, new Frame(1, owner, session, generation, 1, action, frameId, ready.Tag, GrantSequence: 1, PayloadDigest: fixtureDigest, X: frame.Bounds.X, Y: frame.Bounds.Y, Width: frame.Bounds.Width, Height: frame.Bounds.Height, DpiX: frame.Monitor!.DpiX, DpiY: frame.Monitor.DpiY, CapturedAtUtcTicks: frame.CapturedAtUtcTicks.ToString(System.Globalization.CultureInfo.InvariantCulture)));
                stage = $"scenario-{operation}-barrier";
                string? marker = await worker.StandardOutput.ReadLineAsync().WaitAsync(TimeSpan.FromSeconds(5));
                if (marker != "FIRST_NATIVE_EVENT_FORWARDED")
                {
                    string stderr = ""; string exit = "running"; string guardianState = guardian.HasExited ? $"exited:{guardian.ExitCode}" : "running";
                    string guardianReply = "";
                    if (!guardian.HasExited) { try { var framed = await ReadReply(guardian.StandardOutput.BaseStream, TimeSpan.FromMilliseconds(500)); guardianReply = $"{framed.Status}:{framed.Code}"; } catch { } }
                    if (worker.HasExited) { exit = worker.ExitCode.ToString(System.Globalization.CultureInfo.InvariantCulture); try { stderr = worker.StandardError.ReadToEnd(); } catch { } }
                    throw new InvalidOperationException($"WORKER_DID_NOT_FORWARD_NATIVE_EVENT(marker={marker ?? "eof"}, exit={exit}, guardian={guardianState}, guardianReply={guardianReply}, stderr={stderr[..Math.Min(160, stderr.Length)]})");
                }
                stage = $"scenario-{operation}-{barrier}-effect";
                if (barrier == "complete")
                {
                    await WaitForObservedEffect(root, operation, TimeSpan.FromSeconds(3));
                    await WaitForObservedRelease(root, operation, barrier, TimeSpan.FromSeconds(3));
                }
                else if (barrier != "move-only") await WaitForObservedEffect(root, operation, TimeSpan.FromSeconds(3));

                // Worker is intentionally blocked inside IInputPlatform.Send before returning the accepted count.
                if (scenario.OwnerPipeDeath)
                {
                    guardian.StandardInput.Close();
                    await guardian.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(5));
                    if (guardian.ExitCode != 0) throw new InvalidOperationException("OWNER_PIPE_CLEANUP_UNCERTAIN");
                    if (barrier != "move-only") await WaitForObservedRelease(root, operation, barrier, TimeSpan.FromSeconds(3));
                    await worker.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(3));
                    Console.WriteLine($"PASS: owner control-pipe EOF after {operation}/{barrier} barrier released the owned input, guardian exited certain, and blocked worker was stopped without replay");
                }
                else
                {
                    worker.Kill(entireProcessTree: false);
                    await worker.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(3));
                    GuardianReply stopped = await ReadReply(guardian.StandardOutput.BaseStream, TimeSpan.FromSeconds(5));
                    cleanupCertain = stopped.Status == "stopped" && stopped.Code == "WORKER_DIED_CLEANUP_COMPLETE" && stopped.Held == 0;
                    if (!cleanupCertain) throw new InvalidOperationException($"GUARDIAN_CLEANUP_UNCERTAIN:{stopped.Code}:held={stopped.Held}");
                    if (barrier != "move-only") await WaitForObservedRelease(root, operation, barrier, TimeSpan.FromSeconds(3));
                    await guardian.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(3));
                    if (guardian.ExitCode != 0) throw new InvalidOperationException("GUARDIAN_EXIT_UNCERTAIN");
                    Console.WriteLine($"PASS: real {operation}/{barrier} reached fixture, worker died before accepted-count return, guardian observed/released owned hold and acknowledged Held=0");
                }
                worker.Dispose(); worker = null; guardian.Dispose(); guardian = null;
            }
            stage = "global-stop";
            await TestGlobalEmergencyStop(helperExe);
            Console.WriteLine("PASS: actual worker-process termination; production guardian hooks, ledger, tagged SendInput release, global-stop registration, and cleanup acknowledgement exercised");
            return 0;
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine($"BLOCKED/FAIL: native crash fixture at [{stage}]: {ex.GetType().Name}: {ex.Message}");
            return 1;
        }
        finally
        {
            // Guardian is kept alive until it has had its bounded cleanup opportunity; only these locally created children are stopped.
            if (worker is { HasExited: false }) { try { worker.Kill(entireProcessTree: false); await worker.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(3)); } catch { } }
            if (guardian is { HasExited: false }) { try { guardian.StandardInput.Close(); await guardian.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(5)); } catch { try { guardian.Kill(entireProcessTree: false); } catch { } } }
            if (fixture is { HasExited: false }) { try { fixture.Kill(entireProcessTree: false); await fixture.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(3)); } catch { } }
            worker?.Dispose(); guardian?.Dispose(); fixture?.Dispose();
        }
    }

    private static async Task TestGlobalEmergencyStop(string helperExe)
    {
        Process? worker = null; Process? guardian = null;
        try
        {
            worker = Process.Start(new ProcessStartInfo(Environment.ProcessPath!, "--guardian-idle-worker") { UseShellExecute = false, CreateNoWindow = true }) ?? throw new InvalidOperationException("IDLE_WORKER_START_FAILED");
            string owner = Guid.NewGuid().ToString("N").PadLeft(64, '0'), session = "hotkey-" + Guid.NewGuid().ToString("N");
            long generation = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(), ownerStart = Process.GetCurrentProcess().StartTime.ToUniversalTime().Ticks;
            guardian = Process.Start(new ProcessStartInfo(helperExe, "--input-guardian") { UseShellExecute = false, RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true, CreateNoWindow = true }) ?? throw new InvalidOperationException("HOTKEY_GUARDIAN_START_FAILED");
            var control = new GuardianControl(NativeWire.Version, "arm", owner, session, generation, Environment.ProcessId, NativeWire.Decimal(ownerStart), worker.Id, NativeWire.Decimal(worker.StartTime.ToUniversalTime().Ticks));
            await NativeWire.WriteFrame(guardian.StandardInput.BaseStream, control, NativeWire.MaxGuardianFrame);
            GuardianReply ready = await ReadReply(guardian.StandardOutput.BaseStream, TimeSpan.FromSeconds(8));
            if (ready.Code != "GUARDIAN_READY") throw new InvalidOperationException("HOTKEY_GUARDIAN_NOT_READY:" + ready.Code);
            // This is deliberately an opt-in synthetic global hotkey in the test desktop. The
            // keyboard hook may conservatively classify injected test keystrokes as foreign;
            // either the registered emergency hotkey or takeover must stop the owned idle worker.
            keybd_event(0x11, 0, 0, UIntPtr.Zero); keybd_event(0x12, 0, 0, UIntPtr.Zero); keybd_event(0x13, 0, 0, UIntPtr.Zero);
            keybd_event(0x13, 0, 2, UIntPtr.Zero); keybd_event(0x12, 0, 2, UIntPtr.Zero); keybd_event(0x11, 0, 2, UIntPtr.Zero);
            GuardianReply stopped = await ReadReply(guardian.StandardOutput.BaseStream, TimeSpan.FromSeconds(8));
            if (stopped.Status != "stopped" || !(stopped.Code.StartsWith("EMERGENCY_STOP_", StringComparison.Ordinal) || stopped.Code.StartsWith("USER_TAKEOVER_", StringComparison.Ordinal)) || stopped.Held != 0)
                throw new InvalidOperationException("GLOBAL_STOP_DID_NOT_DISARM_IDLE_WORKER:" + stopped.Code);
            await guardian.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(5));
            await worker.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(5));
            Console.WriteLine($"PASS: global Ctrl+Alt+Pause/takeover stopped idle owned worker; guardian reported {stopped.Code}, Held=0 (uncertain status is preserved if injected-event provenance conflicts)");
        }
        finally
        {
            if (guardian is { HasExited: false }) { try { guardian.StandardInput.Close(); await guardian.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(5)); } catch { try { guardian.Kill(entireProcessTree: false); } catch { } } }
            if (worker is { HasExited: false }) { try { worker.Kill(entireProcessTree: false); await worker.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(3)); } catch { } }
            guardian?.Dispose(); worker?.Dispose();
        }
    }

    internal static int RunIdleWorker() { Thread.Sleep(Timeout.Infinite); return 0; }

    internal static int RunWorker(string[] a)
    {
        try
        {
            int pid = int.Parse(a[1]); long start = long.Parse(a[2]); long hwnd = long.Parse(a[3]);
            string app = Path.GetFullPath(Process.GetProcessById(pid).MainModule!.FileName!).ToUpperInvariant();
            var observer = new WindowObservation(new FixtureAuthorization(pid, start));
            var identity = EnumerateFixtureWindow(observer, app, pid, hwnd, start).Identity;
            var target = new InputFrame(identity, new PhysicalRect(int.Parse(a[4]), int.Parse(a[5]), int.Parse(a[6]), int.Parse(a[7])), uint.Parse(a[8]), uint.Parse(a[9]), a[10], long.Parse(a[11]));
            using var control = Console.OpenStandardInput();
            var ready = ReadControlFrame(control);
            using var binding = new PrivateGuardianBinding(ready.Owner, ready.Session, ready.Generation, ready.Tag, ready.WorkerPid, ready.WorkerStartUtcTicks, ready.GuardianPid, ready.GuardianStartUtcTicks);
            var armed = ReadControlFrame(control);
            if (!binding.Stage(armed.Owner, armed.Session, armed.Generation, armed.Sequence, armed.GrantSequence, armed.Action, armed.FrameId, armed.PayloadDigest, armed.Tag)) throw new InvalidOperationException("GUARDIAN_ARM_BINDING_REJECTED");
            // Prefer the fresh post-handshake frame the owner sends with the arm; the spawn-time
            // args remain a fallback for a fixed fixture flow.
            var frame = armed.Width > 0 && armed.Height > 0 && armed.FrameId.Length > 0
                ? new InputFrame(identity, new PhysicalRect(armed.X, armed.Y, armed.Width, armed.Height), armed.DpiX, armed.DpiY, armed.FrameId, long.Parse(armed.CapturedAtUtcTicks, System.Globalization.CultureInfo.InvariantCulture))
                : target;
            InputRequest request = a[12] == "chord" ? new("chord", frame, Chord: ["CTRL", "A"]) : new("drag", frame, int.Parse(a[13]), int.Parse(a[14]), frame.Bounds.X + frame.Bounds.Width - 40, frame.Bounds.Y + frame.Bounds.Height - 40);
            ForceForeground(new IntPtr(hwnd));
            string barrier = a.Length > 15 ? a[15] : "first-down";
            var dispatch = DispatchSignedInput(request, binding, new FirstEventBarrierPlatform(barrier));
            Console.Out.WriteLine($"WORKER_DISPATCH_RETURNED:{dispatch.Delivery}:{dispatch.Code}"); Console.Out.Flush();
            return 3; // Reaching this means the barrier unexpectedly returned.
        }
        catch { return 4; }
    }

    private static InputResult DispatchSignedInput(InputRequest request, PrivateGuardianBinding guardian, IInputPlatform platform)
    {
        byte[] key = System.Security.Cryptography.RandomNumberGenerator.GetBytes(32);
        long now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        var options = new JsonSerializerOptions { PropertyNamingPolicy = System.Text.Json.JsonNamingPolicy.CamelCase };
        string payload = JsonSerializer.Serialize(new SignedInputPayload(request.Operation, request.X, request.Y, request.EndX, request.EndY, request.Amount, request.Text, request.Chord, request.WaitMs), options);
        string digest = Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(System.Text.Encoding.UTF8.GetBytes(payload))).ToLowerInvariant();
        var target = request.Frame.Target;
        var wire = new AuthenticatedGrantVerifier.GrantWire(2, "crash-fixture-session", "crash-fixture-task", "crash-fixture-attempt", "crash-fixture-env", "crash-fixture-generation", Environment.ProcessId,
            System.Diagnostics.Process.GetCurrentProcess().StartTime.ToUniversalTime().Ticks.ToString(System.Globalization.CultureInfo.InvariantCulture), target.App.CanonicalId, target.ProcessId, target.ProcessStartUtcTicks.ToString(System.Globalization.CultureInfo.InvariantCulture), "fixture-provider", "fixture-model", "input", request.Frame.FrameId,
            Nonce: Guid.NewGuid().ToString("N"), Sequence: 1, IssuedAtMs: now, ExpiresAtMs: now + 5000,
            Purpose: "input", WindowHandle: NativeWire.Handle(target.Handle), FrameId: request.Frame.FrameId, X: request.Frame.Bounds.X, Y: request.Frame.Bounds.Y,
            Width: request.Frame.Bounds.Width, Height: request.Frame.Bounds.Height, DpiX: request.Frame.DpiX, DpiY: request.Frame.DpiY,
            CapturedAtUtcTicks: NativeWire.Decimal(request.Frame.CapturedAtUtcTicks), Payload: payload, PayloadDigest: digest);
        var binding = wire with { App = "init", ProcessId = 1, ProcessStartUtcTicks = "1", Provider = "provider", Model = "model", Operation = "capture", Frame = "init", Nonce = new string('0', 32), Sequence = 1, IssuedAtMs = 1, ExpiresAtMs = 2 };
        using var verifier = new AuthenticatedGrantVerifier(key, binding);
        string signature = Convert.ToHexString(System.Security.Cryptography.HMACSHA256.HashData(key, AuthenticatedGrantVerifier.Canonical(wire))).ToLowerInvariant();
        System.Security.Cryptography.CryptographicOperations.ZeroMemory(key);
        if (!verifier.Accept(wire, signature)) throw new InvalidOperationException("SIGNED_FIXTURE_INPUT_REJECTED");
        // This harness signs its own frame without running helper discovery; register the exact
        // frame so the production input ledger check still proves the frame was captured.
        AuthenticatedObservationDispatcher.RegisterInputFrameForTests(verifier, wire, now);
        return AuthenticatedInputDispatcher.Dispatch(verifier, wire, guardian, platform);
    }

    private static async Task WaitForWindow(Process p, TimeSpan timeout)
    {
        var deadline = Stopwatch.StartNew();
        while (deadline.Elapsed < timeout) { p.Refresh(); if (p.HasExited) throw new InvalidOperationException("FIXTURE_EXITED_EARLY"); if (p.MainWindowHandle != IntPtr.Zero) return; await Task.Delay(100); }
        throw new TimeoutException("FIXTURE_WINDOW_NOT_READY");
    }

    /// <summary>
    /// A background task process is subject to the foreground lock, so a bare
    /// SetForegroundWindow is best-effort. Attach to the current foreground thread for the
    /// duration of the bounded focus attempt, then detach.
    /// </summary>
    private static bool ForceForeground(IntPtr hwnd)
    {
        var foreground = GetForegroundWindow();
        uint foregroundThread = foreground == IntPtr.Zero ? 0 : GetWindowThreadProcessId(foreground, out _);
        uint currentThread = GetCurrentThreadId();
        bool attached = foregroundThread != 0 && foregroundThread != currentThread && AttachThreadInput(currentThread, foregroundThread, true);
        try
        {
            ShowWindow(hwnd, 9);
            return SetForegroundWindow(hwnd) && GetForegroundWindow() == hwnd;
        }
        finally { if (attached) AttachThreadInput(currentThread, foregroundThread, false); }
    }

    /// <summary>Capture requires both foreground and a clear z-order; retry the bounded focus
    /// attempt instead of failing on a transient focus change from another desktop window.</summary>
    private static CapturedFrame CaptureWithFocus(WindowObservation observation, WindowIdentity window)
    {
        var deadline = Stopwatch.StartNew();
        while (deadline.Elapsed < TimeSpan.FromSeconds(20))
        {
            ForceForeground(new IntPtr(window.Handle));
            try { return observation.Capture(window); }
            catch (InvalidOperationException ex) when (ex.Message is "FOREGROUND_DRIFT" or "WINDOW_OCCLUDED") { Thread.Sleep(100); }
        }
        throw new InvalidOperationException("CAPTURE_SURFACE_NOT_STABLE");
    }

    /// <summary>
    /// A main handle can exist before the window is eligible for exact native discovery
    /// (visible, titled, unminimised, uncloaked, bounded geometry). Retry the same exact
    /// filter instead of accepting a nearby window or failing on the first race.
    /// </summary>
    private static WindowEntry EnumerateFixtureWindow(WindowObservation observation, string app, int processId, long handle, long start)
    {
        var deadline = Stopwatch.StartNew();
        int lastCount = 0; string lastError = "";
        while (deadline.Elapsed < TimeSpan.FromSeconds(8))
        {
            WindowEntry[] all;
            try { all = observation.EnumerateProcess(app, processId, start).ToArray(); lastCount = all.Length; }
            catch (InvalidOperationException ex) { lastError = ex.Message; Thread.Sleep(100); continue; }
            var matches = all.Where(w => w.Identity.ProcessId == processId && (handle == 0 || w.Identity.Handle == handle)).ToArray();
            if (matches.Length == 1) return matches[0];
            if (matches.Length > 1) throw new InvalidOperationException("FIXTURE_WINDOW_AMBIGUOUS");
            Thread.Sleep(100);
        }
        long liveStart = 0; string liveApp = ""; string package = "unavailable";
        try {
            using var live = Process.GetProcessById(processId);
            liveStart = live.StartTime.ToUniversalTime().Ticks;
            liveApp = Path.GetFullPath(live.MainModule!.FileName!).ToUpperInvariant();
            uint length = 0;
            int rc = GetPackageFamilyName(live.Handle, ref length, null);
            package = rc == 15700 ? "none" : $"rc={rc},length={length}";
        } catch { }
        string surface = "unavailable";
        try {
            var hwnd = new IntPtr(handle);
            int cloaked = 0; int cloakedRc = DwmGetWindowAttribute(hwnd, 14, out cloaked, sizeof(int));
            surface = $"visible={IsWindowVisible(hwnd)},iconic={IsIconic(hwnd)},title={GetWindowTextLength(hwnd)},owner={GetWindow(hwnd, 4) != IntPtr.Zero},cloaked={cloakedRc}:{cloaked}";
        } catch { }
        throw new InvalidOperationException($"FIXTURE_WINDOW_NOT_ENUMERABLE(pid={processId}, handle={handle}, enumerated={lastCount}, start={(start == liveStart ? "same" : $"expected={start},live={liveStart}")}, app={(string.Equals(app, liveApp, StringComparison.OrdinalIgnoreCase) ? "same" : "different")}, package={package}, surface=[{surface}]{(lastError.Length > 0 ? $", error={lastError}" : "")})");
    }
    private static async Task WaitForObservedRelease(AutomationElement root, string operation, string barrier, TimeSpan timeout)
    {
        var deadline = Stopwatch.StartNew();
        while (deadline.Elapsed < timeout)
        {
            try
            {
                string? text = root.FindFirst(TreeScope.Descendants, new PropertyCondition(AutomationElement.AutomationIdProperty, "fixture-effects"))?.Current.Name;
                if (operation == "chord")
                {
                    if (text is not null && text.Contains("observed-keyup=Control", StringComparison.Ordinal)) return;
                }
                else if (text is not null && text.Contains("observed-mouseup", StringComparison.Ordinal))
                {
                    // A mid-drag release after the moved prefix must complete the drag; an early
                    // release at the source control must remain an honest no-drag state.
                    if (barrier is not ("mid-drag" or "complete") || text.Contains("drag=done", StringComparison.Ordinal)) return;
                }
            }
            catch { }
            await Task.Delay(50);
        }
        throw new TimeoutException($"FIXTURE_DID_NOT_OBSERVE_GUARDIAN_RELEASE({operation}/{barrier})");
    }
    private static async Task WaitForObservedEffect(AutomationElement root, string operation, TimeSpan timeout)
    {
        var deadline = Stopwatch.StartNew();
        while (deadline.Elapsed < timeout)
        {
            try
            {
                string? text = root.FindFirst(TreeScope.Descendants, new PropertyCondition(AutomationElement.AutomationIdProperty, "fixture-effects"))?.Current.Name;
                if (text is not null && (operation == "chord" ? text.Contains("observed-keydown=Control", StringComparison.Ordinal) : text.Contains("observed-mousedown", StringComparison.Ordinal))) return;
            }
            catch { }
            await Task.Delay(50);
        }
        throw new TimeoutException($"FIXTURE_DID_NOT_OBSERVE_{operation.ToUpperInvariant()}_DOWN");
    }
    private static Frame ReadControlFrame(Stream stream)
    {
        Span<byte> header = stackalloc byte[4]; stream.ReadExactly(header);
        uint length = BinaryPrimitives.ReadUInt32BigEndian(header);
        if (length is 0 or > 4096) throw new InvalidDataException("WORKER_CONTROL_FRAME_LIMIT");
        byte[] body = new byte[length]; stream.ReadExactly(body);
        return JsonSerializer.Deserialize<Frame>(body) ?? throw new InvalidDataException("WORKER_CONTROL_FRAME_INVALID");
    }
    private static async Task WriteFrame(Stream stream, object value)
    {
        byte[] body = JsonSerializer.SerializeToUtf8Bytes(value); byte[] header = new byte[4]; BinaryPrimitives.WriteUInt32BigEndian(header, (uint)body.Length);
        await stream.WriteAsync(header); await stream.WriteAsync(body); await stream.FlushAsync();
    }
    private static async Task<GuardianReply> ReadReply(Stream stream, TimeSpan timeout)
    {
        using var deadline = new CancellationTokenSource(timeout);
        var body = await NativeWire.ReadFrame(stream, NativeWire.MaxGuardianFrame, deadline.Token) ?? throw new EndOfStreamException();
        return NativeWire.Read<GuardianReply>(body);
    }
}
