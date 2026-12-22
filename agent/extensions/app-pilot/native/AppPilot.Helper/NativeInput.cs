using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;

namespace AppPilot.Helper;

// Internal only. A future trusted host may implement this with a human-issued grant;
// protocol/model fields are never consulted here and the protocol dispatcher stays closed.
internal interface IInputAuthorization
{
    bool Allows(string operation, string canonicalAppId, int processId, long processStartUtcTicks) => false;
    bool Allows(InputRequest request) => Allows(request.Operation, request.Frame.Target.App.CanonicalId, request.Frame.Target.ProcessId, request.Frame.Target.ProcessStartUtcTicks);
}

internal sealed record InputFrame(WindowIdentity Target, PhysicalRect Bounds, uint DpiX, uint DpiY, string FrameId, long CapturedAtUtcTicks);
internal sealed record InputRequest(string Operation, InputFrame Frame, int X = 0, int Y = 0, int EndX = 0, int EndY = 0, int Amount = 0, string? Text = null, string[]? Chord = null, int WaitMs = 0);

internal sealed record PostconditionPreparation(bool FocusAllowed, string? BeforeText = null, string? Failure = null, string? Recipient = null)
{
    public static readonly PostconditionPreparation Allow = new(true);
    internal static bool SameContext(PostconditionPreparation a, PostconditionPreparation b) =>
        a.FocusAllowed == b.FocusAllowed && a.Recipient == b.Recipient && string.Equals(a.BeforeText, b.BeforeText, StringComparison.Ordinal);
}

internal interface IPostconditionProbe
{
    PostconditionPreparation Prepare(InputRequest request);
    PostconditionState Verify(InputRequest request, PostconditionPreparation prepared);
}

internal sealed class WindowsPostconditionProbe : IPostconditionProbe
{
    internal sealed record FocusedElementSnapshot(int ProcessId, long Handle, long TopLevelWindowHandle, bool IsPassword, bool IsOffscreen, string? RuntimeId = null);

    public PostconditionPreparation Prepare(InputRequest request)
    {
        if (request.Operation != "type") return PostconditionPreparation.Allow;
        try
        {
            var focused = System.Windows.Automation.AutomationElement.FocusedElement;
            if (focused is null) return new(false, Failure: "FOCUS_UNVERIFIED");
            var snapshot = new FocusedElementSnapshot(focused.Current.ProcessId, focused.Current.NativeWindowHandle, TopLevelHandle(focused), focused.Current.IsPassword, focused.Current.IsOffscreen, RuntimeIdOf(focused));
            return EvaluatePreparedFocus(request.Frame.Target.Handle, snapshot, () => ReadText(focused));
        }
        catch { return new(false, Failure: "FOCUS_UNVERIFIED"); }
    }

    /// <summary>Preparation requires a non-empty runtime identity so a swapped control in the same HWND is distinguishable.</summary>
    internal static PostconditionPreparation EvaluatePreparedFocus(long targetHandle, FocusedElementSnapshot focused, Func<string?> readText)
    {
        if (string.IsNullOrEmpty(focused.RuntimeId)) return new(false, Failure: "RECIPIENT_IDENTITY_MISSING");
        return EvaluateFocus(targetHandle, focused, readText, focused.RuntimeId);
    }

    internal static PostconditionPreparation EvaluateFocus(long targetHandle, FocusedElementSnapshot focused, Func<string?> readText, string? runtimeId = null)
    {
        if (focused.IsPassword || focused.IsOffscreen) return new(false, Failure: "FOCUS_OUTSIDE_TARGET");
        if (focused.TopLevelWindowHandle == 0) return new(false, Failure: "FOCUS_UNVERIFIED");
        if (focused.TopLevelWindowHandle != targetHandle) return new(false, Failure: "FOCUS_OUTSIDE_TARGET");
        string recipient = RecipientOf(focused, runtimeId);
        try { return new(true, readText(), null, recipient); } catch { return new(false, Failure: "FOCUS_UNVERIFIED"); }
    }

    internal static string RecipientOf(FocusedElementSnapshot focused, string? runtimeId = null) =>
        $"{focused.ProcessId}:{focused.Handle}:{focused.TopLevelWindowHandle}:{runtimeId ?? focused.RuntimeId ?? ""}";

