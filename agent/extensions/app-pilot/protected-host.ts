/**
 * Deployment-owned AppPilot protected host composition.
 *
 * The Workflow protected lane loads exactly one deployment file,
 * `<packageRoot>/protected-host.cjs`, and calls
 * `createProtectedAppPilotHostComposition(input)` with only the row-6
 * selection, the target workspace metadata, the pinned model and the ordinary
 * host confirmation port. The composition lives with the protected AppPilot
 * package, not in Workflow, and it is the only place that may turn a
 * deployment-owned target binding and credential file into live host ports.
 *
 * Boundaries:
 *   - the package root is the loader's own directory. The helper path is the
 *     packaged `native/artifacts/win-x64/AppPilot.Helper.exe`, never a
 *     discovered/PATH/shell/download path;
 *   - the target comes only from `<protectedDeployment>/target-binding.json`,
 *     written outside the read-only package root by the provisioner. The
 *     composition re-probes the live identity through `target-identity.ts` and
 *     refuses a missing, stale, expired or mismatched binding. It never
 *     invents a target from the selection (which intentionally carries no
 *     target path/PID);
 *   - the task-scoped credential comes only from
 *     `<protectedDeployment>/credentials.json`, which must be a read-only
 *     regular file outside the read-only package root, the workspace and any
 *     git work tree. The selection's opaque `auth.ref` must index the exact
 *     provider key. There is no env/ambient fallback and the key is never
 *     written to evidence, logs, docs or the repo;
 *   - `proposeScope` is app-scope only: appId/executable/process
 *     lifetime/data/origins/operations/capturePolicy/lifetimeMs. The real
 *     AppPilot runtime enriches it with task/session/environment/provider/model
 *     and the real consent parser validates it;
 *   - the source module is the real AppPilot runtime/ledger/terms/parser, not
 *     a fake backend. `index.ts` is never imported.
 *
 * Construction performs only the bounded package/binding reads and one live
 * identity probe. It starts no helper, captures nothing, takes no grant and
 * writes no file.
 */
