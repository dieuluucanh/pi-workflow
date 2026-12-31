/** Durable, cancellable Director evaluation lifecycle tests. */
import assert from "node:assert/strict";
import test from "node:test";

import {
  createDirectorEvaluationAdapter,
  createDirectorSupervisorRuntime,
  type DirectorEvaluationWorker,
  type DirectorEvaluationWorkerCallbacks,
  type DirectorEvaluationWorkerHandle,
  type DirectorSupervisorRuntime,
} from "./director-supervisor-runtime.ts";
import {
  createDirectorSupervisorRecord,
  directorEvaluationClaim,
  reduceDirectorSupervisor,
  restoreDirectorSupervisor,
  type DirectorEvaluationAdmission,
  type DirectorEvaluationClaim,
  type DirectorEvaluationRecord,
  type DirectorEvaluationResult,
  type DirectorSupervisorRecord,
  type DirectorSupervisorTransition,
} from "./director-supervisor.ts";
import { nextDirectorProgression } from "./director-progression.ts";
import { encodeDirectorSupervisorEnvelope } from "./director-authority.ts";
import {
  observeSupervisorAuthority,
  verifySupervisorAppend,
} from "./director-supervisor-store.ts";
import { bindMilestones, createDirectorRun, type DirectorRun } from "./director-run.ts";
import { evaluateProject, type ProjectEvaluation } from "./project-evaluation.ts";

function makeRun(): DirectorRun {
  const bound = bindMilestones(
    createDirectorRun({
      runId: "run-evaluation",
      roadmapPath: "/w/.pi/plans/roadmap.md",
      roadmapHash: "roadmap-hash",
      gate: "roadmap",
      createdAt: 1,
    }),
    [{ text: "integrated milestone" }],
    { maxMilestones: 2 },
  );
  if (!bound.ok) throw new Error(bound.reason);
  return {
    ...bound.value,
    phase: "running",
    rows: bound.value.rows.map((row) => ({ ...row, status: "accepted" as const })),
  };
}

function makeRecord(): DirectorSupervisorRecord {
  return createDirectorSupervisorRecord(makeRun());
}

function makeAdmission(
  overrides: Partial<DirectorEvaluationAdmission> = {},
): DirectorEvaluationAdmission {
  return {
    batchId: "batch-1",
    runId: "run-evaluation",
    ownerSession: "session-1",
    branchIdentity: "branch-1",
    generation: 1,
    goalDigest: "roadmap-hash",
    roadmapDigest: "roadmap-hash",
    candidateDigest: "candidate-1",
    manifestDigest: "roadmap-hash",
    remainingBudget: 2,
    deadline: 4_000_000_000_000,
    ...overrides,
  };
}

function makeEvaluation(
  candidateDigest: string,
  batchId: string,
  state: "complete" | "incomplete" = "complete",
): ProjectEvaluation {
  const candidate = { projectRevision: 1, workspace: "/w", candidateDigest };
  const criteria = [{
    id: "goal-1",
    text: "the integrated journey works",
    source: "user" as const,
    check: { kind: "journey" as const },
  }];
  const evidence = state === "complete"
    ? [{
        criterionId: "goal-1",
        outcome: "verified" as const,
        evidence: ["host-observed:goal-1"],
        at: 2,
        origin: "integrated-check" as const,
        candidate,
      }]
    : [];
  return evaluateProject({ candidate, criteria, evidence, at: 2, batchId });
}

function changed(transition: DirectorSupervisorTransition): DirectorSupervisorRecord {
  if (!transition.ok) assert.fail(transition.reason);
  return transition.record;
}

function effects(transition: DirectorSupervisorTransition) {
  if (!transition.ok) assert.fail(transition.reason);
  return transition.effects;
}

function claimFor(
  record: DirectorSupervisorRecord,
  jobId = "job-1",
  attempt = 1,
  cursor = "cursor-1",
): DirectorEvaluationClaim {
  const evaluation = record.evaluation;
  assert.ok(evaluation);
  const claim = directorEvaluationClaim({
    ...evaluation,
    inFlightJobId: jobId,
    attempt,
    cursor,
  });
  assert.ok(claim);
  return claim;
}

