/** Human decision contract, presentation adapters, reply routing and scope. */
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";

import {
  DECISION_ACTIONS,
  createDecisionRuntime,
  decisionOptionLabels,
  decisionSummaryText,
  describePendingDecision,
  legacyPauseSummary,
  presentDecisionSheet,
  routeDecisionReply,
  validateDecisionAnswer,
  validateDecisionRequest,
  type DecisionPresentationOptions,
  type ValidatedDecisionRequest,
} from "./decision-runtime.ts";
import type { ClarificationUiHost } from "./clarification-presenter.ts";

const row22 = JSON.parse(
  fs.readFileSync(path.join(process.cwd(), "fixtures/row22-approval.fake.json"), "utf8"),
).configuration;

function request(over: Record<string, unknown> = {}) {
  return validateDecisionRequest({ ...row22, ...over });
}

function validRequest(over: Record<string, unknown> = {}): ValidatedDecisionRequest {
  const merged = { ...row22, ...over };
  if (over.material && typeof over.material === "object") {
    merged.material = { ...row22.material, ...(over.material as Record<string, unknown>) };
  }
  const validated = validateDecisionRequest(merged);
  assert.equal(validated.ok, true, validated.ok ? "" : validated.reason);
  return (validated as { ok: true; value: ValidatedDecisionRequest }).value;
}

function makeHost(over: {
  mode?: "tui" | "rpc" | "print";
  hasUI?: boolean;
  customAnswer?: unknown;
  selectAnswer?: string;
  customThrows?: Error;
}) {
  const calls = { custom: 0, select: 0, inputs: 0, acquires: 0, releases: 0 };
  const host: ClarificationUiHost = {
    mode: over.mode ?? "tui",
    hasUI: over.hasUI !== false,
    async custom<T>() {
      calls.custom += 1;
      if (over.customThrows) throw over.customThrows;
      return over.customAnswer as T;
    },
    async select() {
      calls.select += 1;
      return over.selectAnswer;
    },
    async input() {
      calls.inputs += 1;
      return undefined;
    },
  };
  return { host, calls };
}

function answer(over: Record<string, unknown> = {}) {
  return {
    requestId: "R22",
    scopeDigest: "sha256:row22-scope-v1",
    action: "approve",
    userOrigin: "host-observed",
    fields: { rollback: "rb-known-good-42", operator: "operator-7" },
    ...over,
  };
}

test("request contract: valid row22 request and legacy fallback", () => {
  const ok = request();
  assert.equal(ok.ok, true);
  if (!ok.ok) return;
  assert.equal(ok.value.id, "R22");
  assert.deepEqual(ok.value.outstandingFields.map((f) => f.name), ["rollback", "operator"]);
  assert.match(decisionSummaryText(ok.value), /Still needed/);
  assert.match(decisionSummaryText(ok.value), /Approval effect/);
  const legacy = legacyPauseSummary("waiting for operator", "reply with handle");
  assert.equal(legacy.legacy, true);
  assert.equal(legacy.request, null);
  assert.match(legacy.correctionPath, /keywords never authorize/i);
});

test("request contract: malformed, missing scope, oversized and secret-like inputs fall back", () => {
  for (const bad of [
    null,
    {},
    { ...row22, id: "" },
    { ...row22, scopeDigest: "" },
    { ...row22, affectedWork: "x".repeat(301) },
    { ...row22, verifiedFacts: ["token=sk-abcdefghijklmnop"] },
    { ...row22, outstandingFields: [{ name: "rollback", label: "Rollback", secret: true }] },
    { ...row22, allowedActions: ["approve"] },
    { ...row22, outstandingFields: "not-an-array" },
  ]) {
    const result = validateDecisionRequest(bad);
    assert.equal(result.ok, false, JSON.stringify(bad).slice(0, 80));
    if (!result.ok) {
      assert.equal(result.fallback.legacy, true);
      assert.equal(result.fallback.request, null);
      assert.match(result.fallback.nextAction, /request object|plain pause/i);
    }
  }
});

