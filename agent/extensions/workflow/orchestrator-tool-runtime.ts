/**
 * Workflow Extension — parent tool adapters.
 *
 * `orchestrator-tools.ts` describes the seven tools; this module validates the
 * model's input and calls the extension services. There is no event-sourced
 * fallback: start binds the run, dispatch launches one fresh child, continue
 * admits one bounded repair round on a retained reported child, status reads
 * the record, retry re-dispatches the stored instruction as a fresh child,
 * abort stops the child and accept closes one row only through the
 * identity/revision/evidence gate.
 */

import {
  MAX_STEPS,
  ORCHESTRATOR_TOOLS,
  type OrchestratorToolName,
} from "./orchestrator-tools.ts";
import {
  MAX_REPAIR_CHARS,
  normalizeOrchestratorChildContract,
} from "./orchestrator-child-contract.ts";
import type {
  OrchestratorRun,
  OrchestratorRunAcceptanceCriterion,
  OrchestratorRunStep,
} from "./orchestrator-run.ts";
import {
  MAX_ACCEPTANCE_REVIEWS,
  MAX_ACCEPTANCE_REVIEW_CHARS,
  normalizeAcceptanceReviews,
  parseAcceptanceCheck,
} from "./orchestrator-run.ts";
import type { AcceptanceRequest } from "./orchestrator-accept.ts";
import {
  STATUS_DETAIL_MAX_PAGE,
  STATUS_DETAIL_MAX_PAGE_SIZE,
} from "./orchestrator-status.ts";
import {
  compareVerificationObligations,
  extractVerificationObligations,
  restoreVerificationObligationContract,
  type VerificationObligationContract,
} from "./orchestrator-obligations.ts";

export const TOOL_ADAPTER_SCHEMA_VERSION = 9 as const;
export const MAX_TOOL_TEXT = 2_000;
const MAX_ABORT_REASON_CHARS = 500;
const MAX_ACCEPT_EVIDENCE_CHARS = 2_000;
const MAX_ACCEPT_OVERRIDE_CHARS = 500;

/** A model-supplied workspace declaration, before the resolver runs. */
export interface WorkspaceDeclarationInput {
  id?: string;
  path: string;
}

/** Parent-only custody release (no work round, never acceptance). */
export interface ReleaseRequest {
  rowRef: string;
  expectedRunId: string;
  expectedAttemptId: string | null;
  expectedRevision: number;
}

export interface SkipRequest {
  rowRef: string;
  expectedRunId: string;
  expectedAttemptId: string | null;
  expectedRevision: number;
  kind: "policy_undone" | "dependency_blocked" | "unresolved";
  reason: string;
  remainingChecks?: string[];
}

import {
  parseAcceptanceManifest,
  validateAcceptanceManifestRoster,
  type AcceptanceManifest,
} from "./acceptance-manifest.ts";

export interface ParentToolPorts {
  /** The model-driven run record, when one is bound. */
  run: () => OrchestratorRun | undefined;
  /** Render the current run and its last child reports. */
  statusText: () => string;
  /**
   * Read-only paged retrieval of one row/attempt's retained evidence. The
   * adapter validates the selector bounds; the formatter validates the actual
   * row/attempt identity and never falls back to a different row.
   */
  statusDetail?: (input: {
    rowRef: string;
    attemptId?: string;
    page?: number;
    pageSize?: number;
  }) =>
    | { ok: true; text: string; details: Record<string, unknown> }
    | { ok: false; code: string; text: string };
  /** Dispatch one row with the parent's complete instruction. */
  dispatch: (input: {
    rowRef?: string;
    instructions: string;
    cwd?: string;
    /** Explicit fresh retry; a reported same-row child is released first. */
    fresh?: boolean;
  }) => Promise<
    | { ok: true; text: string; details: Record<string, unknown> }
    | { ok: false; code: string; text: string }
  >;
  /** Bind the run: validate roots, normalize steps, record the rows. */
  start: (input: {
    planPath?: string;
    title?: string;
    steps?: readonly OrchestratorRunStep[];
    workspaces?: readonly WorkspaceDeclarationInput[];
    acceptanceManifest?: AcceptanceManifest;
  }) => Promise<
    | { ok: true; text: string; details: Record<string, unknown> }
    | { ok: false; code: string; text: string }
  >;
  /** Stop the live child; never accepts a row and never rewrites a report. */
  abort?: (input: { reason: string }) => Promise<
    | { ok: true; text: string; details?: Record<string, unknown> }
    | { ok: false; code: string; text: string }
  >;
  /** The acceptance gate; the adapter validates shape and delegates the rest. */
  accept?: (input: AcceptanceRequest) => Promise<
    | { ok: true; text: string; details: Record<string, unknown> }
    | { ok: false; code: string; text: string }
  >;
  /** Release a report-ready child without spending a round. */
  release?: (input: ReleaseRequest) => Promise<
    | { ok: true; text: string; details: Record<string, unknown> }
    | { ok: false; code: string; text: string }
  >;
  /** Record an authoritative undone disposition (never an acceptance). */
  skip?: (input: SkipRequest) => Promise<
    | { ok: true; text: string; details: Record<string, unknown> }
    | { ok: false; code: string; text: string }
  >;
  /** Put one open row on a durable, nonterminal hold. */
  hold?: (input: {
    rowRef: string;
    cause: "custody" | "preflight" | "host" | "prerequisite";
    outstanding: readonly string[];
    note?: string;
    expectedRevision: number;
  }) => Promise<
    | { ok: true; text: string; details: Record<string, unknown> }
    | { ok: false; code: string; text: string }
  >;
  /** Parent-only run-level resume through the shared checked operation. */
  resumeRun?: (input: {
    expectedRunId?: string;
    pauseId?: string;
    note?: string;
  }) => Promise<
    | { ok: true; text: string; details: Record<string, unknown> }
    | { ok: false; code: string; text: string }
  >;
  /** Parent-selected scoped instruction to the current Builder. */
  steer?: (input: {
    text: string;
    expectedRunId?: string;
    rowRef?: string;
    expectedAttemptId?: string;
  }) => Promise<
    | { ok: true; text: string; details: Record<string, unknown> }
    | { ok: false; code: string; text: string }
  >;
  /** Recheck/clear a hold; never starts a child, accepts or spends a round. */
  resumeRow?: (input: {
    rowRef: string;
    expectedHoldId?: string;
    expectedRevision: number;
    evidence?: string;
  }) => Promise<
    | { ok: true; text: string; details: Record<string, unknown> }
    | { ok: false; code: string; text: string }
  >;
  /** Register a linked recovery row for closed work; launches nothing. */
  recover?: (input: {
    sourceRunId: string;
    sourceRef: string;
    sourceAttemptId: string | null;
    sourceRevision: number;
    remainingWork: string;
  }) => Promise<
    | { ok: true; text: string; details: Record<string, unknown> }
    | { ok: false; code: string; text: string }
  >;
  /**
   * Continue a retained report-ready child: the SAME admission the operator
   * resume uses. The wrapper never allocates a round or bypasses validation.
   */
  continueWork?: (input: { rowRef?: string; repair?: string }) => Promise<
    | { ok: true; text: string; details: Record<string, unknown> }
    | { ok: false; code: string; text: string }
  >;
  /**
   * Durable store for pending reviewed verification obligations (survives
   * rejected starts, reload and recovery). Optional for pure unit harnesses.
   */
  obligations?: {
    load?: () => unknown;
    save?: (value: unknown) => void;
  };
  now?: () => number;
  /** Why this session may not orchestrate right now. */
  eligible?: () => string | undefined;
  /** Why starting is unavailable (works before a run is bound). */
  startEligible?: () =>
    | string
    | { code: string; text: string }
    | undefined;
}

