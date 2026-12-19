/**
 * Isolated worker backend. Actions execute only inside an approved, separately
 * provisioned worker whose live identity, package digest, protocol, target
 * catalog, interactive session, private environment, display, input and
 * clipboard separation were independently evidenced by the operator/host.
 * A loopback/simulated worker can never report isolation and the host never
 * falls back to its local foreground driver.
 */
import { createHash, randomBytes } from "node:crypto";
import type { ExecutionRouteAuthority } from "./execution-route.ts";
import { WORKER_ACT_OPERATION_SEMANTICS, WORKER_MAX_REPLY_PAYLOAD_BYTES, WorkerTransportError, isWorkerActOperation, type WorkerCommand, type WorkerReply, type WorkerTransport, type WorkerTransportKind } from "./worker-transport.ts";

export const ISOLATED_BACKEND_VERSION = 1 as const;

export type IsolationEvidence = Readonly<{
  collector: "operator-config" | "independent-guest-probe";
  environmentId: string;
  observedAt: number;
  evidenceRevision: string;
  verified: true;
  disposableDataApproved: true;
  interactiveSession: true;
  privateUserEnvironment: true;
  displayIsolation: true;
  inputIsolation: true;
  clipboardIsolation: true;
  operatorForwardingAbsent: true;
  endpointsAllowed: true;
  workerIdentityVerified: true;
  packageDigestVerified: true;
  pinnedChannelVerified: true;
}>;

export type IsolationQualification = Readonly<{
  qualified: boolean;
  missing: readonly string[];
  code: string;
  transportKind: WorkerTransportKind;
  environmentId: string | null;
}>;

export type IsolatedResult<T> = Readonly<
  | { ok: true; value: T; operationId: string; receipt: Readonly<Record<string, unknown>> | undefined; duplicate?: boolean }
  | { ok: false; code: string; operationId?: string; uncertain?: boolean; reply?: WorkerReply }
>;

export type IsolatedJournalPort = Readonly<{
  recordIntent(entry: Readonly<{ operationId: string; attempt: string; command: WorkerCommand; payloadDigest: string; environmentId: string; at: number }>): void | Promise<void>;
  recordReceipt(entry: Readonly<{ operationId: string; attempt: string; command: WorkerCommand; outcome: string; code: string; at: number }>): void | Promise<void>;
}>;

const bounded = (value: unknown, max = 160): value is string => typeof value === "string" && value.length > 0 && value.length <= max && !/[\u0000-\u001f\u007f]/u.test(value);
const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);

