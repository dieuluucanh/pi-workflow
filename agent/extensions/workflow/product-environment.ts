/**
 * Future product environment discovery contracts.
 *
 * This module is deliberately pure. It turns bounded founder answers into a
 * public, immutable capability contract and a questionnaire-compatible preview.
 * It never reads credentials, enumerates provider resources, or performs a
 * probe. Private binding references and provider responses belong to the host
 * adapter in product-access.ts.
 */

import { createHash } from "node:crypto";
import type {
  QuestionnaireOption,
  QuestionnaireQuestion,
} from "./questionnaire-view.ts";

export const PRODUCT_ENVIRONMENT_CONTRACT_VERSION = 1 as const;
export const PRODUCT_ENVIRONMENT_POLICY_REVISION = 1 as const;
export const PRODUCT_ENVIRONMENT_LIMITS = {
  maxCapabilities: 64,
  maxOperations: 16,
  maxAreas: 16,
  maxText: 2_000,
  maxId: 96,
  maxQuestions: 4,
} as const;

export type ProductEnvironmentDelivery = "local" | "staging" | "production";
export type ProductEnvironmentPlatform =
  | "windows"
  | "linux"
  | "macos"
  | "browser"
  | "any";
export type ProductEnvironmentMode =
  | "local-only"
  | "private"
  | "cloud"
  | "protected-production";
export type ProductEnvironmentArea =
  | "source-control"
  | "ci-cd"
  | "cloud-account"
  | "cloudflare"
  | "domain-certificates"
  | "vps"
  | "database"
  | "storage-queues"
  | "identity-social"
  | "external-apis"
  | "distribution"
  | "operations"
  | "computer-use";
export type ProductEnvironmentRenewal = "managed" | "manual" | "none";
export type ProductEnvironmentOperation =
  | "read"
  | "read-status"
  | "read-health"
  | "write"
  | "deploy"
  | "rollback"
  | "refresh"
  | "probe"
  | "dispatch"
  | "publish"
  | "sign"
  | "migrate"
  | "backup"
  | "restore"
  | "cleanup";

export interface ProductEnvironmentCapability {
  id: string;
  area: ProductEnvironmentArea;
  owner: string;
  expectedPrincipal: string;
  target: string;
  operations: ProductEnvironmentOperation[];
  required: boolean;
  /** Synthetic cost cap in the founder's currency; zero means no charge. */
  cost: number;
  /** Expected probe duration in milliseconds. */
  duration: number;
  fallback: string;
  /** Required evidence reference, never provider response data. */
  evidence: string;
  dependsOn: string[];
  bindingId?: string;
  resource?: string;
  renewal: ProductEnvironmentRenewal;
  /** A named human reviewer is mandatory when present. */
  reviewer?: string;
}

export interface ProductEnvironmentContract {
  version: typeof PRODUCT_ENVIRONMENT_CONTRACT_VERSION;
  delivery: ProductEnvironmentDelivery;
  mode: ProductEnvironmentMode;
  policyRevision: number;
  platform: ProductEnvironmentPlatform;
  outcome: string;
  capabilities: ProductEnvironmentCapability[];
  budgetCap?: number;
  approvedFailureBehavior: string;
  /** sha256 over the normalized contract without this field. */
  digest: string;
}

export interface ProductEnvironmentSourceAnswer {
  owner: string;
  repo: string;
  visibility: "public" | "private";
  access: "anonymous" | "read-only" | "read-write";
  bindingId?: string;
  expectedPrincipal?: string;
}

export interface ProductEnvironmentCloudAnswer {
  provider: string;
  account: string;
  region: string;
  bindingId?: string;
  expectedPrincipal?: string;
}

/** Public answers only. credentialRefs are validated but never copied here. */
export interface ProductEnvironmentIntakeAnswers {
  platform: ProductEnvironmentPlatform;
  outcome: string;
  delivery: ProductEnvironmentDelivery;
  mode: ProductEnvironmentMode;
  source?: ProductEnvironmentSourceAnswer;
  cloud?: ProductEnvironmentCloudAnswer;
  protectedReviewer?: string;
  capabilities: ProductEnvironmentCapability[];
  areas: ProductEnvironmentArea[];
  managedEnvironment: boolean;
  budgetCap?: number;
  approvedFailureBehavior: string;
}

export interface ProductEnvironmentIntake {
  answers: ProductEnvironmentIntakeAnswers;
  contract: ProductEnvironmentContract;
  knownFacts: string[];
  proposedDefaults: string[];
  mandatoryQuestions: QuestionnaireQuestion[];
  optionalQuestions: QuestionnaireQuestion[];
  complete: true;
}

export interface ProductEnvironmentIntakePreview {
  knownFacts: string[];
  proposedDefaults: string[];
  mandatoryQuestions: QuestionnaireQuestion[];
  optionalQuestions: QuestionnaireQuestion[];
  complete: boolean;
  contract?: ProductEnvironmentContract;
  /** Number of mandatory questions not representable in one four-tab sheet. */
  remainingMandatoryQuestionCount: number;
}

export type ProductEnvironmentResult<T> =
  | { ok: true; value: T }
  | {
      ok: false;
      code: "invalid_environment" | "incomplete_environment" | "policy_refused";
      reason: string;
    };

