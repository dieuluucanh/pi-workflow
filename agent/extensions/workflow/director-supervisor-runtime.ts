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
  reduceDirectorSupervisor,
  restoreDirectorSupervisor,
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
