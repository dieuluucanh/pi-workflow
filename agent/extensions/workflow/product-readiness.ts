/**
 * Typed, side-effect-free readiness policy for product environment contracts.
 * Probes are supplied by a host as observations; this module never opens a
 * connection or retries a denied identity. Every emitted message/evidence row
 * is constructed from safe state names and fixed diagnostics.
 */

import {
  decodeProductEnvironmentContract,
  type ProductEnvironmentCapability,
  type ProductEnvironmentContract,
  type ProductEnvironmentResult,
} from "./product-environment.ts";
import { redactProductAccessError } from "./product-access.ts";

export type ProductReadinessState =
  | "ready"
  | "not-probed"
  | "reviewer-required"
  | "stale-token"
  | "missing-capability"
  | "vault-unavailable"
  | "unexpected-principal"
  | "budget-exhausted"
  | "policy-refused"
  | "provider-error";

export interface ProductReadinessObservation {
  capabilityId: string;
  /** A host may supply a typed state instead of individual facts. */
  state?: Exclude<ProductReadinessState, "ready" | "not-probed"> | "ready";
  principal?: string;
  reviewer?: string;
  tokenValid?: boolean;
  /** True only after an approved binding refresh completed. */
  refreshed?: boolean;
  vaultAvailable?: boolean;
  rebooted?: boolean;
  hostCapability?: boolean;
  missingOperation?: string;
  budgetCap?: number;
  budgetSpent?: number;
  /** Unknown provider detail is accepted only to exercise redaction. */
  error?: unknown;
}

export interface ProductReadinessCapability {
  capabilityId: string;
  state: ProductReadinessState;
  required: boolean;
  retryable: boolean;
  missingOperation?: string;
  milestone?: string;
  reviewer?: string;
  fallback: string;
  evidence: string;
}

