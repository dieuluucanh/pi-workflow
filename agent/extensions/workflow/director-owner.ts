/**
 * Workflow Extension — exact Director operation ownership.
 *
 * A Director callback, timer or tool result belongs to the operation it was
 * minted for. Handles, row refs or a live child are not enough: a successor
 * attempt, turn, run or branch must never inherit a stale settlement, pause or
 * release. This adapter captures the owner BEFORE an await and revalidates it
 * afterwards, with no wildcard for an omitted field.
 */

/** The exact owner of one Director operation, captured at admission time. */
export interface DirectorOwner {
  runId?: string;
  ref: string;
  attemptId?: string;
  turnToken?: string;
  /** Child/session handle identity, when the operation has one. */
  childKey?: string;
}

/** What the CURRENT state says after an await. */
export interface DirectorOwnerObservation {
  runId?: string;
  ref?: string;
  attemptId?: string;
  turnToken?: string;
  childKey?: string;
}

/**
 * Capture one owner. `undefined` fields stay undefined: an unknown identity is
 * never treated as a match-all.
 */
export function captureDirectorOwner(input: {
  runId?: string;
  ref: string;
  attemptId?: string;
  turnToken?: string;
  childKey?: string;
}): DirectorOwner {
  return {
    ...(input.runId === undefined ? {} : { runId: input.runId }),
    ref: input.ref,
    ...(input.attemptId === undefined ? {} : { attemptId: input.attemptId }),
    ...(input.turnToken === undefined ? {} : { turnToken: input.turnToken }),
    ...(input.childKey === undefined ? {} : { childKey: input.childKey }),
  };
}

/**
 * True only when the observation still describes the captured owner. Every
 * field must match, and a field omitted from EITHER side is a mismatch: a
 * missing identity cannot authorize a mutation.
 */
export function directorOwnerMatches(
  owner: DirectorOwner,
  observation: DirectorOwnerObservation,
): boolean {
  if (observation.ref !== owner.ref) return false;
  for (const field of [
    "runId",
    "attemptId",
    "turnToken",
    "childKey",
  ] as const) {
    // Strict equality: `undefined` matches only `undefined`, never a value.
    if (observation[field] !== owner[field]) return false;
  }
  return true;
}

/**
 * The exact owner string used by acceptance/custody gates:
 * `runId/ref/attempt/turn`.
 */
export function directorOwnerKey(owner: {
  runId?: string;
  ref: string;
  attemptId?: string;
  turnToken?: string;
}): string {
  return `${owner.runId ?? "-"}/${owner.ref}/${owner.attemptId ?? "-"}/${
    owner.turnToken ?? "-"
  }`;
}
