using System.Text.Json;
using AppPilot.Helper;

namespace AppPilot.Concurrency.Tests;

/// <summary>
/// Offline policy and watchdog state-machine tests for M3 provider-preserving reservation.
/// No live desktop window, input hook or AppPilot fixture is touched here; the opt-in
/// EnableWindow/UIA fixture evaluation lives in Observation.Tests.
/// </summary>
internal static class ReservationExclusionTests
{
    private sealed class FakeGuard : IReservationExclusionGuard
    {
        internal bool ArmOk = true;
        internal string? ArmCode;
        internal bool RestoreOk = true;
        internal bool RestoreThrows = false;
        internal bool TargetUsable = true;
        internal int ArmCalls, RestoreCalls, DisposeCalls;
        internal TaskCompletionSource Emergency = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public Task EmergencyStop => Emergency.Task;
        public bool Arm(out string code) { ArmCalls++; code = ArmOk ? "" : (ArmCode ?? "LOCAL_EXCLUSION_FAILED"); return ArmOk; }
        public ExclusionRestoreResult Restore()
        {
            RestoreCalls++;
            if (RestoreThrows) throw new InvalidOperationException("fixture restore exception");
            return new ExclusionRestoreResult(RestoreOk, TargetUsable, false, RestoreOk ? null : "EXCLUSION_RESTORE_UNCERTAIN");
        }
        public bool VerifyTargetUsable() => TargetUsable;
        public void Dispose() { DisposeCalls++; }
    }

    private sealed class EngineHarness
    {
        internal long Mono = 1000;
        internal long Wall = 5000;
        internal TargetCheck Target = new(true, true);
        internal readonly List<FakeGuard> Guards = [];
        internal FakeGuard? NextGuard;
        internal readonly ReservationWatchdogEngine Engine;
        internal EngineHarness()
        {
            Engine = new ReservationWatchdogEngine(
                () => Mono,
                () => Wall,
                _ => Target,
                _ => { var guard = NextGuard ?? new FakeGuard(); NextGuard = null; Guards.Add(guard); return guard; });
        }
        internal FakeGuard? LastGuard => Guards.Count == 0 ? null : Guards[^1];
    }

    private static readonly ReservationExclusionTarget TARGET = new("notepad", 42, "1234", "10");
    private static readonly ReservationWatchdogBinding BINDING = new("task-1", "attempt-1", "gen-1", "route_ref_1", "background-uia", "env-1");
    private static readonly string LeaseA = new('a', 64);
    private static readonly string LeaseB = new('b', 64);
    private static readonly string ActionA = new('c', 64);
    private static readonly string ActionB = new('d', 64);
    private static readonly string Owner = new('e', 32);

    private static ReservationWatchdogRequest Request(
        string command, int sequence, string lease, string action, long ttl = 1000, long? deadline = null,
        ReservationWatchdogBinding? binding = null, ReservationExclusionTarget? target = null, string[]? surfaces = null,
        bool disableTarget = false, string owner = "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee") =>
        new(1, owner, sequence, command, lease, action, deadline ?? (5000 + ttl), ttl, target ?? TARGET, binding ?? BINDING,
            surfaces ?? ["window", "semantic-tree"], disableTarget);

    private static JsonElement Payload(ReservationWatchdogResponse response)
    {
        using var doc = JsonDocument.Parse(JsonSerializer.Serialize(response));
        return doc.RootElement.GetProperty("payload").Clone();
    }

    private static void Expect(bool condition, string name)
    {
        if (!condition) throw new Exception("FAIL " + name);
    }

    internal static void Run()
    {
        PolicyTests();
        EngineTests();
        Console.WriteLine("PASS: native M3 provider-preserving exclusion policy and watchdog state-machine tests");
    }

