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

export function createDirectorSupervisorRuntime(
  options: CreateDirectorSupervisorRuntimeOptions,
): DirectorSupervisorRuntime {
  let record = options.initial;
  // One serialization tail: no lock is held across a child turn, because the
  // effects are awaited by the dispatching caller only after the commit.
  let tail: Promise<unknown> = Promise.resolve();

  function applyNow(
    event: DirectorSupervisorEvent,
  ):
    | {
        result: DirectorSupervisorDispatchResult;
        effects: DirectorSupervisorEffect[];
      }
    | { result: DirectorSupervisorDispatchResult; effects: [] } {
    const current = record;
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
    // DURABLE COMMIT FIRST. Nothing runs if this does not succeed.
    try {
      options.store.append(transition.record);
    } catch (error) {
      // An uncertain append is reconciled by read-back, never replayed
      // blindly: adopt the persisted record only if it is exactly the one we
      // tried to write.
      const observed = options.store.observe?.();
      if (
        observed === undefined ||
        observed.revision !== transition.record.revision
      ) {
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
    };
  }

  async function runEffects(effects: DirectorSupervisorEffect[]): Promise<void> {
    // Effects run AFTER the commit, outside the mutation section. A throwing
    // effect never rolls back the durable intent; it is reported and the
    // record stays at the committed revision for reconciliation.
    for (const effect of effects) {
      try {
        await options.execute(effect, record as DirectorSupervisorRecord);
      } catch (error) {
        options.onEffectError?.(effect, error, record as DirectorSupervisorRecord);
      }
    }
  }

  async function dispatchNow(
    event: DirectorSupervisorEvent,
  ): Promise<DirectorSupervisorDispatchResult> {
    const { result, effects } = applyNow(event);
    await runEffects(effects);
    return result;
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
      const { result, effects } = applyNow(event);
      // The caller cannot await here; effects are scheduled after the commit
      // and their errors stay typed instead of escaping the caller's turn.
      void runEffects(effects);
      return result;
    },
    snapshot() {
      return record;
    },
  };
}