export type ParentToolOutcome =
  | {
      ok: true;
      tool: OrchestratorToolName;
      text: string;
      details: Record<string, unknown>;
    }
  | { ok: false; tool: string; text: string; code: string };

export interface ParentToolRegistrar {
  registerTool(definition: {
    name: string;
    label: string;
    description: string;
    parameters: Record<string, unknown>;
    execute: (
      toolCallId: string,
      params: Record<string, unknown>,
    ) => Promise<{
      content: Array<{ type: "text"; text: string }>;
      details: Record<string, unknown>;
    }>;
  }): void;
}

export interface ParentToolRuntime {
  call(name: OrchestratorToolName, params: unknown): Promise<ParentToolOutcome>;
  register(registrar: ParentToolRegistrar): { registered: string[]; refused: string | null };
}

function bounded(value: string, max = MAX_TOOL_TEXT): string {
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`;
}

function asParams(raw: unknown): Record<string, unknown> {
  return raw && typeof raw === "object" && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {};
}

function asWorkspaces(raw: unknown): WorkspaceDeclarationInput[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const workspaces: WorkspaceDeclarationInput[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const record = entry as Record<string, unknown>;
    const path = typeof record.path === "string" ? record.path.trim() : "";
    if (!path) continue;
    const id = typeof record.id === "string" ? record.id.trim() : "";
    workspaces.push({ ...(id ? { id } : {}), path });
  }
  return workspaces.length > 0 ? workspaces.slice(0, 8) : undefined;
}

/** True when the step object supplied any row-contract field at all. */
function stepSuppliesContract(record: Record<string, unknown>): boolean {
  return (
    record.hardConstraints !== undefined ||
    record.forbiddenTools !== undefined ||
    record.shellQuarantine !== undefined ||
    record.commitPolicy !== undefined
  );
}

/**
 * A supplied row contract or acceptance checklist must never be silently
 * dropped. Structural errors are reported by the adapter before `start` runs;
 * the mandatory-tool rule is checked by the child tool policy at start and
 * again at dispatch.
 */
export function toolStepsInputError(raw: unknown): string | undefined {
  if (!Array.isArray(raw)) return undefined;
  for (const [index, entry] of raw.entries()) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const record = entry as Record<string, unknown>;
    if (stepSuppliesContract(record)) {
      const parsed = normalizeOrchestratorChildContract(record);
      if (!parsed.ok) {
        return `Step ${index + 1} has an invalid row contract: ${parsed.reason}.`;
      }
    }
    if (record.acceptance === undefined) continue;
    try {
      normalizeToolAcceptance(record.acceptance);
    } catch (error) {
      return `Step ${index + 1} has an invalid acceptance criterion: ${
        error instanceof Error ? error.message : String(error)
      }.`;
    }
  }
  return undefined;
}

/** Normalize a step's declared required Git artifact (all three fields). */
function normalizeToolRequiredGit(
  raw: unknown,
): { branch: string; firstParent: string; source: string } | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  const branch = typeof record.branch === "string" ? record.branch.trim() : "";
  const firstParent =
    typeof record.firstParent === "string" ? record.firstParent.trim() : "";
  const source = typeof record.source === "string" ? record.source.trim() : "";
  if (!branch || !firstParent || !source) return undefined;
  return { branch, firstParent, source };
}

/** Keep every declared prerequisite so ledger validation can reject an invalid edge. */
function normalizeStepDependsOn(record: Record<string, unknown>): string[] {
  if (!Array.isArray(record.dependsOn)) return [];
  return [
    ...new Set(
      record.dependsOn
        .map((ref) => String(ref ?? "").trim())
        .filter((ref) => ref.length > 0),
    ),
  ];
}

/** Accept `string` or `{text, workspace?, contract fields?}`; drop empty text. */
/**
 * `requiredGit` is retired. Reject it explicitly (even malformed) instead of
 * letting step normalization silently drop it, so an old model call cannot
 * believe it created a typed Git obligation.
 */
export function retiredRequiredGitRefusal(raw: unknown): string | undefined {
  if (!Array.isArray(raw)) return undefined;
  for (const step of raw) {
    if (step && typeof step === "object" && !Array.isArray(step) && "requiredGit" in step) {
      return "`requiredGit` is retired: do the Git work with ordinary Builder tools, then delegate or accept ordinary work. Nothing was started.";
    }
  }
  return undefined;
}

export function normalizeToolSteps(raw: unknown): OrchestratorRunStep[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const steps: OrchestratorRunStep[] = [];
  for (const [index, entry] of raw.entries()) {
    if (typeof entry === "string") {
      const text = entry.replace(/\s+/g, " ").trim();
      if (text) steps.push(text);
      continue;
    }
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const record = entry as Record<string, unknown>;
    const text =
      typeof record.text === "string" ? record.text.replace(/\s+/g, " ").trim() : "";
    if (!text) continue;
    const workspace =
      typeof record.workspace === "string" ? record.workspace.trim() : "";
    const contract = stepSuppliesContract(record)
      ? normalizeOrchestratorChildContract(record)
      : undefined;
    const acceptance = normalizeToolAcceptance(record.acceptance);
    const dependsOn = normalizeStepDependsOn(record);
    const requiredGit = normalizeToolRequiredGit(record.requiredGit);
    steps.push({
      text,
      ...(workspace ? { workspace } : {}),
      ...(requiredGit ? { requiredGit } : {}),
      ...(contract?.ok
        ? {
            hardConstraints: contract.contract.hardConstraints,
            forbiddenTools: contract.contract.forbiddenTools,
            shellQuarantine: contract.contract.shellQuarantine,
            commitPolicy: contract.contract.commitPolicy,
          }
        : {}),
      ...(acceptance ? { acceptance } : {}),
      ...(dependsOn.length > 0 ? { dependsOn } : {}),
    });
  }
  return steps.length > 0 ? steps.slice(0, MAX_STEPS) : undefined;
}

/**
 * Accept string or `{id?, text, check?}` acceptance criteria.
 *
 * The `check` is decoded with `parseAcceptanceCheck` from the run module — the
 * same parser the restore path and the acceptance evaluator use — so a
 * criterion only reaches the run when the evaluator can verify it. A malformed
 * check throws; `toolStepsInputError` turns that into `code:"invalid"` before
 * the run mutates instead of dropping the criterion silently.
 */
export function normalizeToolAcceptance(
  raw: unknown,
): OrchestratorRunAcceptanceCriterion[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const items: OrchestratorRunAcceptanceCriterion[] = [];
  for (const entry of raw.slice(0, 50)) {
    if (typeof entry === "string") {
      const text = entry.replace(/\s+/g, " ").trim();
      if (text) items.push(text);
      continue;
    }
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const record = entry as Record<string, unknown>;
    const text =
      typeof record.text === "string" ? record.text.replace(/\s+/g, " ").trim() : "";
    if (!text) continue;
    const id = typeof record.id === "string" ? record.id.trim() : "";
    const check = parseAcceptanceCheck(record.check);
    items.push({
      ...(id ? { id } : {}),
      text,
      ...(check ? { check } : {}),
    });
  }
  return items.length > 0 ? items : undefined;
}

/**
 * Validate the raw `reviews` input before the gate sees it. Schema validation
 * already rejects unknown fields for a real model call; this keeps the direct
 * runtime call (tests, other adapters) equally strict and bounded.
 */
export function acceptanceReviewsInputError(raw: unknown): string | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) {
    return "`reviews` must be an array of {itemId, rationale} or {diagnosticId, rationale}.";
  }
  if (raw.length > MAX_ACCEPTANCE_REVIEWS) {
    return `\`reviews\` is bounded to ${MAX_ACCEPTANCE_REVIEWS} entries.`;
  }
  const seen = new Set<string>();
  for (const entry of raw) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      return "Every `reviews` entry must be an {itemId, rationale} or {diagnosticId, rationale} object.";
    }
    const record = entry as Record<string, unknown>;
    for (const key of Object.keys(record)) {
      if (key !== "itemId" && key !== "diagnosticId" && key !== "rationale") {
        return `\`reviews\` entry has an unknown field \`${key}\`.`;
      }
    }
    const itemId = typeof record.itemId === "string" ? record.itemId.trim() : "";
    const diagnosticId =
      typeof record.diagnosticId === "string" ? record.diagnosticId.trim() : "";
    const rationale =
      typeof record.rationale === "string" ? record.rationale.trim() : "";
    if (record.itemId !== undefined && record.diagnosticId !== undefined) {
      return "A `reviews` entry must name exactly one of `itemId` or `diagnosticId`, not both.";
    }
    if (record.itemId === undefined && record.diagnosticId === undefined) {
      return "A `reviews` entry must name exactly one of `itemId` or `diagnosticId`.";
    }
    if (record.itemId !== undefined && !itemId) {
      return "Every criterion review needs a non-empty `itemId`.";
    }
    if (record.diagnosticId !== undefined && !diagnosticId) {
      return "Every diagnostic review needs a non-empty `diagnosticId`.";
    }
    const target = itemId || diagnosticId;
    if (!rationale) {
      return `The review for \`${target}\` needs a non-empty \`rationale\`.`;
    }
    if (rationale.length > MAX_ACCEPTANCE_REVIEW_CHARS) {
      return `The review for \`${target}\` exceeds ${MAX_ACCEPTANCE_REVIEW_CHARS} characters.`;
    }
    if (seen.has(target)) {
      return `Duplicate review for \`${target}\`; record one rationale per target.`;
    }
    seen.add(target);
  }
  return undefined;
}

