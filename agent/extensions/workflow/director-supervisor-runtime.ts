/**
 * Workflow Extension — Director supervisor runtime boundary.
 *
 * ONE serialized mutation path for a Director root: every caller (tools,
 * commands, SDK/native callbacks, timers, pause, restore) submits a typed
 * event; the pure reducer decides; the canonical record is committed FIRST;
 * only then are the typed effects executed, outside the mutation section.
 *
 * The runtime owns no live handles. Effects are executed by an injected
 * executor, and the store is an injected durable port (the extension's
 * `pi.appendEntry` in production). A failed or ambiguous commit produces NO
 * runnable effect and never advances the in-memory authority: the persisted
 * record is the only source of truth.
 */

import {
  directorEvaluationClaim,
  reduceDirectorSupervisor,
  restoreDirectorSupervisor,
  sameDirectorEvaluationIdentity,
  type DirectorEvaluationClaim,
  type DirectorEvaluationRecord,
  type DirectorEvaluationResult,
  type DirectorSupervisorEffect,
  type DirectorSupervisorEvent,
  type DirectorSupervisorRecord,
  type DirectorSupervisorTransition,
} from "./director-supervisor.ts";

/**
 * Durable append of the canonical record. It MUST throw unless the write is
 * confirmed on the exact session/branch; a void return is a confirmed append.
 */
export interface DirectorSupervisorStore {
  append(record: DirectorSupervisorRecord): void;
  /**
   * Optional read-back after an append threw: returns the newest persisted
   * record, or `undefined` when none is readable. Used only to decide whether
   * an uncertain append actually landed; never to invent authority.
   */
  observe?(): DirectorSupervisorRecord | undefined;
}

/** Executes one committed effect. It never mutates the canonical record. */
export type DirectorSupervisorEffectExecutor = (
  effect: DirectorSupervisorEffect,
  record: DirectorSupervisorRecord,
) => Promise<void> | void;

export type DirectorSupervisorDispatchResult =
  | {
      ok: true;
      changed: boolean;
      revision: number;
    }
  | {
      ok: false;
      code: string;
      reason: string;
      /** A refusal from the reducer versus a failed durable commit. */
      stage: "transition" | "commit" | "no_record";
    };

export interface DirectorSupervisorRuntime {
  /** Serialized: concurrent callers are applied in submission order. */
  dispatch(
    event: DirectorSupervisorEvent,
  ): Promise<DirectorSupervisorDispatchResult>;
  /**
   * Synchronous transition for callers that already own the in-process turn
   * (a tool handler or a callback that cannot await): the record is reduced
   * and durably committed before returning, and the typed effects are scheduled
   * afterwards. It is the SAME reducer and the SAME store as `dispatch`.
   */
  commitSync(event: DirectorSupervisorEvent): DirectorSupervisorDispatchResult;
  /** Immutable observation; never a mutable alias of the authority. */
  snapshot(): DirectorSupervisorRecord | undefined;
  /**
   * Fence this runtime at a session/branch/mode boundary. Later events are
   * refused (`runtime_disposed`) and no effect of this generation can run; the
   * persisted authority is untouched and a fresh runtime is created from it.
   * Ordinary descendant appends and revisions never dispose the runtime.
   */
  dispose(): void;
}

export interface CreateDirectorSupervisorRuntimeOptions {
  initial?: DirectorSupervisorRecord;
  store: DirectorSupervisorStore;
  execute: DirectorSupervisorEffectExecutor;
  /** Called for an effect that threw after the commit; the intent is kept. */
  onEffectError?: (
    effect: DirectorSupervisorEffect,
    error: unknown,
    record: DirectorSupervisorRecord,
  ) => void;
  /**
   * True while this runtime still belongs to the live session/branch. Once the
   * session is replaced, the tree moves or the mode exits, a stale runtime must
   * neither reduce an event nor run an effect. Ordinary revisions and
   * descendant appends keep it current.
   */
  isCurrent?: () => boolean;
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const entry of Object.values(value as Record<string, unknown>)) {
      deepFreeze(entry);
    }
  }
  return value;
}

/** Structural equality over plain JSON data (record fields are JSON-safe). */
function sameRecord(
  left: DirectorSupervisorRecord,
  right: DirectorSupervisorRecord,
): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

