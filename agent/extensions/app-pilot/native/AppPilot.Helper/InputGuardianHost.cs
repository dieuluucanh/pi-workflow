using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Security.Cryptography;

namespace AppPilot.Helper;

/// <summary>
/// Separate-process, fail-closed owner of tagged SendInput observations. The worker receives
/// the private tag over this pipe only after hooks and baseline checks succeed. Windows does
/// not expose an unforgeable injector PID in low-level hook events; the private tag and worker
/// lifetime binding are therefore a bounded ownership signal, not a universal key-ownership proof.
/// </summary>
internal static class InputGuardianHost
{
    private const int MaxHeld = 16;

    internal static async Task<int> RunAsync()
    {
        using var self = Process.GetCurrentProcess();
        return await new GuardianDispatcher(self.Id, NativeWire.Decimal(self.StartTime.ToUniversalTime().Ticks), async hello => await Guardian.StartAsync(hello))
            .RunAsync(Console.OpenStandardInput(), Console.OpenStandardOutput());
    }

    private sealed class Guardian : IGuardianBackend
    {
        public GuardianControl Identity { get; }
        private readonly long _ownerStart, _workerStart;
        private readonly Process _owner;
        private readonly ulong _tag;
        private readonly Thread _hookThread;
        private readonly ManualResetEventSlim _installed = new(false);
        private readonly ManualResetEventSlim _cleanupComplete = new(false);
        private readonly TaskCompletionSource _workerDied = new(TaskCreationOptions.RunContinuationsAsynchronously);
        private readonly TaskCompletionSource _takeoverOrContextLost = new(TaskCreationOptions.RunContinuationsAsynchronously);
        private readonly object _gate = new();
        private readonly GuardianLedger _ledger = new(MaxHeld);
        private readonly DesktopOwnershipLease _desktopLease;
        private readonly GuardianDesktopUi _desktopUi;
        private IntPtr _keyboard, _mouse;
        private HookProc? _keyboardProc, _mouseProc;
        private volatile bool _stopping;
        private int _cleanupStarted;
        private long _lastSequence, _armedUntilUtcTicks;
        private uint _hookThreadId;
        private volatile bool _conflict;
        private volatile bool _ready;
        private volatile bool _shieldArmed;
        private long _shieldHwnd;
        private int _shieldPid;
        private volatile bool _cleanupReleaseMode;
        private readonly Process _worker;

        private Guardian(GuardianControl identity, Process owner, Process worker)
        {
            Identity = identity; _owner = owner; _worker = worker;
            _ownerStart = owner.StartTime.ToUniversalTime().Ticks; _workerStart = worker.StartTime.ToUniversalTime().Ticks;
            _desktopLease = DesktopOwnershipLease.Acquire();
            try { _desktopUi = GuardianDesktopUi.Start(); }
            catch { _desktopLease.Dispose(); throw; }
            _tag = BitConverter.ToUInt64(RandomNumberGenerator.GetBytes(8));
            if (_tag == 0) _tag = 1;
            _hookThread = new Thread(HookLoop) { IsBackground = true, Name = "AppPilot input guardian hooks" };
        }
        public string Tag => _tag.ToString("x16");
        public int HeldCount { get { lock (_gate) return _ledger.HeldCount; } }
        public bool Certain { get { lock (_gate) return _cleanupComplete.IsSet && !_conflict && _ledger.HeldCount == 0; } }
        public Task WorkerDied => _workerDied.Task;
        public Task EmergencyStop => _desktopUi.StopRequested;
        public Task TakeoverOrContextLost => _takeoverOrContextLost.Task;
        public bool ArmShield(string windowHandle, int processId, string processStartUtcTicks)
        {
            lock (_gate)
            {
                if (!_ready || _stopping || Volatile.Read(ref _cleanupStarted) != 0 || _conflict) return false;
                if (!ulong.TryParse(windowHandle, out var parsed) || parsed == 0 || parsed > long.MaxValue || processId <= 0 || !NativeWire.Tick(processStartUtcTicks, out _)) return false;
                var hwnd = new IntPtr((long)parsed);
                if (!IsWindow(hwnd)) return false;
                GetWindowThreadProcessId(hwnd, out uint pid);
                if (pid != processId) return false;
                try { CheckActiveDesktop(); } catch { return false; }
                _shieldHwnd = (long)parsed; _shieldPid = processId; _shieldArmed = true;
                return true;
            }
        }
        public void DisarmShield() { _shieldArmed = false; }
        public bool IsOwnerAndWorkerCurrent()
        {
            try { return !_owner.HasExited && _owner.StartTime.ToUniversalTime().Ticks == _ownerStart && !_worker.HasExited && _worker.StartTime.ToUniversalTime().Ticks == _workerStart; }
            catch { return false; }
        }
        public bool ArmSequence(long sequence, string action, string frameId, long grantSequence, string payloadDigest)
        {
            lock (_gate)
            {
                if (!_ready || _stopping || Volatile.Read(ref _cleanupStarted) != 0 || _conflict || sequence != _lastSequence + 1 || sequence < 1 || grantSequence < 1 || !System.Text.RegularExpressions.Regex.IsMatch(payloadDigest, "^[a-f0-9]{64}$") || !GuardianControl.RequiresGuardianArm(action) || string.IsNullOrWhiteSpace(frameId) || frameId.Length > 256) return false;
                if (!IsOwnerAndWorkerCurrent()) return false;
                _lastSequence = sequence;
                _armedUntilUtcTicks = DateTime.UtcNow.AddSeconds(1).Ticks;
                return true;
            }
        }