test("answer contract: origin, stale request, scope, expiry, partial and material checks", () => {
  const req = validRequest();
  const now = 1_000;
  const base = answer();
  assert.equal(validateDecisionAnswer({ ...base, userOrigin: "model" }, req, { now }).ok, false);
  const stale = validateDecisionAnswer({ ...base, requestId: "R21" }, req, { now });
  assert.equal(stale.ok, false);
  if (!stale.ok) assert.equal(stale.status, "rejected-stale");
  const scope = validateDecisionAnswer({ ...base, scopeDigest: "other" }, req, { now });
  assert.equal(scope.ok, false);
  if (!scope.ok) assert.equal(scope.status, "rejected-scope");
  const enforceableReq = validRequest({ material: { costCapUsd: 0 } });
  const expired = validateDecisionAnswer(base, enforceableReq, { now: 9e12, hardCostControl: true });
  // expiry kind is until-material-change in fixture, so test an at-expiry request
  const expiring = validRequest({ expiry: { kind: "at", at: 500 } });
  const exp = validateDecisionAnswer(base, expiring, { now: 600 });
  assert.equal(exp.ok, false);
  if (!exp.ok) assert.equal(exp.status, "expired");
  assert.equal(expired.ok, true);

  const partial = validateDecisionAnswer(answer({ fields: { rollback: "rb-1" } }), validRequest({ material: { costCapUsd: 0 } }), { now, hardCostControl: true });
  assert.equal(partial.ok, true);
  if (partial.ok) assert.deepEqual(partial.missingFields, ["operator"]);

  const changed = validateDecisionAnswer(
    answer({ material: { costCapUsd: 5 } }),
    validRequest({ material: { costCapUsd: 0 } }),
    { now, hardCostControl: true },
  );
  assert.equal(changed.ok, false);
  if (!changed.ok) {
    assert.equal(changed.status, "re-review-required");
    assert.deepEqual(changed.changedMaterialKeys, ["costCapUsd"]);
  }
  const contextChanged = validateDecisionAnswer(base, req, { now, material: { model: "different-model" } });
  assert.equal(contextChanged.ok, false);
  if (!contextChanged.ok) assert.equal(contextChanged.status, "re-review-required");

  const zero = validateDecisionAnswer(base, req, { now });
  assert.equal(zero.ok, false);
  if (!zero.ok) {
    assert.equal(zero.status, "blocked-unenforceable-cap");
    assert.match(zero.reason, /hard cost control/);
  }
  const enforced = validateDecisionAnswer(base, validRequest({ material: { costCapUsd: 0 } }), { now, hardCostControl: true });
  assert.equal(enforced.ok, true);

  const secret = validateDecisionAnswer(answer({ action: "free-text", text: "password=hunter2" }), req, { now });
  assert.equal(secret.ok, false);
  if (!secret.ok) assert.equal(secret.status, "rejected-secret");
  const unknownField = validateDecisionAnswer(answer({ fields: { rollback: "rb", operator: "op", extra: "x" } }), req, { now });
  assert.equal(unknownField.ok, false);
  const disallowed = validateDecisionAnswer(answer({ action: "edit" }), validRequest({ allowedActions: ["review", "decline"] }), { now });
  assert.equal(disallowed.ok, false);
});

