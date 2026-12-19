/**
 * Pi-independent guest-side isolated worker runner (simulated effects only).
 *
 * This process is the real second-process boundary used by offline protocol
 * tests. It deliberately has no host desktop, keyboard, clipboard, screenshot,
 * shell or file command surface. Its effects are simulated and it can never
 * report independently verified isolation; the host requires separate
 * environment evidence before admitting a real pinned guest route.
 */
import { createHash } from "node:crypto";
import {
  WORKER_TRANSPORT_VERSION, encodeWorkerFrame, signWorkerReply, validateWorkerRequest, verifyWorkerRequest,
  type SignedWorkerReply, type WorkerCommand, type WorkerReply, type WorkerRequest,
} from "../../worker-transport.ts";

const keyText = process.env.APP_PILOT_GUEST_CHANNEL_KEY ?? "";
if (!/^[a-f0-9]{64}$/u.test(keyText)) process.exit(3);
const channelKey = Uint8Array.from(Buffer.from(keyText, "hex"));
const identityDigest = createHash("sha256").update("apppilot-simulated-guest-worker-v1").digest("hex");
const packageDigest = createHash("sha256").update("apppilot-simulated-guest-package-v1").digest("hex");
const simulatedCapabilities = Object.freeze({ reserve: true, launch: true, attach: true, inspect: true, act: true, verify: true, release: true, cancel: true, receipt: true, foregroundInput: false, clipboard: false, screenshots: false });
let sequence = 0;
let lease: { leaseId: string; targetRef: string; expiresAtMonoMs: number; generation: number } | undefined;
const receipts = new Map<string, Record<string, unknown>>();
const state = { targetRef: "simulated-target-1" as string | undefined, documentRef: "simulated-document-1", controlRef: "simulated-editor-1", value: "", open: true, clicks: 0, lastOperationId: undefined as string | undefined };
const now = () => Date.now();
// Production simulation is always reported as simulated; no test flag can turn it into a pinned guest.
const pinnedTestHost = false;
const writeFrame = (value: unknown) => { process.stdout.write(encodeWorkerFrame(value)); };

function expireIfNeeded(): void { if (lease && lease.expiresAtMonoMs <= now()) { lease = undefined; state.value = ""; state.open = true; } }
function makeReply(command: WorkerCommand, request: WorkerRequest | undefined, status: WorkerReply["status"], code: string, payload?: Record<string, unknown>, receipt?: Record<string, unknown>): WorkerReply {
  return Object.freeze({ version: WORKER_TRANSPORT_VERSION, session: request?.session ?? "unknown", sender: request?.recipient ?? "worker", recipient: request?.sender ?? "host", sequence: request?.sequence ?? 1, operationId: request?.operationId ?? "unknown-op", command, status, code, ...(payload === undefined ? {} : { payload }), ...(receipt === undefined ? {} : { receipt }) });
}
function reply(command: WorkerCommand, request: WorkerRequest | undefined, status: WorkerReply["status"], code: string, payload?: Record<string, unknown>, receipt?: Record<string, unknown>): void {
  const value = makeReply(command, request, status, code, payload, receipt);
  const signed: SignedWorkerReply = { reply: value, signature: signWorkerReply(value, channelKey) };
  writeFrame(signed);
}

let buffer = Buffer.alloc(0);
process.stdin.on("data", (chunk: Buffer) => {
  buffer = Buffer.concat([buffer, chunk]);
  while (buffer.length >= 4) {
    const length = buffer.readUInt32BE(0);
    if (length === 0 || length > 64 * 1024) process.exit(4);
    if (buffer.length < length + 4) break;
    const body = buffer.subarray(4, length + 4);
    buffer = buffer.subarray(length + 4);
    handleFrame(body);
  }
});
process.stdin.on("end", () => process.exit(0));

