/**
 * Workflow Extension — Review Mode runtime
 *
 * The orchestrator that ties the pure pieces (review.ts), the tools
 * (review-tools.ts) and the parent extension together.
 *
 * Flow for one Plan↔Review round:
 *
 *   ensureStarted()            create the reviewer session (idempotent)
 *   ├─ gate.reset()            fresh pass-1 slots
 *   ├─ prompt(PASS_1_PROMPT)   review criteria + plan + context + guidance
 *   ├─ await submit + passDone (settle race; optional timeoutMs cap)
 *   ├─ gate.reset()
 *   ├─ prompt(PASS_2_PROMPT)   only when verify is on AND pass 1 was material
 *   └─ await passDone
 *
 * Every failure path returns `{ ok: false, fallback: true }` so the caller can
 * hand the author's original plan to the user: a broken reviewer must never
 * block the plan (config.fallbackOnError = "skip").
 *
 * Decisions are made here in TypeScript, not by asking the model to follow
 * instructions — the reviewer only supplies judgement.
 */

import * as path from "node:path";

import {
  DEFAULT_REVIEW_MODE_CONFIG,
  buildReviewerAttempts,
  classifyAssistantStop,
  createReviewRoundGate,
  createReviewSession,
  createReviewState,
  isAbortStopText,
  planHash,
  readProviderErrorEvent,
  reviewNeedsVerification,
  reviewRunLabel,
  truncateErrorText,
  type CreateReviewSessionOptions,
  type CreateReviewSessionResult,
  type ReviewChildSession,
  type ReviewFailure,
  type ReviewFallbackModel,
  type ReviewModeConfig,
  type ReviewPassResult,
  type ReviewPhase,
  type ReviewRoundGate,
  type ReviewRoundResult,
  type ReviewSdkLoader,
  type ReviewState,
  type ReviewSubmitPayloadLike,
  type ReviewTranscriptOp,
  type ReviewVerdict,
  type ScopeAudit,
  ReviewTranscript as Transcript,
} from "./review.ts";
import { appendProviderAuthHint } from "./review-providers.ts";
import {
  classifyReviewFailureKind,
  isModelSwitchWorthyFailure,
  sanitizeReviewErrorText,
} from "./review-recovery.ts";
import {
  createReviewIdleWatch,
  type ReviewIdleWatch,
  type ReviewIdleWatchInput,
} from "./review-idle-watch.ts";
import { createReviewTools } from "./review-tools.ts";
import type { WorktreePrepared } from "./worktree-session.ts";
import {
  createShellGuardRecovery,
  DEFAULT_SHELL_LIMITS,
  type ShellLimits,
} from "./shell-guard.ts";
import type { PlanRevisionResponse } from "./plan-revision.ts";
import {
  buildPlanDiff,
  renderReviewContextBlock,
  type ReviewFinding,
  type ReviewNote,
} from "./utils.ts";

/** Event `type` from a child-session event, or "" for junk. Never throws. */
function readEventType(event: unknown): string {
  const type = (event as { type?: unknown } | undefined)?.type;
  return typeof type === "string" ? type : "";
}

/** `toolCallId` from a tool-execution event, or "" when absent. */
function readEventToolCallId(event: unknown): string {
  const id = (event as { toolCallId?: unknown } | undefined)?.toolCallId;
  return typeof id === "string" ? id : "";
}

/** `toolName` from a tool-execution event, when it is a string. */
function readEventToolName(event: unknown): string | undefined {
  const name = (event as { toolName?: unknown } | undefined)?.toolName;
  return typeof name === "string" ? name : undefined;
}

/**
 * Bound for the pre-pass "wait for the previous run to settle" step in
 * unlimited mode. Without a deadline this is the only thing stopping a hung
 * earlier run from blocking pass 1 before the settle race is even armed.
 */
const SETTLE_IN_FLIGHT_FALLBACK_MS = 60_000;

/** What the runtime needs from the parent extension. */
export interface ReviewRuntimeDeps {
  cwd: string;
  agentDir: string;
  /**
   * The parent's effective folder policy (sensitive extras, `excludePaths`)
   * and read grants, handed to the reviewer's guarded tools. Optional so
   * existing tests and embedders keep working.
   */
  folderPolicy?: () => {
    config: import("./folder-policy.ts").FolderPolicyConfig;
    grants: readonly string[];
  };
  /**
   * Effective finite shell limits for `review_bash`. The reviewer has no
   * ambient extensions, so the main session's tool_call guard cannot protect
   * it; the wrapper resolves these per execute.
   */
  shellGuardLimits?: () => ShellLimits;
  config: () => ReviewModeConfig | undefined;
  /** Resolve the reviewer role's model (falls back to the planner when unset). */
  reviewerModel: () =>
    | { provider: string; id: string; thinking: string }
    | undefined;
  /** Which layer resolved the reviewer (`profile:<name>`, `role:reviewer`, ...). */
  reviewerModelSource?: () => string | undefined;
  /** Automatic fallback models for provider recovery (parent, base reviewer, base planner). */
  fallbackReviewerModels?: () => readonly ReviewFallbackModel[];
  /**
   * Idle-watch seam (tests inject a deterministic clock/timer). Defaults to
   * `createReviewIdleWatch`; the production timer is `unref()`ed.
   */
  idleWatchFactory?: (input: ReviewIdleWatchInput) => ReviewIdleWatch;
  /** Resolve a model from the parent's registry. */
  findModel: (provider: string, id: string) => unknown;
  /**
   * Parent-side provider-registration surface for the reviewer runtime, found
   * with `findParentProviderSurface(ctx)` at session-creation time. Providers
   * the parent knows that the isolated child does not compose yet are seeded
   * onto it before `createAgentSession`. Optional: when absent (or when the
   * probe finds no surface) nothing is seeded and the provider-auth preflight
   * reports the generic escape hatch instead.
   */
  parentProviders?: () => unknown;
  /** Plan path Plan Mode chose (absolute or cwd-relative), if known. */
  planPath: () => string | undefined;
  /** Current plan text on disk, if it exists. */
  readPlan: () => string | undefined;
  /** Pruned parent context entries (from ctx.sessionManager.getBranch()). */
  contextEntries: () => unknown[];
  /**
   * Whether the last Planner manifest carried recon summaries (step 8).
   * When true the reviewer verifies instead of re-exploring: its explore
   * budget is 0. Optional — absent means "no recon".
   */
  hasRecon?: () => boolean;
  /**
   * Planner-context manifest (file inventory + recon) for the pass-1 prompt
   * (step 8). Optional: when absent the reviewer works from the transcript
   * block alone, as before.
   */
  plannerManifest?: () => string;
  /**
   * Bounded project-memory brief for the reviewer (current applicable facts
   * only). Optional: absent keeps the prompt unchanged.
   */
  memoryBrief?: () => string | undefined;
  /**
   * Resolved reviewer guidance (review-prompt.md, else the built-in default).
   * A function, not a string: the user can edit the file between rounds.
   */
  promptText: () => string;
  /** Read-only reconnaissance runner (explorer role) reused from `explore`. */
  runExplore: (task: string, signal?: AbortSignal) => Promise<string>;
  /** Persist the reviewed plan. */
  writePlan: (input: {
    planPath: string;
    planText: string;
    planBody: string;
    verdict: ReviewVerdict;
    summary: string;
    findings: ReviewFinding[];
    round: number;
    modelLabel: string;
    scopeAudit?: ScopeAudit;
  }) => { ok: boolean; path?: string; error?: string };
  log: (message: string, level?: "info" | "warning" | "error") => void;
  notify: (message: string, level?: "info" | "warning" | "error") => void;
  /** Fired on every state transition (drives the status strip). */
  onState?: (state: ReviewState | undefined) => void;
  /**
   * Fired for every transcript op the reviewer produces, so the parent can
   * stream the review into the main Pi transcript. Best-effort: a throwing
   * callback must never affect the review.
   */
  onTranscriptOps?: (ops: ReviewTranscriptOp[]) => void;
  /** Injected in tests. */
  loadSdk?: ReviewSdkLoader;
  /** Optional durable session-worktree seam (opt-in). */
  worktree?: {
    prepare: () => WorktreePrepared;
  };
  /**
   * Display-only diagnostic for a prepare fallback. Any thrown error degrades
   * the reviewer to the legacy in-memory session with one warning.
   */
  appendWorktreeDiagnostic?: (input: {
    scope: "reviewer" | "builder";
    message: string;
  }) => void;
  /**
   * Memory-only nested-run lease for a Director-owned reviewer. The owning
   * instance publishes topology/control on it so the Director can pause and
   * resume this reviewer without seeing its raw session.
   */
  nestedRunLease?: import("./director-nested-run-port.ts").NestedRunPortLease;
}

/**
 * The Planner↔Reviewer loop state carried INTO a re-review round: the notes the
 * last round raised and how the Planner says it settled each one.
 *
 * Optional by design — a first or one-shot round passes nothing and every
 * prompt stays byte-identical to the pre-loop rendering.
 */
export interface ReviewPriorRound {
  /** The revision round these notes/responses belong to (1-based). */
  round: number;
  /** The notes the previous round raised (as parsed from the appendix). */
  notes: readonly ReviewNote[];
  /** The Planner's per-note answer set; empty when it never reported. */
  responses: readonly PlanRevisionResponse[];
}

export interface RunRoundInput {
  planText: string;
  planPath: string;
  /** The ordered roster proposed beside the plan body, rendered to the Reviewer. */
  rosterContext?: string;
  round: number;
  /** Findings from the previous round, so pass 2 can assert they were fixed. */
  previousFindings?: ReviewFinding[];
  /**
   * Previous round's notes + the Planner's responses, so both passes can see
   * what was already raised and how it was answered instead of re-discovering
   * it. Absent on a first/one-shot round.
   */
  priorRound?: ReviewPriorRound;
  /**
   * Host abort signal (ESC). When it fires the round stops promptly and the
   * author's plan is kept — the same outcome as the internal abortRound().
   * Linked to the round's own controller; detached when the round ends.
   */
  signal?: AbortSignal;
  /**
   * `/review-resume` is continuing a paused round on the warm session. Only the
   * transcript label needs this: warmth alone cannot express intent, because a
   * next round reuses the same session too.
   */
  resumed?: boolean;
}