const AREAS = new Set<ProductEnvironmentArea>([
  "source-control",
  "ci-cd",
  "cloud-account",
  "cloudflare",
  "domain-certificates",
  "vps",
  "database",
  "storage-queues",
  "identity-social",
  "external-apis",
  "distribution",
  "operations",
  "computer-use",
]);
const OPERATIONS = new Set<ProductEnvironmentOperation>([
  "read",
  "read-status",
  "read-health",
  "write",
  "deploy",
  "rollback",
  "refresh",
  "probe",
  "dispatch",
  "publish",
  "sign",
  "migrate",
  "backup",
  "restore",
  "cleanup",
]);
const PLATFORMS = new Set<ProductEnvironmentPlatform>([
  "windows",
  "linux",
  "macos",
  "browser",
  "any",
]);
const DELIVERIES = new Set<ProductEnvironmentDelivery>([
  "local",
  "staging",
  "production",
]);
const MODES = new Set<ProductEnvironmentMode>([
  "local-only",
  "private",
  "cloud",
  "protected-production",
]);
const RENEWALS = new Set<ProductEnvironmentRenewal>([
  "managed",
  "manual",
  "none",
]);
const ID = /^[A-Za-z0-9](?:[A-Za-z0-9._/-]*[A-Za-z0-9])?$/;
const DIGEST = /^[a-f0-9]{64}$/i;
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
const SENSITIVE_KEY = /^(?:token|secret|password|privatekey|accesskey|authorization|cookie|sessioncookie|credential|credentials)$/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((entry) => canonical(entry)).join(",")}]`;
  }
  if (isRecord(value)) {
    return `{${Object.keys(value)
      .sort()
      .filter((key) => value[key] !== undefined)
      .map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

function sha256(value: unknown): string {
  return createHash("sha256").update(canonical(value)).digest("hex");
}

function fail(reason: string): never {
  // Never interpolate a provider/model value into an error. In particular a
  // synthetic secret canary in an error must not become project evidence.
  throw new Error(reason);
}

function text(value: unknown, field: string, max: number = PRODUCT_ENVIRONMENT_LIMITS.maxText): string {
  if (typeof value !== "string") fail(`${field} must be text`);
  const normalized = value.replace(/\r\n/g, "\n").trim();
  if (!normalized) fail(`${field} must not be blank`);
  if (normalized.length > max) fail(`${field} is too long`);
  if (CONTROL.test(normalized)) fail(`${field} contains control characters`);
  return normalized;
}

function identifier(value: unknown, field: string): string {
  const normalized = text(value, field, PRODUCT_ENVIRONMENT_LIMITS.maxId);
  if (!ID.test(normalized)) fail(`${field} is invalid`);
  return normalized;
}

function principal(value: unknown, field: string): string {
  const normalized = text(value, field, 256);
  if (!/^[A-Za-z0-9][A-Za-z0-9._@/:+-]*$/.test(normalized)) fail(`${field} is invalid`);
  return normalized;
}

function boundedNumber(
  value: unknown,
  field: string,
  fallback: number,
  max = Number.MAX_SAFE_INTEGER,
): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > max) {
    fail(`${field} must be a non-negative bounded number`);
  }
  return value;
}

function stringList(value: unknown, field: string, max: number): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > max) fail(`${field} must be a bounded array`);
  return value.map((entry, index) => text(entry, `${field}[${index}]`));
}

function assertAllowedKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
  field: string,
): void {
  const known = new Set(allowed);
  for (const key of Object.keys(value)) {
    if (SENSITIVE_KEY.test(key)) fail(`${field} contains a forbidden credential field`);
    if (!known.has(key)) fail(`${field} contains an unknown field`);
  }
}

function parsePlatform(value: unknown): ProductEnvironmentPlatform {
  const normalized = text(value, "platform", 32).toLowerCase();
  if (!PLATFORMS.has(normalized as ProductEnvironmentPlatform)) fail("platform is unsupported");
  return normalized as ProductEnvironmentPlatform;
}

function parseDelivery(value: unknown): ProductEnvironmentDelivery {
  const normalized = text(value, "delivery", 32).toLowerCase();
  if (!DELIVERIES.has(normalized as ProductEnvironmentDelivery)) fail("delivery is unsupported");
  return normalized as ProductEnvironmentDelivery;
}

function parseArea(value: unknown, field: string): ProductEnvironmentArea {
  const normalized = text(value, field, 64);
  if (!AREAS.has(normalized as ProductEnvironmentArea)) fail(`${field} is unsupported`);
  return normalized as ProductEnvironmentArea;
}

function parseOperation(value: unknown, field: string): ProductEnvironmentOperation {
  const normalized = text(value, field, 64);
  if (!OPERATIONS.has(normalized as ProductEnvironmentOperation)) {
    fail(`${field} is not a registered scoped operation`);
  }
  return normalized as ProductEnvironmentOperation;
}

function parseRenewal(value: unknown): ProductEnvironmentRenewal {
  const normalized = value === undefined ? "none" : text(value, "renewal", 32);
  if (!RENEWALS.has(normalized as ProductEnvironmentRenewal)) fail("renewal is unsupported");
  return normalized as ProductEnvironmentRenewal;
}

function parseBindingRef(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined;
  const ref = identifier(value, field);
  return ref;
}

function parseCredentialRefs(raw: unknown): Map<string, { expectedPrincipal?: string }> {
  const refs = new Map<string, { expectedPrincipal?: string }>();
  if (raw === undefined) return refs;
  if (!Array.isArray(raw) || raw.length > PRODUCT_ENVIRONMENT_LIMITS.maxCapabilities) {
    fail("credentialRefs must be a bounded array");
  }
  for (const entry of raw) {
    if (!isRecord(entry)) fail("credentialRefs entries must be objects");
    assertAllowedKeys(entry, ["bindingId", "profileRef", "expectedPrincipal"], "credentialRefs");
    const bindingId = parseBindingRef(entry.bindingId, "credential bindingId");
    if (bindingId === undefined) fail("credentialRefs requires a bindingId");
    if (refs.has(bindingId)) fail("credentialRefs contains a duplicate bindingId");
    const profileRef = text(entry.profileRef, "credential profileRef", 512);
    // A reference is not a credential. Reject URI userinfo, key/value material,
    // and common raw-secret markers without echoing the supplied value.
    if (
      /[\s=&?]/.test(profileRef) ||
      /(?:token|secret|password|private[_-]?key|access[_-]?key)/i.test(profileRef)
    ) {
      fail("credential profileRef must be a secure reference, not credential material");
    }
    const expectedPrincipal = entry.expectedPrincipal === undefined
      ? undefined
      : principal(entry.expectedPrincipal, "credential expectedPrincipal");
    refs.set(bindingId, expectedPrincipal === undefined ? {} : { expectedPrincipal });
  }
  return refs;
}

function parseSource(raw: unknown): ProductEnvironmentSourceAnswer | undefined {
  if (raw === undefined) return undefined;
  if (!isRecord(raw)) fail("source must be an object");
  assertAllowedKeys(raw, [
    "owner",
    "repo",
    "visibility",
    "access",
    "bindingId",
    "expectedPrincipal",
  ], "source");
  const owner = identifier(raw.owner ?? raw.organization, "source owner");
  const repo = identifier(raw.repo ?? raw.repository, "source repo");
  const visibility = raw.visibility === undefined
    ? "private"
    : text(raw.visibility, "source visibility", 32);
  if (visibility !== "public" && visibility !== "private") fail("source visibility is unsupported");
  const access = raw.access === undefined ? "read-only" : text(raw.access, "source access", 32);
  if (access !== "anonymous" && access !== "read-only" && access !== "read-write") {
    fail("source access is unsupported");
  }
  if (visibility === "public" && access === "read-write") {
    fail("public anonymous source access cannot include write permission");
  }
  const bindingId = parseBindingRef(raw.bindingId, "source bindingId");
  const expectedPrincipal = raw.expectedPrincipal === undefined
    ? undefined
    : principal(raw.expectedPrincipal, "source expectedPrincipal");
  return {
    owner,
    repo,
    visibility,
    access,
    ...(bindingId === undefined ? {} : { bindingId }),
    ...(expectedPrincipal === undefined ? {} : { expectedPrincipal }),
  };
}