function handleFrame(bytes: Buffer): void {
  let envelope: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
    envelope = parsed as Record<string, unknown>;
  } catch { return; }
  const keys = Object.keys(envelope);
  if (keys.some((key) => key !== "request" && key !== "signature") || typeof envelope.signature !== "string") return;
  const validated = validateWorkerRequest(envelope.request);
  if (!validated.ok) { reply("hello", undefined, "denied", validated.code); return; }
  const request = validated.request;
  if (!verifyWorkerRequest(request, envelope.signature, channelKey)) { reply(request.command, request, "denied", "AUTHENTICATION_FAILED"); return; }
  if (request.sequence !== sequence + 1) { reply(request.command, request, "denied", request.sequence <= sequence ? "REPLAY_REJECTED" : "SEQUENCE_MISMATCH"); return; }
  if (request.deadlineMonoMs <= now()) { reply(request.command, request, "denied", "DEADLINE_EXPIRED"); return; }
  sequence = request.sequence;
  expireIfNeeded();
  switch (request.command) {
    case "hello":
      reply("hello", request, "ok", "WORKER_READY", { protocol: WORKER_TRANSPORT_VERSION, workerIdentityDigest: identityDigest, packageDigest, simulated: !pinnedTestHost, isolationSelfDeclared: !pinnedTestHost, independentEvidence: pinnedTestHost, capabilities: simulatedCapabilities });
      return;
    case "capabilities":
      reply("capabilities", request, "ok", "WORKER_CAPABILITIES", { capabilities: simulatedCapabilities, simulated: !pinnedTestHost, independentEvidence: pinnedTestHost });
      return;
    case "reserve": {
      if (lease) { reply("reserve", request, "denied", "WORKER_RESERVATION_BUSY"); return; }
      const targetRef = state.targetRef;
      if (!targetRef || request.payload.targetRef !== targetRef) { reply("reserve", request, "denied", "TARGET_NOT_IN_CATALOG"); return; }
      const leaseId = createHash("sha256").update(`${request.session}:${request.operationId}:${request.sequence}`).digest("hex");
      const generation = Number(request.payload.leaseGeneration ?? 1);
      const reserved = { leaseId, targetRef, generation, expiresAtMonoMs: Math.min(request.deadlineMonoMs, now() + 10_000) };
      lease = reserved;
      reply("reserve", request, "accepted", "WORKER_RESERVED", { leaseId, generation, targetRef, documentRef: state.documentRef, controlRef: state.controlRef, expiresAtMonoMs: reserved.expiresAtMonoMs, simulated: true });
      return;
    }
    case "launch":
    case "attach": {
      if (request.payload.disposableData !== true && request.command === "launch") { reply(request.command, request, "denied", "DISPOSABLE_DATA_NOT_APPROVED"); return; }
      state.targetRef = String(request.payload.targetRef ?? request.payload.appId ?? "simulated-target-1");
      state.documentRef = `simulated-document-${request.operationId}`.slice(0, 128);
      state.controlRef = "simulated-editor-1";
      state.value = ""; state.open = true;
      reply(request.command, request, "accepted", request.command === "launch" ? "WORKER_LAUNCHED" : "WORKER_ATTACHED", { targetRef: state.targetRef, documentRef: state.documentRef, controlRef: state.controlRef, simulated: true });
      return;
    }
    case "inspect":
      if (!state.targetRef) { reply("inspect", request, "denied", "TARGET_NOT_ATTACHED"); return; }
      reply("inspect", request, "ok", "WORKER_OBSERVED", { targetRef: state.targetRef, documentRef: state.documentRef, controlRef: state.controlRef, unique: true, writable: true, empty: state.value.length === 0, password: false, modal: false, valueLength: [...state.value].length, valueDigest: createHash("sha256").update(state.value).digest("hex"), open: state.open, clicks: state.clicks, simulated: true });
      return;
    case "verify":
      if (!state.targetRef) { reply("verify", request, "denied", "TARGET_NOT_ATTACHED"); return; }
      reply("verify", request, "ok", "WORKER_VERIFIED", { verified: state.value === String(request.payload.expectedText ?? ""), valueLength: [...state.value].length, valueDigest: createHash("sha256").update(state.value).digest("hex"), open: state.open, simulated: true });
      return;
    case "capture": {
      if (!state.targetRef) { reply("capture", request, "denied", "TARGET_NOT_ATTACHED"); return; }
      const tinyPng = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j7n0AAAAASUVORK5CYII=";
      reply("capture", request, "ok", "WORKER_CAPTURE", { targetRef: state.targetRef, documentRef: state.documentRef, controlRef: state.controlRef, mime: "image/png", imageBase64: tinyPng, width: 1, height: 1, bytes: Buffer.from(tinyPng, "base64").length, sha256: createHash("sha256").update(Buffer.from(tinyPng, "base64")).digest("hex"), sceneRevision: `${state.value.length}:${state.clicks}`, protectedRegions: [], simulated: true });
      return;
    }
    case "act": {
      const operationId = request.operationId;
      if (receipts.has(operationId)) { const existing = receipts.get(operationId)!; const digest = createHash("sha256").update(JSON.stringify(request.payload)).digest("hex"); if (existing.requestDigest !== digest) { reply("act", request, "denied", "OPERATION_ID_CONFLICT"); return; } reply("act", request, "ok", "DUPLICATE_OPERATION_RECEIPT", { duplicate: true }, existing); return; }
      if (!lease || lease.expiresAtMonoMs <= now() || lease.generation !== Number(request.payload.leaseGeneration ?? 0)) { reply("act", request, "denied", "WORKER_LEASE_REQUIRED"); return; }
      const operation = String(request.payload.operation ?? "");
      if (operation !== "set-empty-text" && operation !== "type" && operation !== "click" && operation !== "doubleClick" && operation !== "rightClick" && operation !== "key" && operation !== "chord" && operation !== "drag" && operation !== "scroll" && operation !== "move" && operation !== "focus" && operation !== "wait") { reply("act", request, "denied", "OPERATION_NOT_SUPPORTED"); return; }
      if (operation === "set-empty-text" && state.value !== "") { reply("act", request, "denied", "SET_TEXT_REQUIRES_CONFIRMED_EMPTY"); return; }
      if (operation === "set-empty-text" || operation === "type") state.value = String(request.payload.text ?? "");
      if (operation === "key" || operation === "chord") state.value += String(request.payload.text ?? request.payload.chord?.join("+") ?? "");
      if (operation === "click" || operation === "doubleClick" || operation === "rightClick") state.clicks += operation === "doubleClick" ? 2 : 1;
      const receipt = { operationId, attempt: request.attempt, operation, requestDigest: createHash("sha256").update(JSON.stringify(request.payload)).digest("hex"), outcome: "settled", simulated: true, postcondition: "verified", valueDigest: createHash("sha256").update(state.value).digest("hex"), valueLength: [...state.value].length, clicks: state.clicks };
      receipts.set(operationId, receipt);
      state.lastOperationId = operationId;
      reply("act", request, "accepted", "WORKER_ACTION_SETTLED", { simulated: true, postcondition: "verified" }, receipt);
      return;
    }
    case "release": {
      if (!lease) { reply("release", request, "ok", "WORKER_RELEASED", { targetUsable: state.open, heldInput: false, verified: true, simulated: true }); return; }
      if (lease.generation !== Number(request.payload.leaseGeneration ?? 0)) { reply("release", request, "denied", "LEASE_SCOPE_MISMATCH"); return; }
      lease = undefined;
      reply("release", request, "ok", "WORKER_RELEASED", { targetUsable: state.open, heldInput: false, verified: true, simulated: true });
      return;
    }
    case "cancel":
      lease = undefined;
      reply("cancel", request, "ok", "WORKER_CANCELLED", { cancelled: true, simulated: true });
      return;
    case "receipt": {
      const wanted = String(request.payload.operationId ?? "");
      const existing = receipts.get(wanted);
      if (!existing) { reply("receipt", request, "unresolved", "RECEIPT_NOT_SETTLED", { operationId: wanted, simulated: true }); return; }
      reply("receipt", request, "ok", "RECEIPT_SETTLED", { simulated: true }, existing);
      return;
    }
    case "heartbeat":
      reply("heartbeat", request, "ok", lease ? "WORKER_ALIVE" : "WORKER_IDLE", { reserved: lease !== undefined, simulated: true });
      return;
    default:
      reply(request.command, request, "denied", "UNKNOWN_COMMAND");
  }
}
void lease; void state;
