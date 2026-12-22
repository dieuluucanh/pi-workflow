using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text.Json.Serialization;

namespace AppPilot.Helper;

internal sealed record ReservationExclusionTarget(
    [property: JsonPropertyName("app")] string App,
    [property: JsonPropertyName("processId")] int ProcessId,
    [property: JsonPropertyName("processStartUtcTicks")] string ProcessStartUtcTicks,
    [property: JsonPropertyName("windowHandle")] string WindowHandle);

internal sealed record ReservationWatchdogBinding(
    [property: JsonPropertyName("taskId")] string TaskId,
    [property: JsonPropertyName("attemptId")] string AttemptId,
    [property: JsonPropertyName("generation")] string Generation,
    [property: JsonPropertyName("routeRef")] string RouteRef,
    [property: JsonPropertyName("routeMode")] string RouteMode,
    [property: JsonPropertyName("environmentId")] string EnvironmentId);

internal sealed record SurfaceMatchFacts(bool SameProcess, bool SameProcessStart, bool SameApp, bool IsTargetWindow, bool IsChildOfTarget, bool OwnedByTarget);
internal enum TargetSurfaceMatch { None, Target, OwnedDialog }
internal enum TargetInputDecision { PassThrough, Suppress }
internal sealed record EnableWindowVerdict(bool PreservesProvider, string[] BlockedPatterns);
internal sealed record TargetCheck(bool Valid, bool Enabled, string? Code = null);
internal sealed record ExclusionRestoreResult(bool Verified, bool TargetUsable, bool HeldInput, string? Code);

internal interface IReservationExclusionGuard : IDisposable
{
    bool Arm(out string code);
    ExclusionRestoreResult Restore();
    bool VerifyTargetUsable();
    Task EmergencyStop { get; }
}

/// <summary>
/// Provider-preserving target reservation policy. The native fixture evaluation
/// (Observation.Tests --reservation-provider-fixture) tests whether EnableWindow(FALSE)
/// blocks Value/Invoke/Toggle/SelectionItem/ExpandCollapse/Scroll patterns on the HWND UIA
/// provider. Windows disables child HWND controls when a top-level window is disabled and
/// their UIA providers refuse or report disabled patterns, so the production exclusion path
/// never uses EnableWindow and never briefly re-enables the target around a write.
/// </summary>
internal static class ReservationExclusionPolicy
{
    internal const string Method = "provider-preserving-shield";
    internal const string DisabledWindowMethod = "per-window-enablewindow";
    internal static readonly string[] ProviderPatterns = ["ValuePattern", "InvokePattern", "TogglePattern", "SelectionItemPattern", "ExpandCollapsePattern", "ScrollPattern"];
    internal const bool EnableWindowPreservesProvider = false;
    internal const bool RequiresProviderPreservingExclusion = true;
    internal const bool EnablesWindowOnRestore = false;
    internal const bool AltersNewOwnerWindow = false;

    internal static bool AllowsProviderPattern(string pattern) => pattern is "ValuePattern" or "InvokePattern" or "TogglePattern" or "SelectionItemPattern" or "ExpandCollapsePattern" or "ScrollPattern";

    internal static string? PatternForCommand(string command) => command switch
    {
        "invoke" => "InvokePattern",
        "toggle" => "TogglePattern",
        "select" => "SelectionItemPattern",
        "expand-collapse" => "ExpandCollapsePattern",
        "scroll" or "act-scroll" => "ScrollPattern",
        "set-value" or "set-empty-text" or "act-set-empty-text" or "compare" or "verify" or "read" => "ValuePattern",
        _ => null
    };

    internal static bool CommandUsesProviderPattern(string command) => PatternForCommand(command) is not null;

    internal static string? RefuseIfPatternIncompatible(string command)
    {
        string? pattern = PatternForCommand(command);
        return pattern is null || AllowsProviderPattern(pattern) ? null : "LOCAL_PATTERN_UNSUPPORTED";
    }

