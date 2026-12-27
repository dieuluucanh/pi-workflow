/**
 * Workflow Extension — pure classification of a human root request.
 *
 * The text classification is advisory input to the parent's reasoning; it never
 * dispatches work by itself. The parent still inspects current state and calls
 * an explicit checked tool. The classifier only distinguishes a clear
 * contextual continuation from a question, negation or quoted command so an
 * action tool cannot borrow the wrong human message as authority.
 */

export type OrchestratorRequestKind =
  | "continuation"
  | "explicit_resume"
  | "question"
  | "negation"
  | "quoted_command"
  | "prompt"
  | "empty";

export interface OrchestratorRequestClassification {
  kind: OrchestratorRequestKind;
  /** True only for a clear positive continuation/resume request. */
  authorizesRecovery: boolean;
  /** True when the text names an explicit prerequisite to check first. */
  requiresPrerequisiteCheck: boolean;
}

const QUESTION_START =
  /^(?:what|why|how|when|where|who|which|is|are|was|were|can|could|would|should|did|do|does|has|have)\b/i;
const NEGATION =
  /\b(?:do not|don't|dont|never|stop|no|not now|without resuming|without continuing|don't resume|do not resume|cancel)\b/i;
const QUOTED_WHOLE = /^\s*(?:"[^"]*"|'[^']*'|`[^`]*`)\s*$/;
const QUOTED_COMMAND =
  /["'`][^"'`]*(?:\/orchestrator\s+(?:resume|retry|pause|abort)|orchestrator_resume|orchestrator_retry)[^"'`]*["'`]/i;
const CONTINUATION =
  /\b(?:continue|carry on|keep going|go on|proceed|pick up|where you left off|resume|unpause|release the pause)\b/i;
const EXPLICIT_RESUME =
  /\b(?:resume|unpause|release the pause|lift the pause)\b/i;
const PREREQUISITE =
  /\b(?:after|once|first|before|provided|if|read|check|requires?|must|prerequisit|only after|do not continue until)\b/i;

export function classifyOrchestratorUserRequest(
  text: unknown,
): OrchestratorRequestClassification {
  const raw = typeof text === "string" ? text.replace(/\s+/g, " ").trim() : "";
  if (!raw) return { kind: "empty", authorizesRecovery: false, requiresPrerequisiteCheck: false };
  const requiresPrerequisiteCheck = PREREQUISITE.test(raw);
  if (QUOTED_WHOLE.test(raw) || QUOTED_COMMAND.test(raw)) {
    return { kind: "quoted_command", authorizesRecovery: false, requiresPrerequisiteCheck };
  }
  if (NEGATION.test(raw)) {
    return { kind: "negation", authorizesRecovery: false, requiresPrerequisiteCheck };
  }
  if (raw.includes("?") || QUESTION_START.test(raw)) {
    return { kind: "question", authorizesRecovery: false, requiresPrerequisiteCheck };
  }
  if (EXPLICIT_RESUME.test(raw) && CONTINUATION.test(raw)) {
    return { kind: "explicit_resume", authorizesRecovery: true, requiresPrerequisiteCheck };
  }
  if (CONTINUATION.test(raw)) {
    const direct =
      /^(?:pls |please |ok |okay |now |go ahead and )?(?:continue|resume|carry on|keep going|go on|proceed|unpause)\b/i.test(raw) ||
      /\b(?:continue|resume|carry on|keep going|go on|proceed|pick up)\b[^.?!]{0,60}\b(?:where you left off|from where|the remaining|the work|this)\b/i.test(raw) ||
      /^pls continue$/i.test(raw);
    return {
      kind: direct ? "continuation" : "prompt",
      authorizesRecovery: direct,
      requiresPrerequisiteCheck,
    };
  }
  return {
    kind: EXPLICIT_RESUME.test(raw) ? "explicit_resume" : "prompt",
    authorizesRecovery: EXPLICIT_RESUME.test(raw),
    requiresPrerequisiteCheck,
  };
}
