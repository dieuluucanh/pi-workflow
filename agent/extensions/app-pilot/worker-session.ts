/**
 * Host-side isolated worker session controller.
 *
 * Owns one operator-approved worker environment: pinned transport, independent
 * environment evidence, generic worker-ui route authority, operation intents
 * and receipts, target/lease state and bounded visual observation. The host
 * never falls back to the local foreground driver for a worker request.
 */
import { randomBytes } from "node:crypto";
import { createIsolatedWorkerBackend, type IsolatedJournalPort, type IsolatedResult } from "./isolated-backend.ts";
import type { ExecutionRouteAuthority, Semantics } from "./execution-route.ts";
import { WORKER_ACT_OPERATION_SEMANTICS, FramedWorkerTransport, type WorkerTransport } from "./worker-transport.ts";
import { createWorkerRouteAuthority, isolationEvidenceForEnvironment, type WorkerEnvironmentConfig } from "./worker-environment.ts";

export type WorkerSessionPhase = "idle" | "launching" | "reserved" | "releasing" | "released" | "failed" | "closed";

export type WorkerActRequest = Readonly<{
  operation: string;
  text?: string;
  x?: number;
  y?: number;
  endX?: number;
  endY?: number;
  amount?: number;
  chord?: readonly string[];
}>;

export type WorkerSessionStatus = Readonly<{
  environmentId: string;
  phase: WorkerSessionPhase;
  qualified: boolean;
  targetRef?: string;
  documentRef?: string;
  controlRef?: string;
  leaseGeneration?: number;
  sceneRevision?: string;
  lastCode?: string;
}>;

export type WorkerSessionOptions = Readonly<{
  environment: WorkerEnvironmentConfig;
  transport: WorkerTransport;
  generation: string;
  now?: () => number;
  journal?: IsolatedJournalPort;
  attempt?: string;
  authority?: ExecutionRouteAuthority;
}>;

const bounded = (value: unknown, max = 256): value is string => typeof value === "string" && value.length > 0 && value.length <= max && !/[\u0000-\u001f\u007f]/u.test(value);
const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const hex64 = /^[a-f0-9]{64}$/u;

export class WorkerSessionController {
  readonly environment: WorkerEnvironmentConfig;
  readonly #backend: ReturnType<typeof createIsolatedWorkerBackend>;
  readonly #authority: ExecutionRouteAuthority;
  readonly #transport: WorkerTransport;
  readonly #now: () => number;
  #phase: WorkerSessionPhase = "idle";
  #targetRef: string | undefined;
  #documentRef: string | undefined;
  #controlRef: string | undefined;
  #leaseGeneration: number | undefined;
  #sceneRevision: string | undefined;
  #lastCode: string | undefined;
  #appId: string | undefined;