import { createHash } from "node:crypto";
import { accessSync, constants, lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { APP_PILOT_CONTRACT_VERSION } from "./contracts.ts";
import { APP_PILOT_EVIDENCE_TERMS } from "./evidence-store.ts";
import { discoverTrustedAppPilotAdapter, parseConsentProposal } from "./runtime.ts";
import { ScreenshotProvenanceLedger } from "./screenshot-provenance.ts";
import { capturePolicyFromIdentity, resolveTargetIdentity, targetAppId, type TargetIdentity, type TargetIdentityProbe } from "./target-identity.ts";
import type { HumanCapturePolicy } from "./consent.ts";
import { windowsNativeHelperPath } from "./windows-backend.ts";

export const PROTECTED_HOST_COMPOSITION_VERSION = 1 as const;
export const PROTECTED_HOST_TARGET_BINDING_FILE = "target-binding.json";
export const PROTECTED_HOST_CREDENTIALS_FILE = "credentials.json";
export const PROTECTED_HOST_SOURCE_LABEL = "protected-app-pilot";
/** Same bound the Workflow seam enforces on the deployed composition file. */
export const PROTECTED_HOST_MAX_FILE_BYTES = 64 * 1024;

export type ProtectedHostRefusalCode =
  | "PROTECTED_HOST_INPUT_INVALID"
  | "PROTECTED_HOST_SELECTION_INVALID"
  | "PROTECTED_HOST_DEPLOYMENT_INVALID"
  | "PROTECTED_HOST_PACKAGE_INVALID"
  | "PROTECTED_HOST_BINDING_MISSING"
  | "PROTECTED_HOST_BINDING_INVALID"
  | "PROTECTED_HOST_TARGET_IDENTITY_INVALID"
  | "PROTECTED_HOST_BINDING_EXPIRED"
  | "PROTECTED_HOST_TARGET_MISMATCH"
  | "PROTECTED_HOST_CREDENTIAL_MISSING"
  | "PROTECTED_HOST_CREDENTIAL_INVALID"
  | "PROTECTED_HOST_CREDENTIAL_ACL_UNVERIFIED"
  | "PROTECTED_HOST_CREDENTIAL_PROVIDER_MISMATCH";

export class ProtectedHostCompositionError extends Error {
  readonly code: ProtectedHostRefusalCode;
  constructor(code: ProtectedHostRefusalCode, message: string) {
    super(`${code}: ${message}`);
    this.code = code;
    this.name = "ProtectedHostCompositionError";
  }
}

const fail = (code: ProtectedHostRefusalCode, message: string): never => {
  throw new ProtectedHostCompositionError(code, message);
};

/** The row-6 selection fields this composition reads. It carries no target/PID. */
export interface ProtectedHostSelection {
  readonly deploymentId: string;
  readonly generation: number;
  readonly packageName: string;
  readonly packageRoot: string;
  readonly entry: string;
  readonly resourceRoot: string;
  readonly role: "product-user";
  readonly model: Readonly<{ provider: string; id: string; thinking?: string }>;
  readonly auth: Readonly<{ provider: string; ref: string }>;
  readonly policy: Readonly<{ revision: number; maxActions: number }>;
}

/** The exact row-6 composition input. No target, credential or fake backend. */
export interface ProtectedHostCompositionInput {
  readonly selection: ProtectedHostSelection;
  readonly workspace: Readonly<{ id: string; root: string }>;
  readonly model: Readonly<{ provider: string; id: string; thinking?: string }>;
  readonly confirm: (prompt: unknown) => Promise<boolean>;
}

export type ProtectedHostFrame = Readonly<{
  cwd: string;
  branchId: string | null;
  runtimeEpoch: string | number;
  environmentId: string;
  candidateIdentity: string;
}>;

export type ProtectedHostAppBinding = Readonly<{
  appId: string;
  executable: string;
  processId: number;
  processStartTime: string;
  environmentId: string;
  candidateIdentity: string;
  data: readonly string[];
  origins: readonly string[];
  operations: readonly string[];
  capturePolicy?: HumanCapturePolicy;
  lifetimeMs?: number;
}>;

export type ProtectedHostPorts = Readonly<{
  source: Readonly<{ kind: "trusted-host-bundle"; label: string; module: Readonly<Record<string, unknown>> }>;
  helperPath: string;
  appVersion: string;
  app: ProtectedHostAppBinding;
  currentFrame: () => ProtectedHostFrame | undefined;
  enabled: () => boolean;
  capabilityPolicy: (request: unknown) => boolean;
  proposeScope: (binding: Readonly<{ app: ProtectedHostAppBinding; identity: unknown; model: Readonly<{ provider: string; id: string }>; sessionId: string }>) => Promise<Record<string, unknown>>;
  confirm: (prompt: unknown) => Promise<boolean>;
  provenance: ScreenshotProvenanceLedger;
  readProviderDestination: (event: unknown, context: unknown) => Readonly<{ provider: string; model: string; sessionId: string }> | undefined;
  maxActions: number;
}>;

/** Structural credential-store seam; the real store is `InMemoryCredentialStore`. */
export type ProtectedHostCredentialStore = Readonly<{
  // `any` here keeps the public port assignable to the SDK store without
  // importing the SDK or widening credential metadata into this module.
  modify(providerId: string, fn: (current: any) => Promise<any>): Promise<any>;
}>;

export type ProtectedHostCredentialPort = Readonly<{
  seed(store: ProtectedHostCredentialStore, input: Readonly<{ provider: string; authRef: string; generation: number }>): Promise<void>;
}>;

export type ProtectedHostComposition = Readonly<{
  host: ProtectedHostPorts;
  credentials: ProtectedHostCredentialPort;
}>;

export type ProtectedHostCompositionFactory = (input: ProtectedHostCompositionInput) => ProtectedHostComposition | Promise<ProtectedHostComposition>;

type Bounds = Readonly<{ x: number; y: number; width: number; height: number; dpiX: number; dpiY: number }>;
type TargetBinding = Readonly<{
  version: typeof PROTECTED_HOST_COMPOSITION_VERSION;
  deploymentId: string;
  generation: number;
  provisionedAt: number;
  expiresAt: number;
  target: Readonly<{
    executable: string;
    processId: number;
    processStartTime: string;
    executableSha256: string;
    windowHandle: string;
    bounds: Bounds;
  }>;
  policy: Readonly<{
    data: readonly string[];
    origins: readonly string[];
    operations: readonly string[];
    capturePolicy?: HumanCapturePolicy;
    lifetimeMs: number;
  }>;
}>;

const MAX_ID = 128;
const MAX_PATH = 4_096;
const MAX_LIST = 64;
const MAX_KEY_BYTES = 8 * 1024;
const MAX_PACKAGE_BYTES = 64 * 1024;
const MAX_BINDING_LIFETIME_MS = 24 * 60 * 60 * 1000;
const MAX_CONSENT_LIFETIME_MS = 60 * 60 * 1000;
const DECIMAL = /^(0|[1-9][0-9]{0,19})$/u;
const SHA256 = /^[a-f0-9]{64}$/u;
const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u;
/** Operations the composition may approve without a second exact-action prompt. */
const APPROVED_OPERATIONS = new Set([
  "observe", "capture", "focus", "move", "click", "doubleClick", "rightClick",
  "drag", "scroll", "type", "chord", "wait", "close", "detach",
]);

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const boundedText = (value: unknown, max: number): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= max && !/[\u0000-\u001f\u007f]/u.test(value);
const safeInt = (value: unknown, min: number, max: number): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;
const samePath = (a: string, b: string): boolean => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
const inside = (root: string, candidate: string): boolean => {
  const relative = path.relative(root, candidate);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
};
const exactKeys = (value: Record<string, unknown>, keys: readonly string[]): boolean =>
  Object.keys(value).sort().join("\u0000") === [...keys].sort().join("\u0000");

function readBoundedFile(file: string, maxBytes: number): string {
  const stat = statSync(file);
  if (!stat.isFile()) fail("PROTECTED_HOST_BINDING_INVALID", `${path.basename(file)} must be a regular file`);
  if (stat.size < 1 || stat.size > maxBytes) fail("PROTECTED_HOST_BINDING_INVALID", `${path.basename(file)} is outside the bounded size`);
  return readFileSync(file, "utf8");
}

function packageVersion(packageRoot: string): string {
  const manifestPath = path.join(packageRoot, "package.json");
  let raw: unknown;
  try { raw = JSON.parse(readBoundedFile(manifestPath, MAX_PACKAGE_BYTES)); }
  catch (error) {
    if (error instanceof ProtectedHostCompositionError) throw error;
    return fail("PROTECTED_HOST_PACKAGE_INVALID", "the protected package manifest is missing or unreadable");
  }
  if (!isRecord(raw) || raw.name !== "@dieulc/app-pilot" || typeof raw.version !== "string" || !SEMVER.test(raw.version)) {
    return fail("PROTECTED_HOST_PACKAGE_INVALID", "the protected package manifest must name @dieulc/app-pilot with a semver version");
  }
  return raw.version;
}

/**
 * Read-only deployment root: the parent of both the pinned package root and the
 * provisioned empty resource root. It is outside the read-only package root by
 * construction and must stay outside the workspace, the agent profile and any
 * git work tree.
 */
function deploymentRoot(selection: ProtectedHostSelection, workspaceRoot: string): string {
  if (!boundedText(selection.packageRoot, MAX_PATH) || !path.isAbsolute(selection.packageRoot)
    || !boundedText(selection.resourceRoot, MAX_PATH) || !path.isAbsolute(selection.resourceRoot)) {
    return fail("PROTECTED_HOST_SELECTION_INVALID", "the protected selection must carry canonical absolute package/resource roots");
  }
  const packageRoot = path.resolve(selection.packageRoot);
  const resourceRoot = path.resolve(selection.resourceRoot);
  if (path.dirname(packageRoot) !== path.dirname(resourceRoot)) {
    return fail("PROTECTED_HOST_DEPLOYMENT_INVALID", "packageRoot and resourceRoot must share one deployment root");
  }
  const root = path.dirname(packageRoot);
  const canonical = (candidate: string): string => {
    try { return realpathSync(candidate); } catch { return fail("PROTECTED_HOST_DEPLOYMENT_INVALID", "the protected deployment root does not resolve"); }
  };
  const realRoot = canonical(root);
  const realPackage = canonical(packageRoot);
  if (!inside(realRoot, realPackage) || samePath(realRoot, realPackage)) {
    return fail("PROTECTED_HOST_DEPLOYMENT_INVALID", "the package root must live directly inside the protected deployment root");
  }
  if (inside(path.resolve(workspaceRoot), realRoot)) {
    return fail("PROTECTED_HOST_DEPLOYMENT_INVALID", "the protected deployment must not live inside the target workspace");
  }
  const agentProfile = path.join(os.homedir(), ".pi");
  if (inside(path.resolve(agentProfile), realRoot)) {
    return fail("PROTECTED_HOST_DEPLOYMENT_INVALID", "the protected deployment must not live inside the agent profile");
  }
  for (let current = realRoot, depth = 0; depth < 32; depth += 1) {
    try {
      const marker = path.join(current, ".git");
      const info = lstatSync(marker);
      if (info.isDirectory() || info.isFile()) {
        return fail("PROTECTED_HOST_DEPLOYMENT_INVALID", "the protected deployment must not live inside a git work tree");
      }
    } catch { /* no marker at this level */ }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return realRoot;
}

function asBounds(value: unknown): Bounds | undefined {
  if (!isRecord(value) || !exactKeys(value, ["x", "y", "width", "height", "dpiX", "dpiY"])) return undefined;
  if (!safeInt(value.x, -1_000_000, 1_000_000) || !safeInt(value.y, -1_000_000, 1_000_000)
    || !safeInt(value.width, 1, 100_000) || !safeInt(value.height, 1, 100_000)
    || !safeInt(value.dpiX, 48, 960) || !safeInt(value.dpiY, 48, 960)) return undefined;
  return Object.freeze({ x: value.x, y: value.y, width: value.width, height: value.height, dpiX: value.dpiX, dpiY: value.dpiY });
}

function asCapturePolicy(value: unknown): HumanCapturePolicy | undefined {
  if (!isRecord(value) || !exactKeys(value, ["windowHandle", "bounds", "regions", "coverage"])) return undefined;
  if (value.coverage !== "human-defined-app-regions" || typeof value.windowHandle !== "string" || !/^[1-9][0-9]{0,19}$/u.test(value.windowHandle)) return undefined;
  const bounds = asBounds(value.bounds);
  if (!bounds || !Array.isArray(value.regions) || value.regions.length < 1 || value.regions.length > MAX_LIST) return undefined;
  const regions: { x: number; y: number; width: number; height: number }[] = [];
  for (const region of value.regions) {
    if (!isRecord(region) || !exactKeys(region, ["x", "y", "width", "height"])) return undefined;
    if (!safeInt(region.x, -1_000_000, 1_000_000) || !safeInt(region.y, -1_000_000, 1_000_000)
      || !safeInt(region.width, 1, 100_000) || !safeInt(region.height, 1, 100_000)) return undefined;
    if (region.x < bounds.x || region.y < bounds.y
      || region.x + region.width > bounds.x + bounds.width
      || region.y + region.height > bounds.y + bounds.height) return undefined;
    regions.push(Object.freeze({ x: region.x, y: region.y, width: region.width, height: region.height }));
  }
  return Object.freeze({ windowHandle: value.windowHandle, bounds, regions: Object.freeze(regions), coverage: "human-defined-app-regions" });
}

function asStringList(value: unknown, max: number, maxItem = 512): readonly string[] | undefined {
  if (!Array.isArray(value) || value.length > max) return undefined;
  const seen = new Set<string>();
  const list: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || item.length < 1 || item.length > maxItem || /[\u0000-\u001f\u007f]/u.test(item)) return undefined;
    if (seen.has(item)) return undefined;
    seen.add(item);
    list.push(item);
  }
  return Object.freeze(list);
}