    /// <summary>Evaluate the opt-in native fixture results. Missing observations are treated as blocked.</summary>
    internal static EnableWindowVerdict EvaluateEnableWindow(IReadOnlyDictionary<string, bool> patternWorksWhileDisabled)
    {
        var blocked = ProviderPatterns.Where(pattern => !patternWorksWhileDisabled.TryGetValue(pattern, out bool works) || !works).ToArray();
        return new EnableWindowVerdict(blocked.Length == 0, blocked);
    }

    internal static string SelectExclusionMethod(EnableWindowVerdict verdict) =>
        verdict.PreservesProvider && !RequiresProviderPreservingExclusion ? DisabledWindowMethod : Method;

    /// <summary>Only the exact target window, its children and owned dialogs are reserved surfaces.</summary>
    internal static TargetSurfaceMatch ClassifySurface(SurfaceMatchFacts facts)
    {
        if (!facts.SameProcess || !facts.SameProcessStart || !facts.SameApp) return TargetSurfaceMatch.None;
        if (facts.IsTargetWindow) return TargetSurfaceMatch.Target;
        if (facts.IsChildOfTarget || facts.OwnedByTarget) return TargetSurfaceMatch.OwnedDialog;
        return TargetSurfaceMatch.None;
    }

    internal static TargetInputDecision DecideKeyboard(bool armed, bool ownInjected, bool injected, bool targetFocused, int vk, bool ctrlDown, bool altDown)
    {
        if (!armed || ownInjected) return TargetInputDecision.PassThrough;
        // Emergency stop chord, Windows/system keys and Ctrl+Esc stay available.
        if (GuardianShieldPolicy.IsShieldBypassKey(vk, ctrlDown, altDown)) return TargetInputDecision.PassThrough;
        _ = injected;
        return targetFocused ? TargetInputDecision.Suppress : TargetInputDecision.PassThrough;
    }

    internal static TargetInputDecision DecideMouse(bool armed, bool ownInjected, bool injected, bool pointHitsTarget)
    {
        if (!armed || ownInjected) return TargetInputDecision.PassThrough;
        _ = injected;
        return pointHitsTarget ? TargetInputDecision.Suppress : TargetInputDecision.PassThrough;
    }

    internal static bool ShouldRedirectActivation(bool armed, bool newForegroundIsTarget, bool previousNonTargetValid) =>
        armed && newForegroundIsTarget && previousNonTargetValid;

    /// <summary>The shield owns no window-enabled state, so restoration can never enable a disabled window.</summary>
    internal static bool EnableWindowOnRestore(bool changedByGuard, bool previousEnabled, bool appAlreadyDisabled)
    {
        _ = changedByGuard; _ = previousEnabled; _ = appAlreadyDisabled;
        return false;
    }

    /// <summary>Restoring only lowers process-local hooks/overlay; a replacement owner's window is untouched.</summary>
    internal static bool MayAlterNewOwnerWindow(bool sameOwnerIdentity)
    {
        _ = sameOwnerIdentity;
        return false;
    }
}