function parseCloud(raw: unknown): ProductEnvironmentCloudAnswer | undefined {
  if (raw === undefined) return undefined;
  if (!isRecord(raw)) fail("cloud must be an object");
  assertAllowedKeys(raw, [
    "provider",
    "account",
    "region",
    "bindingId",
    "expectedPrincipal",
  ], "cloud");
  const provider = identifier(raw.provider, "cloud provider");
  const account = identifier(raw.account, "cloud account");
  const region = identifier(raw.region, "cloud region");
  const bindingId = parseBindingRef(raw.bindingId, "cloud bindingId");
  const expectedPrincipal = raw.expectedPrincipal === undefined
    ? undefined
    : principal(raw.expectedPrincipal, "cloud expectedPrincipal");
  return {
    provider,
    account,
    region,
    ...(bindingId === undefined ? {} : { bindingId }),
    ...(expectedPrincipal === undefined ? {} : { expectedPrincipal }),
  };
}

function capabilityInput(
  raw: unknown,
  position: number,
  refs: Map<string, { expectedPrincipal?: string }>,
): ProductEnvironmentCapability {
  if (!isRecord(raw)) fail(`capability ${position + 1} must be an object`);
  assertAllowedKeys(raw, [
    "id",
    "area",
    "owner",
    "expectedPrincipal",
    "target",
    "resource",
    "operations",
    "required",
    "cost",
    "duration",
    "fallback",
    "evidence",
    "dependsOn",
    "bindingId",
    "renewal",
    "reviewer",
  ], `capability ${position + 1}`);
  const id = identifier(raw.id, `capability ${position + 1} id`);
  const bindingId = parseBindingRef(raw.bindingId, `capability ${id} bindingId`);
  const ref = bindingId === undefined ? undefined : refs.get(bindingId);
  const expectedPrincipal = raw.expectedPrincipal === undefined
    ? ref?.expectedPrincipal ?? identifier(`scoped-${id}`, `capability ${id} expectedPrincipal`)
    : principal(raw.expectedPrincipal, `capability ${id} expectedPrincipal`);
  const target = text(raw.target ?? raw.resource, `capability ${id} target`, 1_000);
  const resource = raw.resource === undefined
    ? undefined
    : text(raw.resource, `capability ${id} resource`, 1_000);
  if (!Array.isArray(raw.operations) || raw.operations.length === 0 ||
      raw.operations.length > PRODUCT_ENVIRONMENT_LIMITS.maxOperations) {
    fail(`capability ${id} needs a bounded nonempty operation list`);
  }
  const operations = raw.operations.map((entry, index) =>
    parseOperation(entry, `capability ${id} operation ${index + 1}`),
  );
  if (new Set(operations).size !== operations.length) fail(`capability ${id} repeats an operation`);
  const required = raw.required === undefined ? true : raw.required;
  if (typeof required !== "boolean") fail(`capability ${id} required must be boolean`);
  const reviewer = raw.reviewer === undefined
    ? undefined
    : principal(raw.reviewer, `capability ${id} reviewer`);
  const renewal = bindingId === undefined && raw.renewal === undefined
    ? "none"
    : parseRenewal(raw.renewal);
  return {
    id,
    area: raw.area === undefined ? "operations" : parseArea(raw.area, `capability ${id} area`),
    owner: raw.owner === undefined ? "founder" : identifier(raw.owner, `capability ${id} owner`),
    expectedPrincipal,
    target,
    operations,
    required,
    cost: boundedNumber(raw.cost, `capability ${id} cost`, 0),
    duration: boundedNumber(raw.duration, `capability ${id} duration`, 5_000),
    fallback: raw.fallback === undefined
      ? "report-incomplete-and-continue-independent-work"
      : text(raw.fallback, `capability ${id} fallback`),
    evidence: raw.evidence === undefined
      ? `${id}-probe-required`
      : identifier(raw.evidence, `capability ${id} evidence`),
    dependsOn: stringList(raw.dependsOn, `capability ${id} dependsOn`, PRODUCT_ENVIRONMENT_LIMITS.maxCapabilities),
    ...(bindingId === undefined ? {} : { bindingId }),
    ...(resource === undefined ? {} : { resource }),
    renewal,
    ...(reviewer === undefined ? {} : { reviewer }),
  };
}

function validateCapabilityGraph(capabilities: ProductEnvironmentCapability[]): void {
  if (capabilities.length > PRODUCT_ENVIRONMENT_LIMITS.maxCapabilities) {
    fail("too many environment capabilities");
  }
  const ids = new Set<string>();
  for (const capability of capabilities) {
    if (ids.has(capability.id)) fail("duplicate capability id");
    ids.add(capability.id);
  }
  const state = new Map<string, "visiting" | "done">();
  const visit = (id: string): void => {
    const current = state.get(id);
    if (current === "done") return;
    if (current === "visiting") fail("environment capability dependency cycle");
    const capability = capabilities.find((entry) => entry.id === id);
    if (!capability) fail("unknown capability dependency");
    state.set(id, "visiting");
    for (const dependency of capability.dependsOn) {
      if (!ids.has(dependency)) fail("capability depends on an unknown capability");
      if (dependency === id) fail("capability depends on itself");
      visit(dependency);
    }
    state.set(id, "done");
  };
  for (const capability of capabilities) visit(capability.id);
}

