import test from "node:test";
import assert from "node:assert/strict";

import {
  beginParentRequest,
  boundProviderHealthState,
  createProviderHealthState,
  classifyProviderFailure,
  noteBuilderFailure,
  noteParentSuccess,
  noteParentTurnCandidate,
  parkProviderDecision,
  providerAdmission,
  providerIncidentNotice,
  providerLocalControlLine,
  providerStatusFacts,
  providerUnavailableLine,
  restoreProviderHealthState,
  routeFailureFor,
  settleParentRequest,
  shouldNotifyProviderIncident,
} from "./provider-health.ts";
import { orchestratorActivity } from "./orchestrator-activity.ts";
import { directorActivity } from "./director-activity.ts";

test("provider classifier keeps outage classes distinct and sanitizes labels", () => {
  const cases: Array<[string, string, number | undefined, boolean]> = [
    ["HTTP 503 service unavailable", "transient_5xx", 503, true],
    ["HTTP 502 bad gateway", "transient_5xx", 502, true],
    ["HTTP 429 queue_full", "rate_limit", 429, true],
    ["HTTP 402 insufficient_quota", "quota", 402, false],
    ["HTTP 401 invalid api key", "auth", 401, false],
    ["model_not_found for ai/x", "model_missing", undefined, false],
    ["context_length_exceeded: maximum context", "context_overflow", undefined, false],
    ["ECONNRESET socket hang up", "connection", undefined, true],
  ];
  for (const [message, kind, status, retryable] of cases) {
    const cls = classifyProviderFailure({ message });
    assert.equal(cls.kind, kind, message);
    assert.equal(cls.status, status, message);
    assert.equal(cls.retryable, retryable, message);
    assert.equal(cls.provider, true, message);
  }
  const aborted = classifyProviderFailure({ message: "Request aborted", aborted: true });
  assert.equal(aborted.kind, "interrupted");
  assert.equal(aborted.provider, false);
  const code = classifyProviderFailure({ message: "SyntaxError in local module" });
  assert.equal(code.kind, "code");
  assert.equal(code.provider, false);
  const raw = classifyProviderFailure({
    message: "HTTP 503 {\"error\":\"unreconciled_job\",\"body\":\"x\".repeat(10000)}",
  });
  assert.equal(raw.label, "503 service unavailable");
  assert.ok(raw.label.length < 80);
});

test("parent candidate errors replace on later success and finalize only at settlement", () => {
  const state = createProviderHealthState();
  beginParentRequest(state, { requestId: "r1", route: "ai/mistral", at: 100 });
  noteParentTurnCandidate(state, {
    requestId: "r1",
    route: "ai/mistral",
    outcome: "error",
    message: "HTTP 503 service unavailable",
    at: 200,
  });
  // A transient error followed by success in the same run leaves no outage.
  noteParentTurnCandidate(state, {
    requestId: "r1",
    route: "ai/mistral",
    outcome: "completed",
    at: 300,
  });
  assert.equal(settleParentRequest(state, { requestId: "r1", outcome: "completed", at: 400 }), undefined);
  assert.equal(routeFailureFor(state, "ai/mistral", "parent"), undefined);

  beginParentRequest(state, { requestId: "r2", route: "ai/mistral", at: 500 });
  noteParentTurnCandidate(state, {
    requestId: "r2",
    route: "ai/mistral",
    outcome: "error",
    message: "HTTP 503 service unavailable",
    at: 600,
  });
  assert.equal(providerAdmission(state, { role: "parent", route: "ai/mistral", now: 650, automatic: true }).allowed, true, "candidate alone is not a finalized outage");
  const finalized = settleParentRequest(state, { requestId: "r2", outcome: "error", at: 700 });
  assert.equal(finalized?.kind, "transient_5xx");
  assert.equal(finalized?.status, 503);
  assert.equal(providerAdmission(state, { role: "parent", route: "ai/mistral", now: 710, automatic: true }).allowed, false);
  assert.equal(providerAdmission(state, { role: "parent", route: "ai/mistral", now: 710, explicit: true }).status, "cooldown");
  assert.equal(providerAdmission(state, { role: "parent", route: "ai/mistral", now: 700 + 30_000, explicit: true }).allowed, true);
  assert.equal(providerAdmission(state, { role: "parent", route: "ai/mistral", now: 700 + 30_000, automatic: true }).allowed, false);
  // Successful requested answer evidence clears only that route and decision.
  noteParentSuccess(state, { route: "ai/mistral", at: 40_000 });
  assert.equal(routeFailureFor(state, "ai/mistral", "parent"), undefined);
});

