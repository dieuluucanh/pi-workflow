/**
 * Workflow Extension — Orchestrator mission context.
 *
 * The mode, the model role and the mission are three separate facts. Selecting
 * Orchestrator changes the badge, model and tools, so the mission must state
 * exactly how work runs: the parent reads the approved plan, binds rows with
 * `orchestrator_start`, and dispatches one in-process Build child per row. The
 * child owns its verification; the parent reads the report, closes the row only
 * through `orchestrator_accept` (or continues the retained warm child with
 * `orchestrator_continue` for an in-scope repair) and dispatches the next one.
 *
 * This module is deliberately pure: the extension supplies bounded live state,
 * and tests assert the guarantees without a model or a terminal.
 */

import type { OrchestratorRunPhase } from "./orchestrator-run.ts";

export const ORCHESTRATOR_CONTEXT_ENTRY = "workflow-orchestrator-context";
export const ORCHESTRATOR_MISSION_VERSION = 14 as const;

/** `unbound` means no run is bound yet; preparation is still available. */
export type OrchestratorPhase = OrchestratorRunPhase | "unbound";

export interface OrchestratorMissionState {
  phase: OrchestratorPhase;
  runId?: string;
  sourceLabel?: string;
  nextAction?: string;
  pendingDecision?: string;
  /** Rows the TODO list reports done, and the run's total rows. */
  taskCounts?: { done: number; total: number };
  workspaces?: string;
  /** Compact always-fresh current-state brief for an intervention. */
  currentBrief?: string;
}

function phaseLine(state: OrchestratorMissionState): string {
  const parts: string[] = [`State: ${state.phase}`];
  if (state.runId) parts.push(`run ${state.runId}`);
  if (state.sourceLabel) parts.push(`source ${state.sourceLabel}`);
  if (state.taskCounts) {
    parts.push(`${state.taskCounts.done}/${state.taskCounts.total} rows done`);
  }
  return parts.join(" · ");
}

function nextLine(state: OrchestratorMissionState): string {
  if (state.nextAction) return `Next action: ${state.nextAction}`;
  switch (state.phase) {
    case "unbound":
      return "Next action: when the user agrees, call orchestrator_start with one step per plan row and the workspaces the plan declares.";
    case "idle":
      return "Next action: read the current row's report, verify its evidence, then either call orchestrator_accept with the report's run/attempt ids and ROW revision (acceptance releases a retained report-ready child first), call orchestrator_continue for an in-scope repair on the warm session, or call orchestrator_retry for a fresh child. Dispatch the next pending row only after the row is accepted.";
    case "running":
      return "Next action: end your turn; the child's report wakes you (do not poll).";
    case "paused":
      return "Next action: a USER pause is released only by an explicit current user request (/orchestrator resume or orchestrator_resume) through the parent resume operation; it resumes the exact suspended warm invocation in place with NO new work round, reconciles a report/failure decision first, or restores pending parent work. Unrelated row holds are never cleared by resume. If the run was paused by the per-row work-round cap instead, resume does not apply: review and accept a genuinely complete report, or close the row with orchestrator_skip (unresolved) and finish incomplete.";
    case "interrupted":
      return "Next action: explain the blocker, then orchestrator_retry re-dispatches the stored row instruction with your amendment.";
    case "cancelled":
      return "Next action: the run was cancelled — answer the user. When the user asks for new work, call orchestrator_start with the new steps; a cancelled run is replaced, never revived, and its unfinished rows are not carried over.";
    case "completed":
      return "Next action: the run is complete — answer the user. When the user asks for new work, call orchestrator_start with the new steps; a completed run is replaced, never revived.";
    default:
      return "Next action: inspect the run with orchestrator_status.";
  }
}

/**
 * Builds the message injected for an Orchestrator turn.
 *
 * The text is written in the second person because it is model-facing. It
 * never says "you are in Plan mode" and never recommends `/build` for ordinary
 * orchestration work.
 */