test("decision presentation: terminal overlay, no preselected approval and busy ownership", async () => {
  const req = validRequest({ recommendation: { action: "review", reason: "two fields missing" } });
  const labels = decisionOptionLabels(req);
  assert.notEqual(labels[0]!.action, "approve");
  assert.equal(labels.filter((item) => item.action === "approve").length, 1);
  const harness = makeHost({
    hasUI: true,
    mode: "tui",
    customAnswer: { answers: [{ answer: "Review request R22", wasCustom: false, index: 1 }] },
  });
  const options: DecisionPresentationOptions = {
    host: harness.host,
    acquireOverlay: () => {
      harness.calls.acquires += 1;
    },
    releaseOverlay: () => {
      harness.calls.releases += 1;
    },
  };
  const presented = await presentDecisionSheet(req, options);
  assert.equal(presented.kind, "finished");
  if (presented.kind === "finished") assert.equal(presented.action, "review");
  assert.equal(harness.calls.custom, 1);
  assert.equal(harness.calls.acquires, harness.calls.releases);

  const busy = await presentDecisionSheet(req, { ...options, overlayBusy: () => true });
  assert.equal(busy.kind, "busy");
  assert.equal(harness.calls.custom, 1);

  const controller = new AbortController();
  controller.abort();
  const cancelled = await presentDecisionSheet(req, { ...options, signal: controller.signal });
  assert.equal(cancelled.kind, "cancelled");

  const runtime = createDecisionRuntime();
  const runtimeHost = makeHost({ hasUI: true, mode: "tui", customAnswer: null });
  let releaseFirst: (() => void) | null = null;
  const blockingHost = {
    ...runtimeHost.host,
    custom: <T,>() => new Promise<T>((resolve) => { releaseFirst = () => resolve(null as T); }),
  } as ClarificationUiHost;
  const first = runtime.present(req, { host: blockingHost });
  const second = await runtime.present(req, { host: runtimeHost.host });
  assert.equal(second.kind, "busy");
  if (releaseFirst) (releaseFirst as () => void)();
  await first;
});

test("decision presentation: RPC native dialog and headless durable summary", async () => {
  const req = validRequest();
  const rpc = makeHost({ mode: "rpc", hasUI: true, selectAnswer: "Decline request R22" });
  const rpcOutcome = await presentDecisionSheet(req, { host: rpc.host });
  assert.equal(rpcOutcome.kind, "finished");
  if (rpcOutcome.kind === "finished") assert.equal(rpcOutcome.action, "decline");
  assert.equal(rpc.calls.select, 1);

  const headless = makeHost({ mode: "tui", hasUI: false });
  const headlessOutcome = await presentDecisionSheet(req, { host: headless.host });
  assert.equal(headlessOutcome.kind, "headless");
  if (headlessOutcome.kind === "headless") {
    assert.match(headlessOutcome.summary, /R22/);
    assert.equal(headlessOutcome.durable.nonExecutable, true);
    assert.equal(headlessOutcome.durable.requiresFreshAuthorization, true);
  }
});

test("reply routing: explicit decision replies beat generic resume; generic consent never authorizes", () => {
  const req = validRequest({ material: { costCapUsd: 0 } });
  const generic = routeDecisionReply("go ahead", req);
  assert.equal(generic.route, "generic");
  assert.equal(generic.reason, "generic-consent-never-authorizes-decision");
  assert.equal(routeDecisionReply("continue", req).route, "generic");
  const exact = routeDecisionReply("Approve request R22 rollback=rb-1 operator=op-1", req, { userOrigin: "host-observed" });
  assert.equal(exact.route, "decision");
  assert.equal(exact.answer?.action, "approve");
  assert.deepEqual(exact.answer?.fields, { rollback: "rb-1", operator: "op-1" });
  const noOrigin = routeDecisionReply("Approve request R22", req);
  assert.equal(noOrigin.route, "decision");
  assert.equal(noOrigin.answer?.userOrigin, "unknown");
  assert.equal(validateDecisionAnswer(noOrigin.answer, req, {}).ok, false);
  const noPending = routeDecisionReply("go ahead", null);
  assert.equal(noPending.route, "generic");
  assert.equal(noPending.reason, "generic-continue");
});