internal static class ReservationTargetVerifier
{
    internal static TargetCheck Check(ReservationExclusionTarget target)
    {
        if (!OperatingSystem.IsWindows()) return new TargetCheck(false, false, "EXCLUSION_WINDOWS_REQUIRED");
        if (target is null || !LocalSemanticProtocol.Text(target.App, 256) || !LocalSemanticProtocol.SafePositive(target.ProcessId) ||
            !LocalSemanticProtocol.Ticks(target.ProcessStartUtcTicks, out long expectedTicks) || !LocalSemanticProtocol.Handle(target.WindowHandle, out long rawHandle))
            return new TargetCheck(false, false, "TARGET_INVALID");
        try
        {
            IntPtr handle = new(rawHandle);
            if (!IsWindow(handle)) return new TargetCheck(false, false, "APPROVED_TARGET_WINDOW_NOT_FOUND");
            GetWindowThreadProcessId(handle, out uint pid);
            if (pid != (uint)target.ProcessId) return new TargetCheck(false, false, "APPROVED_TARGET_IDENTITY_MISMATCH");
            using var process = Process.GetProcessById(target.ProcessId);
            if (process.HasExited || process.StartTime.ToUniversalTime().Ticks != expectedTicks) return new TargetCheck(false, false, "APPROVED_TARGET_IDENTITY_MISMATCH");
            string expectedApp = target.App;
            string processName = process.ProcessName;
            string? moduleName = null;
            try { moduleName = Path.GetFileName(process.MainModule?.FileName); } catch { }
            string normalizedApp = Path.GetFileName(expectedApp);
            bool appMatches = string.Equals(normalizedApp, processName, StringComparison.OrdinalIgnoreCase) ||
                string.Equals(normalizedApp, processName + ".exe", StringComparison.OrdinalIgnoreCase) ||
                (moduleName is not null && (string.Equals(normalizedApp, moduleName, StringComparison.OrdinalIgnoreCase) ||
                string.Equals(Path.GetFileNameWithoutExtension(normalizedApp), Path.GetFileNameWithoutExtension(moduleName), StringComparison.OrdinalIgnoreCase)));
            if (!appMatches) return new TargetCheck(false, false, "APPROVED_TARGET_IDENTITY_MISMATCH");
            return new TargetCheck(true, IsWindowEnabled(handle), null);
        }
        catch { return new TargetCheck(false, false, "APPROVED_TARGET_IDENTITY_MISMATCH"); }
    }

    [DllImport("user32.dll")] private static extern bool IsWindow(IntPtr hWnd);
    [DllImport("user32.dll")] private static extern bool IsWindowEnabled(IntPtr hWnd);
    [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);
}

/// <summary>
/// Process-local, provider-preserving target shield owned by the independent reservation
/// watchdog. It suppresses operator keyboard/mouse input only when it targets the exact
/// reserved window or one of its owned dialogs, redirects foreground activation away from
/// the target, shows a non-activating busy strip associated with the target, and leaves the
/// emergency Stop tray control and Ctrl+Alt+Pause chord available. It never calls
/// EnableWindow and never disables the UIA provider. Windows low-level hooks observe promoted
/// touch input as mouse messages; direct WM_TOUCH delivery that bypasses mouse promotion is a
/// documented platform limitation (see docs / final report).
/// </summary>
internal sealed class TargetExclusionGuard : IReservationExclusionGuard
{
    private const int WhKeyboardLl = 13, WhMouseLl = 14;
    private const int WmQuit = 0x0012, WmHotkey = 0x0312;
    private const int EventSystemForeground = 3;
    private const uint WineventOutofcontext = 0x0000, WineventSkipownprocess = 0x0002;
    private const uint GaRoot = 2, GaRootOwner = 3, GwOwner = 4;
    private const uint SwpNoActivate = 0x0010, SwpNoZOrder = 0x0004, SwpNoSize = 0x0001;
    private const uint WsPopup = 0x80000000, WsBorder = 0x00800000;
    private const uint WsExToolWindow = 0x00000080, WsExTopmost = 0x00000008, WsExNoActivate = 0x08000000, WsExTransparent = 0x00000020;
    private const int SwShowNoActivate = 4;

    private readonly ReservationExclusionTarget _target;
    private readonly long _targetWindow;
    private readonly long _expectedStartTicks;
    private readonly Process _targetProcess;
    private readonly ManualResetEventSlim _installed = new(false);
    private readonly ManualResetEventSlim _hookExited = new(false);
    private readonly TaskCompletionSource _emergency = new(TaskCreationOptions.RunContinuationsAsynchronously);
    private readonly object _gate = new();
    private Thread? _thread;
    private DesktopOwnershipLease? _desktopLease;
    private GuardianDesktopUi? _desktopUi;
    private IntPtr _keyboard, _mouse, _winEvent, _overlay;
    private long _lastNonTargetForeground;
    private uint _hookThreadId;
    private volatile bool _armed;
    private volatile bool _ready;
    private volatile bool _started;
    private volatile bool _resourcesDisposed;
    private string? _failureCode;
    private HookProc? _keyboardProc, _mouseProc;
    private WinEventDelegate? _winEventProc;