function asOrigins(value: unknown): readonly string[] | undefined {
  const list = asStringList(value, 16, 2_048);
  if (!list) return undefined;
  for (const origin of list) {
    try {
      const parsed = new URL(origin);
      if ((parsed.protocol !== "https:" && parsed.protocol !== "http:") || parsed.origin !== origin || parsed.username || parsed.password) return undefined;
    } catch { return undefined; }
  }
  return list;
}

function asOperations(value: unknown): readonly string[] | undefined {
  const list = asStringList(value, 32, 32);
  if (!list || list.length < 1) return undefined;
  for (const operation of list) if (!APPROVED_OPERATIONS.has(operation)) return undefined;
  return list;
}

function readTargetBinding(file: string, selection: ProtectedHostSelection, now: number): TargetBinding {
  let raw: unknown;
  try { raw = JSON.parse(readBoundedFile(file, PROTECTED_HOST_MAX_FILE_BYTES)); }
  catch (error) {
    if (error instanceof ProtectedHostCompositionError) throw error;
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return fail("PROTECTED_HOST_BINDING_MISSING", "the protected target binding is absent; provision one first");
    return fail("PROTECTED_HOST_BINDING_INVALID", "the protected target binding is unreadable or invalid JSON");
  }
  if (!isRecord(raw) || !exactKeys(raw, ["version", "deploymentId", "generation", "provisionedAt", "expiresAt", "target", "policy"])) {
    return fail("PROTECTED_HOST_BINDING_INVALID", "the protected target binding has missing or unknown fields");
  }
  if (raw.version !== PROTECTED_HOST_COMPOSITION_VERSION) return fail("PROTECTED_HOST_BINDING_INVALID", "the protected target binding version is unsupported");
  if (raw.deploymentId !== selection.deploymentId || raw.generation !== selection.generation) {
    return fail("PROTECTED_HOST_BINDING_INVALID", "the protected target binding does not match the pinned selection generation");
  }
  if (!safeInt(raw.provisionedAt, 1, Number.MAX_SAFE_INTEGER) || !safeInt(raw.expiresAt, 1, Number.MAX_SAFE_INTEGER)
    || raw.expiresAt <= raw.provisionedAt || raw.expiresAt - raw.provisionedAt > MAX_BINDING_LIFETIME_MS) {
    return fail("PROTECTED_HOST_BINDING_INVALID", "the protected target binding lifetime is invalid");
  }
  if (now >= raw.expiresAt) return fail("PROTECTED_HOST_BINDING_EXPIRED", "the protected target binding expired; re-provision it for this target lifetime");
  const target = raw.target;
  if (!isRecord(target) || !exactKeys(target, ["executable", "processId", "processStartTime", "executableSha256", "windowHandle", "bounds"])) {
    return fail("PROTECTED_HOST_BINDING_INVALID", "the protected target binding must carry one exact target identity");
  }
  if (!boundedText(target.executable, MAX_PATH) || !path.isAbsolute(target.executable)
    || !safeInt(target.processId, 1, 0x7fffffff)
    || typeof target.processStartTime !== "string" || !DECIMAL.test(target.processStartTime) || BigInt(target.processStartTime) <= 0n
    || typeof target.executableSha256 !== "string" || !SHA256.test(target.executableSha256)
    || typeof target.windowHandle !== "string" || !/^[1-9][0-9]{0,19}$/u.test(target.windowHandle)) {
    return fail("PROTECTED_HOST_BINDING_INVALID", "the protected target binding identity is invalid");
  }
  const bounds = asBounds(target.bounds);
  if (!bounds) return fail("PROTECTED_HOST_BINDING_INVALID", "the protected target binding bounds/DPI are invalid");
  const policy = raw.policy;
  if (!isRecord(policy)) return fail("PROTECTED_HOST_BINDING_INVALID", "the protected target policy has missing or unknown fields");
  const policyKeys = ["data", "origins", "operations", "lifetimeMs", ...(Object.hasOwn(policy, "capturePolicy") ? ["capturePolicy"] : [])];
  if (!exactKeys(policy, policyKeys)) return fail("PROTECTED_HOST_BINDING_INVALID", "the protected target policy has missing or unknown fields");
  const data = asStringList(policy.data, 16, MAX_ID);
  if (!data || data.length < 1) return fail("PROTECTED_HOST_BINDING_INVALID", "the protected target policy requires 1..16 approved data classes");
  const origins = asOrigins(policy.origins);
  if (!origins) return fail("PROTECTED_HOST_BINDING_INVALID", "the protected target policy origins must be exact http(s) origins");
  const operations = asOperations(policy.operations);
  if (!operations) return fail("PROTECTED_HOST_BINDING_INVALID", "the protected target policy operations name an unsupported or exact-action operation");
  if (!safeInt(policy.lifetimeMs, 1_000, MAX_CONSENT_LIFETIME_MS)) {
    return fail("PROTECTED_HOST_BINDING_INVALID", "the protected target consent lifetime must be 1000..3600000 ms");
  }
  if (policy.capturePolicy !== undefined) {
    if (!asCapturePolicy(policy.capturePolicy)) return fail("PROTECTED_HOST_BINDING_INVALID", "the protected target capture policy is malformed or outside the approved bounds");
  }
  if (operations.includes("capture") && policy.capturePolicy === undefined) {
    return fail("PROTECTED_HOST_BINDING_INVALID", "the protected target policy authorizes capture without a human capture policy");
  }
  return Object.freeze({
    version: PROTECTED_HOST_COMPOSITION_VERSION,
    deploymentId: selection.deploymentId,
    generation: selection.generation,
    provisionedAt: raw.provisionedAt,
    expiresAt: raw.expiresAt,
    target: Object.freeze({
      executable: target.executable,
      processId: target.processId,
      processStartTime: target.processStartTime,
      executableSha256: target.executableSha256,
      windowHandle: target.windowHandle,
      bounds,
    }),
    policy: Object.freeze({
      data,
      origins,
      operations,
      ...(policy.capturePolicy === undefined ? {} : { capturePolicy: policy.capturePolicy as HumanCapturePolicy }),
      lifetimeMs: policy.lifetimeMs,
    }),
  });
}

