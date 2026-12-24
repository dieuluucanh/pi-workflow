/**
 * Workflow Extension — one Director root selection and resolver.
 *
 * An operator model/profile/role gesture at the Director root is a property of
 * the WHOLE managed tree, not just the root session. This module owns the
 * bounded, immutable snapshot that is distributed to every live owner and
 * persisted alongside the root's workflow state:
 *
 *   { version, revision, rootSessionId, origin, profile, profileExplicit,
 *     roles: { planner: {provider,id,thinking}, ... }, override? }
 *
 * It deliberately carries NO credentials, prompts or tool definitions. Role
 * identity (tools, prompts, permissions) stays local to each session; only the
 * provider/model/thinking assignment per role travels.
 *
 * Pure and I/O-light, like profiles.ts / roles.ts. The caller supplies the
 * already profile-overlaid base roles and a clamp callback (which consults the
 * host registry); this module never reads files or an SDK.
 */

import type { Role, RoleModel, ThinkingLevel } from "./roles.ts";
import { isValidThinkingLevel } from "./roles.ts";

export const DIRECTOR_SELECTION_VERSION = 1 as const;

/** Custom transcript entry that carries the inherited selection to a child. */
export const WORKFLOW_DIRECTOR_SELECTION_ENTRY =
  "workflow-director-selection";

export type DirectorSelectionOrigin =
  | "profile"
  | "profile-none"
  | "role-edit"
  | "role-use"
  | "role-auto"
  | "model-select"
  | "thinking-select"
  | "launch"
  | "restore";

export const DIRECTOR_SELECTION_ORIGINS: readonly DirectorSelectionOrigin[] = [
  "profile",
  "profile-none",
  "role-edit",
  "role-use",
  "role-auto",
  "model-select",
  "thinking-select",
  "launch",
  "restore",
];

export interface DirectorSelectionModel {
  provider: string;
  id: string;
  thinking?: string;
}

/**
 * Tree-wide routing/thinking override layered ON TOP of the profile/base role
 * assignments. `/role use X` is a role route, an explicit `/model` choice is a
 * model route, and an explicit thinking selection is a level override.
 */
export interface DirectorSelectionOverride {
  routing?:
    | { kind: "role"; role: string }
    | { kind: "model"; provider: string; id: string };
  thinking?: ThinkingLevel;
}

export interface DirectorSelectionSnapshot {
  version: typeof DIRECTOR_SELECTION_VERSION;
  revision: number;
  rootSessionId: string;
  origin: DirectorSelectionOrigin;
  profile: string | null;
  profileExplicit: boolean;
  /** Effective provider/model/thinking per role, already override-resolved. */
  roles: Record<string, DirectorSelectionModel>;
  override?: DirectorSelectionOverride;
  at: number;
}

export interface DirectorSelectionApplyResult {
  ok: boolean;
  role?: string;
  sessionId?: string;
  revision?: number;
  changed: boolean;
  outcome: "applied" | "unchanged" | "pending" | "finishing" | "refused";
  from?: string;
  applied?: DirectorSelectionModel;
  requested?: DirectorSelectionModel;
  error?: string;
  reason?: string;
  /** Results delivered to descendants owned by this session. */
  descendants?: DirectorSelectionApplyResult[];
}

export type DirectorSelectionBuildResult =
  | { ok: true; selection: DirectorSelectionSnapshot }
  | { ok: false; error: string };

function cleanString(value: unknown, max = 200): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > max) return undefined;
  return trimmed;
}

function sanitizeModel(raw: unknown): DirectorSelectionModel | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  const provider = cleanString(record.provider);
  const id = cleanString(record.id, 300);
  if (!provider || !id) return undefined;
  const thinkingRaw =
    typeof record.thinking === "string" ? record.thinking.trim() : undefined;
  const thinking =
    thinkingRaw && isValidThinkingLevel(thinkingRaw) ? thinkingRaw : undefined;
  return {
    provider,
    id,
    ...(thinking === undefined ? {} : { thinking }),
  };
}

