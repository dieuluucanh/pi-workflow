/**
 * Workflow Extension — session lineage (pure helpers).
 *
 * The `workflow-child` custom entry is owned by `orchestrator-child-contract.ts`
 * (one reader/validator, next to the v3 `workflow-orchestrator-child` marker).
 * This module owns only the shared role/depth vocabulary and the pure
 * capability/prompt helpers both the contract and the child factory import.
 *
 * The lineage is what makes the Director tree explicit:
 *
 *   depth 0  root (the interactive session)
 *   depth 1  planner | orchestrator
 *   depth 2  reviewer | builder
 *
 * `reviewer` is a review-subsystem child (an isolated session), so it is a
 * spawnable role but not a `SessionRole` that carries a `workflow-child`
 * entry. Max depth is 2; no session at depth 2 may spawn anything.
 */

export type SessionRole = "planner" | "orchestrator" | "builder";
/** A role a parent may spawn. `reviewer` is spawned by the review subsystem. */
export type SpawnRole = SessionRole | "reviewer";
export type SessionDepth = 0 | 1 | 2;
export type SessionMode = "plan" | "orchestrator" | "build";

/** The `workflow-child` entry version. A new entry type starts at 1. */
export const WORKFLOW_CHILD_VERSION = 1 as const;
export const WORKFLOW_CHILD_MAX_DEPTH: SessionDepth = 2;

/**
 * Host-owned per-turn binding. Written by the parent through the live child
 * handle BEFORE each prompt, so a warm turn (answer/feedback/resume) can stamp
 * its report with the turn the parent actually admitted. This is its own entry
 * type with its own version: the creation-time `workflow-child` marker stays
 * v1 and never has to change.
 */
export const WORKFLOW_TURN_BINDING_ENTRY = "workflow-director-turn-binding";
export const DIRECTOR_TURN_BINDING_VERSION = 1 as const;

export interface DirectorTurnBinding {
  version: typeof DIRECTOR_TURN_BINDING_VERSION;
  rootSessionId: string;
  /** `nodeId ?? sessionId` of the child this turn belongs to. */
  childKey: string;
  role: "planner" | "orchestrator";
  runId?: string;
  rowRef?: string;
  milestoneRef?: string;
  attemptId: string;
  turnToken: string;
  revision: number;
  at: number;
}

/** The newest binding, or a typed refusal. An invalid newest binding wins. */
export type TurnBindingRead =
  | { kind: "ok"; binding: DirectorTurnBinding; entryId?: string }
  | { kind: "missing" }
  | { kind: "invalid"; reason: string; entryId?: string };

function bindingText(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > max) return undefined;
  return trimmed;
}

function bindingCount(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.min(value, 1_000_000)
    : 0;
}

/** Validate one binding entry payload. Pure; no I/O. */
export function parseDirectorTurnBinding(
  raw: unknown,
): { ok: true; value: DirectorTurnBinding } | { ok: false; reason: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, reason: "turn binding is not an object" };
  }
  const value = raw as Record<string, unknown>;
  if (value.version !== DIRECTOR_TURN_BINDING_VERSION) {
    return { ok: false, reason: `unsupported turn binding version ${String(value.version)}` };
  }
  const rootSessionId = bindingText(value.rootSessionId, 96);
  const childKey = bindingText(value.childKey, 200);
  const attemptId = bindingText(value.attemptId, 96);
  const turnToken = bindingText(value.turnToken, 200);
  if (!rootSessionId || !childKey || !attemptId || !turnToken) {
    return { ok: false, reason: "turn binding is incomplete" };
  }
  if (value.role !== "planner" && value.role !== "orchestrator") {
    return { ok: false, reason: "turn binding has an invalid role" };
  }
  const optional = (key: string, max: number): string | undefined => {
    if (value[key] === undefined) return undefined;
    return bindingText(value[key], max);
  };
  const runId = optional("runId", 96);
  const rowRef = optional("rowRef", 20);
  const milestoneRef = optional("milestoneRef", 200);
  const at = bindingCount(value.at);
  return {
    ok: true,
    value: {
      version: DIRECTOR_TURN_BINDING_VERSION,
      rootSessionId,
      childKey,
      role: value.role,
      ...(runId === undefined ? {} : { runId }),
      ...(rowRef === undefined ? {} : { rowRef }),
      ...(milestoneRef === undefined ? {} : { milestoneRef }),
      attemptId,
      turnToken,
      revision: bindingCount(value.revision),
      at,
    },
  };
}