function environmentIdFor(selection: ProtectedHostSelection, workspaceRoot: string): string {
  return `protected:${createHash("sha256").update(`${selection.deploymentId}\u0000${selection.generation}\u0000${path.resolve(workspaceRoot).toLowerCase()}`).digest("hex").slice(0, 24)}`;
}

function sameBounds(a: Bounds, b: Bounds): boolean {
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height && a.dpiX === b.dpiX && a.dpiY === b.dpiY;
}

function sameCapturePolicy(a: HumanCapturePolicy, b: HumanCapturePolicy): boolean {
  return a.windowHandle === b.windowHandle && a.coverage === b.coverage && sameBounds(a.bounds, b.bounds)
    && a.regions.length === b.regions.length
    && a.regions.every((region, index) => {
      const other = b.regions[index];
      return region.x === other.x && region.y === other.y && region.width === other.width && region.height === other.height;
    });
}

function verifyLiveTarget(binding: TargetBinding, probe?: TargetIdentityProbe): Promise<TargetIdentity> {
  return resolveTargetIdentity(
    {
      processId: binding.target.processId,
      executable: binding.target.executable,
      expected: {
        processId: binding.target.processId,
        executable: binding.target.executable,
        processStartTime: binding.target.processStartTime,
      },
    },
    probe ? { probe } : {},
  ).then((result) => {
    if (!result.ok) return fail("PROTECTED_HOST_TARGET_MISMATCH", `the live target does not match the protected binding (${result.code})`);
    const identity = result.identity;
    if (identity.executableSha256 !== binding.target.executableSha256) {
      return fail("PROTECTED_HOST_TARGET_MISMATCH", "the live target executable digest changed since provisioning");
    }
    if (identity.windowHandle !== binding.target.windowHandle || !sameBounds(identity.bounds, binding.target.bounds)) {
      return fail("PROTECTED_HOST_TARGET_MISMATCH", "the live target window or bounds changed since provisioning");
    }
    if (binding.policy.capturePolicy) {
      const derived = capturePolicyFromIdentity(identity, binding.policy.capturePolicy.regions);
      if (!derived.ok) return fail("PROTECTED_HOST_TARGET_MISMATCH", `the live target cannot supply the approved capture policy (${derived.code})`);
      if (!sameCapturePolicy(derived.policy, binding.policy.capturePolicy)) {
        return fail("PROTECTED_HOST_TARGET_MISMATCH", "the live target capture policy does not match the approved binding");
      }
    }
    return identity;
  });
}