export function sameDirectorSelectionModel(
  left: DirectorSelectionModel | undefined,
  right: DirectorSelectionModel | undefined,
): boolean {
  if (!left && !right) return true;
  if (!left || !right) return false;
  return (
    left.provider === right.provider &&
    left.id === right.id &&
    (left.thinking ?? "") === (right.thinking ?? "")
  );
}

export function selectionModelLabel(
  model: DirectorSelectionModel | undefined,
): string {
  if (!model) return "unknown";
  return `${model.provider}/${model.id}${model.thinking ? ` (${model.thinking})` : ""}`;
}

/**
 * Resolve one role's model from the snapshot, falling back to a case-insensitive
 * lookup. Returns undefined when the role has no assignment.
 */
export function roleModelForSelection(
  selection: DirectorSelectionSnapshot | undefined,
  role: string | undefined,
): DirectorSelectionModel | undefined {
  if (!selection || !role) return undefined;
  const target = role.trim().toLowerCase();
  if (!target) return undefined;
  for (const [name, model] of Object.entries(selection.roles)) {
    if (name.toLowerCase() === target) return model;
  }
  return undefined;
}

/**
 * Compare two selections by effective meaning (profile identity + role models
 * + override). Revision/origin/at are deliberately ignored, so reapplying an
 * identical choice is a no-op.
 */
export function sameDirectorSelection(
  left: DirectorSelectionSnapshot | undefined,
  right: DirectorSelectionSnapshot | undefined,
): boolean {
  if (!left && !right) return true;
  if (!left || !right) return false;
  if (left.rootSessionId !== right.rootSessionId) return false;
  if (left.profile !== right.profile) return false;
  if (left.profileExplicit !== right.profileExplicit) return false;
  const leftNames = Object.keys(left.roles).sort();
  const rightNames = Object.keys(right.roles).sort();
  if (leftNames.join("|") !== rightNames.join("|")) return false;
  for (const name of leftNames) {
    if (!sameDirectorSelectionModel(left.roles[name], right.roles[name])) {
      return false;
    }
  }
  const leftOverride = JSON.stringify(left.override ?? null);
  const rightOverride = JSON.stringify(right.override ?? null);
  return leftOverride === rightOverride;
}

function sanitizeOverride(
  raw: unknown,
): DirectorSelectionOverride | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  let routing: DirectorSelectionOverride["routing"];
  if (record.routing && typeof record.routing === "object") {
    const r = record.routing as Record<string, unknown>;
    if (r.kind === "role") {
      const role = cleanString(r.role, 120);
      if (role) routing = { kind: "role", role };
    } else if (r.kind === "model") {
      const provider = cleanString(r.provider);
      const id = cleanString(r.id, 300);
      if (provider && id) routing = { kind: "model", provider, id };
    }
  }
  const thinkingRaw =
    typeof record.thinking === "string" ? record.thinking.trim() : undefined;
  const thinking =
    thinkingRaw && isValidThinkingLevel(thinkingRaw) ? thinkingRaw : undefined;
  if (!routing && !thinking) return undefined;
  return {
    ...(routing ? { routing } : {}),
    ...(thinking ? { thinking } : {}),
  };
}

/**
 * Resolve the bounded role-model snapshot for one root selection.
 *
 * `roles` are the profile-overlaid BASE roles (role identity + profile model
 * overrides, without any tree-wide override). The override is layered on top:
 *   - role route: every role uses the named role's effective model + thinking;
 *   - model route: every role uses the chosen provider/id while preserving its
 *     own thinking level (clamped to the chosen model);
 *   - thinking: applies the chosen level to every role, clamped per model.
 */
