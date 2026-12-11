/** Node-only lifecycle owner for one explicitly-bound AppPilot helper attempt. */
export type TaskLifecycleClient = Readonly<{ closeSafely(timeoutMs: number): Promise<boolean> }>;
export type HelperDescriptor = Readonly<{ path: string; transportIdentity: string }>;
export type LifecyclePhase = "starting" | "running" | "stopping" | "clean" | "blocked";
export type LifecycleStatus = Readonly<{
  phase: LifecyclePhase;
  pendingStarts: number;
  pendingOperations: number;
  pendingHooks: number;
  ownershipUncertain: boolean;
  failureCount: number;
  /** Stage at which the most recent startup failed, if any. */
  failureStage: LifecycleStage | null;
  /** Bounded, content-free startup code of the most recent failed start. */
  failureCode: string | null;
  /** Whether a proved pre-dispatch failure may be retried without clearing authority. */
  failureRetryable: boolean | null;
  /** Startup ownership proved for the failed attempt, when known. */
  failureOwnership: "no-spawn" | "closed" | "unproven" | null;
}>;
export type LifecycleHost<C extends TaskLifecycleClient> = Readonly<{
  preflight(descriptor: HelperDescriptor): void | Promise<void>;
  isLive(): boolean;
  start(descriptor: HelperDescriptor): Promise<C>;
  initialize(client: C): Promise<void>;
  fence(): void;
  /**
   * Bounded, content-free progress marker for refusal diagnostics. It records only the
   * stage name (never a path, payload, app text or exception) and has no authority.
   */
  onStage?(stage: LifecycleStage): void;
}>;
/** The ordered startup/effect boundaries a bounded refusal can name. */
export type LifecycleStage = "preflight" | "journal-admission" | "worker-spawn" | "handshake" | "guardian" | "grant-init" | "operation" | "drain";
export type TaskLifecycleScheduler = Readonly<{
  setTimeout(callback: () => void, ms: number): ReturnType<typeof setTimeout>;
  clearTimeout(timer: ReturnType<typeof setTimeout>): void;
}>;
/**
 * Optional durable-custody seam. `execution-journal.ts` implements it, but this
 * module keeps only the structural type: the hosted payload compiles this file and
 * must never pull a Node/filesystem module into its closure.
 */
export type TaskCustodyAdmission = Readonly<{ id: string; durable: boolean; replayable: boolean }>;
export type TaskCustodyOutcome = "clean" | "blocked" | "uncertain" | "cancelled" | "expired" | "takeover" | "reload" | "fork" | "shutdown";
export type TaskCustody = Readonly<{
  /** Serialized admission; must durably publish an intent before any spawn/effect. */
  admit(descriptor: HelperDescriptor): Promise<TaskCustodyAdmission>;
  /** Durable terminal receipt for the exact admission (outcome + code). */
  terminal(admission: TaskCustodyAdmission, outcome: TaskCustodyOutcome, code: string): Promise<void>;
  /** Durable drain ACK; only `drained` releases the reservation under the writer lock. */
  drain(admission: TaskCustodyAdmission, ack: "drained" | "cleanup-uncertain" | "not-supported"): Promise<void>;
  /** Stop admitting effects immediately on expiry/cancel/takeover/etc. */
  fence(reason: TaskCustodyOutcome): void;
}>;
export type TaskLifecycleOptions<C extends TaskLifecycleClient> = Readonly<{
  host: LifecycleHost<C>;
  deadlineMs: number;
  closeTimeoutMs?: number;
  scheduler?: TaskLifecycleScheduler;
  custody?: TaskCustody;
}>;

/**
 * Passive at construction. All authority and process actions are supplied by the trusted
 * host and only invoked through explicit start/stop calls.
 */
