/**
 * Incident binding and resolution through the shell-recovery production
 * adapter: command family and revision identity, no token-overlap clearance.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { createShellRecovery } from "./shell-recovery.ts";

test("checkout incident survives an unrelated shipping pass; only checkout proof clears it", () => {
  const recovery = createShellRecovery({
    mode: "advise",
    scopeId: "session-a",
    inputRevision: () => "rev-3",
  });
  const first = recovery.observe(
    "FAIL checkout validation: expected total 12, received 11\nAssertionError: checkout_total",
    true,
    "node --test checkout-validation.test.ts",
  );
  assert.match(first ?? "", /Workflow diagnostic/);
  assert.equal(recovery.incidentSummary().length, 1);
  assert.equal(
    recovery.incidentSummary()[0]!.observations[0]!.inputRevision,
    "rev-3",
    "the admitted revision is recorded, not a fixed placeholder",
  );

  // An unrelated passing command shares words but not the command family.
  assert.equal(
    recovery.observe(
      "PASS shipping validation\nexit: 0",
      false,
      "node --test shipping-validation.test.ts",
    ),
    null,
  );
  assert.equal(recovery.incidentSummary().length, 1, "unrelated pass does not clear");

  // A partial PASS with a nonzero structured exit is still a failure.
  assert.ok(
    recovery.observe(
      "PASS checkout validation\nexit: 1",
      false,
      "node --test checkout-validation.test.ts",
    ),
  );
  assert.ok(recovery.incidentSummary().length >= 1);

  // Quoted FAIL text with structured exit 0 is advisory, never proof.
  const before = recovery.incidentSummary().length;
  assert.equal(
    recovery.observe(
      'echo "FAIL: this is quoted fixture text"\nexit: 0',
      false,
      "node --test checkout-validation.test.ts",
    ),
    null,
  );
  assert.equal(recovery.incidentSummary().length, before, "ambiguous output neither adds nor clears");
});

test("a real checkout pass clears the checkout incident", () => {
  const recovery = createShellRecovery({ mode: "advise", scopeId: "session-a" });
  recovery.observe("FAIL checkout validation\nAssertionError: total", true, "node --test checkout.test.ts");
  assert.equal(recovery.incidentSummary().length, 1);
  assert.equal(
    recovery.observe("PASS checkout validation\nexit: 0", false, "node --test checkout.test.ts"),
    null,
  );
  assert.equal(recovery.incidentSummary().length, 0);
});

test("expected nonzero exits are not incidents and do not clear unrelated ones", () => {
  const recovery = createShellRecovery({ mode: "advise", scopeId: "session-a" });
  recovery.observe("FAIL checkout validation\nAssertionError: total", true, "node --test checkout.test.ts");
  assert.equal(
    recovery.observe("expected failure\nexit: 1", true, "node --test negative.test.ts", {
      expectedFailure: true,
    }),
    null,
  );
  assert.equal(recovery.incidentSummary().length, 1);
});

test("a resolved incident leaves no stale suppression directive", () => {
  const recovery = createShellRecovery({ mode: "enforce", scopeId: "session-a" });
  recovery.observe("FAIL checkout validation\nAssertionError: total", true, "node --test checkout.test.ts");
  for (let i = 0; i < 2; i += 1) {
    recovery.noteProposedContinuation();
    recovery.noteContinuationStarted();
    assert.equal(recovery.settleContinuation({ outcome: "completed" }).charged, true);
  }
  assert.equal(recovery.recoveryDirective()?.action, "suppress-retry");
  recovery.observe("PASS checkout validation\nexit: 0", false, "node --test checkout.test.ts");
  assert.equal(recovery.recoveryDirective(), null, "resolved proof drops the cached directive");
});

test("scope isolation: a pass in another session scope cannot clear this incident", () => {
  const recovery = createShellRecovery({ mode: "advise", scopeId: "session-a" });
  recovery.observe("FAIL checkout validation\nAssertionError: total", true, "node --test checkout.test.ts", {
    scopeId: "session-a",
  });
  assert.equal(recovery.incidentSummary().length, 1, "summary defaults to the direct-build scope");
  recovery.observe("PASS checkout validation\nexit: 0", false, "node --test checkout.test.ts", {
    scopeId: "session-b",
  });
  assert.equal(recovery.incidentSummary().length, 1, "session-b's pass is not session-a's proof");
  recovery.observe("PASS checkout validation\nexit: 0", false, "node --test checkout.test.ts", {
    scopeId: "session-a",
  });
  assert.equal(recovery.incidentSummary().length, 0);
});