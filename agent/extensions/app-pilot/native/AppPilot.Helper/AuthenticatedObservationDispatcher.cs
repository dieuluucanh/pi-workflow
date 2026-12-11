using System.Globalization;
using System.Runtime.CompilerServices;
using System.Security.Cryptography;
using System.Text;

namespace AppPilot.Helper;

/// <summary>Only signed discovery can create helper-local frame state; capture consumes its exact immutable target.</summary>
internal sealed class AuthenticatedObservationDispatcher(IAuthenticatedObservationBackend backend)
{
    private sealed record FrameState(WindowIdentity Identity, string FrameId, string Handle, PhysicalRect Bounds, uint DpiX, uint DpiY, string CapturedAtTicks, long ExpiresAtMs);
    private sealed class FrameLedger { internal readonly object Gate = new(); internal readonly Dictionary<string, FrameState> Frames = new(StringComparer.Ordinal); internal readonly Dictionary<string, FrameState> InputFrames = new(StringComparer.Ordinal); }
    private static readonly ConditionalWeakTable<AuthenticatedGrantVerifier, FrameLedger> Ledgers = new();
    private static Func<long> _clock = () => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
    internal static void SetClockForTests(Func<long>? clock) => _clock = clock ?? (() => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());
    private static FrameLedger LedgerFor(AuthenticatedGrantVerifier verifier) => Ledgers.GetValue(verifier, key =>
    {
        var ledger = new FrameLedger();
        key.Disposed += () => { lock (ledger.Gate) { ledger.Frames.Clear(); ledger.InputFrames.Clear(); } Ledgers.Remove(key); };
        return ledger;
    });

    /// <summary>Input may only reference a frame this verifier actually captured. The entry is
    /// one-use and expires with the short native input lifetime, mirroring the capture ledger.</summary>
    internal static void RequireCapturedInputFrame(AuthenticatedGrantVerifier verifier, AuthenticatedGrantVerifier.GrantWire wire, long now)
    {
        var ledger = LedgerFor(verifier);
        lock (ledger.Gate)
        {
            foreach (var expired in ledger.InputFrames.Where(pair => pair.Value.ExpiresAtMs <= now).Select(pair => pair.Key).ToArray()) ledger.InputFrames.Remove(expired);
            if (!ledger.InputFrames.TryGetValue(wire.FrameId, out var state)) throw new InvalidOperationException("UNOBSERVED_INPUT_FRAME");
            ledger.InputFrames.Remove(wire.FrameId);
            if (state.ExpiresAtMs <= now || wire.WindowHandle != state.Handle ||
                wire.ProcessId != state.Identity.ProcessId || wire.ProcessStartUtcTicks != state.Identity.ProcessStartUtcTicks.ToString(CultureInfo.InvariantCulture) ||
                !StringComparer.OrdinalIgnoreCase.Equals(wire.App, state.Identity.App.CanonicalId) || wire.X != state.Bounds.X || wire.Y != state.Bounds.Y ||
                wire.Width != state.Bounds.Width || wire.Height != state.Bounds.Height || wire.DpiX != state.DpiX || wire.DpiY != state.DpiY ||
                wire.CapturedAtUtcTicks != state.CapturedAtTicks) throw new InvalidOperationException("INPUT_FRAME_CONTEXT_MISMATCH");
        }
    }

    /// <summary>Test-only fixture registration for a verifier that did not run discovery on this process.</summary>
    internal static void RegisterInputFrameForTests(AuthenticatedGrantVerifier verifier, AuthenticatedGrantVerifier.GrantWire wire, long now)
    {
        var ledger = LedgerFor(verifier);
        lock (ledger.Gate)
        {
            var identity = new WindowIdentity(wire.ProcessId, long.Parse(wire.ProcessStartUtcTicks, CultureInfo.InvariantCulture), unchecked((long)ulong.Parse(wire.WindowHandle, CultureInfo.InvariantCulture)),
                new AppIdentity("win32", wire.App, wire.App, null));
            ledger.InputFrames[wire.FrameId] = new FrameState(identity, wire.FrameId, wire.WindowHandle, new PhysicalRect(wire.X, wire.Y, wire.Width, wire.Height), wire.DpiX, wire.DpiY, wire.CapturedAtUtcTicks, Math.Min(wire.ExpiresAtMs, now + 5000));
        }
    }

