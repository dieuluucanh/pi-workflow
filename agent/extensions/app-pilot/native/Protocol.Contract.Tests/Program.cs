using System.Diagnostics;
using AppPilot.Helper;

// Test executable only. Links the production framed dispatchers and codecs but no Win32 backend.
using var process = Process.GetCurrentProcess();
using var input = Console.OpenStandardInput();
using var output = Console.OpenStandardOutput();
string ticks = NativeWire.Decimal(process.StartTime.ToUniversalTime().Ticks);
return args switch
{
    [] => await new WorkerDispatcher(process.Id, ticks, auth => new SyntheticObservation(auth),
        init => new SyntheticBinding(init), SyntheticBinding.Dispatch).RunAsync(input, output),
    ["--input-guardian"] => await new GuardianDispatcher(process.Id, ticks,
        hello => Task.FromResult<IGuardianBackend>(new SyntheticGuardian(hello))).RunAsync(input, output),
    _ => 2
};

sealed class SyntheticObservation(IObservationAuthorization authorization) : IAuthenticatedObservationBackend
{
    private const int TargetPid = 42;
    private const long TargetTicks = 9223372036854775806;
    private const long FrameTicks = 9223372036854775807;
    private static readonly PhysicalRect Bounds = new(-5, 2, 1, 1);
    private static readonly MonitorInfo Monitor = new("synthetic", new(-100, 0, 200, 100), 144, 120);
    private static readonly UiaNode Node = new(0, "ControlType.Edit", "test-only password", true, false, Bounds);
    private static WindowEntry Window(WindowIdentity id) => new(id, "test-only title", true, false, true, false, Bounds, Monitor);
    public IReadOnlyList<WindowEntry> EnumerateProcess(string app, int processId, long processStartUtcTicks)
    {
        if (processId != TargetPid || processStartUtcTicks != TargetTicks || !authorization.Allows("enumerate", app, processId, processStartUtcTicks)) return [];
        return [Window(new(TargetPid, TargetTicks, -1, new("win32", app, app, null)))];
    }
    public WindowEntry ValidateCurrent(WindowIdentity identity) => Window(identity);
    public void EnsureTargetSet(WindowIdentity identity) { }
    public Snapshot Observe(WindowIdentity identity)
    {
        if (!authorization.Allows("observe", identity.App.CanonicalId, identity.ProcessId, identity.ProcessStartUtcTicks)) throw new InvalidOperationException();
        return identity.App.CanonicalId switch
        {
            "synthetic-refused" => throw new InvalidOperationException("fixture observation refusal"),
            "synthetic-truncated" => new(Window(identity), Enumerable.Repeat(Node, 300).ToArray(), false, null),
            "synthetic-byte-limit" => new(Window(identity), Enumerable.Repeat(Node with { ControlType = new string('<', 512) }, 256).ToArray(), false, null),
            "synthetic-late" => SlowObservation(identity),
            _ => new(Window(identity), [Node], false, null)
        };
    }
    private static Snapshot SlowObservation(WindowIdentity identity)
    {
        Thread.Sleep(3000);
        return new(Window(identity), [Node], false, null);
    }
    public CapturedFrame Capture(WindowIdentity identity)
    {
        if (!authorization.Allows("capture", identity.App.CanonicalId, identity.ProcessId, identity.ProcessStartUtcTicks)) throw new InvalidOperationException();
        return new(new string('b', 64), FrameTicks, Bounds, Monitor, 1, 1, "image/png",
            Convert.FromBase64String("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j5ioAAAAASUVORK5CYII="), 1, [Bounds],
            "uia-only; non-hwnd-overlay-and-custom-canvas-coverage-unknown");
    }
}

sealed class SyntheticBinding(GrantInitialization init) : IWorkerGuardianBinding
{
    private long _sequence;
    private (int Grant, string Action, string FrameId, string Digest)? _arm;
    public bool Stage(string owner, string session, long generation, long sequence, long grantSequence, string action, string frameId, string payloadDigest, string tag)
    {
        if (owner != init.Owner || session != init.Session || generation != init.GuardianGeneration || sequence != _sequence + 1 ||
            tag != init.GuardianTag || !GuardianControl.InputActions.Contains(action)) return false;
        _sequence = sequence; _arm = (checked((int)grantSequence), action, frameId, payloadDigest);
        return true;
    }
    internal static InputResult Dispatch(AuthenticatedGrantVerifier verifier, AuthenticatedGrantVerifier.GrantWire wire, IWorkerGuardianBinding guardian)
    {
        var synthetic = (SyntheticBinding)guardian;
        var arm = synthetic._arm; synthetic._arm = null;
        if (!verifier.TryGetLiveAdmission(out var live) || live != wire || arm != (wire.Sequence, "click", wire.FrameId, wire.PayloadDigest))
            return new(InputDelivery.NotDelivered, "NATIVE_INPUT_BLOCKED");
        return wire.App switch
        {
            "synthetic-refused" => new(InputDelivery.NotDelivered, "NATIVE_INPUT_BLOCKED"),
            "synthetic-no-input" => new(InputDelivery.NoInput, "NO_INPUT"),
            "synthetic-uncertain" => new(InputDelivery.Uncertain, "SENDINPUT_PARTIAL_UNCERTAIN"),
            "synthetic-cleanup-uncertain" => throw new IOException("synthetic dispatch failure"),
            _ => new(InputDelivery.Delivered, "INPUT_DELIVERED")
        };
    }
    public void Dispose() => _arm = null;
}

sealed class SyntheticGuardian(GuardianControl hello) : IGuardianBackend
{
    private long _sequence;
    private bool _clean;
    private readonly Task _pending = new TaskCompletionSource().Task;
    public GuardianControl Identity { get; } = hello with { OwnerStartUtcTicks = "9223372036854775805" };
    public string Tag => "fedcba9876543210";
    public int HeldCount => Certain ? 0 : 1;
    public bool Certain => _clean && hello.Session != "cleanup-uncertain";
    public Task WorkerDied => _pending;
    public Task EmergencyStop => _pending;
    public Task TakeoverOrContextLost => _pending;
    public bool IsOwnerAndWorkerCurrent() => !_clean;
    public bool ArmShield(string windowHandle, int processId, string processStartUtcTicks) => !_clean;
    public void DisarmShield() { }
    public bool ArmSequence(long sequence, string action, string frameId, long grantSequence, string payloadDigest)
    {
        if (_clean || sequence != _sequence + 1) return false;
        _sequence = sequence;
        return true;
    }
    public void Cleanup() => _clean = true;
    public void StopOwnedWorker() { }
    public void Dispose() { }
}