        internal static async Task<Guardian> StartAsync(GuardianControl c)
        {
            Process owner = Process.GetProcessById(c.OwnerPid), worker = Process.GetProcessById(c.WorkerPid);
            if (owner.HasExited) throw new InvalidOperationException("GUARDIAN_IDENTITY_OWNER_EXITED");
            if (worker.HasExited) throw new InvalidOperationException("GUARDIAN_IDENTITY_WORKER_EXITED");
            int guardianSession = Process.GetCurrentProcess().SessionId;
            if (worker.SessionId != guardianSession) throw new InvalidOperationException("GUARDIAN_IDENTITY_WORKER_SESSION");
            if (owner.SessionId != guardianSession) throw new InvalidOperationException("GUARDIAN_IDENTITY_OWNER_SESSION");
            long workerStart = worker.StartTime.ToUniversalTime().Ticks, ownerStart = owner.StartTime.ToUniversalTime().Ticks;
            if (c.WorkerStartUtcTicks != NativeWire.Decimal(workerStart)) throw new InvalidOperationException("GUARDIAN_IDENTITY_WORKER_START");
            if (c.OwnerStartUtcTicks != "0" && c.OwnerStartUtcTicks != NativeWire.Decimal(ownerStart)) throw new InvalidOperationException("GUARDIAN_IDENTITY_OWNER_START");
            c = c with { OwnerStartUtcTicks = NativeWire.Decimal(ownerStart) };
            WindowObservation.EnsureSafeContext(new WindowIdentity(worker.Id, workerStart, 0, new AppIdentity("win32", "GUARDIAN_WORKER", null, null)));
            var guardian = new Guardian(c, owner, worker);
            try
            {
                guardian.CheckDesktopAndBaseline();
                guardian._hookThread.SetApartmentState(ApartmentState.MTA);
                guardian._hookThread.Start();
                if (!guardian._installed.Wait(TimeSpan.FromSeconds(3)) || !guardian._ready || !guardian.IsOwnerAndWorkerCurrent())
                    throw new InvalidOperationException("GUARDIAN_HOOK_START_FAILED");
                _ = guardian.MonitorWorkerAsync();
                await Task.CompletedTask;
                return guardian;
            }
            catch { guardian.Dispose(); throw; }
        }

        private void CheckDesktopAndBaseline()
        {
            CheckActiveDesktop();
            // A held key is usually transient (the human is still releasing it, or a previous
            // injected chord is unwinding). Wait a bounded five seconds, then name the exact
            // held codes instead of failing blind.
            int[] down;
            var deadline = DateTime.UtcNow.AddSeconds(5);
            while (true)
            {
                down = InputBaseline.DownCodes(GetAsyncKeyState);
                if (InputBaseline.Conflict(down) is null) break;
                if (DateTime.UtcNow >= deadline) throw new InvalidOperationException("BASELINE_INPUT_CONFLICT_" + string.Join("_", down.Take(6).Select(vk => vk.ToString("X2"))));
                Thread.Sleep(50);
            }
            _ledger.SetBaseline([]);
        }

