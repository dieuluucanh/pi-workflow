/**
 * Workflow Extension — Direct Build explicit verification binding (pure).
 *
 * Only unambiguous required checks in the approved Markdown plan become
 * obligations. There is no plan DSL: fenced command blocks and inline-code
 * bullets under `## Verification` (optionally scoped by a `### Row <n>` heading
 * or a `Row <n>:` bullet prefix) are the supported forms. Prose, examples,
 * optional suggestions and placeholders are advisory and never gates.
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
}

export interface VerificationWaiver {
  command: string;
  reason: string;
}

export interface VerificationPlan {
  obligations: VerificationObligation[];
  waivers: VerificationWaiver[];
}

export interface VerificationReceipt {
  obligationId: string;
  /** Tool-call identity: one receipt per actual invocation. */
  invocationId: string;
  exitCode: number;
  passed: boolean;
  /** Bounded workspace revision observed when the command ran. */
  workspaceRevision: string;
}

export interface VerificationSummary {
  passed: number;
  failed: number;
  blocked: number;
  waived: number;
  outstanding: number;
  /** Non-passed obligations, in plan order. */
  open: VerificationObligation[];
}

/** Normalise a command line for identity matching (never for execution). */
export function normalizeVerificationCommand(text: string): string {
  return String(text ?? "")
    .trim()
    .replace(/^\$\s+/, "")
    .replace(/\s+/g, " ");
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

/**
 * Parse only explicit required checks. A section without `## Verification`
 * yields no obligations, which preserves ordinary TODO semantics.
 */
export function parseVerificationPlan(planBody: string): VerificationPlan {
  if (typeof planBody !== "string" || planBody.length === 0) {
    return { obligations: [], waivers: [] };
  }
  const lines = planBody.replace(/\r\n?/g, "\n").split("\n");
  const heading = lines.findIndex((line) =>
    /^##\s+Verification\s*$/i.test(line.trim()),
  );
  if (heading < 0) return { obligations: [], waivers: [] };

  const section: string[] = [];
  for (let i = heading + 1; i < lines.length; i += 1) {
    // Stop at the next level-2 heading; deeper headings can scope rows.
    if (/^##\s+/.test(lines[i]) && !/^###/.test(lines[i])) break;
    section.push(lines[i]);
  }

  const obligations: VerificationObligation[] = [];
  const waivers: VerificationWaiver[] = [];
  const seen = new Set<string>();
  let rowRefs: string[] = [];
  let inFence = false;
  let fenceMarker = "";

  const add = (raw: string): void => {
    const command = normalizeVerificationCommand(raw);
    if (isAdvisory(command)) return;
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

    if (inFence) {
      add(line);
      continue;
    }
    // Inline-code bullet only: "- `cmd`" or "- Row 3: `cmd`".
    const bullet =
      /^[-*]\s+(?:(?:row|step)\s+(\d+)\s*:\s*)?`([^`]+)`\s*$/i.exec(line);
    if (!bullet) continue;
    const previous = rowRefs;
    if (bullet[1]) rowRefs = [bullet[1]];
    add(bullet[2]);
    rowRefs = previous;
  }

  return { obligations, waivers };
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
  };
  for (const obligation of input.obligations) {
    const disposition = dispositionFor(
      obligation,
      input.receipts,
      input.currentRevision,
      blockedIds,
      waivers,
    );
    if (disposition === "passed") summary.passed += 1;
    else if (disposition === "waived") summary.waived += 1;
    else {
      if (disposition === "failed") summary.failed += 1;
      else if (disposition === "blocked") summary.blocked += 1;
      else summary.outstanding += 1;
      summary.open.push(obligation);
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
): string {
  if (obligations.length === 0) return "";
  return obligations
    .slice(0, 6)
    .map((o) => `${o.id} (\`${o.command}\`)`)
    .join(", ");
}