export function createDirectorSupervisorRuntime(
  options: CreateDirectorSupervisorRuntimeOptions,
): DirectorSupervisorRuntime {
  let record = options.initial;
  let disposed = false;
  // One serialization tail for mutations: no lock is held across a child
  // turn, because the effects are awaited by the dispatching caller only
  // after the commit.
  let tail: Promise<unknown> = Promise.resolve();
  // One mailbox for effects. `dispatch` awaits its own effects; `commitSync`
  // cannot, so it enqueues them here. Either way no effect of a later commit
  // can run before an earlier commit's effects, and a synchronous effect keeps
  // its commit/effect pair atomic.
  let effectTail: Promise<void> = Promise.resolve();
  // Queued plus running effects. A synchronous commit drains inline only when
  // the mailbox is empty; otherwise it queues behind the earlier effects.
  let effectPending = 0;

  function enqueueEffects(
    effects: DirectorSupervisorEffect[],
    committed: DirectorSupervisorRecord,
    inline: boolean,
  ): Promise<void> {
    if (effects.length === 0) return Promise.resolve();
    if (inline && effectPending === 0) {
      effectPending += 1;
      const task = runEffects(effects, committed);
      return task.finally(() => {
        effectPending -= 1;
      });
    }
    effectPending += 1;
    const task = effectTail.then(() => runEffects(effects, committed));
    effectTail = task
      .then(
        () => undefined,
        () => undefined,
      )
      .finally(() => {
        effectPending -= 1;
      });
    return task;
  }

  function applyNow(event: DirectorSupervisorEvent): {
    result: DirectorSupervisorDispatchResult;
    effects: DirectorSupervisorEffect[];
    committed?: DirectorSupervisorRecord;
  } {
    const current = record;
    if (disposed) {
      return {
        result: {
          ok: false,
          stage: "transition",
          code: "runtime_disposed",
          reason: "this Supervisor runtime belongs to an earlier session/branch",
        },
        effects: [],
      };
    }
    if (options.isCurrent !== undefined && !options.isCurrent()) {
      return {
        result: {
          ok: false,
          stage: "transition",
          code: "stale_generation",
          reason:
            "the session or branch changed; this runtime may not mutate the new one",
        },
        effects: [],
      };
    }
    if (!current) {
      return {
        result: {
          ok: false,
          stage: "no_record",
          code: "no_record",
          reason: "no Supervisor record is bound",
        },
        effects: [],
      };
    }
    const transition: DirectorSupervisorTransition = reduceDirectorSupervisor(
      current,
      event,
    );
    if (!transition.ok) {
      return {
        result: {
          ok: false,
          stage: "transition",
          code: transition.code,
          reason: transition.reason,
        },
        effects: [],
      };
    }
    if (!transition.changed) {
      return {
        result: { ok: true, changed: false, revision: current.revision },
        effects: [],
      };
    }
    // SHARED INVARIANT: a record the restore decoder rejects is never made
    // durable. The reducer and the reload path must agree on every committed
    // state (the F12 class of bugs).
    const representable = restoreDirectorSupervisor(transition.record);
    if (representable.kind !== "restored") {
      return {
        result: {
          ok: false,
          stage: "transition",
          code: "state_unrepresentable",
          reason:
            representable.kind === "unreadable"
              ? representable.reason
              : "the transition produced no restorable record",
        },
        effects: [],
      };
    }
    // DURABLE COMMIT FIRST. Nothing runs if this does not succeed.
    try {
      options.store.append(transition.record);
    } catch (error) {
      // An uncertain append is reconciled by read-back, never replayed
      // blindly: adopt the persisted record only if it is EXACTLY the record
      // we tried to write. Revision equality alone is not identity: another
      // writer's record at the same revision must never become our authority.
      const observed = options.store.observe?.();
      if (observed === undefined || !sameRecord(observed, transition.record)) {
        return {
          result: {
            ok: false,
            stage: "commit",
            code: "commit_unconfirmed",
            reason: `the Supervisor record was not durably committed (${
              error instanceof Error ? error.message : String(error)
            })`,
          },
          effects: [],
        };
      }
      record = deepFreeze(observed);
    }
    if (record !== transition.record) {
      record = deepFreeze(transition.record);
    }
    return {
      result: { ok: true, changed: true, revision: record.revision },
      effects: transition.effects.filter((effect) => effect.kind !== "persist"),
      committed: record,
    };
  }

  async function runEffects(
    effects: DirectorSupervisorEffect[],
    committed: DirectorSupervisorRecord,
  ): Promise<void> {
    // Effects run AFTER the commit, outside the mutation section, against the
    // IMMUTABLE snapshot of the transition that produced them: a later commit
    // can never change what an earlier effect observes. A throwing effect
    // never rolls back the durable intent; it is reported and the record
    // stays at the committed revision for reconciliation.
    for (const effect of effects) {
      if (disposed) return;
      if (options.isCurrent !== undefined && !options.isCurrent()) return;
      try {
        const outcome = options.execute(effect, committed);
        // Only a real promise yields the stack. A synchronous effect keeps the
        // mutation/effect section atomic: no other dispatch can interleave
        // between a commit and its synchronous effects.
        if (
          outcome !== undefined &&
          typeof (outcome as Promise<void>).then === "function"
        ) {
          await outcome;
        }
      } catch (error) {
        options.onEffectError?.(effect, error, committed);
      }
    }
  }

  async function dispatchNow(
    event: DirectorSupervisorEvent,
  ): Promise<DirectorSupervisorDispatchResult> {
    const applied = applyNow(event);
    await enqueueEffects(applied.effects, applied.committed ?? record!, false);
    return applied.result;
  }

  return {
    dispatch(event) {
      const task = tail.then(() => dispatchNow(event));
      tail = task.then(
        () => undefined,
        () => undefined,
      );
      return task;
    },
    commitSync(event) {
      const applied = applyNow(event);
      // The caller cannot await here; effects enter the SAME mailbox as an
      // async dispatch's effects and their errors stay typed instead of
      // escaping the caller's turn. They still observe the immutable
      // committed snapshot of their own transition.
      void enqueueEffects(applied.effects, applied.committed ?? record!, true);
      return applied.result;
    },
    snapshot() {
      return record;
    },
    dispose() {
      disposed = true;
    },
  };
}