        private static void CheckActiveDesktop()
        {
            IntPtr desktop = OpenInputDesktop(0, false, 1);
            if (desktop == IntPtr.Zero) throw new InvalidOperationException("INPUT_DESKTOP_UNAVAILABLE");
            try
            {
                var name = new System.Text.StringBuilder(128);
                if (!GetUserObjectInformation(desktop, 2, name, 256, out _) || name.ToString() != "Default") throw new InvalidOperationException("SECURE_DESKTOP_OR_UNVERIFIABLE");
            }
            finally { CloseDesktop(desktop); }
            if (!SessionIsConnected(System.Diagnostics.Process.GetCurrentProcess().SessionId)) throw new InvalidOperationException("SESSION_DISCONNECTED");
        }

        private void HookLoop()
        {
            try
            {
                _hookThreadId = GetCurrentThreadId();
                _keyboardProc = Keyboard;
                _mouseProc = Mouse;
                IntPtr module = GetModuleHandle(null);
                _keyboard = SetWindowsHookEx(13, _keyboardProc, module, 0);
                _mouse = SetWindowsHookEx(14, _mouseProc, module, 0);
                _ready = _keyboard != IntPtr.Zero && _mouse != IntPtr.Zero;
                if (!_ready) { _installed.Set(); return; }
                _installed.Set();
                while (!_stopping && GetMessage(out var message, IntPtr.Zero, 0, 0) > 0) { TranslateMessage(ref message); DispatchMessage(ref message); }
            }
            catch { _ready = false; _installed.Set(); }
            finally
            {
                if (_keyboard != IntPtr.Zero) UnhookWindowsHookEx(_keyboard);
                if (_mouse != IntPtr.Zero) UnhookWindowsHookEx(_mouse);
                _keyboard = _mouse = IntPtr.Zero;
            }
        }

        private IntPtr Keyboard(int code, IntPtr wParam, IntPtr lParam)
        {
            if (code >= 0)
            {
                var e = Marshal.PtrToStructure<KbdHook>(lParam);
                int vk = (int)e.Vk;
                bool down = wParam == (IntPtr)0x100 || wParam == (IntPtr)0x104;
                bool up = wParam == (IntPtr)0x101 || wParam == (IntPtr)0x105;
                if (Observe(vk, down, up, (e.Flags & 0x10) != 0, e.Extra == _tag, true, 0, 0)) return (IntPtr)1;
            }
            return CallNextHookEx(_keyboard, code, wParam, lParam);
        }
        private IntPtr Mouse(int code, IntPtr wParam, IntPtr lParam)
        {
            if (code >= 0)
            {
                var e = Marshal.PtrToStructure<MouseHook>(lParam);
                var route = GuardianInputCodes.MapMouseMessage(wParam.ToInt32(), unchecked((int)e.MouseData));
                if (route.Code > 0 && Observe(route.Code, route.Down, route.Up, (e.Flags & 1) != 0, e.Extra == _tag, false, e.Point.X, e.Point.Y)) return (IntPtr)1;
            }
            return CallNextHookEx(_mouse, code, wParam, lParam);
        }
        private bool Observe(int code, bool down, bool up, bool injected, bool ours, bool keyboard, int x, int y)
        {
            if (_stopping) return false;
            bool own = injected && ours;
            if (_shieldArmed && !own)
            {
                bool target = keyboard ? KeyboardTargetsShield(code) : MouseTargetsShield(x, y);
                switch (GuardianShieldPolicy.Evaluate(_shieldArmed, own, injected, target))
                {
                    case ShieldAction.Suppress: return true;
                    // Physical input outside the target passes and is not a takeover while shielded.
                    case ShieldAction.PassThrough: return false;
                }
            }
            lock (_gate)
            {
                // A late event from our own injection after the short arm window is a
                // retryable refusal, not a takeover: do not tear the guardian down.
                if (GuardianInputCodes.IsLateOwnEvent(injected, ours, _cleanupReleaseMode, _armedUntilUtcTicks, DateTime.UtcNow.Ticks)) return false;
                if (_ledger.Observe(code, down, up, injected, ours)) { _conflict = true; _takeoverOrContextLost.TrySetResult(); }
            }
            return false;
        }
        private bool KeyboardTargetsShield(int vk)
        {
            // Never swallow the emergency release or focus-switch keys.
            bool ctrlDown = (GetAsyncKeyState(0x11) & 0x8000) != 0;
            bool altDown = (GetAsyncKeyState(0x12) & 0x8000) != 0;
            if (GuardianShieldPolicy.IsShieldBypassKey(vk, ctrlDown, altDown)) return false;
            return GetForegroundWindow() == new IntPtr(_shieldHwnd);
        }
        private bool MouseTargetsShield(int x, int y)
        {
            var hit = WindowFromPoint(new POINT { X = x, Y = y });
            if (hit == IntPtr.Zero) return false;
            GetWindowThreadProcessId(hit, out uint pid);
            return pid == _shieldPid;
        }
        private async Task MonitorWorkerAsync()
        {
            try
            {
                while (!_stopping)
                {
                    await Task.Delay(100);
                    if (!IsOwnerAndWorkerCurrent()) { StopOwnedWorker(); Cleanup(); _workerDied.TrySetResult(); return; }
                    try { CheckActiveDesktop(); } catch { _conflict = true; _takeoverOrContextLost.TrySetResult(); return; }
                    if (_shieldArmed && (!IsWindow(new IntPtr(_shieldHwnd)) || (GetWindowThreadProcessId(new IntPtr(_shieldHwnd), out uint shieldPid) == 0) || shieldPid != _shieldPid)) { _conflict = true; _takeoverOrContextLost.TrySetResult(); return; }
                }
            }
            catch { StopOwnedWorker(); Cleanup(); _workerDied.TrySetResult(); }
        }
        public void StopOwnedWorker()
        {
            try
            {
                if (_worker.HasExited) return;
                if (_worker.StartTime.ToUniversalTime().Ticks != _workerStart) { _conflict = true; return; }
                _worker.Kill(entireProcessTree: false);
                if (!_worker.WaitForExit(500)) _conflict = true;
            }
            catch { if (!WorkerExitProved()) _conflict = true; }
        }
        private bool WorkerExitProved()
        {
            try { return _worker.HasExited; } catch { return false; }
        }