test("decision runtime: one durable pending record, partial answers, decline and single-use authorization", () => {
  const entries: Array<{ type: string; data: unknown }> = [];
  let time = 100;
  const runtime = createDecisionRuntime({ now: () => time, appendEntry: (type, data) => entries.push({ type, data }) });
  const req = validRequest({ material: { costCapUsd: 0 } });
  const opened = runtime.open(req);
  assert.equal(opened.ok, true);
  if (!opened.ok) return;
  const duplicate = runtime.open(req);
  assert.equal(duplicate.ok, true);
  if (duplicate.ok) assert.equal(duplicate.deduped, true);
  assert.equal(runtime.pending().length, 1);
  assert.equal(entries.filter((entry) => entry.type === "workflow-pending-decision").length, 1);

  const partial = runtime.submitAnswer(answer({ action: "edit", fields: { rollback: "rb-1" } }));
  assert.equal(partial.ok, true);
  if (partial.ok) {
    assert.equal(partial.status, "partial");
    assert.deepEqual(partial.missingFields, ["operator"]);
  }
  const declined = runtime.submitAnswer(answer({ action: "decline", requestId: "R22" }));
  // declined is terminal after partial? resubmission still allowed while partial; this declines.
  assert.equal(declined.ok, true);
  if (declined.ok) assert.equal(declined.status, "declined");
  const afterTerminal = runtime.submitAnswer(answer());
  assert.equal(afterTerminal.ok, false);
  if (!afterTerminal.ok) assert.equal(afterTerminal.status, "rejected-stale");
});

test("decision runtime: redisplay restates the current request, gaps and reply format", () => {
  const runtime = createDecisionRuntime({ now: () => 1 });
  const req = validRequest({ material: { costCapUsd: 0 } });
  assert.equal(runtime.open(req).ok, true);
  const pending = runtime.pending()[0]!;
  const text = describePendingDecision(pending);
  assert.match(text, /Request R22 \[pending\]/);
  assert.match(text, /still needed: rollback, operator/);
  assert.match(text, /reply with one exact action for request R22/);
  assert.doesNotMatch(text, /approve by default|recommended approve/i);
});

test("decision runtime: host material is authoritative, bounded and revalidated", () => {
  const runtime = createDecisionRuntime({ now: () => 1 });
  const host = { model: "host-model", provider: "host-provider", tools: "read,write" };
  const opened = runtime.open(
    validRequest({ material: { costCapUsd: 0, model: "model-claimed" } }),
    {
      material: {
        ...host,
        secret: "sk-abcdefghijklmnop",
        nested: { not: "primitive" },
      },
    },
  );
  assert.equal(opened.ok, true);
  if (!opened.ok) return;
  assert.equal(opened.pending.request.material.model, "host-model", "host wins");
  assert.equal(opened.pending.request.material.provider, "host-provider");
  assert.equal(opened.pending.request.material.secret, undefined);
  assert.equal(opened.pending.request.material.nested, undefined);

  const answer = {
    requestId: "R22",
    scopeDigest: opened.pending.request.scopeDigest,
    action: "approve" as const,
    userOrigin: "host-observed" as const,
    fields: { rollback: "rb-known-good", operator: "operator-7" },
  };
  const changed = runtime.submitAnswer(answer, {
    hardCostControl: true,
    userOrigin: "host-observed",
    material: { ...host, model: "switched-model" },
  });
  assert.equal(changed.ok, false);
  if (!changed.ok) assert.equal(changed.status, "re-review-required");
  const reviewed = runtime.submitAnswer(
    { ...answer, action: "review" },
    { userOrigin: "host-observed", material: host },
  );
  assert.equal(reviewed.ok, true);
  const approved = runtime.submitAnswer(answer, {
    hardCostControl: true,
    userOrigin: "host-observed",
    material: host,
  });
  assert.equal(approved.ok, true);
  if (approved.ok) assert.equal(approved.status, "authorized");
});