/** Independent evidence gate; worker self-declaration is never accepted as proof. */
export function qualifyIsolatedWorker(transport: Pick<WorkerTransport, "kind" | "identity" | "isPinnedGuest">, evidence: IsolationEvidence | undefined, now: number): IsolationQualification {
  const missing: string[] = [];
  const kind = transport.kind;
  if (kind !== "pinned-guest" || !transport.isPinnedGuest()) missing.push("PINNED_GUEST_TRANSPORT");
  if (kind === "loopback-simulated") return Object.freeze({ qualified: false, missing: Object.freeze(["LOOPBACK_IS_NOT_ISOLATION", ...missing]), code: "LOOPBACK_IS_NOT_ISOLATION", transportKind: kind, environmentId: null });
  if (!transport.identity.pinned) missing.push("PINNED_IDENTITY");
  if (!evidence || !isObject(evidence)) missing.push("INDEPENDENT_EVIDENCE_MISSING");
  if (evidence) {
    if (evidence.collector !== "operator-config" && evidence.collector !== "independent-guest-probe") missing.push("EVIDENCE_COLLECTOR_UNTRUSTED");
    if (evidence.verified !== true) missing.push("EVIDENCE_UNVERIFIED");
    if (!bounded(evidence.environmentId, 128)) missing.push("ENVIRONMENT_ID_MISSING");
    if (!bounded(evidence.evidenceRevision, 160)) missing.push("EVIDENCE_REVISION_MISSING");
    if (typeof evidence.observedAt !== "number" || !Number.isFinite(evidence.observedAt) || evidence.observedAt > now + 60_000) missing.push("EVIDENCE_OBSERVED_AT_INVALID");
    if (evidence.disposableDataApproved !== true) missing.push("DISPOSABLE_DATA_NOT_APPROVED");
    if (evidence.interactiveSession !== true) missing.push("INTERACTIVE_SESSION_UNVERIFIED");
    if (evidence.privateUserEnvironment !== true) missing.push("PRIVATE_USER_ENVIRONMENT_UNVERIFIED");
    if (evidence.displayIsolation !== true) missing.push("DISPLAY_ISOLATION_UNVERIFIED");
    if (evidence.inputIsolation !== true) missing.push("INPUT_ISOLATION_UNVERIFIED");
    if (evidence.clipboardIsolation !== true) missing.push("CLIPBOARD_ISOLATION_UNVERIFIED");
    if (evidence.operatorForwardingAbsent !== true) missing.push("OPERATOR_FORWARDING_NOT_PROVEN_ABSENT");
    if (evidence.endpointsAllowed !== true) missing.push("ENDPOINT_NOT_OPERATOR_ALLOWED");
    if (evidence.workerIdentityVerified !== true) missing.push("WORKER_IDENTITY_UNVERIFIED");
    if (evidence.packageDigestVerified !== true) missing.push("WORKER_PACKAGE_DIGEST_UNVERIFIED");
    if (evidence.pinnedChannelVerified !== true) missing.push("PINNED_CHANNEL_UNVERIFIED");
  }
  return Object.freeze({
    qualified: missing.length === 0,
    missing: Object.freeze([...new Set(missing)]),
    code: missing.length ? missing[0]! : "ISOLATED_WORKER_QUALIFIED",
    transportKind: kind,
    environmentId: evidence && bounded(evidence.environmentId, 128) ? evidence.environmentId : null,
  });
}

export type IsolatedBackendOptions = Readonly<{
  transport: WorkerTransport;
  route?: ExecutionRouteAuthority;
  evidence?: IsolationEvidence;
  environmentId?: string;
  now?: () => number;
  journal?: IsolatedJournalPort;
  attempt?: string;
}>;

export class IsolatedWorkerBackend {
  readonly #transport: WorkerTransport;
  readonly #route: ExecutionRouteAuthority | undefined;
  readonly #evidence: IsolationEvidence | undefined;
  readonly #environmentId: string | undefined;
  readonly #now: () => number;
  readonly #journal: IsolatedJournalPort | undefined;
  readonly #attempt: string;
  readonly localForegroundFallback = false;
  readonly #receipts = new Map<string, Readonly<{ receipt: Record<string, unknown>; command: WorkerCommand; payloadDigest: string; attempt: string }>>();
  readonly #intents = new Map<string, Readonly<{ operationId: string; command: WorkerCommand; payloadDigest: string; attempt: string }>>();
  #progress = "idle";

  constructor(options: IsolatedBackendOptions) {
    if (!options?.transport) throw new TypeError("isolated backend requires a worker transport");
    this.#transport = options.transport;
    this.#route = options.route;
    this.#evidence = options.evidence;
    this.#environmentId = options.environmentId ?? options.evidence?.environmentId;
    this.#now = options.now ?? (() => Date.now());
    this.#journal = options.journal;
    this.#attempt = options.attempt ?? `attempt-${randomBytes(6).toString("hex")}`;
  }