        public void Cleanup()
        {
            if (Interlocked.Exchange(ref _cleanupStarted, 1) != 0)
            {
                if (!_cleanupComplete.Wait(TimeSpan.FromSeconds(3))) _conflict = true;
                return;
            }
            try
            {
                _cleanupReleaseMode = true;
                int[] release;
                lock (_gate) release = _ledger.ReleaseSnapshot();
                foreach (int code in release)
                    if (!SendTagged(code)) _conflict = true;
                var deadline = Stopwatch.StartNew();
                while (HeldCount != 0 && deadline.Elapsed < TimeSpan.FromMilliseconds(500)) Thread.Sleep(10);
                if (HeldCount != 0) _conflict = true;
                _shieldArmed = false;
                _stopping = true;
                try { if (_hookThreadId != 0) PostThreadMessage(_hookThreadId, 0x0012, IntPtr.Zero, IntPtr.Zero); } catch { }
                if (_hookThread.IsAlive && !_hookThread.Join(TimeSpan.FromSeconds(2))) _conflict = true;
            }
            catch { _conflict = true; throw; }
            finally { _cleanupComplete.Set(); }
        }
        private bool SendTagged(int code)
        {
            INPUT input = code switch
            {
                0x101 => new INPUT { Type = 0, Data = new InputUnion { Mouse = new MOUSEINPUT { Flags = 0x0004, Extra = (UIntPtr)_tag } } },
                0x102 => new INPUT { Type = 0, Data = new InputUnion { Mouse = new MOUSEINPUT { Flags = 0x0010, Extra = (UIntPtr)_tag } } },
                0x104 => new INPUT { Type = 0, Data = new InputUnion { Mouse = new MOUSEINPUT { Flags = 0x0040, Extra = (UIntPtr)_tag } } },
                0x105 => new INPUT { Type = 0, Data = new InputUnion { Mouse = new MOUSEINPUT { Data = 0x0001, Flags = 0x0100, Extra = (UIntPtr)_tag } } },
                0x106 => new INPUT { Type = 0, Data = new InputUnion { Mouse = new MOUSEINPUT { Data = 0x0002, Flags = 0x0100, Extra = (UIntPtr)_tag } } },
                _ => new INPUT { Type = 1, Data = new InputUnion { Key = new KEYBDINPUT { Vk = checked((ushort)code), Scan = 0, Flags = 2, Extra = (UIntPtr)_tag } } }
            };
            return SendInput(1, [input], Marshal.SizeOf<INPUT>()) == 1;
        }
        public void Dispose() { Cleanup(); _desktopUi.Dispose(); _desktopLease.Dispose(); _installed.Dispose(); _cleanupComplete.Dispose(); _owner.Dispose(); _worker.Dispose(); }

