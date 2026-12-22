import { validateImageBounds, type Rect } from "./observation.ts";

export const NATIVE_PROTOCOL_VERSION = 2 as const;
export const NATIVE_PRIVACY_COVERAGE = "uia-only; non-hwnd-overlay-and-custom-canvas-coverage-unknown";
export type Operation = "handshake" | "status" | "enumerate" | "observe" | "capture" | "input" | "launch" | "grant-init" | "grant-admission" | "shutdown";
export type Request = { version: typeof NATIVE_PROTOCOL_VERSION; id: string; operation: Operation; sessionId: string; owner: string; payload?: unknown };
export type AdmissionOutcome = "refused" | "truncated" | "observed" | "delivered" | "no-input" | "uncertain";
export type AdmissionReceipt = { kind: "unknown" | "observation" | "input"; outcome: AdmissionOutcome; consumedSequence: number | null; stagedGuardianSequence: number | null; postcondition?: "verified" | "failed" | "unverified" };
export type Response = { version: typeof NATIVE_PROTOCOL_VERSION; id: string; status: "ok" | "not-implemented" | "denied" | "error"; code: string; owner: string; sessionId: string; payload?: unknown; admission?: AdmissionReceipt };
export type GrantInitialization = { version: typeof NATIVE_PROTOCOL_VERSION; owner: string; session: string; task: string; attempt: string; environment: string; generation: string; workerPid: number; workerStartUtcTicks: string; guardianGeneration: number; guardianTag: string; guardianPid: number; guardianStartUtcTicks: string; key: string };
export type GuardianArm = { generation: number; sequence: number; grantSequence: number; action: string; frameId: string; payloadDigest: string; tag: string };
export class ProtocolError extends Error { constructor(message: string) { super(message); this.name = "ProtocolError"; } }

const text = (v: unknown, max: number): v is string => typeof v === "string" && v.length > 0 && v.length <= max;
export const safePositive = (v: unknown, max = Number.MAX_SAFE_INTEGER): v is number => typeof v === "number" && Number.isSafeInteger(v) && v > 0 && v <= max;
const decimal = (v: unknown, max: bigint, allowZero = false): v is string => typeof v === "string" && /^(?:0|[1-9][0-9]{0,19})$/u.test(v) && (allowZero || v !== "0") && BigInt(v) <= max;
export const nativeTicksString = (v: unknown, allowZero = false): v is string => decimal(v, 0x7fffffffffffffffn, allowZero);
export const nativeHandleString = (v: unknown, allowZero = false): v is string => decimal(v, 0xffffffffffffffffn, allowZero);
const hex64 = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{64}$/u.test(v);
const tag = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{16}$/u.test(v) && v !== "0000000000000000";
const closedCode = (v: unknown): v is string => typeof v === "string" && /^[A-Z0-9_]{1,64}$/u.test(v);
const object = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
function fields(v: unknown, required: readonly string[], optional: readonly string[] = []): v is Record<string, unknown> {
  return object(v) && required.every(key => Object.hasOwn(v, key)) && Object.keys(v).every(key => required.includes(key) || optional.includes(key));
}
// JSON.parse validates grammar but collapses duplicate keys. Walk only structure and
// property tokens of already-valid JSON. Jump across string content (including PNG base64).
function uniqueBoundedKeys(source: string): boolean {
  const stack: (Set<string> | null)[] = [];
  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    if (ch === "{" || ch === "[") {
      stack.push(ch === "{" ? new Set() : null);
      if (stack.length > 16) return false;
    } else if (ch === "}" || ch === "]") stack.pop();
    else if (ch === '"') {
      const start = i;
      let end = i;
      do {
        end = source.indexOf('"', end + 1);
        let before = end - 1;
        while (source[before] === "\\") before--;
        if ((end - before) % 2 !== 0) break;
      } while (end >= 0);
      i = end;
      let next = end + 1;
      while (source[next] === " " || source[next] === "\t" || source[next] === "\n" || source[next] === "\r") next++;
      if (source[next] !== ":") continue;
      const keys = stack[stack.length - 1];
      const key = JSON.parse(source.slice(start, end + 1)) as string;
      if (!keys || keys.has(key)) return false;
      keys.add(key);
    }
  }
  return true;
}
function json(bytes: Buffer, what: string): Record<string, unknown> {
  try {
    const source = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    const parsed: unknown = JSON.parse(source);
    if (object(parsed) && uniqueBoundedKeys(source)) return parsed;
  } catch { /* Never report untrusted bytes. */ }
  throw new ProtocolError(`malformed JSON ${what}`);
}
const operations = ["handshake", "status", "enumerate", "observe", "capture", "input", "launch", "grant-init", "grant-admission", "shutdown"] as const;
export function parseRequest(bytes: Buffer): Request {
  const v = json(bytes, "request");
  if (!fields(v, ["version", "id", "operation", "sessionId", "owner"], ["payload"])) throw new ProtocolError("invalid request: unknown request field or missing field");
  if (v.version !== NATIVE_PROTOCOL_VERSION || typeof v.id !== "string" || !/^[A-Za-z0-9_-]{1,64}$/u.test(v.id) || !operations.includes(v.operation as Operation) || !text(v.sessionId, 128) || !hex64(v.owner) || (Object.hasOwn(v, "payload") && !object(v.payload))) throw new ProtocolError("invalid request envelope");
  return v as Request;
}