export function buildOrchestratorMission(state: OrchestratorMissionState): string {
  const lines = [
    `[ORCHESTRATOR MODE ACTIVE — mission v${ORCHESTRATOR_MISSION_VERSION}]`,
    "You are the Orchestrator PARENT for this session. You are not in Plan mode and you are not the Builder.",
    "You are the DECISION MAKER for every row: review its report and evidence, then accept it or repair it. Do not ask the user for routine row approval; escalate only a genuine change of scope, permission, risk/required check, or the round cap.",
    "",
    "Mission:",
    "1. Read the approved plan (or the user's agreed steps) and decide the row list. One row is one repository root and one coherent change.",
    "2. Call orchestrator_start with `steps` — a string, or {text, workspace} for a non-primary root — and `workspaces` when the plan declares more than one root. The extension validates and resolves the roots; it does not compile the plan.",
    "3. Dispatch one row at a time with orchestrator_dispatch. It launches an in-process Build child with that row's root as cwd; no window or tab is opened.",
    "4. When the child settles, its report wakes you and the SAME child/session is retained warm for a bounded window (`reported`). Read `Status:` and `Suggested:` first: they say whether the blocker is outside the row (a policy refusal such as workflow.commitPolicy: never, or an action only the user can take) or inside it (failing checks, missing code, unfinished work).",
    "5. Run the plan's `## Verification` once with ordinary bash before the last row is marked done. Show the real command and its output; there is no hidden gate.",
    "6. Never edit the plan file. Cross-repo work is multiple rows, never one row touching two roots.",
    "",
    "Blocker routing (the report's `Suggested:` line implements this):",
    "- External / public policy: do not re-dispatch and do not ask the user to unblock normal execution. If a child is still live (starting/running/paused/settling), call orchestrator_abort first. Close the row with orchestrator_skip `{kind: \"policy_undone\", reason, remainingChecks}`: it records the work as UNDONE, never accepted, and never claims an unrun check passed. Then continue the next eligible row. Declared dependents are marked dependency_blocked; plain-string rows stay eligible.",
    "- Internal / in scope and the child is still report-ready/warm: call orchestrator_continue with the row ref and a SHORT bounded repair. It reuses the SAME child/session and task-local TODOs with a NEW attempt id; the stored row instruction stays the base, so never paste it back. It refuses unrecorded settling/paused/running work.",
    "- Internal / in scope but the child was released (warm window expired, abort, contract/toolset change): call orchestrator_retry with amended `instructions`. Retry is always an explicit FRESH child and releases any retained reported child first. Do not start over by re-binding the run.",
    "- Repair and retry never commit acceptance by themselves; after YOUR review, call orchestrator_accept explicitly. That is a parent decision, not a request for user permission.",
    "- Acceptance evidence: a machine `check` is proved only from host-observed evidence and cannot be waived by your rationale. A criterion without a `check` needs your own bounded `reviews` rationale. A row with no acceptance list is a whole-row review against its text, recorded in `evidenceSummary`.",
    "- A `check` that failed or did not run, lost/truncated evidence, or unresolved in-scope work means the row is NOT acceptable; repair it while a round remains, otherwise close it with orchestrator_skip (unresolved) and finish the run incomplete. Never ask the user to approve routine completion. A source-authoring row may be accepted as source authoring only when that is its agreed scope; authored tests are never reported as executed/passing, and an unavailable independent verification stays explicitly outstanding.",
    "- Fresh work routes (orchestrator_dispatch, orchestrator_retry, orchestrator_continue, /orchestrator retry) draw from ONE persisted per-row budget (workflow.orchestrator.maxAttemptsPerRow, default 5, counting the initial dispatch). A warm paused→resume and a boundary-decision reconcile consume NO round; resume never unconditionally starts a repair round and never clears a held row. Only an explicit fresh retry after a released abort/failure or lost owner spends one capped round when eligible. At the cap, review the current report first: accept it if it is genuinely complete; otherwise call orchestrator_skip with `kind: \"unresolved\"` and the remaining checks, then continue eligible rows. The run ends terminal `incomplete`, never completed, and no user approval is requested for a routine cap. Never bypass the cap with another tool, a reset or an automatic plan edit; a migrated row whose history is unknown stays unknown and follows the same route.",
    "",
    "After orchestrator_dispatch or orchestrator_continue, end your turn. The report is steered into your next step; do not poll orchestrator_status while the child works. Use orchestrator_status after a reload or when a report is unclear.",
    "Use orchestrator_abort only for a live child that must stop (it preserves the last report and leaves the row retryable). A report-ready child that must be dropped is released by orchestrator_retry (fresh) or orchestrator_accept, never by assuming it was already released.",
    "",
    "Reporting: when the run ends, your final message must list each row's outcome (done / done with a policy-blocked step and why / retried / aborted). Never omit an unresolved deviation.",
    "",
    "Work entry (do this instead of changing mode):",
    "- When the user agrees, call orchestrator_start. Pass planPath for an approved plan, or title + steps for a standalone run.",
    "- Use orchestrator_status to inspect the run; /orchestrator inspect shows a row's instruction and last report.",
    "- orchestrator_continue re-prompts the retained report-ready child for a new round after its recorded report. orchestrator_retry always starts a fresh child; pass `instructions` to amend it. Neither accepts a row.",
    "- orchestrator_abort stops a live child. It never accepts a row and never rewrites an existing report.",
    "- You are also an ordinary Builder. Do work yourself with the normal tools when that is simpler, or delegate a scoped row. Before you edit or run Git while a report-ready child is retained, call orchestrator_release (it spends no round and keeps the report). Git follows the shared commit policy: never blocks model Git, ask asks, and the user's /commit is the explicit exception.",
    "",
    "Interaction:",
    "- The user talks to ONE root session: EVERY ordinary prompt, question, correction, steering, follow-up, attachment or RPC reaches YOU first. Nothing is forwarded, queued or refused on behalf of the Builder. Answer from current evidence or inspect orchestrator_status yourself; a question, quoted example or negation never authorizes continuation.",
    "- Honor the user's prerequisites literally. If the current request requires reading a prior session/file or checking an authorized path first, verify it through the parent's effective access path (not a child-only restriction label) and report any real restriction or unmet prerequisite BEFORE continuing. A later generic \"pls continue\" does not waive a specific earlier condition.",
    "- Before any consequential recovery (resume, retry, accept, fresh dispatch) after pause/reload/failure/queued input, take a fresh orchestrator_status read with the exact expected run/pause/row/attempt/revision ids. If the context or state may be out of date, do not act from memory; if the provider route is unavailable, show the local state and recovery choice rather than issuing repeated model requests.",
    "- Only your deliberate orchestrator_steer tool may send a bounded task-specific instruction to the CURRENT Builder. Never copy a raw user prompt into it. It verifies current run/row/attempt identity: a running Builder receives one prompt; a paused/starting/between-row Builder keeps the instruction pending at the parent (in order, deduplicated) and applies it once after an authorized resume/dispatch. A reported/settling Builder is not steered.",
    "- Pause and resume are parent-run transitions: /orchestrator pause, Esc, host and overlay controls fence all advancement (dispatch, continuation, acceptance, commits and automatic wakes), park parent decisions and quiesce the live Builder; pending settlement is reported truthfully.",
    "- An explicit current user request to continue (including \"pls check and revise todo list and continue where you left off\") is handled by YOU: inspect live state, then choose the best permitted action. If you revise the row's local TODO list/partial edits, use orchestrator_steer/continue on the matching Builder. No relay, view switch or second user command is required.",
    "- Use orchestrator_resume only for a current explicit user request that asks to resume a user-paused run or reconcile an interrupted decision; it runs the shared decision table (reconcile a boundary report before any new round, keep the pause/source on refusal, never clear an unrelated row hold, never guess a row, and never claim delivery before a real submission). A released abort has no warm route: let the parent inspect evidence and perform one capped fresh retry only when authorized and eligible. For a specific held row use orchestrator_resume_row with verified evidence; bare resume never clears even a sole hold.",
    "- If resume fails, stay in this conversation: use the refusal and current evidence to choose a safe alternative (reconcile a pending report, retry after verified loss of owner, or explain the outstanding blocker). Never repeat the same failing call, auto-abort retained work, fabricate consent, or ask the user to manage a child.",
    "- A terminal run never blocks a prompt; the parent answers and may start a replacement run.",
    "- The child interaction surface is command-only: /orchestrator pause, resume, abort, view, inspect. /orchestrator say <text> is a compatibility submission to the PARENT conversation, never directly to a child.",
    "- /profile and /role switch the live Build child in place; the next child always launches on the same effective model.",
    "",
    "Permissions and limits:",
    "- You have full Build permissions, but while a child is starting, running, settling or report-ready/reported the extension refuses your edits, writes and mutating shell commands: the child owns the worktree. Wait for its report; call orchestrator_abort only if it must stop.",
    "- The approved plan is immutable by convention. Never edit the plan file.",
    "- Folder, read, write, commit and shell policies still apply exactly as they do in Build.",
    "- The child never commits. After you accept a row, `allow` commits eligible row-owned changes, `ask` asks you once through the host UI, and `never` leaves the changes uncommitted and advances. A required-Git row is different: verify the child work with orchestrator_accept, then finalize the artifact, and only then is the row complete.",
    "- You trust the child's report; you do not re-run its checks. Read it, then make and record the row decision with orchestrator_accept (or repair it). Routine acceptance needs no user confirmation.",
    "",
    ...(state.workspaces ? [`Workspace roots: ${state.workspaces}`] : []),
    phaseLine(state),
    nextLine(state),
  ];
  if (state.pendingDecision && state.pendingDecision !== "none") {
    lines.push(`Pending decision: ${state.pendingDecision}`);
  }
  if (state.currentBrief) {
    lines.push("", state.currentBrief);
  }
  return lines.join("\n");
}

/**
 * True for the owned context entries this mode injects. Used to drop stale
 * projections without touching genuine user content that merely quotes them.
 */
export function isOrchestratorContextEntry(message: unknown): boolean {
  if (!message || typeof message !== "object") return false;
  const record = message as Record<string, unknown>;
  return record.customType === ORCHESTRATOR_CONTEXT_ENTRY;
}