        private delegate IntPtr HookProc(int code, IntPtr wParam, IntPtr lParam);
        [StructLayout(LayoutKind.Sequential)] private struct KbdHook { public uint Vk, Scan, Flags, Time; public ulong Extra; }
        [StructLayout(LayoutKind.Sequential)] private struct MouseHook { public POINT Point; public uint MouseData, Flags, Time; public ulong Extra; }
        [StructLayout(LayoutKind.Sequential)] private struct POINT { public int X, Y; }
        [StructLayout(LayoutKind.Sequential)] private struct MSG { public IntPtr Hwnd; public uint Message; public UIntPtr WParam; public IntPtr LParam; public uint Time; public POINT Point; }
        [StructLayout(LayoutKind.Sequential)] private struct INPUT { public uint Type; public InputUnion Data; }
        [StructLayout(LayoutKind.Explicit)] private struct InputUnion { [FieldOffset(0)] public MOUSEINPUT Mouse; [FieldOffset(0)] public KEYBDINPUT Key; }
        [StructLayout(LayoutKind.Sequential)] private struct MOUSEINPUT { public int X, Y; public uint Data, Flags, Time; public UIntPtr Extra; }
        [StructLayout(LayoutKind.Sequential)] private struct KEYBDINPUT { public ushort Vk, Scan; public uint Flags, Time; public UIntPtr Extra; }
        [DllImport("user32.dll", SetLastError = true)] private static extern IntPtr SetWindowsHookEx(int id, HookProc callback, IntPtr module, uint threadId);
        [DllImport("user32.dll")] private static extern bool UnhookWindowsHookEx(IntPtr hook);
        [DllImport("user32.dll")] private static extern IntPtr CallNextHookEx(IntPtr hook, int code, IntPtr wParam, IntPtr lParam);
        [DllImport("user32.dll")] private static extern IntPtr GetForegroundWindow();
        [DllImport("user32.dll")] private static extern IntPtr WindowFromPoint(POINT point);
        [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint processId);
        [DllImport("user32.dll")] private static extern bool IsWindow(IntPtr hwnd);
        [DllImport("user32.dll")] private static extern int GetMessage(out MSG message, IntPtr hwnd, uint min, uint max);
        [DllImport("user32.dll")] private static extern bool TranslateMessage(ref MSG message);
        [DllImport("user32.dll")] private static extern IntPtr DispatchMessage(ref MSG message);
        [DllImport("user32.dll")] private static extern bool PostThreadMessage(uint thread, uint msg, IntPtr w, IntPtr l);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] private static extern IntPtr GetModuleHandle(string? name);
        [DllImport("kernel32.dll")] private static extern uint GetCurrentThreadId();
        [DllImport("user32.dll")] private static extern short GetAsyncKeyState(int key);
        [DllImport("user32.dll", SetLastError = true)] private static extern uint SendInput(uint count, INPUT[] inputs, int size);
        [DllImport("user32.dll")] private static extern IntPtr OpenInputDesktop(uint flags, bool inherit, uint access);
        [DllImport("user32.dll")] private static extern bool CloseDesktop(IntPtr desktop);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern bool GetUserObjectInformation(IntPtr handle, int index, System.Text.StringBuilder info, int length, out int needed);
        [DllImport("wtsapi32.dll", SetLastError = true)] private static extern bool WTSQuerySessionInformation(IntPtr server, int sessionId, int infoClass, out IntPtr buffer, out int bytes);
        [DllImport("wtsapi32.dll")] private static extern void WTSFreeMemory(IntPtr memory);
        private static bool SessionIsConnected(int sessionId)
        {
            if (!WTSQuerySessionInformation(IntPtr.Zero, sessionId, 8 /* WTSConnectState */, out IntPtr data, out int bytes) || data == IntPtr.Zero || bytes < sizeof(int)) return false;
            try { return Marshal.ReadInt32(data) == 0; /* WTSActive */ }
            finally { WTSFreeMemory(data); }
        }
    }
}