function recordPendingObligations(
  current: VerificationObligationContract | undefined,
  input: {
    steps: unknown;
    planPath?: string;
    title?: string;
    now: number;
  },
): VerificationObligationContract | undefined {
  const proposal = extractVerificationObligations(input.steps, {
    ...(input.planPath ? { planPath: input.planPath } : {}),
    ...(input.title ? { title: input.title } : {}),
    now: input.now,
  });
  if (!proposal.contract) {
    // A structurally unreadable check can still require that a machine check
    // exists for its criterion; preserve the previous binding rather than
    // dropping proof because the latest proposal was malformed.
    return current;
  }
  if (!current) return proposal.contract;
  // Merge only missing obligations; never let a rejected proposal replace or
  // weaken an already-bound check.
  const mergedSteps = current.steps.map((step) => ({ ...step, obligations: [...step.obligations] }));
  const findStep = (stepText: string) =>
    mergedSteps.find((step) => step.stepText === stepText);
  for (const proposedStep of proposal.contract.steps) {
    let target = findStep(proposedStep.stepText);
    if (!target) {
      target = { ...proposedStep, obligations: [...proposedStep.obligations] };
      mergedSteps.push(target);
      continue;
    }
    for (const obligation of proposedStep.obligations) {
      if (
        !target.obligations.some(
          (item) => item.criterionId === obligation.criterionId,
        )
      ) {
        target.obligations.push(obligation);
      }
    }
  }
  const body = {
    version: current.version,
    ...(current.planPath ? { planPath: current.planPath } : {}),
    ...(current.planDigest ? { planDigest: current.planDigest } : {}),
    ...(current.title ? { title: current.title } : {}),
    steps: mergedSteps,
  };
  const changed = JSON.stringify(mergedSteps) !== JSON.stringify(current.steps);
  return changed
    ? { ...body, contractId: `${current.contractId}:merged:${mergedSteps.length}`, createdAt: current.createdAt }
    : current;
}