export function buildDirectorSelection(input: {
  revision: number;
  rootSessionId: string;
  origin: DirectorSelectionOrigin;
  profile: string | null;
  profileExplicit: boolean;
  roles: readonly Role[];
  override?: DirectorSelectionOverride;
  clamp?: (
    model: { provider: string; id: string },
    level: ThinkingLevel,
  ) => ThinkingLevel;
  at?: number;
}): DirectorSelectionBuildResult {
  if (!Number.isFinite(input.revision) || input.revision < 0) {
    return {
      ok: false,
      error: "the selection revision must be a non-negative number",
    };
  }
  const rootSessionId = cleanString(input.rootSessionId, 200);
  if (!rootSessionId) {
    return { ok: false, error: "the root session identity is required" };
  }
  if (!DIRECTOR_SELECTION_ORIGINS.includes(input.origin)) {
    return {
      ok: false,
      error: `unsupported selection origin ${String(input.origin)}`,
    };
  }
  const clamp =
    input.clamp ??
    ((_model: { provider: string; id: string }, level: ThinkingLevel) => level);

  const base: Record<string, DirectorSelectionModel> = {};
  for (const role of input.roles) {
    const name = cleanString(role?.name, 120);
    const model = sanitizeModel(role?.model);
    if (!name || !model) continue;
    base[name.toLowerCase()] = model;
  }
  if (Object.keys(base).length === 0) {
    return { ok: false, error: "no role model is configured" };
  }

  const override = sanitizeOverride(input.override);
  const routedRole =
    override?.routing?.kind === "role"
      ? base[override.routing.role.trim().toLowerCase()]
      : undefined;
  if (override?.routing?.kind === "role" && !routedRole) {
    return {
      ok: false,
      error: `role "${override.routing.role}" has no effective model`,
    };
  }

  const roles: Record<string, DirectorSelectionModel> = {};
  for (const [name, model] of Object.entries(base)) {
    let requestedModel: { provider: string; id: string } = {
      provider: model.provider,
      id: model.id,
    };
    if (override?.routing?.kind === "model") {
      requestedModel = {
        provider: override.routing.provider,
        id: override.routing.id,
      };
    } else if (override?.routing?.kind === "role" && routedRole) {
      requestedModel = { provider: routedRole.provider, id: routedRole.id };
    }
    let rawThinking: ThinkingLevel = "medium";
    if (override?.thinking) {
      rawThinking = override.thinking;
    } else if (override?.routing?.kind === "role" && routedRole) {
      const routedLevel = routedRole.thinking ?? model.thinking;
      if (routedLevel && isValidThinkingLevel(routedLevel)) {
        rawThinking = routedLevel;
      }
    } else if (model.thinking && isValidThinkingLevel(model.thinking)) {
      rawThinking = model.thinking;
    }
    const thinking = clamp(requestedModel, rawThinking);
    roles[name] = {
      provider: requestedModel.provider,
      id: requestedModel.id,
      ...(thinking ? { thinking } : {}),
    };
  }

  return {
    ok: true,
    selection: {
      version: DIRECTOR_SELECTION_VERSION,
      revision: Math.trunc(input.revision),
      rootSessionId,
      origin: input.origin,
      profile:
        input.profile === null ? null : cleanString(input.profile, 200) ?? null,
      profileExplicit: input.profileExplicit === true,
      roles,
      ...(override === undefined ? {} : { override }),
      at: input.at ?? Date.now(),
    },
  };
}