    private static string RuntimeIdOf(System.Windows.Automation.AutomationElement element)
    {
        try { return string.Join(".", element.GetRuntimeId() ?? Array.Empty<int>()); } catch { return ""; }
    }

    private static long TopLevelHandle(System.Windows.Automation.AutomationElement element)
    {
        try
        {
            var node = element;
            for (var depth = 0; depth < 64; depth++)
            {
                var parent = System.Windows.Automation.TreeWalker.RawViewWalker.GetParent(node);
                if (parent is null || Equals(parent, System.Windows.Automation.AutomationElement.RootElement)) return node.Current.NativeWindowHandle;
                node = parent;
            }
        }
        catch { }
        return 0;
    }

    internal const int TextReadCap = 65536;
    private static string? ReadText(System.Windows.Automation.AutomationElement focused)
    {
        if (focused.TryGetCurrentPattern(System.Windows.Automation.ValuePattern.Pattern, out var valuePattern)) return ((System.Windows.Automation.ValuePattern)valuePattern).Current.Value ?? "";
        if (focused.TryGetCurrentPattern(System.Windows.Automation.TextPattern.Pattern, out var textPattern))
        {
            // A capped TextPattern read cannot prove full-document equality; mark truncation
            // as unverifiable instead of comparing a prefix.
            string text = ((System.Windows.Automation.TextPattern)textPattern).DocumentRange.GetText(TextReadCap) ?? "";
            return text.Length >= TextReadCap ? null : text;
        }
        return null;
    }

    private static string NormalizeNewlines(string value) => value.Replace("\r\n", "\n").Replace('\r', '\n');

    /// <summary>Pure typed-text read-back comparison: full equality, never a substring or duplicate hit.</summary>
    internal static PostconditionState EvaluateTypedText(string? before, string? typed, string? after)
    {
        if (after is null) return PostconditionState.Unverified;
        var expected = NormalizeNewlines((before ?? "") + (typed ?? ""));
        return string.Equals(NormalizeNewlines(after), expected, StringComparison.Ordinal) ? PostconditionState.Verified : PostconditionState.Failed;
    }

    public PostconditionState Verify(InputRequest request, PostconditionPreparation prepared)
    {
        try
        {
            if (request.Operation is "click" or "doubleClick" or "rightClick")
            {
                var hit = System.Windows.Automation.AutomationElement.FromPoint(new System.Windows.Point(request.X, request.Y));
                if (hit is null || hit.Current.ProcessId != request.Frame.Target.ProcessId || hit.Current.IsPassword || hit.Current.IsOffscreen) return PostconditionState.Failed;
                return PostconditionState.Verified;
            }
            if (request.Operation == "type" && prepared.BeforeText is null) return PostconditionState.Unverified;
            var focused = System.Windows.Automation.AutomationElement.FocusedElement;
            if (focused is null || focused.Current.IsPassword || focused.Current.IsOffscreen) return PostconditionState.Failed;
            if (request.Operation == "type")
            {
                var topLevel = TopLevelHandle(focused);
                if (topLevel == 0) return PostconditionState.Unverified;
                if (topLevel != request.Frame.Target.Handle) return PostconditionState.Failed;
                if (!string.IsNullOrEmpty(prepared.Recipient))
                {
                    var currentRecipient = RecipientOf(new FocusedElementSnapshot(focused.Current.ProcessId, focused.Current.NativeWindowHandle, topLevel, focused.Current.IsPassword, focused.Current.IsOffscreen), RuntimeIdOf(focused));
                    if (!string.Equals(currentRecipient, prepared.Recipient, StringComparison.Ordinal)) return PostconditionState.Failed;
                }
                var after = ReadText(focused);
                return EvaluateTypedText(prepared.BeforeText, request.Text, after);
            }
            return PostconditionState.Unverified;
        }
        catch { return PostconditionState.Unverified; }
    }
}

internal interface IGuardianInputBinding
{
    bool IsReady { get; }
    ulong VerifiedTag { get; }
    bool Arm(InputRequest request);
    void Disarm();
}