    internal TargetExclusionGuard(ReservationExclusionTarget target)
    {
        _target = target;
        _ = LocalSemanticProtocol.Handle(target.WindowHandle, out _targetWindow);
        _ = LocalSemanticProtocol.Ticks(target.ProcessStartUtcTicks, out _expectedStartTicks);
        _targetProcess = Process.GetProcessById(target.ProcessId);
    }

    public Task EmergencyStop => _emergency.Task;
    internal int ActivationRedirects { get { lock (_gate) return _activationRedirects; } }
    private int _activationRedirects;

    public bool Arm(out string code)
    {
        code = "LOCAL_EXCLUSION_FAILED";
        if (!OperatingSystem.IsWindows()) { code = "EXCLUSION_WINDOWS_REQUIRED"; return false; }
        var check = ReservationTargetVerifier.Check(_target);
        if (!check.Valid) { code = check.Code ?? "APPROVED_TARGET_IDENTITY_MISMATCH"; return false; }
        try
        {
            _desktopLease = DesktopOwnershipLease.Acquire();
        }
        catch { code = "EXCLUSION_DESKTOP_LEASE_UNAVAILABLE"; return false; }
        try
        {
            // Visible tray indicator and global Ctrl+Alt+Pause emergency stop binding.
            _desktopUi = GuardianDesktopUi.Start();
        }
        catch
        {
            _desktopLease?.Dispose(); _desktopLease = null;
            code = "EMERGENCY_CONTROL_UNAVAILABLE";
            return false;
        }
        var previous = GetForegroundWindow();
        if (previous != IntPtr.Zero && !IsTargetOrOwned(previous)) _lastNonTargetForeground = previous.ToInt64();
        _thread = new Thread(HookLoop) { IsBackground = true, Name = "AppPilot reservation target shield" };
        _thread.SetApartmentState(ApartmentState.MTA);
        _started = true;
        _thread.Start();
        if (!_installed.Wait(TimeSpan.FromSeconds(3)) || !_ready)
        {
            Restore();
            code = _failureCode ?? "LOCAL_EXCLUSION_FAILED";
            return false;
        }
        _ = _desktopUi.StopRequested.ContinueWith(_ => { _armed = false; _emergency.TrySetResult(); }, TaskScheduler.Default);
        code = "";
        return true;
    }

    private void HookLoop()
    {
        try
        {
            _hookThreadId = GetCurrentThreadId();
            _keyboardProc = KeyboardProc; _mouseProc = MouseProc; _winEventProc = WinEventProc;
            IntPtr module = GetModuleHandle(null);
            _keyboard = SetWindowsHookEx(WhKeyboardLl, _keyboardProc, module, 0);
            _mouse = SetWindowsHookEx(WhMouseLl, _mouseProc, module, 0);
            _winEvent = SetWinEventHook(EventSystemForeground, EventSystemForeground, IntPtr.Zero, _winEventProc, 0, 0, WineventOutofcontext | WineventSkipownprocess);
            if (_keyboard == IntPtr.Zero || _mouse == IntPtr.Zero || _winEvent == IntPtr.Zero)
            {
                _failureCode = "LOCAL_EXCLUSION_HOOK_FAILED";
                _ready = false; _installed.Set(); return;
            }
            CreateOverlay();
            if (_overlay == IntPtr.Zero)
            {
                _failureCode = "LOCAL_EXCLUSION_BUSY_STATE_FAILED";
                _ready = false; _installed.Set(); return;
            }
            _ready = true; _armed = true; _installed.Set();
            while (GetMessage(out var message, IntPtr.Zero, 0, 0) > 0)
            {
                TranslateMessage(ref message);
                DispatchMessage(ref message);
            }
        }
        catch { _failureCode ??= "LOCAL_EXCLUSION_FAILED"; _ready = false; _installed.Set(); }
        finally
        {
            _armed = false; _ready = false;
            if (_overlay != IntPtr.Zero) { try { DestroyWindow(_overlay); } catch { } _overlay = IntPtr.Zero; }
            if (_winEvent != IntPtr.Zero) { try { UnhookWinEvent(_winEvent); } catch { } _winEvent = IntPtr.Zero; }
            if (_keyboard != IntPtr.Zero) { try { UnhookWindowsHookEx(_keyboard); } catch { } _keyboard = IntPtr.Zero; }
            if (_mouse != IntPtr.Zero) { try { UnhookWindowsHookEx(_mouse); } catch { } _mouse = IntPtr.Zero; }
            _hookThreadId = 0;
            _hookExited.Set();
        }
    }

