/**
 * Shell Guarantee V2 — pure contract regressions (SG01-SG03, SG07).
 * Host-free: no Pi runtime, provider, filesystem process or network.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  classifyShellOutcome,
  createShellGuardRecovery,
  DEFAULT_SHELL_LIMITS,
  normalizeShellTimeout,
  normalizeShellIdentity,
  restoreLegacyShellQuarantine,
  shellFailureGuidance,
  shellOperationKey,
  type ShellRestrictionProvenance,
} from "./shell-guard.ts";

test("SG-T01/T02: omitted timeout default and capped explicit timeout", () => {
  assert.deepEqual(normalizeShellTimeout({}, DEFAULT_SHELL_LIMITS, "bash"), {
    ok: true,
    timeoutSeconds: 120,
    source: "default",
    capped: false,
  });
  assert.deepEqual(
    normalizeShellTimeout({ timeout: 5_000 }, DEFAULT_SHELL_LIMITS, "bash"),
    { ok: true, timeoutSeconds: 900, source: "explicit", capped: true },
  );
  assert.equal(
    normalizeShellTimeout({ timeout: 0 }, DEFAULT_SHELL_LIMITS, "bash").ok,
    false,
  );
});

test("SG-T03/T04: malformed invocations are invocation-scoped and never disable shell", () => {
  const guard = createShellGuardRecovery();
  const empty = guard.recordFailure({ kind: "empty-probe", command: "python - <<'PY'\nPY\n" });
  const invalid = guard.recordFailure({ kind: "invalid-timeout", command: "npm test" });
  assert.equal(empty.scope, "invocation");
  assert.equal(invalid.scope, "invocation");
  assert.equal(guard.isStopped(), false);
  assert.equal(guard.restrictions().length, 0);
  assert.equal(guard.snapshot().operations, 0);
});

test("SG-T05: two unrelated timeouts never globally quarantine", () => {
  const guard = createShellGuardRecovery();
  const a = guard.recordFailure({
    kind: "timeout",
    command: "node slow-a.mjs",
    timeoutSeconds: 120,
    effectiveMax: 900,
    workspaceId: "/w",
  });
  const b = guard.recordFailure({
    kind: "timeout",
    command: "node slow-b.mjs",
    timeoutSeconds: 120,
    effectiveMax: 900,
    workspaceId: "/w",
  });
  assert.equal(a.action, "continue");
  assert.equal(b.action, "continue");
  assert.equal(guard.isStopped(), false);
  assert.equal(guard.restrictions().length, 0);
  // Independent command is not exhausted.
  const independentKey = shellOperationKey("bash", "git status");
  assert.equal(guard.isOperationExhausted(independentKey), false);
});

test("SG-T07/T08: justified escalation 120->300->750 then operation exhaustion only", () => {
  const guard = createShellGuardRecovery();
  const cmd = "node verify.mjs";
  const first = guard.recordFailure({
    kind: "timeout",
    command: cmd,
    tool: "bash",
    timeoutSeconds: 120,
    effectiveMax: 900,
  });
  assert.equal(first.action, "continue");
  assert.equal(first.suggestedTimeoutSeconds, 300);
  const second = guard.recordFailure({
    kind: "timeout",
    command: cmd,
    tool: "bash",
    timeoutSeconds: 300,
    effectiveMax: 900,
  });
  assert.equal(second.action, "continue");
  assert.equal(second.suggestedTimeoutSeconds, 750);
  const third = guard.recordFailure({
    kind: "timeout",
    command: cmd,
    tool: "bash",
    timeoutSeconds: 750,
    effectiveMax: 900,
  });
  assert.equal(third.action, "stop");
  assert.equal(third.exhausted, true);
  assert.equal(third.scope, "operation");
  assert.equal(guard.isStopped(), false);
  const key = shellOperationKey("bash", cmd);
  assert.equal(guard.isOperationExhausted(key), true);
  assert.equal(
    guard.isOperationExhausted(shellOperationKey("bash", "git diff")),
    false,
  );
});

test("SG-T07: timeout at effective max has no escalation", () => {
  const guard = createShellGuardRecovery();
  const decision = guard.recordFailure({
    kind: "timeout",
    command: "node verify.mjs",
    tool: "bash",
    timeoutSeconds: 900,
    effectiveMax: 900,
  });
  assert.equal(decision.action, "stop");
  assert.equal(decision.exhausted, true);
  assert.equal(guard.isStopped(), false);
});

test("SG-T09: whitespace/ID/log-name churn cannot renew an exhausted operation", () => {
  const guard = createShellGuardRecovery();
  const runs = [
    "node check.mjs --log /tmp/run-2026-12-15T10-00-00Z.log",
    "node   check.mjs --log /tmp/run-2026-12-15T10-01-00Z.log",
    "node check.mjs --log /tmp/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.log",
  ];
  assert.equal(
    normalizeShellIdentity(runs[0]),
    normalizeShellIdentity(runs[1]),
  );
  assert.equal(
    normalizeShellIdentity(runs[0]),
    normalizeShellIdentity(runs[2]),
  );
  assert.equal(
    normalizeShellIdentity(`echo "a  b"`),
    `echo "a  b"`,
    "quoted internal whitespace is preserved",
  );
  for (let i = 0; i < 3; i += 1) {
    guard.recordFailure({
      kind: "timeout",
      command: runs[i],
      tool: "bash",
      timeoutSeconds: i === 0 ? 120 : i === 1 ? 300 : 750,
      effectiveMax: 900,
    });
  }
  const key = shellOperationKey("bash", runs[0]);
  assert.equal(guard.isOperationExhausted(key), true);
  // A new invocation/attempt id is not part of the pure key and cannot renew.
  assert.equal(guard.isOperationExhausted(key), true);
});

test("SG-T10: observed relevant input change may reopen, cycles do not", () => {
  const guard = createShellGuardRecovery();
  const input = {
    kind: "timeout" as const,
    command: "node verify.mjs",
    tool: "bash",
    effectiveMax: 900,
  };
  guard.recordFailure({ ...input, inputDigest: "d1", timeoutSeconds: 120 });
  guard.recordFailure({ ...input, inputDigest: "d1", timeoutSeconds: 300 });
  guard.recordFailure({ ...input, inputDigest: "d1", timeoutSeconds: 750 });
  const key = shellOperationKey("bash", "node verify.mjs");
  assert.equal(guard.isOperationExhausted(key, "d1"), true);
  const reopened = guard.recordFailure({
    ...input,
    inputDigest: "d2",
    timeoutSeconds: 120,
  });
  assert.equal(reopened.action, "continue");
  assert.equal(guard.isOperationExhausted(key, "d2"), false);
  // Cycling back to already-seen d1 does not reopen again.
  guard.recordFailure({ ...input, inputDigest: "d2", timeoutSeconds: 300 });
  guard.recordFailure({ ...input, inputDigest: "d2", timeoutSeconds: 750 });
  const cycle = guard.recordFailure({
    ...input,
    inputDigest: "d1",
    timeoutSeconds: 120,
  });
  assert.equal(cycle.action, "stop");
});

test("SG-T15: structured exit wins; fake timeout text is a nonzero exit", () => {
  const fake = classifyShellOutcome({
    exitCode: 1,
    isError: true,
    text: "Command timed out after 120 seconds\n\nCommand exited with code 1",
    launched: true,
  });
  assert.equal(fake.outcome, "non-zero-exit");
  assert.equal(fake.exitCode, 1);
  const ok = classifyShellOutcome({ exitCode: 0, isError: false, launched: true });
  assert.equal(ok.outcome, "success");
  const real = classifyShellOutcome({
    isError: true,
    text: "partial\n\nCommand timed out after 0.3 seconds",
    launched: true,
    nativeDeadline: true,
  });
  assert.equal(real.outcome, "timeout");
  assert.equal(real.cleanup, "confirmed");
  const unknown = classifyShellOutcome({
    isError: true,
    text: "Command timed out after 0.3 seconds",
    launched: true,
  });
  assert.equal(unknown.outcome, "timeout");
  assert.equal(unknown.cleanup, "unknown");
});

test("SG-T11: user cancellation is distinct from timeout", () => {
  const cancelled = classifyShellOutcome({
    isError: true,
    text: "Command aborted",
    aborted: true,
    launched: true,
  });
  assert.equal(cancelled.outcome, "user-cancelled");
  assert.equal(cancelled.cancellationRequested, true);
  const guard = createShellGuardRecovery();
  assert.equal(
    guard.recordFailure({
      kind: "timeout",
      command: "node check.mjs",
      timeoutSeconds: 120,
      effectiveMax: 900,
    }).action,
    "continue",
  );
});

test("SG-T27/T28: reset retains hazards; ambiguous legacy restriction never grants", () => {
  const guard = createShellGuardRecovery();
  const hazard = guard.addRestriction({
    provenance: "unconfirmed-cleanup",
    reason: "unconfirmed cleanup after timeout",
    scope: "workspace",
    workspaceId: "/w",
  });
  assert.equal(guard.isStopped(), true);
  guard.reset();
  assert.equal(guard.restrictions().length, 1);
  assert.equal(guard.restrictions()[0]!.id, hazard.id);

  const legacyGuard = createShellGuardRecovery();
  const ambiguous = restoreLegacyShellQuarantine(legacyGuard, {
    reason: "unknown origin record",
    workspaceId: "/w",
  });
  assert.equal(ambiguous.migrated, false);
  assert.equal(ambiguous.restriction?.provenance, "legacy-unknown");
  assert.equal(legacyGuard.isStopped(), true);
  // Explicit authorization is never reinterpreted as reliability.
  const authGuard = createShellGuardRecovery();
  const auth = restoreLegacyShellQuarantine(authGuard, {
    reason: "same shell command failed again after the one allowed changed approach",
    provenance: "authorization",
    cleanupReconciled: true,
    workspaceId: "/w",
  });
  assert.equal(auth.migrated, false);
  assert.equal(authGuard.isStopped(), true);
});

test("SG-T28: positively identified old two-strike latch migrates only after reconciliation", () => {
  const guard = createShellGuardRecovery();
  const unreconciled = restoreLegacyShellQuarantine(guard, {
    reason: "a second shell-guard failure occurred in the same execution",
    workspaceId: "/w",
  });
  assert.equal(unreconciled.migrated, false);
  assert.equal(unreconciled.restriction?.migratableReliability, true);
  assert.equal(guard.isStopped(), true);
  const reconciled = restoreLegacyShellQuarantine(guard, {
    reason: "a second shell-guard failure occurred in the same execution",
    workspaceId: "/w",
    cleanupReconciled: true,
  });
  assert.equal(reconciled.migrated, true);
});

test("SG-T24: persisted v2 state is workspace-scoped and retains exhausted history", () => {
  const guard = createShellGuardRecovery();
  const cmd = "node verify.mjs";
  for (const timeoutSeconds of [120, 300, 750]) {
    guard.recordFailure({
      kind: "timeout",
      command: cmd,
      tool: "bash",
      timeoutSeconds,
      effectiveMax: 900,
      workspaceId: "/w",
    });
  }
  guard.addRestriction({
    provenance: "unconfirmed-cleanup",
    reason: "cleanup unknown",
    scope: "workspace",
    workspaceId: "/w",
  });
  const state = guard.exportState("/w", 123);
  // [STEP 4] the durable successor keeps the v2 shape and adds resolutions
  // + an id watermark; v2 readers/records still restore unchanged.
  assert.equal(state.version, 3);
  const restored = createShellGuardRecovery();
  restored.restoreState(state, "/w");
  assert.equal(
    restored.isOperationExhausted(shellOperationKey("bash", cmd)),
    true,
  );
  assert.equal(restored.restrictions().length, 1);
  // Foreign workspace ignores the whole record.
  const foreign = createShellGuardRecovery();
  foreign.restoreState(state, "/other");
  assert.equal(foreign.restrictions().length, 0);
  assert.equal(foreign.operations().length, 0);
});

test("SG-T26/T27: restriction provenance is independent from recovery history", () => {
  const guard = createShellGuardRecovery();
  guard.recordFailure({
    kind: "timeout",
    command: "node check.mjs",
    timeoutSeconds: 120,
    effectiveMax: 900,
    workspaceId: "/w",
  });
  assert.equal(guard.isStopped(), false);
  const provenances: ShellRestrictionProvenance[] = [
    "authorization",
    "inherited-authorization",
    "executor-health",
    "unconfirmed-cleanup",
    "legacy-unknown",
  ];
  for (const provenance of provenances) {
    const g = createShellGuardRecovery();
    g.addRestriction({
      provenance,
      reason: `reason-${provenance}`,
      scope: provenance === "unconfirmed-cleanup" ? "workspace" : "capability",
      workspaceId: "/w",
    });
    assert.equal(g.isStopped(), true);
    g.reset();
    assert.equal(g.restrictions().length, 1);
  }
});

test("guidance keeps remediation bounded and never claims global quarantine", () => {
  const guard = createShellGuardRecovery();
  const decision = guard.recordFailure({
    kind: "timeout",
    command: "node check.mjs",
    timeoutSeconds: 120,
    effectiveMax: 900,
  });
  const text = shellFailureGuidance("timeout", decision);
  assert.match(text, /Do not replay/);
  assert.match(text, /timeout 300s/);
  assert.doesNotMatch(text, /quarantined this execution/);
});