function isReceipt(v: unknown): v is AdmissionReceipt {
  if (!fields(v, ["kind", "outcome", "consumedSequence", "stagedGuardianSequence"], ["postcondition"]) || (v.postcondition !== undefined && !["verified", "failed", "unverified"].includes(v.postcondition as string)) || (v.consumedSequence !== null && !safePositive(v.consumedSequence, 0x7fffffff)) || (v.stagedGuardianSequence !== null && !safePositive(v.stagedGuardianSequence))) return false;
  if (v.kind === "unknown") return v.outcome === "refused" && v.consumedSequence === null && v.stagedGuardianSequence === null;
  if (v.kind === "observation") return v.stagedGuardianSequence === null && (v.outcome === "refused" || (v.consumedSequence !== null && (v.outcome === "observed" || v.outcome === "truncated")));
  // A non-armed host lifecycle input (focus/wait/close/detach) legitimately carries a null
  // staged guardian sequence; ProtocolClient separately rejects a null staged sequence
  // whenever this input actually required a guardian arm (guardianArm present).
  return v.kind === "input" && (v.outcome === "refused" ? v.consumedSequence !== null || v.stagedGuardianSequence === null
    : v.consumedSequence !== null && (v.outcome === "uncertain" || (v.outcome === "delivered" || v.outcome === "no-input")));
}
export function decodeWorkerResponse(bytes: Buffer, request: Pick<Request, "id" | "owner" | "sessionId" | "operation">): Response {
  const v = json(bytes, "helper response");
  const fail = (): never => { throw new ProtocolError("invalid helper response envelope, identity or outcome"); };
  if (!fields(v, ["version", "id", "status", "code", "owner", "sessionId"], ["payload", "admission"]) || v.version !== NATIVE_PROTOCOL_VERSION || v.id !== request.id || v.owner !== request.owner || v.sessionId !== request.sessionId || !closedCode(v.code) || !["ok", "not-implemented", "denied", "error"].includes(v.status as string)) return fail();
  if (request.operation === "grant-admission") {
    if (!isReceipt(v.admission)) return fail();
    const outcome = v.admission.outcome;
    const expectedStatus = outcome === "uncertain" ? "error" : outcome === "refused" || outcome === "truncated" ? "denied" : "ok";
    if (v.status !== expectedStatus || ((outcome === "observed" || outcome === "truncated") ? !object(v.payload) : Object.hasOwn(v, "payload"))) return fail();
    if (outcome === "observed" && v.code !== "NATIVE_OBSERVATION_COMPLETED" && v.code !== "NATIVE_INPUT_FRAME_READY" || outcome === "truncated" && v.code !== "NATIVE_SNAPSHOT_TRUNCATED") return fail();
  } else {
    if (Object.hasOwn(v, "admission")) return fail();
    if (v.status === "ok") {
      if (request.operation === "handshake") {
        if (v.code !== "HANDSHAKE_OK" || !fields(v.payload, ["workerStartUtcTicks"]) || !nativeTicksString(v.payload.workerStartUtcTicks)) return fail();
      } else if (request.operation === "status") {
        if (v.code !== "ZERO_GRANT_SKELETON" || !fields(v.payload, ["grants", "supportedOperations"]) || v.payload.grants !== 0 || !Array.isArray(v.payload.supportedOperations) || v.payload.supportedOperations.length !== 0) return fail();
      } else if (!(request.operation === "grant-init" && v.code === "GRANT_CHANNEL_READY" || request.operation === "shutdown" && v.code === "SHUTDOWN") || Object.hasOwn(v, "payload")) return fail();
    } else if (Object.hasOwn(v, "payload")) return fail();
  }
  return v as Response;
}

