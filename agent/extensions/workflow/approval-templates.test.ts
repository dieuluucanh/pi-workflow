/**
 * M09 - reusable approval templates.
 *
 * The templates only COMPOSE a request: facts are discovered, authorization is
 * the human's, missing fields and blockers are explicit and nothing is ever
 * preselected. The runtime round-trip at the end is the real decision-runtime
 * contract (single-use authorization, replay and material-change refusal).
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  APPROVAL_TEMPLATE_KINDS,
  approvalPackageText,
  composeApprovalTemplate,
  isApprovalTemplateKind,
} from "./approval-templates.ts";
import { createDecisionRuntime } from "./decision-runtime.ts";

const SECRET_WORDS = /secret|password|passwd|token|api[ _-]?key|credential/i;

test("templates: every kind is review-first and requests no secret", () => {
  for (const kind of APPROVAL_TEMPLATE_KINDS) {
    const composed = composeApprovalTemplate({
      kind,
      id: "A1",
      affectedWork: "row 1",
    });
    assert.equal(composed.preselectedApproval, false);
    assert.equal(composed.request.recommendation.action, "review");
    assert.notEqual(composed.request.recommendation.action, "approve");
    assert.ok(composed.request.allowedActions.includes("decline"));
    assert.ok(composed.request.allowedActions.includes("local-only"));
    for (const field of composed.request.outstandingFields) {
      assert.equal(field.secret, false, `${kind}/${field.name} is never a secret`);
      assert.doesNotMatch(field.name, SECRET_WORDS);
      assert.doesNotMatch(field.label, SECRET_WORDS);
    }
    assert.doesNotMatch(JSON.stringify(composed.request), /sk-[A-Za-z0-9]{6,}|Bearer\s/);
  }
});

test("templates: discovery separates facts from authorization and reports exact blockers", () => {
  const blind = composeApprovalTemplate({
    kind: "live-acceptance",
    id: "A1",
    affectedWork: "row 1",
  });
  assert.ok(blind.facts.some((item) => /No credential value/.test(item)));
  assert.ok(blind.authorization.some((item) => /spend real money/.test(item)));
  assert.ok(blind.missing.includes("costCapUsd"));
  assert.ok(blind.missing.includes("rollback"));
  assert.ok(blind.missing.includes("model"));
  assert.ok(blind.blockers.some((item) => /cannot enforce a spend cap/.test(item)));
  assert.ok(blind.blockers.some((item) => /rollback reference is unknown/.test(item)));

  const informed = composeApprovalTemplate({
    kind: "live-acceptance",
    id: "A1",
    affectedWork: "row 1",
    discovery: {
      model: { provider: "openai", id: "gpt-x" },
      rollbackRef: "abc123",
      costCapUsd: 2,
    },
  });
  assert.ok(informed.facts.some((item) => /openai\/gpt-x/.test(item)));
  assert.ok(informed.facts.some((item) => /2 USD/.test(item)));
  assert.deepEqual(informed.missing, []);
  assert.deepEqual(informed.blockers, []);
});

test("templates: the package is pre-composed and never preselects approval", () => {
  const composed = composeApprovalTemplate({
    kind: "candidate-identity",
    id: "A7",
    affectedWork: "row 2",
    discovery: { planPath: ".pi/plans/p.md", planHash: "f".repeat(64), cwd: "/w" },
  });
  const text = approvalPackageText(composed);
  assert.match(text, /^Approval package A7 \(candidate-identity\)/);
  assert.match(text, /Verified facts:/);
  assert.match(text, /Approval authorizes:/);
  assert.match(text, /Needs you:/);
  assert.match(text, /Reply with one exact action for request A7/);
  assert.match(text, /Approval is never preselected/);
  assert.doesNotMatch(text, /^\s*Approve\b/m);
  assert.doesNotMatch(text, SECRET_WORDS);
});

test("templates: scope digest is stable and sensitive to kind and material", () => {
  const base = {
    kind: "rollback" as const,
    id: "A1",
    affectedWork: "row 1",
    material: { workspace: "/w", generation: 1 },
  };
  const first = composeApprovalTemplate(base).request.scopeDigest;
  const again = composeApprovalTemplate(base).request.scopeDigest;
  assert.equal(first, again);
  assert.notEqual(
    first,
    composeApprovalTemplate({ ...base, kind: "operator-identity" }).request
      .scopeDigest,
  );
  assert.notEqual(
    first,
    composeApprovalTemplate({
      ...base,
      material: { workspace: "/other", generation: 1 },
    }).request.scopeDigest,
  );
});

test("templates: an unknown kind is refused", () => {
  assert.equal(isApprovalTemplateKind("live-acceptance"), true);
  assert.equal(isApprovalTemplateKind("free-money"), false);
  assert.equal(isApprovalTemplateKind(undefined), false);
  assert.throws(
    () =>
      composeApprovalTemplate({
        kind: "free-money" as never,
        id: "A1",
        affectedWork: "x",
      }),
    /unknown approval template/,
  );
});

test("templates: one exact approval authorizes one operation, never a conditional", () => {
  const runtime = createDecisionRuntime({ now: () => 10 });
  const material = { workspace: "/w", generation: 1 };
  const composed = composeApprovalTemplate({
    kind: "rollback",
    id: "A1",
    affectedWork: "row 1",
    discovery: { rollbackRef: "abc123" },
    material,
  });
  const opened = runtime.open(composed.request, { material });
  assert.equal(opened.ok, true);
  const pending = runtime.pending()[0]!;
  assert.equal(pending.status, "pending");

  // Questions, conditions and negations never authorize.
  for (const text of [
    "Approve request A1?",
    "Approve request A1 only if the model changes",
    "Approve request A1 after I confirm rollback",
    "do not approve request A1",
  ]) {
    const routed = runtime.handleUserText(text, {
      userOrigin: "host-observed",
      material,
    });
    assert.notEqual(
      routed.submission?.ok,
      true,
      `"${text}" must not authorize`,
    );
  }
  assert.equal(runtime.pending()[0]!.status, "pending");

  const approved = runtime.handleUserText("Approve request A1", {
    userOrigin: "host-observed",
    material,
  });
  assert.equal(approved.submission?.ok, true);
  assert.equal(approved.submission?.status, "authorized");
  const token = (approved.submission as any).token as string;
  assert.ok(token);

  let operations = 0;
  const runOperation = (): boolean => {
    const consumed = runtime.consumeAuthorization(token, { material });
    if (!consumed.ok) return false;
    operations += 1;
    runtime.recordDispatchOutcome(token, "launched");
    return true;
  };
  assert.equal(runOperation(), true, "the first confirmed operation runs");
  assert.equal(runOperation(), false, "a replay never runs twice");
  assert.equal(operations, 1);

  // Changed material before consumption forces a new review, not a launch.
  const second = composeApprovalTemplate({
    kind: "rollback",
    id: "A2",
    affectedWork: "row 1",
    discovery: { rollbackRef: "abc123" },
    material,
  });
  runtime.open(second.request, { material });
  const approvedAgain = runtime.handleUserText("Approve request A2", {
    userOrigin: "host-observed",
    material,
  });
  assert.equal(approvedAgain.submission?.ok, true);
  const token2 = (approvedAgain.submission as any).token as string;
  let launched = false;
  const changed = runtime.consumeAuthorization(token2, {
    material: { workspace: "/w", generation: 2 },
  });
  if (changed.ok) launched = true;
  assert.equal(launched, false, "a material change never launches");
  assert.equal(changed.ok, false);
});