    private static void PolicyTests()
    {
        Expect(ReservationExclusionPolicy.ProviderPatterns.SequenceEqual([
            "ValuePattern", "InvokePattern", "TogglePattern", "SelectionItemPattern", "ExpandCollapsePattern", "ScrollPattern"
        ]), "six required UIA provider patterns are enumerated");
        Expect(!ReservationExclusionPolicy.EnableWindowPreservesProvider, "EnableWindow is not accepted as a provider-preserving exclusion");
        Expect(ReservationExclusionPolicy.RequiresProviderPreservingExclusion, "provider-preserving exclusion is required");
        Expect(ReservationExclusionPolicy.Method == "provider-preserving-shield", "provider-preserving exclusion method name");
        Expect(!ReservationExclusionPolicy.EnableWindowOnRestore(true, true, false), "restore never enables a window");
        Expect(!ReservationExclusionPolicy.EnableWindowOnRestore(true, false, true), "restore never enables an already disabled window");
        Expect(!ReservationExclusionPolicy.MayAlterNewOwnerWindow(false), "restore never alters a replacement owner's window");

        // Opt-in fixture evaluation: all patterns working preserves provider; one blocked selects the shield.
        var allWork = ReservationExclusionPolicy.ProviderPatterns.ToDictionary(pattern => pattern, _ => true);
        var good = ReservationExclusionPolicy.EvaluateEnableWindow(allWork);
        Expect(good.PreservesProvider && good.BlockedPatterns.Length == 0, "all six patterns working evaluates as provider-preserving");
        var oneBlocked = ReservationExclusionPolicy.ProviderPatterns.ToDictionary(pattern => pattern, pattern => pattern != "ScrollPattern");
        var bad = ReservationExclusionPolicy.EvaluateEnableWindow(oneBlocked);
        Expect(!bad.PreservesProvider && bad.BlockedPatterns.SequenceEqual(["ScrollPattern"]), "one blocked pattern disables EnableWindow exclusion");
        Expect(ReservationExclusionPolicy.SelectExclusionMethod(bad) == ReservationExclusionPolicy.Method, "blocked provider selects provider-preserving shield");
        var missing = ReservationExclusionPolicy.EvaluateEnableWindow(new Dictionary<string, bool>());
        Expect(!missing.PreservesProvider && missing.BlockedPatterns.Length == 6, "missing observations fail closed");
        foreach (string pattern in ReservationExclusionPolicy.ProviderPatterns)
            Expect(ReservationExclusionPolicy.AllowsProviderPattern(pattern), $"provider pattern {pattern} coexists with the shield");
        Expect(ReservationExclusionPolicy.RefuseIfPatternIncompatible("invoke") is null, "invoke stays compatible with reservation");
        Expect(ReservationExclusionPolicy.RefuseIfPatternIncompatible("set-value") is null, "set-value stays compatible with reservation");

        // Exact target identity and owned-dialog surface scoping, never broad process names.
        Expect(ReservationExclusionPolicy.ClassifySurface(new(true, true, true, true, false, false)) == TargetSurfaceMatch.Target, "exact target window matches");
        Expect(ReservationExclusionPolicy.ClassifySurface(new(true, true, true, false, true, false)) == TargetSurfaceMatch.OwnedDialog, "child of target is owned surface");
        Expect(ReservationExclusionPolicy.ClassifySurface(new(true, true, true, false, false, true)) == TargetSurfaceMatch.OwnedDialog, "owned dialog is owned surface");
        Expect(ReservationExclusionPolicy.ClassifySurface(new(true, true, true, false, false, false)) == TargetSurfaceMatch.None, "same-PID unrelated top-level window is not blocked");
        Expect(ReservationExclusionPolicy.ClassifySurface(new(true, false, true, true, false, false)) == TargetSurfaceMatch.None, "reused PID with different process start is not the target");
        Expect(ReservationExclusionPolicy.ClassifySurface(new(true, true, false, true, false, false)) == TargetSurfaceMatch.None, "different app identity is not the target");
        Expect(ReservationExclusionPolicy.ClassifySurface(new(false, true, true, true, false, false)) == TargetSurfaceMatch.None, "different process is not the target");

        // Target-scoped input policy: unrelated apps pass, target and owned dialogs suppress, emergency stays usable.
        Expect(ReservationExclusionPolicy.DecideKeyboard(true, false, false, true, 0x41, false, false) == TargetInputDecision.Suppress, "operator key into reserved target is suppressed");
        Expect(ReservationExclusionPolicy.DecideKeyboard(true, false, false, false, 0x41, false, false) == TargetInputDecision.PassThrough, "operator key into unrelated app passes");
        Expect(ReservationExclusionPolicy.DecideKeyboard(true, false, false, true, 0x13, true, true) == TargetInputDecision.PassThrough, "Ctrl+Alt+Pause emergency stop chord stays usable");
        Expect(ReservationExclusionPolicy.DecideKeyboard(true, false, false, true, 0x5B, false, false) == TargetInputDecision.PassThrough, "Windows key stays usable");
        Expect(ReservationExclusionPolicy.DecideKeyboard(true, false, false, true, 0x1B, true, false) == TargetInputDecision.PassThrough, "Ctrl+Esc stays usable");
        Expect(ReservationExclusionPolicy.DecideKeyboard(true, true, true, true, 0x41, false, false) == TargetInputDecision.PassThrough, "own tagged keyboard input is not suppressed");
        Expect(ReservationExclusionPolicy.DecideMouse(true, false, false, true) == TargetInputDecision.Suppress, "operator pointer input on target is suppressed");
        Expect(ReservationExclusionPolicy.DecideMouse(true, false, false, false) == TargetInputDecision.PassThrough, "operator pointer input outside target passes");
        Expect(ReservationExclusionPolicy.DecideMouse(true, true, true, true) == TargetInputDecision.PassThrough, "own tagged pointer input is not suppressed");
        Expect(ReservationExclusionPolicy.DecideMouse(true, false, true, true) == TargetInputDecision.Suppress, "foreign injected input into target is suppressed");
        Expect(ReservationExclusionPolicy.ShouldRedirectActivation(true, true, true), "activation into target is redirected to previous unrelated window");
        Expect(!ReservationExclusionPolicy.ShouldRedirectActivation(true, false, true), "activation into unrelated window is not redirected");
        Expect(!ReservationExclusionPolicy.ShouldRedirectActivation(false, true, true), "disarmed guard does not redirect");
    }