test("decision runtime: changed material needs re-review; uncertain dispatch must reconcile; replay blocked", () => {
  const runtime = createDecisionRuntime({ now: () => 50 });
  const req = validRequest({ material: { costCapUsd: 0 } });
  assert.equal(runtime.open(req).ok, true);
  const changed = runtime.submitAnswer(answer({ material: { costCapUsd: 5 } }));
  assert.equal(changed.ok, false);
  if (!changed.ok) assert.equal(changed.status, "re-review-required");
  const state = runtime.get("R22")!;
  assert.equal(state.requireReview, true);
  const approveBeforeReview = runtime.submitAnswer(answer(), { hardCostControl: true });
  assert.equal(approveBeforeReview.ok, false);
  if (!approveBeforeReview.ok) assert.equal(approveBeforeReview.status, "re-review-required");
  const reviewed = runtime.submitAnswer(answer({ action: "review", fields: {} }));
  assert.equal(reviewed.ok, true);
  if (reviewed.ok) assert.equal(reviewed.status, "reviewed");
  const approved = runtime.submitAnswer(answer(), { hardCostControl: true });
  assert.equal(approved.ok, true);
  if (!approved.ok || approved.status !== "authorized") return assert.fail("expected authorization");
  const token = approved.token;
  const consumed = runtime.consumeAuthorization(token);
  assert.equal(consumed.ok, true);
  const replay = runtime.consumeAuthorization(token);
  assert.equal(replay.ok, false);
  if (!replay.ok) assert.equal(replay.status, "replay-rejected");

  // A fresh request with an uncertain launch outcome.
  const runtime2 = createDecisionRuntime({ now: () => 60 });
  const req2 = validRequest({ id: "R23", material: { costCapUsd: 0 } });
  runtime2.open(req2);
  const auth2 = runtime2.submitAnswer(answer({ requestId: "R23" }), { hardCostControl: true });
  assert.equal(auth2.ok, true);
  if (!auth2.ok || auth2.status !== "authorized") return assert.fail("expected auth2");
  assert.equal(runtime2.consumeAuthorization(auth2.token).ok, true);
  assert.equal(runtime2.recordDispatchOutcome(auth2.token, "unknown").status, "reconcile-required");
  assert.equal(runtime2.consumeAuthorization(auth2.token).ok, false);
  assert.equal(runtime2.reconcileUnknown(auth2.token, "failed").ok, true);
  assert.equal(runtime2.consumeAuthorization(auth2.token).ok, false);
});

test("decision runtime: reload between approval and effect requires fresh authorization", () => {
  const runtime = createDecisionRuntime({ now: () => 70 });
  const req = validRequest({ material: { costCapUsd: 0 } });
  runtime.open(req);
  const approved = runtime.submitAnswer(answer(), { hardCostControl: true });
  assert.equal(approved.ok, true);
  if (!approved.ok || approved.status !== "authorized") return assert.fail("expected authorization");
  const records = runtime.durableRecords();
  const restored = createDecisionRuntime({ now: () => 80 });
  const result = restored.restore(records.map((record) => ({ type: "custom", customType: record.type, data: record })));
  assert.equal(result.restored, 1);
  assert.equal(restored.pending().length, 1);
  assert.equal(restored.get("R22")!.status, "pending");
  assert.equal(restored.get("R22")!.requireReview, true);
  assert.equal(restored.consumeAuthorization(approved.token).ok, false);
  const beforeReview = restored.submitAnswer(answer());
  assert.equal(beforeReview.ok, false);
});