/** A prepared job contains durable IDs only; live resources stay in the adapter. */
export interface DirectorEvaluationPreparedJob {
  jobId: string;
  cursor: string;
}

export type DirectorEvaluationWorkerFailureKind = "silent" | "timeout" | "quota";

export interface DirectorEvaluationWorkerResult {
  evaluation: DirectorEvaluationResult["evaluation"];
  evidenceRefs: string[];
  correctiveHistory?: DirectorEvaluationResult["correctiveHistory"];
}

export interface DirectorEvaluationWorkerCallbacks {
  onResult(result: DirectorEvaluationWorkerResult): void;
  onFailure(kind: DirectorEvaluationWorkerFailureKind, reason: string): void;
  /** Optional liveness signal; it resets silence detection, never the deadline. */
  onProgress?(): void;
}

export interface DirectorEvaluationWorkerHandle {
  cancel(reason?: string): void | Promise<void>;
}

/**
 * Small asynchronous worker port. The Supervisor persists only the prepared
 * job/claim; workers own browsers, packaging, model calls and their handles.
 */
export interface DirectorEvaluationWorker {
  prepare(
    evaluation: DirectorEvaluationRecord,
    signal: AbortSignal,
  ): DirectorEvaluationPreparedJob | Promise<DirectorEvaluationPreparedJob>;
  start(
    claim: DirectorEvaluationClaim,
    callbacks: DirectorEvaluationWorkerCallbacks,
    signal: AbortSignal,
  ): DirectorEvaluationWorkerHandle | void | Promise<DirectorEvaluationWorkerHandle | void>;
  /** Attach to a job after a host restart, if the worker supports recovery. */
  recover?(
    claim: DirectorEvaluationClaim,
    callbacks: DirectorEvaluationWorkerCallbacks,
    signal: AbortSignal,
  ): DirectorEvaluationWorkerHandle | void | undefined | Promise<DirectorEvaluationWorkerHandle | void | undefined>;
}