internal interface IInputPlatform
{
    void EnsureSafeDesktop(WindowIdentity target);
    void EnsureNoUnapprovedModal(WindowIdentity target);
    WindowEntry? Current(WindowIdentity identity);
    void EnsureInteractionSurface(WindowEntry window, InputRequest request);
    bool Focus(long hwnd);
    uint Send(IReadOnlyList<NativeInput.InputRecord> records);
    void Wait(int milliseconds, CancellationToken cancellationToken);
    bool Close(long hwnd);
}

internal sealed class NativeInput
{
    internal readonly record struct InputRecord(uint Type, ushort Vk, ushort Scan, uint Flags, int X = 0, int Y = 0, uint MouseData = 0, ulong ExtraInfo = 0);
    private readonly IInputAuthorization _authorization;
    private readonly IInputPlatform _platform;
    private readonly IGuardianInputBinding? _guardian;
    private readonly IPostconditionProbe _postcondition;
    private readonly object _gate = new();
    private const int MaxText = 512, MaxWaitMs = 5000;
    private static readonly HashSet<string> AllowedKeys = new(StringComparer.OrdinalIgnoreCase)
        { "ENTER", "TAB", "ESC", "BACKSPACE", "DELETE", "HOME", "END", "LEFT", "RIGHT", "UP", "DOWN", "CTRL", "SHIFT", "ALT", "A", "C", "V", "X", "Z", "Y", "N", "F2" };
    internal NativeInput(IInputAuthorization authorization, IInputPlatform? platform = null, IGuardianInputBinding? guardian = null, IPostconditionProbe? postcondition = null) { _authorization = authorization; _platform = platform ?? new WindowsInputPlatform(); _guardian = guardian; _postcondition = postcondition ?? new WindowsPostconditionProbe(); }
    internal static NativeInput ComposeProduction(IInputAuthorization authorization, IGuardianInputBinding? binding) => new(authorization, guardian: binding);
    internal static NativeInput ComposeProduction(IInputAuthorization authorization) => new(authorization, guardian: null);