export class AppPilotTaskLifecycle<C extends TaskLifecycleClient> {
  readonly #host: LifecycleHost<C>;
  readonly #deadlineMs: number;
  readonly #closeTimeoutMs: number;
  readonly #scheduler: TaskLifecycleScheduler;
  readonly #custody: TaskCustody | undefined;
  readonly #operations = new Set<Promise<unknown>>();
  readonly #hooks = new Set<() => void | Promise<void>>();
  readonly #clients = new WeakMap<C, Promise<boolean>>();
  readonly #failures: unknown[] = [];
  #descriptor: HelperDescriptor | undefined;
  #startup: Promise<C> | undefined;
  #startupPending = false;
  #client: C | undefined;
  #stop: Promise<void> | undefined;
  #fenced = false;
  #mayHaveSpawned = false;
  #uncertain = false;
  /** A native operation boundary was crossed; its outcome can never be reported as no-delivery. */
  #effectDispatched = false;
  #phase: LifecyclePhase = "starting";
  #currentStage: LifecycleStage = "preflight";
  #failureStage: LifecycleStage | undefined;
  #failureCode: string | undefined;
  #failureRetryable: boolean | undefined;
  #failureOwnership: "no-spawn" | "closed" | "unproven" | undefined;
  /** Startup ownership proved by the closing process port: no-spawn or closed. */
  #spawnOwnershipProven: "no-spawn" | "closed" | undefined;
  #pendingHooks = 0;
  #custodyAdmission: TaskCustodyAdmission | undefined;
  #custodyTerminal = false;
  #custodyDrained = false;
  #custodySettled: Promise<void>;
  #custodySettledResolve!: () => void;
  #custodyOutcome: TaskCustodyOutcome = "shutdown";

  constructor(options: TaskLifecycleOptions<C>) {
    this.#custodySettled = new Promise<void>((resolve) => { this.#custodySettledResolve = resolve; });
    if (!Number.isSafeInteger(options.deadlineMs) || options.deadlineMs < 1 || options.deadlineMs > 60_000) throw new TypeError("lifecycle deadline must be 1..60000ms");
    const closeTimeoutMs = options.closeTimeoutMs ?? Math.min(1000, options.deadlineMs);
    if (!Number.isSafeInteger(closeTimeoutMs) || closeTimeoutMs < 1 || closeTimeoutMs > options.deadlineMs) throw new TypeError("close timeout must be finite and no greater than lifecycle deadline");
    this.#host = options.host;
    this.#deadlineMs = options.deadlineMs;
    this.#closeTimeoutMs = closeTimeoutMs;
    this.#scheduler = options.scheduler ?? { setTimeout, clearTimeout };
    this.#custody = options.custody;
  }