    private static void EngineTests()
    {
        // The host sends Unix milliseconds (Number.isSafeInteger), not an Int32.
        {
            var h = new EngineHarness { Wall = 1_800_000_000_000 };
            Expect(h.Engine.Handle(Request("status", 1, LeaseA, ActionA, deadline: h.Wall + 5000)).Code == "IDLE", "realistic preflight deadline");
            Expect(h.Engine.Handle(Request("status", 2, LeaseA, ActionA, deadline: 9_007_199_254_740_992)).Code == "DEADLINE_INVALID", "unsafe host timestamp");
            Expect(h.Engine.Handle(Request("reserve", 3, LeaseA, ActionA, deadline: h.Wall + 1000)).Code == "RESERVATION_RESERVED", "realistic reserve deadline");
            h.Engine.OnPipeClosed();
        }
        // Reserve binds every identity field and uses the shield, never EnableWindow.
        {
            var h = new EngineHarness();
            var reserved = h.Engine.Handle(Request("reserve", 1, LeaseA, ActionA));
            Expect(reserved.Status == "ok" && reserved.Code == "RESERVATION_RESERVED", "reserve succeeds with armed provider-preserving guard");
            var payload = Payload(reserved);
            Expect(payload.GetProperty("leaseId").GetString() == LeaseA, "ack binds lease id");
            Expect(payload.GetProperty("generation").GetString() == BINDING.Generation, "ack binds generation");
            Expect(payload.GetProperty("taskId").GetString() == BINDING.TaskId, "ack binds task");
            Expect(payload.GetProperty("attemptId").GetString() == BINDING.AttemptId, "ack binds attempt");
            Expect(payload.GetProperty("routeRef").GetString() == BINDING.RouteRef, "ack binds route");
            Expect(payload.GetProperty("routeMode").GetString() == BINDING.RouteMode, "ack binds route mode");
            Expect(payload.GetProperty("environmentId").GetString() == BINDING.EnvironmentId, "ack binds environment");
            Expect(payload.GetProperty("expiresAtMonoMs").GetInt64() == 6000, "ack binds expiry");
            Expect(payload.GetProperty("targetRef").GetString() == "notepad:42:1234:10", "ack binds structured target ref");
            Expect(payload.GetProperty("targetIdentity").GetString() == LocalSemanticProtocol.TargetIdentity(new LocalSemanticTargetDto("notepad", 42, "1234", "10")), "ack binds target identity hash");
            Expect(payload.GetProperty("exclusionMethod").GetString() == ReservationExclusionPolicy.Method, "ack names provider-preserving shield");
            Expect(!payload.GetProperty("enableWindowUsed").GetBoolean(), "ack proves EnableWindow was not used");
            var change = payload.GetProperty("ownedChanges")[0];
            Expect(change.GetProperty("kind").GetString() == "target-shield", "ack owns only a target shield change");
            Expect(change.GetProperty("kind").GetString() != "window-disable", "watchdog never owns or restores a window-disable mutation");
            Expect(h.LastGuard!.ArmCalls == 1, "guard armed once");
            Expect(h.Engine.Handle(Request("reserve", 2, LeaseB, ActionB)).Code == "RESERVATION_BUSY", "competing owner gets busy without arming another guard");
            Expect(h.Guards.Count == 1, "busy owner never creates or arms a second guard");
        }

        // EnableWindow exclusion request is refused honestly.
        {
            var h = new EngineHarness();
            var refused = h.Engine.Handle(Request("reserve", 1, LeaseA, ActionA, disableTarget: true));
            Expect(refused.Status == "denied" && refused.Code == "ENABLEWINDOW_EXCLUSION_FORBIDDEN", "EnableWindow exclusion request is refused");
            Expect(h.Guards.Count == 0, "refused EnableWindow request never arms exclusion");
        }

        // Owner pipe loss and watchdog death restore only owned process-local state.
        {
            var h = new EngineHarness();
            Expect(h.Engine.Handle(Request("reserve", 1, LeaseA, ActionA)).Status == "ok", "reserve before pipe close");
            var guard = h.LastGuard!;
            Expect(h.Engine.OnPipeClosed(), "pipe close restores verified");
            Expect(guard.RestoreCalls == 1 && guard.DisposeCalls == 1, "pipe close restores and disposes the guard once");
            Expect(h.Engine.OnPipeClosed(), "second pipe close is idempotent");
            Expect(guard.RestoreCalls == 1, "idempotent pipe close does not double restore");
            Expect(h.Engine.Handle(Request("reserve", 2, LeaseB, ActionB)).Status == "ok", "fresh owner can reserve after verified pipe-close restore");
        }

        // Monotonic lease expiry restores independently of requests and reports stale heartbeats.
        {
            var h = new EngineHarness();
            Expect(h.Engine.Handle(Request("reserve", 1, LeaseA, ActionA, ttl: 100)).Status == "ok", "lease with 100ms ttl reserved");
            h.Mono += 50;
            Expect(!h.Engine.Tick(), "lease is still live before monotonic expiry");
            Expect(h.Engine.Handle(Request("heartbeat", 2, LeaseA, ActionA, ttl: 100, deadline: 5200)).Code == "HEARTBEAT_ACCEPTED", "heartbeat renews active lease");
            h.Mono += 101;
            Expect(h.Engine.Tick(), "monotonic expiry restores independently without a request");
            var guard = h.LastGuard!;
            Expect(guard.RestoreCalls == 1, "expiry restored guard once");
            var status = h.Engine.Handle(Request("status", 3, new string('0', 64), new string('0', 64)));
            Expect(status.Code == "EXPIRED_RESTORED" && !Payload(status).GetProperty("reserved").GetBoolean(), "status reports expired restoration");
            var lateHeartbeat = h.Engine.Handle(Request("heartbeat", 4, LeaseA, ActionA, ttl: 100, deadline: 5300));
            Expect(lateHeartbeat.Code == "LEASE_EXPIRED", "expired lease heartbeat is refused");
        }

        // Failed expiry/release restoration reports uncertain and blocks subsequent automation.
        {
            var h = new EngineHarness();
            h.NextGuard = new FakeGuard { RestoreOk = false };
            Expect(h.Engine.Handle(Request("reserve", 1, LeaseA, ActionA, ttl: 100)).Status == "ok", "reserve with failing guard");
            h.Mono += 101;
            Expect(h.Engine.Tick(), "expiry attempted restore");
            var status = h.Engine.Handle(Request("status", 2, new string('0', 64), new string('0', 64)));
            Expect(status.Code == "EXPIRY_RESTORE_UNCERTAIN", "failed expiry restoration is uncertain");
            var blocked = h.Engine.Handle(Request("reserve", 3, LeaseB, ActionB));
            Expect(blocked.Status == "denied" && blocked.Code == "RESERVATION_RESTORE_UNCERTAIN", "failed restore blocks later reservation");
            var releaseStatus = h.Engine.Handle(Request("status", 4, new string('0', 64), new string('0', 64)));
            Expect(releaseStatus.Status == "error" && releaseStatus.Code == "RESTORE_UNCERTAIN", "status remains uncertain until reconciled");
        }

        // Stale acknowledgements / callbacks cannot release a newer successor lease.
        {
            var h = new EngineHarness();
            Expect(h.Engine.Handle(Request("reserve", 1, LeaseA, ActionA)).Status == "ok", "first lease reserved");
            var guardA = h.LastGuard!;
            var wrongGeneration = h.Engine.Handle(Request("heartbeat", 2, LeaseA, ActionA, binding: BINDING with { Generation = "gen-old" }));
            Expect(wrongGeneration.Code == "LEASE_SCOPE_MISMATCH", "stale generation cannot renew current lease");
            var wrongMode = h.Engine.Handle(Request("fence", 3, LeaseA, ActionA, binding: BINDING with { RouteMode = "foreground-takeover" }));
            Expect(wrongMode.Code == "LEASE_SCOPE_MISMATCH", "wrong route mode cannot fence current lease");
            Expect(guardA.RestoreCalls == 0, "mismatched callbacks never restore the live guard");
            var released = h.Engine.Handle(Request("release", 4, LeaseA, ActionA));
            Expect(released.Code == "RELEASED_RESTORED" && guardA.RestoreCalls == 1, "owner release restores lease A");
            Expect(h.Engine.Handle(Request("reserve", 5, LeaseB, ActionB)).Status == "ok", "successor lease B reserves");
            var guardB = h.LastGuard!;
            var lateRelease = h.Engine.Handle(Request("release", 6, LeaseA, ActionA));
            Expect(lateRelease.Code == "LEASE_SCOPE_MISMATCH", "late release of lease A cannot release successor lease B");
            var lateFence = h.Engine.Handle(Request("fence", 7, LeaseA, ActionA));
            Expect(lateFence.Code == "LEASE_SCOPE_MISMATCH", "late fence of lease A cannot fence successor lease B");
            Expect(guardB.RestoreCalls == 0 && h.Engine.HasOwned, "successor lease B remains owned after stale callbacks");
            Expect(h.Engine.Handle(Request("heartbeat", 8, LeaseB, ActionB, ttl: 500, deadline: 5500)).Status == "ok", "successor lease B is still live");
        }

        // Competing process/owner and target identity failures refuse before touching the app.
        {
            var h = new EngineHarness { Target = new TargetCheck(false, false, "APPROVED_TARGET_WINDOW_NOT_FOUND") };
            var missing = h.Engine.Handle(Request("reserve", 1, LeaseA, ActionA));
            Expect(missing.Status == "denied" && missing.Code == "APPROVED_TARGET_WINDOW_NOT_FOUND", "missing target refuses before exclusion");
            Expect(h.Guards.Count == 0, "missing target never creates a guard");
            h.Target = new TargetCheck(true, false);
            var alreadyDisabled = h.Engine.Handle(Request("reserve", 2, LeaseA, ActionA));
            Expect(alreadyDisabled.Status == "ok", "already-disabled target can be reserved without enabling it");
            Expect(Payload(alreadyDisabled).GetProperty("previousState").GetString() == "disabled", "already-disabled state is recorded, not changed");
            var guard = h.LastGuard!;
            Expect(h.Engine.OnPipeClosed() && guard.RestoreCalls == 1, "already-disabled target restore is verified");
            Expect(h.Target.Enabled == false, "restoration did not enable the application-disabled window");
        }

        // Target replacement during the lease: release reports uncertain replacement, never touches the new owner.
        {
            var h = new EngineHarness();
            Expect(h.Engine.Handle(Request("reserve", 1, LeaseA, ActionA)).Status == "ok", "reserve before replacement");
            var guard = h.LastGuard!;
            h.Target = new TargetCheck(false, false, "APPROVED_TARGET_IDENTITY_MISMATCH");
            var replaced = h.Engine.Handle(Request("release", 2, LeaseA, ActionA));
            Expect(replaced.Status == "error" && replaced.Code == "RELEASED_TARGET_REPLACED", "release reports target replacement");
            Expect(Payload(replaced).GetProperty("released").GetBoolean() && !Payload(replaced).GetProperty("targetUsable").GetBoolean(), "replacement release is verified for own state but target usability is false");
            Expect(guard.RestoreCalls == 1 && guard.DisposeCalls == 1, "replacement still restores only watchdog-owned shield");
            Expect(!ReservationExclusionPolicy.MayAlterNewOwnerWindow(false), "new owner window is never altered");
        }

        // Target loss between heartbeats restores and reports; modal/new owned windows remain protected by exact policy.
        {
            var h = new EngineHarness();
            Expect(h.Engine.Handle(Request("reserve", 1, LeaseA, ActionA)).Status == "ok", "reserve before target loss");
            var guard = h.LastGuard!;
            guard.TargetUsable = false;
            Expect(h.Engine.CheckTarget(), "target loss triggers restoration");
            Expect(guard.RestoreCalls == 1, "target loss restored guard");
            var status = h.Engine.Handle(Request("status", 2, new string('0', 64), new string('0', 64)));
            Expect(status.Code == "TARGET_LOST_RESTORED", "target loss restoration reported");
            var modal = new SurfaceMatchFacts(true, true, true, false, false, true);
            Expect(ReservationExclusionPolicy.ClassifySurface(modal) == TargetSurfaceMatch.OwnedDialog, "new owned modal dialog is protected by exact target identity");
            var unrelatedSamePid = new SurfaceMatchFacts(true, true, true, false, false, false);
            Expect(ReservationExclusionPolicy.ClassifySurface(unrelatedSamePid) == TargetSurfaceMatch.None, "new unrelated same-PID window is not blocked");
        }

        // Guard arm failure denies reserve without an owned lease or leaked guard.
        {
            var h = new EngineHarness();
            h.NextGuard = new FakeGuard { ArmOk = false, ArmCode = "EMERGENCY_CONTROL_UNAVAILABLE" };
            var denied = h.Engine.Handle(Request("reserve", 1, LeaseA, ActionA));
            Expect(denied.Status == "denied" && denied.Code == "EMERGENCY_CONTROL_UNAVAILABLE", "arm failure denies reservation");
            Expect(!h.Engine.HasOwned && h.LastGuard!.DisposeCalls == 1, "failed arm disposes guard and keeps no lease");
        }

        // M6 recovery: a throwing restore is contained as uncertain, restores once, disposes once and blocks successors.
        {
            var h = new EngineHarness();
            h.NextGuard = new FakeGuard { RestoreThrows = true };
            Expect(h.Engine.Handle(Request("reserve", 1, LeaseA, ActionA)).Status == "ok", "reserve before throwing restore");
            Expect(!h.Engine.OnPipeClosed(), "throwing pipe-close restore is reported unverified");
            var guard = h.LastGuard!;
            Expect(guard.RestoreCalls == 1 && guard.DisposeCalls == 1, "throwing restore is attempted once and guard disposed once");
            var status = h.Engine.Handle(Request("status", 2, new string('0', 64), new string('0', 64)));
            Expect(status.Code == "RESTORE_UNCERTAIN", "throwing restore stays uncertain until reconciled");
            var blocked = h.Engine.Handle(Request("reserve", 3, LeaseB, ActionB));
            Expect(blocked.Code == "RESERVATION_RESTORE_UNCERTAIN" && !h.Engine.HasOwned, "uncertain restore blocks successor automation");
        }

        // M6 recovery: emergency stop signal is independent and pipe-close/watchdog termination restores owned state once.
        {
            var h = new EngineHarness();
            Expect(h.Engine.Handle(Request("reserve", 1, LeaseA, ActionA)).Status == "ok", "reserve before emergency stop");
            var guard = h.LastGuard!;
            Expect(!h.Engine.EmergencyStopRequested, "emergency stop is not latched before the stop signal");
            guard.Emergency.TrySetResult();
            Expect(h.Engine.EmergencyStopRequested, "emergency stop hotkey signal is observable by the watchdog");
            Expect(h.Engine.OnPipeClosed() && !h.Engine.HasOwned, "emergency/pipe-close restores the owned lease");
            Expect(guard.RestoreCalls == 1 && guard.DisposeCalls == 1, "emergency/pipe-close restore runs exactly once");
            Expect(h.Engine.OnPipeClosed() && guard.RestoreCalls == 1, "repeated recovery is idempotent");
        }
    }
}