export type ExactObservedTarget = Readonly<Rect & { frameId: string; windowHandle: string; dpiX: number; dpiY: number; capturedAtUtcTicks: string }>;
const rectKeys = ["x", "y", "width", "height"] as const;
const dpi = (v: unknown): v is number => safePositive(v, 960) && v >= 48;
function rectangle(v: Record<string, unknown>): boolean {
  return [v.x, v.y, v.width, v.height].every(Number.isSafeInteger) && Math.abs(v.x as number) <= 1_000_000 && Math.abs(v.y as number) <= 1_000_000 && safePositive(v.width, 100_000) && safePositive(v.height, 100_000);
}
const isRect = (v: unknown): v is Rect => fields(v, rectKeys) && rectangle(v);
const sameRect = (a: Rect, b: Rect) => a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
function monitor(v: unknown): v is { device: string; bounds: Rect; dpiX: number; dpiY: number } {
  return fields(v, ["device", "bounds", "dpiX", "dpiY"]) && text(v.device, 128) && isRect(v.bounds) && dpi(v.dpiX) && dpi(v.dpiY);
}
function targetShape(v: unknown): v is ExactObservedTarget {
  return fields(v, [...rectKeys, "frameId", "windowHandle", "dpiX", "dpiY", "capturedAtUtcTicks"]) && rectangle(v) && dpi(v.dpiX) && dpi(v.dpiY) && hex64(v.frameId) && nativeHandleString(v.windowHandle) && nativeTicksString(v.capturedAtUtcTicks);
}
export function decodeDiscovery(value: unknown, truncated: boolean, approved?: { processId: number; processStartUtcTicks: string; app: string }): { observation: unknown; target?: ExactObservedTarget } | undefined {
  if (!fields(value, truncated ? ["observation"] : ["observation", "target"])) return undefined;
  const s = value.observation;
  if (!fields(s, ["window", "nodes", "truncated"], truncated ? ["blockedReason"] : []) || s.truncated !== truncated || (truncated && !closedCode(s.blockedReason)) || !Array.isArray(s.nodes) || s.nodes.length > 256 || Buffer.byteLength(JSON.stringify(s), "utf8") > 256 * 1024) return undefined;
  const w = s.window;
  if (!fields(w, ["identity", "title", "visible", "minimized", "foreground", "cloaked", "bounds"], ["monitor"]) || w.title !== "[REDACTED]" || ![w.visible, w.minimized, w.foreground, w.cloaked].every(v => typeof v === "boolean") || !isRect(w.bounds) || (w.monitor !== undefined && !monitor(w.monitor))) return undefined;
  const id = w.identity;
  if (!fields(id, ["processId", "processStartUtcTicks", "windowHandle", "app"]) || !safePositive(id.processId, 0x7fffffff) || !nativeTicksString(id.processStartUtcTicks) || !nativeHandleString(id.windowHandle)) return undefined;
  const app = id.app;
  if (!fields(app, ["kind", "canonicalId", "verified"], ["executable", "packageFamily"]) || (app.kind !== "win32" && app.kind !== "packaged") || !text(app.canonicalId, 256) || typeof app.verified !== "boolean" || (app.executable !== undefined && !text(app.executable, 1024)) || (app.packageFamily !== undefined && !text(app.packageFamily, 128))) return undefined;
  if (approved && (id.processId !== approved.processId || id.processStartUtcTicks !== approved.processStartUtcTicks || app.canonicalId.toUpperCase() !== approved.app.toUpperCase())) return undefined;
  if (s.nodes.some(n => !fields(n, ["depth", "controlType", "name", "isPassword", "isOffscreen"], ["bounds"]) || !(n.depth === 0 || safePositive(n.depth, 12)) || !text(n.controlType, 512) || n.name !== "[REDACTED]" || typeof n.isPassword !== "boolean" || typeof n.isOffscreen !== "boolean" || (n.bounds !== undefined && !isRect(n.bounds)))) return undefined;
  if (truncated) return { observation: s }; // Incomplete snapshots have no usable frame identity.
  const t = value.target;
  if (!targetShape(t) || id.windowHandle !== t.windowHandle || !sameRect(w.bounds, t) || !monitor(w.monitor) || w.monitor.dpiX !== t.dpiX || w.monitor.dpiY !== t.dpiY) return undefined;
  return { observation: s, target: Object.freeze(t) };
}