    internal InputResult Execute(InputRequest request, CancellationToken cancellationToken = default)
    {
        lock (_gate)
        {
            if (cancellationToken.IsCancellationRequested) return new(InputDelivery.NotDelivered, "CANCELLED_BEFORE_INPUT");
            ValidateRequest(request);
            Demand(request);
            if (request.Operation == "wait")
            {
                try { _platform.Wait(request.WaitMs, cancellationToken); }
                catch (OperationCanceledException) { return new(InputDelivery.NotDelivered, "CANCELLED"); }
                Demand(request);
                return cancellationToken.IsCancellationRequested ? new(InputDelivery.NotDelivered, "CANCELLED") : new(InputDelivery.NoInput, "WAITED");
            }
            ValidateObservedTarget(request.Frame, request, allowForegroundDrift: request.Operation is "focus" or "detach");
            if (request.Operation == "focus")
            {
                try
                {
                    if (!_platform.Focus(request.Frame.Target.Handle)) return new(InputDelivery.Uncertain, "FOCUS_NOT_CONFIRMED");
                    ValidateObservedTarget(request.Frame, request);
                    return new(InputDelivery.Delivered, "FOCUSED");
                }
                catch { return new(InputDelivery.Uncertain, "POST_INPUT_STATE_UNCERTAIN"); }
            }
            if (request.Operation == "detach") return new(InputDelivery.NoInput, "DETACHED");
            if (request.Operation == "close")
            {
                ValidateObservedTarget(request.Frame, request);
                try { return _platform.Close(request.Frame.Target.Handle) ? new(InputDelivery.Delivered, "CLOSE_REQUEST_SENT") : new(InputDelivery.Uncertain, "CLOSE_NOT_CONFIRMED"); }
                catch { return new(InputDelivery.Uncertain, "POST_INPUT_STATE_UNCERTAIN"); }
            }
            var records = CreateRecords(request);
            if (records.Count == 0) return new(InputDelivery.NoInput, "NO_INPUT");
            if (_guardian is null || !_guardian.IsReady) return new(InputDelivery.NotDelivered, "GUARDIAN_NOT_READY");
            // Revalidate authority and target immediately before native delivery; earlier checks
            // may have crossed UIA/platform calls where revocation or role narrowing can occur.
            Demand(request);
            ValidateObservedTarget(request.Frame, request);
            Demand(request);
            var prepared = _postcondition.Prepare(request);
            if (!prepared.FocusAllowed) return new(InputDelivery.NotDelivered, prepared.Failure ?? "FOCUS_OUTSIDE_TARGET");
            if (!_guardian.Arm(request) || !_guardian.IsReady) return new(InputDelivery.NotDelivered, "GUARDIAN_ARM_FAILED");
            // UIA focus can move between preparation and the send boundary; never inject into a
            // different recipient even inside the same top-level HWND.
            var reconfirmed = _postcondition.Prepare(request);
            if (!reconfirmed.FocusAllowed || !PostconditionPreparation.SameContext(prepared, reconfirmed))
            {
                _guardian.Disarm();
                return new(InputDelivery.NotDelivered, reconfirmed.FocusAllowed ? "RECIPIENT_CHANGED_BEFORE_SEND" : reconfirmed.Failure ?? "FOCUS_OUTSIDE_TARGET");
            }
            ulong tag = _guardian.VerifiedTag;
            if (tag == 0) { _guardian.Disarm(); return new(InputDelivery.NotDelivered, "GUARDIAN_TAG_INVALID"); }
            records = records.Select(r => r with { ExtraInfo = tag }).ToList();
            uint accepted;
            InputResult delivery;
            try { accepted = _platform.Send(records); }
            catch { return Finish(new(InputDelivery.Uncertain, "SENDINPUT_EXCEPTION_UNCERTAIN")); }
            if (accepted != (uint)records.Count)
            {
                // Do not locally infer accepted prefix ownership: the independent hook ledger owns cleanup.
                delivery = new(InputDelivery.Uncertain, accepted == 0 ? "SENDINPUT_ZERO_UNCERTAIN" : "SENDINPUT_PARTIAL_UNCERTAIN");
            }
            else
            {
                // SendInput accepted the batch, so delivery is already a fact. A later UI
                // state change (a dialog opened, foreground moved) is not an uncertain
                // delivery and must never fence the runtime.
                try { var state = _postcondition.Verify(request, prepared); delivery = new(InputDelivery.Delivered, "INPUT_DELIVERED", state); }
                catch { delivery = new(InputDelivery.Delivered, "INPUT_DELIVERED_STATE_CHANGED", PostconditionState.Unverified); }
            }
            return Finish(delivery);

            InputResult Finish(InputResult result)
            {
                try { _guardian.Disarm(); return result; }
                catch { return new(InputDelivery.Uncertain, "INPUT_CLEANUP_UNCERTAIN"); }
            }
        }
    }

    private void ValidateObservedTarget(InputFrame frame, InputRequest request, bool allowForegroundDrift = false)
    {
        if (string.IsNullOrWhiteSpace(frame.FrameId) || frame.FrameId.Length > 256 || DateTime.UtcNow.Ticks - frame.CapturedAtUtcTicks > TimeSpan.FromSeconds(5).Ticks || frame.CapturedAtUtcTicks > DateTime.UtcNow.Ticks + TimeSpan.FromSeconds(1).Ticks) throw new InvalidOperationException("STALE_INPUT_FRAME");
        _platform.EnsureSafeDesktop(frame.Target);
        _platform.EnsureNoUnapprovedModal(frame.Target);
        var current = _platform.Current(frame.Target);
        // A canonical app id is a Windows path or package identity: compare it case-insensitively,
        // exactly as enumeration and the authenticated dispatcher do. The record's default
        // equality is case-sensitive and would reject the same live target on casing alone.
        if (current is null || current.Identity.Handle != frame.Target.Handle || current.Identity.ProcessId != frame.Target.ProcessId ||
            current.Identity.ProcessStartUtcTicks != frame.Target.ProcessStartUtcTicks ||
            !StringComparer.OrdinalIgnoreCase.Equals(current.Identity.App.CanonicalId, frame.Target.App.CanonicalId)) throw new InvalidOperationException("STALE_OR_REUSED_WINDOW_HANDLE");
        if (!current.Visible || current.Minimized || current.Cloaked || (!allowForegroundDrift && !current.Foreground)) throw new InvalidOperationException("FOREGROUND_OR_WINDOW_STATE_DRIFT");
        if (current.Bounds != frame.Bounds || current.Monitor?.DpiX != frame.DpiX || current.Monitor?.DpiY != frame.DpiY) throw new InvalidOperationException("INPUT_GEOMETRY_CHANGED");
        if (!allowForegroundDrift) _platform.EnsureInteractionSurface(current, request);
    }
    private void Demand(InputRequest request)
    { if (!_authorization.Allows(request)) throw new InvalidOperationException("NO_LIVE_INPUT_GRANT"); }

