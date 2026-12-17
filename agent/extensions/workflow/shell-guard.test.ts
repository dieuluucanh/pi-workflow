/**
 * Pure regression tests for the shell hang guard.
 *
 * The two commands below are the 2026-11-20 erp-atom incident: valid Bash,
 * empty interpreter heredocs, no timeout, 52m27s and 21m56s waits.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  DEFAULT_SHELL_LIMITS,
  classifyShellFailureText,
  createShellGuardRecovery,
  describeShellLimits,
  detectEmptyInterpreterProbe,
  emptyProbeReason,
  isGuardedShellTool,
  normalizeShellLimits,
  normalizeShellTimeout,
  shellFailureGuidance,
  shellFingerprint,
} from "./shell-guard.ts";

const INCIDENT_1 = `cd /c/Users/Lenovo/Projects/erp-atom 2>/dev/null || cd .; python - <<'EOF' 2>/dev/null || true
EOF
grep -n "0016_invoice_dimensions.sql" modules/finance/module.manifest.json`;

const INCIDENT_2 = `python - <<'PY' 2>/dev/null || true
PY
grep -n "INSERT INTO core_documents" migrations/modules.finance/0018_invoice_documents.sql`;

test("guard: only the three owned shell tools are normalized", () => {
  assert.equal(isGuardedShellTool("bash"), true);
  assert.equal(isGuardedShellTool("powershell"), true);
  assert.equal(isGuardedShellTool("review_bash"), true);
  assert.equal(isGuardedShellTool("read"), false);
  assert.equal(isGuardedShellTool(undefined), false);
});

test("timeout: missing becomes the 120s default", () => {
  const out = normalizeShellTimeout({}, DEFAULT_SHELL_LIMITS, "bash");
  assert.deepEqual(out, {
    ok: true,
    timeoutSeconds: 120,
    source: "default",
    capped: false,
  });
});

test("timeout: explicit values are preserved below the ceiling", () => {
  assert.deepEqual(normalizeShellTimeout({ timeout: 30 }, DEFAULT_SHELL_LIMITS), {
    ok: true,
    timeoutSeconds: 30,
    source: "explicit",
    capped: false,
  });
  assert.deepEqual(normalizeShellTimeout({ timeout: "30" }, DEFAULT_SHELL_LIMITS), {
    ok: true,
    timeoutSeconds: 30,
    source: "explicit",
    capped: false,
  });
});

test("timeout: a model cannot widen past the ceiling", () => {
  assert.deepEqual(normalizeShellTimeout({ timeout: 5_000 }, DEFAULT_SHELL_LIMITS), {
    ok: true,
    timeoutSeconds: 900,
    source: "explicit",
    capped: true,
  });
});

test("timeout: zero, negative, NaN and junk are refused, never unbounded", () => {
  for (const timeout of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, "abc", ""]) {
    const out = normalizeShellTimeout({ timeout }, DEFAULT_SHELL_LIMITS, "bash");
    assert.equal(out.ok, false, `timeout=${String(timeout)} must be refused`);
    if (!out.ok) assert.match(out.error, /greater than 0/);
  }
});

test("limits: repair default>max, clamp to the hard cap, never zero", () => {
  assert.deepEqual(
    normalizeShellLimits({ defaultTimeoutSeconds: 2_000, maxTimeoutSeconds: 300 }),
    { defaultTimeoutSeconds: 300, maxTimeoutSeconds: 300 },
  );
  assert.deepEqual(
    normalizeShellLimits({ defaultTimeoutSeconds: 0, maxTimeoutSeconds: 60 }),
    { defaultTimeoutSeconds: 60, maxTimeoutSeconds: 60 },
  );
  assert.deepEqual(
    normalizeShellLimits({ defaultTimeoutSeconds: 10, maxTimeoutSeconds: 99_999 }),
    { defaultTimeoutSeconds: 10, maxTimeoutSeconds: 3_600 },
  );
  assert.match(describeShellLimits(DEFAULT_SHELL_LIMITS), /120s default · 900s maximum/);
});

test("probe: both incident commands are provably empty", () => {
  for (const command of [INCIDENT_1, INCIDENT_2]) {
    const hit = detectEmptyInterpreterProbe(command);
    assert.equal(hit.kind, "empty-probe", command.slice(0, 40));
    if (hit.kind === "empty-probe") {
      assert.equal(hit.interpreter, "python");
      assert.match(emptyProbeReason(hit), /empty interpreter probe refused/);
    }
  }
});

test("probe: empty bodies with CRLF, whitespace, bare python, python3 are blocked", () => {
  for (const command of [
    "python <<'EOF'\r\n\r\nEOF\r\n",
    "python - <<EOF\n   \n\t\nEOF\n",
    "python3 - <<'PY'\nPY\n",
    "C:/Python313/python.exe - <<'PY'\nPY\n",
    "/usr/bin/python3.13 - <<'PY'\nPY\n",
  ]) {
    const hit = detectEmptyInterpreterProbe(command);
    assert.equal(hit.kind, "empty-probe", command.replace(/\n/g, "\\n"));
  }
});

test("probe: legitimate non-empty scripts are preserved", () => {
  for (const command of [
    "python - <<'PY'\nprint('hello')\nPY\n",
    "python - <<'PY'\n# a comment is still code\nPY\n",
    "python - <<'PY'\nimport sys\nPY\n",
  ]) {
    assert.equal(
      detectEmptyInterpreterProbe(command).kind,
      "none",
      command.replace(/\n/g, "\\n"),
    );
  }
});

test("probe: quoted or escaped << is literal text, not a heredoc", () => {
  assert.equal(detectEmptyInterpreterProbe("echo '<<EOF'").kind, "none");
  assert.equal(detectEmptyInterpreterProbe('echo "a << b"').kind, "none");
  assert.equal(detectEmptyInterpreterProbe("echo \\<<EOF").kind, "none");
  assert.equal(detectEmptyInterpreterProbe("rg -n '<<' docs").kind, "none");
});

test("probe: unrelated interpreters, script files and -c/-m are not blocked", () => {
  assert.equal(detectEmptyInterpreterProbe("node - <<'JS'\nJS\n").kind, "none");
  assert.equal(detectEmptyInterpreterProbe("python script.py <<'PY'\nPY\n").kind, "none");
  assert.equal(detectEmptyInterpreterProbe("python -c 'print(1)' <<'PY'\nPY\n").kind, "none");
  assert.equal(detectEmptyInterpreterProbe("python -m http.server <<'PY'\nPY\n",).kind, "none");
  assert.equal(detectEmptyInterpreterProbe("env FOO=1 python - <<'PY'\nPY\n").kind, "none");
});

test("probe: ambiguous heredocs fail open to the finite deadline", () => {
  assert.equal(detectEmptyInterpreterProbe("python - <<-'PY'\nPY\n").kind, "unknown");
  assert.equal(
    detectEmptyInterpreterProbe("python - <<'PY'\nPY\npython - <<'PZ'\nPZ\n").kind,
    "unknown",
  );
  assert.equal(detectEmptyInterpreterProbe("python - <<'PY'\n").kind, "unknown");
  assert.equal(detectEmptyInterpreterProbe("python - <<'PY'\nnot closed\nPY\n").kind, "none");
  assert.equal(detectEmptyInterpreterProbe("python - <<'PY\nPY\n").kind, "unknown");
});

test("recovery: duplicate timeout is operation-scoped and does not globally trip", () => {
  const guard = createShellGuardRecovery();
  const cmd = "python - <<'PY'\nPY\n";
  const first = guard.recordFailure({
    kind: "timeout",
    command: cmd,
    timeoutSeconds: 120,
    effectiveMax: 900,
  });
  assert.equal(first.action, "continue");
  assert.equal(first.scope, "operation");
  assert.equal(first.suggestedTimeoutSeconds, 300);
  assert.equal(guard.isStopped(), false);

  const same = guard.recordFailure({
    kind: "timeout",
    command: "python   -   <<'PY'\nPY\n",
    timeoutSeconds: 300,
    effectiveMax: 900,
  });
  assert.equal(same.action, "continue");
  assert.equal(same.suggestedTimeoutSeconds, 750);
  assert.equal(guard.isStopped(), false);

  const third = guard.recordFailure({
    kind: "timeout",
    command: cmd,
    timeoutSeconds: 750,
    effectiveMax: 900,
  });
  assert.equal(third.action, "stop");
  assert.equal(third.scope, "operation");
  assert.equal(third.exhausted, true);
  assert.equal(guard.isStopped(), false);
});

test("recovery: invocation-scoped malformed requests never disable shell", () => {
  const guard = createShellGuardRecovery();
  const first = guard.recordFailure({ kind: "empty-probe", command: "a" });
  assert.equal(first.action, "stop");
  assert.equal(first.scope, "invocation");
  const second = guard.recordFailure({ kind: "invalid-timeout", command: "b" });
  assert.equal(second.action, "stop");
  assert.equal(second.scope, "invocation");
  assert.equal(guard.isStopped(), false);
  // A different legitimate operation is unaffected.
  const timeout = guard.recordFailure({
    kind: "timeout",
    command: "npm test",
    timeoutSeconds: 120,
    effectiveMax: 900,
  });
  assert.equal(timeout.action, "continue");
  assert.equal(guard.isStopped(), false);
});

test("recovery: an adopted restriction blocks without a new failure and survives reset", () => {
  const guard = createShellGuardRecovery();
  guard.quarantine({ reason: "restored shell quarantine", command: "npm test", at: 7 });
  assert.equal(guard.isStopped(), true);
  assert.match(guard.stoppedReason() ?? "", /restored shell quarantine/);
  guard.reset();
  assert.equal(guard.isStopped(), true, "reset must not erase explicit restrictions/hazards");
  assert.equal(guard.restrictions().length, 1);
});

test("recovery: reset clears eligible operation history", () => {
  const guard = createShellGuardRecovery();
  const input = { kind: "timeout" as const, command: "a", timeoutSeconds: 120, effectiveMax: 900 };
  guard.recordFailure(input);
  guard.recordFailure({ ...input, timeoutSeconds: 300 });
  guard.recordFailure({ ...input, timeoutSeconds: 750 });
  assert.ok(guard.operations().some((op) => op.exhausted));
  guard.reset();
  assert.equal(guard.operations().length, 0);
  assert.equal(guard.snapshot().failures, 0);
  assert.equal(guard.recordFailure(input).action, "continue");
});

test("recovery: guidance never claims a replay or a rollback", () => {
  const guard = createShellGuardRecovery();
  const decision = guard.recordFailure({
    kind: "timeout",
    command: "x",
    timeoutSeconds: 120,
    effectiveMax: 900,
  });
  const text = shellFailureGuidance("timeout", decision);
  assert.match(text, /partial effects/);
  assert.match(text, /Do not replay/);
  assert.match(text, /Independent diagnostic commands remain available/);

  guard.recordFailure({ kind: "timeout", command: "x", timeoutSeconds: 300, effectiveMax: 900 });
  const stopped = guard.recordFailure({
    kind: "timeout",
    command: "x",
    timeoutSeconds: 750,
    effectiveMax: 900,
  });
  const stoppedText = shellFailureGuidance("timeout", stopped);
  assert.match(stoppedText, /this operation is exhausted/);
  assert.match(stoppedText, /Independent shell commands remain available/);
  assert.doesNotMatch(stoppedText, /quarantined this execution/);
});

test("fingerprint: whitespace-normalized and bounded", () => {
  assert.equal(shellFingerprint("  a \n b  "), "a b");
  assert.equal(shellFingerprint(undefined), "");
  assert.equal(shellFingerprint("x".repeat(5_000)).length, 2_000);
});

test("timeout classification is narrow and ignores user aborts", () => {
  assert.equal(
    classifyShellFailureText("partial\n\nCommand timed out after 120 seconds"),
    "timeout",
  );
  assert.equal(classifyShellFailureText("Command aborted"), undefined);
  assert.equal(classifyShellFailureText("exit code 1"), undefined);
  assert.equal(
    classifyShellFailureText(
      "fixture says: Command timed out after 120 seconds\n\nCommand exited with code 1",
    ),
    undefined,
  );
  assert.equal(classifyShellFailureText(undefined), undefined);
});
