/**
 * Test-only pinned-transport fixture for IsolatedWorkerBackend and tool
 * composition tests. It implements the closed worker protocol in memory; it is
 * never used by production code and cannot qualify real desktop functionality.
 */
import { createHash } from "node:crypto";
import {
  WORKER_TRANSPORT_VERSION, WorkerTransportError,
  type WorkerCommand, type WorkerReply, type WorkerRequest, type WorkerTransport, type SignedWorkerReply,
} from "../../worker-transport.ts";

export type FakeGuestState = {
  targetRef: string;
  documentRef: string;
  controlRef: string;
  value: string;
  clicks: number;
  open: boolean;
  leased: boolean;
  leaseGeneration: number;
  leaseExpiresAtMonoMs: number;
  receipts: Map<string, { receipt: Record<string, unknown>; requestDigest: string }>;
};

export type FakePinnedTransportOptions = Readonly<{
  workerDigest?: string;
  packageDigest?: string;
  now?: () => number;
  state?: Partial<FakeGuestState>;
  /** Test fault injection: named command failures before normal handling. */
  fail?: Partial<Record<WorkerCommand, "throw" | "denied">>;
  /** Test fault injection: handler can override a command reply. */
  override?: (command: WorkerCommand, payload: Readonly<Record<string, unknown>>, state: FakeGuestState) => WorkerReply | undefined;
}>;

export const FAKE_WORKER_DIGEST = createHash("sha256").update("apppilot-simulated-guest-worker-v1").digest("hex");
export const FAKE_PACKAGE_DIGEST = createHash("sha256").update("apppilot-simulated-guest-package-v1").digest("hex");
const TINY_PNG_BASE64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j7n0AAAAASUVORK5CYII=";

export class FakePinnedTransport implements WorkerTransport {
  readonly kind = "pinned-guest" as const;
  readonly identity: Readonly<{ session: string; hostId: string; workerId: string; workerIdentityDigest: string; packageDigest: string; pinned: true }>;
  readonly state: FakeGuestState;
  readonly requests: Array<{ command: WorkerCommand; payload: Readonly<Record<string, unknown>>; operationId: string }> = [];
  #sequence = 0;
  #closed = false;
  readonly #now: () => number;
  readonly #workerDigest: string;
  readonly #packageDigest: string;
  readonly #override: FakePinnedTransportOptions["override"];
  readonly #fail: FakePinnedTransportOptions["fail"];

  constructor(options: FakePinnedTransportOptions = {}) {
    this.#fail = options.fail;
    this.#now = options.now ?? (() => Date.now());
    this.#workerDigest = options.workerDigest ?? FAKE_WORKER_DIGEST;
    this.#packageDigest = options.packageDigest ?? FAKE_PACKAGE_DIGEST;
    this.#override = options.override;
    this.identity = Object.freeze({
      session: "fake-session", hostId: "fake-host", workerId: "fake-worker",
      workerIdentityDigest: this.#workerDigest, packageDigest: this.#packageDigest, pinned: true as const,
    });
    this.state = {
      targetRef: "simulated-target-1", documentRef: "simulated-document-1", controlRef: "simulated-editor-1",
      value: "", clicks: 0, open: true, leased: false, leaseGeneration: 0, leaseExpiresAtMonoMs: 0, receipts: new Map(),
      ...options.state,
    };
  }

  isPinnedGuest(): boolean { return true; }

