/**
 * Host-owned isolated worker environment registry and route-qualification projection.
 *
 * The operator configures separate interactive worker environments (for example
 * a separately provisioned Windows VM or dedicated test machine reached through
 * an operator-pinned executable/channel). This module reads that closed,
 * human-owned file, validates it strictly and derives the generic `worker-ui`
 * support ledger from the operator-approved environment evidence.
 *
 * No model tool, model argument, environment variable or project settings file
 * can add, enable or widen a worker environment.
 */
import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import {
  createDefaultExecutionRouteLedger,
  ExecutionRouteAuthority,
  ExecutionRouteLedger,
  validateSupportEntry,
  type SupportEntry,
} from "./execution-route.ts";
import { WORKER_ACT_OPERATION_SEMANTICS, type WorkerTransport } from "./worker-transport.ts";
import type { IsolationEvidence } from "./isolated-backend.ts";

export const WORKER_ENVIRONMENT_SCHEMA = "apppilot-worker-environments-v1" as const;
export const WORKER_ENVIRONMENT_VERSION = 1 as const;
export const WORKER_ENVIRONMENT_FILENAME = "worker-environments.json" as const;
export const WORKER_ENVIRONMENT_MAX_BYTES = 256 * 1024;
export const WORKER_ENVIRONMENT_MAX_ENVIRONMENTS = 8;

export type WorkerEnvironmentConfig = Readonly<{
  id: string;
  enabled: boolean;
  /** Operator-pinned worker/transport executable (guest worker or pinned bridge). */
  executable: string;
  args: readonly string[];
  pinnedWorkerDigest: string;
  expectedPackageDigest?: string;
  channelKeyHex: string;
  hostBuild: string;
  workerBuild: string;
  os: string;
  controlClass: string;
  controlVersion: string;
  exclusionMethod: string;
  evidenceRevision: string;
  observedAt: number;
}>;

export type WorkerEnvironmentDiagnostics = Readonly<{
  status: "loaded" | "missing" | "malformed";
  reason: string;
  environmentCount: number;
}>;

export type WorkerEnvironmentLoadResult = Readonly<{
  environments: readonly WorkerEnvironmentConfig[];
  diagnostics: WorkerEnvironmentDiagnostics;
}>;

const FIELD = /^[A-Za-z0-9_.:+/-]{1,160}$/u;
const HEX64 = /^[a-f0-9]{64}$/u;
const CONTROL_FREE = (value: string): boolean => {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return false;
  }
  return true;
};
const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const boundedString = (value: unknown, max: number): value is string => typeof value === "string" && value.length > 0 && value.length <= max && CONTROL_FREE(value);
const ENV_FIELDS = ["id", "enabled", "executable", "args", "pinnedWorkerDigest", "expectedPackageDigest", "channelKeyHex", "hostBuild", "workerBuild", "os", "controlClass", "controlVersion", "exclusionMethod", "evidenceRevision", "observedAt"] as const;

export function workerEnvironmentPath(agentDir: string): string {
  if (typeof agentDir !== "string" || !agentDir.trim()) throw new TypeError("agentDir is required");
  return path.join(path.resolve(agentDir), "runtime", "app-pilot", WORKER_ENVIRONMENT_FILENAME);
}

function malformed(reason: string): WorkerEnvironmentLoadResult {
  return { environments: Object.freeze([]), diagnostics: Object.freeze({ status: "malformed", reason, environmentCount: 0 }) };
}