  start(descriptor: HelperDescriptor): Promise<C> {
    if (this.#fenced || this.#stop) return Promise.reject(new Error("AppPilot lifecycle is fenced"));
    const pinned = pinDescriptor(descriptor);
    if (this.#descriptor) {
      if (sameDescriptor(this.#descriptor, pinned) && this.#startup) return this.#startup;
      return Promise.reject(new Error("AppPilot helper descriptor is already pinned; rebinding is denied"));
    }
    if (!this.#host.isLive()) return Promise.reject(new Error("AppPilot trusted preflight rejected stale runtime"));
    this.#descriptor = pinned;
    this.#failureStage = undefined;
    this.#failureCode = undefined;
    this.#failureRetryable = undefined;
    this.#failureOwnership = undefined;
    this.#spawnOwnershipProven = undefined;
    // Defer callbacks until the exact startup promise is published.
    const startup = Promise.resolve().then(async () => {
      this.#stage("preflight");
      await this.#host.preflight(pinned);
      if (this.#fenced || this.#stop || !this.#host.isLive()) throw new Error("AppPilot lifecycle stopped during preflight");
      // Durable intent ACK precedes the first possibly effectful action (spawn).
      if (this.#custody) {
        try {
          this.#stage("journal-admission");
          this.#custodyAdmission = await this.#custody.admit(pinned);
        } catch (error) {
          this.#phase = "blocked";
          const reason = error instanceof Error ? error.message : "unknown custody refusal";
          // Preserve the bounded journal code/stage so the tool reports the real admission
          // result instead of guessing from exception prose.
          const refusal = new Error(`AppPilot execution-journal custody blocked: ${reason}`) as Error & { code?: string; stage?: string };
          const source = error && typeof error === "object" && "code" in error ? String((error as { code: unknown }).code) : "";
          refusal.code = /^[A-Z][A-Z0-9_]{0,63}$/u.test(source) ? source : "JOURNAL_ADMISSION_FAILED";
          refusal.stage = "journal-admission";
          Object.defineProperty(refusal, "startupOwnership", { value: "no-spawn", enumerable: false, configurable: true });
          Object.defineProperty(refusal, "startupCode", { value: refusal.code, enumerable: false, configurable: true });
          Object.defineProperty(refusal, "retryable", { value: false, enumerable: false, configurable: true });
          throw refusal;
        }
        if (this.#fenced || this.#stop) {
          await this.#settleCustody("cancelled", "LIFECYCLE_CANCELLED_DURING_ADMISSION").catch(() => {});
          throw new Error("AppPilot lifecycle stopped during journal admission");
        }
      }
      this.#mayHaveSpawned = true;
      this.#stage("worker-spawn");
      const client = await this.#host.start(pinned);
      if (!client || typeof client.closeSafely !== "function") {
        this.#uncertain = true;
        throw new Error("AppPilot start returned no owned safe-close client");
      }
      // Capture ownership synchronously before any initialization await.
      this.#client = client;
      if (this.#fenced || this.#stop) {
        await this.#closeClient(client);
        throw new Error("AppPilot lifecycle stopped during helper start");
      }
      this.#stage("grant-init");
      await this.#host.initialize(client);
      if (this.#fenced || this.#stop || !this.#host.isLive()) throw new Error("AppPilot lifecycle stopped during initialization");
      this.#phase = "running";
      return client;
    }).catch(async (error: unknown) => {
      this.#failureStage = this.#currentStage;
      const startupCode = (error as { startupCode?: unknown } | undefined)?.startupCode;
      this.#failureCode = typeof startupCode === "string" && /^[A-Z][A-Z0-9_]{0,63}$/u.test(startupCode) ? startupCode : "HELPER_START_FAILED";
      const startupRetryable = (error as { retryable?: unknown } | undefined)?.retryable;
      this.#failureRetryable = typeof startupRetryable === "boolean" ? startupRetryable : undefined;
      // A typed startup ownership fact distinguishes a proved no-spawn / closed worker
      // from an ambiguous spawn. Only the latter may latch lifecycle uncertainty.
      const ownership = (error as { startupOwnership?: unknown } | undefined)?.startupOwnership;
      this.#failureOwnership = ownership === "no-spawn" || ownership === "closed" || ownership === "unproven" ? ownership : undefined;
      if (ownership === "no-spawn" || ownership === "closed") this.#spawnOwnershipProven = ownership;
      if (this.#mayHaveSpawned && !this.#client && !this.#spawnOwnershipProven) this.#uncertain = true;
      if (!this.#fenced && this.#phase !== "blocked") this.#phase = this.#uncertain ? "blocked" : "starting";
      // Retain custody when the terminal receipt cannot be published; never claim clean.
      if (this.#custodyAdmission && !this.#custodyTerminal) {
        await this.#settleCustody(this.#uncertain ? "uncertain" : "blocked", "LIFECYCLE_START_FAILED").catch(() => {});
      }
      throw error;
    });
    this.#startup = startup;
    this.#startupPending = true;
    void startup.then(() => { this.#startupPending = false; }, () => { this.#startupPending = false; });
    void startup.catch(() => {});
    return startup;
  }

  /** Registers the complete asynchronous lifetime before user factory code can execute. */
  runOwned<T>(factory: () => T | Promise<T>): Promise<T> {
    if (this.#fenced || this.#stop) return Promise.reject(new Error("AppPilot lifecycle is fenced"));
    if (!this.#host.isLive()) {
      this.#uncertain = true;
      this.#phase = "blocked";
      return Promise.reject(new Error("AppPilot trusted runtime is no longer live"));
    }
    let settle!: (value: T | PromiseLike<T>) => void;
    let reject!: (reason?: unknown) => void;
    const owned = new Promise<T>((resolve, fail) => { settle = resolve; reject = fail; });
    this.#operations.add(owned);
    void owned.then(() => this.#operations.delete(owned), () => this.#operations.delete(owned));
    // Factory executes only after registration and a fresh authority check.
    void Promise.resolve().then(() => {
      if (this.#fenced || this.#stop) throw new Error("AppPilot lifecycle was fenced before operation began");
      if (!this.#host.isLive()) {
        this.#uncertain = true;
        this.#phase = "blocked";
        throw new Error("AppPilot trusted runtime is no longer live");
      }
      this.#stage("operation");
      this.#effectDispatched = true;
      return factory();
    }).then(settle, reject);
    return owned;
  }

  /** Retain work already started by a trusted caller; never replace it with a detached wrapper. */
  trackExisting<T>(operation: Promise<T>): Promise<T> {
    if (!(operation instanceof Promise)) throw new TypeError("tracked operation must be a Promise");
    if (this.#phase === "clean") {
      this.#uncertain = true;
      this.#phase = "blocked";
      this.#failures.push(new Error("new tracked operation appeared after clean shutdown"));
    }
    this.#operations.add(operation);
    void operation.then(() => this.#operations.delete(operation), () => this.#operations.delete(operation));
    return operation;
  }

  registerCleanup(hook: () => void | Promise<void>): () => void {
    if (this.#fenced || this.#stop || typeof hook !== "function") throw new Error("cleanup registration is closed");
    this.#hooks.add(hook);
    return () => this.#hooks.delete(hook);
  }

  /** Fences first, then starts guardian shutdown before awaiting startup/operations/hooks. */
  stopAndDrain(reason: TaskCustodyOutcome = "shutdown"): Promise<void> {
    if (this.#stop) return this.#stop;
    this.#custodyOutcome = reason;
    this.#fenced = true;
    this.#phase = "stopping";
    try { this.#custody?.fence(reason); } catch { /* stop must stay available without journal authority */ }
    let expire!: () => void;
    const bounded = new Promise<void>((_resolve, reject) => {
      expire = () => {
        this.#uncertain = true;
        this.#failures.push(new Error("AppPilot lifecycle drain deadline exceeded"));
        this.#phase = "blocked";
        reject(new Error("AppPilot lifecycle drain deadline exceeded"));
      };
    });
    const lifecycle = Promise.resolve().then(() => this.#drainOwned()).finally(() => this.#custodySettledResolve());
    const stop = Promise.race([lifecycle, bounded]);
    // Publish before invoking host code: a reentrant fence callback must share this promise.
    this.#stop = stop;
    try { this.#host.fence(); } catch (error) { this.#failures.push(error); this.#uncertain = true; }
    const timer = this.#scheduler.setTimeout(expire, this.#deadlineMs);
    void lifecycle.then(() => this.#scheduler.clearTimeout(timer), () => this.#scheduler.clearTimeout(timer));
    void stop.catch(() => {});
    return stop;
  }

  /** Resolves when owned drain/publication has actually finished (or the bounded stop made a terminal decision). */
  custodySettled(): Promise<void> { return this.#custodySettled; }

  /** Drain a failed startup's custody without fencing the runtime; the caller replaces this lifecycle.
   * It refuses unless ownership is proved: a captured client must close cleanly, and a spawn that
   * was never captured must have a proved no-spawn/closed ownership fact. It also refuses after an
   * operation boundary because that outcome is uncertain, not a pre-effect failure. */
  async drainFailedStart(): Promise<boolean> {
    if (this.#fenced || this.#stop || this.#phase === "running" || this.#uncertain || this.#effectDispatched) return false;
    const client = this.#client;
    if (client) {
      const closed = await this.#closeClient(client).catch(() => false);
      if (!closed) return false;
    } else if (this.#mayHaveSpawned && !this.#spawnOwnershipProven) return false;
    this.#stage("drain");
    try {
      await this.#settleCustody("blocked", "LIFECYCLE_START_FAILED");
      await this.#drainCustody("drained");
      return this.#custodyDrained || !this.#custody || this.#custodyAdmission === undefined;
    } catch { return false; }
  }

  status(): LifecycleStatus {
    let phase = this.#phase;
    if (this.#fenced && this.#phase !== "clean") phase = this.#uncertain || this.#failures.length ? "blocked" : "stopping";
    return Object.freeze({ phase, pendingStarts: this.#startupPending ? 1 : 0, pendingOperations: this.#operations.size, pendingHooks: this.#pendingHooks, ownershipUncertain: this.#uncertain, failureCount: this.#failures.length, failureStage: this.#failureStage ?? null, failureCode: this.#failureCode ?? null, failureRetryable: this.#failureRetryable ?? null, failureOwnership: this.#failureOwnership ?? null });
  }

  async #drainOwned(): Promise<void> {
    this.#stage("drain");
    let failure: unknown;
    // Initiate a guardian cancellation immediately, without holding it in front of startup.
    const knownClient = this.#client;
    const closeNow = knownClient ? this.#closeClient(knownClient) : undefined;
    if (closeNow) void closeNow.catch(() => {});

    const startup = this.#startup;
    if (startup) {
      // Startup failure is not itself a shutdown failure: pre-spawn rejection is clean,
      // while an ambiguous spawn is latched separately and a captured client still needs ACK.
      try { await startup; } catch { /* ownership and guardian result decide shutdown certainty */ }
    }
    const lateClient = this.#client;
    if (lateClient) {
      const close = closeNow ?? this.#closeClient(lateClient);
      let acknowledged = false;
      try { acknowledged = await close; } catch (error) { failure ??= error; }
      if (acknowledged !== true) { this.#uncertain = true; failure ??= new Error("guardian did not acknowledge AppPilot shutdown"); }
    } else if (this.#mayHaveSpawned && !this.#spawnOwnershipProven) {
      this.#uncertain = true;
      failure ??= new Error("helper may have spawned without an owned client; shutdown unverifiable");
    }

    // Keep waiting for genuine operation completion; bounded stop may reject while this remains owned.
    while (this.#operations.size) await Promise.allSettled([...this.#operations]);
    for (const hook of [...this.#hooks]) {
      this.#hooks.delete(hook);
      this.#pendingHooks++;
      try {
        const result = hook();
        if (result === this.#stop) throw new Error("cleanup hook returned its own stop promise");
        await result;
      } catch (error) { this.#failures.push(error); failure ??= error; }
      finally { this.#pendingHooks--; }
    }
    if (this.#failures.length) failure ??= this.#failures[0];
    if (failure || this.#uncertain) {
      this.#phase = "blocked";
      // An unproved drain keeps custody; a journal failure never blocks the stop itself.
      await this.#settleCustody(this.#custodyOutcome === "shutdown" ? "uncertain" : this.#custodyOutcome, "LIFECYCLE_DRAIN_BLOCKED").catch(() => {});
      throw failure ?? new Error("AppPilot shutdown is uncertain");
    }
    // A clean local shutdown is not a released admission block: terminal/drain publication
    // is part of the custody proof. Keep the attempt held and report the failure instead of
    // claiming a clean shutdown that never reached the protected store.
    try {
      await this.#settleCustody(this.#custodyOutcome, "LIFECYCLE_CLEAN");
      await this.#drainCustody("drained");
    } catch (error) {
      this.#phase = "blocked";
      this.#failures.push(error);
      throw error instanceof Error ? error : new Error("AppPilot custody publication failed");
    }
    this.#phase = "clean";
  }

  /** Publish one terminal receipt; idempotent and never awaited from inside a cleanup hook. */
  async #settleCustody(outcome: TaskCustodyOutcome, terminalCode: string): Promise<void> {
    if (!this.#custody || !this.#custodyAdmission || this.#custodyTerminal) return;
    // Only a blocked startup is promoted when an operation was already dispatched. The clean
    // path publishes #custodyOutcome (shutdown/cancel/reload), never "clean"; promoting every
    // non-clean reason would falsely mark every healthy shutdown as an uncertain delivery.
    const effective: TaskCustodyOutcome = outcome === "blocked" && this.#effectDispatched ? "uncertain" : outcome;
    await this.#custody.terminal(this.#custodyAdmission, effective, terminalCode);
    this.#custodyTerminal = true;
  }

  async #drainCustody(ack: "drained" | "cleanup-uncertain" | "not-supported"): Promise<void> {
    if (!this.#custody || !this.#custodyAdmission || !this.#custodyTerminal || this.#custodyDrained) return;
    await this.#custody.drain(this.#custodyAdmission, ack);
    if (ack === "drained") this.#custodyDrained = true;
  }

  #stage(stage: LifecycleStage): void {
    this.#currentStage = stage;
    try { this.#host.onStage?.(stage); } catch { /* diagnostics never fail the lifecycle */ }
  }

  #closeClient(client: C): Promise<boolean> {
    const existing = this.#clients.get(client);
    if (existing) return existing;
    // Publish shared close promise before invoking client code.
    const closing = Promise.resolve().then(() => client.closeSafely(this.#closeTimeoutMs));
    this.#clients.set(client, closing);
    void closing.catch(() => {});
    return closing;
  }
}

function pinDescriptor(value: HelperDescriptor): HelperDescriptor {
  if (!value || typeof value.path !== "string" || !value.path.trim() || typeof value.transportIdentity !== "string" || !value.transportIdentity.trim()) throw new TypeError("helper path and transport identity are required");
  return Object.freeze({ path: value.path, transportIdentity: value.transportIdentity });
}
function sameDescriptor(a: HelperDescriptor, b: HelperDescriptor): boolean { return a.path === b.path && a.transportIdentity === b.transportIdentity; }