export interface CreateDirectorEvaluationAdapterOptions {
  worker: DirectorEvaluationWorker;
  snapshot(): DirectorSupervisorRecord | undefined;
  dispatch(
    event: DirectorSupervisorEvent,
  ): DirectorSupervisorDispatchResult | Promise<DirectorSupervisorDispatchResult>;
  now?: () => number;
  /** Silence is distinct from the absolute deadline. Zero disables it. */
  silenceTimeoutMs?: number;
  onError?: (error: unknown) => void;
  onWake?: (reason: string) => void;
}

export interface DirectorEvaluationAdapter {
  /** Execute only the evaluation effects; return without awaiting worker work. */
  execute(effect: DirectorSupervisorEffect, committed: DirectorSupervisorRecord): void;
  /** Reconcile a restored durable evaluation without replaying a confirmed result. */
  restore(record: DirectorSupervisorRecord): void;
  dispose(): void;
}

interface EvaluationEntry {
  key: string;
  evaluation: DirectorEvaluationRecord;
  claim?: DirectorEvaluationClaim;
  controller: AbortController;
  handle?: DirectorEvaluationWorkerHandle;
  settled: boolean;
  recoveryStarted?: boolean;
  deadlineTimer?: NodeJS.Timeout;
  silenceTimer?: NodeJS.Timeout;
}

function evaluationKey(evaluation: DirectorEvaluationRecord): string {
  return JSON.stringify([
    evaluation.batchId,
    evaluation.runId,
    evaluation.ownerSession,
    evaluation.branchIdentity,
    evaluation.generation,
  ]);
}

function sameClaim(left: DirectorEvaluationClaim, right: DirectorEvaluationClaim): boolean {
  return (
    sameDirectorEvaluationIdentity(left, right) &&
    left.jobId === right.jobId &&
    left.attempt === right.attempt &&
    left.cursor === right.cursor
  );
}

function claimFor(
  evaluation: DirectorEvaluationRecord,
  jobId: string,
  cursor: string,
  attempt: number,
): DirectorEvaluationClaim {
  const claim = directorEvaluationClaim({
    ...evaluation,
    inFlightJobId: jobId,
    cursor,
    attempt,
  });
  if (!claim) throw new Error("an evaluation claim requires a job id");
  return claim;
}

/**
 * Bridge committed evaluation effects to a cancellable worker. No worker
 * promise is returned to the Supervisor effect mailbox: callbacks are the
 * only path back into the serialized reducer/runtime.
 */