  constructor(options: WorkerSessionOptions) {
    this.environment = options.environment;
    this.#transport = options.transport;
    this.#now = options.now ?? (() => Date.now());
    this.#authority = options.authority ?? createWorkerRouteAuthority({ environment: options.environment, generation: options.generation });
    this.#backend = createIsolatedWorkerBackend({
      transport: options.transport,
      route: this.#authority,
      evidence: isolationEvidenceForEnvironment(options.environment),
      environmentId: options.environment.id,
      now: this.#now,
      ...(options.journal ? { journal: options.journal } : {}),
      ...(options.attempt ? { attempt: options.attempt } : {}),
    });
  }

  qualification() { return this.#backend.qualification(); }
  transportKind() { return this.#transport.kind; }
  facts() { return this.#authority.facts(); }

  status(): WorkerSessionStatus {
    return Object.freeze({
      environmentId: this.environment.id,
      phase: this.#phase,
      qualified: this.qualification().qualified,
      ...(this.#targetRef ? { targetRef: this.#targetRef } : {}),
      ...(this.#documentRef ? { documentRef: this.#documentRef } : {}),
      ...(this.#controlRef ? { controlRef: this.#controlRef } : {}),
      ...(this.#leaseGeneration === undefined ? {} : { leaseGeneration: this.#leaseGeneration }),
      ...(this.#sceneRevision ? { sceneRevision: this.#sceneRevision } : {}),
      ...(this.#lastCode ? { lastCode: this.#lastCode } : {}),
    });
  }

  #record<T>(result: IsolatedResult<T>): IsolatedResult<T> {
    if (!result.ok) this.#lastCode = result.code;
    return result;
  }

  #requireTarget(): { ok: true; targetRef: string; documentRef: string; controlRef: string; leaseGeneration: number } | { ok: false; code: string } {
    if (!this.#targetRef || !this.#documentRef || !this.#controlRef || this.#leaseGeneration === undefined) return { ok: false, code: "WORKER_TARGET_NOT_RESERVED" };
    return { ok: true, targetRef: this.#targetRef, documentRef: this.#documentRef, controlRef: this.#controlRef, leaseGeneration: this.#leaseGeneration };
  }

  #route(operation: string, semantics: Semantics, targetRef: string): { ok: true } | { ok: false; code: string } {
    const decision = this.#authority.decide({
      place: "approved-worker", operation, semantics, targetRef,
      environmentId: this.environment.id, generation: this.#authority.generation,
    });
    return decision.allowed ? { ok: true } : { ok: false, code: decision.code };
  }

  async preflight(): Promise<IsolatedResult<Readonly<Record<string, unknown>>>> {
    const qualification = this.qualification();
    if (!qualification.qualified) return this.#record({ ok: false, code: qualification.code });
    const hello = await this.#backend.hello();
    if (!hello.ok) return this.#record(hello);
    const caps = await this.#backend.capabilityReport();
    if (!caps.ok) return this.#record(caps);
    this.#lastCode = undefined;
    return caps;
  }

  async launch(appId: string): Promise<IsolatedResult<Readonly<Record<string, unknown>>>> {
    if (this.#phase !== "idle" && this.#phase !== "failed" && this.#phase !== "released") return this.#record({ ok: false, code: "WORKER_SESSION_ACTIVE" });
    if (!bounded(appId, 128)) return this.#record({ ok: false, code: "WORKER_APP_ID_INVALID" });
    const preflight = await this.preflight();
    if (!preflight.ok) { this.#phase = "failed"; return preflight; }
    const routeTarget = `worker-app:${appId}`;
    const route = this.#route("launch", "lifecycle", routeTarget);
    if (!route.ok) { this.#phase = "failed"; return this.#record({ ok: false, code: route.code }); }
    this.#phase = "launching";
    this.#appId = appId;
    const launched = await this.#backend.launch({ appId, targetRef: routeTarget, environmentId: this.environment.id, disposableData: true });
    if (!launched.ok) { this.#phase = "failed"; return this.#record(launched); }
    const payload = launched.value;
    if (!bounded(payload.targetRef, 160) || !bounded(payload.documentRef, 160) || !bounded(payload.controlRef, 160)) {
      this.#phase = "failed";
      return this.#record({ ok: false, code: "WORKER_LAUNCH_RESULT_INVALID", ...(launched.operationId ? { operationId: launched.operationId } : {}) });
    }
    this.#targetRef = payload.targetRef;
    this.#documentRef = payload.documentRef;
    this.#controlRef = payload.controlRef;
    const reserveRoute = this.#route("reserve", "lifecycle", this.#targetRef);
    if (!reserveRoute.ok) { this.#phase = "failed"; return this.#record({ ok: false, code: reserveRoute.code }); }
    const reserved = await this.#backend.reserve({
      targetRef: this.#targetRef, environmentId: this.environment.id,
      documentRef: this.#documentRef, controlRef: this.#controlRef, leaseGeneration: 1,
    });
    if (!reserved.ok) { this.#phase = "failed"; return this.#record(reserved); }
    const generation = Number(reserved.value.generation ?? 1);
    this.#leaseGeneration = Number.isSafeInteger(generation) && generation > 0 ? generation : 1;
    this.#phase = "reserved";
    this.#lastCode = undefined;
    void this.#now;
    return this.#record({
      ok: true,
      value: Object.freeze({
        environmentId: this.environment.id,
        appId,
        targetRef: this.#targetRef,
        documentRef: this.#documentRef,
        controlRef: this.#controlRef,
        leaseGeneration: this.#leaseGeneration,
        capabilities: preflight.value.capabilities,
      }),
      operationId: reserved.operationId,
      receipt: reserved.receipt,
    });
  }

  async observe(): Promise<IsolatedResult<Readonly<Record<string, unknown>>>> {
    const target = this.#requireTarget();
    if (!target.ok) return this.#record(target);
    const route = this.#route("inspect", "inspect", target.targetRef);
    if (!route.ok) return this.#record(route);
    const inspected = await this.#backend.inspect({ targetRef: target.targetRef, documentRef: target.documentRef, controlRef: target.controlRef });
    if (!inspected.ok) return this.#record(inspected);
    const value = inspected.value;
    if (typeof value.unique !== "boolean" || typeof value.writable !== "boolean" || typeof value.empty !== "boolean" || !Number.isSafeInteger(value.valueLength) || (value.valueLength as number) < 0 || typeof value.valueDigest !== "string" || !hex64.test(value.valueDigest)) {
      return this.#record({ ok: false, code: "WORKER_OBSERVATION_INVALID", operationId: inspected.operationId });
    }
    const sceneRevision = typeof value.sceneRevision === "string" && bounded(value.sceneRevision, 128) ? value.sceneRevision : `${String(value.valueDigest)}:${String(value.valueLength)}`;
    this.#sceneRevision = sceneRevision;
    const nodes = Array.isArray(value.nodes) ? value.nodes.filter((node) => isRecord(node)).slice(0, 256).map((node) => Object.freeze({
      controlType: bounded(node.controlType, 64) ? node.controlType : "unknown",
      name: bounded(node.name, 128) ? node.name : "",
      bounds: isRecord(node.bounds) && [node.bounds.x, node.bounds.y, node.bounds.width, node.bounds.height].every(Number.isSafeInteger) ? Object.freeze({ x: node.bounds.x, y: node.bounds.y, width: node.bounds.width, height: node.bounds.height }) : null,
      enabled: node.enabled !== false,
      focused: node.focused === true,
      password: node.password === true,
      offscreen: node.offscreen === true,
      editable: node.editable === true,
      depth: Number.isSafeInteger(node.depth) && (node.depth as number) >= 0 ? node.depth : 0,
    })) : [];
    return this.#record({
      ok: true,
      value: Object.freeze({
        targetRef: target.targetRef,
        documentRef: target.documentRef,
        controlRef: target.controlRef,
        unique: value.unique,
        writable: value.writable,
        empty: value.empty,
        password: value.password === true,
        modal: value.modal === true,
        valueLength: value.valueLength as number,
        valueDigest: value.valueDigest,
        sceneRevision,
        open: value.open !== false,
        nodes: Object.freeze(nodes),
        ...(typeof value.title === "string" && bounded(value.title, 128) ? { title: value.title } : {}),
      }),
      operationId: inspected.operationId,
      receipt: inspected.receipt,
    });
  }

  async capture(): Promise<IsolatedResult<Readonly<Record<string, unknown>>>> {
    const target = this.#requireTarget();
    if (!target.ok) return this.#record(target);
    const route = this.#route("capture", "inspect", target.targetRef);
    if (!route.ok) return this.#record(route);
    const captured = await this.#backend.capture({ targetRef: target.targetRef, documentRef: target.documentRef, controlRef: target.controlRef });
    if (!captured.ok) return this.#record(captured);
    const value = captured.value;
    const sceneRevision = typeof value.sceneRevision === "string" && bounded(value.sceneRevision, 128) ? value.sceneRevision : undefined;
    if (sceneRevision) this.#sceneRevision = sceneRevision;
    return this.#record({
      ok: true,
      value: Object.freeze({ ...value, ...(sceneRevision ? { sceneRevision } : {}) }),
      operationId: captured.operationId,
      receipt: captured.receipt,
    });
  }

  async act(request: WorkerActRequest, operationId?: string): Promise<IsolatedResult<Readonly<Record<string, unknown>>>> {
    const target = this.#requireTarget();
    if (!target.ok) return this.#record(target);
    if (typeof request?.operation !== "string" || !Object.hasOwn(WORKER_ACT_OPERATION_SEMANTICS, request.operation)) {
      return this.#record({ ok: false, code: "OPERATION_NOT_SUPPORTED" });
    }
    const semantics = WORKER_ACT_OPERATION_SEMANTICS[request.operation]!;
    const route = this.#route(request.operation, semantics, target.targetRef);
    if (!route.ok) return this.#record(route);
    const payload: Record<string, unknown> = {
      targetRef: target.targetRef, documentRef: target.documentRef, controlRef: target.controlRef,
      operation: request.operation, leaseGeneration: target.leaseGeneration,
    };
    if (request.text !== undefined) payload.text = request.text;
    for (const key of ["x", "y", "endX", "endY", "amount"] as const) if (request[key] !== undefined) payload[key] = request[key];
    if (request.chord !== undefined) payload.chord = request.chord;
    this.#phase = "reserved";
    const acted = await this.#backend.act(payload, operationId ?? `act-${randomBytes(8).toString("hex")}`);
    if (!acted.ok) {
      if (acted.uncertain) this.#phase = "failed";
      return this.#record(acted);
    }
    if (typeof acted.value.valueDigest === "string" && hex64.test(acted.value.valueDigest)) {
      this.#sceneRevision = `${acted.value.valueDigest}:${String(acted.value.valueLength ?? "")}`;
    }
    return this.#record(acted);
  }

  async verify(expectedText: string): Promise<IsolatedResult<Readonly<Record<string, unknown>>>> {
    const target = this.#requireTarget();
    if (!target.ok) return this.#record(target);
    const route = this.#route("verify", "inspect", target.targetRef);
    if (!route.ok) return this.#record(route);
    const verified = await this.#backend.verify({ targetRef: target.targetRef, documentRef: target.documentRef, controlRef: target.controlRef, expectedText, predicate: "full-equality" });
    if (!verified.ok) return this.#record(verified);
    if (typeof verified.value.verified !== "boolean") return this.#record({ ok: false, code: "WORKER_VERIFY_INVALID", operationId: verified.operationId });
    return this.#record(verified);
  }

  async release(): Promise<IsolatedResult<Readonly<Record<string, unknown>>>> {
    if (this.#phase === "closed" || this.#phase === "idle") return { ok: true, value: Object.freeze({ released: true, targetUsable: true, heldInput: false }), operationId: "release-noop", receipt: undefined };
    const targetRef = this.#targetRef ?? `worker-app:${this.#appId ?? "unknown"}`;
    const route = this.#route("release", "lifecycle", targetRef);
    if (!route.ok) return this.#record({ ok: false, code: route.code });
    this.#phase = "releasing";
    const released = await this.#backend.release({ targetRef, leaseGeneration: this.#leaseGeneration ?? 1 });
    if (!released.ok) { this.#phase = "failed"; return this.#record(released); }
    this.#phase = "released";
    this.#leaseGeneration = undefined;
    this.#lastCode = undefined;
    return this.#record(released);
  }

  async cancel(reason = "stop"): Promise<IsolatedResult<Readonly<Record<string, unknown>>>> {
    if (this.#phase === "closed" || this.#phase === "idle") return { ok: true, value: Object.freeze({ cancelled: true }), operationId: "cancel-noop", receipt: undefined };
    const targetRef = this.#targetRef ?? `worker-app:${this.#appId ?? "unknown"}`;
    const route = this.#route("cancel", "lifecycle", targetRef);
    if (!route.ok) return this.#record({ ok: false, code: route.code });
    const cancelled = await this.#backend.cancel({ targetRef, leaseGeneration: this.#leaseGeneration ?? 1, reason: bounded(reason, 64) ? reason : "stop" });
    if (!cancelled.ok) return this.#record(cancelled);
    const released = await this.release().catch(() => ({ ok: false as const, code: "WORKER_RELEASE_UNCERTAIN" }));
    this.#targetRef = undefined; this.#documentRef = undefined; this.#controlRef = undefined;
    if (!released.ok) return this.#record(released);
    return this.#record(cancelled);
  }

  async close(): Promise<void> {
    this.#phase = "closed";
    await this.#backend.close().catch(() => {});
  }

  /** Stop path: fence/cancel, release and close without replaying an uncertain effect. */
  async stop(reason = "stop"): Promise<{ cancelled: boolean; released: boolean; code?: string }> {
    let code: string | undefined;
    let cancelled = false;
    let released = false;
    try {
      const result = await this.cancel(reason);
      cancelled = result.ok;
      if (!result.ok) code = result.code;
    } catch { code = "WORKER_CANCEL_UNCERTAIN"; }
    try {
      const result = await this.release();
      released = result.ok;
      if (!result.ok) code ??= result.code;
    } catch { code ??= "WORKER_RELEASE_UNCERTAIN"; }
    await this.close();
    if (cancelled || released) this.#phase = released ? "released" : "failed";
    return { cancelled, released, ...(code ? { code } : {}) };
  }
}

export function createWorkerSession(options: WorkerSessionOptions): WorkerSessionController {
  return new WorkerSessionController(options);
}

export function createDefaultWorkerTransport(
  environment: WorkerEnvironmentConfig,
  options: Readonly<{ session: string; hostId: string; workerId: string; channelKey: Uint8Array; timeoutMs: number; spawnProcess?: typeof import("node:child_process").spawn }>,
): WorkerTransport {
  return new FramedWorkerTransport({
    kind: "pinned-guest",
    executable: environment.executable,
    args: environment.args,
    channelKey: options.channelKey,
    session: options.session,
    hostId: options.hostId,
    workerId: options.workerId,
    pinnedWorkerDigest: environment.pinnedWorkerDigest,
    ...(environment.expectedPackageDigest ? { expectedPackageDigest: environment.expectedPackageDigest } : {}),
    timeoutMs: options.timeoutMs,
    ...(options.spawnProcess ? { spawnProcess: options.spawnProcess } : {}),
  });
}

/** Honest diagnostics view for one environment; never exposes channel keys or raw paths. */
export function workerEnvironmentDiagnosticView(environment: WorkerEnvironmentConfig): Readonly<Record<string, unknown>> {
  return Object.freeze({
    id: environment.id,
    enabled: environment.enabled,
    transport: "pinned-guest",
    pinnedWorkerDigest: environment.pinnedWorkerDigest,
    evidenceRevision: environment.evidenceRevision,
    observedAt: environment.observedAt,
    hostBuild: environment.hostBuild,
    workerBuild: environment.workerBuild,
    os: environment.os,
    app: "*",
    controlClass: environment.controlClass,
    controlVersion: environment.controlVersion,
    exclusionMethod: environment.exclusionMethod,
  });
}