export function decodeInputFrameProbe(value: unknown): { target: ExactObservedTarget; foreground: boolean } | undefined {
  if (!fields(value, ["target", "foreground"]) || typeof value.foreground !== "boolean" || !targetShape(value.target)) return undefined;
  return Object.freeze({ target: Object.freeze(value.target), foreground: value.foreground });
}

export function decodeCapture(value: unknown, target: Pick<ExactObservedTarget, keyof Rect | "dpiX" | "dpiY">) {
  if (!fields(value, ["frameId", "capturedAtUtcTicks", "bounds", "monitor", "width", "height", "mimeType", "bytes", "privacyMapVersion", "protectedRegions", "privacyCoverage"]) || !hex64(value.frameId) || !nativeTicksString(value.capturedAtUtcTicks) || value.mimeType !== "image/png" || value.privacyMapVersion !== 1 || value.privacyCoverage !== NATIVE_PRIVACY_COVERAGE || !isRect(value.bounds) || !sameRect(value.bounds, target) || !monitor(value.monitor) || value.monitor.dpiX !== target.dpiX || value.monitor.dpiY !== target.dpiY || value.width !== target.width || value.height !== target.height || !Array.isArray(value.protectedRegions) || value.protectedRegions.length > 256) return undefined;
  const bytes = value.bytes;
  if (typeof bytes !== "string" || bytes.length === 0 || bytes.length % 4 !== 0 || bytes.length > Math.ceil((8 * 1024 * 1024) / 3) * 4 || /[^A-Za-z0-9+/=]/u.test(bytes)) return undefined;
  const decoded = Buffer.from(bytes, "base64");
  if (decoded.toString("base64") !== bytes) return undefined;
  try { validateImageBounds(value.width, value.height, decoded.length); } catch { return undefined; }
  if (!value.protectedRegions.every(r => isRect(r) && r.x >= target.x && r.y >= target.y && r.x + r.width <= target.x + target.width && r.y + r.height <= target.y + target.height)) return undefined;
  const { x, y, width, height, dpiX, dpiY } = target;
  const bounds = Object.freeze({ x, y, width, height, dpiX, dpiY });
  return Object.freeze({ mimeType: value.mimeType, width, height, bytes, frameId: value.frameId, capturedAtUtcTicks: value.capturedAtUtcTicks, bounds, privacyCoverage: value.privacyCoverage,
    privacyMap: Object.freeze({ version: 1 as const, frameId: value.frameId, capturedAtUtcTicks: value.capturedAtUtcTicks, bounds, regions: Object.freeze(value.protectedRegions.map(r => Object.freeze(r as Rect))), coverage: "uia-only" as const, uncertainty: "non-hwnd-overlay-and-custom-canvas-coverage-unknown" as const }) });
}