test("a shared Builder route exhausts the parent route and suppresses automatic wakes", () => {
  const state = createProviderHealthState();
  const failure = noteBuilderFailure(state, {
    route: "ai-z8/mistral-5-nano",
    message: "HTTP 503 unreconciled_job raw gateway body",
    failureKind: "provider",
    at: 1_000,
    attemptId: "row-1-attempt-2",
    rowRef: "1",
    runId: "run-q",
  });
  assert.ok(failure);
  assert.equal(failure?.status, 503);
  assert.equal(failure?.summary, "503 service unavailable");
  assert.equal(providerAdmission(state, {
    role: "parent",
    route: "ai-z8/mistral-5-nano",
    now: 1_100,
    automatic: true,
  }).allowed, false);
  assert.equal(providerAdmission(state, {
    role: "builder",
    route: "ai-z8/mistral-5-nano",
    now: 1_100,
  }).allowed, false, "repetitive fresh launches on the known failed route are refused before admission");
  assert.equal(providerAdmission(state, {
    role: "parent",
    route: "healthy/other",
    now: 1_100,
    automatic: true,
  }).allowed, true, "a separate healthy parent route may receive one report");

  const parked = parkProviderDecision(state, {
    key: "run-q|1|row-1-attempt-2|6|failed",
    runId: "run-q",
    rowRef: "1",
    attemptId: "row-1-attempt-2",
    revision: 6,
    outcome: "failed",
    parkedAt: 1_200,
    reason: "provider_unavailable",
  });
  assert.equal(state.pendingDecision?.key, parked.key);
  assert.equal(providerAdmission(state, {
    role: "parent",
    route: "healthy/other",
    now: 1_300,
    automatic: true,
  }).allowed, false, "parked decision blocks automatic wakes even on another route");
});

test("Q status lines show exact outage, local controls and rounds; notice is one bounded summary", () => {
  const state = createProviderHealthState();
  noteBuilderFailure(state, {
    route: "ai-z8/mistral-5-nano",
    message: "HTTP 503 service unavailable",
    failureKind: "provider",
    at: 1_000,
    attemptId: "a3",
    rowRef: "1",
    runId: "run-q",
  });
  const facts = providerStatusFacts(state, { route: "ai-z8/mistral-5-nano", now: 2_000 });
  assert.equal(facts?.unavailable, true);
  assert.equal(facts?.status, 503);
  assert.match(providerUnavailableLine({ status: 503, rowRef: "1", shared: true }), /^Provider unavailable \(503\) · Row 1 interrupted · No Builder running/);
  assert.equal(providerLocalControlLine({ roundsUsed: 3, roundsMax: 5, lastProductiveRound: 1 }), "3/5 rounds used · Last work in round 1 · Use /orchestrator status for recovery");
  const failure = routeFailureFor(state, "ai-z8/mistral-5-nano", "builder")!;
  assert.equal(shouldNotifyProviderIncident(state, failure, 2_000), true);
  assert.equal(shouldNotifyProviderIncident(state, failure, 2_001), false);
  const notice = providerIncidentNotice({ failure, roundsUsed: 3, roundsMax: 5, lastProductiveRound: 1 });
  assert.match(notice, /Builder provider failed/);
  assert.match(notice, /3\/5 rounds used/);
  assert.doesNotMatch(notice, /unreconciled_job|raw gateway|<html/i);
  assert.ok(notice.length < 400);

  const activity = orchestratorActivity({
    runPhase: "interrupted",
    providerOutage: {
      shared: true,
      status: 503,
      rowRef: "1",
      roundsUsed: 3,
      roundsMax: 5,
      lastProductiveRound: 1,
    },
  });
  assert.ok(activity);
  assert.match(activity.line, /Provider unavailable \(503\) · Row 1 interrupted · No Builder running/);
  assert.match(activity.line, /3\/5 rounds used · Last work in round 1/);
  const director = directorActivity({
    runPhase: "running",
    childPhase: "running",
    rootActivity: "unavailable",
  });
  assert.ok(director);
  assert.match(director.line, /^Parent unavailable · Child running/);
});

test("provider health persistence is bounded, sanitized and conservatively restored", () => {
  const state = createProviderHealthState();
  beginParentRequest(state, { requestId: "r1", route: "p/m", decisionKey: "d1", at: 10 });
  noteParentTurnCandidate(state, {
    requestId: "r1",
    route: "p/m",
    outcome: "error",
    message: "HTTP 503 \"secret\":\"sk-abcdefghijklmnop\" " + "x".repeat(4000),
    at: 20,
  });
  settleParentRequest(state, { requestId: "r1", outcome: "error", at: 30 });
  parkProviderDecision(state, {
    key: "run|1|a|1|failed",
    runId: "run",
    rowRef: "1",
    attemptId: "a",
    revision: 1,
    outcome: "failed",
    parkedAt: 40,
    reason: "provider_unavailable",
  });
  const bounded = boundProviderHealthState(state);
  const json = JSON.stringify(bounded);
  assert.doesNotMatch(json, /sk-abcdefghijklmnop/);
  assert.ok(json.length < 4_000);
  const restored = restoreProviderHealthState(bounded);
  assert.equal(restored.routes["p/m"]?.parent?.status, 503);
  assert.equal(restored.pendingDecision?.key, "run|1|a|1|failed");
  assert.equal(restored.parentRequest, undefined, "transient in-flight candidate is not persisted");
  assert.equal(restoreProviderHealthState({ version: 99 }).version, 1);
});
