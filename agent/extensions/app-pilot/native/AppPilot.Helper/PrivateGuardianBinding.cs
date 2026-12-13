using AppPilot.Helper;

namespace AppPilot.Helper;

/// <summary>Per-worker binding installed by the owner's bounded grant-init control frame.
/// Per-action arm data arrives only on the owner/session-framed grant-admission route.</summary>
internal sealed class PrivateGuardianBinding : IGuardianInputBinding, IWorkerGuardianBinding
{
    private readonly string _owner, _session;
    private readonly long _generation;
    private readonly ulong _tag;
    private readonly System.Diagnostics.Process _guardianProcess;
    private readonly string _guardianStartUtcTicks;
    private readonly Func<DateTime> _utcNow;
    private long _lastSequence;
    private long _armedSequence;
    private string _armedAction = "", _armedFrame = "", _armedDigest = "";
    private long _armedGrantSequence;
    private DateTime _armedUntilUtc;
    private bool _ready = true;

    internal PrivateGuardianBinding(string owner, string session, long generation, string tag, int workerPid, string workerStartUtcTicks, int guardianPid, string guardianStartUtcTicks, Func<DateTime>? utcNow = null)
    {
        if (owner.Length != 64 || owner.Any(c => !Uri.IsHexDigit(c)) || session.Length is < 1 or > 128 || generation < 1 ||
            !long.TryParse(workerStartUtcTicks, System.Globalization.NumberStyles.None, System.Globalization.CultureInfo.InvariantCulture, out _) || workerPid != Environment.ProcessId ||
            System.Diagnostics.Process.GetCurrentProcess().StartTime.ToUniversalTime().Ticks.ToString(System.Globalization.CultureInfo.InvariantCulture) != workerStartUtcTicks)
            throw new InvalidDataException("PRIVATE_GUARDIAN_BINDING_INVALID");
        if (guardianPid < 1 || !long.TryParse(guardianStartUtcTicks, System.Globalization.NumberStyles.None, System.Globalization.CultureInfo.InvariantCulture, out _)) throw new InvalidDataException("PRIVATE_GUARDIAN_PROCESS_IDENTITY_INVALID");
        _guardianProcess = System.Diagnostics.Process.GetProcessById(guardianPid);
        _guardianStartUtcTicks = guardianStartUtcTicks;
        if (!GuardianCurrent()) { _guardianProcess.Dispose(); throw new InvalidDataException("PRIVATE_GUARDIAN_PROCESS_NOT_LIVE"); }
        _owner = owner; _session = session; _generation = generation; _tag = ParseTag(tag); _utcNow = utcNow ?? (() => DateTime.UtcNow);
    }

    public bool Stage(string owner, string session, long generation, long sequence, long grantSequence, string action, string frameId, string payloadDigest, string tag)
    {
        if (!IsReady || owner != _owner || session != _session || generation != _generation || sequence != _lastSequence + 1 ||
            grantSequence < 1 || !InputActions.Contains(action) || string.IsNullOrWhiteSpace(frameId) || frameId.Length > 256 || !System.Text.RegularExpressions.Regex.IsMatch(payloadDigest, "^[a-f0-9]{64}$") || ParseTagSafe(tag) != _tag) return LoseBinding();
        _lastSequence = sequence; _armedSequence = sequence; _armedGrantSequence = grantSequence; _armedAction = action; _armedFrame = frameId; _armedDigest = payloadDigest;
        _armedUntilUtc = _utcNow().AddSeconds(1);
        return true;
    }

    private static readonly HashSet<string> InputActions = new(StringComparer.Ordinal) { "focus", "move", "click", "doubleClick", "rightClick", "drag", "scroll", "type", "chord" };
    public bool IsReady => _ready && GuardianCurrent();
    public ulong VerifiedTag => IsReady ? _tag : 0;
    public bool Arm(InputRequest request)
    {
        // An expired arm window is retryable: the guardian is still alive and a fresh
        // sequence can arm again. Only a lost guardian/identity or a mismatched request
        // permanently loses the binding.
        if (!IsReady || _armedSequence == 0) return LoseBinding();
        if (_utcNow() > _armedUntilUtc) { Disarm(); return false; }
        if (request.Operation != _armedAction || request.Frame.FrameId != _armedFrame) return LoseBinding();
        _armedSequence = 0; _armedGrantSequence = 0; _armedAction = ""; _armedFrame = ""; _armedDigest = "";
        return true;
    }
    public void Disarm() { _armedSequence = 0; _armedGrantSequence = 0; _armedAction = ""; _armedFrame = ""; _armedDigest = ""; }
    private bool LoseBinding() { _ready = false; Disarm(); return false; }
    private bool GuardianCurrent()
    {
        try { _guardianProcess.Refresh(); return !_guardianProcess.HasExited && _guardianProcess.StartTime.ToUniversalTime().Ticks.ToString(System.Globalization.CultureInfo.InvariantCulture) == _guardianStartUtcTicks; }
        catch { _ready = false; return false; }
    }
    private static ulong ParseTag(string value) => value.Length == 16 && ulong.TryParse(value, System.Globalization.NumberStyles.HexNumber, System.Globalization.CultureInfo.InvariantCulture, out ulong tag) && tag != 0 ? tag : throw new InvalidDataException("PRIVATE_GUARDIAN_TAG_INVALID");
    private static ulong ParseTagSafe(string value) { try { return ParseTag(value); } catch { return 0; } }
    public void Dispose() { _ready = false; Disarm(); _guardianProcess.Dispose(); }
}