    private static void ValidateRequest(InputRequest r)
    {
        if (r is null || r.Frame is null || !new[] { "focus", "move", "click", "doubleClick", "rightClick", "drag", "scroll", "type", "chord", "wait", "close", "detach" }.Contains(r.Operation, StringComparer.Ordinal)) throw new InvalidOperationException("INPUT_OPERATION_UNSUPPORTED");
        if (r.Operation is "move" or "click" or "doubleClick" or "rightClick" or "drag" or "scroll")
        {
            if (!Inside(r.Frame.Bounds, r.X, r.Y) || (r.Operation == "drag" && !Inside(r.Frame.Bounds, r.EndX, r.EndY))) throw new InvalidOperationException("INPUT_POINT_OUT_OF_BOUNDS");
        }
        if (r.Operation == "scroll" && (r.Amount == 0 || Math.Abs((long)r.Amount) > 1200)) throw new InvalidOperationException("SCROLL_LIMIT");
        if (r.Operation == "type" && (r.Text is null || r.Text.Length is < 1 or > MaxText || r.Text.Any(c => char.IsControl(c) && c != '\n' && c != '\t'))) throw new InvalidOperationException("TEXT_LIMIT_OR_CONTROL_CHARACTER");
        if (r.Operation == "chord" && !ApprovedChord(r.Chord)) throw new InvalidOperationException("CHORD_NOT_APPROVED");
        if (r.Operation == "wait" && r.WaitMs is < 0 or > MaxWaitMs) throw new InvalidOperationException("WAIT_LIMIT");
    }
    private static bool ApprovedChord(string[]? chord)
    {
        if (chord is null || chord.Length is < 1 or > 2 || chord.Any(k => !AllowedKeys.Contains(k))) return false;
        if (chord.Length == 1) return chord[0].ToUpperInvariant() is not "CTRL" and not "ALT" and not "SHIFT" and not "N";
        string a = chord[0].ToUpperInvariant(), b = chord[1].ToUpperInvariant();
        return (a == "CTRL" && b is "A" or "C" or "V" or "X" or "Z" or "Y" or "N") || (a == "SHIFT" && b == "TAB");
    }
    private static bool Inside(PhysicalRect r, int x, int y) => x >= r.X && y >= r.Y && (long)x < (long)r.X + r.Width && (long)y < (long)r.Y + r.Height;