export function createParentToolRuntime(ports: ParentToolPorts): ParentToolRuntime {
  let pendingObligationContract: VerificationObligationContract | undefined =
    restoreVerificationObligationContract(ports.obligations?.load?.());
  const savePending = (next: VerificationObligationContract | undefined): void => {
    const changed =
      JSON.stringify(next ?? null) !== JSON.stringify(pendingObligationContract ?? null);
    pendingObligationContract = next;
    if (!changed) return;
    try {
      ports.obligations?.save?.(next ?? null);
    } catch {
      /* persistence failure is surfaced by the next admission, not swallowed as success */
    }
  };
  const runtime: ParentToolRuntime = {
    async call(name, params) {
      const input = asParams(params);

      if (name === "orchestrator_start") {
        const blocked = ports.startEligible?.();
        if (blocked) {
          return typeof blocked === "string"
            ? { ok: false, tool: name, code: "unavailable", text: blocked }
            : { ok: false, tool: name, code: blocked.code, text: blocked.text };
        }
        const planPath =
          typeof input.planPath === "string" && input.planPath.trim()
            ? input.planPath.trim()
            : undefined;
        const title =
          typeof input.title === "string" && input.title.trim()
            ? input.title.trim()
            : undefined;
        // Validate structural shape first so an unsupported/malformed check is
        // refused as invalid (never silently accepted as review-only), while
        // still retaining its machine obligation intent for the next proposal.
        const contractError = toolStepsInputError(input.steps);
        if (contractError) {
          // Preserve the attempted machine obligations so a later proposal
          // cannot silently remove or substitute them.
          savePending(
            recordPendingObligations(pendingObligationContract, {
              steps: input.steps,
              ...(planPath ? { planPath } : {}),
              ...(title ? { title } : {}),
              now: ports.now?.() ?? Date.now(),
            }),
          );
          const missingTool = /names \`([^\`]+)\`, which is not an executable command on this host/.exec(
            contractError,
          );
          const code =
            missingTool && missingTool[1] && !missingTool[1].startsWith("-")
              ? "unavailable_tool"
              : "invalid";
          return {
            ok: false,
            tool: name,
            code,
            text:
              code === "unavailable_tool"
                ? `Required verification tool is unavailable on this host: ${contractError}`
                : contractError,
          };
        }
        if (pendingObligationContract !== undefined) {
          const proposal = extractVerificationObligations(input.steps, {
            ...(planPath ? { planPath } : {}),
            ...(title ? { title } : {}),
            now: ports.now?.() ?? Date.now(),
          });
          const comparison = compareVerificationObligations(
            pendingObligationContract,
            proposal,
            planPath ? { planPath } : {},
          );
          if (!comparison.ok) {
            return {
              ok: false,
              tool: name,
              code: comparison.code,
              text: comparison.message,
            };
          }
          if (comparison.scopeReset) {
            // A different explicit reviewed plan starts a new independent
            // contract; the old rejected proposal does not govern it.
            savePending(undefined);
          }
        }
        // Bind the canonical obligation contract before any start effect. A
        // failed start for another reason still retains it for recovery.
        const proposal = extractVerificationObligations(input.steps, {
          ...(planPath ? { planPath } : {}),
          ...(title ? { title } : {}),
          now: ports.now?.() ?? Date.now(),
        });
        if (proposal.malformedCriteria.length > 0) {
          const first = proposal.malformedCriteria[0]!;
          return {
            ok: false,
            tool: name,
            code: "obligation_changed",
            text: `The machine check for "${first.criterionText.slice(0, 120)}" on step "${first.stepText.slice(0, 80)}" is malformed; nothing was started.`,
          };
        }
        if (proposal.contract !== undefined && pendingObligationContract === undefined) {
          savePending(proposal.contract);
        }
        const workspaces = asWorkspaces(input.workspaces);
        const steps = normalizeToolSteps(input.steps);
        let acceptanceManifest: AcceptanceManifest | undefined;
        if (input.acceptanceManifest !== undefined) {
          const parsedManifest = parseAcceptanceManifest(input.acceptanceManifest);
          if (!parsedManifest.ok) {
            return { ok: false, tool: name, code: "invalid_manifest", text: parsedManifest.reason };
          }
          acceptanceManifest = parsedManifest.value;
          if (steps) {
            const roster = validateAcceptanceManifestRoster(acceptanceManifest, steps);
            if (!roster.ok) {
              return { ok: false, tool: name, code: "manifest_roster_mismatch", text: roster.reason };
            }
          }
        }
        const started = await ports.start({
          ...(planPath !== undefined ? { planPath } : {}),
          ...(title !== undefined ? { title } : {}),
          ...(workspaces ? { workspaces } : {}),
          ...(steps ? { steps } : {}),
          ...(acceptanceManifest ? { acceptanceManifest } : {}),
        });
        if (started.ok) {
          savePending(undefined);
          return { ok: true, tool: name, text: started.text, details: started.details };
        }
        // A valid proposal that failed start for an admission reason keeps its
        // obligations bound for the corrected retry.
        if (proposal.contract !== undefined) {
          savePending(
            recordPendingObligations(pendingObligationContract, {
              steps: input.steps,
              ...(planPath ? { planPath } : {}),
              ...(title ? { title } : {}),
              now: ports.now?.() ?? Date.now(),
            }) ?? proposal.contract,
          );
        }
        return { ok: false, tool: name, code: started.code, text: started.text };
      }

      const blocked = ports.eligible?.();
      if (blocked) return { ok: false, tool: name, code: "unavailable", text: blocked };

      if (name === "orchestrator_status") {
        const rowRef = typeof input.rowRef === "string" ? input.rowRef.trim() : "";
        const attemptId =
          typeof input.attemptId === "string" ? input.attemptId.trim() : "";
        const page = input.page;
        const pageSize = input.pageSize;
        const detailRequested =
          rowRef !== "" ||
          attemptId !== "" ||
          page !== undefined ||
          pageSize !== undefined;
        // No-argument status stays exactly the bounded run overview.
        if (!detailRequested) {
          return { ok: true, tool: name, text: ports.statusText(), details: {} };
        }
        if (!rowRef) {
          return {
            ok: false,
            tool: name,
            code: "invalid",
            text: "A detail request needs an explicit `rowRef`; call orchestrator_status with no arguments for the bounded status. Nothing was selected and no state changed.",
          };
        }
        if (
          page !== undefined &&
          (typeof page !== "number" ||
            !Number.isSafeInteger(page) ||
            page < 1 ||
            page > STATUS_DETAIL_MAX_PAGE)
        ) {
          return {
            ok: false,
            tool: name,
            code: "invalid",
            text: `\`page\` must be an integer from 1 to ${STATUS_DETAIL_MAX_PAGE}; nothing was selected.`,
          };
        }
        if (
          pageSize !== undefined &&
          (typeof pageSize !== "number" ||
            !Number.isSafeInteger(pageSize) ||
            pageSize < 1 ||
            pageSize > STATUS_DETAIL_MAX_PAGE_SIZE)
        ) {
          return {
            ok: false,
            tool: name,
            code: "invalid",
            text: `\`pageSize\` must be an integer from 1 to ${STATUS_DETAIL_MAX_PAGE_SIZE}; nothing was selected.`,
          };
        }
        if (!ports.statusDetail) {
          return {
            ok: false,
            tool: name,
            code: "unavailable",
            text: "Retained-evidence detail is not bound in this session; the run record was left untouched. Call orchestrator_status with no arguments for the bounded overview.",
          };
        }
        const detail = ports.statusDetail({
          rowRef,
          ...(attemptId ? { attemptId } : {}),
          ...(typeof page === "number" ? { page } : {}),
          ...(typeof pageSize === "number" ? { pageSize } : {}),
        });
        return detail.ok
          ? { ok: true, tool: name, text: detail.text, details: detail.details }
          : { ok: false, tool: name, code: detail.code, text: detail.text };
      }

      if (name === "orchestrator_continue") {
        const continueWork = ports.continueWork;
        if (!continueWork) {
          return {
            ok: false,
            tool: name,
            code: "unavailable",
            text: "The continuation admission is not bound in this session; the retained child was left untouched.",
          };
        }
        const rowRef = typeof input.rowRef === "string" ? input.rowRef.trim() : "";
        const repair =
          typeof input.repair === "string" ? input.repair.trim() : "";
        // A plainly oversized repair is refused here without touching the held
        // child or its retention window. The full assembled kickoff remains the
        // authoritative size gate for everything that reaches admission.
        if (repair.length > MAX_REPAIR_CHARS) {
          return {
            ok: false,
            tool: name,
            code: "invalid",
            text: `The repair is ${repair.length} characters; the repair field is bounded to ${MAX_REPAIR_CHARS}. Nothing was continued and the retained child is unchanged.`,
          };
        }
        const continued = await continueWork({
          ...(rowRef ? { rowRef } : {}),
          ...(repair ? { repair } : {}),
        });
        return continued.ok
          ? {
              ok: true,
              tool: name,
              text: continued.text,
              details: continued.details,
            }
          : { ok: false, tool: name, code: continued.code, text: continued.text };
      }

      if (name === "orchestrator_accept") {
        const accept = ports.accept;
        if (!accept) {
          return {
            ok: false,
            tool: name,
            code: "unavailable",
            text: "The acceptance gate is not bound in this session; nothing was accepted.",
          };
        }
        const rowRef = typeof input.rowRef === "string" ? input.rowRef.trim() : "";
        const expectedRunId =
          typeof input.expectedRunId === "string" ? input.expectedRunId.trim() : "";
        const expectedAttemptId =
          input.expectedAttemptId === null
            ? null
            : typeof input.expectedAttemptId === "string"
              ? input.expectedAttemptId.trim()
              : undefined;
        const expectedRevision = input.expectedRevision;
        const evidenceSummary =
          typeof input.evidenceSummary === "string"
            ? input.evidenceSummary.trim().slice(0, MAX_ACCEPT_EVIDENCE_CHARS)
            : "";
        const overrideReason =
          typeof input.overrideReason === "string"
            ? input.overrideReason.trim().slice(0, MAX_ACCEPT_OVERRIDE_CHARS)
            : undefined;
        const reviewsError = acceptanceReviewsInputError(input.reviews);
        if (reviewsError) {
          return { ok: false, tool: name, code: "invalid", text: reviewsError };
        }
        const reviews = normalizeAcceptanceReviews(input.reviews);
        if (!rowRef) {
          return {
            ok: false,
            tool: name,
            code: "invalid",
            text: "orchestrator_accept requires `rowRef`.",
          };
        }
        if (!expectedRunId) {
          return {
            ok: false,
            tool: name,
            code: "invalid",
            text: "orchestrator_accept requires `expectedRunId` from orchestrator_status.",
          };
        }
        if (expectedAttemptId === undefined) {
          return {
            ok: false,
            tool: name,
            code: "invalid",
            text: "orchestrator_accept requires `expectedAttemptId`; use null only for an identity-less migrated legacy row.",
          };
        }
        if (
          typeof expectedRevision !== "number" ||
          !Number.isSafeInteger(expectedRevision) ||
          expectedRevision < 0
        ) {
          return {
            ok: false,
            tool: name,
            code: "invalid",
            text: "orchestrator_accept requires `expectedRevision` as the row revision (a non-negative integer from orchestrator_status); it is not the TODO-list revision.",
          };
        }
        if (!evidenceSummary) {
          return {
            ok: false,
            tool: name,
            code: "invalid",
            text: "orchestrator_accept requires an `evidenceSummary` describing what you actually reviewed; it is not used as proof.",
          };
        }
        const accepted = await accept({
          rowRef,
          expectedRunId,
          expectedAttemptId,
          expectedRevision,
          evidenceSummary,
          ...(reviews.length > 0 ? { reviews } : {}),
          ...(overrideReason ? { overrideReason } : {}),
        });
        return accepted.ok
          ? { ok: true, tool: name, text: accepted.text, details: accepted.details }
          : { ok: false, tool: name, code: accepted.code, text: accepted.text };
      }

      if (name === "orchestrator_release") {
        const release = ports.release;
        if (!release) {
          return {
            ok: false,
            tool: name,
            code: "unavailable",
            text: "The parent custody release is not bound in this session; nothing changed.",
          };
        }
        const rowRef = typeof input.rowRef === "string" ? input.rowRef.trim() : "";
        const expectedRunId =
          typeof input.expectedRunId === "string" ? input.expectedRunId.trim() : "";
        const expectedAttemptId =
          input.expectedAttemptId === null
            ? null
            : typeof input.expectedAttemptId === "string"
              ? input.expectedAttemptId.trim()
              : undefined;
        const expectedRevision = input.expectedRevision;
        if (!rowRef) {
          return { ok: false, tool: name, code: "invalid", text: "orchestrator_release requires `rowRef`." };
        }
        if (!expectedRunId) {
          return { ok: false, tool: name, code: "invalid", text: "orchestrator_release requires `expectedRunId` from orchestrator_status." };
        }
        if (expectedAttemptId === undefined) {
          return { ok: false, tool: name, code: "invalid", text: "orchestrator_release requires `expectedAttemptId`; null only when the row recorded no attempt." };
        }
        if (
          typeof expectedRevision !== "number" ||
          !Number.isSafeInteger(expectedRevision) ||
          expectedRevision < 0
        ) {
          return { ok: false, tool: name, code: "invalid", text: "orchestrator_release requires `expectedRevision` as the ROW revision." };
        }
        const outcome = await release({
          rowRef,
          expectedRunId,
          expectedAttemptId,
          expectedRevision,
        });
        return outcome.ok
          ? { ok: true, tool: name, text: outcome.text, details: outcome.details }
          : { ok: false, tool: name, code: outcome.code, text: outcome.text };
      }

      if (name === "orchestrator_hold") {
        const hold = ports.hold;
        if (!hold) {
          return {
            ok: false,
            tool: name,
            code: "unavailable",
            text: "The row-hold gate is not bound in this session; nothing changed.",
          };
        }
        const rowRef = typeof input.rowRef === "string" ? input.rowRef.trim() : "";
        const cause = input.cause;
        const outstanding = Array.isArray(input.outstanding)
          ? input.outstanding
              .filter((item): item is string => typeof item === "string" && item.trim() !== "")
              .map((item) => item.trim())
              .slice(0, 20)
          : [];
        const note =
          typeof input.note === "string" ? input.note.trim().slice(0, 500) : undefined;
        const expectedRevision = input.expectedRevision;
        if (!rowRef) {
          return { ok: false, tool: name, code: "invalid", text: "orchestrator_hold requires `rowRef`." };
        }
        if (
          cause !== "custody" &&
          cause !== "preflight" &&
          cause !== "host" &&
          cause !== "prerequisite"
        ) {
          return { ok: false, tool: name, code: "invalid", text: "orchestrator_hold requires `cause` = custody|preflight|host|prerequisite." };
        }
        if (outstanding.length === 0) {
          return { ok: false, tool: name, code: "invalid", text: "orchestrator_hold requires at least one `outstanding` check or code." };
        }
        if (
          typeof expectedRevision !== "number" ||
          !Number.isSafeInteger(expectedRevision) ||
          expectedRevision < 0
        ) {
          return { ok: false, tool: name, code: "invalid", text: "orchestrator_hold requires `expectedRevision` as the ROW revision." };
        }
        const outcome = await hold({
          rowRef,
          cause,
          outstanding,
          ...(note ? { note } : {}),
          expectedRevision,
        });
        return outcome.ok
          ? { ok: true, tool: name, text: outcome.text, details: outcome.details }
          : { ok: false, tool: name, code: outcome.code, text: outcome.text };
      }

      if (name === "orchestrator_resume_row") {
        const resumeRow = ports.resumeRow;
        if (!resumeRow) {
          return {
            ok: false,
            tool: name,
            code: "unavailable",
            text: "The row-resume gate is not bound in this session; nothing changed.",
          };
        }
        const rowRef = typeof input.rowRef === "string" ? input.rowRef.trim() : "";
        const expectedHoldId =
          typeof input.expectedHoldId === "string"
            ? input.expectedHoldId.trim()
            : undefined;
        const evidence =
          typeof input.evidence === "string"
            ? input.evidence.trim().slice(0, 500)
            : undefined;
        const expectedRevision = input.expectedRevision;
        if (!rowRef) {
          return { ok: false, tool: name, code: "invalid", text: "orchestrator_resume_row requires `rowRef`." };
        }
        if (!expectedHoldId) {
          return {
            ok: false,
            tool: name,
            code: "invalid",
            text: "orchestrator_resume_row requires the exact `expectedHoldId` from orchestrator_status; nothing changed.",
          };
        }
        if (
          typeof expectedRevision !== "number" ||
          !Number.isSafeInteger(expectedRevision) ||
          expectedRevision < 0
        ) {
          return { ok: false, tool: name, code: "invalid", text: "orchestrator_resume_row requires `expectedRevision` as the ROW revision." };
        }
        const outcome = await resumeRow({
          rowRef,
          ...(expectedHoldId ? { expectedHoldId } : {}),
          ...(evidence ? { evidence } : {}),
          expectedRevision,
        });
        return outcome.ok
          ? { ok: true, tool: name, text: outcome.text, details: outcome.details }
          : { ok: false, tool: name, code: outcome.code, text: outcome.text };
      }

      if (name === "orchestrator_recover") {
        const recover = ports.recover;
        if (!recover) {
          return {
            ok: false,
            tool: name,
            code: "unavailable",
            text: "The linked-recovery gate is not bound in this session; nothing changed.",
          };
        }
        const sourceRunId =
          typeof input.sourceRunId === "string" ? input.sourceRunId.trim() : "";
        const sourceRef =
          typeof input.sourceRef === "string" ? input.sourceRef.trim() : "";
        const sourceAttemptId =
          input.sourceAttemptId === null
            ? null
            : typeof input.sourceAttemptId === "string"
              ? input.sourceAttemptId.trim()
              : undefined;
        const sourceRevision = input.sourceRevision;
        const remainingWork =
          typeof input.remainingWork === "string"
            ? input.remainingWork.trim().slice(0, 4_000)
            : "";
        if (!sourceRunId || !sourceRef) {
          return {
            ok: false,
            tool: name,
            code: "invalid",
            text: "orchestrator_recover requires `sourceRunId` and `sourceRef`.",
          };
        }
        if (sourceAttemptId === undefined) {
          return {
            ok: false,
            tool: name,
            code: "invalid",
            text: "orchestrator_recover requires `sourceAttemptId`; null only when the closed row recorded no attempt.",
          };
        }
        if (
          typeof sourceRevision !== "number" ||
          !Number.isSafeInteger(sourceRevision) ||
          sourceRevision < 0
        ) {
          return {
            ok: false,
            tool: name,
            code: "invalid",
            text: "orchestrator_recover requires `sourceRevision` as the ROW revision.",
          };
        }
        if (!remainingWork) {
          return {
            ok: false,
            tool: name,
            code: "invalid",
            text: "orchestrator_recover requires a bounded `remainingWork` request.",
          };
        }
        const outcome = await recover({
          sourceRunId,
          sourceRef,
          sourceAttemptId,
          sourceRevision,
          remainingWork,
        });
        return outcome.ok
          ? { ok: true, tool: name, text: outcome.text, details: outcome.details }
          : { ok: false, tool: name, code: outcome.code, text: outcome.text };
      }

      if (name === "orchestrator_skip") {
        const skip = ports.skip;
        if (!skip) {
          return {
            ok: false,
            tool: name,
            code: "unavailable",
            text: "The undone-disposition gate is not bound in this session; nothing was recorded.",
          };
        }
        const rowRef = typeof input.rowRef === "string" ? input.rowRef.trim() : "";
        const expectedRunId =
          typeof input.expectedRunId === "string" ? input.expectedRunId.trim() : "";
        const expectedAttemptId =
          input.expectedAttemptId === null
            ? null
            : typeof input.expectedAttemptId === "string"
              ? input.expectedAttemptId.trim()
              : undefined;
        const expectedRevision = input.expectedRevision;
        const kind = input.kind;
        const reason =
          typeof input.reason === "string"
            ? input.reason.trim().slice(0, 2_000)
            : "";
        const remainingChecks = Array.isArray(input.remainingChecks)
          ? input.remainingChecks
              .filter((item): item is string => typeof item === "string")
              .map((item) => item.trim())
              .filter(Boolean)
              .slice(0, 50)
          : [];
        if (!rowRef) {
          return { ok: false, tool: name, code: "invalid", text: "orchestrator_skip requires `rowRef`." };
        }
        if (!expectedRunId) {
          return { ok: false, tool: name, code: "invalid", text: "orchestrator_skip requires `expectedRunId` from orchestrator_status." };
        }
        if (expectedAttemptId === undefined) {
          return { ok: false, tool: name, code: "invalid", text: "orchestrator_skip requires `expectedAttemptId`; use null only for a disposition with no attempt or an identity-less migrated legacy row." };
        }
        if (
          typeof expectedRevision !== "number" ||
          !Number.isSafeInteger(expectedRevision) ||
          expectedRevision < 0
        ) {
          return { ok: false, tool: name, code: "invalid", text: "orchestrator_skip requires `expectedRevision` as the row revision (a non-negative integer from orchestrator_status), not the TODO-list revision." };
        }
        if (
          kind !== "policy_undone" &&
          kind !== "dependency_blocked" &&
          kind !== "unresolved"
        ) {
          return { ok: false, tool: name, code: "invalid", text: "orchestrator_skip `kind` must be policy_undone, dependency_blocked or unresolved." };
        }
        if (!reason) {
          return { ok: false, tool: name, code: "invalid", text: "orchestrator_skip requires a concrete `reason` naming the policy refusal or unmet prerequisite." };
        }
        const skipped = await skip({
          rowRef,
          expectedRunId,
          expectedAttemptId,
          expectedRevision,
          kind,
          reason,
          ...(remainingChecks.length > 0 ? { remainingChecks } : {}),
        });
        return skipped.ok
          ? { ok: true, tool: name, text: skipped.text, details: skipped.details }
          : { ok: false, tool: name, code: skipped.code, text: skipped.text };
      }

      if (name === "orchestrator_abort") {
        const reason =
          typeof input.reason === "string"
            ? input.reason.trim().slice(0, MAX_ABORT_REASON_CHARS)
            : "";
        if (!reason) {
          return {
            ok: false,
            tool: name,
            code: "invalid",
            text: "orchestrator_abort requires a short `reason` for stopping the child.",
          };
        }
        const aborted = await ports.abort?.({ reason });
        if (!aborted) {
          return {
            ok: false,
            tool: name,
            code: "unavailable",
            text: "No child abort is bound; nothing was stopped.",
          };
        }
        return aborted.ok
          ? {
              ok: true,
              tool: name,
              text: aborted.text,
              details: aborted.details ?? {},
            }
          : {
              ok: false,
              tool: name,
              code: aborted.code,
              text: aborted.text,
            };
      }

      if (name === "orchestrator_resume") {
        const resumeRun = ports.resumeRun;
        if (!resumeRun) {
          return {
            ok: false,
            tool: name,
            code: "unavailable",
            text: "The parent run-resume operation is not bound in this session; nothing changed.",
          };
        }
        const expectedRunId =
          typeof input.expectedRunId === "string" ? input.expectedRunId.trim() : "";
        if (!expectedRunId) {
          return {
            ok: false,
            tool: name,
            code: "invalid",
            text: "orchestrator_resume requires expectedRunId from orchestrator_status.",
          };
        }
        const pauseId =
          typeof input.expectedPauseId === "string"
            ? input.expectedPauseId.trim()
            : undefined;
        const note =
          typeof input.note === "string" ? input.note.trim() : undefined;
        if (note !== undefined && note.length > 4_000) {
          return {
            ok: false,
            tool: name,
            code: "invalid",
            text: "orchestrator_resume note is bounded to 4000 characters; nothing changed.",
          };
        }
        const outcome = await resumeRun({
          expectedRunId,
          ...(pauseId ? { pauseId } : {}),
          ...(note ? { note } : {}),
        });
        return outcome.ok
          ? { ok: true, tool: name, text: outcome.text, details: outcome.details }
          : { ok: false, tool: name, code: outcome.code, text: outcome.text };
      }

      if (name === "orchestrator_steer") {
        const steer = ports.steer;
        if (!steer) {
          return {
            ok: false,
            tool: name,
            code: "unavailable",
            text: "The parent steering operation is not bound in this session; nothing was sent.",
          };
        }
        const expectedRunId =
          typeof input.expectedRunId === "string" ? input.expectedRunId.trim() : "";
        const text = typeof input.text === "string" ? input.text.trim() : "";
        if (!expectedRunId) {
          return {
            ok: false,
            tool: name,
            code: "invalid",
            text: "orchestrator_steer requires expectedRunId from orchestrator_status.",
          };
        }
        if (!text) {
          return {
            ok: false,
            tool: name,
            code: "invalid",
            text: "orchestrator_steer requires a bounded task-specific instruction.",
          };
        }
        if (text.length > 4_000) {
          return {
            ok: false,
            tool: name,
            code: "invalid",
            text: "orchestrator_steer text is bounded to 4000 characters; nothing was sent.",
          };
        }
        const rowRef =
          typeof input.rowRef === "string" ? input.rowRef.trim() : undefined;
        const expectedAttemptId =
          typeof input.expectedAttemptId === "string"
            ? input.expectedAttemptId.trim()
            : undefined;
        const outcome = await steer({
          text,
          expectedRunId,
          ...(rowRef ? { rowRef } : {}),
          ...(expectedAttemptId ? { expectedAttemptId } : {}),
        });
        return outcome.ok
          ? { ok: true, tool: name, text: outcome.text, details: outcome.details }
          : { ok: false, tool: name, code: outcome.code, text: outcome.text };
      }

      const run = ports.run();
      const rowRef =
        name === "orchestrator_retry"
          ? (typeof input.rowRef === "string" && input.rowRef.trim()) ||
            (typeof input.taskId === "string" &&
              input.taskId.replace(/^task-/, "").replace(/^row-/, "").trim()) ||
            run?.currentRef
          : typeof input.rowRef === "string"
            ? input.rowRef.trim()
            : undefined;
      const stored = run?.rows.find(
        (row) => row.ref === (typeof rowRef === "string" ? rowRef : ""),
      );
      const instructions =
        typeof input.instructions === "string" && input.instructions.trim()
          ? input.instructions.trim()
          : name === "orchestrator_retry"
            ? (stored?.instruction ?? stored?.text ?? "")
            : "";
      if (!instructions) {
        return {
          ok: false,
          tool: name,
          code: "invalid",
          text:
            name === "orchestrator_dispatch"
              ? "orchestrator_dispatch requires a complete `instructions` string for the row."
              : "No stored instruction or row text is available to retry; pass `instructions`.",
        };
      }
      const dispatched = await ports.dispatch({
        ...(rowRef ? { rowRef } : {}),
        instructions,
        ...(typeof input.cwd === "string" && input.cwd.trim()
          ? { cwd: input.cwd.trim() }
          : {}),
        // `orchestrator_retry` is the explicit FRESH path; `orchestrator_dispatch`
        // never silently replaces a retained report-ready child.
        ...(name === "orchestrator_retry" ? { fresh: true as const } : {}),
      });
      return dispatched.ok
        ? { ok: true, tool: name, text: dispatched.text, details: dispatched.details }
        : { ok: false, tool: name, code: dispatched.code, text: dispatched.text };
    },

    register(registrar) {
      const registered: string[] = [];
      for (const spec of ORCHESTRATOR_TOOLS) {
        registrar.registerTool({
          name: spec.name,
          label: `Orchestrator ${spec.name.replace("orchestrator_", "").replace(/_/g, " ")}`,
          description: spec.description,
          parameters: spec.parameters,
          execute: async (_toolCallId, params) => {
            const result = await runtime.call(spec.name, params);
            return {
              content: [{ type: "text" as const, text: result.text }],
              details: result.ok ? result.details : { ok: false, code: result.code },
            };
          },
        });
        registered.push(spec.name);
      }
      return { registered, refused: null };
    },
  };

  return runtime;
}

/** Tool names the parent may use; ordinary sessions never may. */
export const PARENT_TOOL_NAMES: readonly OrchestratorToolName[] = ORCHESTRATOR_TOOLS.map(
  (spec) => spec.name,
);

/** A bounded refusal for a session that must not orchestrate. */
export function parentToolRefusal(reason: string): ParentToolOutcome {
  return {
    ok: false,
    tool: "orchestrator_status",
    code: "unavailable",
    text: bounded(`Orchestration tools are unavailable: ${reason}`),
  };
}
