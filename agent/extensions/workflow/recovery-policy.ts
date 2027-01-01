/**
 * Workflow Extension — pure recovery policy and scoped incident reducer.
 *
 * Two responsibilities, both host-free and side-effect free:
 *
 *  - `createRecoveryIncidentTracker`: group recurring failures by scoped
 *    obligation/command family, failure class, normalized first failing
 *    assertion/stage and expected outcome; keep input revision separate so an
 *    edit earns activity credit without erasing an unresolved symptom.
 *  - `decideRecovery`: one ordered decision table whose guards always win.
 *    It only recommends a disposition; existing gates keep all permission,
 *    commit, acceptance and TODO authority.
 */
import { createHash } from "node:crypto";
import { sanitizeRecoveryText } from "./recovery-state.ts";

// ── Modes ────────────────────────────────────────────────────────────

export type RecoveryMode = "off" | "observe" | "advise" | "enforce";
export const RECOVERY_MODES: readonly RecoveryMode[] = [
  "off",
  "observe",
  "advise",
  "enforce",
];
/** Strongest mode proven safe by the offline recovery gates. */
export const DEFAULT_RECOVERY_MODE: RecoveryMode = "advise";

export const RECOVERY_MODE_ENV = "PI_WORKFLOW_RECOVERY_MODE";

/**
 * Resolve an explicit mode from config/env. Absent/empty uses the documented
 * default; an unknown value fails safe to `off` so a typo cannot enforce.
 */
export function resolveRecoveryMode(value: unknown): RecoveryMode {
  if (value === undefined || value === null || value === "") {
    return DEFAULT_RECOVERY_MODE;
  }
  return isRecoveryMode(value) ? value : "off";
}

export function isRecoveryMode(value: unknown): value is RecoveryMode {
  return typeof value === "string" && (RECOVERY_MODES as readonly string[]).includes(value);
}

// ── Incident grouping ────────────────────────────────────────────────

export interface RecoveryIncidentInput {
  scopeId: string;
  /** Admitted session facts: owner, run, workspace and row isolate work. */
  owner?: string;
  runId?: string;
  workspace?: string;
  rowRef?: string;
  obligationId?: string;
  command?: string;
  commandFamily?: string;
  failureClass: string;
  assertion?: string;
  firstFailingAssertion?: string;
  stage?: string;
  expectedOutcome: string;
  inputRevision?: string;
  at?: number | null;
  maskedExit?: boolean;
  exitCode?: number | null;
  /** Expected nonzero (negative test) is not an incident. */
  expectedFailure?: boolean;
  /** Output used only to derive a normalized first failing line; not stored. */
  output?: string;
  firstMissingEvent?: string;
  previousApproach?: string;
  requiredProof?: string;
  expectedVsObserved?: string;
}

export interface RecoveryIncidentObservation {
  inputRevision: string;
  at: number | null;
  maskedExit: boolean;
  exitCode: number | null;
}

export interface RecoveryIncident {
  id: string;
  fingerprint: string;
  scopeId: string;
  obligationId: string | null;
  commandFamily: string;
  failureClass: string;
  assertion: string;
  stage: string;
  expectedOutcome: string;
  firstMissingEvent: string;
  previousApproach: string;
  requiredProof: string;
  expectedVsObserved: string;
  observations: RecoveryIncidentObservation[];
  nonDiscriminatingAttempts: number;
  status: "open" | "resolved";
  resolutionEvidence?: string;
}

export interface IncidentTrackerLimits {
  maxIncidents: number;
  maxObservationsPerIncident: number;
}

export const INCIDENT_TRACKER_LIMITS: IncidentTrackerLimits = Object.freeze({
  maxIncidents: 16,
  maxObservationsPerIncident: 4,
});

export const MAX_ADVISORY_ATTEMPTS_BEFORE_SUPPRESSION = 2;