    private static List<InputRecord> CreateRecords(InputRequest r)
    {
        var list = new List<InputRecord>();
        switch (r.Operation)
        {
            case "move": list.Add(MouseAt(r.Frame.Bounds, r.X, r.Y, 0)); break;
            case "click": Click(list, r.Frame.Bounds, r.X, r.Y, 0x0002, 0x0004); break;
            case "doubleClick": Click(list, r.Frame.Bounds, r.X, r.Y, 0x0002, 0x0004); Click(list, r.Frame.Bounds, r.X, r.Y, 0x0002, 0x0004); break;
            case "rightClick": Click(list, r.Frame.Bounds, r.X, r.Y, 0x0008, 0x0010); break;
            case "drag":
                // Explicit move-to-start, press, mid-drag move, end move, release: a real
                // midpoint movement event keeps drags observable by the target control.
                list.Add(MouseAt(r.Frame.Bounds, r.X, r.Y, 0));
                list.Add(MouseAt(r.Frame.Bounds, r.X, r.Y, 0x0002));
                list.Add(MouseAt(r.Frame.Bounds, r.X + (r.EndX - r.X) / 2, r.Y + (r.EndY - r.Y) / 2, 0));
                list.Add(MouseAt(r.Frame.Bounds, r.EndX, r.EndY, 0));
                list.Add(MouseAt(r.Frame.Bounds, r.EndX, r.EndY, 0x0004));
                break;
            case "scroll": list.Add(MouseAt(r.Frame.Bounds, r.X, r.Y, 0x0800, unchecked((uint)r.Amount))); break;
            case "type":
                foreach (char unit in r.Text!)
                {
                    if (unit == '\n') { list.Add(Key("ENTER", false)); list.Add(Key("ENTER", true)); }
                    else if (unit == '\t') { list.Add(Key("TAB", false)); list.Add(Key("TAB", true)); }
                    else { list.Add(new(1, 0, unit, 0x0004)); list.Add(new(1, 0, unit, 0x0006)); }
                }
                break;
            case "chord": foreach (var key in r.Chord!) list.Add(Key(key, false)); foreach (var key in r.Chord!.Reverse()) list.Add(Key(key, true)); break;
        }
        if (list.Count > 4096) throw new InvalidOperationException("INPUT_SEQUENCE_LIMIT");
        return list;
    }
    private static void Click(List<InputRecord> l, PhysicalRect b, int x, int y, uint down, uint up) { l.Add(MouseAt(b, x, y, down)); l.Add(MouseAt(b, x, y, up)); }
    /// <summary>Pure virtual-desktop absolute coordinate mapping, preserving negative
    /// multi-monitor origins and the 0..65535 absolute pointer normalization range.</summary>
    internal static (int X, int Y) VirtualDesktopAbsolute(int left, int top, int width, int height, int x, int y)
    {
        if (width <= 0 || height <= 0 || x < left || y < top || (long)x >= (long)left + width || (long)y >= (long)top + height) throw new InvalidOperationException("VIRTUAL_DESKTOP_GEOMETRY_UNVERIFIABLE");
        long relativeX = (long)x - left, relativeY = (long)y - top;
        int absoluteX = (int)Math.Clamp(Math.Round(relativeX * 65535d / Math.Max(1, width - 1)), 0, 65535);
        int absoluteY = (int)Math.Clamp(Math.Round(relativeY * 65535d / Math.Max(1, height - 1)), 0, 65535);
        return (absoluteX, absoluteY);
    }
    private static InputRecord MouseAt(PhysicalRect b, int x, int y, uint flags, uint data = 0)
    {
        int left = GetSystemMetrics(76), top = GetSystemMetrics(77), width = GetSystemMetrics(78), height = GetSystemMetrics(79);
        var (absoluteX, absoluteY) = VirtualDesktopAbsolute(left, top, width, height, x, y);
        // Every coordinate-bearing record must actually move the pointer. Without
        // MOUSEEVENTF_MOVE an absolute down/up (and the drag midpoint) applies at the
        // current cursor position, so a click/drag/scroll can land on the wrong target.
        return new(0, 0, 0, flags | 0x0001 | 0x8000 | 0x4000, absoluteX, absoluteY, data);
    }
    private static InputRecord Key(string key, bool up)
    {
        ushort vk = key.ToUpperInvariant() switch { "ENTER" => 0x0D, "TAB" => 0x09, "ESC" => 0x1B, "BACKSPACE" => 0x08, "DELETE" => 0x2E, "HOME" => 0x24, "END" => 0x23, "LEFT" => 0x25, "UP" => 0x26, "RIGHT" => 0x27, "DOWN" => 0x28, "CTRL" => 0x11, "SHIFT" => 0x10, "ALT" => 0x12, "F2" => 0x71, _ => (ushort)char.ToUpperInvariant(key[0]) };
        return new(1, vk, 0, up ? 0x0002u : 0u);
    }
    private void ReleaseAcceptedInputs(IReadOnlyList<InputRecord> records, int accepted)
    {
        // Derive cleanup only from the prefix Windows confirms it accepted. Never blanket-release keys/buttons.
        var active = new Dictionary<(uint Type, ushort Vk, ushort Scan, uint Button), InputRecord>();
        for (int i = 0; i < Math.Min(accepted, records.Count); i++)
        {
            var r = records[i];
            if (r.Type == 0)
            {
                uint button = r.Flags & 0x001E;
                if (button == 0x0002) active[(0, 0, 0, 0x0002)] = r with { Flags = 0x0004 };
                else if (button == 0x0008) active[(0, 0, 0, 0x0008)] = r with { Flags = 0x0010 };
                else if (button == 0x0004) active.Remove((0, 0, 0, 0x0002));
                else if (button == 0x0010) active.Remove((0, 0, 0, 0x0008));
            }
            else
            {
                bool unicode = (r.Flags & 0x0004) != 0, up = unicode ? (r.Flags & 0x0002) != 0 : (r.Flags & 0x0002) != 0;
                var key = (r.Type, r.Vk, r.Scan, 0u);
                if (up) active.Remove(key);
                else active[key] = r with { Flags = r.Flags | (unicode ? 0x0006u : 0x0002u) };
            }
        }
        if (active.Count != 0) try { _platform.Send(active.Values.ToArray()); } catch { }
    }

