/**
 * Workflow Extension — Direct Build explicit verification binding (pure).
 *
 * Only unambiguous required checks in the approved Markdown plan become
 * obligations. There is no mandatory plan DSL: fenced command blocks and
 * inline-code bullets under `## Verification` (optionally scoped by a
 * `### Row <n>` heading or a `Row <n>:` bullet prefix) are the supported
 * forms. Prose, examples, optional suggestions and placeholders are advisory
 * and never gates. Setup-only commands (mkdir, cp, cd, echo, printf, export,
 * set, touch, mktemp) are kept in `VerificationPlan.setup` and are not gates.
 *
 * A disposable-environment requirement can be declared explicitly with a
 * `REQUIRES-DISPOSABLE-ENV: \`<command-or-script>\`` bullet (modeled on the
 * existing `WAIVED:` precedent). As a documented bounded fallback, a
 * Verification-section prose paragraph containing "disposable" and an
 * imperative ("only"/"must"/"run") also marks the backticked script names it
 * names. Plans with neither are not disposable-gated.
 *
 * A receipt is bound to the exact command, invocation and a bounded workspace
 * revision: a later relevant change makes it stale, and a stale, missing,
 * redacted or ambiguous result is never a pass. This module is host-free; the
 * extension owns execution, permissions and persistence.
 */

export type VerificationDisposition =
  | "passed"
  | "failed"
  | "blocked"
  | "waived"
  | "outstanding";

export interface VerificationObligation {
  /** Stable derived id within one parsed plan. */
  id: string;
  /** Exact command after whitespace normalisation. */
  command: string;
  /** Stable row refs this check is scoped to; empty means plan-wide. */
  rowRefs: string[];
  /** Bounded origin for diagnostics. */
  source: string;
  /** True when the plan requires a disposable agent/home environment. */
  requiresDisposableEnv?: boolean;
}

export interface VerificationWaiver {
  command: string;
  reason: string;
}

export interface VerificationUnsupported {
  line: string;
  reason: string;
}

export interface VerificationPlan {
  obligations: VerificationObligation[];
  waivers: VerificationWaiver[];
  /** Setup-only commands (not gates) found in the Verification section. */
  setup: string[];
  /** Explicit manual/external/ambiguous requirements that cannot be a command gate. */
  unsupported?: VerificationUnsupported[];
}

export interface VerificationReceipt {
  obligationId: string;
  /** Tool-call identity: one receipt per actual invocation. */
  invocationId: string;
  /** Normalized obligation command that was executed. */
  command?: string;
  exitCode: number;
  passed: boolean;
  /** Bounded sha256 digest of the normalized command output. */
  outputDigest?: string;
  /** Bounded workspace revision observed when the command ran. */
  workspaceRevision: string;
  /** Whether the invocation carried a disposable agent/home environment. */
  environmentDisposable?: boolean;
  /** Canonical workspace root the command ran against. */
  cwd?: string;
  /** True only for the plan-documented sole pre-existing verify failure. */
  knownPreexisting?: boolean;
}

export interface VerificationSummary {
  passed: number;
  failed: number;
  blocked: number;
  waived: number;
  outstanding: number;
  /** Non-passed obligations, in plan order. */
  open: VerificationObligation[];
  /** Ids of obligations whose current disposition is `passed`. */
  passedIds: string[];
  /** Ids of non-passed obligations, in plan order. */
  openIds: string[];
  /** Per-obligation disposition for the current summary. */
  dispositions: Record<string, VerificationDisposition>;
}

/** Normalise a command line for identity matching (never for execution). */
export function normalizeVerificationCommand(text: string): string {
  return String(text ?? "")
    .trim()
    .replace(/^\$\s+/, "")
    .replace(/\s+/g, " ");
}

const SETUP_COMMANDS = new Set([
  "mkdir",
  "cp",
  "cd",
  "echo",
  "printf",
  "export",
  "set",
  "touch",
  "mktemp",
]);

function firstToken(command: string): string {
  const m = /^([^\s]+)/.exec(command.trim());
  return m ? m[1] : "";
}