function derivedSourceCapability(
  source: ProductEnvironmentSourceAnswer,
  refs: Map<string, { expectedPrincipal?: string }>,
): ProductEnvironmentCapability {
  const target = `${source.owner}/${source.repo}`;
  const bindingId = source.bindingId;
  const expectedPrincipal = source.expectedPrincipal ??
    (bindingId === undefined ? undefined : refs.get(bindingId)?.expectedPrincipal) ??
    (source.visibility === "public" && source.access === "anonymous"
      ? "anonymous"
      : `scoped-${source.owner}-${source.repo}-reader`);
  const operations: ProductEnvironmentOperation[] = source.access === "read-write"
    ? ["read", "write"]
    : ["read"];
  return capabilityInput({
    id: "source-read",
    area: "source-control",
    owner: "founder",
    expectedPrincipal,
    target,
    resource: target,
    operations,
    required: true,
    cost: 0,
    duration: 5_000,
    fallback: "keep-local-source-and-report-source-unavailable",
    evidence: "source-read-probe-required",
    dependsOn: [],
    ...(bindingId === undefined ? {} : { bindingId }),
    renewal: bindingId === undefined ? "none" : "managed",
  }, 0, refs);
}

function derivedCloudCapability(
  cloud: ProductEnvironmentCloudAnswer,
  refs: Map<string, { expectedPrincipal?: string }>,
): ProductEnvironmentCapability {
  const target = `${cloud.provider}/${cloud.account}/${cloud.region}`;
  const bindingId = cloud.bindingId;
  return capabilityInput({
    id: "cloud-read",
    area: "cloud-account",
    owner: "founder",
    expectedPrincipal: cloud.expectedPrincipal ??
      (bindingId === undefined ? undefined : refs.get(bindingId)?.expectedPrincipal) ??
      "scoped-cloud-identity",
    target,
    resource: target,
    operations: ["read"],
    required: true,
    cost: 0,
    duration: 5_000,
    fallback: "keep-local-package-and-report-cloud-incomplete",
    evidence: "cloud-membership-probe-required",
    dependsOn: [],
    ...(bindingId === undefined ? {} : { bindingId }),
    renewal: bindingId === undefined ? "none" : "managed",
  }, 0, refs);
}

function implicitCapabilities(
  delivery: ProductEnvironmentDelivery,
  managedEnvironment: boolean,
  refs: Map<string, { expectedPrincipal?: string }>,
): ProductEnvironmentCapability[] {
  if (delivery === "local" || managedEnvironment) return [];
  const definitions: Array<Omit<ProductEnvironmentCapability, "dependsOn" | "renewal"> & {
    dependsOn?: string[];
  }> = [
    {
      id: "tls",
      area: "domain-certificates",
      owner: "founder",
      expectedPrincipal: "scoped-tls-identity",
      target: "managed-environment/tls",
      operations: ["read"],
      required: true,
      cost: 0,
      duration: 5_000,
      fallback: "keep-local-package-and-report-tls-incomplete",
      evidence: "tls-probe-required",
    },
    {
      id: "dns",
      area: "domain-certificates",
      owner: "founder",
      expectedPrincipal: "scoped-dns-identity",
      target: "managed-environment/dns",
      operations: ["read"],
      required: true,
      cost: 0,
      duration: 5_000,
      fallback: "keep-local-package-and-report-dns-incomplete",
      evidence: "dns-probe-required",
    },
    {
      id: "storage",
      area: "storage-queues",
      owner: "founder",
      expectedPrincipal: "scoped-storage-identity",
      target: "managed-environment/test-namespace",
      operations: ["read", "cleanup"],
      required: true,
      cost: 0,
      duration: 5_000,
      fallback: "use-local-storage-and-report-test-namespace-incomplete",
      evidence: "storage-probe-required",
      dependsOn: ["tls"],
    },
    {
      id: "backups",
      area: "operations",
      owner: "founder",
      expectedPrincipal: "scoped-backup-identity",
      target: "managed-environment/backups",
      operations: ["read", "restore"],
      required: true,
      cost: 0,
      duration: 5_000,
      fallback: "keep-local-package-and-report-backups-incomplete",
      evidence: "backup-probe-required",
      dependsOn: ["storage"],
    },
    {
      id: "test-account",
      area: "identity-social",
      owner: "founder",
      expectedPrincipal: "scoped-test-account",
      target: "managed-environment/test-account",
      operations: ["read"],
      required: true,
      cost: 0,
      duration: 5_000,
      fallback: "use-a-local-test-account-and-report-identity-incomplete",
      evidence: "test-account-probe-required",
      dependsOn: ["tls"],
    },
  ];
  return definitions.map((definition) => capabilityInput({
    ...definition,
    renewal: "managed",
  }, 0, refs));
}

function normalizeCapabilities(
  raw: unknown,
  refs: Map<string, { expectedPrincipal?: string }>,
): ProductEnvironmentCapability[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > PRODUCT_ENVIRONMENT_LIMITS.maxCapabilities) {
    fail("capabilities must be a bounded array");
  }
  return raw.map((entry, index) => capabilityInput(entry, index, refs));
}

function deriveMode(
  delivery: ProductEnvironmentDelivery,
  source: ProductEnvironmentSourceAnswer | undefined,
  cloud: ProductEnvironmentCloudAnswer | undefined,
  protectedReviewer: string | undefined,
): ProductEnvironmentMode {
  if (delivery === "production" && protectedReviewer !== undefined) return "protected-production";
  if (delivery === "local" && cloud === undefined && source?.visibility !== "private") {
    return "local-only";
  }
  if (source?.visibility === "private" && cloud === undefined) return "private";
  return "cloud";
}

