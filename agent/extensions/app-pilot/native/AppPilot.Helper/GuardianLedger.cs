namespace AppPilot.Helper;

/// <summary>Small deterministic ownership ledger fed only by the guardian's low-level hooks.</summary>
internal sealed class GuardianLedger(int capacity, int maxEvents = 4096)
{
    private readonly HashSet<int> _baseline = [];
    private readonly HashSet<int> _held = [];
    private bool _conflict;
    private int _events;
    internal int HeldCount => _held.Count;
    internal bool Conflicted => _conflict;

    internal void SetBaseline(IEnumerable<int> codes)
    {
        foreach (int code in codes)
        {
            if (!InputBaseline.InDomain(code)) throw new ArgumentOutOfRangeException(nameof(codes));
            _baseline.Add(code);
        }
    }

    /// <returns>true when an observed ownership/security conflict requires uncertainty.</returns>
    internal bool Observe(int code, bool down, bool up, bool injected, bool tagged)
    {
        if (_conflict) return true;
        if (!GuardianInputCodes.IsLedgerIdentity(code))
        {
            // Only keyboard virtual keys and mouse buttons can be held ledger identities. Motion
            // and wheel are transient; a foreign injected transient event is still a takeover
            // signal, while our own tagged movement/wheel and physical movement are not holds.
            if (injected && !tagged) { _conflict = true; return true; }
            return false;
        }
        if (!injected)
        {
            // Unshielded physical input is a takeover signal. The guardian may suppress input only
            // through the explicit target shield path before this ledger is consulted; outside-target
            // input passes and is never inferred safe to ignore.
            _conflict = true;
            return true;
        }
        if (!tagged) { _conflict = true; return true; }
        if (!down && !up) return false;
        if (++_events > maxEvents) { _conflict = true; return true; }
        if (down)
        {
            // Baseline is a keyboard-only scan domain; mouse button identities never appear there.
            if ((GuardianInputCodes.IsKeyboard(code) && _baseline.Contains(code)) || (!_held.Contains(code) && _held.Count >= capacity)) _conflict = true;
            else _held.Add(code);
        }
        if (up) _held.Remove(code);
        return _conflict;
    }

    /// <summary>Returns only defensibly tagged holds; ambiguous state never triggers release.</summary>
    internal int[] ReleaseSnapshot() => _conflict ? [] : _held.Order().ToArray();
}