    private IntPtr KeyboardProc(int code, IntPtr wParam, IntPtr lParam)
    {
        if (code >= 0 && _armed)
        {
            var e = Marshal.PtrToStructure<KbdHook>(lParam);
            int vk = (int)e.Vk;
            bool down = wParam == (IntPtr)0x100 || wParam == (IntPtr)0x104;
            bool up = wParam == (IntPtr)0x101 || wParam == (IntPtr)0x105;
            if (down || up)
            {
                bool injected = (e.Flags & 0x10) != 0;
                bool ctrl = (GetAsyncKeyState(0x11) & 0x8000) != 0;
                bool alt = (GetAsyncKeyState(0x12) & 0x8000) != 0;
                bool targetFocused = IsTargetOrOwned(GetForegroundWindow());
                if (ReservationExclusionPolicy.DecideKeyboard(_armed, false, injected, targetFocused, vk, ctrl, alt) == TargetInputDecision.Suppress)
                    return (IntPtr)1;
            }
        }
        return CallNextHookEx(_keyboard, code, wParam, lParam);
    }

    private IntPtr MouseProc(int code, IntPtr wParam, IntPtr lParam)
    {
        if (code >= 0 && _armed)
        {
            var e = Marshal.PtrToStructure<MouseHook>(lParam);
            var route = GuardianInputCodes.MapMouseMessage(wParam.ToInt32(), unchecked((int)e.MouseData));
            if (route.Code > 0)
            {
                bool injected = (e.Flags & 0x01) != 0;
                bool hits = PointTargets(WindowFromPoint(new POINT { X = e.Point.X, Y = e.Point.Y }));
                if (ReservationExclusionPolicy.DecideMouse(_armed, false, injected, hits) == TargetInputDecision.Suppress)
                    return (IntPtr)1;
            }
        }
        return CallNextHookEx(_mouse, code, wParam, lParam);
    }

    private void WinEventProc(IntPtr hook, uint eventType, IntPtr hwnd, int idObject, int idChild, uint thread, uint time)
    {
        _ = hook; _ = idObject; _ = idChild; _ = thread; _ = time;
        if (!_armed || eventType != EventSystemForeground || hwnd == IntPtr.Zero) return;
        if (IsTargetOrOwned(hwnd))
        {
            long previous = Interlocked.Read(ref _lastNonTargetForeground);
            if (previous != 0)
            {
                IntPtr candidate = new(previous);
                if (IsWindow(candidate) && !IsTargetOrOwned(candidate) &&
                    ReservationExclusionPolicy.ShouldRedirectActivation(_armed, true, true))
                {
                    SetForegroundWindow(candidate);
                    lock (_gate) _activationRedirects++;
                }
            }
        }
        else Interlocked.Exchange(ref _lastNonTargetForeground, hwnd.ToInt64());
    }