    internal object Dispatch(AuthenticatedGrantVerifier verifier, AuthenticatedGrantVerifier.GrantWire wire)
    {
        if (wire.Purpose == "discovery" && wire.Operation == "probe") return Probe(verifier, wire);
        if (wire.Purpose == "discovery") return Discover(verifier, wire);
        if (wire.Purpose == "observed-target") return CaptureObserved(verifier, wire);
        throw new InvalidOperationException("OBSERVATION_PURPOSE_NOT_SUPPORTED");
    }

    /// <summary>UIA-free input frame probe: exact window identity/geometry and a one-use InputFrames entry.</summary>
    private object Probe(AuthenticatedGrantVerifier verifier, AuthenticatedGrantVerifier.GrantWire wire)
    {
        if (wire.FrameId.Length != 0) throw new InvalidOperationException("PROBE_CANNOT_AUTHORIZE_CAPTURE");
        WindowIdentity target = ResolveExactProcess(wire);
        backend.EnsureTargetSet(target);
        var before = backend.ValidateCurrent(target);
        DemandLive(verifier, wire);
        var after = backend.ValidateCurrent(target);
        EnsureSameContext(before, after);
        backend.EnsureTargetSet(target);
        if (after.Monitor is null || after.Bounds.Width <= 0 || after.Bounds.Height <= 0 || after.Monitor.DpiX == 0 || after.Monitor.DpiY == 0)
            throw new InvalidOperationException("OBSERVED_FRAME_CONTEXT_UNVERIFIABLE");
        string captured = DateTime.UtcNow.Ticks.ToString(CultureInfo.InvariantCulture);
        string handle = unchecked((ulong)target.Handle).ToString(CultureInfo.InvariantCulture);
        string material = $"{handle}|{captured}|{after.Bounds.X}|{after.Bounds.Y}|{after.Bounds.Width}|{after.Bounds.Height}|{after.Monitor.DpiX}|{after.Monitor.DpiY}";
        string frameId = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(material))).ToLowerInvariant();
        var ledger = LedgerFor(verifier);
        lock (ledger.Gate)
        {
            long now = _clock();
            foreach (var expired in ledger.InputFrames.Where(pair => pair.Value.ExpiresAtMs <= now).Select(pair => pair.Key).ToArray()) ledger.InputFrames.Remove(expired);
            if (ledger.InputFrames.Count >= 32) throw new InvalidOperationException("INPUT_FRAME_STATE_LIMIT");
            ledger.InputFrames[frameId] = new FrameState(target, frameId, handle, after.Bounds, after.Monitor.DpiX, after.Monitor.DpiY, captured, Math.Min(wire.ExpiresAtMs, now + 5000));
        }
        return new WireProbe(new WireObservedTarget(frameId, handle, after.Bounds.X, after.Bounds.Y, after.Bounds.Width, after.Bounds.Height, after.Monitor.DpiX, after.Monitor.DpiY, captured), after.Foreground);
    }

    private object Discover(AuthenticatedGrantVerifier verifier, AuthenticatedGrantVerifier.GrantWire wire)
    {
        if (wire.Operation != "observe" || wire.FrameId.Length != 0) throw new InvalidOperationException("DISCOVERY_CANNOT_AUTHORIZE_CAPTURE");
        WindowIdentity target = ResolveExactProcess(wire);
        backend.EnsureTargetSet(target);
        var before = backend.ValidateCurrent(target);
        var snapshot = backend.Observe(target);
        DemandLive(verifier, wire);
        var after = backend.ValidateCurrent(target);
        EnsureSameContext(before, after);
        EnsureSameContext(snapshot.Window, after);
        backend.EnsureTargetSet(target);
        var observation = WireSnapshot.From(snapshot);
        if (observation.Truncated || observation.BlockedReason is not null) return new WireDiscovery(observation, null);
        if (after.Monitor is null || after.Bounds.Width <= 0 || after.Bounds.Height <= 0 || after.Monitor.DpiX == 0 || after.Monitor.DpiY == 0)
            throw new InvalidOperationException("OBSERVED_FRAME_CONTEXT_UNVERIFIABLE");
        string captured = DateTime.UtcNow.Ticks.ToString(CultureInfo.InvariantCulture);
        string handle = unchecked((ulong)target.Handle).ToString(CultureInfo.InvariantCulture);
        string material = $"{handle}|{captured}|{after.Bounds.X}|{after.Bounds.Y}|{after.Bounds.Width}|{after.Bounds.Height}|{after.Monitor.DpiX}|{after.Monitor.DpiY}";
        string frameId = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(material))).ToLowerInvariant();
        var ledger = LedgerFor(verifier);
        lock (ledger.Gate)
        {
            Prune(ledger);
            if (ledger.Frames.Count >= 32) throw new InvalidOperationException("OBSERVED_FRAME_STATE_LIMIT");
            ledger.Frames.Add(frameId, new FrameState(target, frameId, handle, after.Bounds, after.Monitor.DpiX, after.Monitor.DpiY, captured, wire.ExpiresAtMs));
        }
        return new WireDiscovery(observation, new(frameId, handle, after.Bounds.X, after.Bounds.Y, after.Bounds.Width, after.Bounds.Height, after.Monitor.DpiX, after.Monitor.DpiY, captured));
    }

    private object CaptureObserved(AuthenticatedGrantVerifier verifier, AuthenticatedGrantVerifier.GrantWire wire)
    {
        if (wire.Operation != "capture" || wire.FrameId.Length == 0) throw new InvalidOperationException("OBSERVED_TARGET_CONTRACT_INVALID");
        var ledger = Ledgers.GetValue(verifier, _ => new FrameLedger());
        FrameState state;
        lock (ledger.Gate)
        {
            Prune(ledger);
            if (!ledger.Frames.TryGetValue(wire.FrameId, out state!)) throw new InvalidOperationException("UNKNOWN_OR_STALE_OBSERVED_FRAME");
            ledger.Frames.Remove(wire.FrameId); // one-shot: replay is forbidden even if capture later fails
        }
        if (state.ExpiresAtMs <= _clock() || wire.WindowHandle != state.Handle ||
            wire.ProcessId != state.Identity.ProcessId || wire.ProcessStartUtcTicks != state.Identity.ProcessStartUtcTicks.ToString(CultureInfo.InvariantCulture) ||
            !StringComparer.OrdinalIgnoreCase.Equals(wire.App, state.Identity.App.CanonicalId) || wire.X != state.Bounds.X || wire.Y != state.Bounds.Y ||
            wire.Width != state.Bounds.Width || wire.Height != state.Bounds.Height || wire.DpiX != state.DpiX || wire.DpiY != state.DpiY || wire.CapturedAtUtcTicks != state.CapturedAtTicks)
            throw new InvalidOperationException("OBSERVED_TARGET_CONTEXT_MISMATCH");
        DemandLive(verifier, wire);
        backend.EnsureTargetSet(state.Identity);
        var before = backend.ValidateCurrent(state.Identity);
        EnsureState(state, before);
        var frame = backend.Capture(state.Identity);
        DemandLive(verifier, wire);
        var after = backend.ValidateCurrent(state.Identity);
        EnsureSameContext(before, after);
        EnsureState(state, after);
        backend.EnsureTargetSet(state.Identity);
        if (frame.Bounds != state.Bounds || frame.Monitor?.DpiX != state.DpiX || frame.Monitor?.DpiY != state.DpiY)
            throw new InvalidOperationException("CAPTURE_RESULT_CONTEXT_MISMATCH");
        // The captured frame (not the discovery frame) is the only frame an input may bind to.
        var inputLedger = LedgerFor(verifier);
        lock (inputLedger.Gate)
        {
            foreach (var expired in inputLedger.InputFrames.Where(pair => pair.Value.ExpiresAtMs <= _clock()).Select(pair => pair.Key).ToArray()) inputLedger.InputFrames.Remove(expired);
            var inputState = new FrameState(state.Identity, frame.FrameId, state.Handle, frame.Bounds, frame.Monitor!.DpiX, frame.Monitor.DpiY, frame.CapturedAtUtcTicks.ToString(CultureInfo.InvariantCulture), Math.Min(wire.ExpiresAtMs, _clock() + 5000));
            inputLedger.InputFrames[frame.FrameId] = inputState;
        }
        return frame;
    }

    private WindowIdentity ResolveExactProcess(AuthenticatedGrantVerifier.GrantWire wire)
    {
        if (wire.Operation != "observe" && wire.Operation != "probe" || !long.TryParse(wire.ProcessStartUtcTicks, NumberStyles.None, CultureInfo.InvariantCulture, out long processStart))
            throw new InvalidOperationException("APPROVED_PROCESS_LIFETIME_INVALID");
        var candidates = backend.EnumerateProcess(wire.App, wire.ProcessId, processStart);
        WindowEntry? match = null;
        if (wire.WindowHandle == "0")
        {
            if (candidates.Count != 1) throw new InvalidOperationException(candidates.Count == 0 ? "APPROVED_TARGET_WINDOW_NOT_FOUND" : "AMBIGUOUS_APPROVED_TARGET_WINDOW");
            match = candidates[0];
        }
        else
        {
            foreach (var candidate in candidates)
            {
                if (candidate.Identity.Handle.ToString(CultureInfo.InvariantCulture) != wire.WindowHandle) continue;
                if (match is not null) throw new InvalidOperationException("AMBIGUOUS_APPROVED_TARGET_WINDOW");
                match = candidate;
            }
            if (match is null) throw new InvalidOperationException("APPROVED_TARGET_WINDOW_NOT_FOUND");
        }
        var identity = match.Identity;
        if (identity.ProcessId != wire.ProcessId || identity.ProcessStartUtcTicks != processStart || identity.Handle == 0 ||
            !StringComparer.OrdinalIgnoreCase.Equals(identity.App.CanonicalId, wire.App)) throw new InvalidOperationException("APPROVED_TARGET_IDENTITY_MISMATCH");
        return identity;
    }
    private static void EnsureState(FrameState state, WindowEntry entry)
    {
        if (entry.Identity != state.Identity || entry.Bounds != state.Bounds || entry.Monitor?.DpiX != state.DpiX || entry.Monitor?.DpiY != state.DpiY)
            throw new InvalidOperationException("OBSERVED_TARGET_MOVED_OR_REUSED");
    }
    private static void EnsureSameContext(WindowEntry a, WindowEntry b)
    {
        if (a.Identity != b.Identity || a.Bounds != b.Bounds || a.Monitor?.DpiX != b.Monitor?.DpiX || a.Monitor?.DpiY != b.Monitor?.DpiY)
            throw new InvalidOperationException("FRAME_CHANGED_DURING_OBSERVATION");
    }
    internal static int FrameStateCountForTests(AuthenticatedGrantVerifier verifier)
    {
        var ledger = LedgerFor(verifier);
        lock (ledger.Gate) { Prune(ledger); return ledger.Frames.Count; }
    }

    private static void Prune(FrameLedger ledger)
    {
        long now = _clock();
        foreach (string key in ledger.Frames.Where(pair => pair.Value.ExpiresAtMs <= now).Select(pair => pair.Key).ToArray()) ledger.Frames.Remove(key);
    }
    private static void DemandLive(AuthenticatedGrantVerifier verifier, AuthenticatedGrantVerifier.GrantWire expected)
    {
        if (!verifier.TryGetLiveAdmission(out var live) || live is null || live.Sequence != expected.Sequence || live.Nonce != expected.Nonce || !Equals(live, expected))
            throw new InvalidOperationException("NATIVE_AUTHORIZATION_EXPIRED_DURING_OBSERVATION");
    }
}