/** Validate untrusted restored/transmitted selection data. */
export function parseDirectorSelection(
  raw: unknown,
): { ok: true; value: DirectorSelectionSnapshot } | { ok: false; reason: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, reason: "selection is not an object" };
  }
  const record = raw as Record<string, unknown>;
  if (record.version !== DIRECTOR_SELECTION_VERSION) {
    return {
      ok: false,
      reason: `unsupported selection version ${String(record.version)}`,
    };
  }
  if (
    typeof record.revision !== "number" ||
    !Number.isFinite(record.revision) ||
    record.revision < 0
  ) {
    return { ok: false, reason: "invalid selection revision" };
  }
  const rootSessionId = cleanString(record.rootSessionId, 200);
  if (!rootSessionId) {
    return { ok: false, reason: "missing root session identity" };
  }
  const origin = record.origin;
  if (
    typeof origin !== "string" ||
    !(DIRECTOR_SELECTION_ORIGINS as readonly string[]).includes(origin)
  ) {
    return { ok: false, reason: "invalid selection origin" };
  }
  if (record.profile !== null && typeof record.profile !== "string") {
    return { ok: false, reason: "invalid selection profile" };
  }
  const profile =
    record.profile === null ? null : cleanString(record.profile, 200) ?? null;
  if (typeof record.profileExplicit !== "boolean") {
    return { ok: false, reason: "invalid profileExplicit flag" };
  }
  if (
    !record.roles ||
    typeof record.roles !== "object" ||
    Array.isArray(record.roles)
  ) {
    return { ok: false, reason: "selection roles are missing" };
  }
  const entries = Object.entries(record.roles as Record<string, unknown>);
  if (entries.length === 0 || entries.length > 32) {
    return { ok: false, reason: "selection roles are out of bounds" };
  }
  const roles: Record<string, DirectorSelectionModel> = {};
  for (const [name, rawModel] of entries) {
    if (!/^[a-z0-9_-]{1,64}$/i.test(name)) {
      return { ok: false, reason: "invalid role name in selection" };
    }
    const model = sanitizeModel(rawModel);
    if (!model) {
      return { ok: false, reason: `invalid model for role ${name}` };
    }
    roles[name.toLowerCase()] = model;
  }
  const override = sanitizeOverride(record.override);
  const at =
    typeof record.at === "number" && Number.isFinite(record.at)
      ? record.at
      : 0;
  return {
    ok: true,
    value: {
      version: DIRECTOR_SELECTION_VERSION,
      revision: Math.trunc(record.revision),
      rootSessionId,
      origin: origin as DirectorSelectionOrigin,
      profile,
      profileExplicit: record.profileExplicit,
      roles,
      ...(override === undefined ? {} : { override }),
      at,
    },
  };
}

/** Append the validated selection entry to a child branch. */
export function writeDirectorSelectionEntry(
  writer: { appendCustomEntry(customType: string, data?: unknown): string },
  selection: DirectorSelectionSnapshot,
): boolean {
  try {
    writer.appendCustomEntry(WORKFLOW_DIRECTOR_SELECTION_ENTRY, selection);
    return true;
  } catch {
    return false;
  }
}

/**
 * Read the newest VALID selection entry from a branch. A corrupt newest entry
 * is skipped in favour of an older valid one; no entry returns undefined.
 */
export function readDirectorSelectionFromBranch(
  entries: readonly unknown[],
): DirectorSelectionSnapshot | undefined {
  if (!Array.isArray(entries)) return undefined;
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (!entry || typeof entry !== "object") continue;
    const record = entry as Record<string, unknown>;
    if (
      record.type !== "custom" ||
      record.customType !== WORKFLOW_DIRECTOR_SELECTION_ENTRY
    ) {
      continue;
    }
    const parsed = parseDirectorSelection(record.data);
    if (parsed.ok) return parsed.value;
  }
  return undefined;
}

/** Convert one snapshot role model into the mutable RoleModel shape. */
export function asRoleModel(
  model: DirectorSelectionModel | undefined,
): RoleModel | undefined {
  if (!model) return undefined;
  return {
    provider: model.provider,
    id: model.id,
    thinking: (model.thinking ?? "medium") as ThinkingLevel,
  };
}

/** Outcome wording used in a consolidated root notice / audit entry. */
export function describeSelectionOutcome(
  role: string,
  result: DirectorSelectionApplyResult,
): string {
  const requested = selectionModelLabel(result.requested);
  const applied = selectionModelLabel(result.applied);
  const from = result.from || "unknown";
  switch (result.outcome) {
    case "applied":
      return `${role}: ${requested}${applied !== requested ? ` → applied ${applied}` : ""} (from ${from})`;
    case "unchanged":
      return `${role}: unchanged (${applied || requested})`;
    case "pending":
      return `${role}: ${requested} pending for its next eligible request (keeps ${from})`;
    case "finishing":
      return `${role}: finishing; its successor will use ${requested}`;
    case "refused":
      return `${role}: refused ${requested} — kept ${from}${result.error ? ` (${result.error})` : ""}`;
  }
}