    private bool PointTargets(IntPtr hit)
    {
        if (hit == IntPtr.Zero) return false;
        return IsTargetOrOwned(hit);
    }

    private static bool IsTargetProcessCurrent(Process process, long expectedStartTicks)
    {
        try { return !process.HasExited && process.StartTime.ToUniversalTime().Ticks == expectedStartTicks; }
        catch { return false; }
    }

    private bool IsTargetOrOwned(IntPtr hwnd)
    {
        if (hwnd == IntPtr.Zero || _targetWindow == 0) return false;
        IntPtr target = new(_targetWindow);
        if (!IsWindow(target)) return false;
        if (!IsTargetProcessCurrent(_targetProcess, _expectedStartTicks)) return false;
        IntPtr root = GetAncestor(hwnd, GaRoot);
        if (root == IntPtr.Zero) root = hwnd;
        GetWindowThreadProcessId(root, out uint rootPid);
        if (rootPid != (uint)_target.ProcessId) return false;
        if (root == target) return true;
        if (GetAncestor(root, GaRootOwner) == target) return true;
        IntPtr current = root;
        for (int i = 0; i < 16; i++)
        {
            IntPtr owner = GetWindow(current, GwOwner);
            if (owner == IntPtr.Zero) break;
            if (owner == target) return true;
            current = owner;
        }
        return false;
    }

    public ExclusionRestoreResult Restore()
    {
        _armed = false;
        bool verified = true;
        string? code = null;
        if (_started && _thread is not null)
        {
            try
            {
                if (_thread.IsAlive)
                {
                    uint threadId = _hookThreadId;
                    if (threadId != 0) PostThreadMessage(threadId, WmQuit, IntPtr.Zero, IntPtr.Zero);
                    if (!_thread.Join(TimeSpan.FromSeconds(2))) { verified = false; code = "EXCLUSION_THREAD_STOP_UNCERTAIN"; }
                }
                if (verified && (!_hookExited.IsSet || _keyboard != IntPtr.Zero || _mouse != IntPtr.Zero || _winEvent != IntPtr.Zero || _overlay != IntPtr.Zero))
                {
                    verified = false; code = "EXCLUSION_RESTORE_UNCERTAIN";
                }
            }
            catch { verified = false; code = "EXCLUSION_RESTORE_UNCERTAIN"; }
        }
        DisposeResources();
        bool usable = VerifyTargetUsable();
        return new ExclusionRestoreResult(verified, usable, false, verified ? null : code);
    }

    public bool VerifyTargetUsable()
    {
        try
        {
            return ReservationTargetVerifier.Check(_target).Valid;
        }
        catch { return false; }
    }

    private void DisposeResources()
    {
        if (_resourcesDisposed) return;
        _resourcesDisposed = true;
        try { _desktopUi?.Dispose(); } catch { }
        _desktopUi = null;
        try { _desktopLease?.Dispose(); } catch { }
        _desktopLease = null;
    }

    private void CreateOverlay()
    {
        IntPtr target = new(_targetWindow);
        if (!GetWindowRect(target, out RECT rect)) return;
        int width = Math.Min(Math.Max(rect.Right - rect.Left, 240), 560);
        int height = 28;
        string text = "AppPilot busy - target reserved - Ctrl+Alt+Pause to stop";
        uint exStyle = WsExToolWindow | WsExTopmost | WsExNoActivate | WsExTransparent;
        uint style = WsPopup | WsBorder;
        IntPtr module = GetModuleHandle(null);
        _overlay = CreateWindowExW(exStyle, "STATIC", text, style, rect.Left, rect.Top, width, height, IntPtr.Zero, IntPtr.Zero, module, IntPtr.Zero);
        if (_overlay != IntPtr.Zero)
        {
            // Non-activating, non-interactive busy state associated with this exact target window.
            ShowWindow(_overlay, SwShowNoActivate);
            SetWindowPos(_overlay, new IntPtr(-1), rect.Left, rect.Top, width, height, SwpNoActivate | SwpNoZOrder);
        }
    }