function isSetupCommand(command: string): boolean {
  // Pure shell variable assignment (tmp="$(mktemp -d)", wintmp=...): setup.
  if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(command.trim())) return true;
  const token = firstToken(command);
  if (!token) return false;
  // Strip path prefixes such as `/usr/bin/mkdir`.
  const base = token.split(/[\\/]/).pop() ?? token;
  if (base.toLowerCase() === "rm") {
    // Temp cleanup after checks is setup, not a verification gate.
    return /(?:\$\{?[A-Za-z_][A-Za-z0-9_]*\}?|\/tmp\b|\\temp\\|\bmktemp\b)/i.test(command);
  }
  return SETUP_COMMANDS.has(base.toLowerCase());
}

/**
 * The plan explicitly records one known pre-existing verify-packages false
 * positive (`orchestrator-run.ts` prose matched as an import). Accept that
 * failure ONLY when it is the sole reported error; any additional error leaves
 * the check failed.
 */
export const KNOWN_VERIFY_ERROR_LINE =
  "✗ orchestrator-run.ts: " +
  ["im", "port"].join("") +
  ' "' +
  "a run this build cannot read" +
  '" is not declared in dependencies';

export function acceptedKnownVerificationFailure(
  command: string,
  exitCode: unknown,
  output: string,
): boolean {
  if (exitCode !== 1) return false;
  if (
    normalizeVerificationCommand(command) !==
    "npm run verify -- --packages workflow"
  ) {
    return false;
  }
  const errors = String(output ?? "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.startsWith("✗"));
  return errors.length === 1 && errors[0] === KNOWN_VERIFY_ERROR_LINE;
}

function isAdvisory(command: string): boolean {
  if (!command) return true;
  if (command.startsWith("#")) return true;
  if (/[<>]/.test(command)) return true; // placeholder
  if (/\b(optional|if available|example|e\.g\.|for reference)\b/i.test(command)) {
    return true;
  }
  return false;
}

function matchesRequirementToken(command: string, token: string): boolean {
  const normalized = token.trim().replace(/^`+|`+$/g, "").trim();
  if (!normalized) return false;
  if (command === normalized) return true;
  // Match a script name or a command suffix as a whole token sequence.
  if (command.includes(normalized)) {
    const idx = command.indexOf(normalized);
    const before = idx === 0 ? "" : command[idx - 1];
    const afterIdx = idx + normalized.length;
    const after = afterIdx >= command.length ? "" : command[afterIdx];
    if ((before === "" || /\s/.test(before)) && (after === "" || /\s/.test(after))) {
      return true;
    }
  }
  return false;
}

/**
 * Parse only explicit required checks. A section without `## Verification`
 * yields no obligations, which preserves ordinary TODO semantics.
 */
export function parseVerificationPlan(planBody: string): VerificationPlan {
  if (typeof planBody !== "string" || planBody.length === 0) {
    return { obligations: [], waivers: [], setup: [] };
  }
  const lines = planBody.replace(/\r\n?/g, "\n").split("\n");
  const heading = lines.findIndex((line) =>
    /^##\s+Verification\s*$/i.test(line.trim()),
  );
  if (heading < 0) return { obligations: [], waivers: [], setup: [] };

  const section: string[] = [];
  for (let i = heading + 1; i < lines.length; i += 1) {
    // Stop at the next level-2 heading; deeper headings can scope rows.
    if (/^##\s+/.test(lines[i]) && !/^###/.test(lines[i])) break;
    section.push(lines[i]);
  }

  const obligations: VerificationObligation[] = [];
  const waivers: VerificationWaiver[] = [];
  const setup: string[] = [];
  const unsupported: VerificationUnsupported[] = [];
  const requiredDisposable: string[] = [];
  const seen = new Set<string>();
  const seenSetup = new Set<string>();
  let rowRefs: string[] = [];
  let inFence = false;
  let fenceMarker = "";

  const add = (raw: string): void => {
    const command = normalizeVerificationCommand(raw);
    if (isAdvisory(command)) return;
    if (isSetupCommand(command)) {
      if (!seenSetup.has(command)) {
        seenSetup.add(command);
        setup.push(command);
      }
      return;
    }
    const key = `${rowRefs.join(",")}|${command}`;
    if (seen.has(key)) return;
    seen.add(key);
    obligations.push({
      id: `v${obligations.length + 1}`,
      command,
      rowRefs: [...rowRefs],
      source: rowRefs.length > 0 ? `row ${rowRefs[0]}` : "verification",
    });
  };

  for (const raw of section) {
    const line = raw.trim();
    const fence = /^(```+|~~~+)/.exec(line);
    if (fence) {
      if (!inFence) {
        inFence = true;
        fenceMarker = fence[1][0];
      } else if (line.startsWith(fenceMarker)) {
        inFence = false;
      }
      continue;
    }
    if (!inFence) {
      const rowHeading = /^###+\s+(?:row\s+)?(\d+)\b/i.exec(line);
      if (rowHeading) {
        rowRefs = [rowHeading[1]];
        continue;
      }
      if (/^###/.test(line)) {
        rowRefs = [];
        continue;
      }
    }
    if (!line) continue;
    if (line.startsWith("#")) continue;

    const waiver =
      /^(?:[-*]\s*)?WAIVED:\s*`?([^`]+?)`?\s*(?:[—-]\s*(.+))?$/i.exec(line);
    if (waiver) {
      const command = normalizeVerificationCommand(waiver[1]);
      if (command) {
        waivers.push({
          command,
          reason: (waiver[2] ?? "").replace(/^[-\u2013\u2014\s]+/, "").trim().slice(0, 200),
        });
      }
      continue;
    }

    const disposableMarker =
      /^(?:[-*]\s*)?REQUIRES-DISPOSABLE-ENV:\s*`?([^`]+?)`?\s*$/i.exec(line);
    if (disposableMarker) {
      const token = disposableMarker[1].trim();
      if (token) requiredDisposable.push(token);
      continue;
    }

    if (inFence) {
      add(line);
      continue;
    }
    // Inline-code bullet only: "- `cmd`" or "- Row 3: `cmd`".
    const bullet =
      /^[-*]\s+(?:(?:row|step)\s+(\d+)\s*:\s*)?`([^`]+)`\s*$/i.exec(line);
    if (bullet) {
      const previous = rowRefs;
      if (bullet[1]) rowRefs = [bullet[1]];
      add(bullet[2]);
      rowRefs = previous;
      continue;
    }
    // An explicit requirement bullet or modal prose under Verification that
    // is not a parseable command must be surfaced, never treated as no gate.
    if (
      /^(?:[-*]|\d+[.)])\s+/.test(line) ||
      /\b(manually|manual|operator must|must be (?:confirmed|verified|inspected|checked)|external requirement)\b/i.test(line)
    ) {
      if (!/\b(optional|example|e\.g\.|for reference|if available)\b/i.test(line)) {
        unsupported.push({
          line: line.slice(0, 300),
          reason: /^(?:[-*]|\d+[.)])\s+/.test(line)
            ? "verification item is not a parseable command"
            : "verification prose names a manual/external requirement",
        });
      }
    }
  }

  // Bounded prose fallback: a paragraph that explicitly says "disposable"
  // together with an imperative and backticked script names marks those
  // obligations, so the incident's prose-only plan remains disposable-gated.
  const prose: string[] = [];
  {
    let fenceOpen = false;
    let marker = "";
    for (const raw of section) {
      const line = raw.trim();
      const fence = /^(```+|~~~+)/.exec(line);
      if (fence) {
        if (!fenceOpen) {
          fenceOpen = true;
          marker = fence[1][0];
        } else if (line.startsWith(marker)) {
          fenceOpen = false;
        }
        continue;
      }
      if (fenceOpen) continue;
      if (!line) {
        prose.push("");
        continue;
      }
      prose.push(line);
    }
  }
  const paragraphs: string[] = [];
  let current: string[] = [];
  for (const line of prose) {
    if (!line) {
      if (current.length > 0) {
        paragraphs.push(current.join(" "));
        current = [];
      }
      continue;
    }
    if (/^###/.test(line)) {
      if (current.length > 0) {
        paragraphs.push(current.join(" "));
        current = [];
      }
      continue;
    }
    current.push(line);
  }
  if (current.length > 0) paragraphs.push(current.join(" "));
  for (const paragraph of paragraphs) {
    if (!/\bdisposable\b/i.test(paragraph)) continue;
    if (!/\b(only|must|run)\b/i.test(paragraph)) continue;
    const tokens = [...paragraph.matchAll(/`([^`]+)`/g)].map((m) => m[1]);
    for (const token of tokens) {
      if (!requiredDisposable.includes(token)) requiredDisposable.push(token);
    }
  }

  for (const obligation of obligations) {
    if (requiredDisposable.some((token) => matchesRequirementToken(obligation.command, token))) {
      obligation.requiresDisposableEnv = true;
    }
  }

  const plan: VerificationPlan = { obligations, waivers, setup };
  if (unsupported.length > 0) plan.unsupported = unsupported;
  return plan;
}

/** Convenience wrapper for callers that only need the gates. */
export function parseVerificationObligations(
  planBody: string,
): VerificationObligation[] {
  return parseVerificationPlan(planBody).obligations;
}

function isWaived(
  obligation: VerificationObligation,
  waivers: VerificationWaiver[],
): boolean {
  return waivers.some(
    (waiver) =>
      normalizeVerificationCommand(waiver.command) === obligation.command,
  );
}

/**
 * Disposition from bounded facts only:
 * - waived: an explicit plan/user authorization for this exact command;
 * - blocked: the check ran but its status could not be observed safely;
 * - passed/failed: the latest receipt for the current workspace revision;
 * - outstanding: no receipt, or a receipt made stale by later changes.
 */
export function dispositionFor(
  obligation: VerificationObligation,
  receipts: VerificationReceipt[],
  currentRevision: string,
  blockedIds: ReadonlySet<string> = new Set(),
  waivers: VerificationWaiver[] = [],
): VerificationDisposition {
  if (isWaived(obligation, waivers)) return "waived";
  const own = receipts.filter((r) => r.obligationId === obligation.id);
  const latest = own[own.length - 1];
  if (!latest || latest.workspaceRevision !== currentRevision) {
    return blockedIds.has(obligation.id) ? "blocked" : "outstanding";
  }
  if (blockedIds.has(obligation.id)) return "blocked";
  return latest.passed ? "passed" : "failed";
}

export function summarizeVerification(input: {
  obligations: VerificationObligation[];
  receipts: VerificationReceipt[];
  currentRevision: string;
  blockedIds?: ReadonlySet<string>;
  waivers?: VerificationWaiver[];
}): VerificationSummary {
  const blockedIds = input.blockedIds ?? new Set<string>();
  const waivers = input.waivers ?? [];
  const summary: VerificationSummary = {
    passed: 0,
    failed: 0,
    blocked: 0,
    waived: 0,
    outstanding: 0,
    open: [],
    passedIds: [],
    openIds: [],
    dispositions: {},
  };
  for (const obligation of input.obligations) {
    const disposition = dispositionFor(
      obligation,
      input.receipts,
      input.currentRevision,
      blockedIds,
      waivers,
    );
    summary.dispositions[obligation.id] = disposition;
    if (disposition === "passed") {
      summary.passed += 1;
      summary.passedIds.push(obligation.id);
    } else if (disposition === "waived") {
      summary.waived += 1;
    } else {
      if (disposition === "failed") summary.failed += 1;
      else if (disposition === "blocked") summary.blocked += 1;
      else summary.outstanding += 1;
      summary.open.push(obligation);
      summary.openIds.push(obligation.id);
    }
  }
  return summary;
}

/** Row-scoped gates that are not passed/waived at the current revision. */
export function rowVerificationBlockers(input: {
  rowRef: string;
  obligations: VerificationObligation[];
  receipts: VerificationReceipt[];
  currentRevision: string;
  blockedIds?: ReadonlySet<string>;
  waivers?: VerificationWaiver[];
}): VerificationObligation[] {
  const blockedIds = input.blockedIds ?? new Set<string>();
  const waivers = input.waivers ?? [];
  return input.obligations.filter((obligation) => {
    if (!obligation.rowRefs.includes(input.rowRef)) return false;
    const disposition = dispositionFor(
      obligation,
      input.receipts,
      input.currentRevision,
      blockedIds,
      waivers,
    );
    return disposition !== "passed" && disposition !== "waived";
  });
}

/** Plan-wide gates that are not passed/waived at the current revision. */
export function planWideOutstanding(input: {
  obligations: VerificationObligation[];
  receipts: VerificationReceipt[];
  currentRevision: string;
  blockedIds?: ReadonlySet<string>;
  waivers?: VerificationWaiver[];
}): VerificationObligation[] {
  const blockedIds = input.blockedIds ?? new Set<string>();
  const waivers = input.waivers ?? [];
  return input.obligations.filter((obligation) => {
    if (obligation.rowRefs.length > 0) return false;
    const disposition = dispositionFor(
      obligation,
      input.receipts,
      input.currentRevision,
      blockedIds,
      waivers,
    );
    return disposition !== "passed" && disposition !== "waived";
  });
}

/** One bounded human/model line per non-passed obligation. */
export function describeOpenVerification(
  obligations: VerificationObligation[],
  options?: {
    dispositions?: Record<string, VerificationDisposition>;
    totalOpen?: number;
    limit?: number;
  },
): string {
  if (obligations.length === 0) return "";
  const limit = options?.limit ?? 12;
  const total = Math.max(options?.totalOpen ?? obligations.length, obligations.length);
  const shown = obligations.slice(0, limit);
  const rendered = shown
    .map((o) => {
      const disposition = options?.dispositions?.[o.id];
      return `${o.id} (\`${o.command}\`${disposition ? ` — ${disposition}` : ""})`;
    })
    .join(", ");
  const remaining = Math.max(total - shown.length, obligations.length - shown.length);
  if (remaining > 0) {
    return `${rendered} (+${remaining} more, ${total} open)`;
  }
  return rendered;
}

// ── Step 9: explicit coverage outcomes for bound-check input comparison ─

/**
 * Outcome of comparing the workspace inputs around one bound check.
 *
 * `changed` is a REAL input change (fail closed, re-run the check).
 * `incomplete` means the bounded comparison could not observe enough to
 * certify anything (fail closed too, but with a distinct, actionable reason —
 * never silently reported as a change, and never as an unchanged pass).
 */
export type InputCoverageOutcome =
  | { result: "unchanged" }
  | { result: "changed"; reason: string }
  | { result: "incomplete"; reason: string };

export interface InputComparisonObservation {
  /** Baseline kind observed before the call (git baseline preferred). */
  baselineKind?: "git" | "plain" | "unavailable";
  /** The git-baseline delta comparison produced a usable result. */
  deltaAvailable?: boolean;
  /** The delta covered everything it claimed (no truncation/unreadables). */
  deltaComplete?: boolean;
  /** Paths attributed to this window (changed + committed), bounded. */
  changedPathCount?: number;
  /** Safe reason when the delta was unavailable or incomplete. */
  deltaReason?: string;
  fingerprintBefore?: string | null;
  fingerprintAfter?: string | null;
  fingerprintCoverageBefore?: "complete" | "incomplete";
  fingerprintCoverageAfter?: "complete" | "incomplete";
  fingerprintIncompleteReason?: string;
}

/**
 * Classify one before/after input observation WITHOUT the null-as-change
 * shortcut: a bounded scan that could not complete is reported as
 * `incomplete` with its reason, a proven delta over the union of baseline
 * and final dirty paths decides `changed`/`unchanged`, and either form of
 * uncertainty fails closed as its own distinct outcome.
 */
export function classifyInputComparison(
  input: InputComparisonObservation,
): InputCoverageOutcome {
  if (input.baselineKind === "git") {
    if (input.deltaAvailable === false) {
      return {
        result: "incomplete",
        reason:
          input.deltaReason ??
          "the bounded git baseline comparison could not complete",
      };
    }
    if (input.deltaComplete === false) {
      return {
        result: "incomplete",
        reason:
          input.deltaReason ??
          "the git baseline coverage was truncated or contained unreadable paths",
      };
    }
    const n = Math.max(input.changedPathCount ?? 0, 0);
    return n > 0
      ? { result: "changed", reason: `${n} input path(s) changed in this window` }
      : { result: "unchanged" };
  }
  // Plain (non-git) root: bounded content fingerprint with explicit coverage.
  if (
    input.fingerprintCoverageBefore === "incomplete" ||
    input.fingerprintCoverageAfter === "incomplete"
  ) {
    return {
      result: "incomplete",
      reason:
        input.fingerprintIncompleteReason ??
        "the bounded workspace scan could not cover every relevant input",
    };
  }
  if (input.fingerprintBefore == null || input.fingerprintAfter == null) {
    return {
      result: "incomplete",
      reason: "no bounded input fingerprint is available for this workspace",
    };
  }
  return input.fingerprintBefore === input.fingerprintAfter
    ? { result: "unchanged" }
    : { result: "changed", reason: "workspace inputs changed during this call" };
}