  #reply(request: Pick<WorkerRequest, "session" | "sender" | "recipient" | "sequence" | "operationId" | "command">, status: WorkerReply["status"], code: string, payload?: Record<string, unknown>, receipt?: Record<string, unknown>): { reply: WorkerReply; raw: SignedWorkerReply } {
    const reply: WorkerReply = Object.freeze({
      version: WORKER_TRANSPORT_VERSION,
      session: request.session, sender: request.recipient, recipient: request.sender,
      sequence: request.sequence, operationId: request.operationId, command: request.command,
      status, code,
      ...(payload === undefined ? {} : { payload }),
      ...(receipt === undefined ? {} : { receipt }),
    });
    return { reply, raw: Object.freeze({ reply, signature: "0".repeat(64) }) };
  }

  async request(command: WorkerCommand, payload: Readonly<Record<string, unknown>>, operationId: string, attempt: string): Promise<{ reply: WorkerReply; raw: SignedWorkerReply }> {
    if (this.#closed) throw Object.assign(new Error("WORKER_TRANSPORT_CLOSED"), { code: "WORKER_TRANSPORT_CLOSED", sessionLost: true });
    const request = { session: this.identity.session, sender: this.identity.hostId, recipient: this.identity.workerId, sequence: ++this.#sequence, operationId, attempt, command };
    this.requests.push({ command, payload, operationId });
    const failure = this.#fail?.[command];
    if (failure === "throw") throw new WorkerTransportError("WORKER_CONNECTION_LOST", "injected transport failure", true);
    if (failure === "denied") return this.#reply(request, "denied", `WORKER_${command.toUpperCase()}_DENIED`);
    const overridden = this.#override?.(command, payload, this.state);
    if (overridden) return { reply: overridden, raw: { reply: overridden, signature: "0".repeat(64) } };
    const now = this.#now();
    if (this.state.leased && this.state.leaseExpiresAtMonoMs <= now) { this.state.leased = false; this.state.value = ""; this.state.open = true; }
    switch (command) {
      case "hello":
        return this.#reply(request, "ok", "WORKER_READY", { protocol: WORKER_TRANSPORT_VERSION, workerIdentityDigest: this.#workerDigest, packageDigest: this.#packageDigest, simulated: false, independentEvidence: true, capabilities: { reserve: true, launch: true, attach: true, inspect: true, capture: true, act: true, verify: true, release: true, cancel: true, receipt: true } });
      case "capabilities":
        return this.#reply(request, "ok", "WORKER_CAPABILITIES", { capabilities: { reserve: true, launch: true, attach: true, inspect: true, capture: true, act: true, verify: true, release: true, cancel: true, receipt: true }, simulated: false });
      case "reserve": {
        if (this.state.leased) return this.#reply(request, "denied", "WORKER_RESERVATION_BUSY");
        if (payload.targetRef !== this.state.targetRef) return this.#reply(request, "denied", "TARGET_NOT_IN_CATALOG");
        const generation = Number(payload.leaseGeneration ?? 1);
        this.state.leased = true; this.state.leaseGeneration = generation;
        this.state.leaseExpiresAtMonoMs = now + 30_000;
        return this.#reply(request, "accepted", "WORKER_RESERVED", { leaseId: createHash("sha256").update(`${request.session}:${operationId}`).digest("hex"), generation, targetRef: this.state.targetRef, documentRef: this.state.documentRef, controlRef: this.state.controlRef, expiresAtMonoMs: this.state.leaseExpiresAtMonoMs });
      }
      case "launch":
      case "attach": {
        if (command === "launch" && payload.disposableData !== true) return this.#reply(request, "denied", "DISPOSABLE_DATA_NOT_APPROVED");
        this.state.targetRef = String(payload.targetRef ?? this.state.targetRef);
        this.state.documentRef = `doc-${operationId}`.slice(0, 128);
        this.state.controlRef = "editor-1";
        this.state.value = ""; this.state.open = true;
        return this.#reply(request, "accepted", command === "launch" ? "WORKER_LAUNCHED" : "WORKER_ATTACHED", { targetRef: this.state.targetRef, documentRef: this.state.documentRef, controlRef: this.state.controlRef });
      }
      case "inspect":
        if (!this.state.targetRef) return this.#reply(request, "denied", "TARGET_NOT_ATTACHED");
        return this.#reply(request, "ok", "WORKER_OBSERVED", { targetRef: this.state.targetRef, documentRef: this.state.documentRef, controlRef: this.state.controlRef, unique: true, writable: true, empty: this.state.value.length === 0, password: false, modal: false, valueLength: [...this.state.value].length, valueDigest: createHash("sha256").update(this.state.value).digest("hex"), open: this.state.open, clicks: this.state.clicks, sceneRevision: `${this.state.value.length}:${this.state.clicks}`, nodes: [{ controlType: "Edit", name: "Document", bounds: { x: 0, y: 0, width: 100, height: 50 }, enabled: true, focused: true, password: false, offscreen: false, editable: true, depth: 1 }] });
      case "capture": {
        const bytes = Buffer.from(TINY_PNG_BASE64, "base64");
        return this.#reply(request, "ok", "WORKER_CAPTURE", { targetRef: this.state.targetRef, documentRef: this.state.documentRef, controlRef: this.state.controlRef, mime: "image/png", imageBase64: TINY_PNG_BASE64, width: 1, height: 1, bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex"), sceneRevision: `${this.state.value.length}:${this.state.clicks}`, protectedRegions: [] });
      }
      case "act": {
        const requestDigest = createHash("sha256").update(JSON.stringify(Object.fromEntries(Object.keys(payload).sort().map((key) => [key, payload[key]])))).digest("hex");
        const existing = this.state.receipts.get(operationId);
        if (existing) {
          if (existing.requestDigest !== requestDigest) return this.#reply(request, "denied", "OPERATION_ID_CONFLICT");
          return this.#reply(request, "ok", "DUPLICATE_OPERATION_RECEIPT", { duplicate: true }, existing.receipt);
        }
        if (!this.state.leased || this.state.leaseGeneration !== Number(payload.leaseGeneration ?? 0)) return this.#reply(request, "denied", "WORKER_LEASE_REQUIRED");
        const operation = String(payload.operation ?? "");
        if (operation === "set-empty-text" && this.state.value !== "") return this.#reply(request, "denied", "SET_TEXT_REQUIRES_CONFIRMED_EMPTY");
        if (operation === "set-empty-text" || operation === "type") this.state.value = String(payload.text ?? "");
        if (operation === "key" || operation === "chord") this.state.value += String(payload.text ?? (Array.isArray(payload.chord) ? payload.chord.join("+") : ""));
        if (operation === "click" || operation === "rightClick") this.state.clicks += 1;
        if (operation === "doubleClick") this.state.clicks += 2;
        const receipt = { operationId, attempt, operation, requestDigest, outcome: "settled", postcondition: "verified", valueDigest: createHash("sha256").update(this.state.value).digest("hex"), valueLength: [...this.state.value].length, clicks: this.state.clicks, sceneRevision: `${this.state.value.length}:${this.state.clicks}` };
        this.state.receipts.set(operationId, { receipt, requestDigest });
        return this.#reply(request, "accepted", "WORKER_ACTION_SETTLED", { postcondition: "verified", valueDigest: receipt.valueDigest, valueLength: receipt.valueLength, sceneRevision: receipt.sceneRevision }, receipt);
      }
      case "verify":
        return this.#reply(request, "ok", "WORKER_VERIFIED", { verified: this.state.value === String(payload.expectedText ?? ""), valueLength: [...this.state.value].length, valueDigest: createHash("sha256").update(this.state.value).digest("hex"), open: this.state.open });
      case "release": {
        if (this.state.leased && this.state.leaseGeneration !== Number(payload.leaseGeneration ?? 0)) return this.#reply(request, "denied", "LEASE_SCOPE_MISMATCH");
        this.state.leased = false;
        return this.#reply(request, "ok", "WORKER_RELEASED", { targetUsable: this.state.open, heldInput: false, verified: true });
      }
      case "cancel":
        this.state.leased = false;
        return this.#reply(request, "ok", "WORKER_CANCELLED", { cancelled: true });
      case "receipt": {
        const existing = this.state.receipts.get(String(payload.operationId ?? ""));
        if (!existing) return this.#reply(request, "unresolved", "RECEIPT_NOT_SETTLED", { operationId: payload.operationId });
        return this.#reply(request, "ok", "RECEIPT_SETTLED", {}, existing.receipt);
      }
      case "heartbeat":
        return this.#reply(request, "ok", this.state.leased ? "WORKER_ALIVE" : "WORKER_IDLE", { reserved: this.state.leased });
      default:
        return this.#reply(request, "denied", "UNKNOWN_COMMAND");
    }
  }

  async queryReceipt(operationId: string): Promise<{ reply: WorkerReply; raw: SignedWorkerReply }> {
    return this.request("receipt", { operationId }, `receipt-${operationId}`.slice(0, 128), "receipt-query");
  }

  async close(): Promise<void> { this.#closed = true; }
}