    public void Dispose()
    {
        Restore();
        _installed.Dispose();
        _hookExited.Dispose();
        _targetProcess.Dispose();
    }

    private delegate IntPtr HookProc(int code, IntPtr wParam, IntPtr lParam);
    private delegate void WinEventDelegate(IntPtr hook, uint eventType, IntPtr hwnd, int idObject, int idChild, uint thread, uint time);
    [StructLayout(LayoutKind.Sequential)] private struct KbdHook { public uint Vk, Scan, Flags, Time; public ulong Extra; }
    [StructLayout(LayoutKind.Sequential)] private struct MouseHook { public POINT Point; public uint MouseData, Flags, Time; public ulong Extra; }
    [StructLayout(LayoutKind.Sequential)] private struct POINT { public int X, Y; }
    [StructLayout(LayoutKind.Sequential)] private struct MSG { public IntPtr Hwnd; public uint Message; public UIntPtr WParam; public IntPtr LParam; public uint Time; public POINT Point; }
    [StructLayout(LayoutKind.Sequential)] private struct RECT { public int Left, Top, Right, Bottom; }
    [DllImport("user32.dll", SetLastError = true)] private static extern IntPtr SetWindowsHookEx(int id, HookProc callback, IntPtr module, uint threadId);
    [DllImport("user32.dll")] private static extern bool UnhookWindowsHookEx(IntPtr hook);
    [DllImport("user32.dll")] private static extern IntPtr CallNextHookEx(IntPtr hook, int code, IntPtr wParam, IntPtr lParam);
    [DllImport("user32.dll")] private static extern IntPtr SetWinEventHook(uint eventMin, uint eventMax, IntPtr module, WinEventDelegate callback, uint processId, uint threadId, uint flags);
    [DllImport("user32.dll")] private static extern bool UnhookWinEvent(IntPtr hook);
    [DllImport("user32.dll")] private static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] private static extern bool SetForegroundWindow(IntPtr hwnd);
    [DllImport("user32.dll")] private static extern IntPtr WindowFromPoint(POINT point);
    [DllImport("user32.dll")] private static extern IntPtr GetAncestor(IntPtr hwnd, uint flags);
    [DllImport("user32.dll")] private static extern IntPtr GetWindow(IntPtr hwnd, uint command);
    [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint processId);
    [DllImport("user32.dll")] private static extern bool IsWindow(IntPtr hwnd);
    [DllImport("user32.dll")] private static extern bool GetWindowRect(IntPtr hwnd, out RECT rect);
    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)] private static extern IntPtr CreateWindowExW(uint exStyle, string className, string windowName, uint style, int x, int y, int width, int height, IntPtr parent, IntPtr menu, IntPtr module, IntPtr param);
    [DllImport("user32.dll")] private static extern bool DestroyWindow(IntPtr hwnd);
    [DllImport("user32.dll")] private static extern bool ShowWindow(IntPtr hwnd, int command);
    [DllImport("user32.dll")] private static extern bool SetWindowPos(IntPtr hwnd, IntPtr insertAfter, int x, int y, int cx, int cy, uint flags);
    [DllImport("user32.dll")] private static extern int GetMessage(out MSG message, IntPtr hwnd, uint min, uint max);
    [DllImport("user32.dll")] private static extern bool TranslateMessage(ref MSG message);
    [DllImport("user32.dll")] private static extern IntPtr DispatchMessage(ref MSG message);
    [DllImport("user32.dll")] private static extern bool PostThreadMessage(uint thread, uint message, IntPtr w, IntPtr l);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] private static extern IntPtr GetModuleHandle(string? name);
    [DllImport("kernel32.dll")] private static extern uint GetCurrentThreadId();
    [DllImport("user32.dll")] private static extern short GetAsyncKeyState(int key);
}