export function createDirectorEvaluationAdapter(
  options: CreateDirectorEvaluationAdapterOptions,
): DirectorEvaluationAdapter {
  const entries = new Map<string, EvaluationEntry>();
  const now = options.now ?? Date.now;
  const silenceTimeoutMs = options.silenceTimeoutMs ?? 30_000;
  let disposed = false;

  function report(error: unknown): void {
    try { options.onError?.(error); } catch { /* diagnostics never mutate authority */ }
  }

  function send(event: DirectorSupervisorEvent): Promise<DirectorSupervisorDispatchResult> {
    return Promise.resolve()
      .then(() => options.dispatch(event))
      .catch((error) => {
        report(error);
        throw error;
      });
  }

  function cancelHandle(handle: DirectorEvaluationWorkerHandle, reason: string): void {
    try {
      const outcome = handle.cancel(reason);
      if (outcome && typeof (outcome as Promise<void>).then === "function") {
        void Promise.resolve(outcome).catch(report);
      }
    } catch (error) {
      report(error);
    }
  }

  function clearTimers(entry: EvaluationEntry): void {
    if (entry.deadlineTimer) clearTimeout(entry.deadlineTimer);
    if (entry.silenceTimer) clearTimeout(entry.silenceTimer);
    entry.deadlineTimer = undefined;
    entry.silenceTimer = undefined;
  }

  function removeEntry(entry: EvaluationEntry, cancel: boolean, reason = "cancelled"): void {
    clearTimers(entry);
    if (entries.get(entry.key) === entry) entries.delete(entry.key);
    if (!cancel) return;
    entry.controller.abort();
    if (entry.handle) cancelHandle(entry.handle, reason);
  }

  function currentEvaluation(entry: EvaluationEntry): DirectorEvaluationRecord | undefined {
    const current = options.snapshot()?.evaluation;
    if (!current || !sameDirectorEvaluationIdentity(entry.evaluation, current)) return undefined;
    if (current.generation !== entry.evaluation.generation) return undefined;
    if (entry.claim) {
      const claim = directorEvaluationClaim(current);
      if (claim) return sameClaim(claim, entry.claim) ? current : undefined;
      // Preparation has produced an anticipated claim, but its durable append
      // may not have committed yet. Keep that exact admitted->claim window
      // alive so deadline/failure handling can still settle it honestly.
      return current.state === "admitted" &&
        current.attempt + 1 === entry.claim.attempt &&
        current.inFlightJobId === undefined
        ? current
        : undefined;
    }
    return current.state === "admitted" && current.attempt === entry.evaluation.attempt
      ? current
      : undefined;
  }

  function isCurrent(entry: EvaluationEntry): boolean {
    if (disposed || entry.settled || entries.get(entry.key) !== entry || entry.controller.signal.aborted) {
      return false;
    }
    const current = currentEvaluation(entry);
    if (!current) return false;
    return entry.claim
      ? current.state === "admitted" || current.state === "running" || current.state === "recovering"
      : current.state === "admitted";
  }

  function resetSilence(entry: EvaluationEntry): void {
    if (entry.silenceTimer) clearTimeout(entry.silenceTimer);
    entry.silenceTimer = undefined;
    if (!entry.claim || silenceTimeoutMs <= 0 || !isCurrent(entry)) return;
    entry.silenceTimer = setTimeout(() => {
      failEntry(entry, "silent", "the evaluation worker made no progress before the silence deadline");
    }, silenceTimeoutMs);
    entry.silenceTimer.unref?.();
  }

  function armDeadline(entry: EvaluationEntry): void {
    if (entry.deadlineTimer) clearTimeout(entry.deadlineTimer);
    entry.deadlineTimer = undefined;
    const deadline = entry.evaluation.deadline;
    if (deadline === undefined) return;
    const delay = Math.max(0, Math.min(deadline - now(), 2_147_483_647));
    entry.deadlineTimer = setTimeout(() => {
      failEntry(entry, "timeout", "the evaluation exceeded its absolute deadline");
    }, delay);
    entry.deadlineTimer.unref?.();
  }

  function failEntry(
    entry: EvaluationEntry,
    kind: DirectorEvaluationWorkerFailureKind,
    reason: string,
  ): void {
    if (entry.settled || disposed) return;
    const current = currentEvaluation(entry);
    if (!current) return;
    entry.settled = true;
    const claim = entry.claim;
    const evaluation = entry.evaluation;
    removeEntry(entry, true, kind);
    if (claim && (current.state === "running" || current.state === "recovering")) {
      void send({
        type: "evaluation_failed",
        claim,
        kind,
        reason,
        at: now(),
      }).catch(() => undefined);
      return;
    }
    if (current.state === "admitted") {
      void send({
        type: "evaluation_preparation_failed",
        identity: evaluation,
        kind,
        reason,
        at: now(),
      }).catch(() => undefined);
    }
  }

  function completeEntry(
    entry: EvaluationEntry,
    result: DirectorEvaluationWorkerResult,
  ): void {
    if (!isCurrent(entry) || !entry.claim) return;
    if (!result || !Array.isArray(result.evidenceRefs)) {
      failEntry(entry, "silent", "the worker returned malformed evaluation evidence");
      return;
    }
    const claim = entry.claim;
    entry.settled = true;
    removeEntry(entry, false);
    entry.controller.abort();
    const recorded: DirectorEvaluationResult = {
      ...claim,
      evaluation: result.evaluation,
      evidenceRefs: [...result.evidenceRefs],
      ...(result.correctiveHistory === undefined
        ? {}
        : { correctiveHistory: [...result.correctiveHistory] }),
    };
    // A failed commit is deliberately not replayed. The durable running
    // record remains available for evaluation_recovered/reconciliation.
    void send({ type: "evaluation_result_recorded", result: recorded, at: now() }).catch(() => undefined);
  }

  function callbacksFor(entry: EvaluationEntry): DirectorEvaluationWorkerCallbacks {
    return {
      onResult: (result) => completeEntry(entry, result),
      onFailure: (kind, reason) => failEntry(entry, kind, reason),
      onProgress: () => resetSilence(entry),
    };
  }

  function attachHandle(
    entry: EvaluationEntry,
    outcome: DirectorEvaluationWorkerHandle | void | undefined,
  ): void {
    if (!outcome) return;
    if (!isCurrent(entry)) {
      cancelHandle(outcome, "stale evaluation handle");
      return;
    }
    entry.handle = outcome;
  }

  function startWorker(entry: EvaluationEntry): void {
    if (!entry.claim || !isCurrent(entry)) return;
    armDeadline(entry);
    resetSilence(entry);
    let outcome: ReturnType<DirectorEvaluationWorker["start"]>;
    try {
      outcome = options.worker.start(entry.claim, callbacksFor(entry), entry.controller.signal);
    } catch (error) {
      failEntry(entry, "silent", error instanceof Error ? error.message : String(error));
      return;
    }
    if (outcome && typeof (outcome as Promise<unknown>).then === "function") {
      void Promise.resolve(outcome).then((handle) => {
        attachHandle(entry, handle);
      }).catch((error) => {
        if (isCurrent(entry)) failEntry(entry, "silent", error instanceof Error ? error.message : String(error));
        else report(error);
      });
    } else {
      attachHandle(entry, outcome as DirectorEvaluationWorkerHandle | void);
    }
  }

  function prepareEntry(evaluation: DirectorEvaluationRecord): void {
    const key = evaluationKey(evaluation);
    const existing = entries.get(key);
    if (existing && !existing.settled) return;
    const entry: EvaluationEntry = {
      key,
      evaluation,
      controller: new AbortController(),
      settled: false,
    };
    entries.set(key, entry);
    armDeadline(entry);
    let prepared: ReturnType<DirectorEvaluationWorker["prepare"]>;
    try {
      prepared = options.worker.prepare(evaluation, entry.controller.signal);
    } catch (error) {
      failEntry(entry, "silent", error instanceof Error ? error.message : String(error));
      return;
    }
    Promise.resolve(prepared).then((job) => {
      if (!isCurrent(entry)) return;
      if (
        typeof job?.jobId !== "string" || job.jobId.length === 0 || job.jobId.length > 200 ||
        typeof job.cursor !== "string" || job.cursor.length === 0 || job.cursor.length > 500
      ) {
        failEntry(entry, "silent", "the worker returned a malformed prepared job");
        return;
      }
      const claim = claimFor(evaluation, job.jobId, job.cursor, evaluation.attempt + 1);
      entry.claim = claim;
      armDeadline(entry);
      void send({ type: "evaluation_job_claimed", claim, at: now() }).then((result) => {
        if (result.ok) return;
        if (result.stage === "commit") {
          report(new Error(result.reason));
          return;
        }
        if (isCurrent(entry)) failEntry(entry, "silent", result.reason);
      }).catch(() => undefined);
    }).catch((error) => {
      if (isCurrent(entry)) failEntry(entry, "silent", error instanceof Error ? error.message : String(error));
      else report(error);
    });
  }

  function reconcileEntry(
    entry: EvaluationEntry,
    retry: boolean,
    reason: string,
  ): void {
    if (!entry.claim) return;
    const claim = entry.claim;
    entry.settled = true;
    removeEntry(entry, !retry, reason);
    void send({
      type: "evaluation_reconciled",
      claim,
      retry,
      reason,
      at: now(),
    }).catch(() => undefined);
  }

  function recoverWorker(entry: EvaluationEntry): void {
    if (entry.recoveryStarted || !entry.claim || !isCurrent(entry)) return;
    const snapshot = options.snapshot();
    if (snapshot?.run.phase === "paused" || snapshot?.hold) return;
    entry.recoveryStarted = true;
    if (!options.worker.recover) {
      reconcileEntry(entry, true, "no confirmed result and no live worker to recover");
      return;
    }
    const claim = entry.claim;
    let outcome: ReturnType<NonNullable<DirectorEvaluationWorker["recover"]>>;
    try {
      outcome = options.worker.recover(claim, callbacksFor(entry), entry.controller.signal);
    } catch (error) {
      reconcileEntry(entry, false, error instanceof Error ? error.message : String(error));
      return;
    }
    if (outcome && typeof (outcome as Promise<unknown>).then === "function") {
      void Promise.resolve(outcome).then((handle) => {
        if (!isCurrent(entry)) {
          if (handle) cancelHandle(handle, "stale recovery handle");
          return;
        }
        if (handle) attachHandle(entry, handle);
        else reconcileEntry(entry, true, "the worker has no recoverable job or confirmed result");
      }).catch((error) => {
        if (isCurrent(entry)) reconcileEntry(entry, false, error instanceof Error ? error.message : String(error));
        else report(error);
      });
    } else if (outcome) {
      attachHandle(entry, outcome as DirectorEvaluationWorkerHandle);
    } else {
      reconcileEntry(entry, true, "the worker has no recoverable job or confirmed result");
    }
  }

  function cancelMatching(evaluation: DirectorEvaluationRecord): void {
    for (const entry of [...entries.values()]) {
      if (
        sameDirectorEvaluationIdentity(entry.evaluation, evaluation) &&
        entry.evaluation.generation === evaluation.generation &&
        (evaluation.inFlightJobId === undefined ||
          (entry.claim?.jobId === evaluation.inFlightJobId &&
            entry.claim.attempt === evaluation.attempt &&
            entry.claim.cursor === evaluation.cursor))
      ) {
        entry.settled = true;
        removeEntry(entry, true, "evaluation generation invalidated");
      }
    }
  }

  return {
    execute(effect, committed) {
      if (disposed) return;
      if (effect.kind === "cancel_evaluation" && effect.evaluation) {
        cancelMatching(effect.evaluation);
        return;
      }
      if (effect.kind === "wake_operator") {
        options.onWake?.(effect.reason ?? "Director evaluation woke");
        return;
      }
      const evaluation = committed.evaluation;
      if (!evaluation || !effect.evaluation) return;
      if (
        !sameDirectorEvaluationIdentity(evaluation, effect.evaluation) ||
        evaluation.generation !== effect.evaluation.generation
      ) return;
      if (effect.kind === "prepare_evaluation" && evaluation.state === "admitted") {
        prepareEntry(evaluation);
      } else if (
        effect.kind === "start_evaluation" &&
        (evaluation.state === "running" || evaluation.state === "recovering")
      ) {
        const key = evaluationKey(evaluation);
        let entry = entries.get(key);
        if (!entry) {
          entry = {
            key,
            evaluation,
            controller: new AbortController(),
            settled: false,
          };
          entries.set(key, entry);
        }
        const claim = directorEvaluationClaim(evaluation);
        if (!claim) return;
        if (entry.claim && !sameClaim(entry.claim, claim)) {
          entry.settled = true;
          removeEntry(entry, true, "conflicting evaluation claim");
          return;
        }
        entry.claim = claim;
        entry.evaluation = evaluation;
        startWorker(entry);
      }
    },
    restore(record) {
      if (disposed) return;
      const evaluation = record.evaluation;
      if (!evaluation) return;
      if (evaluation.state === "admitted") {
        prepareEntry(evaluation);
        return;
      }
      if (evaluation.state !== "running" && evaluation.state !== "recovering") return;
      const claim = directorEvaluationClaim(evaluation);
      if (!claim) return;
      const key = evaluationKey(evaluation);
      const existing = entries.get(key);
      if (existing && !existing.settled) {
        existing.evaluation = evaluation;
        existing.claim = claim;
        recoverWorker(existing);
        return;
      }
      const entry: EvaluationEntry = {
        key,
        evaluation,
        claim,
        controller: new AbortController(),
        settled: false,
      };
      entries.set(key, entry);
      armDeadline(entry);
      void send({ type: "evaluation_recovered", claim, at: now() }).then((recovery) => {
        if (!recovery.ok) {
          report(new Error(recovery.reason));
          return;
        }
        const current = options.snapshot()?.evaluation;
        if (!current || !sameDirectorEvaluationIdentity(current, evaluation) ||
            current.generation !== evaluation.generation) {
          removeEntry(entry, false);
          return;
        }
        if (current.state === "closed") {
          removeEntry(entry, false);
          return;
        }
        if (current.state !== "running" && current.state !== "recovering") {
          removeEntry(entry, false);
          return;
        }
        entry.evaluation = current;
        if (!isCurrent(entry)) return;
        recoverWorker(entry);
      }).catch(() => undefined);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const entry of [...entries.values()]) {
        entry.settled = true;
        removeEntry(entry, true, "Supervisor runtime disposed");
      }
      entries.clear();
    },
  };
}