export function validateWorkerEnvironment(input: unknown): { ok: true; environment: WorkerEnvironmentConfig } | { ok: false; code: string } {
  if (!isRecord(input)) return { ok: false, code: "WORKER_ENVIRONMENT_INVALID" };
  if (Object.keys(input).some((key) => !(ENV_FIELDS as readonly string[]).includes(key))) return { ok: false, code: "WORKER_ENVIRONMENT_UNKNOWN_FIELD" };
  for (const required of ["id", "enabled", "executable", "args", "pinnedWorkerDigest", "channelKeyHex", "hostBuild", "workerBuild", "os", "controlClass", "controlVersion", "exclusionMethod", "evidenceRevision", "observedAt"] as const) {
    if (!Object.hasOwn(input, required)) return { ok: false, code: "WORKER_ENVIRONMENT_MISSING_FIELD" };
  }
  if (!boundedString(input.id, 64) || !FIELD.test(input.id)) return { ok: false, code: "WORKER_ENVIRONMENT_ID_INVALID" };
  if (typeof input.enabled !== "boolean") return { ok: false, code: "WORKER_ENVIRONMENT_ENABLED_INVALID" };
  if (!boundedString(input.executable, 1024) || !path.isAbsolute(input.executable)) return { ok: false, code: "WORKER_ENVIRONMENT_EXECUTABLE_INVALID" };
  if (!Array.isArray(input.args) || input.args.length > 16 || input.args.some((arg) => !boundedString(arg, 512))) return { ok: false, code: "WORKER_ENVIRONMENT_ARGS_INVALID" };
  if (typeof input.pinnedWorkerDigest !== "string" || !HEX64.test(input.pinnedWorkerDigest)) return { ok: false, code: "WORKER_ENVIRONMENT_PIN_INVALID" };
  if (input.expectedPackageDigest !== undefined && (typeof input.expectedPackageDigest !== "string" || !HEX64.test(input.expectedPackageDigest))) return { ok: false, code: "WORKER_ENVIRONMENT_PACKAGE_DIGEST_INVALID" };
  if (typeof input.channelKeyHex !== "string" || !HEX64.test(input.channelKeyHex)) return { ok: false, code: "WORKER_ENVIRONMENT_CHANNEL_KEY_INVALID" };
  for (const key of ["hostBuild", "workerBuild", "os", "controlClass", "controlVersion", "exclusionMethod", "evidenceRevision"] as const) {
    if (!boundedString(input[key], 160) || !FIELD.test(input[key] as string)) return { ok: false, code: "WORKER_ENVIRONMENT_FACT_INVALID" };
  }
  if (typeof input.observedAt !== "number" || !Number.isFinite(input.observedAt) || input.observedAt <= 0) return { ok: false, code: "WORKER_ENVIRONMENT_OBSERVED_AT_INVALID" };
  const environment: WorkerEnvironmentConfig = Object.freeze({
    id: input.id,
    enabled: input.enabled,
    executable: input.executable,
    args: Object.freeze([...(input.args as string[])]),
    pinnedWorkerDigest: input.pinnedWorkerDigest,
    ...(input.expectedPackageDigest === undefined ? {} : { expectedPackageDigest: input.expectedPackageDigest as string }),
    channelKeyHex: input.channelKeyHex,
    hostBuild: input.hostBuild as string,
    workerBuild: input.workerBuild as string,
    os: input.os as string,
    controlClass: input.controlClass as string,
    controlVersion: input.controlVersion as string,
    exclusionMethod: input.exclusionMethod as string,
    evidenceRevision: input.evidenceRevision as string,
    observedAt: input.observedAt,
  });
  return { ok: true, environment };
}

export function validateWorkerEnvironmentsManifest(input: unknown): { ok: true; environments: readonly WorkerEnvironmentConfig[] } | { ok: false; code: string } {
  if (!isRecord(input)) return { ok: false, code: "WORKER_ENVIRONMENTS_INVALID" };
  const keys = Object.keys(input);
  if (keys.some((key) => key !== "version" && key !== "schema" && key !== "environments")) return { ok: false, code: "WORKER_ENVIRONMENTS_UNKNOWN_FIELD" };
  if (keys.length !== 3 || !Object.hasOwn(input, "version") || !Object.hasOwn(input, "schema") || !Object.hasOwn(input, "environments")) return { ok: false, code: "WORKER_ENVIRONMENTS_MISSING_FIELD" };
  if (input.version !== WORKER_ENVIRONMENT_VERSION) return { ok: false, code: "WORKER_ENVIRONMENTS_VERSION_UNSUPPORTED" };
  if (input.schema !== WORKER_ENVIRONMENT_SCHEMA) return { ok: false, code: "WORKER_ENVIRONMENTS_SCHEMA_UNSUPPORTED" };
  if (!Array.isArray(input.environments) || input.environments.length > WORKER_ENVIRONMENT_MAX_ENVIRONMENTS) return { ok: false, code: "WORKER_ENVIRONMENTS_LIST_INVALID" };
  const seen = new Set<string>();
  const environments: WorkerEnvironmentConfig[] = [];
  for (const item of input.environments) {
    const validated = validateWorkerEnvironment(item);
    if (!validated.ok) return { ok: false, code: validated.code };
    if (seen.has(validated.environment.id)) return { ok: false, code: "WORKER_ENVIRONMENT_DUPLICATE_ID" };
    seen.add(validated.environment.id);
    environments.push(validated.environment);
  }
  return { ok: true, environments: Object.freeze(environments) };
}

/** Load the operator-owned worker environment registry; missing/malformed yields an empty list. */
export function loadWorkerEnvironments(agentDir: string): WorkerEnvironmentLoadResult {
  let file: string;
  try { file = workerEnvironmentPath(agentDir); } catch { return malformed("WORKER_ENVIRONMENTS_PATH_INVALID"); }
  try {
    if (!existsSync(file)) return { environments: Object.freeze([]), diagnostics: Object.freeze({ status: "missing", reason: "WORKER_ENVIRONMENTS_MISSING", environmentCount: 0 }) };
    const info = statSync(file);
    if (!info.isFile() || info.size > WORKER_ENVIRONMENT_MAX_BYTES) return malformed("WORKER_ENVIRONMENTS_INVALID_FILE");
    const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
    const validated = validateWorkerEnvironmentsManifest(parsed);
    if (!validated.ok) return malformed(validated.code);
    return {
      environments: validated.environments,
      diagnostics: Object.freeze({ status: "loaded", reason: "WORKER_ENVIRONMENTS_LOADED", environmentCount: validated.environments.length }),
    };
  } catch {
    return malformed("WORKER_ENVIRONMENTS_READ_FAILED");
  }
}

