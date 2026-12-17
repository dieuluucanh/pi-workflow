import {
  createAdviceDeduplicator,
  renderExecutionContext,
  type AdviceDeduplicator,
} from "./execution-context.ts";
import {
  applyRecoveryMode,
  classifyRecoveryFailure,
  createRecoveryIncidentTracker,
  decideRecovery,
  normalizeCommandFamily,
  resolveRecoveryMode,
  type RecoveryDisposition,
  type RecoveryIncidentTracker,
  type RecoveryMode,
  type RecoveryModeApplication,
} from "./recovery-policy.ts";

/**
 * Advisory bridge between shell tool results and the scoped recovery policy.
 *
 * Proof stays with the existing verifiers; this only correlates a normalized
 * symptom to one incident and renders a deduplicated diagnostic. The mode is
 * resolved once by the extension boundary and applied here:
 *
 *  - `off`: no incident is recorded and no guidance is produced.
 *  - `observe`: incidents and a redacted comparison are recorded, but nothing
 *    is shown and no continuation directive is returned.
 *  - `advise` (default): bounded guidance is shown; no retry is suppressed.
 *  - `enforce`: guidance is shown and an eligible identical retry may be
 *    suppressed through the existing continuation gate.
 *
 * Unknown mode values fail safe to `off` through `resolveRecoveryMode`.
 */

export interface ShellRecoveryObserveComparison {
  incidentId: string | null;
  recommendation: string;
  reason: string;
  actualAction: string;
  differs: boolean;
  evidenceRefs: string[];
}

export interface ShellRecoveryOptions {
  /** Resolved mode, or a getter re-read by the extension boundary. */
  mode?: RecoveryMode | (() => RecoveryMode);
  /** Stable lineage/owner scope, never raw session text. */
  scopeId?: string | (() => string);
  /** Current admitted input revision (content/epoch identity, not a timestamp). */
  inputRevision?: () => string;
  /** Bounded, redacted observe-mode comparison sink. */
  onObserve?: (comparison: ShellRecoveryObserveComparison) => void;
}

export interface ShellRecoveryObservationContext {
  inputRevision?: string;
  obligationId?: string;
  stage?: string;
  /** Admitted identity: isolates owner, run, workspace and row. */
  owner?: string;
  runId?: string;
  workspace?: string;
  rowRef?: string;
  /** A negative test/expected nonzero exit is not an incident. */
  expectedFailure?: boolean;
  scopeId?: string;
}

export interface ShellRecoveryAttemptSettlement {
  charged: boolean;
  reason:
    | "no-attempt"
    | "never-started"
    | "aborted"
    | "discriminating-evidence"
    | "non-discriminating";
}

export interface ShellRecovery {
  reset(): void;
  observe(
    output: string,
    failed: boolean,
    command: string,
    context?: ShellRecoveryObservationContext,
  ): string | null;
  /** Applied directive only: non-null in `enforce`, null otherwise. */
  recoveryDirective(): RecoveryDisposition | null;
  /** Last computed directive regardless of mode (diagnostics/tests only). */
  advisoryDirective(): RecoveryDisposition | null;
  mode(): RecoveryMode;
  lastApplication(): RecoveryModeApplication | null;
  trace(): ShellRecoveryObserveComparison[];
  noteProposedContinuation(): void;
  noteContinuationStarted(): void;
  settleContinuation(options: {
    outcome: "completed" | "aborted" | "error";
  }): ShellRecoveryAttemptSettlement;
  incidentSummary(): ReturnType<RecoveryIncidentTracker["open"]>;
}

const MAX_TRACE = 16;