function resultFor(
  claim: DirectorEvaluationClaim,
  state: "complete" | "incomplete" = "complete",
): DirectorEvaluationResult {
  return {
    ...claim,
    evaluation: makeEvaluation(claim.candidateDigest, claim.batchId, state),
    evidenceRefs: [`evidence:${claim.jobId}`],
  };
}

function admittedRecord(): { record: DirectorSupervisorRecord; transition: DirectorSupervisorTransition } {
  const transition = reduceDirectorSupervisor(makeRecord(), {
    type: "evaluation_admitted",
    batch: makeAdmission(),
    at: 10,
  });
  return { record: changed(transition), transition };
}

function claimedRecord(): { record: DirectorSupervisorRecord; claim: DirectorEvaluationClaim } {
  const admitted = admittedRecord();
  const claim = claimFor(admitted.record);
  const transition = reduceDirectorSupervisor(admitted.record, {
    type: "evaluation_job_claimed",
    claim,
    at: 11,
  });
  return { record: changed(transition), claim };
}

async function waitFor(predicate: () => boolean, message: string): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (!predicate()) {
    if (Date.now() >= deadline) assert.fail(message);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

async function flush(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
  await Promise.resolve();
}

interface FakeJob {
  claim: DirectorEvaluationClaim;
  callbacks: DirectorEvaluationWorkerCallbacks;
  signal: AbortSignal;
  cancelled: boolean;
  recovered: boolean;
}

class FakeWorker implements DirectorEvaluationWorker {
  readonly jobs: FakeJob[] = [];
  readonly prepared: DirectorEvaluationRecord[] = [];
  prepareCount = 0;

  prepare(evaluation: DirectorEvaluationRecord) {
    this.prepared.push(evaluation);
    this.prepareCount += 1;
    return { jobId: `job-${this.prepareCount}`, cursor: `cursor-${this.prepareCount}` };
  }

  private job(
    claim: DirectorEvaluationClaim,
    callbacks: DirectorEvaluationWorkerCallbacks,
    signal: AbortSignal,
    recovered: boolean,
  ): DirectorEvaluationWorkerHandle {
    const job: FakeJob = { claim, callbacks, signal, cancelled: false, recovered };
    this.jobs.push(job);
    return {
      cancel: () => {
        job.cancelled = true;
      },
    };
  }

  start(
    claim: DirectorEvaluationClaim,
    callbacks: DirectorEvaluationWorkerCallbacks,
    signal: AbortSignal,
  ): DirectorEvaluationWorkerHandle {
    return this.job(claim, callbacks, signal, false);
  }

  recover(
    claim: DirectorEvaluationClaim,
    callbacks: DirectorEvaluationWorkerCallbacks,
    signal: AbortSignal,
  ): DirectorEvaluationWorkerHandle {
    return this.job(claim, callbacks, signal, true);
  }

  succeed(index = 0, state: "complete" | "incomplete" = "complete"): void {
    const job = this.jobs[index];
    assert.ok(job);
    job.callbacks.onResult({
      evaluation: makeEvaluation(job.claim.candidateDigest, job.claim.batchId, state),
      evidenceRefs: [`evidence:${job.claim.jobId}`],
    });
  }
}

interface HarnessOptions {
  initial?: DirectorSupervisorRecord;
  now?: () => number;
  silenceTimeoutMs?: number;
  append?: (next: DirectorSupervisorRecord) => void;
  observe?: () => DirectorSupervisorRecord | undefined;
  isCurrent?: () => boolean;
  onWake?: (reason: string) => void;
}

function harness(worker: FakeWorker, options: HarnessOptions = {}) {
  let runtime!: DirectorSupervisorRuntime;
  let adapter!: ReturnType<typeof createDirectorEvaluationAdapter>;
  const appended: DirectorSupervisorRecord[] = [];
  adapter = createDirectorEvaluationAdapter({
    worker,
    snapshot: () => runtime.snapshot(),
    dispatch: (event) => runtime.dispatch(event),
    now: options.now,
    silenceTimeoutMs: options.silenceTimeoutMs,
    onWake: options.onWake,
  });
  runtime = createDirectorSupervisorRuntime({
    initial: options.initial ?? makeRecord(),
    isCurrent: options.isCurrent,
    store: {
      append: (next) => {
        appended.push(next);
        options.append?.(next);
      },
      observe: options.observe,
    },
    execute: (effect, committed) => {
      if (
        effect.kind === "prepare_evaluation" ||
        effect.kind === "start_evaluation" ||
        effect.kind === "cancel_evaluation" ||
        effect.kind === "wake_operator"
      ) adapter.execute(effect, committed);
    },
  });
  adapter.restore(runtime.snapshot()!);
  return { runtime, adapter, appended };
}

test("reducer admits, claims once, records once, and fences every stale callback field", () => {
  const admitted = admittedRecord();
  assert.equal(effects(admitted.transition)[1]?.kind, "prepare_evaluation");
  assert.equal(restoreDirectorSupervisor(admitted.record).kind, "restored");
  const duplicateAdmission = reduceDirectorSupervisor(admitted.record, {
    type: "evaluation_admitted",
    batch: makeAdmission(),
    at: 11,
  });
  assert.equal(duplicateAdmission.ok, true);
  if (duplicateAdmission.ok) assert.equal(duplicateAdmission.changed, false);

  const claim = claimFor(admitted.record);
  const claimedTransition = reduceDirectorSupervisor(admitted.record, {
    type: "evaluation_job_claimed",
    claim,
    at: 12,
  });
  const claimed = changed(claimedTransition);
  assert.equal(claimed.evaluation?.state, "running");
  assert.equal(claimed.evaluation?.remainingBudget, 1);
  assert.equal(effects(claimedTransition)[1]?.kind, "start_evaluation");
  const duplicateClaim = reduceDirectorSupervisor(claimed, {
    type: "evaluation_job_claimed",
    claim,
    at: 13,
  });
  assert.equal(duplicateClaim.ok, true);
  if (duplicateClaim.ok) assert.equal(duplicateClaim.changed, false);
  const duplicateAfterClaim = reduceDirectorSupervisor(claimed, {
    type: "evaluation_admitted",
    batch: makeAdmission(),
    at: 13,
  });
  assert.equal(duplicateAfterClaim.ok, true);
  if (duplicateAfterClaim.ok) assert.equal(duplicateAfterClaim.changed, false);
  const conflictingClaim = reduceDirectorSupervisor(claimed, {
    type: "evaluation_job_claimed",
    claim: { ...claim, jobId: "job-2" },
    at: 13,
  });
  assert.equal(conflictingClaim.ok, false);

  const result = resultFor(claim);
  const mismatchedEvidence = reduceDirectorSupervisor(claimed, {
    type: "evaluation_result_recorded",
    result: {
      ...result,
      evaluation: {
        ...result.evaluation,
        evidence: result.evaluation.evidence.map((entry) => ({
          ...entry,
          batchId: "another-batch",
        })),
      },
    },
    at: 14,
  });
  assert.equal(mismatchedEvidence.ok, false);
  const closedTransition = reduceDirectorSupervisor(claimed, {
    type: "evaluation_result_recorded",
    result,
    at: 14,
  });
  const closed = changed(closedTransition);
  assert.equal(closed.evaluation?.state, "closed");
  assert.equal(closed.run.projectEvaluation?.state, "complete");
  assert.equal(closed.run.evaluationHistory?.length, 1);
  assert.equal(closed.run.evaluationAttempts, 1);
  const duplicateResult = reduceDirectorSupervisor(closed, {
    type: "evaluation_result_recorded",
    result,
    at: 15,
  });
  assert.equal(duplicateResult.ok, true);
  if (duplicateResult.ok) assert.equal(duplicateResult.changed, false);

  for (const patch of [
    { ownerSession: "other-session" },
    { branchIdentity: "other-branch" },
    { generation: 2 },
    { jobId: "other-job" },
    { attempt: 2 },
    { cursor: "other-cursor" },
    { candidateDigest: "other-candidate" },
  ]) {
    const stale = reduceDirectorSupervisor(closed, {
      type: "evaluation_result_recorded",
      result: { ...result, ...patch },
      at: 16,
    });
    assert.equal(stale.ok, false, JSON.stringify(patch));
  }
});

test("pause invalidates before cancellation and a late result cannot close the paused batch", () => {
  const claimed = claimedRecord();
  const pausedTransition = reduceDirectorSupervisor(claimed.record, {
    type: "run_paused",
    at: 20,
  });
  const paused = changed(pausedTransition);
  assert.equal(paused.run.phase, "paused");
  assert.equal(paused.evaluation?.state, "paused");
  assert.equal(paused.evaluation?.generation, 2);
  assert.equal(effects(pausedTransition)[1]?.kind, "cancel_evaluation");
  assert.equal(effects(pausedTransition)[1]?.evaluation?.generation, 1);
  assert.equal(restoreDirectorSupervisor(paused).kind, "restored");
  const alreadyPaused = changed(reduceDirectorSupervisor(
    { ...claimed.record, run: { ...claimed.record.run, phase: "paused" as const } },
    { type: "run_paused", at: 20 },
  ));
  assert.equal(alreadyPaused.evaluation?.state, "paused");
  assert.equal(alreadyPaused.evaluation?.generation, 2);
  const resumed = changed(reduceDirectorSupervisor(paused, {
    type: "run_phase_resumed",
    at: 21,
  }));
  assert.equal(nextDirectorProgression(resumed).kind, "evaluate_project");
  const reconciled = changed(reduceDirectorSupervisor(resumed, {
    type: "evaluation_reconciled",
    claim: claimed.claim,
    retry: true,
    reason: "operator resumed after pause",
    at: 22,
  }));
  assert.equal(reconciled.evaluation?.state, "admitted");
  assert.equal(reconciled.evaluation?.generation, 2);
  assert.equal(reconciled.evaluation?.attempt, 0);
  assert.equal(restoreDirectorSupervisor(reconciled).kind, "restored");
  const upgraded = restoreDirectorSupervisor({
    ...reconciled,
    evaluation: { ...reconciled.evaluation!, version: 1, previousClaim: undefined },
  });
  assert.equal(upgraded.kind, "restored");
  if (upgraded.kind === "restored") assert.equal(upgraded.record.evaluation?.version, 2);
  const duplicateReconciled = reduceDirectorSupervisor(reconciled, {
    type: "evaluation_reconciled",
    claim: claimed.claim,
    retry: true,
    reason: "operator resumed after pause",
    at: 25,
  });
  assert.equal(duplicateReconciled.ok, true);
  if (duplicateReconciled.ok) assert.equal(duplicateReconciled.changed, false);
  const failed = changed(reduceDirectorSupervisor(claimed.record, {
    type: "evaluation_failed",
    claim: claimed.claim,
    kind: "timeout",
    reason: "worker timed out",
    at: 23,
  }));
  const retryAfterFailure = changed(reduceDirectorSupervisor(failed, {
    type: "evaluation_reconciled",
    claim: claimed.claim,
    retry: true,
    reason: "reconcile after timeout",
    at: 24,
  }));
  assert.equal(retryAfterFailure.evaluation?.state, "admitted");
  assert.equal(retryAfterFailure.evaluation?.attempt, 0);
  assert.equal(restoreDirectorSupervisor(retryAfterFailure).kind, "restored");
  const late = reduceDirectorSupervisor(paused, {
    type: "evaluation_result_recorded",
    result: resultFor(claimed.claim),
    at: 21,
  });
  assert.equal(late.ok, false);
  const finalized = reduceDirectorSupervisor(claimed.record, {
    type: "run_finalized",
    outcome: "complete",
    at: 22,
  });
  assert.equal(finalized.ok, false);
  if (!finalized.ok) assert.equal(finalized.code, "evaluation_incomplete");
});

test("abort cancels the outstanding generation and stale finalization cannot succeed", () => {
  const claimed = claimedRecord();
  const abortedTransition = reduceDirectorSupervisor(claimed.record, {
    type: "run_aborted",
    reason: "operator stop",
    at: 30,
  });
  const aborted = changed(abortedTransition);
  assert.equal(aborted.evaluation?.state, "cancelled");
  assert.equal(effects(abortedTransition)[1]?.kind, "cancel_evaluation");
  const late = reduceDirectorSupervisor(aborted, {
    type: "evaluation_result_recorded",
    result: resultFor(claimed.claim),
    at: 31,
  });
  assert.equal(late.ok, false);

  const closed = claimedRecord();
  const result = resultFor(closed.claim);
  const settled = changed(reduceDirectorSupervisor(closed.record, {
    type: "evaluation_result_recorded",
    result,
    at: 32,
  }));
  const staleFinal = reduceDirectorSupervisor(
    { ...settled, run: { ...settled.run, roadmapHash: "changed-roadmap" } },
    { type: "run_finalized", outcome: "complete", at: 33 },
  );
  assert.equal(staleFinal.ok, false);
  if (!staleFinal.ok) assert.equal(staleFinal.code, "evaluation_stale");
});

test("runtime starts one worker, returns promptly, and ignores duplicate completion", async () => {
  const worker = new FakeWorker();
  const h = harness(worker);
  const admission = await h.runtime.dispatch({
    type: "evaluation_admitted",
    batch: makeAdmission(),
    at: 40,
  });
  assert.equal(admission.ok, true);
  await waitFor(() => h.runtime.snapshot()?.evaluation?.state === "running", "worker did not start");
  assert.equal(worker.jobs.length, 1);
  assert.equal(h.runtime.snapshot()?.evaluation?.remainingBudget, 1);
  const revision = h.runtime.snapshot()?.revision;
  worker.succeed();
  await waitFor(() => h.runtime.snapshot()?.evaluation?.state === "closed", "result was not committed");
  assert.equal(h.runtime.snapshot()?.run.projectEvaluation?.state, "complete");
  const closedRevision = h.runtime.snapshot()?.revision;
  worker.succeed();
  await flush();
  assert.equal(h.runtime.snapshot()?.revision, closedRevision);
  assert.equal(worker.jobs.length, 1);
  assert.notEqual(closedRevision, revision);
  h.adapter.dispose();
  h.runtime.dispose();
});

test("pause and abort remain responsive while a job is delayed and fence its late callback", async () => {
  const worker = new FakeWorker();
  const h = harness(worker);
  await h.runtime.dispatch({ type: "evaluation_admitted", batch: makeAdmission(), at: 50 });
  await waitFor(() => worker.jobs.length === 1, "delayed worker did not start");
  const paused = await h.runtime.dispatch({ type: "run_paused", at: 51 });
  assert.equal(paused.ok, true);
  assert.equal(h.runtime.snapshot()?.evaluation?.state, "paused");
  assert.equal(worker.jobs[0]?.cancelled, true);
  const before = JSON.stringify(h.runtime.snapshot());
  worker.succeed();
  await flush();
  assert.equal(JSON.stringify(h.runtime.snapshot()), before);
  assert.equal(worker.jobs.length, 1);
  h.adapter.dispose();
  h.runtime.dispose();
});

test("a branch change fences a late callback without a result append", async () => {
  const worker = new FakeWorker();
  let current = true;
  const h = harness(worker, { isCurrent: () => current });
  await h.runtime.dispatch({ type: "evaluation_admitted", batch: makeAdmission(), at: 55 });
  await waitFor(() => worker.jobs.length === 1, "branch-test worker did not start");
  current = false;
  const before = JSON.stringify(h.runtime.snapshot());
  const appends = h.appended.length;
  worker.succeed();
  await flush();
  assert.equal(JSON.stringify(h.runtime.snapshot()), before);
  assert.equal(h.appended.length, appends);
  assert.equal(h.runtime.snapshot()?.evaluation?.state, "running");
  h.adapter.dispose();
  h.runtime.dispose();
});

test("an unavailable preparation fails durably without launching a job", async () => {
  const worker = new FakeWorker();
  worker.prepare = () => {
    throw new Error("worker unavailable");
  };
  const h = harness(worker);
  const admission = await h.runtime.dispatch({
    type: "evaluation_admitted",
    batch: makeAdmission(),
    at: 56,
  });
  assert.equal(admission.ok, true);
  await waitFor(() => h.runtime.snapshot()?.evaluation?.state === "failed", "preparation failure was not durable");
  assert.equal(worker.jobs.length, 0);
  assert.equal(restoreDirectorSupervisor(h.runtime.snapshot()!).kind, "restored");
  h.adapter.dispose();
  h.runtime.dispose();
});

test("a failed claim append runs no worker and never advances authority", async () => {
  const worker = new FakeWorker();
  const h = harness(worker, {
    append: (next) => {
      if (next.evaluation?.state === "running") throw new Error("disk full");
    },
  });
  await h.runtime.dispatch({ type: "evaluation_admitted", batch: makeAdmission(), at: 60 });
  await waitFor(() => h.appended.length >= 2, "claim append was not attempted");
  await flush();
  assert.equal(worker.jobs.length, 0);
  assert.equal(h.runtime.snapshot()?.evaluation?.state, "admitted");
  assert.equal(h.runtime.snapshot()?.revision, 1);
  h.adapter.dispose();
  h.runtime.dispose();
});

test("an ambiguous claim append is adopted only on exact read-back and then starts once", async () => {
  const worker = new FakeWorker();
  let persisted: DirectorSupervisorRecord | undefined;
  const h = harness(worker, {
    append: (next) => {
      persisted = next;
      if (next.evaluation?.state === "running") throw new Error("connection lost after write");
    },
    observe: () => persisted,
  });
  await h.runtime.dispatch({ type: "evaluation_admitted", batch: makeAdmission(), at: 70 });
  await waitFor(() => worker.jobs.length === 1, "confirmed ambiguous claim did not start");
  assert.equal(h.runtime.snapshot()?.evaluation?.state, "running");
  assert.equal(worker.jobs.length, 1);
  h.adapter.dispose();
  h.runtime.dispose();
});

test("restore reconciles a claimed job and reuses evidence already written", async () => {
  const claimed = claimedRecord();
  const worker = new FakeWorker();
  const h = harness(worker, { initial: claimed.record });
  await waitFor(() => worker.jobs.length === 1, "recovery did not attach");
  assert.equal(worker.jobs[0]?.recovered, true);
  await waitFor(() => h.runtime.snapshot()?.evaluation?.state === "recovering", "recovery state missing");
  worker.succeed();
  await waitFor(() => h.runtime.snapshot()?.evaluation?.state === "closed", "recovered result missing");
  h.adapter.dispose();
  h.runtime.dispose();

  const result = resultFor(claimed.claim);
  const evidenceWritten: DirectorSupervisorRecord = {
    ...claimed.record,
    run: { ...claimed.record.run, projectEvaluation: result.evaluation },
  };
  const secondWorker = new FakeWorker();
  const second = harness(secondWorker, { initial: evidenceWritten });
  await waitFor(() => second.runtime.snapshot()?.evaluation?.state === "closed", "evidence was not reused");
  assert.equal(secondWorker.jobs.length, 0);
  second.adapter.dispose();
  second.runtime.dispose();
});

test("paused restore waits for resume and then recovers exactly once", async () => {
  const claimed = claimedRecord();
  const worker = new FakeWorker();
  const h = harness(worker, {
    initial: {
      ...claimed.record,
      run: { ...claimed.record.run, phase: "paused" as const },
    },
  });
  await waitFor(() => h.runtime.snapshot()?.evaluation?.state === "recovering", "paused recovery was not recorded");
  await flush();
  assert.equal(worker.jobs.length, 0);
  await h.runtime.dispatch({ type: "run_phase_resumed", at: 85 });
  h.adapter.restore(h.runtime.snapshot()!);
  await waitFor(() => worker.jobs.length === 1, "resume did not recover the job");
  h.adapter.restore(h.runtime.snapshot()!);
  await flush();
  assert.equal(worker.jobs.length, 1);
  h.adapter.dispose();
  h.runtime.dispose();
});

test("silence and absolute timeout fail closed and cancel the worker", async () => {
  const silentWorker = new FakeWorker();
  const silent = harness(silentWorker, { silenceTimeoutMs: 20 });
  await silent.runtime.dispatch({
    type: "evaluation_admitted",
    batch: makeAdmission({ deadline: Date.now() + 1_000 }),
    at: Date.now(),
  });
  await waitFor(() => silentWorker.jobs.length === 1, "silence worker did not start");
  await waitFor(() => silent.runtime.snapshot()?.evaluation?.state === "failed", "silence did not fail");
  assert.equal(silentWorker.jobs[0]?.cancelled, true);
  silent.adapter.dispose();
  silent.runtime.dispose();

  const realWorker = new FakeWorker();
  const real = harness(realWorker, { silenceTimeoutMs: 0 });
  await real.runtime.dispatch({
    type: "evaluation_admitted",
    batch: makeAdmission({ deadline: Date.now() + 100 }),
    at: Date.now(),
  });
  await waitFor(() => realWorker.jobs.length === 1, "timeout worker did not start");
  await waitFor(() => real.runtime.snapshot()?.evaluation?.state === "failed", "absolute timeout did not fail");
  assert.equal(realWorker.jobs[0]?.cancelled, true);
  real.adapter.dispose();
  real.runtime.dispose();
});

test("product mode refuses direct finalization without a durable evaluation batch", () => {
  const base = makeRecord();
  const productRecord: DirectorSupervisorRecord = {
    ...base,
    run: {
      ...base.run,
      project: {
        productBrief: { brief: { digest: "brief" } },
        goal: { digest: "goal", successCriteria: [] },
      } as unknown as DirectorRun["project"],
    },
  };
  const finalized = reduceDirectorSupervisor(productRecord, {
    type: "run_finalized",
    outcome: "complete",
    at: 95,
  });
  assert.equal(finalized.ok, false);
  if (!finalized.ok) assert.equal(finalized.code, "evaluation_required");
  const claimed = claimedRecord();
  const closed = changed(reduceDirectorSupervisor(claimed.record, {
    type: "evaluation_result_recorded",
    result: resultFor(claimed.claim),
    at: 96,
  }));
  const legacyBypass = reduceDirectorSupervisor(closed, {
    type: "evaluation_recorded",
    evaluation: makeEvaluation("candidate-1", "batch-1"),
    at: 97,
  });
  assert.equal(legacyBypass.ok, false);
  if (!legacyBypass.ok) assert.equal(legacyBypass.code, "evaluation_fence_required");
});

test("store envelope round-trip preserves the evaluation sibling and rejects a foreign run", () => {
  const closed = claimedRecord();
  const result = resultFor(closed.claim);
  const record = changed(reduceDirectorSupervisor(closed.record, {
    type: "evaluation_result_recorded",
    result,
    at: 90,
  }));
  const envelope = encodeDirectorSupervisorEnvelope(record);
  const entry = {
    type: "custom",
    customType: "workflow",
    id: "evaluation-entry",
    data: { directorRun: envelope },
  };
  const manager = {
    getBranch: () => [entry],
    getEntry: (id: string) => id === entry.id ? entry : undefined,
  };
  assert.equal(verifySupervisorAppend(manager, entry.id, envelope).kind, "confirmed");
  assert.equal(observeSupervisorAuthority(manager)?.evaluation?.state, "closed");
  const foreign = {
    ...record,
    evaluation: { ...record.evaluation!, runId: "another-run" },
  };
  assert.equal(restoreDirectorSupervisor(foreign).kind, "unreadable");
});
