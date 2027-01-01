/**
 * Cross-instance teardown handshake for in-process Orchestrator children.
 *
 * `AgentSession.dispose()` never emits `session_shutdown`, so a child Workflow
 * instance (a SECOND factory call in the same process) publishes its cleanup
 * here and the parent controller runs it after disposing the SDK session. That
 * handshake needs process-wide reach, but it must not become shared session
 * state:
 *
 *   - entries are keyed by the child's own session id, so two sessions (or a
 *     parent plus a resource-inspector load) never take each other's cleanup;
 *   - `take()` is idempotent, so a parent dispose and a child shutdown can both
 *     run without double-tearing-down or leaving a stale closure;
 *   - `register()` replaces only that session's entry and the returned
 *     `unregister` refuses to remove a newer entry (ABA safety);
 *   - the map is bounded (max entries) and time-bounded (TTL), so a child that
 *     never disposes cannot retain its subagent set forever. Capacity pruning
 *     NEVER evicts a still-live child; admission must refuse instead.
 *
 * A child may also publish an awaitable `drain`: stopping and settling an owned
 * descendant (for example the Orchestrator's Build child) BEFORE the parent
 * disposes the coordinator. `claimDrain()` is single-flight, so a retry after a
 * timeout can re-observe/re-run the same claim instead of double-tearing-down.
 *
 * The registry holds only opaque closures — no reviewer, refiner or subagent
 * objects are shared between instances.
 */

/** How long a child teardown entry may wait for the parent's dispose. */
export const CHILD_TEARDOWN_TTL_MS = 30 * 60 * 1000;

/** Upper bound on retained child sessions (one per concurrent child). */
export const CHILD_TEARDOWN_MAX_ENTRIES = 8;

export interface ChildTeardownRegistryDeps {
  /** Injected clock (tests). Defaults to `Date.now`. */
  now?: () => number;
  /** Injected TTL (tests). Defaults to {@link CHILD_TEARDOWN_TTL_MS}. */
  ttlMs?: number;
  /** Injected bound (tests). Defaults to {@link CHILD_TEARDOWN_MAX_ENTRIES}. */
  maxEntries?: number;
}

export interface ChildTeardownRegisterOptions {
  /** True while the child (and its descendants) still owns resources. */
  isLive?: () => boolean;
  /**
   * Awaitable descendant drain, run BEFORE the parent disposes the child.
   * Must stop owned work and resolve only when it settled (or throw).
   */
  drain?: () => Promise<void>;
}

/** One claimed entry: the parent owns running `drain` and then `teardown`. */
export interface ClaimedChildTeardown {
  teardown: () => void;
  drain?: () => Promise<void>;
}

export interface ChildTeardownRegistry {
  /**
   * Publish `teardown`/`drain` for `sessionId`. Returns an idempotent
   * unregister that removes the entry only while it is still this exact one.
   */
  register(
    sessionId: string,
    teardown: () => void,
    opts?: ChildTeardownRegisterOptions,
  ): () => void;
  /** Remove and return this session's teardown/claim; never another's. */
  take(sessionId: string): ClaimedChildTeardown | undefined;
  /**
   * True when the registry is at capacity with live children and a NEW child
   * cannot be admitted. Callers refuse admission rather than evicting live
   * work or dropping its teardown.
   */
  capacityExhausted(): boolean;
  /** Whether a live (non-expired) entry exists for the session. */
  has(sessionId: string): boolean;
  /** Number of live entries (expired entries are pruned first). */
  size(): number;
  /** Drop every entry without running them (tests / process reset). */
  clear(): void;
}

interface Entry {
  teardown: () => void;
  drain?: () => Promise<void>;
  at: number;
  isLive?: () => boolean;
}

export function createChildTeardownRegistry(
  deps: ChildTeardownRegistryDeps = {},
): ChildTeardownRegistry {
  const now = deps.now ?? Date.now;
  const ttlMs = deps.ttlMs ?? CHILD_TEARDOWN_TTL_MS;
  const maxEntries = Math.max(1, deps.maxEntries ?? CHILD_TEARDOWN_MAX_ENTRIES);
  const entries = new Map<string, Entry>();

  /** True when the child this entry belongs to is still alive. */
  function stillLive(entry: Entry | undefined): boolean {
    if (!entry?.isLive) return false;
    try {
      return entry.isLive() === true;
    } catch {
      return false;
    }
  }

  /**
   * Drop expired entries. A live child is never dropped by the idle TTL: a
   * Director run can legitimately outlast it, and losing the entry would leak
   * the child's resources. Capacity is reported, never enforced by eviction.
   */
  function prune(): void {
    const cutoff = now() - ttlMs;
    for (const [sessionId, entry] of entries) {
      if (entry.at <= cutoff && !stillLive(entry)) entries.delete(sessionId);
    }
  }

  return {
    register(sessionId, teardown, opts) {
      if (!sessionId || typeof teardown !== "function") return () => {};
      prune();
      // Replace this session's entry only: another child's cleanup is not ours.
      entries.delete(sessionId);
      entries.set(sessionId, {
        teardown,
        at: now(),
        ...(opts?.isLive === undefined ? {} : { isLive: opts.isLive }),
        ...(opts?.drain === undefined ? {} : { drain: opts.drain }),
      });
      prune();
      return () => {
        const current = entries.get(sessionId);
        if (current && current.teardown === teardown) entries.delete(sessionId);
      };
    },
    take(sessionId) {
      prune();
      const current = entries.get(sessionId);
      if (!current) return undefined;
      entries.delete(sessionId);
      if (now() - current.at > ttlMs && !stillLive(current)) return undefined;
      return {
        teardown: current.teardown,
        ...(current.drain === undefined ? {} : { drain: current.drain }),
      };
    },
    capacityExhausted() {
      prune();
      if (entries.size < maxEntries) return false;
      // Full, but an inactive entry can be pruned by the next register.
      for (const entry of entries.values()) {
        if (!stillLive(entry)) return false;
      }
      return true;
    },
    has(sessionId) {
      prune();
      return entries.has(sessionId);
    },
    size() {
      prune();
      return entries.size;
    },
    clear() {
      entries.clear();
    },
  };
}

/**
 * The process-wide handshake. It is a registry, not session state: each child
 * publishes only its own opaque cleanup closure, keyed by its own session id.
 */
export const orchestratorChildTeardowns = createChildTeardownRegistry();

/** Test hook: drop entries between cases so one test cannot see another's. */
export function resetOrchestratorChildTeardownsForTests(): void {
  orchestratorChildTeardowns.clear();
}