export interface ReviewRuntime {
  /** Idempotent: creates the reviewer session if it is not alive. */
  ensureStarted(): Promise<boolean>;
  /** Run one full review round. Never throws. */
  runRound(input: RunRoundInput): Promise<ReviewRoundResult>;
  /** Current state snapshot. */
  getState(): ReviewState | undefined;
  /** Reviewer transcript lines (feeds the main-transcript stream). */
  getTranscript(): string[];
  isAlive(): boolean;
  /** True while `runRound` is in flight — used to route prompt input. */
  isRoundActive(): boolean;
  /**
   * Switch the reviewer model WITHOUT aborting the round or discarding the warm
   * session. A live session is switched in place; with no session yet (or one
   * still booting) the choice is retained for the next session. The next round
   * reuses the warm session instead of restarting it.
   */
  switchModel(model: {
    provider: string;
    id: string;
    thinking: string;
  }): Promise<ReviewModelSwitchResult>;
  /** Cancel the in-flight review but keep the session. */
  abortRound(): Promise<void>;
  /**
   * Deliver a message the user typed while Review Mode was the active mode.
   *
   * Returns false when it could not be delivered, so the caller can fall back to
   * the plan agent rather than swallowing the message into the void.
   */
  sendUserMessage(text: string, images?: unknown[]): Promise<boolean>;
  /** Abort and release everything (approve / reload / shutdown). */
  teardown(reason?: "accepted" | "cancelled"): Promise<void>;
}

export interface ReviewModelSwitchResult {
  ok: boolean;
  /** False when the session already ran the requested model/thinking. */
  changed?: boolean;
  /** The model the session reports after the switch. */
  model?: { provider: string; id: string; thinking: string };
  error?: string;
}

/** Notes listed in full in the previous-round section before the `… and N more` tail. */
export const MAX_PRIOR_ROUND_NOTES = 12;

/** Per-note remaining-change reason kept in the previous-round section. */
export const MAX_PRIOR_ROUND_REASON_CHARS = 240;