function validSelection(input: ProtectedHostCompositionInput): void {
  if (!isRecord(input)) fail("PROTECTED_HOST_INPUT_INVALID", "the protected composition input must be an object");
  const selection = input.selection;
  if (!isRecord(selection)) return fail("PROTECTED_HOST_SELECTION_INVALID", "the protected composition requires the row-6 selection");
  if (selection.role !== "product-user") return fail("PROTECTED_HOST_SELECTION_INVALID", "the protected composition is product-user only");
  if (!boundedText(selection.deploymentId, MAX_ID) || !safeInt(selection.generation, 0, Number.MAX_SAFE_INTEGER)
    || selection.packageName !== "@dieulc/app-pilot" || !boundedText(selection.entry, MAX_PATH)
    || !boundedText(selection.packageRoot, MAX_PATH) || !boundedText(selection.resourceRoot, MAX_PATH)
    || !isRecord(selection.model) || !boundedText(selection.model.provider, MAX_ID) || !boundedText(selection.model.id, MAX_ID)
    || !isRecord(selection.auth) || !boundedText(selection.auth.provider, MAX_ID) || !boundedText(selection.auth.ref, MAX_ID)
    || !isRecord(selection.policy) || !safeInt(selection.policy.maxActions, 0, 10_000)) {
    return fail("PROTECTED_HOST_SELECTION_INVALID", "the protected selection shape is invalid");
  }
  if (selection.auth.provider !== selection.model.provider) return fail("PROTECTED_HOST_SELECTION_INVALID", "the protected auth provider must be the pinned model provider");
  if (!isRecord(input.workspace) || !boundedText(input.workspace.id, MAX_ID) || !boundedText(input.workspace.root, MAX_PATH) || !path.isAbsolute(input.workspace.root)) {
    return fail("PROTECTED_HOST_INPUT_INVALID", "the protected composition requires one absolute workspace root");
  }
  if (!isRecord(input.model) || input.model.provider !== selection.model.provider || input.model.id !== selection.model.id
    || input.model.thinking !== selection.model.thinking) {
    return fail("PROTECTED_HOST_INPUT_INVALID", "the requested model is not the protected selection model");
  }
  if (typeof input.confirm !== "function") fail("PROTECTED_HOST_INPUT_INVALID", "the protected composition requires the ordinary host confirmation port");
}