  qualification(): IsolationQualification {
    return qualifyIsolatedWorker(this.#transport, this.#evidence, this.#now());
  }
  progress(): Readonly<{ stage: string; readOnly: true; stopAvailable: true; operationIds: readonly string[] }> {
    return Object.freeze({ stage: this.#progress, readOnly: true as const, stopAvailable: true as const, operationIds: Object.freeze([...this.#intents.keys()].slice(-32)) });
  }
  transportKind(): WorkerTransportKind { return this.#transport.kind; }
  version(): number { return ISOLATED_BACKEND_VERSION; }

  #routeDecision(command: WorkerCommand, payload: Readonly<Record<string, unknown>>): { ok: true } | { ok: false; code: string } {
    if (!this.#route) return { ok: false, code: "ISOLATED_ROUTE_AUTHORITY_REQUIRED" };
    if (command === "act") {
      if (!isWorkerActOperation(payload.operation)) return { ok: false, code: "OPERATION_NOT_SUPPORTED" };
    }
    const semantics = command === "act"
      ? WORKER_ACT_OPERATION_SEMANTICS[payload.operation as string]!
      : command === "inspect" || command === "capture" || command === "verify" || command === "receipt"
        ? "inspect"
        : "lifecycle";
    const targetRef = typeof payload.targetRef === "string" && /^[A-Za-z0-9_.:+/-]{1,160}$/u.test(payload.targetRef) ? payload.targetRef : "worker:target";
    const operation = command === "act" ? String(payload.operation)
      : command === "launch" || command === "attach" || command === "reserve" || command === "inspect" || command === "capture" || command === "verify" || command === "release" || command === "cancel" || command === "capabilities" || command === "receipt" || command === "heartbeat" || command === "hello"
        ? command : "operation";
    const decision = this.#route.decide({ place: "approved-worker", operation, semantics, targetRef, environmentId: this.#environmentId ?? "worker:environment", generation: this.#route.generation });
    return decision.allowed ? { ok: true } : { ok: false, code: decision.code };
  }

  async hello(): Promise<IsolatedResult<Readonly<Record<string, unknown>>>> {
    const qualification = this.qualification();
    if (!qualification.qualified) return { ok: false, code: qualification.code };
    const operationId = `hello-${randomBytes(8).toString("hex")}`;
    try {
      // Transports that own an automatic authenticated hello handshake expose ensureHandshake;
      // the hello command itself is not sent twice through the closed request path.
      if (typeof this.#transport.ensureHandshake === "function") {
        await this.#transport.ensureHandshake();
        const identity = this.#transport.identity;
        if (typeof identity.workerIdentityDigest !== "string" || typeof identity.packageDigest !== "string") {
          return { ok: false, code: "WORKER_HANDSHAKE_INVALID", operationId };
        }
        return {
          ok: true,
          value: Object.freeze({
            protocol: 1,
            workerIdentityDigest: identity.workerIdentityDigest,
            packageDigest: identity.packageDigest,
          }),
          operationId,
          receipt: undefined,
        };
      }
      const { reply } = await this.#transport.request("hello", {}, operationId, this.#attempt);
      if (reply.status !== "ok") return { ok: false, code: reply.code, operationId, reply };
      const payload = reply.payload ?? {};
      if (payload.protocol !== 1 || typeof payload.workerIdentityDigest !== "string" || typeof payload.packageDigest !== "string") return { ok: false, code: "WORKER_HANDSHAKE_INVALID", operationId, reply };
      return { ok: true, value: payload, operationId, receipt: reply.receipt };
    } catch (error) { return { ok: false, code: error instanceof WorkerTransportError ? error.code : (error instanceof TypeError ? "WORKER_CONNECTOR_NOT_INITIALIZED" : "WORKER_TRANSPORT_FAILED"), operationId }; }
  }

  async capabilityReport(): Promise<IsolatedResult<Readonly<Record<string, unknown>>>> {
    const qualification = this.qualification();
    if (!qualification.qualified) return { ok: false, code: qualification.code };
    return this.execute("capabilities", {}, `caps-${randomBytes(8).toString("hex")}`);
  }

  async reserve(payload: Readonly<Record<string, unknown>>): Promise<IsolatedResult<Readonly<Record<string, unknown>>>> {
    return this.execute("reserve", payload, `rsv-${randomBytes(8).toString("hex")}`);
  }
  async launch(payload: Readonly<Record<string, unknown>>): Promise<IsolatedResult<Readonly<Record<string, unknown>>>> {
    if (payload.disposableData !== true) return { ok: false, code: "DISPOSABLE_DATA_NOT_APPROVED" };
    return this.execute("launch", payload, `launch-${randomBytes(8).toString("hex")}`);
  }
  async attach(payload: Readonly<Record<string, unknown>>): Promise<IsolatedResult<Readonly<Record<string, unknown>>>> {
    return this.execute("attach", payload, `attach-${randomBytes(8).toString("hex")}`);
  }
  async inspect(payload: Readonly<Record<string, unknown>>): Promise<IsolatedResult<Readonly<Record<string, unknown>>>> {
    return this.execute("inspect", payload, `inspect-${randomBytes(8).toString("hex")}`);
  }
  /** Bounded visual observation; the image travels in its own authenticated reply frame. */
  async capture(payload: Readonly<Record<string, unknown>>): Promise<IsolatedResult<Readonly<Record<string, unknown>>>> {
    const result = await this.execute("capture", payload, `capture-${randomBytes(8).toString("hex")}`);
    if (!result.ok) return result;
    const value = result.value;
    if (typeof value.imageBase64 !== "string" || value.mime !== "image/png" || typeof value.sha256 !== "string" || !/^[a-f0-9]{64}$/u.test(value.sha256) || !Number.isSafeInteger(value.width) || !Number.isSafeInteger(value.height) || (value.width as number) <= 0 || (value.height as number) <= 0) {
      return { ok: false, code: "WORKER_CAPTURE_INVALID", operationId: result.operationId };
    }
    if (Buffer.byteLength(value.imageBase64, "utf8") > WORKER_MAX_REPLY_PAYLOAD_BYTES) return { ok: false, code: "WORKER_CAPTURE_TOO_LARGE", operationId: result.operationId };
    const bytes = Buffer.from(value.imageBase64, "base64");
    if (bytes.length === 0 || createHash("sha256").update(bytes).digest("hex") !== value.sha256) return { ok: false, code: "WORKER_CAPTURE_DIGEST_MISMATCH", operationId: result.operationId };
    return result;
  }
  async act(payload: Readonly<Record<string, unknown>>, operationId = `act-${randomBytes(8).toString("hex")}`): Promise<IsolatedResult<Readonly<Record<string, unknown>>>> {
    return this.execute("act", payload, operationId);
  }
  async verify(payload: Readonly<Record<string, unknown>>): Promise<IsolatedResult<Readonly<Record<string, unknown>>>> {
    return this.execute("verify", payload, `verify-${randomBytes(8).toString("hex")}`);
  }
  async release(payload: Readonly<Record<string, unknown>>): Promise<IsolatedResult<Readonly<Record<string, unknown>>>> {
    return this.execute("release", payload, `release-${randomBytes(8).toString("hex")}`);
  }
  async cancel(payload: Readonly<Record<string, unknown>> = {}): Promise<IsolatedResult<Readonly<Record<string, unknown>>>> {
    return this.execute("cancel", payload, `cancel-${randomBytes(8).toString("hex")}`);
  }

  /** Query settlement by operation id after a lost reply; never resends the effect. */
  async lookupReceipt(operationId: string): Promise<IsolatedResult<Readonly<Record<string, unknown>>>> {
    const qualification = this.qualification();
    if (!qualification.qualified) return { ok: false, code: qualification.code };
    if (!/^[A-Za-z0-9_.:-]{8,128}$/u.test(operationId)) return { ok: false, code: "OPERATION_ID_INVALID", operationId };
    try {
      const { reply } = await this.#transport.queryReceipt(operationId);
      if (reply.receipt) {
        const receipt = Object.freeze({ ...reply.receipt });
        const intent = this.#intents.get(operationId);
        if (intent) this.#receipts.set(operationId, Object.freeze({ receipt, command: intent.command, payloadDigest: intent.payloadDigest, attempt: intent.attempt }));
        return { ok: true, value: receipt, operationId, receipt };
      }
      if (reply.status === "unresolved") return { ok: false, code: reply.code, operationId, uncertain: true, reply };
      if (reply.status === "denied" || reply.status === "error") return { ok: false, code: reply.code, operationId, reply };
      return { ok: true, value: reply.payload ?? {}, operationId, receipt: undefined };
    } catch (error) {
      return { ok: false, code: error instanceof WorkerTransportError ? error.code : "WORKER_SETTLEMENT_QUERY_FAILED", operationId, uncertain: true };
    }
  }

  async execute(command: WorkerCommand, payload: Readonly<Record<string, unknown>>, operationId: string): Promise<IsolatedResult<Readonly<Record<string, unknown>>>> {
    const qualification = this.qualification();
    if (!qualification.qualified) return { ok: false, code: qualification.code, operationId };
    if (!/^[A-Za-z0-9_.:-]{8,128}$/u.test(operationId)) return { ok: false, code: "OPERATION_ID_INVALID", operationId };
    const route = this.#routeDecision(command, payload);
    if (!route.ok) return { ok: false, code: route.code, operationId };
    const canonicalPayload = JSON.stringify(Object.fromEntries(Object.keys(payload).sort().map((key) => [key, payload[key]])));
    const payloadDigest = createHash("sha256").update(canonicalPayload).digest("hex");
    // Request identity (command + canonical payload digest + attempt) is compared BEFORE
    // any cached receipt is returned: reusing an operation id for a different payload
    // must conflict, not silently replay success.
    const pending = this.#intents.get(operationId);
    const existing = this.#receipts.get(operationId);
    if (pending || existing) {
      if (pending) {
        if (pending.payloadDigest !== payloadDigest || pending.command !== command || pending.attempt !== this.#attempt) return { ok: false, code: "OPERATION_ID_CONFLICT", operationId };
        if (!existing) return { ok: false, code: "OPERATION_IN_FLIGHT_UNRESOLVED", operationId, uncertain: true };
      }
      if (existing) {
        if (existing.payloadDigest !== payloadDigest || existing.command !== command || existing.attempt !== this.#attempt) return { ok: false, code: "OPERATION_ID_CONFLICT", operationId };
        return { ok: true, value: existing.receipt, operationId, receipt: existing.receipt, duplicate: true };
      }
    }
    this.#intents.set(operationId, Object.freeze({ operationId, command, payloadDigest, attempt: this.#attempt }));
    this.#progress = `dispatching:${command}`;
    await this.#journal?.recordIntent({ operationId, attempt: this.#attempt, command, payloadDigest, environmentId: this.#environmentId ?? "worker:environment", at: this.#now() });
    try {
      const { reply } = await this.#transport.request(command, payload, operationId, this.#attempt);
      this.#progress = `settled:${command}`;
      if (reply.receipt) {
        const receipt = Object.freeze({ ...reply.receipt });
        this.#receipts.set(operationId, Object.freeze({ receipt, command, payloadDigest, attempt: this.#attempt }));
        await this.#journal?.recordReceipt({ operationId, attempt: this.#attempt, command, outcome: String(receipt.outcome ?? reply.status), code: reply.code, at: this.#now() });
        return { ok: reply.status === "ok" || reply.status === "accepted", ...(reply.status === "ok" || reply.status === "accepted" ? { value: receipt } : {}), code: reply.code, operationId, receipt, reply } as IsolatedResult<Readonly<Record<string, unknown>>>;
      }
      await this.#journal?.recordReceipt({ operationId, attempt: this.#attempt, command, outcome: reply.status, code: reply.code, at: this.#now() });
      if (reply.status === "ok" || reply.status === "accepted") return { ok: true, value: reply.payload ?? {}, operationId, receipt: undefined };
      return { ok: false, code: reply.code, operationId, reply };
    } catch (error) {
      // Connection loss after dispatch: query settlement by id, never resend.
      this.#progress = `unresolved:${command}`;
      if (error instanceof WorkerTransportError) {
        const receipt = await this.lookupReceipt(operationId);
        if (receipt.ok) return receipt;
        if (!receipt.uncertain) return receipt;
        return { ok: false, code: "WORKER_SETTLEMENT_UNKNOWN", operationId, uncertain: true };
      }
      return { ok: false, code: "WORKER_SETTLEMENT_UNKNOWN", operationId, uncertain: true };
    }
  }

  async close(): Promise<void> { this.#progress = "closed"; await this.#transport.close(); }
}

export function createIsolatedWorkerBackend(options: IsolatedBackendOptions): IsolatedWorkerBackend {
  return new IsolatedWorkerBackend(options);
}