function parseIntake(raw: unknown): ProductEnvironmentIntakeAnswers {
  if (!isRecord(raw)) fail("environment intake must be an object");
  assertAllowedKeys(raw, [
    "schema",
    "platform",
    "targetPlatform",
    "outcome",
    "targetOutcome",
    "delivery",
    "target",
    "source",
    "sourceControl",
    "cloud",
    "cloudAccount",
    "protectedReviewer",
    "protectedEnvironment",
    "capabilities",
    "plannedCapabilities",
    "areas",
    "integrations",
    "managedEnvironment",
    "budgetCap",
    "approvedFailureBehavior",
    "credentialRefs",
  ], "environment intake");
  if (raw.schema !== undefined && raw.schema !== 1) fail("environment intake schema is unsupported");
  const platform = parsePlatform(raw.platform ?? raw.targetPlatform);
  const outcome = text(raw.outcome ?? raw.targetOutcome, "outcome", 8_000);
  const delivery = parseDelivery(raw.delivery ?? raw.target);
  const source = parseSource(raw.source ?? raw.sourceControl);
  const cloud = parseCloud(raw.cloud ?? raw.cloudAccount);
  const protectedRaw = raw.protectedReviewer ?? raw.protectedEnvironment;
  let protectedReviewer: string | undefined;
  if (protectedRaw !== undefined) {
    if (isRecord(protectedRaw)) {
      assertAllowedKeys(protectedRaw, ["name", "reviewer", "required"], "protectedEnvironment");
      if (protectedRaw.required === false) fail("a protected production environment requires a reviewer");
      protectedReviewer = principal(protectedRaw.reviewer ?? protectedRaw.name, "protected reviewer");
    } else {
      protectedReviewer = principal(protectedRaw, "protected reviewer");
    }
  }
  if (delivery === "production" && protectedReviewer === undefined) {
    // A managed environment is not a reviewer bypass. Production must name
    // its reviewer, or the founder must choose a reduced non-production target.
    fail("production intake requires a named protected-environment reviewer");
  }
  const managedEnvironment = raw.managedEnvironment === undefined
    ? false
    : raw.managedEnvironment;
  if (typeof managedEnvironment !== "boolean") fail("managedEnvironment must be boolean");
  const refs = parseCredentialRefs(raw.credentialRefs);
  const capabilities = normalizeCapabilities(
    raw.capabilities ?? raw.plannedCapabilities,
    refs,
  );
  if (source !== undefined && !capabilities.some((entry) => entry.id === "source-read")) {
    capabilities.push(derivedSourceCapability(source, refs));
  }
  if (cloud !== undefined && !capabilities.some((entry) => entry.id === "cloud-read")) {
    capabilities.push(derivedCloudCapability(cloud, refs));
  }
  if (delivery !== "local" && !capabilities.some((entry) => entry.id === "deploy-approved-artifact")) {
    const target = cloud === undefined ? `${delivery}/approved-artifact` : `${cloud.provider}/${cloud.account}/${delivery}`;
    const bindingId = cloud?.bindingId;
    capabilities.push(capabilityInput({
      id: "deploy-approved-artifact",
      area: "ci-cd",
      owner: "founder",
      expectedPrincipal: cloud?.expectedPrincipal ??
        (bindingId === undefined ? undefined : refs.get(bindingId)?.expectedPrincipal) ??
        "scoped-deployment-identity",
      target,
      resource: target,
      operations: ["deploy", "read-health", "rollback"],
      required: true,
      cost: 0,
      duration: 30_000,
      fallback: "keep-local-package-and-report-delivery-incomplete",
      evidence: "protected-deployment-probe-required",
      dependsOn: ["cloud-read"],
      ...(bindingId === undefined ? {} : { bindingId }),
      ...(protectedReviewer === undefined ? {} : { reviewer: protectedReviewer }),
      renewal: bindingId === undefined ? "none" : "managed",
    }, 0, refs));
  } else if (protectedReviewer !== undefined) {
    const deployment = capabilities.find((entry) => entry.id === "deploy-approved-artifact");
    if (deployment !== undefined && deployment.reviewer !== undefined && deployment.reviewer !== protectedReviewer) {
      fail("protected reviewer changed after capability preview");
    }
    if (deployment !== undefined) deployment.reviewer = protectedReviewer;
  }
  for (const capability of implicitCapabilities(delivery, managedEnvironment, refs)) {
    if (!capabilities.some((entry) => entry.id === capability.id)) capabilities.push(capability);
  }
  // A deployment without a cloud answer still needs its graph root to be
  // explicit. Local-only and managed-environment deliveries may use a rootless
  // deployment node.
  if (delivery !== "local") {
    const deployment = capabilities.find((entry) => entry.id === "deploy-approved-artifact");
    if (deployment !== undefined && !capabilities.some((entry) => entry.id === "cloud-read")) {
      deployment.dependsOn = deployment.dependsOn.filter((id) => id !== "cloud-read");
    }
  }
  validateCapabilityGraph(capabilities);
  const areas = stringList(raw.areas ?? raw.integrations, "areas", PRODUCT_ENVIRONMENT_LIMITS.maxAreas)
    .map((entry) => parseArea(entry, "area"));
  const budgetCap = raw.budgetCap === undefined
    ? undefined
    : boundedNumber(raw.budgetCap, "budgetCap", 0);
  const approvedFailureBehavior = raw.approvedFailureBehavior === undefined
    ? "report-incomplete-and-continue-independent-work"
    : text(raw.approvedFailureBehavior, "approvedFailureBehavior");
  return {
    platform,
    outcome,
    delivery,
    mode: deriveMode(delivery, source, cloud, protectedReviewer),
    ...(source === undefined ? {} : { source }),
    ...(cloud === undefined ? {} : { cloud }),
    ...(protectedReviewer === undefined ? {} : { protectedReviewer }),
    capabilities,
    areas,
    managedEnvironment,
    ...(budgetCap === undefined ? {} : { budgetCap }),
    approvedFailureBehavior,
  };
}

function contractContent(
  answers: ProductEnvironmentIntakeAnswers,
): Omit<ProductEnvironmentContract, "digest"> {
  return {
    version: PRODUCT_ENVIRONMENT_CONTRACT_VERSION,
    delivery: answers.delivery,
    mode: answers.mode,
    policyRevision: PRODUCT_ENVIRONMENT_POLICY_REVISION,
    platform: answers.platform,
    outcome: answers.outcome,
    capabilities: answers.capabilities,
    ...(answers.budgetCap === undefined ? {} : { budgetCap: answers.budgetCap }),
    approvedFailureBehavior: answers.approvedFailureBehavior,
  };
}

export function productEnvironmentContractDigest(
  contract: ProductEnvironmentContract | Omit<ProductEnvironmentContract, "digest">,
): string {
  const { digest: _digest, ...content } = contract as ProductEnvironmentContract;
  void _digest;
  return sha256(content);
}

export function createProductEnvironmentContract(
  raw: unknown,
): ProductEnvironmentResult<ProductEnvironmentContract> {
  try {
    const answers = parseIntake(raw);
    const content = contractContent(answers);
    return {
      ok: true,
      value: { ...content, digest: productEnvironmentContractDigest(content) },
    };
  } catch (error) {
    return {
      ok: false,
      code: "invalid_environment",
      reason: error instanceof Error ? error.message : "invalid environment intake",
    };
  }
}