export type CreateProtectedCredentialPortOptions = Readonly<{
  selection: ProtectedHostSelection;
  workspaceRoot: string;
}>;

/**
 * Build the task-scoped credential port. This is the same port the composition
 * returns; it is exported so the deployment can be tested without a live GUI
 * target. It reads only `<protectedDeployment>/credentials.json`.
 */
export function createProtectedCredentialPort(options: CreateProtectedCredentialPortOptions): ProtectedHostCredentialPort {
  const root = deploymentRoot(options.selection, options.workspaceRoot);
  const file = path.join(root, PROTECTED_HOST_CREDENTIALS_FILE);
  if (!inside(root, file) || samePath(root, file)) fail("PROTECTED_HOST_CREDENTIAL_INVALID", "the protected credential path escapes the deployment root");
  return Object.freeze({
    async seed(store, input) {
      if (!isRecord(input) || !boundedText(input.provider, MAX_ID) || !boundedText(input.authRef, MAX_ID)
        || !safeInt(input.generation, 0, Number.MAX_SAFE_INTEGER)) {
        return fail("PROTECTED_HOST_CREDENTIAL_INVALID", "the credential request is malformed");
      }
      if (input.provider !== options.selection.auth.provider || input.provider !== options.selection.model.provider
        || input.authRef !== options.selection.auth.ref || input.generation !== options.selection.generation) {
        return fail("PROTECTED_HOST_CREDENTIAL_PROVIDER_MISMATCH", "the credential request is not the pinned provider/authRef/generation");
      }
      let info: ReturnType<typeof lstatSync>;
      try { info = lstatSync(file); }
      catch { return fail("PROTECTED_HOST_CREDENTIAL_MISSING", "the protected credential file is absent; provision it first"); }
      if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1) {
        return fail("PROTECTED_HOST_CREDENTIAL_INVALID", "the protected credential must be one regular single-link file");
      }
      if (info.size < 1 || info.size > MAX_KEY_BYTES) return fail("PROTECTED_HOST_CREDENTIAL_INVALID", "the protected credential is outside the bounded size");
      try { accessSync(file, constants.W_OK); }
      catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code;
        if (code !== "EACCES" && code !== "EPERM") return fail("PROTECTED_HOST_CREDENTIAL_ACL_UNVERIFIED", "the protected credential ACL could not be verified");
        // Write-denied is the required read-only deployment property.
        const text = readFileSync(file, "utf8");
        let raw: unknown;
        try { raw = JSON.parse(text); }
        catch { return fail("PROTECTED_HOST_CREDENTIAL_INVALID", "the protected credential file is invalid JSON"); }
        if (!isRecord(raw) || !exactKeys(raw, ["version", "provider", "authRef", "type", "key"])) {
          return fail("PROTECTED_HOST_CREDENTIAL_INVALID", "the protected credential file has missing or unknown fields");
        }
        if (raw.version !== 1 || raw.provider !== input.provider || raw.authRef !== input.authRef || raw.type !== "api_key"
          || !boundedText(raw.key, 8_192)) {
          return fail("PROTECTED_HOST_CREDENTIAL_PROVIDER_MISMATCH", "the protected credential does not index the pinned provider key");
        }
        await store.modify(input.provider, async () => ({ type: "api_key" as const, key: raw.key as string }));
        return;
      }
      return fail("PROTECTED_HOST_CREDENTIAL_ACL_UNVERIFIED", "the protected credential must be read-only to the runtime account");
    },
  });
}

