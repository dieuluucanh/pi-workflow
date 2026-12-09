/**
 * Bounded cleanup-ownership state machine. The guardian adapter is deliberately
 * separate from the request worker: worker death cannot discard its acknowledged
 * ledger. This is a decision/transport seam, not proof that Windows exposes
 * perfect per-injection ownership (it does not).
 */
export type HeldInput = { kind: "key" | "button"; code: string };
export type Generation = { owner: string; session: string; generation: number };
export interface CleanupAdapter {
  release(inputs: readonly HeldInput[]): Promise<boolean>;
  terminateWorker(): Promise<void>;
}
export type CleanupResult = { clean: boolean; code: string };

const MAX_HELD = 16;
const key = (x: HeldInput) => `${x.kind}:${x.code}`;

/** Guardian owns the worker generation and a bounded ledger of confirmed downs. */
export class CleanupGuardian {
  readonly #identity: Generation;
  readonly #adapter: CleanupAdapter;
  readonly #baseline: ReadonlySet<string>;
  readonly #held = new Map<string, HeldInput>();
  #ready = true;
  #closed = false;
  #uncertain = false;
  #cleanup: Promise<CleanupResult> | undefined;
  constructor(identity: Generation, adapter: CleanupAdapter, baseline: readonly HeldInput[] = []) {
    if (!identity.owner || !identity.session || !Number.isSafeInteger(identity.generation) || identity.generation < 1) throw new Error("INVALID_GUARDIAN_IDENTITY");
    if (baseline.length > MAX_HELD) throw new Error("BASELINE_INPUT_LIMIT");
    this.#identity = identity; this.#adapter = adapter;
    this.#baseline = new Set(baseline.map(key));
  }
  get ready(): boolean { return this.#ready && !this.#closed && !this.#uncertain; }
  get identity(): Generation { return this.#identity; }

  /** Must be called only after the native return confirms an accepted input record. */
  acknowledge(generation: Generation, input: HeldInput, down: boolean): void {
    this.#assertGeneration(generation);
    if (!this.ready) throw new Error("GUARDIAN_NOT_READY");
    const k = key(input);
    if (down) {
      if (this.#baseline.has(k)) { this.#uncertain = true; throw new Error("BASELINE_INPUT_CONFLICT"); }
      if (!this.#held.has(k) && this.#held.size >= MAX_HELD) { this.#uncertain = true; throw new Error("HELD_INPUT_LIMIT"); }
      this.#held.set(k, input);
    } else this.#held.delete(k);
  }

  /** Native call died before its accepted count arrived; never guess or replay. */
  markDeliveryUncertain(generation: Generation): void { this.#assertGeneration(generation); this.#uncertain = true; }

  async cleanup(generation: Generation, reason: "finish" | "partial" | "cancel" | "timeout" | "worker-death" | "owner-death"): Promise<CleanupResult> {
    this.#assertGeneration(generation);
    if (this.#cleanup) return this.#cleanup;
    this.#ready = false;
    this.#cleanup = (async () => {
      try {
        // Known work-owned holds may be released; baseline-held physical inputs were never entered.
        const released = this.#held.size === 0 || await this.#adapter.release([...this.#held.values()]);
        this.#held.clear();
        await this.#adapter.terminateWorker();
        this.#closed = true;
        if (!released || this.#uncertain) return { clean: false, code: "INPUT_DELIVERY_UNCERTAIN_MANUAL_RECOVERY" };
        return { clean: true, code: reason === "finish" ? "CLEANUP_COMPLETE" : "WORKER_STOPPED_AND_INPUT_RELEASED" };
      } catch { this.#closed = true; return { clean: false, code: "CLEANUP_FAILED_MANUAL_RECOVERY" }; }
    })();
    return this.#cleanup;
  }
  ownerLost(): void { this.#ready = false; }
  #assertGeneration(g: Generation): void {
    if (g.owner !== this.#identity.owner || g.session !== this.#identity.session || g.generation !== this.#identity.generation) throw new Error("STALE_GUARDIAN_GENERATION");
  }
}

/** Coordinates hard worker termination with a bounded independent guardian ack. */
export async function stopWorkerSafely(guardian: CleanupGuardian, reason: Parameters<CleanupGuardian["cleanup"]>[1], timeoutMs = 1000): Promise<CleanupResult> {
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 5000) throw new Error("GUARDIAN_DEADLINE_LIMIT");
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      guardian.cleanup(guardian.identity, reason),
      new Promise<CleanupResult>(resolve => { timer = setTimeout(() => resolve({ clean: false, code: "GUARDIAN_ACK_TIMEOUT_MANUAL_RECOVERY" }), timeoutMs); }),
    ]);
  } finally { clearTimeout(timer); }
}