function clipPriorRoundText(value: unknown, max: number): string {
  const text = String(value ?? "")
    .replace(/\s+/g, " ")
    .trim();
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

/** Label the Reviewer reads for one Planner disposition. */
function priorRoundStatusLabel(status: PlanRevisionResponse["status"] | undefined): string {
  if (status === "applied") return "applied";
  if (status === "rejected") return "rejected";
  if (status === "not_applicable") return "not applicable";
  return "no response recorded";
}

/**
 * `- R1 · Step 2: applied` / `- R2: rejected — <reason>` — the per-note shape
 * the Planner's revision prompt uses, extended with the disposition.
 */
function priorRoundNoteLine(
  note: ReviewNote,
  byId: Map<string, PlanRevisionResponse>,
): string {
  const id = clipPriorRoundText(note?.id, 16) || "R?";
  const step =
    note?.step === undefined || String(note.step).trim() === ""
      ? ""
      : ` · Step ${clipPriorRoundText(note.step, 40)}`;
  const response = byId.get(String(note?.id ?? "").trim().toUpperCase());
  const label = priorRoundStatusLabel(response?.status);
  if (label === "applied" || label === "no response recorded") {
    // An `applied` note has nothing left to explain; a silent Planner has no
    // reason to show. Both render as the bare disposition.
    return `- ${id}${step}: ${label}`;
  }
  const reason =
    clipPriorRoundText(response?.reason, MAX_PRIOR_ROUND_REASON_CHARS) ||
    "no reason given";
  return `- ${id}${step}: ${label} — ${reason}`;
}

/**
 * Render the `## Previous round (round N)` block shared by both passes.
 *
 * Distinct from pass 1's `## Findings from the previous round`
 * (`input.previousFindings`), and the two do not overlap:
 *
 *   - `## Findings from the previous round` is FINDING-level and pass-1 only:
 *     id, severity, summary, location and the finding's own rationale, with
 *     its disposition. It asks "did the author address this finding?".
 *   - `## Previous round (round N)` is NOTE-level and appears in both passes:
 *     one `R<n>` line per Reviewer note plus the Planner's own disposition and
 *     reason for it. It asks "did the Planner settle this note honestly?".
 *
 * A round with no notes from the loop renders neither heading nor text, so a
 * first/one-shot round is byte-identical to the pre-loop prompt.
 *
 * Bounded like `plan-revision.ts`: at most {@link MAX_PRIOR_ROUND_NOTES} notes
 * in full, the surplus collapsed into `… and N more: R13, R14` so an id is
 * never silently dropped, each reason clipped to
 * {@link MAX_PRIOR_ROUND_REASON_CHARS}. Returns "" when there is no prior
 * round (or it carried no notes), so a first/one-shot round renders nothing at
 * all — not even an empty heading.
 */
export function renderPriorRoundSection(
  priorRound: ReviewPriorRound | undefined,
): string {
  const notes = Array.isArray(priorRound?.notes) ? priorRound!.notes : [];
  if (notes.length === 0) return "";
  const rawRound = Number(priorRound?.round);
  const round = Number.isFinite(rawRound) ? Math.max(1, Math.trunc(rawRound)) : 1;
  const responses = Array.isArray(priorRound?.responses)
    ? priorRound!.responses
    : [];
  const byId = new Map<string, PlanRevisionResponse>();
  for (const response of responses) {
    const id = String(response?.id ?? "")
      .trim()
      .toUpperCase();
    if (id) byId.set(id, response);
  }

  const listed = notes.slice(0, MAX_PRIOR_ROUND_NOTES);
  const surplus = notes.slice(MAX_PRIOR_ROUND_NOTES);
  const lines = listed.map((note) => priorRoundNoteLine(note, byId));
  if (surplus.length > 0) {
    lines.push(
      `… and ${surplus.length} more: ${surplus
        .map((note) => clipPriorRoundText(note?.id, 16) || "R?")
        .join(", ")}`,
    );
  }

  return [
    `## Previous round (round ${round})`,
    "",
    "These are the notes that round raised and how the Planner answered each",
    "one. Check the revised body against them instead of re-discovering them.",
    "",
    ...lines,
    "",
    "Do not re-raise a note the Planner resolved unless the revised body still",
    "fails it; if it does, restate it with the evidence.",
    "",
    "Note ids in your submission are `R<n>` only and restart at R1 each round,",
    "so a note you restate may reuse its previous id. Omit the id to receive",
    "R1..Rn in submission order; other forms are rejected.",
    "",
    "The plan body is authoritative; you still write only the appendix.",
  ].join("\n");
}

/** Prompt for pass 1: audit the plan, then submit findings + required revisions. */
export function buildPass1Prompt(input: {
  planPath: string;
  planText: string;
  /** The ordered roster proposed beside the plan body, when authored. */
  rosterContext?: string;
  reviewPrompt: string;
  contextBlock: string;
  /** Planner-context manifest (step 8): inventory + recon, trusted by default. */
  manifest?: string;
  /** Bounded project-memory brief: current applicable facts only. */
  memoryBrief?: string;
  previousFindings?: ReviewFinding[];
  /** Previous round's notes + the Planner's responses (Planner↔Reviewer loop). */
  priorRound?: ReviewPriorRound;
  round: number;
  totalRounds: number;
  verify: boolean;
}): string {
  const parts: string[] = [
    `[REVIEW MODE — PASS 1 of ${input.verify ? 2 : 1} — round ${input.round}/${input.totalRounds}]`,
  ];

  const priorRoundSection = renderPriorRoundSection(input.priorRound);
  if (priorRoundSection) parts.push("", priorRoundSection);

  parts.push(
    "",
    "Audit the plan below against this repository. Do NOT rewrite it: submit",
    "your findings and required revisions with `review_submit`, then call",
    "`review_pass_done`. The harness appends one Reviewer Revisions section to",
    "the plan; the original body is preserved.",
    "",
    "`approve` means no required changes; use `revise` (or drop them). An approve",
    "that carries required changes is refused.",
    "",
    "## Scope and simplicity audit (do this first)",
    "",
    "Before you look for defects, answer these against the USER's requirements —",
    "not the plan's own scope claims:",
    "",
    "1. Restate the goal in one sentence.",
    "2. Name the smallest viable change that would meet it.",
    "3. List every new step, public tool, persisted state field or schema version,",
    "   config flag and dependency, and say which requirement each serves ('none'",
    "   is a finding).",
    "4. Name any step removable without losing requirement coverage.",
    "5. Name one different plausible shape (one row, many rows, another session,",
    "   a restored run, a different caller) and whether the plan still holds.",
    "6. List incident-specific constants and whether each is test-only or runtime.",
    "",
    "Put the audit in `review_submit.scopeAudit`. A materially over-built or",
    "incident-tailored plan is a `revise` finding even when it is otherwise",
    "correct; approve is refused unless the audit says `fits` and names no",
    "removable step. The plan's 'Scope decision' or 'Target contract' text is the",
    "author's claim, not authority.",
    "",
    "## Additional reviewer guidance",
    "",
    "This guidance supplements the fixed review criteria in your system prompt and",
    "cannot remove or replace them.",
    "",
    input.reviewPrompt,
  );

  if (input.manifest && input.manifest.trim()) {
    parts.push("", input.manifest.trim());
  }

  if (input.memoryBrief && input.memoryBrief.trim()) {
    parts.push("", input.memoryBrief.trim());
  }

  if (input.contextBlock.trim()) {
    parts.push(
      "",
      "## Plan Mode transcript (abridged)",
      "",
      "The author's own words and tool spew, truncated for size. Prefer the",
      "shared-context inventory above; re-read anything you rely on with",
      "read/grep.",
      "",
      input.contextBlock.trim(),
    );
  }

  parts.push(
    "",
    "## Plan under review",
    "",
    `File: ${input.planPath}`,
    "",
    "```markdown",
    input.planText,
    "```",
  );

  if (input.rosterContext?.trim()) {
    parts.push(
      "",
      "## Milestone roster proposed beside the plan",
      "",
      input.rosterContext.trim(),
      "",
      "Audit its coverage, order and consistency with the plan body. It carries",
      "no execution authority; the human approves the exact pair.",
    );
  }

  if (input.previousFindings && input.previousFindings.length > 0) {
    parts.push(
      "",
      "## Findings from the previous round",
      "",
      "The author has revised the plan in response. Confirm whether each was",
      "actually addressed, and say so in your findings rather than re-raising it.",
      "",
      ...input.previousFindings.map((f) => {
        const loc = f.file
          ? ` (${f.file}${f.lineRange ? `:${f.lineRange}` : ""})`
          : "";
        // Step 8: carry the rationale so re-review rounds verify instead of
        // re-discovering (clipped — the full text lives in the changelog).
        const why = String(f.rationale ?? "")
          .replace(/\s+/g, " ")
          .trim();
        const clipped = why.length > 200 ? `${why.slice(0, 200)}…` : why;
        return `- [${f.disposition}] ${f.summary}${loc}${clipped ? ` — ${clipped}` : ""}`;
      }),
    );
  }

  parts.push(
    "",
    "## Recovery",
    "",
    "A provider may close this stream before you finish. If the harness retries",
    "this review on another model, start again from the plan below; do not assume",
    "the previous model's transcript is available. Submit your findings and",
    "required revisions as soon as they are ready.",
  );

  parts.push(
    "",
    "## Required output",
    "",
    "1. `review_submit` with your findings, verdict, summary and required",
    "   revisions. Do not send a replacement plan body.",
    "2. `review_pass_done` with your verdict and the same findings.",
    "",
    "You may run read-only and test/lint/typecheck commands, but you cannot build or",
    "write any file other than the plan. Say what you could not verify instead of",
    "assuming it passes.",
  );

  return parts.join("\n");
}

/** Prompt for pass 2: verify the reviewer's own findings and revisions. */
export function buildPass2Prompt(input: {
  planPath: string;
  originalPlan: string;
  rewrittenPlan: string;
  findings: ReviewFinding[];
  /** Previous round's notes + the Planner's responses (Planner↔Reviewer loop). */
  priorRound?: ReviewPriorRound;
}): string {
  // Step 9: pass 2 checks the revision against a diff, not two full plans.
  const diff = buildPlanDiff(input.originalPlan, input.rewrittenPlan);
  const priorRoundSection = renderPriorRoundSection(input.priorRound);
  return [
    "[REVIEW MODE — PASS 2 of 2: VERIFY YOUR OWN REVISIONS]",
    ...(priorRoundSection ? ["", priorRoundSection] : []),
    "",
    "You just submitted findings and required revisions. Now check your own work.",
    "This pass exists because a revision can silently drop a requirement the author",
    "cared about — or add work the plan does not need.",
    "",
    "## What changed (unified diff of the revisions you appended)",
    "",
    "```diff",
    diff,
    "```",
    "",
    "## Findings you reported",
    "",
    ...(input.findings.length
      ? input.findings.map(
          (f) =>
            `- [${f.disposition}] (severity ${f.severity}) ${f.summary}${f.rationale ? ` — ${f.rationale}` : ""}`,
        )
      : ["- (none reported)"]),
    "",
    "## Check, in order",
    "",
    "1. Does every finding you marked `accepted` appear as a concrete revision in the",
    "   appended `## Reviewer Revisions` section?",
    "2. Did any revision drop or weaken a requirement, step, invariant, or verification",
    "   item that was present in the original plan? List anything lost — this is the",
    "   most important check.",
    "3. Scope check — re-run the scope audit against the plan as revised. Did your",
    "   revisions add work the requirements do not need (extra layers, abstractions,",
    "   configuration flags, dependencies, phases, or steps), or did they leave an",
    "   over-built or incident-specific plan in place? Delete the excess (or mark",
    "   it `deferred`) and resubmit `scopeAudit` with the corrected verdict.",
    "4. Does the plan, with those revisions applied, still describe work that can be",
    "   executed without guessing?",
    "",
    "## Required output",
    "",
    "Call `review_submit` again with the SAME findings and required revisions,",
    "corrected only where this check found a problem. Do NOT submit an empty findings",
    "array: the resubmission REPLACES this round's `## Reviewer Revisions` section",
    "rather than stacking a second one, and an empty array would re-render it without",
    "pass 1's findings. Then call `review_pass_done` with pass 2.",
  ].join("\n");
}

export function createReviewRuntime(deps: ReviewRuntimeDeps): ReviewRuntime {
  let session: ReviewChildSession | undefined;
  let worktreePrepared: WorktreePrepared | undefined;
  let state: ReviewState | undefined;
  let transcript: Transcript | undefined;
  let gate: ReviewRoundGate = createReviewRoundGate();
  let starting: Promise<EnsureSessionResult> | undefined;
  /**
   * Runtime lifetime. Teardown/dispose increments this SYNCHRONOUSLY, before
   * its first await, so an SDK bootstrap that resolves later can detect that
   * its owner is gone and dispose the late session instead of installing it.
   */
  let lifetime = 0;
  let abortController: AbortController | undefined;
  /** `provider/id/thinking` the live session was created with (step 10). */
  let sessionModelKey: string | undefined;
  /**
   * A model chosen while no session was alive (or one was still booting).
   * `ensureSession` consumes it so a `/profile use` in the cold-start window is
   * not lost.
   */
  let pendingModel:
    | { provider: string; id: string; thinking: string }
    | undefined;
  /** Serializes model switches; never held across a prompt or a boot. */
  let modelLane: Promise<unknown> = Promise.resolve();
  /**
   * Parent-registry resolutions, memoized by provider/id. The live child was
   * created with the parent's model object; switching back to that same target
   * reuses it rather than resolving the same reference twice.
   */
  const resolvedParentModels = new Map<string, object>();
  const findParentModel = (
    provider: string,
    id: string,
  ): object | undefined => {
    const key = `${provider}\u0000${id}`;
    const cached = resolvedParentModels.get(key);
    if (cached !== undefined) return cached;
    try {
      // The parent registry hands back an opaque provider model object. A
      // non-object answer is treated as "not pre-resolved" so the child
      // resolves the model in its own runtime (the supported fallback path).
      // Negative lookups are deliberately NOT memoized: a later round on the
      // same runtime must see a newly registered model.
      const value: unknown = deps.findModel(provider, id);
      if (value !== null && typeof value === "object") {
        resolvedParentModels.set(key, value);
        return value;
      }
    } catch {
      /* fall through to the child runtime lookup */
    }
    return undefined;
  };
  /** True while `runRound` is in flight (gates prompt routing). */
  let roundActive = false;
  /**
   * The reviewer's most recent provider failure, captured live from child
   * events (`auto_retry_start`, failed `auto_retry_end`, an `agent_end` that
   * stopped on error). Latest wins. Cleared at the start of every pass so a
   * stale error can never mislabel a later clean settle (see runRound).
   */
  let lastProviderError:
    | { message: string; retries: number; at: number }
    | undefined;

  /**
   * Agent runs stopped by Review Mode's own abort (pass complete, pause,
   * teardown). The SDK's setup path can report such a stop as
   * `stopReason: "error"` with an abort-shaped message, so the subscriber
   * pairs this expectation with `classifyAssistantStop` before suppressing it.
   * Bounded by two anchors: reset before every pass and on every settle.
   */
  let expectedAbortEnds = 0;

  /** Record that the next child run end was requested by this runtime. */
  const noteExpectedAbort = (): void => {
    expectedAbortEnds += 1;
  };

  /** Consume one pending self-abort expectation; false when none is pending. */
  const consumeExpectedAbort = (): boolean => {
    if (expectedAbortEnds <= 0) return false;
    expectedAbortEnds -= 1;
    return true;
  };

  const resetExpectedAborts = (): void => {
    expectedAbortEnds = 0;
  };

  /** Record one provider failure. The message arrives pre-decoded, non-empty. */
  const noteProviderError = (message: string, retries: number): void => {
    lastProviderError = {
      message,
      retries: Math.max(0, Math.trunc(retries)),
      at: Date.now(),
    };
    if (state) state.providerError = message;
  };

  /** Drop the captured error when a new pass starts. */
  const clearProviderError = (): void => {
    lastProviderError = undefined;
    // A pending self-abort expectation belongs to the run that already ended.
    resetExpectedAborts();
  };

  const config = (): ReviewModeConfig => {
    try {
      return deps.config() ?? (DEFAULT_REVIEW_MODE_CONFIG as ReviewModeConfig);
    } catch {
      return DEFAULT_REVIEW_MODE_CONFIG as ReviewModeConfig;
    }
  };

  const setPhase = (phase: ReviewPhase): void => {
    if (state) state.phase = phase;
    try {
      deps.onState?.(state);
    } catch {
      /* status updates are best-effort */
    }
  };

  const ensureTranscript = (): Transcript => {
    if (!transcript) transcript = new Transcript();
    return transcript;
  };

  /**
   * Emit a runtime-authored status line to the local transcript buffer and the
   * parent stream. Used for run-start narration, which the child's
   * `agent_start` cannot describe truthfully (see `reviewRunLabel`).
   * Display-only: a broken sink must never break a review.
   */
  const pushStatus = (text: string): void => {
    const op: ReviewTranscriptOp = { op: "new", kind: "status", text };
    try {
      ensureTranscript().apply(op);
    } catch {
      /* ignore */
    }
    try {
      deps.onTranscriptOps?.([op]);
    } catch {
      /* ignore */
    }
  };

  /**
   * Completed reviewer runs (`agent_settled`). A pass is over when either its
   * `review_pass_done` or the end of its run arrives — see `runPass()`.
   */
  let settleCount = 0;
  /** The current pass's idle watch, if one is armed. Runtime-scoped so the
   * subscriber (installed in `ensureSession`) can feed it events. */
  let activeIdleWatch: ReviewIdleWatch | undefined;
  /** Last observed child event type, for the stalled reason/failure provenance. */
  let lastChildEventType = "";
  /**
   * Incremented for every pass. A deferred `agent_end` fallback scheduled in an
   * older pass must not settle a newer one (the previous pass's zero-delay
   * timer can fire after the next pass captured its baseline).
   */
  let settlePassGeneration = 0;
  let settleWaiters: Array<() => void> = [];

  // Request-scoped shell guard for the reviewer child. A warm child is reused
  // across independent rounds, so the state is replaced at every round start.
  let currentShellRecovery = createShellGuardRecovery();
  let shellGuardTrip: string | undefined;

  /**
   * Mark that a reviewer run has fully settled.
   *
   * `agent_settled` — not `agent_end` — is the reliable "this pass is over"
   * signal: it is emitted after every post-run continuation (provider retry,
   * auto-compaction), so a pass is never judged finished while Pi is still
   * working on it.
   */
  function noteSettled(): void {
    settleCount += 1;
    for (const resolve of settleWaiters.splice(0)) {
      try {
        resolve();
      } catch {
        /* a waiter must never break the settle path */
      }
    }
  }

  /**
   * Resolve `true` when a run settles after `baseline`; `false` on timeout or
   * abort. Edge-tolerant, like `ReviewRoundGate`: a settle that already
   * happened resolves immediately.
   */
  function waitForSettle(
    baseline: number,
    timeoutMs?: number,
    signal?: AbortSignal,
  ): Promise<boolean> {
    if (settleCount > baseline) return Promise.resolve(true);
    if (signal?.aborted) return Promise.resolve(false);
    return new Promise<boolean>((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const waiter = () => finish(true);
      const remove = () => {
        const i = settleWaiters.indexOf(waiter);
        if (i >= 0) settleWaiters.splice(i, 1);
      };
      const onAbort = () => finish(false);
      const finish = (value: boolean): void => {
        if (settled) return;
        settled = true;
        remove();
        if (timer !== undefined) clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        resolve(value);
      };
      if (
        typeof timeoutMs === "number" &&
        Number.isFinite(timeoutMs) &&
        timeoutMs > 0
      ) {
        timer = setTimeout(() => finish(false), Math.trunc(timeoutMs));
      }
      signal?.addEventListener("abort", onAbort, { once: true });
      settleWaiters.push(waiter);
    });
  }

  /**
   * Wait for any in-flight reviewer run to end before starting a pass, so the
   * settle the pass then races belongs to THAT pass rather than the previous
   * one (a reviewer that calls `review_pass_done` keeps streaming until its
   * turn ends).
   */
  async function settleInFlight(
    deadline: number | undefined,
    rc: AbortController,
  ): Promise<void> {
    if (!session || !session.isStreaming()) return;
    // Unlimited mode still needs a bound here: a hung previous run must not
    // block pass 1 forever before the settle race is even armed.
    const waitMs =
      deadline === undefined
        ? SETTLE_IN_FLIGHT_FALLBACK_MS
        : Math.max(1, deadline - Date.now());
    await waitForSettle(settleCount, waitMs, rc.signal);
  }

  /** Abort the reviewer's in-flight run. Best-effort; never throws. */
  async function abortChild(): Promise<void> {
    try {
      noteExpectedAbort();
      await session?.abort();
    } catch {
      /* cancellation is best-effort */
    }
  }

  function errorText(e: unknown): string {
    return e instanceof Error ? e.message : String(e);
  }

  /** Why a pass stopped waiting. */
  type PassStop = "passDone" | "settled" | "timeout" | "stalled" | "aborted" | "error";

  interface PassOutcome {
    submitted: ReviewSubmitPayloadLike | undefined;
    passDone: ReviewPassResult | undefined;
    stop: PassStop;
    /** Last child event type the pass observed (for the stalled reason). */
    lastEvent?: string;
    /** Set only when `stop === "error"`. */
    error?: unknown;
  }

  /**
   * Drive one pass to a terminal state.
   *
   * The terminal state is whichever comes first of:
   *   - `review_pass_done` (the reviewer completed the protocol), or
   *   - the reviewer's run settling (`agent_settled`), or
   *   - the round deadline, or
   *   - the caller aborting,
   *   - a prompt/follow-up failure such as a rejected preflight.
   *
   * Racing the settle is what makes a silent reviewer fail in seconds instead
   * of waiting out `timeoutMs`: `session.prompt()` resolves when the run ends,
   * so a `review_pass_done` that has not arrived by then never will. The send
   * itself is never awaited unguarded — the deadline covers the run too.
   */
  async function runPass(
    pass: 1 | 2,
    deadline: number | undefined,
    rc: AbortController,
    send: () => Promise<void>,
  ): Promise<PassOutcome> {
    const baseline = settleCount;
    settlePassGeneration += 1;
    // undefined ⇒ no cap (default): the pass ends on passDone/settle/abort/error.
    const remaining = (): number | undefined =>
      deadline === undefined ? undefined : Math.max(1, deadline - Date.now());
    let sendError: unknown;
    // The losing waiters in the pass race must be cancelled when the winner
    // settles. Otherwise their timers (up to `timeoutMs`, 5 minutes by
    // default) stay referenced and keep the process alive after the round.
    const waitAbort = new AbortController();
    let idleWatch: ReviewIdleWatch | undefined;

    const stop = await new Promise<PassStop>((resolve) => {
      let done = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const onAbort = () => finish("aborted");
      const finish = (s: PassStop): void => {
        if (done) return;
        done = true;
        idleWatch?.cancel();
        if (activeIdleWatch === idleWatch) activeIdleWatch = undefined;
        if (timer !== undefined) clearTimeout(timer);
        rc.signal.removeEventListener("abort", onAbort);
        waitAbort.abort();
        resolve(s);
      };
      if (rc.signal.aborted) {
        finish("aborted");
        return;
      }
      const cap = remaining();
      if (cap !== undefined) timer = setTimeout(() => finish("timeout"), cap);
      const idleMs = config().idleTimeoutMs;
      if (idleMs > 0) {
        idleWatch = (deps.idleWatchFactory ?? createReviewIdleWatch)({
          windowMs: idleMs,
          onIdle: (last) => {
            if (last) lastChildEventType = last;
            finish("stalled");
          },
        });
        activeIdleWatch = idleWatch;
      }
      rc.signal.addEventListener("abort", onAbort, { once: true });
      void gate.waitForPassDone(remaining(), waitAbort.signal).then((result) => {
        if (result) finish("passDone");
      });
      void waitForSettle(baseline, remaining(), waitAbort.signal).then((did) => {
        if (did) finish("settled");
      });
      void send().catch((e: unknown) => {
        sendError = e;
        finish("error");
      });
    });

    const submitted = gate.lastSubmitted();
    const passDone = gate.lastPassDone();
    if (stop === "timeout") {
      const capMs = Math.max(1000, config().timeoutMs);
      deps.log(
        `pass ${pass} hit its ${Math.round(
          capMs / 1000,
        )}s limit — continuing with ${
          submitted ? "the submitted plan" : "the author's plan"
        }.`,
        "warning",
      );
    }
    if (stop === "stalled") {
      deps.log(
        `pass ${pass} produced no event for ${Math.round(
          config().idleTimeoutMs / 1000,
        )}s — continuing with ${
          submitted ? "the submitted plan" : "the author's plan"
        }.`,
        "warning",
      );
    }
    return {
      submitted,
      passDone,
      stop,
      ...(idleWatch?.lastEvent() || lastChildEventType
        ? { lastEvent: idleWatch?.lastEvent() || lastChildEventType }
        : {}),
      ...(sendError === undefined ? {} : { error: sendError }),
    };
  }

  /** Release the child session and its round state (step 10). Never throws. */
  async function disposeSession(options: {
    keepRoundController?: boolean;
    reason?: "accepted" | "cancelled";
  } = {}): Promise<void> {
    // Invalidate any in-flight startup FIRST, synchronously: the bootstrap may
    // still be awaiting the SDK or `createAgentSession`. Clearing `starting`
    // lets a later, valid lifetime boot again; the stale promise is left to
    // observe the generation change and dispose its own late session.
    lifetime += 1;
    starting = undefined;
    // Terminal, first-wins: a handoff passes "accepted"; every other path is a
    // cancellation. A later dispose cannot overwrite an already-terminal node.
    worktreePrepared?.release(options.reason ?? "cancelled");
    worktreePrepared = undefined;
    resolvedParentModels.clear();
    try {
      if (options.keepRoundController !== true) abortController?.abort();
      noteExpectedAbort();
      await session?.abort();
    } catch {
      /* ignore */
    }
    try {
      session?.dispose();
    } catch {
      /* ignore */
    }
    session = undefined;
    state = undefined;
    transcript = undefined;
    sessionModelKey = undefined;
    activeIdleWatch?.cancel();
    activeIdleWatch = undefined;
    // A choice for a session that never existed has no target anymore.
    pendingModel = undefined;
    gate = createReviewRoundGate();
    if (options.keepRoundController !== true) abortController = undefined;
    try {
      deps.onState?.(undefined);
    } catch {
      /* ignore */
    }
  }

  /** Outcome of `ensureSession`: `created` is true only for a fresh boot. */
  interface EnsureSessionResult {
    ok: boolean;
    created: boolean;
    /** Bounded, sanitized startup cause when `ok` is false. */
    error?: string;
  }

  /**
   * Idempotent session boot. `created` tells the caller whether THIS call paid
   * for a new child session, which is what makes the transcript's run label
   * truthful (fresh boot vs warm resume/next round).
   */
  async function ensureSession(modelRefOverride?: {
    provider: string;
    id: string;
    thinking: string;
  }): Promise<EnsureSessionResult> {
    // A live switch that is still in flight must finish before the key compare,
    // or the next round would restart a session that is about to be correct.
    // Only when a session EXISTS: awaiting the lane while booting could
    // deadlock against a switch waiting for that same boot.
    if (session) await modelLane;
    const modelRef = pendingModel ?? modelRefOverride ?? deps.reviewerModel();
    const modelKey = modelRef
      ? `${modelRef.provider}/${modelRef.id}/${modelRef.thinking}`
      : "";
    if (session) {
      // Step 10: the session is bound to the model it was created with. A
      // reviewer switch since then reboots it so the new model audits.
      if (modelKey && sessionModelKey && modelKey !== sessionModelKey) {
        deps.log(
          "reviewer model changed — restarting the reviewer session.",
          "info",
        );
        // A recovery switch is part of the SAME round: keep its controller so
        // the loop can start the next attempt instead of seeing an abort.
        await disposeSession({ keepRoundController: true });
      } else {
        return { ok: true, created: false };
      }
    }
    if (starting) return starting;
    // Capture the lifetime BEFORE the first await. A teardown/reload that runs
    // while the bootstrap is suspended makes every later step stale.
    const generation = lifetime;
    const stale = (): boolean => generation !== lifetime;
    let settleStart!: (result: EnsureSessionResult) => void;
    const thisStart = new Promise<EnsureSessionResult>((resolve) => {
      settleStart = resolve;
    });
    // Publish the in-flight promise BEFORE the body runs, so a synchronous
    // failure clears `starting` instead of caching an already-settled promise.
    starting = thisStart;
    void ((async (): Promise<EnsureSessionResult> => {
      const cfg = config();
      if (!modelRef) {
        const message =
          "no reviewer model configured — run /role set reviewer <provider/model>";
        if (!stale()) {
          deps.log(message, "warning");
        }
        return { ok: false, created: false, error: sanitizeReviewErrorText(message) };
      }
      try {
        // The SDK must be loaded BEFORE building the tools: review_bash is
        // constructed from Pi's own `createBashToolDefinition`, so passing an
        // unresolved SDK here would silently drop the reviewer's shell access.
        const sdk = await (
          deps.loadSdk ?? (() => import("@earendil-works/pi-coding-agent"))
        )();
        // Teardown/reload while the SDK was loading: no tool build, no child.
        if (stale()) {
          return {
            ok: false,
            created: false,
            error: "reviewer startup cancelled — the runtime was disposed",
          };
        }

        const built = createReviewTools(sdk, {
          cwd: deps.cwd,
          log: deps.log,
          folderPolicy: deps.folderPolicy,
          shellGuard: () => ({
            limits: deps.shellGuardLimits?.() ?? (DEFAULT_SHELL_LIMITS as ShellLimits),
            state: currentShellRecovery,
            workspaceId: deps.cwd,
            onTrip: (reason) => {
              shellGuardTrip = reason;
              // Cancel only the reviewer child. Do not await idle from inside
              // its own tool execute: abort() would wait on the run that is
              // currently executing this wrapper.
              try {
                void session?.abort();
              } catch {
                /* cancellation is best-effort */
              }
            },
          }),
          explore: {
            // Step 8: Planner recon rides along in the prompt — when it is
            // present the reviewer verifies instead of re-exploring.
            budget: () =>
              (deps.hasRecon?.() ?? false) ? 0 : config().exploreBudget,
            run: (task, signal) => deps.runExplore(task, signal),
            onUsed: (used) => {
              if (state) state.exploreUsed = used;
            },
            log: deps.log,
          },
          submit: {
            planPath: () => deps.planPath(),
            originalPlan: () => deps.readPlan(),
            modelLabel: () => session?.modelLabel ?? "reviewer",
            round: () => state?.round ?? 1,
            submit: async (payload) => {
              const planPath = deps.planPath();
              if (!planPath) return { ok: false, error: "no plan path" };
              const written = deps.writePlan({
                planPath,
                planText: payload.planText,
                planBody: payload.planBody,
                verdict: payload.verdict,
                summary: payload.summary,
                findings: payload.findings,
                round: state?.round ?? 1,
                modelLabel: session?.modelLabel ?? "reviewer",
                ...(payload.scopeAudit
                  ? { scopeAudit: payload.scopeAudit }
                  : {}),
              });
              if (!written.ok) return { ok: false, error: written.error };
              if (state) {
                if (state.modelSource === undefined) {
                  state.modelSource = deps.reviewerModelSource?.();
                }
                state.rewrittenPlan = payload.planText;
                state.findings = payload.findings;
                state.verdict = payload.verdict;
                // The submitted count, not the parsed note count: the round
                // decision needs to tell "asked for N, parsed 0" apart.
                state.requiredChanges = payload.requiredChanges;
                if (payload.scopeAudit) state.scopeAudit = payload.scopeAudit;
              }
              gate.notifySubmitted(payload);
              return { ok: true, path: written.path };
            },
            log: deps.log,
          },
          passDone: {
            hasSubmitted: () => gate.lastSubmitted() !== undefined,
            onPassDone: (result) => {
              if (state) {
                state.passes.push(result);
                state.pass = result.pass;
                state.verdict = result.verdict;
                // Findings from the authoritative pass replace earlier guesses.
                if (result.findings.length > 0) {
                  state.findings = result.findings;
                }
              }
              gate.notifyPassDone(result);
            },
            willVerify: () => {
              const cfg2 = config();
              return (
                cfg2.verify &&
                cfg2.passes > 1 &&
                state?.pass === 1 &&
                reviewNeedsVerification(state?.findings ?? [])
              );
            },
            log: deps.log,
          },
        });
        if (built.unavailable.length > 0) {
          deps.log(
            `Review Mode: some reviewer tools are unavailable — ${built.unavailable.join(", ")}`,
            "warning",
          );
        }

        try {
          worktreePrepared = deps.worktree?.prepare();
        } catch (error: unknown) {
          // Default-on: a worktree hiccup must not fail the review. The reviewer
          // does not need the node/session file, so degrade to the legacy path.
          const message =
            error instanceof Error ? error.message : String(error);
          try {
            deps.log(
              `Session worktree unavailable; continuing with an in-memory reviewer: ${message}`,
              "warning",
            );
          } catch {
            /* display-only */
          }
          try {
            deps.appendWorktreeDiagnostic?.({ scope: "reviewer", message });
          } catch {
            /* display-only */
          }
          worktreePrepared = undefined;
        }
        const createOptions: CreateReviewSessionOptions = {
          cwd: deps.cwd,
          agentDir: deps.agentDir,
          modelRef,
          findModel: findParentModel,
          reviewPrompt: deps.promptText(),
          customTools: built.tools,
          ...(worktreePrepared === undefined
            ? {}
            : { sessionManager: worktreePrepared.sessionManager }),
          providerRetries: cfg.providerRetries,
          // Reuse the already-resolved module instead of importing twice.
          loadSdk: async () => sdk,
          ...(deps.nestedRunLease === undefined
            ? {}
            : { nestedRunLease: deps.nestedRunLease }),
        };
        // Probed lazily, at creation time: the parent context is live here.
        const parentSurface = deps.parentProviders?.();
        if (parentSurface !== undefined) {
          createOptions.parentProviders = parentSurface;
        }

        const created: CreateReviewSessionResult =
          await createReviewSession(createOptions);

        if (stale()) {
          // The owner was torn down while the SDK created the child. Dispose it
          // exactly once: nobody else holds a reference to it.
          try {
            created.session?.dispose();
          } catch {
            /* ignore */
          }
          worktreePrepared?.release("cancelled");
          worktreePrepared = undefined;
          return {
            ok: false,
            created: false,
            error: "reviewer startup cancelled — the runtime was disposed",
          };
        }

        if (!created.ok || !created.session) {
          const safeError = sanitizeReviewErrorText(
            created.error ?? "unknown error",
            1_200,
          );
          deps.log(
            `reviewer unavailable: ${safeError} — the plan will be handed over unreviewed.`,
            cfg.fallbackOnError === "block" ? "error" : "warning",
          );
          worktreePrepared?.release("failed");
          worktreePrepared = undefined;
          return { ok: false, created: false, error: safeError };
        }

        // One line per session, so "the reviewer has no tools" is visible
        // immediately instead of only after a failed pass (see /review-status).
        if (created.activeTools) {
          deps.log(
            `reviewer tools active — ${created.activeTools.join(", ")}`,
            "info",
          );
        }

        session = created.session;
        worktreePrepared?.finalize(created.session.sessionFile);
        // Step 10: remember which model this session audits with.
        sessionModelKey = modelKey;
        // Config, not round state: report the missing cap once per live
        // session, so a resume cannot replay it as if the reviewer had just
        // started. Also avoids the old `Review Mode: Review Mode:` doubling.
        if (cfg.timeoutMs <= 0) {
          deps.log(
            "no time limit configured — each pass ends when the reviewer submits or its run settles.",
            "info",
          );
        }
        ensureTranscript();
        const child = created.session;
        session.subscribe((event) => {
          // D4: a round ends at `review_pass_done`/settle, but the child may
          // still stream a closing tail. Once the round is inactive its events
          // must never reach the main transcript (that tail used to appear
          // while Build/Plan had already started).
          if (!roundActive) return;
          const type = readEventType(event);
          if (type) lastChildEventType = type;
          const idleWatch = activeIdleWatch;
          if (idleWatch !== undefined && type) {
            idleWatch.note(type);
            if (type === "tool_execution_start") {
              idleWatch.toolStarted(
                readEventToolCallId(event),
                readEventToolName(event),
              );
            } else if (type === "tool_execution_end") {
              idleWatch.toolEnded(readEventToolCallId(event));
            }
          }
          // Classify BEFORE ingest/capture: a stop the runtime requested itself
          // must never reach the transcript or the provider-error slot. The
          // SDK can label that stop `error` with an abort-shaped message, so
          // the expectation and the classification are both required.
          const stop =
            type === "agent_end"
              ? classifyAssistantStop(
                  (event as { messages?: unknown } | undefined)?.messages,
                )
              : undefined;
          // Consume on EVERY agent_end so a real error after a silent abort
          // cannot leave a stale expectation behind.
          const expectedAbort = type === "agent_end" && consumeExpectedAbort();
          const selfAbort = expectedAbort && stop?.kind === "aborted";
          if (!selfAbort) {
            let ops: ReviewTranscriptOp[] = [];
            try {
              ops = ensureTranscript().ingest(event);
            } catch {
              /* a malformed event must not break the review */
            }
            if (ops.length > 0) {
              try {
                deps.onTranscriptOps?.(ops);
              } catch {
                /* streaming to the main transcript is display-only: never fatal */
              }
            }
            // Capture provider failures as they happen, so a pass that ends
            // without a submission can be diagnosed with the reviewer's real
            // API error instead of a generic "no plan" message (see runRound).
            // `aborted` is deliberately not captured: it is our own cancel.
            try {
              const failure = readProviderErrorEvent(event);
              if (failure.kind === "retry") {
                noteProviderError(failure.message, failure.retries);
              } else if (failure.kind === "exhaust") {
                noteProviderError(
                  failure.message ||
                    lastProviderError?.message ||
                    "provider error (no detail)",
                  failure.retries || lastProviderError?.retries || 0,
                );
              } else if (failure.kind === "stop") {
                noteProviderError(
                  failure.message,
                  lastProviderError?.retries ?? 0,
                );
              }
            } catch {
              /* error capture is diagnostics only: never break the review */
            }
          }
          if (type === "agent_settled") {
            // The abort (if any) has landed; no expectation may outlive it.
            resetExpectedAborts();
            noteSettled();
          } else if (type === "agent_end") {
            // Fallback for a runtime without `agent_settled`: a retry or a
            // compaction continuation continues after agent_end, so only count
            // the event once the session is really idle — and only for the
            // session that is still current. Bind the deferred check to the
            // pass that scheduled it and to an unchanged settle baseline.
            const scheduledAt = settleCount;
            const scheduledGeneration = settlePassGeneration;
            setTimeout(() => {
              if (scheduledGeneration !== settlePassGeneration) return;
              if (settleCount !== scheduledAt) return;
              if (session === child && !child.isStreaming()) noteSettled();
            }, 0);
          }
        });
        return { ok: true, created: true };
      } catch (e: unknown) {
        const safeError = sanitizeReviewErrorText(
          e instanceof Error ? e.message : String(e),
          1_200,
        );
        if (!stale()) {
          deps.log(`failed to start: ${safeError}`, "warning");
        }
        worktreePrepared?.release("failed");
        worktreePrepared = undefined;
        return { ok: false, created: false, error: safeError };
      }
    })()).then(
      (result) => {
        // Only the CURRENT generation may clear the shared promise, so a stale
        // startup can never clobber a newer one.
        if (starting === thisStart) starting = undefined;
        settleStart(result);
      },
      () => {
        if (starting === thisStart) starting = undefined;
        settleStart({
          ok: false,
          created: false,
          error: "reviewer startup failed",
        });
      },
    );
    return thisStart;
  }

  /** Public shape: idempotent, creates the reviewer session if it is not alive. */
  async function ensureStarted(): Promise<boolean> {
    return (await ensureSession()).ok;
  }

  async function runRound(input: RunRoundInput): Promise<ReviewRoundResult> {
    const cfg = config();
    const hash = planHash(input.planText);
    const started = Date.now();
    // A new round re-resolves parent models: a registration that appeared
    // after an earlier miss must be visible on the same warm runtime.
    resolvedParentModels.clear();
    const originalPlan = input.planText;
    // Declared outside the try: a `let` inside the try block would not be
    // visible in `finally` (block scoping), and the external listener must
    // always be detached when the round ends.
    let detachExternal: (() => void) | undefined;
    const recoveryAttempts: string[] = [];
    // The route of the terminal attempt, kept separately so a first startup
    // failure still initializes state with the actual model and source.
    let terminalModelLabel =
      deps.reviewerModel()
        ? `${deps.reviewerModel()!.provider}/${deps.reviewerModel()!.id}`
        : "unavailable";
    let terminalModelSource: string | undefined = deps.reviewerModelSource?.();

    const ensureRoundState = (
      modelLabel: string,
      modelSource?: string,
    ): ReviewState => {
      if (
        !state ||
        state.planHash !== hash ||
        state.round !== input.round ||
        state.phase === "done" ||
        state.phase === "failed" ||
        state.phase === "aborted"
      ) {
        state = createReviewState({
          planHash: hash,
          ...(input.planPath === undefined
            ? {}
            : { planPath: input.planPath }),
          modelLabel,
          round: input.round,
          now: started,
        });
      }
      state.round = input.round;
      if (input.planPath !== undefined) state.planPath = input.planPath;
      if (state.modelLabel === "reviewer" || state.modelLabel === "unavailable") {
        state.modelLabel = modelLabel;
      }
      if (modelSource !== undefined && state.modelSource === undefined) {
        state.modelSource = modelSource;
      }
      return state;
    };

    const fail = (
      reason: string,
      planText = originalPlan,
    ): ReviewRoundResult => {
      const elapsedSeconds = Math.max(
        1,
        Math.round((Date.now() - started) / 1000),
      );
      const safeReason = sanitizeReviewErrorText(reason, 1_000);
      const displayReason = safeReason || "review failed";
      const detail = `${displayReason} (after ${elapsedSeconds}s)`;
      const now = Date.now();
      const current = ensureRoundState(
        terminalModelLabel,
        terminalModelSource ?? deps.reviewerModelSource?.(),
      );
      current.phase = "failed";
      current.error = detail;
      current.finishedAt = now;
      current.recoveryAttempts = [...recoveryAttempts];
      const providerErrorText = lastProviderError
        ? sanitizeReviewErrorText(lastProviderError.message, 1_000)
        : undefined;
      if (providerErrorText) current.providerError = providerErrorText;
      const failure: ReviewFailure = {
        kind: classifyReviewFailureKind(
          displayReason,
          lastProviderError !== undefined,
        ),
        reason: sanitizeReviewErrorText(reason, 1_000),
        at: now,
        elapsedMs: Math.max(0, now - started),
        ...(lastChildEventType === ""
          ? {}
          : { lastEvent: lastChildEventType }),
        ...(providerErrorText === undefined
          ? {}
          : { providerError: providerErrorText }),
      };
      current.failure = failure;
      try {
        deps.onState?.(current);
      } catch {
        /* ignore */
      }
      return {
        ok: false,
        fallback: true,
        planText,
        planHash: hash,
        state: current,
        reason: detail,
      };
    };

    try {
      roundActive = true;
      // A round is a new logical review request: its operation recovery
      // history starts fresh. Capability/permission restrictions remain
      // enforced by the role policy and inherited environment.
      currentShellRecovery = createShellGuardRecovery();
      shellGuardTrip = undefined;
      // A review with nowhere to submit can only fail: do not spend a run on it.
      if (!input.planPath) {
        return fail("no plan path — the reviewer has nowhere to submit");
      }

      // A signal that is already aborted means the host turn this round would
      // belong to is gone (e.g. the planner turn was interrupted). Do not boot
      // a session, send a prompt or spend a pass on it: report a fast abort.
      // The caller decides what that means — the automatic handoff skips the
      // review and hands off unreviewed, while an explicit `/review-resume`
      // passes no host signal at all (its stop paths are ESC / `/review-abort`).
      // Crucially, a pre-aborted signal must never become a pause: doing so
      // re-created `pausedReview` on every resume and parked the handoff
      // forever (2026-10-25 stall).
      if (input.signal?.aborted === true) {
        const abortedState = ensureRoundState(
          deps.reviewerModel()
            ? `${deps.reviewerModel()!.provider}/${deps.reviewerModel()!.id}`
            : (session?.modelLabel ?? "reviewer"),
        );
        abortedState.phase = "aborted";
        abortedState.error =
          "aborted before start — the host turn was already aborted";
        abortedState.finishedAt = Date.now();
        try {
          deps.onState?.(abortedState);
        } catch {
          /* status updates are best-effort */
        }
        return {
          ok: false,
          fallback: true,
          planText: originalPlan,
          planHash: hash,
          state: abortedState,
          reason: "aborted-before-start",
          abortedBeforeStart: true,
        };
      }

      const baseModel = deps.reviewerModel();
      if (!baseModel) {
        deps.log(
          "no reviewer model configured — run /role set reviewer <provider/model>",
          "warning",
        );
        return fail(
          "no reviewer model configured — run /role set reviewer <provider/model>",
        );
      }
      const attempts =
        cfg.providerRecovery === "fallback"
          ? buildReviewerAttempts({
              base: baseModel,
              explicitFallback: cfg.fallbackModel,
              fallbacks: deps.fallbackReviewerModels?.() ?? [],
              max: 4,
            })
          : [{ ...baseModel }];
      if (attempts.length === 0) {
        return fail(
          "no reviewer model configured — run /role set reviewer <provider/model>",
        );
      }
      const attemptLabel = (model: {
        provider: string;
        id: string;
        thinking: string;
      }): string => `${model.provider}/${model.id} (${model.thinking})`;
      let lastFailure = "reviewer session unavailable";

      abortController = new AbortController();
      const rc = abortController;
      // ESC cancels: link the host signal (when the caller threads one
      // through) to the round's controller, so ESC aborts the pass race,
      // the settle wait and the send alike. The existing `aborted` branch
      // below then keeps the session warm and hands back the author's plan.
      const externalSignal = input.signal;
      if (externalSignal) {
        if (externalSignal.aborted) {
          rc.abort();
        } else {
          const onExternalAbort = () => {
            try {
              rc.abort();
            } catch {
              /* abort is best-effort */
            }
          };
          externalSignal.addEventListener("abort", onExternalAbort, {
            once: true,
          });
          detachExternal = () =>
            externalSignal.removeEventListener("abort", onExternalAbort);
        }
      }
      // 0 (default) = no cap. A configured cap is the outer safety net; the
      // settle race below still ends a silent pass quickly either way.
      const limitMs = cfg.timeoutMs > 0 ? cfg.timeoutMs : undefined;
      const deadline = limitMs !== undefined ? started + limitMs : undefined;
      const recoveryDeadline =
        cfg.recoveryBudgetMs > 0
          ? Math.min(
              deadline ?? Number.POSITIVE_INFINITY,
              started + cfg.recoveryBudgetMs,
            )
          : deadline;

      for (let attemptIndex = 0; attemptIndex < attempts.length; attemptIndex += 1) {
        const attempt = attempts[attemptIndex]!;
        if (rc.signal.aborted) {
          if (!state) {
            state = createReviewState({
              planHash: hash,
              planPath: input.planPath,
              modelLabel: attemptLabel(attempt),
              round: input.round,
              now: started,
            });
          }
          state.phase = "aborted";
          return {
            ok: false,
            fallback: true,
            planText: state.rewrittenPlan ?? originalPlan,
            planHash: hash,
            state,
            reason: "aborted",
          };
        }
        if (
          recoveryDeadline !== undefined &&
          Date.now() >= recoveryDeadline
        ) {
          lastFailure = `provider recovery budget expired before ${attemptLabel(attempt)}`;
          break;
        }
        terminalModelLabel = attemptLabel(attempt);
        terminalModelSource = attempt.source;
        recoveryAttempts.push(
          attempt.source
            ? `${attemptLabel(attempt)} (${attempt.source})`
            : attemptLabel(attempt),
        );
        if (attemptIndex > 0) {
          deps.log(
            `reviewer recovering on ${attemptLabel(attempt)} (attempt ${attemptIndex + 1}/${attempts.length}).`,
            "warning",
          );
          pushStatus(
            `reviewer recovering — ${attemptLabel(attempt)} (attempt ${attemptIndex + 1}/${attempts.length})`,
          );
        }
        const start = await ensureSession(attempt);
        if (!start.ok || !session) {
          const cause = start.error
            ? sanitizeReviewErrorText(start.error, 800)
            : undefined;
          lastFailure = cause
            ? `reviewer startup failed on ${attemptLabel(attempt)}: ${cause}`
            : `reviewer session unavailable for ${attemptLabel(attempt)}`;
          if (rc.signal.aborted) break;
          if (cause === undefined || !/startup cancelled/i.test(cause)) {
            continue;
          }
          break;
        }
        // Cancellation/teardown that landed while the session was booting must
        // stop the round HERE, before any prompt, pass or state publication.
        if (rc.signal.aborted) {
          await abortChild();
          const abortedState = ensureRoundState(
            attemptLabel(attempt),
            attempt.source,
          );
          abortedState.phase = "aborted";
          try {
            deps.onState?.(abortedState);
          } catch {
            /* status updates are best-effort */
          }
          return {
            ok: false,
            fallback: true,
            planText: abortedState.rewrittenPlan ?? originalPlan,
            planHash: hash,
            state: abortedState,
            reason: "aborted",
          };
        }
        const created = start.created;
        const child = session;

        const activeState = ensureRoundState(child.modelLabel, attempt.source);
        delete activeState.failure;
        delete activeState.error;
        delete activeState.providerError;
        // Per-attempt provenance: the label is the model that is actually
        // auditing now (`provider/id`, the footer/status contract) and the
        // source names the layer that supplied it, not the primary's layer.
        activeState.modelLabel = `${attempt.provider}/${attempt.id}`;
        if (attempt.source !== undefined) activeState.modelSource = attempt.source;
        activeState.recoveryAttempts = [...recoveryAttempts];
        setPhase("reviewing");

      // ── Pass 1 ──────────────────────────────────────────────────────
      await settleInFlight(deadline, rc);
      gate.reset();
      clearProviderError();
      const pass1Prompt = buildPass1Prompt({
        planPath: input.planPath,
        planText: originalPlan,
        ...(input.rosterContext === undefined
          ? {}
          : { rosterContext: input.rosterContext }),
        reviewPrompt: deps.promptText(),
        contextBlock: renderReviewContextBlock(deps.contextEntries(), {
          // Step 7 — diet default (settings-overridable).
          maxChars: config().contextChars,
        }),
        // Step 8: inventory + recon so the reviewer verifies, not re-explores.
        manifest: deps.plannerManifest?.() ?? "",
        memoryBrief: deps.memoryBrief?.() ?? "",
        previousFindings: input.previousFindings,
        priorRound: input.priorRound,
        round: input.round,
        totalRounds: cfg.rounds,
        verify: cfg.verify && cfg.passes > 1,
      });

      const p1 = await runPass(1, deadline, rc, () => {
        // Pushed inside `send`: an already-aborted pass never sends, so it must
        // not claim a start either.
        pushStatus(
          reviewRunLabel({ created, resumed: input.resumed === true, pass: 1 }),
        );
        return child.prompt(pass1Prompt);
      });

      // A round aborted by ESC / the host signal must take the abort path even
      // when the in-flight send rejected first: the rejection is a symptom of
      // the abort, not a provider/send failure to recover from.
      if (p1.stop === "aborted" || rc.signal.aborted) {
        await abortChild();
        if (state) state.phase = "aborted";
        return {
          ok: false,
          fallback: true,
          planText: p1.submitted?.planText ?? originalPlan,
          planHash: hash,
          state: state as ReviewState,
          reason: "aborted",
        };
      }
      // A shell-guard trip is not a provider failure: never fall back to
      // another model or retry the round. Keep real work if it was submitted.
      if (shellGuardTrip) {
        await abortChild();
        const submittedPlan = p1.submitted?.planText;
        const reason = `shell guard stopped the review: ${shellGuardTrip}`;
        deps.log(
          `${reason} — handing over ${submittedPlan ? "the submitted plan" : "the author's plan"}.`,
          "warning",
        );
        return fail(reason, submittedPlan ?? originalPlan);
      }
      if (p1.stop === "error") {
        await abortChild();
        const sendMessage = errorText(p1.error);
        const providerMessage = lastProviderError?.message ?? sendMessage;
        // Safety net for any provider-source gap the preflight could not see:
        // the bare "No API key found for <provider>." gains the actionable
        // hint ONLY when the failing provider is the reviewer's own.
        lastFailure = `could not prompt the reviewer on ${attemptLabel(
          attempt,
        )}: ${appendProviderAuthHint(
          sendMessage,
          attempt.provider,
          path.join(deps.agentDir, "models.json"),
        )}`;
        const nextExists = attemptIndex + 1 < attempts.length;
        const budgetExpired =
          nextExists &&
          recoveryDeadline !== undefined &&
          Date.now() >= recoveryDeadline;
        const canFallback =
          nextExists && !rc.signal.aborted && !budgetExpired;
        if (budgetExpired) lastFailure += " — provider recovery budget expired";
        if (canFallback && isModelSwitchWorthyFailure(providerMessage)) {
          deps.log(
            `reviewer attempt failed on ${attemptLabel(attempt)} — ${truncateErrorText(providerMessage)}; trying the next model.`,
            "warning",
          );
          continue;
        }
        return fail(lastFailure);
      }
      if (!p1.submitted) {
        // The run is over (or out of time) and nothing reached the plan file.
        await abortChild();
        const nextExists = attemptIndex + 1 < attempts.length;
        const budgetExpired =
          nextExists &&
          recoveryDeadline !== undefined &&
          Date.now() >= recoveryDeadline;
        const canFallback =
          nextExists && !rc.signal.aborted && !budgetExpired;
        if (p1.stop === "stalled") {
          lastFailure = `the reviewer produced no event for ${Math.round(
            (cfg.idleTimeoutMs ?? 0) / 1000,
          )}s on ${attemptLabel(attempt)} (last event: ${
            p1.lastEvent || lastChildEventType || "none"
          })`;
          if (budgetExpired) lastFailure += " — provider recovery budget expired";
          if (canFallback) continue;
          return fail(lastFailure, originalPlan);
        }
        if (p1.stop === "timeout") {
          lastFailure = `the reviewer did not finish within ${Math.round(
            (limitMs ?? 0) / 1000,
          )}s and submitted no plan on ${attemptLabel(attempt)}`;
          if (budgetExpired) lastFailure += " — provider recovery budget expired";
          if (canFallback) continue;
          return fail(lastFailure, originalPlan);
        }
        // A provider failure settles the run without a submission — name the
        // real cause (with the provider's own message) instead of blaming the
        // write path. The slot only holds errors captured during THIS pass.
        if (lastProviderError) {
          lastFailure = `the reviewer's provider failed after ${
            lastProviderError.retries
          } retry attempt(s) on ${attemptLabel(attempt)}: ${truncateErrorText(
            lastProviderError.message,
          )}`;
          if (budgetExpired) lastFailure += " — provider recovery budget expired";
          if (
            canFallback &&
            isModelSwitchWorthyFailure(lastProviderError.message)
          ) {
            continue;
          }
          return fail(lastFailure, originalPlan);
        }
        lastFailure = `the reviewer finished without submitting a plan on ${attemptLabel(
          attempt,
        )} — it has no write path unless review_submit succeeds`;
        if (budgetExpired) lastFailure += " — provider recovery budget expired";
        if (canFallback) continue;
        return fail(lastFailure, originalPlan);
      }
      if (p1.stop === "timeout" || p1.stop === "stalled") {
        // The protocol completed, the run did not: stop paying for it, but keep
        // the submission — never discard real work over a slow model.
        deps.log(
          p1.stop === "stalled"
            ? "pass 1 stalled after submitting — using the submitted plan."
            : "pass 1 exceeded its time limit after submitting — using the submitted plan.",
          "warning",
        );
        await abortChild();
      }

      let finalPlan = p1.submitted.planText;

      // ── Pass 2 (self-verification) ───────────────────────────────────
      const wantVerify =
        cfg.verify &&
        cfg.passes > 1 &&
        reviewNeedsVerification(state?.findings ?? []);

      // Pass 1's protocol submission is final; stop a tail that is still
      // streaming before deciding whether pass 2 runs. This is what keeps the
      // reviewer quiescent when the handoff opens.
      if (!wantVerify && session?.isStreaming()) {
        await abortChild();
      }

      if (wantVerify) {
        setPhase("verifying");
        await settleInFlight(deadline, rc);
        gate.reset();
        clearProviderError();
        const pass2Prompt = buildPass2Prompt({
          planPath: input.planPath,
          originalPlan,
          rewrittenPlan: p1.submitted.planText,
          findings: state?.findings ?? [],
          priorRound: input.priorRound,
        });
        const p2 = await runPass(2, deadline, rc, () => {
          pushStatus(reviewRunLabel({ created, pass: 2 }));
          return child.followUp(pass2Prompt);
        });
        // Name the provider when the verification pass died on one; pass 2
        // stays best-effort either way — pass 1's plan is never lost to it.
        // A round abort (or an abort-shaped stop) is not provider health.
        const p2Send = p2.error === undefined ? "" : errorText(p2.error);
        const p2Aborted =
          shellGuardTrip !== undefined ||
          rc.signal.aborted ||
          isAbortStopText(p2Send) ||
          isAbortStopText(lastProviderError?.message);
        const p2Provider =
          !p2Aborted && lastProviderError
            ? `provider error after ${lastProviderError.retries} retry attempt(s): ${truncateErrorText(lastProviderError.message)}`
            : undefined;
        if (p2.error !== undefined) {
          // Verification is an enhancement: never lose pass 1's plan over it.
          let failureText: string;
          if (p2Aborted) {
            failureText = "verification pass aborted";
          } else if (p2Provider) {
            failureText = `verification pass failed (${p2Provider}; send error: ${p2Send})`;
          } else {
            failureText = `verification pass failed (${p2Send})`;
          }
          deps.log(
            `${failureText} — keeping pass 1's plan.`,
            p2Aborted ? "info" : "warning",
          );
        } else if (p2.submitted) {
          finalPlan = p2.submitted.planText;
        } else if (p2Provider) {
          // The run settled without a submission AND a provider error was
          // seen this pass: say why, then keep going with pass 1's plan text.
          deps.log(
            `verification pass ended without a submission (${p2Provider}) — keeping pass 1's plan.`,
            "warning",
          );
        }
        if (p2.stop === "timeout") await abortChild();
      }

      // A guard trip during self-verification ends that pass; pass 1's valid
      // submission is still the best plan, so keep it rather than falling back.
      if (shellGuardTrip) {
        deps.log(
          `shell guard stopped the verification pass: ${shellGuardTrip} — keeping pass 1's plan.`,
          "warning",
        );
      }

      if (state) {
        state.phase = "done";
        state.rewrittenPlan = finalPlan;
        state.finishedAt = Date.now();
        state.recoveryAttempts = [...recoveryAttempts];
        delete state.failure;
        delete state.error;
        delete state.providerError;
      }
      try {
        deps.onState?.(state);
      } catch {
        /* ignore */
      }

      return {
        ok: true,
        fallback: false,
        planText: finalPlan,
        planHash: planHash(finalPlan),
        state: state as ReviewState,
      };
      }

      return fail(
        `${lastFailure} (attempts: ${attempts.map(attemptLabel).join(" → ")})`,
      );
    } catch (e: unknown) {
      return fail(
        `review round failed: ${e instanceof Error ? e.message : String(e)}`,
      );
    } finally {
      try {
        detachExternal?.();
      } catch {
        /* listener cleanup is best-effort */
      }
      // D4: no terminal path may return while the reviewer child is still
      // streaming. `review_pass_done` ends the protocol, not the SDK run; the
      // remaining tail could still call review tools or write the plan while
      // the parent has moved to Build/Plan. The submission is already captured.
      // Mark the round inactive FIRST: the abort's own `agent_end` is teardown
      // noise, not a run result, and must never reach the transcript.
      roundActive = false;
      try {
        if (session?.isStreaming()) await session.abort();
      } catch {
        /* cancellation is best-effort */
      }
      abortController = undefined;
    }
  }

  return {
    ensureStarted,
    runRound,
    getState: () => state,
    getTranscript: () => {
      try {
        return transcript?.toDisplayLines() ?? [];
      } catch {
        return [];
      }
    },
    isAlive: () => Boolean(session),
    isRoundActive: () => roundActive,
    async switchModel(model) {
      /** Apply to the live session; keeps it warm by recording the new key. */
      const applyToLive = async (): Promise<ReviewModelSwitchResult> => {
        const target = session;
        if (!target) return { ok: false, error: "the reviewer session is gone" };
        const current = target.currentModel?.();
        const sameModel =
          current?.provider === model.provider && current.id === model.id;
        // An unknown/missing current level is NOT the requested level: the
        // child may not report one, so a level-only switch must still be
        // applied instead of being mistaken for a no-op.
        const sameThinking =
          current?.thinking !== undefined && current.thinking === model.thinking;
        if (sameModel && sameThinking) {
          const thinking = current?.thinking ?? model.thinking;
          sessionModelKey = `${model.provider}/${model.id}/${thinking}`;
          return {
            ok: true,
            changed: false,
            model: { provider: model.provider, id: model.id, thinking },
          };
        }
        if (typeof target.setModel !== "function") {
          return {
            ok: false,
            error: "this reviewer session cannot switch models (unsupported SDK)",
          };
        }
        // The reviewer child runs in isolation: resolve the target in the
        // parent's registry first so a child-registry miss cannot block the
        // switch. A parent miss keeps the child's existing ref fallback.
        const parentModel = findParentModel(model.provider, model.id);
        const result = await target.setModel(
          model.provider,
          model.id,
          model.thinking,
          parentModel,
        );
        if (!result.ok) return { ok: false, error: result.error };
        const applied = {
          provider: result.model.provider,
          id: result.model.id,
          thinking: result.model.thinking ?? model.thinking,
        };
        // Keeping the session WARM is the point: the recorded key stops the next
        // `ensureSession` from restarting it just to adopt the new model.
        sessionModelKey = `${applied.provider}/${applied.id}/${applied.thinking}`;
        if (state) {
          state.modelLabel = `${applied.provider}/${applied.id}`;
          try {
            deps.onState?.(state);
          } catch {
            /* display-only */
          }
        }
        pushStatus(
          `reviewer model → ${applied.provider}/${applied.id}${
            applied.thinking ? ` (${applied.thinking})` : ""
          }`,
        );
        return { ok: true, changed: true, model: applied };
      };

      const run = async (): Promise<ReviewModelSwitchResult> => {
        if (session) return applyToLive();
        // No session (or one still booting): retain the choice for the session
        // that `ensureSession` is about to create, then adopt it if it landed.
        pendingModel = { ...model };
        if (starting) {
          try {
            await starting;
          } catch {
            /* a failed boot leaves pendingModel for the next attempt */
          }
          if (session) {
            pendingModel = undefined;
            return applyToLive();
          }
        }
        return { ok: true, changed: true, model: { ...model } };
      };

      const next = modelLane.then(run, run);
      modelLane = next.then(
        () => undefined,
        () => undefined,
      );
      return next;
    },
    async abortRound() {
      try {
        abortController?.abort();
        noteExpectedAbort();
        await session?.abort();
      } catch {
        /* cancellation is best-effort */
      }
      if (state && state.phase !== "done") state.phase = "aborted";
    },
    async sendUserMessage(text: string, images?: unknown[]): Promise<boolean> {
      if (!session) return false;
      const trimmed = String(text ?? "").trim();
      if (!trimmed) return false;
      try {
        // SAFETY: the child is an SDK `AgentSession`. `ReviewChildSession` is a
        // deliberately narrow structural type that only declares what the review
        // round itself needs (prompt/followUp/abort/subscribe), so `steer` and
        // `isStreaming` have to be re-declared here. Both are feature-detected
        // below before use, so the widening cannot cause a missing-method call.
        const child = session as unknown as {
          isStreaming?: boolean;
          steer?: (message: string) => Promise<void>;
          prompt: (message: string, options?: unknown) => Promise<void>;
        };
        const hasImages = Array.isArray(images) && images.length > 0;
        if (child.isStreaming === true && typeof child.steer === "function") {
          // Mid-pass: steer rather than queueing a whole new turn.
          await child.steer(trimmed);
        } else {
          await child.prompt(trimmed, hasImages ? { images } : undefined);
        }
        return true;
      } catch (e: any) {
        deps.notify(
          `could not deliver your message to the reviewer (${String(e?.message ?? e)}); it went to the plan agent instead`,
          "warning",
        );
        return false;
      }
    },
    async teardown(reason) {
      await disposeSession({ reason });
    },
  };
}