/** Validate an immutable public contract, including its digest and schema. */
export function decodeProductEnvironmentContract(
  raw: unknown,
): ProductEnvironmentResult<ProductEnvironmentContract> {
  try {
    if (!isRecord(raw)) fail("environment contract must be an object");
    assertAllowedKeys(raw, [
      "version",
      "delivery",
      "mode",
      "policyRevision",
      "platform",
      "outcome",
      "capabilities",
      "budgetCap",
      "approvedFailureBehavior",
      "digest",
    ], "environment contract");
    if (raw.version !== PRODUCT_ENVIRONMENT_CONTRACT_VERSION) fail("environment contract version is unsupported");
    const delivery = parseDelivery(raw.delivery);
    const mode = text(raw.mode, "environment mode", 32);
    if (!MODES.has(mode as ProductEnvironmentMode)) fail("environment mode is unsupported");
    if (!Number.isSafeInteger(raw.policyRevision) || (raw.policyRevision as number) < 1) {
      fail("environment policyRevision must be a positive integer");
    }
    const platform = parsePlatform(raw.platform);
    const outcome = text(raw.outcome, "environment outcome", 8_000);
    const refs = new Map<string, { expectedPrincipal?: string }>();
    const capabilities = normalizeCapabilities(raw.capabilities, refs);
    validateCapabilityGraph(capabilities);
    const budgetCap = raw.budgetCap === undefined
      ? undefined
      : boundedNumber(raw.budgetCap, "environment budgetCap", 0);
    const approvedFailureBehavior = raw.approvedFailureBehavior === undefined
      ? "report-incomplete-and-continue-independent-work"
      : text(raw.approvedFailureBehavior, "environment approvedFailureBehavior");
    const content: Omit<ProductEnvironmentContract, "digest"> = {
      version: PRODUCT_ENVIRONMENT_CONTRACT_VERSION,
      delivery,
      mode: mode as ProductEnvironmentMode,
      policyRevision: raw.policyRevision as number,
      platform,
      outcome,
      capabilities,
      ...(budgetCap === undefined ? {} : { budgetCap }),
      approvedFailureBehavior,
    };
    const digest = productEnvironmentContractDigest(content);
    if (typeof raw.digest !== "string" || !DIGEST.test(raw.digest) || raw.digest !== digest) {
      fail("environment contract digest does not match its content");
    }
    return { ok: true, value: { ...content, digest } };
  } catch (error) {
    return {
      ok: false,
      code: "invalid_environment",
      reason: error instanceof Error ? error.message : "invalid environment contract",
    };
  }
}

function question(
  header: string,
  questionText: string,
  options: QuestionnaireOption[],
  context?: string,
): QuestionnaireQuestion {
  return {
    header,
    question: questionText,
    ...(context === undefined ? {} : { context }),
    options,
  };
}

function previewQuestions(raw: unknown): {
  mandatory: QuestionnaireQuestion[];
  optional: QuestionnaireQuestion[];
} {
  if (!isRecord(raw)) {
    return {
      mandatory: [question("Environment", "Which target platform and outcome should discovery use?", [
        { label: "Windows" },
        { label: "Linux" },
        { label: "macOS" },
        { label: "Browser" },
      ])],
      optional: [],
    };
  }
  const mandatory: QuestionnaireQuestion[] = [];
  const optional: QuestionnaireQuestion[] = [];
  const platform = raw.platform ?? raw.targetPlatform;
  const outcome = raw.outcome ?? raw.targetOutcome;
  const deliveryRaw = raw.delivery ?? raw.target;
  if (platform === undefined) {
    mandatory.push(question("Environment", "Which target platform should discovery use?", [
      { label: "Windows" },
      { label: "Linux" },
      { label: "macOS" },
      { label: "Browser" },
      { label: "Any / managed" },
    ]));
  }
  if (outcome === undefined) {
    mandatory.push(question("Outcome", "What outcome must the future product deliver?", [
      { label: "Local workspace delivery" },
      { label: "Staging delivery" },
      { label: "Protected production delivery" },
    ]));
  }
  const delivery = deliveryRaw === undefined ? "local" : deliveryRaw;
  if (deliveryRaw === undefined) {
    mandatory.push(question("Delivery", "Which delivery target should be previewed?", [
      { label: "Local" },
      { label: "Staging" },
      { label: "Production" },
    ]));
  }
  const isLocal = delivery === "local" || deliveryRaw === "local";
  const source = raw.source ?? raw.sourceControl;
  const cloud = raw.cloud ?? raw.cloudAccount;
  if (!isLocal && source !== undefined && isRecord(source)) {
    if (source.owner === undefined || source.repo === undefined) {
      mandatory.push(question("Source", "Provide the exact source owner and repository reference.", [
        { label: "Use the supplied source reference" },
      ], "Only an exact owner/repository is needed; no account enumeration or raw credential is requested."));
    }
    if (source.visibility === undefined) {
      mandatory.push(question("Source", "Is the exact source public or private?", [
        { label: "Private — scoped read" },
        { label: "Public — anonymous read" },
      ]));
    }
  }
  if (!isLocal && cloud === undefined && raw.managedEnvironment !== true) {
    mandatory.push(question("Cloud", "Which existing cloud account, project and region should discovery use?", [
      { label: "Use an existing managed environment" },
      { label: "Provide a scoped account reference" },
    ], "A scoped account reference is required before any cloud probe; no universal account credentials are requested."));
  }
  if (delivery === "production" && raw.protectedReviewer === undefined && raw.protectedEnvironment === undefined) {
    mandatory.push(question("Reviewer", "Who is the mandatory reviewer for the protected production deployment?", [
      { label: "Use the named release reviewer" },
      { label: "Choose a reduced local delivery target" },
    ], "A later human reviewer cannot be hidden or bypassed. An unattended reduced target must be explicit before handoff."));
  }
  if (!isLocal) {
    optional.push(question("Environment", "Prefer an existing managed environment for unattended delivery?", [
      { label: "Yes — prefer managed" },
      { label: "No — use the scoped target" },
    ], "This is an optional choice. It never grants provider permissions or replaces a required reviewer."));
  }
  return { mandatory, optional };
}

