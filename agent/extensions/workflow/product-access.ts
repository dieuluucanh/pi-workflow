/**
 * Host-owned scoped access broker for future product environment contracts.
 *
 * The broker accepts typed intents only. It has no shell, filesystem, secret
 * read, resource enumeration, or arbitrary provider method. The host adapter
 * resolves private bindings internally; raw provider responses and errors are
 * redacted before they can become model messages or stored evidence.
 */

import {
  decodeProductEnvironmentContract,
  type ProductEnvironmentCapability,
  type ProductEnvironmentContract,
  type ProductEnvironmentOperation,
  type ProductEnvironmentRenewal,
  type ProductEnvironmentResult,
} from "./product-environment.ts";

export const PRODUCT_ACCESS_EVIDENCE_VERSION = 1 as const;

export interface ProductAccessBinding {
  bindingId: string;
  /** The contract and policy this private binding was approved for. */
  contractDigest: string;
  policyRevision: number;
  principal: string;
  resource: string;
  operations: ProductEnvironmentOperation[];
  /** A secure profile/binding reference, never a token or secret value. */
  credentialRef: string;
  renewal: ProductEnvironmentRenewal;
  refreshable: boolean;
  expiresAt: number;
  budgetCap?: number;
  temporary?: boolean;
}

export interface ProductAccessBindingInput {
  bindingId: string;
  contractDigest: string;
  policyRevision: number;
  principal: string;
  resource: string;
  operations: ProductEnvironmentOperation[];
  credentialRef: string;
  renewal?: ProductEnvironmentRenewal;
  refreshable?: boolean;
  expiresAt: number;
  budgetCap?: number;
  temporary?: boolean;
}

export type ProductAccessBindingMetadata = Omit<
  ProductAccessBinding,
  "credentialRef" | "temporary"
>;

export interface ProductAccessHostIntent {
  contractDigest: string;
  policyRevision: number;
  capabilityId: string;
  bindingId: string;
  operation: ProductEnvironmentOperation;
  resource: string;
  expectedPrincipal: string;
  artifactDigest?: string;
}

export interface ProductAccessIntent {
  contract: ProductEnvironmentContract;
  capabilityId: string;
  bindingId: string;
  operation: ProductEnvironmentOperation;
  resource: string;
  now: number;
  /** Required for deploy/publish/sign; binds the exact immutable artifact. */
  artifactDigest?: string;
  budgetSpent?: number;
  /** The human reviewer for a capability that declares one. */
  reviewer?: string;
}

export interface ProductAccessHostAdapter {
  /** Perform one already-authorized typed operation. */
  perform(intent: ProductAccessHostIntent): Promise<unknown>;
  /** Refresh through the host's approved binding; never accepts a raw token. */
  refresh?(
    bindingId: string,
    intent: ProductAccessHostIntent,
  ): Promise<unknown>;
}

export interface ProductAccessReceipt {
  version: typeof PRODUCT_ACCESS_EVIDENCE_VERSION;
  action: ProductEnvironmentOperation;
  actor: string;
  target: string;
  outcome: "redacted-success";
  at: number;
  artifactDigest?: string;
  evidence: string;
}

export interface ProductAccessEvidence {
  version: typeof PRODUCT_ACCESS_EVIDENCE_VERSION;
  action: ProductEnvironmentOperation | "authorize" | "refresh" | "release";
  bindingId?: string;
  capabilityId?: string;
  target?: string;
  outcome: "success" | "refused" | "refreshed" | "released";
  at: number;
  code?: string;
  reason?: string;
  artifactDigest?: string;
}

export type ProductAccessCode =
  | "invalid"
  | "contract-mismatch"
  | "capability-not-found"
  | "binding-not-found"
  | "policy-refused"
  | "unexpected-principal"
  | "scope-mismatch"
  | "reviewer-required"
  | "stale-token"
  | "vault-unavailable"
  | "budget-exhausted"
  | "provider-error";

export interface ProductAccessFailure {
  ok: false;
  code: ProductAccessCode;
  reason: string;
  refreshAvailable?: boolean;
}