function destinationHint(event: unknown, context: unknown): Readonly<{ provider?: string; model?: string; sessionId?: string }> | undefined {
  const hints: Record<string, unknown>[] = [];
  if (isRecord(context)) hints.push(context);
  if (isRecord(event)) {
    hints.push(event);
    if (isRecord(event.payload)) hints.push(event.payload);
  }
  const read = (key: string): string | undefined => {
    for (const hint of hints) {
      const value = hint[key];
      if (value !== undefined) return typeof value === "string" ? value : undefined;
    }
    return undefined;
  };
  const provider = read("provider");
  const model = read("model");
  const sessionId = read("sessionId");
  if (provider === undefined && model === undefined && sessionId === undefined) return undefined;
  return Object.freeze({ ...(provider === undefined ? {} : { provider }), ...(model === undefined ? {} : { model }), ...(sessionId === undefined ? {} : { sessionId }) });
}

/**
 * Create the deployment composition. Construction re-reads the package
 * manifest, the target binding and the live target identity; it never starts a
 * helper, captures, prompts, takes a grant or writes a credential.
 */
export async function createProtectedAppPilotHostComposition(input: ProtectedHostCompositionInput): Promise<ProtectedHostComposition> {
  validSelection(input);
  const selection = input.selection;
  const packageRoot = path.resolve(selection.packageRoot);
  if (!samePath(path.dirname(fileURLToPath(import.meta.url)), packageRoot)) {
    return fail("PROTECTED_HOST_DEPLOYMENT_INVALID", "the composition must be loaded from the pinned protected package root");
  }
  const root = deploymentRoot(selection, input.workspace.root);
  const appVersion = packageVersion(packageRoot);
  const helperPath = windowsNativeHelperPath(packageRoot);
  const now = Date.now();
  const binding = readTargetBinding(path.join(root, PROTECTED_HOST_TARGET_BINDING_FILE), selection, now);
  const identity = await verifyLiveTarget(binding);
  const environmentId = environmentIdFor(selection, input.workspace.root);
  const candidateIdentity = identity.identityKind === "packaged" ? identity.packageIdentityDigest : identity.executableSha256;
  if (!candidateIdentity) return fail("PROTECTED_HOST_TARGET_IDENTITY_INVALID", "the live target identity has no verifiable candidate digest");
  const appId = targetAppId(identity);
  const app: ProtectedHostAppBinding = Object.freeze({
    appId,
    executable: identity.executable,
    processId: identity.processId,
    processStartTime: identity.processStartTime,
    environmentId,
    candidateIdentity,
    data: Object.freeze([...binding.policy.data]),
    origins: Object.freeze([...binding.policy.origins]),
    operations: Object.freeze([...binding.policy.operations]),
    ...(binding.policy.capturePolicy === undefined ? {} : { capturePolicy: Object.freeze({ ...binding.policy.capturePolicy, bounds: Object.freeze({ ...binding.policy.capturePolicy.bounds }), regions: Object.freeze(binding.policy.capturePolicy.regions.map((region) => Object.freeze({ ...region }))) }) }),
    lifetimeMs: binding.policy.lifetimeMs,
  });
  const provenance = new ScreenshotProvenanceLedger();
  let pinnedSessionId: string | undefined;
  const expired = (): boolean => Date.now() >= binding.expiresAt;
  const targetAlive = (): boolean => {
    if (expired()) return false;
    try { process.kill(identity.processId, 0); return true; }
    catch (error) { return (error as NodeJS.ErrnoException)?.code === "EPERM"; }
  };
  const publicModule = Object.freeze({
    APP_PILOT_CONTRACT_VERSION,
    APP_PILOT_EVIDENCE_TERMS,
    parseConsentProposal,
    discoverTrustedAppPilotAdapter,
  });

  const host: ProtectedHostPorts = Object.freeze({
    source: Object.freeze({ kind: "trusted-host-bundle" as const, label: PROTECTED_HOST_SOURCE_LABEL, module: publicModule }),
    helperPath,
    appVersion,
    app,
    currentFrame: () => expired() ? undefined : Object.freeze({
      cwd: path.resolve(input.workspace.root),
      branchId: null,
      runtimeEpoch: selection.generation,
      environmentId,
      candidateIdentity,
    }),
    enabled: targetAlive,
    capabilityPolicy: (request: unknown) => {
      if (!targetAlive() || !isRecord(request)) return false;
      if (request.contractVersion !== 1) return false;
      const effect = request.effect;
      if (effect !== "status" && effect !== "safe-control" && effect !== "capture" && effect !== "native-action") return false;
      const operation = request.operation;
      if (operation !== undefined) {
        if (typeof operation !== "string" || !binding.policy.operations.includes(operation)) return false;
      }
      if (effect === "capture" && !binding.policy.operations.includes("capture") && !binding.policy.operations.includes("observe")) return false;
      return true;
    },
    proposeScope: async (scopeBinding) => {
      if (!isRecord(scopeBinding) || !boundedText(scopeBinding.sessionId, MAX_ID)) {
        return fail("PROTECTED_HOST_INPUT_INVALID", "the consent proposal requires the exact published child session");
      }
      if (!targetAlive()) return fail("PROTECTED_HOST_BINDING_EXPIRED", "the protected target binding is no longer live");
      const proposedApp = scopeBinding.app;
      if (!isRecord(proposedApp)
        || proposedApp.appId !== app.appId || proposedApp.executable !== app.executable
        || proposedApp.processId !== app.processId || proposedApp.processStartTime !== app.processStartTime
        || proposedApp.environmentId !== app.environmentId || proposedApp.candidateIdentity !== app.candidateIdentity) {
        return fail("PROTECTED_HOST_BINDING_INVALID", "the consent proposal app does not match the protected binding");
      }
      if (expired()) return fail("PROTECTED_HOST_BINDING_EXPIRED", "the protected target binding is too close to expiry to approve");
      // The approval lifetime is the descriptor's exact value, so the proposal
      // matches the host app binding byte-for-byte. Expiry still fences every
      // later effect through enabled()/targetAlive().
      const lifetimeMs = binding.policy.lifetimeMs;
      const proposal: Record<string, unknown> = {
        appId: app.appId,
        executable: app.executable,
        processId: app.processId,
        processStartTime: app.processStartTime,
        data: [...app.data],
        origins: [...app.origins],
        operations: [...app.operations],
        ...(app.capturePolicy === undefined ? {} : { capturePolicy: app.capturePolicy }),
        lifetimeMs,
      };
      const parsed = parseConsentProposal(JSON.stringify(proposal));
      if (!parsed) return fail("PROTECTED_HOST_BINDING_INVALID", "the app-scope consent proposal is malformed");
      pinnedSessionId = scopeBinding.sessionId;
      return parsed as Record<string, unknown>;
    },
    confirm: input.confirm,
    provenance,
    readProviderDestination: (event: unknown, context: unknown) => {
      if (!targetAlive() || pinnedSessionId === undefined) return undefined;
      const hint = destinationHint(event, context);
      if (hint) {
        if (hint.provider !== undefined && hint.provider !== selection.model.provider) return undefined;
        if (hint.model !== undefined && hint.model !== selection.model.id) return undefined;
        if (hint.sessionId !== undefined && hint.sessionId !== pinnedSessionId) return undefined;
      }
      return Object.freeze({ provider: selection.model.provider, model: selection.model.id, sessionId: pinnedSessionId });
    },
    maxActions: selection.policy.maxActions,
  });

  return Object.freeze({ host, credentials: createProtectedCredentialPort({ selection, workspaceRoot: input.workspace.root }) });
}

export type { TargetIdentity };