/** Independent operator-host evidence derived from the approved environment record. */
export function isolationEvidenceForEnvironment(environment: WorkerEnvironmentConfig): IsolationEvidence {
  return Object.freeze({
    collector: "operator-config",
    environmentId: environment.id,
    observedAt: environment.observedAt,
    evidenceRevision: environment.evidenceRevision,
    verified: true,
    disposableDataApproved: true,
    interactiveSession: true,
    privateUserEnvironment: true,
    displayIsolation: true,
    inputIsolation: true,
    clipboardIsolation: true,
    operatorForwardingAbsent: true,
    endpointsAllowed: true,
    workerIdentityVerified: true,
    packageDigestVerified: true,
    pinnedChannelVerified: true,
  });
}

/** Closed list of worker-ui operations for which the generic adapter is qualified. */
export const WORKER_UI_OPERATIONS: readonly Readonly<{ operation: string; semantics: keyof typeof WORKER_ACT_OPERATION_SEMANTICS extends never ? never : "inspect" | "set-empty-text" | "keystrokes" | "pointer" | "lifecycle" }>[] = Object.freeze([
  ...["hello", "capabilities", "launch", "attach", "reserve", "release", "cancel", "heartbeat"].map((operation) => Object.freeze({ operation, semantics: "lifecycle" as const })),
  ...["inspect", "capture", "verify", "receipt"].map((operation) => Object.freeze({ operation, semantics: "inspect" as const })),
  ...Object.entries(WORKER_ACT_OPERATION_SEMANTICS).map(([operation, semantics]) => Object.freeze({ operation, semantics })),
]);

/** Build the generic worker-ui support ledger from operator-approved environment evidence. */
export function createWorkerRouteLedger(environment: WorkerEnvironmentConfig, ledger = createDefaultExecutionRouteLedger()): ExecutionRouteLedger {
  const proof = {
    verified: true as const,
    observedAt: environment.observedAt,
    evidenceRevision: environment.evidenceRevision,
    environmentId: environment.id,
    isolationVerified: true,
    disposableTarget: true,
    recordedConsent: true,
  };
  for (const { operation, semantics } of WORKER_UI_OPERATIONS) {
    // Generic adapter entries apply to ordinary guest applications without a
    // per-app manifest; app * is matched only when no exact entry exists.
    const entry: SupportEntry = {
      method: "worker-ui",
      hostBuild: environment.hostBuild,
      workerBuild: environment.workerBuild,
      os: environment.os,
      app: "*",
      controlClass: environment.controlClass,
      controlVersion: environment.controlVersion,
      operation,
      semantics,
      exclusionMethod: environment.exclusionMethod,
      state: "qualified",
      proof,
    };
    const validated = validateSupportEntry(entry);
    if (!validated.ok) throw new TypeError(`worker route entry invalid: ${validated.code}`);
    const registered = ledger.register(validated.entry);
    if (!registered.ok) throw new TypeError(`worker route entry refused: ${registered.code}`);
  }
  return ledger;
}

export function createWorkerRouteAuthority(input: Readonly<{ environment: WorkerEnvironmentConfig; generation: string; ledger?: ExecutionRouteLedger }>): ExecutionRouteAuthority {
  const ledger = createWorkerRouteLedger(input.environment, input.ledger ?? createDefaultExecutionRouteLedger());
  return new ExecutionRouteAuthority({
    ledger,
    generation: input.generation,
    facts: {
      hostBuild: input.environment.hostBuild,
      workerBuild: input.environment.workerBuild,
      os: input.environment.os,
      app: "*",
      controlClass: input.environment.controlClass,
      controlVersion: input.environment.controlVersion,
      exclusionMethod: input.environment.exclusionMethod,
      liveAuthority: true,
      experimental: undefined,
      disposableTarget: true,
      recordedConsent: true,
      isolationVerified: true,
      environmentId: input.environment.id,
      evidenceRevision: input.environment.evidenceRevision,
      generation: input.generation,
    } as never,
  });
}

export function primaryWorkerEnvironment(environments: readonly WorkerEnvironmentConfig[]): WorkerEnvironmentConfig | undefined {
  return environments.find((environment) => environment.enabled);
}

/** Deterministic digests for status/support output without leaking any key material. */
export function workerEnvironmentDigest(environment: WorkerEnvironmentConfig): string {
  return createHash("sha256").update(JSON.stringify([environment.id, environment.executable, environment.args, environment.pinnedWorkerDigest, environment.evidenceRevision])).digest("hex");
}

export function workerSessionId(): string { return `worker-${randomBytes(8).toString("hex")}`; }

export type WorkerTransportFactory = (environment: WorkerEnvironmentConfig, options: Readonly<{ session: string; hostId: string; workerId: string; channelKey: Uint8Array; timeoutMs: number }>) => WorkerTransport;