/** Build the existing questionnaire shape without opening a second conversation. */
export function previewProductEnvironmentIntake(raw: unknown): ProductEnvironmentIntakePreview {
  const questions = previewQuestions(raw);
  const knownFacts: string[] = [];
  const proposedDefaults = ["Prefer a pre-existing managed environment when one is available."];
  if (isRecord(raw)) {
    const platform = raw.platform ?? raw.targetPlatform;
    const outcome = raw.outcome ?? raw.targetOutcome;
    const delivery = raw.delivery ?? raw.target;
    if (typeof platform === "string" && platform.trim()) knownFacts.push(`Platform: ${platform.trim()}`);
    if (typeof outcome === "string" && outcome.trim()) knownFacts.push(`Outcome: ${outcome.trim()}`);
    if (typeof delivery === "string" && delivery.trim()) knownFacts.push(`Delivery: ${delivery.trim()}`);
    if (raw.managedEnvironment === true) {
      knownFacts.push("Managed environment: preferred");
      proposedDefaults.push("Do not duplicate implicit TLS, DNS, storage, backup or test-account nodes.");
    }
    if (raw.budgetCap !== undefined) knownFacts.push("Budget cap: supplied");
  } else {
    knownFacts.push("No environment facts supplied yet.");
  }
  if ((raw as { delivery?: unknown } | null)?.delivery === "local" ||
      (raw as { target?: unknown } | null)?.target === "local") {
    proposedDefaults.push("Keep the delivery local; do not ask cloud questions.");
  }
  const contextLines = [
    "Known facts:",
    ...(knownFacts.length === 0 ? ["None yet."] : knownFacts),
    "Proposed defaults:",
    ...proposedDefaults,
    "Remaining mandatory questions:",
    ...(questions.mandatory.length === 0 ? ["None."] : questions.mandatory.map((entry) => entry.question)),
    "Optional choices:",
    ...(questions.optional.length === 0 ? ["None."] : questions.optional.map((entry) => entry.question)),
  ];
  const context = contextLines.join("\n");
  const mandatory = questions.mandatory.map((entry) => ({ ...entry, context }));
  const optional = questions.optional.map((entry) => ({ ...entry, context }));
  let contract: ProductEnvironmentContract | undefined;
  let complete = mandatory.length === 0;
  if (complete) {
    try {
      const created = createProductEnvironmentContract(raw);
      if (created.ok) {
        contract = created.value;
      } else {
        complete = false;
      }
    } catch {
      complete = false;
    }
  }
  const visibleMandatory = mandatory.slice(0, PRODUCT_ENVIRONMENT_LIMITS.maxQuestions);
  return {
    knownFacts,
    proposedDefaults,
    mandatoryQuestions: visibleMandatory,
    optionalQuestions: optional,
    complete,
    ...(contract === undefined ? {} : { contract }),
    remainingMandatoryQuestionCount: Math.max(0, mandatory.length - visibleMandatory.length),
  };
}

export function decodeProductEnvironmentIntake(
  raw: unknown,
): ProductEnvironmentResult<ProductEnvironmentIntake> {
  try {
    const answers = parseIntake(raw);
    const content = contractContent(answers);
    const contract: ProductEnvironmentContract = {
      ...content,
      digest: productEnvironmentContractDigest(content),
    };
    const knownFacts = [
      `Platform: ${answers.platform}`,
      `Outcome: ${answers.outcome}`,
      `Delivery: ${answers.delivery}`,
      `Mode: ${answers.mode}`,
      `Capabilities: ${answers.capabilities.length}`,
    ];
    const proposedDefaults = [
      answers.managedEnvironment
        ? "Use the pre-existing managed environment."
        : "Use only the explicit scoped capabilities in the contract.",
      answers.approvedFailureBehavior,
    ];
    return {
      ok: true,
      value: {
        answers,
        contract,
        knownFacts,
        proposedDefaults,
        mandatoryQuestions: [],
        optionalQuestions: [],
        complete: true,
      },
    };
  } catch (error) {
    return {
      ok: false,
      code: "invalid_environment",
      reason: error instanceof Error ? error.message : "invalid environment intake",
    };
  }
}

/** Render known facts/defaults/questions together for the existing handoff sheet. */
export function renderProductEnvironmentPreview(
  value: ProductEnvironmentContract | ProductEnvironmentIntake | ProductEnvironmentIntakePreview,
): string[] {
  const contract = "contract" in value ? value.contract : value as ProductEnvironmentContract;
  const preview = "contract" in value || "knownFacts" in value
    ? value as ProductEnvironmentIntakePreview
    : undefined;
  const lines: string[] = [];
  if (contract !== undefined) {
    lines.push(
      `Environment contract: ${contract.digest} (policy revision ${contract.policyRevision})`,
      `Platform/delivery/mode: ${contract.platform} / ${contract.delivery} / ${contract.mode}`,
      `Capabilities: ${contract.capabilities.length}`,
    );
    for (const capability of contract.capabilities) {
      lines.push(
        `- ${capability.id} [${capability.required ? "required" : "optional"}; ${capability.area}]`,
        `  owner=${capability.owner}; principal=${capability.expectedPrincipal}; target=${capability.resource ?? capability.target}`,
        `  operations=${capability.operations.join(",")}; cost=${capability.cost}; duration=${capability.duration}ms`,
        `  fallback=${capability.fallback}; evidence=${capability.evidence}`,
        ...(capability.dependsOn.length === 0 ? [] : [`  dependsOn=${capability.dependsOn.join(",")}`]),
        ...(capability.reviewer === undefined ? [] : [`  mandatoryReviewer=${capability.reviewer}`]),
      );
    }
  }
  if (preview !== undefined) {
    lines.push(
      "Known facts:",
      ...(preview.knownFacts.length === 0 ? ["None."] : preview.knownFacts),
      "Proposed defaults:",
      ...preview.proposedDefaults,
      "Remaining mandatory questions:",
      ...(preview.mandatoryQuestions.length === 0 ? ["None."] : preview.mandatoryQuestions.map((entry) => entry.question)),
      "Optional choices:",
      ...(preview.optionalQuestions.length === 0 ? ["None."] : preview.optionalQuestions.map((entry) => entry.question)),
    );
  }
  return lines;
}

/**
 * Dedupe repeated discovery prompts by their exact public question identity.
 * The host's existing questionnaire and handoff print dedupe remain the only
 * presentation paths; this helper is for callers that batch future previews.
 */
export function dedupeProductEnvironmentPrompts<T extends QuestionnaireQuestion>(
  prompts: readonly T[],
): T[] {
  const seen = new Set<string>();
  const result: T[] = [];
  for (const prompt of prompts) {
    const key = sha256([prompt.header ?? "", prompt.question, prompt.context ?? "", prompt.options]);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(prompt);
  }
  return result;
}

/**
 * Project the post-handoff state. A completed intake has no new questionnaire
 * or human-assessment state; existing answered history is not rewritten.
 */