/** Strip volatile formatting only for grouping; never persists output. */
export function normalizeFailureText(value: unknown): string {
  let text = typeof value === "string" ? value : "";
  text = text.replace(/\x1b\[[0-9;]*m/g, "");
  text = text
    .replace(/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?\b/g, "<timestamp>")
    .replace(/\b\d{1,2}:\d{2}:\d{2}(?:\.\d+)?\b/g, "<time>")
    .replace(/\b\d+(?:\.\d+)?\s*(?:ms|milliseconds?|seconds?|secs?|s)\b/gi, "<duration>")
    .replace(/(?:[A-Za-z]:)?[\\/](?:Users|home|tmp|var[\\/]folders)[\\/][^\s:'"),]+/gi, "<temp-root>")
    .replace(/\bpid[=: ]\d+\b/gi, "pid=<pid>");
  return text.replace(/\s+/g, " ").trim().toLowerCase();
}

/** Stable command family: wrapper changes keep the same scoped obligation. */
export function normalizeCommandFamily(command: unknown): string {
  let text = typeof command === "string" ? command.trim() : "";
  if (!text) return "unknown-command";
  text = text.replace(/\s+/g, " ");
  // Strip common wrappers/timeout prefixes; the inner command is the family.
  for (let i = 0; i < 4; i += 1) {
    const next = text
      .replace(/^(?:timeout\s+\S+\s+|command\s+|nice\s+(?:-\S+\s+)?|env\s+(?:\S+=\S+\s+)+)/i, "")
      .replace(/^(?:npx|pnpx|bunx|npm\s+exec|pnpm\s+exec|yarn\s+exec)\s+(?:--\s+)?/, "");
    if (next === text) break;
    text = next;
  }
  const testFile = text.match(/[A-Za-z0-9_.-]+\.(?:test|spec)\.[cm]?[jt]sx?/i)?.[0];
  if (testFile) return `${text.split(/\s+/)[0]}:${testFile.toLowerCase()}`;
  const tokens = text.split(/\s+/).filter((token) => !token.startsWith("-"));
  return tokens.slice(0, 3).join(" ").toLowerCase();
}

/**
 * Structured failure categories. Facts supplied by the host win over text;
 * text is only an advisory fallback and never overrides a structured fact.
 */
export type RecoveryFailureCategory =
  | "environment"
  | "dependency"
  | "compilation"
  | "assertion"
  | "test-infrastructure"
  | "process-lifetime"
  | "permissions"
  | "tool-contract"
  | "verification-mismatch"
  | "missing-information"
  | "external-dependency"
  | "human-decision"
  | "provider-failure"
  | "context-degradation"
  | "unknown";

export interface RecoveryFailureFacts {
  exitCode?: number | null;
  maskedExit?: boolean;
  timedOut?: boolean;
  aborted?: boolean;
  permissionDenied?: boolean;
  providerError?: boolean;
  contextDegraded?: boolean;
  humanDecisionRequired?: boolean;
  externalDependency?: boolean;
  missingInformation?: string | null;
  verificationMismatch?: boolean;
  toolContractError?: boolean;
  processExited?: boolean;
  dependencyMissing?: boolean;
  compileError?: boolean;
  environmentError?: boolean;
  assertion?: string | null;
  stage?: string;
  output?: string;
}

export interface RecoveryFailureClassification {
  category: RecoveryFailureCategory;
  confidence: "structured" | "advisory" | "unknown";
  /** Other structured categories that also matched; never silently dropped. */
  conflicting: RecoveryFailureCategory[];
  reasons: string[];
}

/**
 * Classify a failure from structured facts first. Conflicting structured
 * evidence keeps the highest-precedence category but reports the others, so
 * a caller can ask for one more probe instead of acting on a guess. Terminal
 * formatting is stripped; no PTY-specific assumption is made.
 */
export function classifyRecoveryFailure(
  facts: RecoveryFailureFacts,
): RecoveryFailureClassification {
  const structured: Array<[RecoveryFailureCategory, boolean, string]> = [
    ["human-decision", facts.humanDecisionRequired === true, "human decision required"],
    ["permissions", facts.permissionDenied === true, "permission denied"],
    ["provider-failure", facts.providerError === true, "provider error"],
    ["context-degradation", facts.contextDegraded === true, "context degraded"],
    ["process-lifetime", facts.aborted === true, "run aborted"],
    ["process-lifetime", facts.timedOut === true, "operation timed out"],
    ["tool-contract", facts.toolContractError === true, "tool contract error"],
    ["verification-mismatch", facts.verificationMismatch === true, "verification mismatch"],
    ["dependency", facts.dependencyMissing === true, "dependency missing"],
    ["compilation", facts.compileError === true, "compilation failed"],
    ["environment", facts.environmentError === true, "environment error"],
    ["external-dependency", facts.externalDependency === true, "external dependency"],
    ["missing-information", Boolean(facts.missingInformation), "information missing"],
    ["test-infrastructure", facts.maskedExit === true, "exit status was masked"],
    [
      "assertion",
      typeof facts.assertion === "string" && facts.assertion.trim().length > 0,
      "assertion reported",
    ],
    ["process-lifetime", facts.processExited === true, "process exited"],
  ];
  const matched: RecoveryFailureCategory[] = [];
  const reasons: string[] = [];
  for (const [category, on, reason] of structured) {
    if (!on) continue;
    if (!matched.includes(category)) matched.push(category);
    reasons.push(reason);
  }
  if (matched.length > 0) {
    return {
      category: matched[0]!,
      confidence: "structured",
      conflicting: matched.slice(1),
      reasons,
    };
  }

  const text = normalizeFailureText(facts.output ?? "");
  const advisory: Array<[RecoveryFailureCategory, RegExp, string]> = [
    ["permissions", /\beacces\b|\beperm\b|permission denied|access is denied/, "permission text"],
    ["dependency", /cannot find module|module_not_found|missing dependency/, "dependency text"],
    ["compilation", /error ts\d+|syntaxerror|compileerror|build failed/, "compile text"],
    [
      "external-dependency",
      /econnrefused|enotfound|getaddrinfo|\bnetwork\b|rate limit|\b429\b|\b503\b/,
      "external dependency text",
    ],
    ["context-degradation", /context (?:window|length)|auto-compact|compaction/, "context text"],
    ["process-lifetime", /timed out|timeout|etimedout|\bkilled\b|signal sig/, "timeout text"],
    ["test-infrastructure", /^exit(?: code)?\s*[:=]\s*-?[1-9]\d*\s*$/m, "masked exit text"],
    [
      "assertion",
      /assertionerror|\bfail(?:ed)?\b|not ok \d+|expected .* (?:to be|received)/,
      "assertion text",
    ],
    [
      "environment",
      /command not found|is not recognized as an internal or external command|no such file or directory/,
      "environment text",
    ],
  ];
  const found: RecoveryFailureCategory[] = [];
  const advisoryReasons: string[] = [];
  for (const [category, pattern, reason] of advisory) {
    if (!pattern.test(text)) continue;
    if (!found.includes(category)) found.push(category);
    advisoryReasons.push(reason);
  }
  if (found.length > 0) {
    return {
      category: found[0]!,
      confidence: "advisory",
      conflicting: found.slice(1),
      reasons: advisoryReasons,
    };
  }
  return { category: "unknown", confidence: "unknown", conflicting: [], reasons: [] };
}

function firstFailureLine(output: string): string {
  for (const line of output.split(/\r?\n/)) {
    if (/^\s*(?:FAIL(?:ED)?\b|AssertionError\b|Error:|TimeoutError\b|not ok \d+\b|exit(?: code)?\s*[:=])/i.test(line)) {
      return line.trim();
    }
  }
  return "";
}

export function incidentFingerprint(input: RecoveryIncidentInput): string {
  const obligation = input.obligationId ?? "";
  const family =
    input.obligationId
      ? `obligation:${normalizeFailureText(input.obligationId)}`
      : input.commandFamily
        ? normalizeFailureText(input.commandFamily)
        : normalizeCommandFamily(input.command);
  const failureClass = normalizeFailureText(input.failureClass || "unknown");
  const assertion = normalizeFailureText(
    input.firstFailingAssertion ??
      input.assertion ??
      firstFailureLine(String(input.output ?? "")) ??
      "",
  ).slice(0, 160);
  const stage = normalizeFailureText(input.stage ?? "").slice(0, 80);
  const expected = normalizeFailureText(input.expectedOutcome || "success").slice(0, 80);
  const payload = [
    normalizeFailureText(input.scopeId),
    input.owner ? `owner:${normalizeFailureText(input.owner)}` : "",
    input.runId ? `run:${normalizeFailureText(input.runId)}` : "",
    input.workspace ? `workspace:${normalizeFailureText(input.workspace).slice(0, 120)}` : "",
    input.rowRef ? `row:${normalizeFailureText(input.rowRef)}` : "",
    obligation ? normalizeFailureText(obligation) : family,
    failureClass,
    assertion,
    stage,
    expected,
  ]
    .filter(Boolean)
    .join("|");
  return createHash("sha256").update(payload).digest("hex");
}

export interface IncidentObservationResult {
  accepted: boolean;
  reason?: "expected-failure";
  incident?: RecoveryIncident;
  symptomCount: number;
  repeated: boolean;
  stageChanged: boolean;
}

export interface RecoveryIncidentTracker {
  readonly limits: IncidentTrackerLimits;
  observe(input: RecoveryIncidentInput): IncidentObservationResult;
  noteRecoveryAttempt(id: string, options: { discriminating: boolean }): RecoveryIncident | null;
  recordPass(input: {
    scopeId: string;
    incidentId?: string;
    obligationId?: string;
    commandFamily?: string;
    command?: string;
    inputRevision?: string;
    evidence?: string;
  }): string[];
  open(scopeId?: string): RecoveryIncident[];
  all(): RecoveryIncident[];
  get(id: string): RecoveryIncident | null;
  reset(): void;
}

function cloneIncident(incident: RecoveryIncident): RecoveryIncident {
  return {
    ...incident,
    observations: incident.observations.map((item) => ({ ...item })),
  };
}

export function createRecoveryIncidentTracker(
  partial: Partial<IncidentTrackerLimits> = {},
): RecoveryIncidentTracker {
  const limits: IncidentTrackerLimits = {
    maxIncidents: Math.min(
      64,
      Math.max(1, Math.trunc(partial.maxIncidents ?? INCIDENT_TRACKER_LIMITS.maxIncidents)),
    ),
    maxObservationsPerIncident: Math.min(
      16,
      Math.max(
        1,
        Math.trunc(
          partial.maxObservationsPerIncident ??
            INCIDENT_TRACKER_LIMITS.maxObservationsPerIncident,
        ),
      ),
    ),
  };
  const incidents = new Map<string, RecoveryIncident>();
  const order: string[] = [];

  function prune(): void {
    while (incidents.size > limits.maxIncidents) {
      const oldestResolved = order.find((id) => incidents.get(id)?.status === "resolved");
      const victim = oldestResolved ?? order[0];
      if (!victim) break;
      incidents.delete(victim);
      const index = order.indexOf(victim);
      if (index >= 0) order.splice(index, 1);
    }
  }

  return {
    limits,
    observe(input) {
      if (input.expectedFailure === true) {
        return { accepted: false, reason: "expected-failure", symptomCount: 0, repeated: false, stageChanged: false };
      }
      const fp = incidentFingerprint(input);
      const existing = [...incidents.values()].find(
        (item) => item.fingerprint === fp && item.status === "open",
      );
      const observation: RecoveryIncidentObservation = {
        inputRevision: sanitizeRecoveryText(input.inputRevision ?? "unknown", 100),
        at: typeof input.at === "number" && Number.isFinite(input.at) ? input.at : null,
        maskedExit: input.maskedExit === true,
        exitCode:
          typeof input.exitCode === "number" && Number.isFinite(input.exitCode)
            ? Math.trunc(input.exitCode)
            : null,
      };
      if (existing) {
        existing.observations.push(observation);
        while (existing.observations.length > limits.maxObservationsPerIncident) {
          existing.observations.shift();
        }
        if (input.firstMissingEvent) {
          existing.firstMissingEvent = sanitizeRecoveryText(input.firstMissingEvent, 160);
        }
        if (input.previousApproach) {
          existing.previousApproach = sanitizeRecoveryText(input.previousApproach, 200);
        }
        if (input.requiredProof) {
          existing.requiredProof = sanitizeRecoveryText(input.requiredProof, 200);
        }
        if (input.expectedVsObserved) {
          existing.expectedVsObserved = sanitizeRecoveryText(input.expectedVsObserved, 200);
        }
        return {
          accepted: true,
          incident: cloneIncident(existing),
          symptomCount: existing.observations.length,
          repeated: existing.observations.length >= 2,
          stageChanged: false,
        };
      }
      const id = `inc-${fp.slice(0, 12)}`;
      const incident: RecoveryIncident = {
        id,
        fingerprint: fp,
        scopeId: sanitizeRecoveryText(input.scopeId, 120),
        obligationId: input.obligationId ? sanitizeRecoveryText(input.obligationId, 120) : null,
        commandFamily:
          input.commandFamily
            ? sanitizeRecoveryText(input.commandFamily, 160)
            : input.obligationId
              ? `obligation:${input.obligationId}`
              : normalizeCommandFamily(input.command),
        failureClass: sanitizeRecoveryText(input.failureClass || "unknown", 80),
        assertion: sanitizeRecoveryText(
          input.firstFailingAssertion ?? input.assertion ?? firstFailureLine(String(input.output ?? "")),
          180,
        ),
        stage: sanitizeRecoveryText(input.stage ?? "", 100),
        expectedOutcome: sanitizeRecoveryText(input.expectedOutcome || "success", 120),
        firstMissingEvent: sanitizeRecoveryText(input.firstMissingEvent ?? "", 160),
        previousApproach: sanitizeRecoveryText(input.previousApproach ?? "", 200),
        requiredProof: sanitizeRecoveryText(input.requiredProof ?? "", 200),
        expectedVsObserved: sanitizeRecoveryText(input.expectedVsObserved ?? "", 200),
        observations: [observation],
        nonDiscriminatingAttempts: 0,
        status: "open",
      };
      incidents.set(id, incident);
      order.push(id);
      prune();
      return {
        accepted: true,
        incident: cloneIncident(incident),
        symptomCount: 1,
        repeated: false,
        stageChanged: false,
      };
    },
    noteRecoveryAttempt(id, options) {
      const incident = incidents.get(id);
      if (!incident || incident.status !== "open") return null;
      if (!options.discriminating) {
        incident.nonDiscriminatingAttempts += 1;
      }
      return cloneIncident(incident);
    },
    recordPass(input) {
      const scope = sanitizeRecoveryText(input.scopeId, 120);
      const obligation = input.obligationId ? sanitizeRecoveryText(input.obligationId, 120) : null;
      const family = input.commandFamily
        ? sanitizeRecoveryText(input.commandFamily, 160)
        : input.command
          ? normalizeCommandFamily(input.command)
          : null;
      const cleared: string[] = [];
      for (const incident of incidents.values()) {
        if (incident.status !== "open" || incident.scopeId !== scope) continue;
        const relevant =
          input.incidentId !== undefined
            ? incident.id === input.incidentId
            : obligation !== null && incident.obligationId !== null
              ? incident.obligationId === obligation
              : family !== null &&
                (incident.commandFamily === family ||
                  (incident.obligationId === null &&
                    normalizeCommandFamily(incident.commandFamily) === family));
        if (!relevant) continue;
        incident.status = "resolved";
        incident.resolutionEvidence = sanitizeRecoveryText(
          input.evidence ?? `pass@${input.inputRevision ?? "current"}`,
          160,
        );
        cleared.push(incident.id);
      }
      return cleared;
    },
    open(scopeId) {
      return [...incidents.values()]
        .filter((incident) => incident.status === "open" && (scopeId === undefined || incident.scopeId === scopeId))
        .map(cloneIncident);
    },
    all: () => [...incidents.values()].map(cloneIncident),
    get: (id) => {
      const incident = incidents.get(id);
      return incident ? cloneIncident(incident) : null;
    },
    reset() {
      incidents.clear();
      order.length = 0;
    },
  };
}

// ── Pure recovery decision table ─────────────────────────────────────

export type RecoveryAction =
  | "yield"
  | "surface-restriction"
  | "wait"
  | "ask-human"
  | "record-failure"
  | "request-diagnostic"
  | "suppress-retry"
  | "run-check"
  | "accept";

export interface RecoveryDecisionInput {
  mode?: RecoveryMode;
  guards?: {
    userAbort?: boolean;
    scopeChanged?: boolean;
    supersedingMessage?: boolean;
    hostVeto?: boolean;
    forbiddenAction?: string;
    quarantinedShell?: boolean;
    unknownCleanup?: boolean;
    permittedAlternatives?: string[];
  };
  activity?: {
    providerRetry?: boolean;
    childActive?: boolean;
    toolActive?: boolean;
    phase?: string;
    elapsedMs?: number;
    lastEvidence?: string;
    cancelAvailable?: boolean;
  };
  human?: {
    requiredChoice?: boolean;
    externalDependency?: boolean;
    missingFields?: string[];
    requestId?: string;
  };
  checks?: {
    requiredOpen?: string[];
    failed?: string[];
    stale?: string[];
    unsupported?: string[];
    allSatisfied?: boolean;
  };
  failure?: {
    incidentId?: string;
    symptomKey?: string;
    failureClass?: string;
    assertion?: string;
    stage?: string;
    expectedOutcome?: string;
    inputRevision?: string;
    symptomCount?: number;
    nonDiscriminatingAttempts?: number;
    firstMissingEvent?: string;
    expectedVsObserved?: string;
    previousApproach?: string;
    requiredProof?: string;
  };
  evidenceRefs?: string[];
}

export interface RecoveryDisposition {
  action: RecoveryAction;
  reason: string;
  evidenceRefs: string[];
  nextObjective?: string;
  explanation: string;
}

function boundedRefs(refs: string[] | undefined): string[] {
  return (refs ?? [])
    .slice(0, 12)
    .map((ref) => sanitizeRecoveryText(ref, 120))
    .filter(Boolean);
}

/**
 * Ordered table. Guards always win over recovery suggestions. Identical
 * inputs always produce identical output; the function does no I/O.
 */
export function decideRecovery(input: RecoveryDecisionInput): RecoveryDisposition {
  const refs = boundedRefs(input.evidenceRefs);
  const guards = input.guards ?? {};
  if (
    guards.userAbort ||
    guards.scopeChanged ||
    guards.supersedingMessage ||
    guards.hostVeto
  ) {
    const reason = guards.userAbort
      ? "user-abort"
      : guards.scopeChanged
        ? "scope-changed"
        : guards.supersedingMessage
          ? "superseding-message"
          : "host-veto";
    return {
      action: "yield",
      reason,
      evidenceRefs: refs,
      explanation: "Existing guard/yield wins immediately; cancel owned UI and ignore stale callbacks.",
    };
  }
  if (guards.forbiddenAction || guards.quarantinedShell || guards.unknownCleanup) {
    const restriction = guards.forbiddenAction
      ? `forbidden action: ${guards.forbiddenAction}`
      : guards.quarantinedShell
        ? "shell is quarantined"
        : "cleanup outcome is unknown";
    const alternatives = (guards.permittedAlternatives ?? [])
      .slice(0, 8)
      .map((item) => sanitizeRecoveryText(item, 120))
      .filter(Boolean);
    return {
      action: "surface-restriction",
      reason: guards.quarantinedShell
        ? "shell-quarantined"
        : guards.unknownCleanup
          ? "unknown-cleanup"
          : "forbidden-action",
      evidenceRefs: refs,
      nextObjective:
        `Restriction: ${restriction}. Permitted alternatives: ${alternatives.join(", ") || "none; resolve the guard or ask the operator"}. Do not automatically reset the guard.`,
      explanation: "Surface the exact restriction; existing Shell Guarantee / policy stays authoritative.",
    };
  }
  const activity = input.activity ?? {};
  if (activity.providerRetry || activity.childActive || activity.toolActive) {
    const phase = activity.phase ?? (activity.providerRetry ? "provider retry" : activity.childActive ? "child active" : "tool active");
    const elapsed = typeof activity.elapsedMs === "number" ? `${Math.max(0, Math.round(activity.elapsedMs))} ms` : "unknown time";
    return {
      action: "wait",
      reason: activity.providerRetry ? "provider-retry" : activity.childActive ? "child-active" : "tool-active",
      evidenceRefs: refs,
      nextObjective: `Wait (${phase}, elapsed ${elapsed}). Last evidence: ${sanitizeRecoveryText(activity.lastEvidence ?? "none", 120)}. Cancel path: ${activity.cancelAvailable === false ? "unavailable" : "available"}. Do not dispatch a duplicate.`,
      explanation: "Legitimate activity is in flight; wait for an outcome, deadline or explicit cancellation.",
    };
  }
  const human = input.human ?? {};
  if (human.requiredChoice || human.externalDependency) {
    const missing = (human.missingFields ?? []).slice(0, 12).map((item) => sanitizeRecoveryText(item, 80));
    return {
      action: "ask-human",
      reason: human.requiredChoice ? "required-human-choice" : "external-dependency",
      evidenceRefs: refs,
      nextObjective: `Finish independent safe checks, ask once${human.requestId ? ` for request ${human.requestId}` : ""}, and suspend dependent work.${missing.length ? ` Missing: ${missing.join(", ")}.` : ""}`,
      explanation: "A human choice or external dependency blocks dependent work; no automatic request may run before authorization.",
    };
  }
  const failure = input.failure;
  if (failure && (failure.symptomCount ?? 1) <= 1 && (failure.nonDiscriminatingAttempts ?? 0) === 0) {
    return {
      action: "record-failure",
      reason: failure.failureClass ? `first-failure:${failure.failureClass}` : "first-failure",
      evidenceRefs: refs,
      nextObjective: "Record the symptom and expected outcome; preserve failed evidence.",
      explanation: "First failure: keep evidence without requesting a new probe yet.",
    };
  }
  if (
    failure &&
    (failure.nonDiscriminatingAttempts ?? 0) >= MAX_ADVISORY_ATTEMPTS_BEFORE_SUPPRESSION
  ) {
    return {
      action: "suppress-retry",
      reason: "non-discriminating-recovery-attempts",
      evidenceRefs: refs,
      nextObjective: `Do not repeat the identical automatic retry. Offer a bounded local diagnosis, a genuinely different approach, or a specific external request${failure.firstMissingEvent ? ` around "${sanitizeRecoveryText(failure.firstMissingEvent, 120)}"` : ""}.`,
      explanation: "Two non-discriminating recovery attempts already ran; suppress the identical auto-retry.",
    };
  }
  if (failure && (failure.symptomCount ?? 0) >= 2) {
    const firstMissing = sanitizeRecoveryText(failure.firstMissingEvent ?? "unknown first missing event", 160);
    const expected = sanitizeRecoveryText(failure.expectedOutcome ?? "success", 120);
    const observed = sanitizeRecoveryText(failure.expectedVsObserved ?? failure.assertion ?? failure.failureClass ?? "same symptom", 180);
    const previous = sanitizeRecoveryText(failure.previousApproach ?? "previous edit/retry", 180);
    const proof = sanitizeRecoveryText(failure.requiredProof ?? expected, 180);
    return {
      action: "request-diagnostic",
      reason: "same-symptom-across-edits",
      evidenceRefs: refs,
      nextObjective: `Different diagnostic probe: find the first missing event "${firstMissing}". Expected: ${expected}. Observed: ${observed}. Previous failed approach: ${previous}. Required proof: ${proof}. Keep the original acceptance scope.`,
      explanation: "Same symptom repeated even across edits; the original incident stays open until matching proof.",
    };
  }
  const checks = input.checks ?? {};
  const openChecks = [
    ...(checks.failed ?? []).map((id) => `failed:${id}`),
    ...(checks.stale ?? []).map((id) => `stale:${id}`),
    ...(checks.unsupported ?? []).map((id) => `unsupported:${id}`),
    ...(checks.requiredOpen ?? []).map((id) => `open:${id}`),
  ].map((item) => sanitizeRecoveryText(item, 120));
  if (openChecks.length > 0) {
    return {
      action: "run-check",
      reason: "required-checks-open",
      evidenceRefs: refs,
      nextObjective: `Run the exact missing check(s): ${openChecks.join(", ")}. Explain what invalidated any stale receipt; only the existing verifier or an authorized exception can clear it.`,
      explanation: "Required checks remain open; do not claim completion.",
    };
  }
  if (checks.allSatisfied === true || (checks.allSatisfied !== false && openChecks.length === 0 && !failure)) {
    return {
      action: "accept",
      reason: "all-mandatory-criteria-satisfied",
      evidenceRefs: refs,
      explanation: "Use ordinary completion or parent acceptance; the existing gate decides.",
    };
  }
  return {
    action: "run-check",
    reason: "required-checks-unknown",
    evidenceRefs: refs,
    nextObjective: "Verify the required checks at the current revision.",
    explanation: "No failure or explicit satisfaction was supplied; keep the existing gate open.",
  };
}

// ── Mode adaptation and passive comparison ───────────────────────────

export interface RecoveryModeApplication {
  mode: RecoveryMode;
  recommendation: RecoveryDisposition;
  applied: boolean;
  visible: boolean;
  guidance: string | null;
}

export function applyRecoveryMode(
  mode: RecoveryMode,
  disposition: RecoveryDisposition,
): RecoveryModeApplication {
  if (mode === "off") {
    return { mode, recommendation: disposition, applied: false, visible: false, guidance: null };
  }
  if (mode === "observe") {
    return { mode, recommendation: disposition, applied: false, visible: false, guidance: null };
  }
  if (mode === "advise") {
    return {
      mode,
      recommendation: disposition,
      applied: false,
      visible: true,
      guidance: disposition.nextObjective ?? disposition.explanation,
    };
  }
  return {
    mode,
    recommendation: disposition,
    applied: true,
    visible: true,
    guidance: disposition.nextObjective ?? disposition.explanation,
  };
}

export interface ObserveTraceEntry {
  id?: string;
  input: RecoveryDecisionInput;
  actualAction: string;
  providerTurns?: number;
  blockedCalls?: number;
  todoChanged?: boolean;
  proofChanged?: boolean;
  evidenceRefs?: string[];
}

export interface ObserveComparison {
  id: string | null;
  recommendation: RecoveryAction;
  recommendationReason: string;
  actualAction: string;
  differs: boolean;
  mode: "observe";
  applied: false;
  evidenceRefs: string[];
  effects: {
    providerTurns: 0;
    blockedCalls: 0;
    changedTodo: false;
    changedProof: false;
  };
}

/** Compare a recommendation with an observed action without changing anything. */
export function observeRecoveryDecision(entry: ObserveTraceEntry): ObserveComparison {
  const disposition = decideRecovery(entry.input);
  return {
    id: entry.id ?? null,
    recommendation: disposition.action,
    recommendationReason: disposition.reason,
    actualAction: entry.actualAction,
    differs: disposition.action !== entry.actualAction,
    mode: "observe",
    applied: false,
    evidenceRefs: boundedRefs([...(disposition.evidenceRefs ?? []), ...(entry.evidenceRefs ?? [])]),
    effects: {
      providerTurns: 0,
      blockedCalls: 0,
      changedTodo: false,
      changedProof: false,
    },
  };
}

export function replayObserve(trace: readonly ObserveTraceEntry[]): ObserveComparison[] {
  return trace.map((entry) => observeRecoveryDecision(entry));
}

// ── Progress vs resolution helper ────────────────────────────────────

export interface IncidentProgressSummary {
  openIncidentIds: string[];
  unresolvedSymptoms: string[];
  recurring: boolean;
  /** Activity credit is separate from resolution. */
  activityCreditsResolution: false;
}

export function summarizeIncidentProgress(
  tracker: RecoveryIncidentTracker,
  scopeId?: string,
): IncidentProgressSummary {
  const open = tracker.open(scopeId);
  return {
    openIncidentIds: open.map((incident) => incident.id),
    unresolvedSymptoms: open.map((incident) => incident.assertion || incident.failureClass),
    recurring: open.some((incident) => incident.observations.length >= 2),
    activityCreditsResolution: false,
  };
}