export type ProductAccessResult<T> =
  | { ok: true; value: T }
  | ProductAccessFailure;

export interface RedactedProductAccessError {
  code: "provider-error";
  reason: "The scoped access operation failed; sensitive provider detail was redacted.";
}

/**
 * Redact every unknown provider error to a fixed safe value. Safe policy
 * refusals are constructed by this module and never need to pass through this
 * function with their original message.
 */
export function redactProductAccessError(_error: unknown): RedactedProductAccessError {
  return {
    code: "provider-error",
    reason: "The scoped access operation failed; sensitive provider detail was redacted.",
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function boundedText(value: unknown, field: string, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim();
  if (!normalized || normalized.length > max || /[\u0000-\u001f\u007f]/.test(normalized)) {
    return undefined;
  }
  return normalized;
}

function validId(value: unknown): value is string {
  const normalized = boundedText(value, "id", 96);
  return normalized !== undefined && /^[A-Za-z0-9](?:[A-Za-z0-9._/-]*[A-Za-z0-9])?$/.test(normalized);
}

function validPrincipal(value: unknown): value is string {
  const normalized = boundedText(value, "principal", 256);
  return normalized !== undefined && /^[A-Za-z0-9][A-Za-z0-9._@/:+-]*$/.test(normalized);
}

function validDigest(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/i.test(value);
}

function validCredentialRef(value: unknown): value is string {
  const ref = boundedText(value, "credentialRef", 512);
  if (ref === undefined || /[\s=&?]/.test(ref)) return false;
  // A reference may name a vault/profile, but raw key/value material and
  // common secret-bearing fields are not accepted as a binding reference.
  return !/(?:password|private[_-]?key|access[_-]?key|session[_-]?cookie)/i.test(ref);
}

function validOperation(value: unknown): value is ProductEnvironmentOperation {
  return typeof value === "string" && [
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
  ].includes(value);
}

function sameOperations(
  left: readonly ProductEnvironmentOperation[],
  right: readonly ProductEnvironmentOperation[],
): boolean {
  return left.length === right.length && left.every((entry, index) => entry === right[index]);
}

function metadata(binding: ProductAccessBinding): ProductAccessBindingMetadata {
  return {
    bindingId: binding.bindingId,
    contractDigest: binding.contractDigest,
    policyRevision: binding.policyRevision,
    principal: binding.principal,
    resource: binding.resource,
    operations: [...binding.operations],
    renewal: binding.renewal,
    refreshable: binding.refreshable,
    expiresAt: binding.expiresAt,
    ...(binding.budgetCap === undefined ? {} : { budgetCap: binding.budgetCap }),
  };
}

function refusal(
  code: ProductAccessCode,
  reason: string,
  refreshAvailable = false,
): ProductAccessFailure {
  return {
    ok: false,
    code,
    reason,
    ...(refreshAvailable ? { refreshAvailable: true } : {}),
  };
}

/** Validate and clone one private host binding. No secret value is retained. */
export function createProductAccessBinding(
  input: ProductAccessBindingInput,
): ProductAccessResult<ProductAccessBinding> {
  if (!validId(input.bindingId)) return refusal("invalid", "bindingId is invalid");
  if (!validDigest(input.contractDigest)) return refusal("invalid", "contractDigest is invalid");
  if (!Number.isSafeInteger(input.policyRevision) || input.policyRevision < 1) {
    return refusal("invalid", "policyRevision is invalid");
  }
  if (!validPrincipal(input.principal)) return refusal("invalid", "principal is invalid");
  const resource = boundedText(input.resource, "resource", 1_000);
  if (resource === undefined) return refusal("invalid", "resource is invalid");
  if (!Array.isArray(input.operations) || input.operations.length === 0 ||
      input.operations.length > 16 || !input.operations.every(validOperation)) {
    return refusal("invalid", "operations must be a bounded registered list");
  }
  if (new Set(input.operations).size !== input.operations.length) {
    return refusal("invalid", "operations contains a duplicate");
  }
  if (!validCredentialRef(input.credentialRef)) {
    return refusal("invalid", "credentialRef must be a secure reference");
  }
  if (!Number.isFinite(input.expiresAt) || input.expiresAt < 0) {
    return refusal("invalid", "expiresAt is invalid");
  }
  const renewal = input.renewal ?? "managed";
  if (!["managed", "manual", "none"].includes(renewal)) {
    return refusal("invalid", "renewal is invalid");
  }
  if (input.budgetCap !== undefined &&
      (!Number.isFinite(input.budgetCap) || input.budgetCap < 0)) {
    return refusal("invalid", "budgetCap is invalid");
  }
  return {
    ok: true,
    value: {
      bindingId: input.bindingId,
      contractDigest: input.contractDigest,
      policyRevision: input.policyRevision,
      principal: input.principal,
      resource,
      operations: [...input.operations],
      credentialRef: input.credentialRef,
      renewal,
      refreshable: input.refreshable ?? renewal === "managed",
      expiresAt: input.expiresAt,
      ...(input.budgetCap === undefined ? {} : { budgetCap: input.budgetCap }),
      ...(input.temporary === true ? { temporary: true } : {}),
    },
  };
}

export interface ProductAccessBroker {
  authorize(intent: ProductAccessIntent): Promise<ProductAccessResult<ProductAccessReceipt>>;
  refresh(intent: ProductAccessIntent): Promise<ProductAccessResult<ProductAccessBindingMetadata>>;
  release(bindingId: string, now: number): ProductAccessResult<ProductAccessBindingMetadata>;
  evidence(): readonly ProductAccessEvidence[];
}

function capabilityFor(
  contract: ProductEnvironmentContract,
  capabilityId: string,
): ProductEnvironmentCapability | undefined {
  return contract.capabilities.find((entry) => entry.id === capabilityId);
}

function hostIntent(
  contract: ProductEnvironmentContract,
  capability: ProductEnvironmentCapability,
  intent: ProductAccessIntent,
): ProductAccessHostIntent {
  return {
    contractDigest: contract.digest,
    policyRevision: contract.policyRevision,
    capabilityId: capability.id,
    bindingId: intent.bindingId,
    operation: intent.operation,
    resource: intent.resource,
    expectedPrincipal: capability.expectedPrincipal,
    ...(intent.artifactDigest === undefined ? {} : { artifactDigest: intent.artifactDigest }),
  };
}

function evidenceForRefusal(
  intent: ProductAccessIntent,
  code: ProductAccessCode,
  reason: string,
  contract: ProductEnvironmentContract,
  registeredBindingId?: string,
): ProductAccessEvidence {
  const capability = capabilityFor(contract, intent.capabilityId);
  return {
    version: PRODUCT_ACCESS_EVIDENCE_VERSION,
    action: validOperation(intent.operation) ? intent.operation : "authorize",
    ...(registeredBindingId === undefined ? {} : { bindingId: registeredBindingId }),
    ...(capability === undefined ? {} : { capabilityId: capability.id }),
    ...(capability === undefined ? {} : { target: capability.resource ?? capability.target }),
    outcome: "refused",
    at: Number.isFinite(intent.now) && intent.now >= 0 ? intent.now : 0,
    code,
    reason,
    ...(validDigest(intent.artifactDigest) ? { artifactDigest: intent.artifactDigest } : {}),
  };
}

/**
 * Create an in-memory broker around a host adapter. The binding array is a
 * private host-owned table; callers receive metadata/receipts only, never the
 * credentialRef or raw provider result.
 */
export function createProductAccessBroker(input: {
  contract: ProductEnvironmentContract;
  bindings: readonly ProductAccessBinding[];
  host: ProductAccessHostAdapter;
}): ProductAccessBroker {
  const decoded = decodeProductEnvironmentContract(input.contract);
  if (!decoded.ok) {
    throw new Error("a valid environment contract is required");
  }
  const contract = decoded.value;
  const bindings = new Map<string, ProductAccessBinding>();
  for (const binding of input.bindings) {
    const cloned = createProductAccessBinding(binding);
    if (!cloned.ok) throw new Error("invalid private access binding");
    if (bindings.has(cloned.value.bindingId)) throw new Error("duplicate private access binding");
    bindings.set(cloned.value.bindingId, cloned.value);
  }
  const evidence: ProductAccessEvidence[] = [];

  function recordRefusal(intent: ProductAccessIntent, result: ProductAccessFailure): void {
    const registeredBindingId = typeof intent.bindingId === "string"
      ? bindings.get(intent.bindingId)?.bindingId
      : undefined;
    evidence.push(evidenceForRefusal(intent, result.code, result.reason, contract, registeredBindingId));
  }

  function validate(
    intent: ProductAccessIntent,
    allowStale = false,
  ): { capability: ProductEnvironmentCapability; binding: ProductAccessBinding } | ProductAccessFailure {
    if (!isRecord(intent)) return refusal("invalid", "intent must be an object");
    if (!Number.isFinite(intent.now) || intent.now < 0) {
      return refusal("invalid", "intent time is invalid");
    }
    const observed = decodeProductEnvironmentContract(intent.contract);
    if (!observed.ok || observed.value.digest !== contract.digest ||
        observed.value.policyRevision !== contract.policyRevision) {
      return refusal("contract-mismatch", "the intent contract or policy revision does not match");
    }
    const capability = capabilityFor(contract, intent.capabilityId);
    if (capability === undefined) return refusal("capability-not-found", "capability is not in the contract");
    const binding = bindings.get(intent.bindingId);
    if (binding === undefined) return refusal("binding-not-found", "binding is not registered");
    if (binding.contractDigest !== contract.digest || binding.policyRevision !== contract.policyRevision) {
      return refusal("contract-mismatch", "binding belongs to another contract or policy revision");
    }
    if (binding.principal !== capability.expectedPrincipal) {
      return refusal("unexpected-principal", "the binding principal does not match the expected scoped principal");
    }
    const resource = capability.resource ?? capability.target;
    if (intent.resource !== resource || binding.resource !== resource) {
      return refusal("scope-mismatch", "the exact target resource does not match the contract");
    }
    if (!capability.operations.includes(intent.operation) || !binding.operations.includes(intent.operation)) {
      return refusal("policy-refused", "the operation is outside the approved capability or binding scope");
    }
    if (!allowStale && intent.now >= binding.expiresAt) {
      return refusal("stale-token", "the binding token is stale; use the approved refresh path", binding.refreshable);
    }
    const cap = binding.budgetCap ?? contract.budgetCap;
    const spent = intent.budgetSpent ?? 0;
    if (!Number.isFinite(spent) || spent < 0) return refusal("invalid", "budgetSpent is invalid");
    if (cap !== undefined && spent >= cap) {
      return refusal("budget-exhausted", "the approved budget is exhausted; no paid upgrade is authorized");
    }
    if (capability.reviewer !== undefined && intent.reviewer !== capability.reviewer) {
      return refusal("reviewer-required", "the named protected-environment reviewer is mandatory");
    }
    if (intent.artifactDigest !== undefined && !validDigest(intent.artifactDigest)) {
      return refusal("invalid", "artifactDigest must be an immutable sha256 digest");
    }
    if (["deploy", "publish", "sign"].includes(intent.operation) && intent.artifactDigest === undefined) {
      return refusal("invalid", "an immutable artifact digest is required for this operation");
    }
    return { capability, binding };
  }

  return {
    async authorize(intent) {
      if (!isRecord(intent)) return refusal("invalid", "intent must be an object");
      const checked = validate(intent);
      if ("ok" in checked && checked.ok === false) {
        recordRefusal(intent, checked);
        return checked;
      }
      if (!("capability" in checked)) return refusal("invalid", "access validation failed");
      const { capability, binding } = checked;
      try {
        const observed = await input.host.perform(hostIntent(contract, capability, intent));
        // A host may return a principal for its own audit, but it is not
        // trusted as a substitute for the expected principal. Never retain the
        // rest of the provider response.
        if (isRecord(observed) && typeof observed.principal === "string" &&
            observed.principal !== capability.expectedPrincipal) {
          const result = refusal("unexpected-principal", "the provider returned an unexpected principal");
          recordRefusal(intent, result);
          return result;
        }
        const receipt: ProductAccessReceipt = {
          version: PRODUCT_ACCESS_EVIDENCE_VERSION,
          action: intent.operation,
          actor: capability.expectedPrincipal,
          target: intent.resource,
          outcome: "redacted-success",
          at: intent.now,
          ...(intent.artifactDigest === undefined ? {} : { artifactDigest: intent.artifactDigest }),
          evidence: `${capability.id}-${intent.now.toString(36)}`,
        };
        evidence.push({
          version: PRODUCT_ACCESS_EVIDENCE_VERSION,
          action: intent.operation,
          bindingId: binding.bindingId,
          capabilityId: capability.id,
          target: intent.resource,
          outcome: "success",
          at: intent.now,
          ...(intent.artifactDigest === undefined ? {} : { artifactDigest: intent.artifactDigest }),
        });
        return { ok: true, value: receipt };
      } catch (error) {
        const redacted = redactProductAccessError(error);
        const result = refusal(redacted.code, redacted.reason);
        recordRefusal(intent, result);
        return result;
      }
    },

    async refresh(intent) {
      if (!isRecord(intent)) return refusal("invalid", "intent must be an object");
      const checked = validate(intent, true);
      if ("ok" in checked && checked.ok === false) {
        recordRefusal(intent, checked);
        return checked;
      }
      if (!("capability" in checked)) return refusal("invalid", "refresh validation failed");
      const { capability, binding } = checked;
      if (!binding.refreshable || binding.renewal !== "managed" || typeof input.host.refresh !== "function") {
        const result = refusal("policy-refused", "this binding does not permit managed refresh");
        recordRefusal(intent, result);
        return result;
      }
      try {
        const observed = await input.host.refresh(binding.bindingId, hostIntent(contract, capability, intent));
        if (!isRecord(observed)) {
          const result = refusal("provider-error", redactProductAccessError(observed).reason);
          recordRefusal(intent, result);
          return result;
        }
        const principal = observed.principal;
        const expiresAt = observed.expiresAt;
        if (typeof principal === "string" && principal !== capability.expectedPrincipal) {
          const result = refusal("unexpected-principal", "refresh returned an unexpected principal");
          recordRefusal(intent, result);
          return result;
        }
        if (typeof expiresAt !== "number" || !Number.isFinite(expiresAt) || expiresAt <= intent.now) {
          const result = refusal("provider-error", redactProductAccessError(observed).reason);
          recordRefusal(intent, result);
          return result;
        }
        // Only expiry metadata is updated. The credential reference and all
        // identity/scope fields remain exactly the same authorized binding.
        binding.expiresAt = expiresAt;
        const result: ProductAccessResult<ProductAccessBindingMetadata> = {
          ok: true,
          value: metadata(binding),
        };
        evidence.push({
          version: PRODUCT_ACCESS_EVIDENCE_VERSION,
          action: "refresh",
          bindingId: binding.bindingId,
          capabilityId: capability.id,
          target: intent.resource,
          outcome: "refreshed",
          at: intent.now,
        });
        return result;
      } catch (error) {
        const redacted = redactProductAccessError(error);
        const result = refusal(redacted.code, redacted.reason);
        recordRefusal(intent, result);
        return result;
      }
    },

    release(bindingId, now) {
      const binding = bindings.get(bindingId);
      if (binding === undefined) return refusal("binding-not-found", "binding is not registered");
      if (!Number.isFinite(now) || now < 0) return refusal("invalid", "release time is invalid");
      if (binding.temporary !== true) {
        return refusal("policy-refused", "shared user credentials are never revoked automatically");
      }
      bindings.delete(bindingId);
      const result: ProductAccessResult<ProductAccessBindingMetadata> = {
        ok: true,
        value: metadata(binding),
      };
      evidence.push({
        version: PRODUCT_ACCESS_EVIDENCE_VERSION,
        action: "release",
        bindingId,
        outcome: "released",
        at: now,
      });
      return result;
    },

    evidence() {
      return evidence.map((entry) => ({ ...entry }));
    },
  };
}
