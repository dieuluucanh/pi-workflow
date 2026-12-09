/**
 * Workflow Extension — the AppPilot tool gate for Plan and reviewer-owned turns.
 *
 * AppPilot's own live ceiling (`app-pilot-live-ceiling.ts`) covers the tools that
 * actually cross into the native helper: capture/observe and native input. The
 * three AppPilot *plan-surface* tools (`app_pilot_plan`, `app_pilot_propose`,
 * `app_pilot_step`) never call the helper, so they never reach that ceiling.
 * They still mutate the in-memory task/step authority that later gates native
 * effects, so Plan and reviewer-owned turns must refuse them too.
 *
 * The rule is an ALLOWLIST, not a denylist: every `app_pilot_*` name that is not
 * one of the five passive/emergency controls is refused. A future or renamed
 * native-effect tool therefore cannot regain desktop action in Plan by simply
 * not being on an old list.
 *
 * Passive/emergency controls stay available in every mode:
 *   - `app_pilot_status`  — passive capability/plan diagnostics.
 *   - `app_pilot_report`  — passive progress/receipt summary.
 *   - `app_pilot_stop`    — the emergency exit; revokes plan authority.
 *   - `app_pilot_apps`    — reads only the human-approved target scope.
 *   - `app_pilot_evidence`— bounded, redacted metadata for an opaque capture id.
 *
 * Everything else (`plan`, `propose`, `step`, `observe`, `capture`, `input`, and
 * any future native-effect name) is refused while Plan or a review round owns
 * the turn.
 */

import type { WorkflowMode } from "./workflow-mode.ts";

/** The exact passive/emergency AppPilot tools allowed in Plan/reviewer turns. */
export const APPPILOT_SAFE_CONTROL_TOOLS = Object.freeze([
  "app_pilot_status",
  "app_pilot_report",
  "app_pilot_stop",
  "app_pilot_apps",
  "app_pilot_evidence",
] as const);

export type AppPilotSafeControlTool = (typeof APPPILOT_SAFE_CONTROL_TOOLS)[number];

const SAFE_CONTROLS: ReadonlySet<string> = new Set(APPPILOT_SAFE_CONTROL_TOOLS);
const APPPILOT_TOOL_PREFIX = "app_pilot_";

export interface AppPilotPlanGateInput {
  readonly mode: WorkflowMode;
  readonly toolName: string;
  /** True while a review round owns this session's turn. */
  readonly reviewerOwned?: boolean;
}

/**
 * Returns the refusal text for one AppPilot tool call, or `undefined` when the
 * call may proceed. Pure and total: it never throws and never widens authority.
 */
export function appPilotPlanToolRefusal(
  input: AppPilotPlanGateInput,
): string | undefined {
  const name = typeof input.toolName === "string" ? input.toolName.trim() : "";
  if (!name || !name.startsWith(APPPILOT_TOOL_PREFIX)) return undefined;
  if (SAFE_CONTROLS.has(name)) return undefined;
  if (input.mode === "plan") {
    return (
      `Plan mode cannot act on the desktop: \`${name}\` mutates the AppPilot ` +
      "task/step authority. Finish the plan, approve it, and switch to Build or " +
      "Orchestrator. Passive `app_pilot_status`/`report`, the emergency " +
      "`app_pilot_stop`, and the read-only `apps`/`evidence` tools stay available."
    );
  }
  if (input.reviewerOwned === true) {
    return (
      `A reviewer-owned turn cannot mutate AppPilot task/step authority: ` +
      `\`${name}\` is refused while the review round owns the session. Finish the ` +
      "review and let the Build/Orchestrator owner act. Passive " +
      "`app_pilot_status`/`report`, the emergency `app_pilot_stop`, and the " +
      "read-only `apps`/`evidence` tools stay available."
    );
  }
  return undefined;
}

/** True when a tool name is one this module governs. */
export function isAppPilotTool(name: unknown): boolean {
  return typeof name === "string" && name.trim().startsWith(APPPILOT_TOOL_PREFIX);
}