    [StructLayout(LayoutKind.Sequential)] private struct INPUT { public uint type; public InputUnion U; }
    [StructLayout(LayoutKind.Explicit)] private struct InputUnion { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; }
    [StructLayout(LayoutKind.Sequential)] private struct MOUSEINPUT { public int dx, dy; public uint mouseData, dwFlags, time; public UIntPtr dwExtraInfo; }
    [StructLayout(LayoutKind.Sequential)] private struct KEYBDINPUT { public ushort wVk, wScan; public uint dwFlags, time; public UIntPtr dwExtraInfo; }
    [DllImport("user32.dll", SetLastError = true)] private static extern uint SendInput(uint count, INPUT[] inputs, int size);
    [DllImport("user32.dll")] private static extern bool SetForegroundWindow(IntPtr hwnd);
    [DllImport("user32.dll")] private static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] private static extern bool PostMessage(IntPtr hwnd, uint msg, IntPtr wParam, IntPtr lParam);
    [DllImport("user32.dll")] private static extern int GetSystemMetrics(int index);

    internal sealed class WindowsInputPlatform : IInputPlatform
    {
        public void EnsureSafeDesktop(WindowIdentity target) => WindowObservation.EnsureSafeContext(target);
        public void EnsureNoUnapprovedModal(WindowIdentity target) => WindowObservation.EnsureNoCompetingWindow(target);
        public WindowEntry? Current(WindowIdentity identity) { try { return WindowObservation.ValidateCurrent(identity); } catch { return null; } }
        public void EnsureInteractionSurface(WindowEntry window, InputRequest request)
        {
            bool pointer = request.Operation is "move" or "click" or "doubleClick" or "rightClick" or "drag" or "scroll";
            bool foregroundRequired = request.Operation is not ("focus" or "detach");
            WindowObservation.EnsureInputSurface(window, pointer ? (request.X, request.Y) : null, request.Operation == "drag" ? (request.EndX, request.EndY) : null, foregroundRequired);
        }
        public bool Focus(long hwnd) { SetForegroundWindow(new IntPtr(hwnd)); return GetForegroundWindow().ToInt64() == hwnd; }
        public uint Send(IReadOnlyList<InputRecord> records)
        {
            var inputs = records.Select(r => new INPUT { type = r.Type, U = r.Type == 0 ? new InputUnion { mi = new MOUSEINPUT { dx = r.X, dy = r.Y, mouseData = r.MouseData, dwFlags = r.Flags, dwExtraInfo = (UIntPtr)r.ExtraInfo } } : new InputUnion { ki = new KEYBDINPUT { wVk = r.Vk, wScan = r.Scan, dwFlags = r.Flags, dwExtraInfo = (UIntPtr)r.ExtraInfo } } }).ToArray();
            uint count = SendInput((uint)inputs.Length, inputs, Marshal.SizeOf<INPUT>());
            return count;
        }
        public void Wait(int milliseconds, CancellationToken cancellationToken) => Task.Delay(milliseconds, cancellationToken).GetAwaiter().GetResult();
        public bool Close(long hwnd) => PostMessage(new IntPtr(hwnd), 0x0010, IntPtr.Zero, IntPtr.Zero);
    }
    private sealed class ClosedInputAuthorization : IInputAuthorization
    {
        internal static readonly ClosedInputAuthorization Instance = new();
        public bool Allows(InputRequest request) => false;
    }
    private sealed class ClosedObservationAuthorization : IObservationAuthorization
    {
        internal static readonly ClosedObservationAuthorization Instance = new();
        public bool Allows(string operation, string canonicalAppId, int processId, long processStartUtcTicks) => false;
    }
}