export type GuardianIdentity = { version: typeof NATIVE_PROTOCOL_VERSION; owner: string; session: string; generation: number; ownerPid: number; ownerStartUtcTicks: string; workerPid: number; workerStartUtcTicks: string };
export type GuardianReply = { version: typeof NATIVE_PROTOCOL_VERSION; status: "ready" | "alive" | "armed" | "shielded" | "stopped" | "error"; code: string; owner: string; session: string; generation: number; tag?: string; held?: number; consumedSequence?: number; action?: string; frameId?: string; grantSequence?: number; payloadDigest?: string; guardianPid?: number; guardianStartUtcTicks?: string; ownerStartUtcTicks?: string; workerStartUtcTicks?: string };
export function decodeGuardianReply(bytes: Buffer, identity: GuardianIdentity): GuardianReply {
  const v = json(bytes, "guardian reply");
  // Each refusal is a closed, bounded code so a startup failure names the exact field
  // instead of collapsing into one generic identity mismatch.
  const fail = (code: string): never => { throw new ProtocolError(code); };
  const base = ["version", "status", "code", "owner", "session", "generation"];
  if (!object(v)) return fail("GUARDIAN_REPLY_MALFORMED");
  if (v.version !== NATIVE_PROTOCOL_VERSION) return fail("GUARDIAN_REPLY_VERSION_MISMATCH");
  if (v.owner !== identity.owner) return fail("GUARDIAN_REPLY_OWNER_MISMATCH");
  if (v.session !== identity.session) return fail("GUARDIAN_REPLY_SESSION_MISMATCH");
  if (v.generation !== identity.generation) return fail("GUARDIAN_REPLY_GENERATION_MISMATCH");
  if (!closedCode(v.code)) return fail("GUARDIAN_REPLY_CODE_INVALID");
  switch (v.status) {
    case "ready":
      if (!fields(v, [...base, "tag", "guardianPid", "guardianStartUtcTicks", "ownerStartUtcTicks", "workerStartUtcTicks"])) return fail("GUARDIAN_REPLY_FIELDS_MISMATCH");
      if (v.code !== "GUARDIAN_READY") return fail("GUARDIAN_REPLY_CODE_INVALID");
      if (!tag(v.tag)) return fail("GUARDIAN_REPLY_TAG_INVALID");
      if (!safePositive(v.guardianPid, 0x7fffffff)) return fail("GUARDIAN_REPLY_PID_INVALID");
      if (!nativeTicksString(v.guardianStartUtcTicks)) return fail("GUARDIAN_REPLY_GUARDIAN_START_INVALID");
      if (!nativeTicksString(v.ownerStartUtcTicks)) return fail("GUARDIAN_REPLY_OWNER_START_INVALID");
      if (v.workerStartUtcTicks !== identity.workerStartUtcTicks) return fail("GUARDIAN_REPLY_WORKER_START_MISMATCH");
      break;
    case "armed":
      if (!fields(v, [...base, "consumedSequence", "action", "frameId", "grantSequence", "payloadDigest"])) return fail("GUARDIAN_REPLY_FIELDS_MISMATCH");
      if (v.code !== "INPUT_ARMED" || !safePositive(v.consumedSequence) || !text(v.action, 32) || !text(v.frameId, 256) || !safePositive(v.grantSequence, 0x7fffffff) || !hex64(v.payloadDigest)) return fail("GUARDIAN_REPLY_ARMED_INVALID");
      break;
    case "stopped":
      if (!fields(v, [...base, "held"])) return fail("GUARDIAN_REPLY_FIELDS_MISMATCH");
      if (v.held !== 0 && !safePositive(v.held, 16)) return fail("GUARDIAN_REPLY_HELD_INVALID");
      break;
    case "shielded":
      if (!fields(v, base)) return fail("GUARDIAN_REPLY_FIELDS_MISMATCH");
      if (!["SHIELD_ARMED", "SHIELD_DISARMED"].includes(v.code as string)) return fail("GUARDIAN_REPLY_CODE_INVALID");
      break;
    case "alive":
    case "error":
      if (!fields(v, base)) return fail("GUARDIAN_REPLY_FIELDS_MISMATCH");
      if (v.status === "alive" && v.code !== "GUARDIAN_HEARTBEAT") return fail("GUARDIAN_REPLY_CODE_INVALID");
      break;
    default: return fail("GUARDIAN_REPLY_STATUS_INVALID");
  }
  return v as GuardianReply;
}