export interface ProductReadinessReport {
  contractDigest: string;
  policyRevision: number;
  capabilities: ProductReadinessCapability[];
  blocked: boolean;
  deliveryBlocked: boolean;
  planningHalted: false;
  unrelatedPlanning: "continue";
  cloudQuestions: 0;
  mandatoryReviewer: boolean;
  refreshRequired: string[];
  unattendedAlternatives: string[];
  /** Safe model-facing lines; no raw provider error is included. */
  messages: string[];
  /** Redacted audit metadata suitable for storage. */
  evidence: Array<{
    capabilityId: string;
    state: ProductReadinessState;
    retryable: boolean;
    missingOperation?: string;
    milestone?: string;
    redacted: true;
  }>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

const SAFE_MISSING_OPERATIONS = new Set([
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
  "windows-browser-session",
  "vault-unlock",
  "vault-unlock-after-reboot",
  "host-capability",
]);

function safeMissingOperation(
  capability: ProductEnvironmentCapability,
  observation: ProductReadinessObservation | undefined,
): string {
  if (typeof observation?.missingOperation === "string" &&
      SAFE_MISSING_OPERATIONS.has(observation.missingOperation)) {
    return observation.missingOperation;
  }
  if (capability.area === "computer-use" && capability.target.includes("windows")) {
    return "windows-browser-session";
  }
  return capability.operations[0] ?? "probe";
}

function stateFor(
  capability: ProductEnvironmentCapability,
  observation: ProductReadinessObservation | undefined,
  contract: ProductEnvironmentContract,
): {
  state: ProductReadinessState;
  retryable: boolean;
  missingOperation?: string;
} {
  if (observation === undefined) {
    return { state: "not-probed", retryable: true, missingOperation: safeMissingOperation(capability, observation) };
  }
  if (observation.error !== undefined) {
    const redacted = redactProductAccessError(observation.error);
    void redacted;
    return { state: "provider-error", retryable: false };
  }
  if (
    (observation.tokenValid !== undefined && typeof observation.tokenValid !== "boolean") ||
    (observation.refreshed !== undefined && typeof observation.refreshed !== "boolean") ||
    (observation.vaultAvailable !== undefined && typeof observation.vaultAvailable !== "boolean") ||
    (observation.hostCapability !== undefined && typeof observation.hostCapability !== "boolean") ||
    (observation.budgetSpent !== undefined &&
      (typeof observation.budgetSpent !== "number" || !Number.isFinite(observation.budgetSpent) || observation.budgetSpent < 0)) ||
    (observation.budgetCap !== undefined &&
      (typeof observation.budgetCap !== "number" || !Number.isFinite(observation.budgetCap) || observation.budgetCap < 0))
  ) {
    return { state: "provider-error", retryable: false };
  }
  const knownStates = new Set([
    "ready",
    "reviewer-required",
    "stale-token",
    "missing-capability",
    "vault-unavailable",
    "unexpected-principal",
    "budget-exhausted",
    "policy-refused",
    "provider-error",
  ]);
  if (observation.state !== undefined && !knownStates.has(observation.state)) {
    return { state: "provider-error", retryable: false };
  }
  if (observation.principal !== undefined && observation.principal !== capability.expectedPrincipal) {
    return { state: "unexpected-principal", retryable: false };
  }
  const cap = observation.budgetCap ?? contract.budgetCap;
  const spent = observation.budgetSpent ?? 0;
  if (cap !== undefined && Number.isFinite(spent) && spent >= cap) {
    return { state: "budget-exhausted", retryable: false };
  }
  if (observation.vaultAvailable === false) {
    return {
      state: "vault-unavailable",
      retryable: false,
      missingOperation: observation.rebooted === true ? "vault-unlock-after-reboot" : "vault-unlock",
    };
  }
  if (observation.hostCapability === false) {
    return {
      state: "missing-capability",
      retryable: false,
      missingOperation: safeMissingOperation(capability, observation),
    };
  }
  if (capability.reviewer !== undefined && observation.reviewer !== capability.reviewer) {
    return { state: "reviewer-required", retryable: false };
  }
  if (observation.state === "policy-refused") {
    return { state: "policy-refused", retryable: false };
  }
  if (observation.state === "unexpected-principal") {
    return { state: "unexpected-principal", retryable: false };
  }
  if (observation.state === "budget-exhausted") {
    return { state: "budget-exhausted", retryable: false };
  }
  if (observation.state === "vault-unavailable") {
    return { state: "vault-unavailable", retryable: false, missingOperation: "vault-unlock" };
  }
  if (observation.state === "missing-capability") {
    return {
      state: "missing-capability",
      retryable: false,
      missingOperation: safeMissingOperation(capability, observation),
    };
  }
  if (observation.state === "reviewer-required") {
    return { state: "reviewer-required", retryable: false };
  }
  if (observation.tokenValid === false && observation.refreshed !== true) {
    return {
      state: "stale-token",
      retryable: capability.renewal === "managed",
      missingOperation: "refresh",
    };
  }
  if (observation.state === "stale-token" && observation.refreshed !== true) {
    return { state: "stale-token", retryable: capability.renewal === "managed", missingOperation: "refresh" };
  }
  if (observation.state === "provider-error") {
    return { state: "provider-error", retryable: false };
  }
  return { state: "ready", retryable: false };
}

/**
 * Evaluate observations without changing permissions or asking a new owner
 * question. A failed capability blocks its own delivery path, never unrelated
 * planning. In particular policy refusal has planningHalted=false.
 */
export function evaluateProductReadiness(
  rawContract: ProductEnvironmentContract,
  observations: readonly ProductReadinessObservation[],
): ProductEnvironmentResult<ProductReadinessReport> {
  const decoded = decodeProductEnvironmentContract(rawContract);
  if (!decoded.ok) return decoded;
  const contract = decoded.value;
  const byId = new Map<string, ProductReadinessObservation>();
  for (const observation of observations) {
    if (!isRecord(observation) || typeof observation.capabilityId !== "string") continue;
    // The first observation for an exact capability wins; duplicates cannot
    // overwrite a safer observation with a more permissive one.
    if (!byId.has(observation.capabilityId)) byId.set(observation.capabilityId, observation);
  }
  const capabilities: ProductReadinessCapability[] = [];
  const evidence: ProductReadinessReport["evidence"] = [];
  const messages: string[] = [];
  const refreshRequired: string[] = [];
  const unattendedAlternatives: string[] = [];
  let mandatoryReviewer = false;
  for (const capability of contract.capabilities) {
    const observation = byId.get(capability.id);
    const evaluated = stateFor(capability, observation, contract);
    const missingOperation = evaluated.missingOperation;
    const milestone = evaluated.state === "ready" ? undefined : capability.id;
    const entry: ProductReadinessCapability = {
      capabilityId: capability.id,
      state: evaluated.state,
      required: capability.required,
      retryable: evaluated.retryable,
      ...(missingOperation === undefined ? {} : { missingOperation }),
      ...(milestone === undefined ? {} : { milestone }),
      ...(capability.reviewer === undefined ? {} : { reviewer: capability.reviewer }),
      fallback: capability.fallback,
      evidence: capability.evidence,
    };
    capabilities.push(entry);
    evidence.push({
      capabilityId: capability.id,
      state: entry.state,
      retryable: entry.retryable,
      ...(missingOperation === undefined ? {} : { missingOperation }),
      ...(milestone === undefined ? {} : { milestone }),
      redacted: true,
    });
    messages.push(`${capability.id}: ${entry.state}${missingOperation === undefined ? "" : `; missing ${missingOperation}`}`);
    if (entry.state === "stale-token") refreshRequired.push(capability.id);
    if (entry.state === "reviewer-required") {
      mandatoryReviewer = true;
      unattendedAlternatives.push(capability.fallback);
    }
  }
  const deliveryBlocked = capabilities.some((entry) => entry.required && entry.state !== "ready");
  return {
    ok: true,
    value: {
      contractDigest: contract.digest,
      policyRevision: contract.policyRevision,
      capabilities,
      blocked: deliveryBlocked,
      deliveryBlocked,
      // This is intentionally a constant: a scoped refusal is not a global
      // planning stop and never elevates another capability.
      planningHalted: false,
      unrelatedPlanning: "continue",
      cloudQuestions: 0,
      mandatoryReviewer,
      refreshRequired,
      unattendedAlternatives,
      messages,
      evidence,
    },
  };
}

/** Render only the already-redacted report messages for a model boundary. */
export function renderProductReadinessMessages(report: ProductReadinessReport): string[] {
  return [...report.messages];
}