/**
 * Read the NEWEST turn binding from a child branch. A missing binding is
 * `missing`; a newest binding that cannot be validated is `invalid` and grants
 * no authority — the reader never looks further back for an older turn.
 */
export function readNewestTurnBinding(
  entries: readonly unknown[],
): TurnBindingRead {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const record = entry as Record<string, unknown>;
    if (record.customType !== WORKFLOW_TURN_BINDING_ENTRY) continue;
    const entryId =
      typeof record.id === "string" && record.id.trim() ? record.id : undefined;
    const parsed = parseDirectorTurnBinding(record.data);
    if (parsed.ok) {
      return {
        kind: "ok",
        binding: parsed.value,
        ...(entryId === undefined ? {} : { entryId }),
      };
    }
    return {
      kind: "invalid",
      reason: parsed.reason,
      ...(entryId === undefined ? {} : { entryId }),
    };
  }
  return { kind: "missing" };
}

/**
 * The Plan-mode addendum for a Director roadmap. It is deliberately prose:
 * the roadmap is still an ordinary plan, reviewed and handed off normally.
 */
export const DIRECTOR_ROADMAP_NOTE = [
  "[DIRECTOR ROADMAP AUTHORING]",
  "This plan is the Director roadmap, not a single task.",
  "It must contain: phases/milestones that are each independently plannable;",
  "an explicit non-goals list; acceptance per milestone; and the filename",
  "<stamp>-director-<slug>.md.",
  "After the human approves it, the Director dispatches one Planner per",
  "milestone, then an Orchestrator per approved plan; the ordinary plan review",
  "and handoff still apply.",
].join("\n");

export const SESSION_ROLES: readonly SessionRole[] = [
  "planner",
  "orchestrator",
  "builder",
];

/**
 * True for the documented Director roadmap deliverable: a file under
 * `.pi/plans/` whose basename carries the `-director-` token.
 *
 * This is a NAMING check only. Director execution authority comes from the
 * persisted handoff `origin`, never from a filename.
 */
export function isDirectorRoadmapPath(planPath: unknown): boolean {
  if (typeof planPath !== "string" || !planPath.trim()) return false;
  const normalized = planPath.trim().replace(/\\/g, "/");
  const segments = normalized.split("/");
  const base = segments[segments.length - 1] ?? "";
  if (!/-director-/i.test(base)) return false;
  return (
    normalized.includes("/.pi/plans/") ||
    normalized.startsWith(".pi/plans/")
  );
}

export function isSessionRole(value: unknown): value is SessionRole {
  return (
    value === "planner" || value === "orchestrator" || value === "builder"
  );
}

/**
 * The role boundary at the execution gate. A coordinator tool never crosses
 * into a child, and only a planner owns the Plan↔Review revision tool.
 */
export function childRoleToolRefusal(
  role: SessionRole,
  tool: string,
): string | undefined {
  const name = tool.trim();
  if (!name) return undefined;
  const director = name.startsWith("director_");
  const orchestrator = name.startsWith("orchestrator_");
  if (role === "planner" && (orchestrator || director)) {
    return `a planner child cannot call ${name}; the Director owns orchestration.`;
  }
  if (
    role === "orchestrator" &&
    (director || name === "plan_revision_done")
  ) {
    return `an orchestrator child cannot call ${name}; its builders and the Director own those surfaces.`;
  }
  if (
    role === "builder" &&
    (director || orchestrator || name === "plan_revision_done")
  ) {
    return `a builder child cannot call ${name}; it is not the coordinator.`;
  }
  return undefined;
}

/**
 * The immutable child identity carried before the session starts. The contract
 * module validates it; this interface is the single shape both modules share.
 */
import type { AcceptanceManifest } from "./acceptance-manifest.ts";