export function finalizeProductEnvironmentHandoff(input: {
  intake: ProductEnvironmentIntake;
  ownerMessages?: readonly unknown[];
  questionnaireEntries?: readonly unknown[];
  humanAssessment?: unknown;
}): ProductEnvironmentResult<{
  finalized: true;
  ownerMessageCount: number;
  newQuestionnaire: [];
  newHumanAssessment: false;
  existingHumanAssessmentPreserved: boolean;
  humanAssessment: undefined;
}> {
  if (!input.intake.complete) {
    return { ok: false, code: "incomplete_environment", reason: "environment intake is not complete" };
  }
  if ((input.ownerMessages?.length ?? 0) !== 0) {
    return {
      ok: false,
      code: "policy_refused",
      reason: "a completed environment intake cannot finalize after a new owner message",
    };
  }
  const open = (input.questionnaireEntries ?? []).some((entry) => {
    if (!isRecord(entry)) return false;
    if (entry.status === "open") return true;
    if (entry.customType === "workflow-child-question") {
      if (!isRecord(entry.data)) return true;
      return !["answered", "cancelled", "expired"].includes(String(entry.data.status));
    }
    return false;
  });
  if (open) {
    return {
      ok: false,
      code: "policy_refused",
      reason: "a completed environment intake cannot finalize over an open questionnaire",
    };
  }
  return {
    ok: true,
    value: {
      finalized: true,
      ownerMessageCount: 0,
      newQuestionnaire: [],
      newHumanAssessment: false,
      existingHumanAssessmentPreserved: input.humanAssessment !== undefined,
      humanAssessment: undefined,
    },
  };
}

/** JSON Schema for the existing director_propose_roster product parameter. */
export const PRODUCT_ENVIRONMENT_PARAMETER_SCHEMA = {
  type: "object",
  properties: {
    version: { type: "integer", const: 1 },
    delivery: { type: "string", enum: ["local", "staging", "production"] },
    mode: { type: "string", enum: ["local-only", "private", "cloud", "protected-production"] },
    policyRevision: { type: "integer", minimum: 1 },
    platform: { type: "string", enum: ["windows", "linux", "macos", "browser", "any"] },
    outcome: { type: "string" },
    capabilities: {
      type: "array",
      maxItems: PRODUCT_ENVIRONMENT_LIMITS.maxCapabilities,
      items: {
        type: "object",
        properties: {
          id: { type: "string" },
          area: { type: "string" },
          owner: { type: "string" },
          expectedPrincipal: { type: "string" },
          target: { type: "string" },
          resource: { type: "string" },
          operations: { type: "array", items: { type: "string" }, minItems: 1 },
          required: { type: "boolean" },
          cost: { type: "number", minimum: 0 },
          duration: { type: "number", minimum: 0 },
          fallback: { type: "string" },
          evidence: { type: "string" },
          dependsOn: { type: "array", items: { type: "string" } },
          bindingId: { type: "string" },
          renewal: { type: "string", enum: ["managed", "manual", "none"] },
          reviewer: { type: "string" },
        },
        required: ["id", "target", "operations"],
        additionalProperties: false,
      },
    },
    budgetCap: { type: "number", minimum: 0 },
    approvedFailureBehavior: { type: "string" },
    digest: { type: "string" },
  },
  required: ["delivery", "mode", "policyRevision", "platform", "outcome", "capabilities", "digest"],
  additionalProperties: false,
} as const;

/** Founder-answer schema accepted beside the immutable environment contract. */
export const PRODUCT_ENVIRONMENT_INTAKE_PARAMETER_SCHEMA = {
  type: "object",
  properties: {
    schema: { type: "integer", const: 1 },
    platform: { type: "string" },
    targetPlatform: { type: "string" },
    outcome: { type: "string" },
    targetOutcome: { type: "string" },
    delivery: { type: "string" },
    target: { type: "string" },
    source: {
      type: "object",
      properties: {
        owner: { type: "string" },
        repo: { type: "string" },
        visibility: { type: "string", enum: ["public", "private"] },
        access: { type: "string", enum: ["anonymous", "read-only", "read-write"] },
        bindingId: { type: "string" },
        expectedPrincipal: { type: "string" },
      },
      required: ["owner", "repo"],
      additionalProperties: false,
    },
    sourceControl: {
      type: "object",
      properties: {
        owner: { type: "string" },
        repo: { type: "string" },
        visibility: { type: "string", enum: ["public", "private"] },
        access: { type: "string", enum: ["anonymous", "read-only", "read-write"] },
        bindingId: { type: "string" },
        expectedPrincipal: { type: "string" },
      },
      required: ["owner", "repo"],
      additionalProperties: false,
    },
    cloud: {
      type: "object",
      properties: {
        provider: { type: "string" },
        account: { type: "string" },
        region: { type: "string" },
        bindingId: { type: "string" },
        expectedPrincipal: { type: "string" },
      },
      required: ["provider", "account", "region"],
      additionalProperties: false,
    },
    cloudAccount: {
      type: "object",
      properties: {
        provider: { type: "string" },
        account: { type: "string" },
        region: { type: "string" },
        bindingId: { type: "string" },
        expectedPrincipal: { type: "string" },
      },
      required: ["provider", "account", "region"],
      additionalProperties: false,
    },
    protectedReviewer: { type: "string" },
    protectedEnvironment: {
      anyOf: [
        { type: "string" },
        {
          type: "object",
          properties: {
            name: { type: "string" },
            reviewer: { type: "string" },
            required: { type: "boolean" },
          },
          additionalProperties: false,
        },
      ],
    },
    capabilities: PRODUCT_ENVIRONMENT_PARAMETER_SCHEMA.properties.capabilities,
    plannedCapabilities: PRODUCT_ENVIRONMENT_PARAMETER_SCHEMA.properties.capabilities,
    areas: { type: "array", items: { type: "string" }, maxItems: PRODUCT_ENVIRONMENT_LIMITS.maxAreas },
    integrations: { type: "array", items: { type: "string" }, maxItems: PRODUCT_ENVIRONMENT_LIMITS.maxAreas },
    managedEnvironment: { type: "boolean" },
    budgetCap: { type: "number", minimum: 0 },
    approvedFailureBehavior: { type: "string" },
    credentialRefs: {
      type: "array",
      maxItems: PRODUCT_ENVIRONMENT_LIMITS.maxCapabilities,
      items: {
        type: "object",
        properties: {
          bindingId: { type: "string" },
          profileRef: { type: "string" },
          expectedPrincipal: { type: "string" },
        },
        required: ["bindingId", "profileRef"],
        additionalProperties: false,
      },
    },
  },
  additionalProperties: false,
} as const;