export function createShellRecovery(options: ShellRecoveryOptions = {}): ShellRecovery {
  const tracker = createRecoveryIncidentTracker();
  const dedupe: AdviceDeduplicator = createAdviceDeduplicator();
  let lastDirective: RecoveryDisposition | null = null;
  let lastApplicationValue: RecoveryModeApplication | null = null;
  let lastIncidentId: string | null = null;
  let lastMasked = false;
  let lastSymptomCount = 0;
  let evidenceVersion = 0;
  const observedComparisons: ShellRecoveryObserveComparison[] = [];
  const observeKeys = new Set<string>();
  let attempt: {
    proposed: boolean;
    started: boolean;
    evidenceVersion: number;
    inputRevision: string;
  } = { proposed: false, started: false, evidenceVersion: 0, inputRevision: "" };

  function currentMode(): RecoveryMode {
    const value = typeof options.mode === "function" ? options.mode() : options.mode;
    return resolveRecoveryMode(value);
  }

  function currentScope(explicit?: string): string {
    if (explicit) return explicit;
    const value = typeof options.scopeId === "function" ? options.scopeId() : options.scopeId;
    return value || "direct-build";
  }

  function currentRevision(explicit?: string): string {
    if (explicit) return explicit;
    try {
      return options.inputRevision?.() || "unknown";
    } catch {
      return "unknown";
    }
  }

  function firstMissingFor(failureClass: string, masked: boolean): string {
    if (masked) return "exit_status_propagated";
    if (failureClass === "timeout" || failureClass === "process-lifetime") {
      return "approval-requested or child-completion event";
    }
    if (failureClass === "permissions") {
      return "the exact restriction and an allowed alternative";
    }
    if (failureClass === "provider-failure") return "provider response or retry state";
    if (failureClass === "human-decision") return "the exact human decision";
    if (failureClass === "test-infrastructure") {
      return "a structured exit status from the test runner";
    }
    return "the first failing assertion in a fresh child process";
  }

  function computeDirective(
    incidentId: string | null,
    extra: Record<string, unknown> = {},
  ): RecoveryDisposition | null {
    if (!incidentId) return null;
    const incident = tracker.get(incidentId);
    if (!incident) return null;
    return decideRecovery({
      evidenceRefs: [`incident:${incident.id}`, `symptom:${incident.failureClass}`],
      failure: {
        incidentId: incident.id,
        symptomKey: incident.fingerprint,
        failureClass: incident.failureClass,
        assertion: incident.assertion,
        stage: incident.stage,
        expectedOutcome: incident.expectedOutcome,
        symptomCount: lastSymptomCount,
        nonDiscriminatingAttempts: incident.nonDiscriminatingAttempts,
        firstMissingEvent:
          incident.firstMissingEvent ||
          firstMissingFor(incident.failureClass, lastMasked),
        expectedVsObserved: `expected ${incident.expectedOutcome}, observed ${
          incident.assertion || incident.failureClass
        }`,
        previousApproach:
          incident.previousApproach ||
          "previous edit or wrapper change without isolating the earliest divergence",
        requiredProof:
          incident.requiredProof ||
          "preserve the complete original assertion set, structured exit status and bounded teardown",
      },
      ...extra,
    });
  }

  function rememberComparison(comparison: ShellRecoveryObserveComparison): void {
    const key = `${comparison.incidentId ?? "none"}:${comparison.recommendation}:${comparison.reason}`;
    if (observeKeys.has(key)) return;
    observeKeys.add(key);
    observedComparisons.push(comparison);
    while (observedComparisons.length > MAX_TRACE) observedComparisons.shift();
    try {
      options.onObserve?.(comparison);
    } catch {
      /* a diagnostic sink never breaks the workflow */
    }
  }

  return {
    reset() {
      tracker.reset();
      dedupe.reset();
      lastDirective = null;
      lastApplicationValue = null;
      lastIncidentId = null;
      lastMasked = false;
      lastSymptomCount = 0;
      evidenceVersion = 0;
      observedComparisons.length = 0;
      observeKeys.clear();
      attempt = { proposed: false, started: false, evidenceVersion: 0, inputRevision: "" };
    },
    observe(output, failed, command, context = {}) {
      const mode = currentMode();
      if (mode === "off") return null;
      const scopeId = currentScope(context.scopeId);
      const inputRevision = currentRevision(context.inputRevision);
      const text = output.slice(0, 32768).replace(/\x1b\[[0-9;]*m/g, "");
      const innerFailure = /^\s*exit(?: code)?\s*[:=]\s*-?[1-9]\d*\s*$/im.test(text);
      const failureLine = text.match(
        /^[ \t]*(?:FAIL(?:ED)?\b|Error:|AssertionError\b|TimeoutError\b|not ok \d+\b).*/im,
      )?.[0];

      // Structured exit status is authoritative: a quoted FAIL/PASS line in
      // otherwise clean output is advisory text, not an incident or proof.
      // Ambiguous failure text never clears an incident even on exit 0.
      const ambiguousFailureText =
        Boolean(failureLine) ||
        /\bFAIL(?:ED)?\b\s*[:\-]|AssertionError\b|TimeoutError\b|\bnot ok \d+\b/i.test(text);
      if (!failed && !innerFailure) {
        if (!ambiguousFailureText && command.trim()) {
          const cleared = tracker.recordPass({
            scopeId,
            commandFamily: normalizeCommandFamily(command),
            command,
            inputRevision,
            evidence: "structured-exit-0",
          });
          if (cleared.length > 0) {
            evidenceVersion += 1;
            // A resolved incident must not leave a stale suppression or
            // diagnostic directive behind.
            if (lastIncidentId && cleared.includes(lastIncidentId)) {
              lastIncidentId = null;
            }
            lastDirective = null;
            lastApplicationValue = null;
          }
        }
        return null;
      }

      // Shell Guard V2 owns generic timeout/refusal/cleanup guidance. The
      // advisory incident path only handles assertion/masked-exit symptoms so
      // it never masks the authoritative shell-guard patch.
      if (!innerFailure && !failureLine) return null;
      // Structured facts first: a masked exit, a timeout or a host refusal is
      // never reclassified from incidental output text.
      const classification = classifyRecoveryFailure({
        maskedExit: innerFailure,
        timedOut:
          /timeout/i.test(failureLine ?? "") || /TimeoutError/i.test(text),
        assertion: failureLine ?? (innerFailure ? "exit: nonzero" : command),
        exitCode: innerFailure ? 1 : failed ? 1 : null,
        output: text,
        ...(context.stage ? { stage: context.stage } : {}),
      });
      const failureClass = classification.category;
      const assertion = (failureLine ?? (innerFailure ? "exit: nonzero" : command)).trim();
      // Bind the incident to the actual command family (wrappers stripped) so
      // only a pass of the same family can clear it; failureClass and the
      // first failing assertion still separate distinct symptoms.
      const commandFamily = normalizeCommandFamily(command);
      const observed = tracker.observe({
        scopeId,
        ...(context.owner ? { owner: context.owner } : {}),
        ...(context.runId ? { runId: context.runId } : {}),
        ...(context.workspace ? { workspace: context.workspace } : {}),
        ...(context.rowRef ? { rowRef: context.rowRef } : {}),
        ...(context.obligationId ? { obligationId: context.obligationId } : {}),
        commandFamily,
        failureClass,
        assertion,
        ...(context.stage ? { stage: context.stage } : {}),
        expectedOutcome: "required check passes with structured exit 0",
        inputRevision,
        maskedExit: innerFailure,
        expectedFailure: context.expectedFailure === true,
        exitCode: innerFailure ? 1 : failed ? 1 : null,
      });
      if (!observed.accepted || !observed.incident) return null;
      lastIncidentId = observed.incident.id;
      lastMasked = innerFailure;
      lastSymptomCount = observed.symptomCount;
      evidenceVersion += 1;
      const directive = computeDirective(observed.incident.id);
      lastDirective = directive;
      if (!directive) return null;
      const application = applyRecoveryMode(mode, directive);
      lastApplicationValue = application;
      if (mode === "observe") {
        rememberComparison({
          incidentId: observed.incident.id,
          recommendation: directive.action,
          reason: directive.reason,
          actualAction: "observe-only",
          differs: true,
          evidenceRefs: [...directive.evidenceRefs],
        });
        return null;
      }
      const masked = innerFailure;
      const missing = firstMissingFor(observed.incident.failureClass, masked);
      // A second matching symptom earns one structured probe, not a repeat.
      const probe =
        observed.symptomCount >= 2
          ? {
              hypothesis: `the earliest divergence precedes "${missing}"`,
              discriminatingExperiment: `one fresh bounded run of ${observed.incident.commandFamily}; if "${missing}" is still absent, the producer is upstream of the assertion`,
            }
          : {};
      const rendered = dedupe.renderOnce(
        {
          isFailure: true,
          firstMissingOutcome: missing,
          expectedOutcome: observed.incident.expectedOutcome,
          observedOutcome: observed.incident.assertion || observed.incident.failureClass,
          previousApproach: "previous edit or wrapper change",
          requiredProof:
            "preserve the full assertion set, structured exit status and bounded teardown",
          nextObjective:
            application.guidance ??
            "verify the first missing event with one fresh bounded diagnostic run",
          maskedExit: masked,
          ...probe,
          relevantFacts: masked
            ? ["wrapper reported success while output reported nonzero exit"]
            : ["same failure boundary across edits"],
        },
        scopeId,
      );
      if (!rendered) return null;
      return "\n[Workflow diagnostic] " + rendered;
    },
    recoveryDirective() {
      return lastApplicationValue?.applied ? lastDirective : null;
    },
    advisoryDirective: () => lastDirective,
    mode: currentMode,
    lastApplication: () => lastApplicationValue,
    trace: () =>
      observedComparisons.map((entry) => ({
        ...entry,
        evidenceRefs: [...entry.evidenceRefs],
      })),
    noteProposedContinuation() {
      attempt = {
        proposed: true,
        started: false,
        evidenceVersion,
        inputRevision: currentRevision(),
      };
    },
    noteContinuationStarted() {
      if (!attempt.proposed) return;
      attempt.started = true;
    },
    settleContinuation({ outcome }) {
      if (!attempt.proposed) return { charged: false, reason: "no-attempt" };
      const snapshot = attempt;
      attempt = {
        proposed: false,
        started: false,
        evidenceVersion,
        inputRevision: snapshot.inputRevision,
      };
      if (!snapshot.started) return { charged: false, reason: "never-started" };
      if (outcome === "aborted") return { charged: false, reason: "aborted" };
      const changedEvidence = evidenceVersion !== snapshot.evidenceVersion;
      const changedRevision = currentRevision() !== snapshot.inputRevision;
      if (changedEvidence || changedRevision) {
        return { charged: false, reason: "discriminating-evidence" };
      }
      if (!lastIncidentId) return { charged: false, reason: "no-attempt" };
      tracker.noteRecoveryAttempt(lastIncidentId, { discriminating: false });
      lastDirective = computeDirective(lastIncidentId);
      return { charged: true, reason: "non-discriminating" };
    },
    incidentSummary: () => tracker.open(currentScope()),
  };
}