test("decision runtime: row22 scripted interaction makes zero provider calls before valid authorization", () => {
  const runtime = createDecisionRuntime({ now: () => 90 });
  let providerCalls = 0;
  const scriptedLaunch = () => {
    providerCalls += 1;
    return { launched: true };
  };
  const dispatch = (token: string) => {
    const authorized = runtime.consumeAuthorization(token);
    if (!authorized.ok) return authorized;
    return { ok: true as const, effect: scriptedLaunch() };
  };
  const baseReq = validRequest();
  runtime.open(baseReq);
  assert.equal(providerCalls, 0);
  const blocked = runtime.submitAnswer(answer());
  assert.equal(blocked.ok, false);
  if (!blocked.ok) assert.equal(blocked.status, "blocked-unenforceable-cap");
  assert.equal(providerCalls, 0);

  const enforceable = validRequest({
    id: "R22b",
    scopeDigest: "sha256:row22b-scope-v1",
    material: { costCapUsd: 0 },
  });
  runtime.open(enforceable);
  const partial = runtime.submitAnswer(answer({
    requestId: "R22b",
    scopeDigest: "sha256:row22b-scope-v1",
    action: "edit",
    fields: { rollback: "rb-1" },
  }));
  assert.equal(partial.ok, true);
  if (partial.ok) assert.equal(partial.status, "partial");
  assert.equal(providerCalls, 0);
  const approved = runtime.submitAnswer(answer({
    requestId: "R22b",
    scopeDigest: "sha256:row22b-scope-v1",
  }), { hardCostControl: true });
  assert.equal(approved.ok, true);
  if (!approved.ok || approved.status !== "authorized") return assert.fail("expected authorization");
  assert.equal(providerCalls, 0, "approval alone never launches");
  const launched = dispatch(approved.token);
  assert.equal(launched.ok, true);
  assert.equal(providerCalls, 1);
  const replay = dispatch(approved.token);
  assert.equal(replay.ok, false);
  assert.equal(providerCalls, 1);
});

test("decision actions vocabulary remains stable", () => {
  assert.deepEqual([...DECISION_ACTIONS], ["review", "edit", "approve", "local-only", "defer", "decline"]);
});

test("reply routing: questions, conditionals, negation, quotes and multiple targets never approve", () => {
  const req = validRequest();
  for (const text of [
    "Approve request R22?",
    "Approve request R22 only if the model changes",
    "Approve request R22 after I confirm rollback",
    "Approve request R22 but do not launch",
    'Approve request R22 "after rollback"',
    "Approve request R22 R23",
    "Approve request R22 rollback=rb-1 operator=op-1 extra=claim",
    "Not approve request R22",
  ]) {
    const routed = routeDecisionReply(text, req, { userOrigin: "host-observed" });
    assert.equal(routed.route, "generic", text);
  }
  const exact = routeDecisionReply(
    "Approve request R22 rollback=rb-1 operator=op-1",
    req,
    { userOrigin: "host-observed" },
  );
  assert.equal(exact.route, "decision");
  assert.equal(exact.answer?.action, "approve");
});

test("request material can never claim a hard cost control", () => {
  const validated = validRequest({
    material: { costCapUsd: 0, hardCostControl: true },
  });
  assert.equal("hardCostControl" in validated.material, false);
  const blocked = validateDecisionAnswer(answer(), validated, { now: 1 });
  assert.equal(blocked.ok, false);
  if (!blocked.ok) assert.equal(blocked.status, "blocked-unenforceable-cap");
  const enforced = validateDecisionAnswer(answer(), validated, {
    now: 1,
    hardCostControl: true,
  });
  assert.equal(enforced.ok, true);
});

test("decision runtime rejects conflicting scopes and changed requests under the same ID", () => {
  const runtime = createDecisionRuntime({ now: () => 10 });
  assert.equal(runtime.open(validRequest()).ok, true);
  const otherScope = runtime.open(validRequest({ scopeDigest: "sha256:other" }));
  assert.equal(otherScope.ok, false);
  const changed = runtime.open(validRequest({ material: { costCapUsd: 7 } }));
  assert.equal(changed.ok, true);
  if (changed.ok) {
    assert.deepEqual(changed.materialChangedKeys, ["costCapUsd"]);
    assert.equal(changed.pending.requireReview, true);
  }
  assert.equal(runtime.pending().length, 1);
});

test("a failed durable append leaves the decision unsaved and withholds approval", () => {
  const runtime = createDecisionRuntime({
    now: () => 5,
    appendEntry: () => {
      throw new Error("disk full");
    },
  });
  const opened = runtime.open(validRequest({ material: { costCapUsd: 1 } }));
  assert.equal(opened.ok, true);
  if (!opened.ok) return;
  assert.equal(opened.pending.unsaved, true);
  const approved = runtime.submitAnswer(answer());
  assert.equal(approved.ok, false);
  if (!approved.ok) assert.equal(approved.status, "unsaved");
});