export interface WorkflowChildContext {
  version: typeof WORKFLOW_CHILD_VERSION;
  role: SessionRole;
  /** 1 for a direct child of the root, 2 for a grandchild. */
  depth: 1 | 2;
  mode: SessionMode;
  /** Only a planner may run the Plan↔Review loop. */
  mayReview: boolean;
  /** Planner-only: the review on/off entitlement resolved at the root. */
  reviewRequired?: boolean;
  /** Workflow profile the parent selected; seeded when the child has no choice. */
  profile?: string;
  /** Only an orchestrator may bind and advance a run. */
  mayOrchestrate: boolean;
  /** Roles this session may spawn (empty at depth 2). */
  maySpawn: readonly SpawnRole[];
  /** The root session id; the mailbox/child-protocol key. */
  rootSessionId: string;
  parentSessionId: string;
  /** Worktree store root, when the session-worktree is enabled. */
  rootId?: string;
  /** This child's worktree node, when the session-worktree is enabled. */
  nodeId?: string;
  runId?: string;
  rowRef?: string;
  attemptId?: string;
  milestoneRef?: string;
  planPath?: string;
  planHash?: string;
  /** Exact reviewed requirements carried to a nested Orchestrator. */
  acceptanceManifest?: AcceptanceManifest;
  createdAt: number;
}

export interface SessionCapabilities {
  role: SessionRole;
  mode: SessionMode;
  mayReview: boolean;
  mayOrchestrate: boolean;
  maySpawn: readonly SpawnRole[];
}

/** Capabilities are a property of the role, never of the caller's prose. */
export function childCapabilities(role: SessionRole): SessionCapabilities {
  switch (role) {
    case "planner":
      return {
        role,
        mode: "plan",
        mayReview: true,
        mayOrchestrate: false,
        maySpawn: ["reviewer"],
      };
    case "orchestrator":
      return {
        role,
        mode: "orchestrator",
        mayReview: false,
        mayOrchestrate: true,
        maySpawn: ["builder"],
      };
    case "builder":
      return {
        role,
        mode: "build",
        mayReview: false,
        mayOrchestrate: false,
        maySpawn: [],
      };
  }
}

/**
 * The role-specific system addendum. Kept bounded and prose-only: the row
 * contract and the execution gate are the permission source, never this text.
 */
export function buildWorkflowChildSystemPrompt(
  context: WorkflowChildContext,
): string {
  const caps = childCapabilities(context.role);
  const identity = [
    `You are the ${context.role} child session of a Workflow Director run.`,
    `role=${context.role} depth=${context.depth} mode=${caps.mode}` +
      (context.milestoneRef ? ` milestone=${context.milestoneRef}` : "") +
      (context.runId ? ` run=${context.runId}` : "") +
      (context.rowRef ? ` row=${context.rowRef}` : "") +
      ".",
    "You work only on the assignment in this turn. The parent owns the run, the",
    "index and Git history; you never commit or push.",
  ];

  switch (context.role) {
    case "planner":
      return [
        ...identity,
        "Plan the assigned milestone only; do not implement it.",
        "Write the plan with `write` under `.pi/plans/`; that directory is the",
        "only writable project path in this mode. Use `read`, `grep`, `find`,",
        "`ls` and `explore` for research.",
        "Use the `questionnaire` tool for every clarification. The questions go",
        "to the Director, not to a human; answers arrive as a follow-up. Do not",
        "invent answers or ask a second question while one is open.",
        "Review Mode may run. If a reviewer revision turn opens, use",
        "`plan_revision_done` exactly once per note; never claim `applied`",
        "without changing the plan body.",
        "Stop with `plan_ready` after the plan settles. Never execute the plan,",
        "never commit, and never open a human handoff.",
      ].join("\n");
    case "orchestrator":
      return [
        ...identity,
        "You own the approved plan for this milestone. Call `orchestrator_start`",
        "with one row per plan step; the plan text is the source, not this prose.",
        "Dispatch one Build child at a time, wait for its report, and accept a",
        "row only from host-observed evidence. Prefer delegation over doing the",
        "work yourself; keep the full Build-equivalent capability only to",
        "inspect, verify, unblock and finish the milestone.",
        "Never commit, never push, and leave every change in the worktree.",
        "`requiredGit` rows are unavailable to a nested orchestrator.",
        "The host emits the authoritative terminal report from the run record;",
        "finish with your row report naming accepted/disposed rows, unresolved",
        "reasons and bounded commit requests. Do not ask for routine approval.",
      ].join("\n");
    case "builder":
      return [
        ...identity,
        "Work only on this row. Create a task-local `workflow_todo` list before",
        "the first mutation, keep it current, and mark a step done only when it",
        "is fully verified.",
        "You are not the coordinator: do not start a run, do not dispatch a",
        "child, and do not adopt a plan. The row contract is the only permission",
        "source; a forbidden tool or shell shape is a refusal, not a retry.",
        "Do not commit. Stop with a concise summary and a `## Not done` section",
        "naming anything unfinished, refused or blocked.",
      ].join("\n");
  }
}
