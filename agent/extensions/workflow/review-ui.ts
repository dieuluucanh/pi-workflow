/**
 * Review Mode — main-transcript UI.
 *
 * The reviewer runs in an in-process child session, so its output never reaches
 * the main Pi transcript by itself. This module turns that output into
 * display-only custom entries (`pi.appendEntry` + `pi.registerEntryRenderer`),
 * which are durable in the TUI and never enter LLM context — Plan Mode (and
 * later Build Mode) cannot see the reviewer's work.
 *
 * Colours: Plan Mode is `warning`, Review Mode is `accent`. `▌ REVIEW MODE`
 * and `▌ REVIEW DONE` bands mark the audit phase, so sequential review
 * sections stay distinguishable without recolouring Pi's own user/assistant
 * messages (which extensions cannot do). Ordinary mode switches (Tab) emit no
 * band at all — the footer status shows the mode — and consecutive identical
 * bands are suppressed (`createReviewBandGate`) so the transcript cannot
 * ping-pong. Everything here is display-only and best-effort: a malformed
 * entry must render something readable instead of throwing.
 */

import { Markdown, truncateToWidth } from "@earendil-works/pi-tui";
import {
  getMarkdownTheme,
  type EntryRenderer,
  type ThemeColor,
} from "@earendil-works/pi-coding-agent";
import {
  REVIEW_SUBMITTED_ENTRY_TYPE,
  type ReviewLineKind,
  type ReviewTranscriptOp,
} from "./review.ts";
import {
  HANDOFF_PLAN_ENTRY_TYPE,
  capHandoffPlanText,
  handoffReasonLabel,
  type HandoffPlanEntryData,
} from "./handoff-view.ts";

/** Custom entry type for Plan/Review/Review-done bands. */
export const REVIEW_MODE_ENTRY_TYPE = "workflow-review-mode";
/** Custom entry type for streamed reviewer transcript chunks. */
export const REVIEW_TRANSCRIPT_ENTRY_TYPE = "workflow-review-transcript";
/** Custom entry type for the durable live model-switch audit (see index.ts). */
export const MODEL_SWITCH_ENTRY_TYPE = "workflow-model-switch";
/** Custom entry type for a steer delivered to a Director child. */
export const DIRECTOR_TRANSCRIPT_ENTRY = "workflow-director-transcript";
/** Custom entry type for a worktree prepare fallback (one warning + entry). */
export const WORKTREE_DIAGNOSTIC_ENTRY = "workflow-worktree-diagnostic";

/** Bounded data shape for a `workflow-worktree-diagnostic` entry. */
export interface WorktreeDiagnosticEntryData {
  at: number;
  scope: "reviewer" | "builder";
  message: string;
}

/** Bounded data shape for a `workflow-director-transcript` entry. */
export interface DirectorTranscriptEntryData {
  at: number;
  kind: "steer";
  text: string;
}

/**
 * True only for terminal Pi (an interactive TUI on a real terminal).
 *
 * Pi Desktop spawns its host with piped stdio and sets `PI_DESKTOP_HOST_ENTRY`,
 * so it fails both checks — even though it reports `ctx.mode === "tui"` and
 * renders extension widgets. The review widget must stay Terminal-only because
 * Desktop already renders an idle extension working message as its working row
 * (`SessionView.tsx` `extensionBusy`).
 */
export function isTerminalPiHost(input: {
  isTTY?: boolean;
  desktopHostEntry?: string | undefined;
}): boolean {
  return input.desktopHostEntry === undefined && input.isTTY === true;
}

/** Transcript kinds plus the synthetic line for a user's routed note. */
export type ReviewEntryLineKind = ReviewLineKind | "user";

/** One rendered review line. */
export interface ReviewEntryLine {
  kind: ReviewEntryLineKind;
  text: string;
}

/** Payload of a `workflow-review-mode` band entry. */
export interface ReviewModeBandData {
  mode: "plan" | "review" | "review-done";
  at?: number;
  modelLabel?: string;
  round?: number;
  verdict?: string;
  reason?: string;
  /**
   * A round that continues a paused one (`/review-resume`). The band renders
   * `resumed` instead of `sequential audit` so the two flows never look alike.
   */
  resumed?: boolean;
  /** The round stopped for a pause; renders `REVIEW PAUSED`, not `REVIEW DONE`. */
  paused?: boolean;
}

/** Payload of a `workflow-review-transcript` chunk entry. */
export interface ReviewTranscriptEntryData {
  at?: number;
  lines?: ReviewEntryLine[];
}

/** Payload of a `workflow-model-switch` audit entry. */
export interface ModelSwitchEntryData {
  scope?: string;
  /** Legacy alias of `scope`, kept for restored entries. */
  role?: string;
  from?: string;
  to?: string;
  ok?: boolean;
  changed?: boolean;
  error?: string;
  reason?: string;
  outcome?: string;
  revision?: number;
  ownerRole?: string;
  ownerSessionId?: string;
  requested?: string;
  applied?: string;
  at?: number;
}

/** Flattened shape of a `workflow-review-submitted` entry (see review.ts). */
export interface ReviewSubmittedEntryData {
  planPath?: string;
  round?: number;
  verdict?: string;
  summary?: string;
  modelLabel?: string;
  findings?: Array<{
    severity?: number;
    confidence?: number;
    category?: string;
    disposition?: string;
  }>;
}

/**
 * Minimal theme surface used by the pure formatters. Structural, so Pi's real
 * `Theme` satisfies it and tests can pass a two-method double without casting.
 */
export interface ThemeLike {
  fg(color: ThemeColor, text: string): string;
  bold(text: string): string;
}

/** Minimal component shape Pi accepts from an entry renderer. */
export interface ReviewEntryComponent {
  render(width: number): string[];
  invalidate(): void;
}

// ── Band identity / dedupe ───────────────────────────────────────────

/**
 * Stable identity of a mode-band payload. Deliberately excludes `at`: a
 * timestamp changes on every emission, but two identical consecutive bands
 * (re-entering Plan mode via Tab, re-running `/review` on the same round)
 * must collapse into a single transcript entry.
 */
export function reviewBandKey(data: ReviewModeBandData | undefined): string {
  return [
    data?.mode ?? "unknown",
    data?.round ?? "",
    data?.modelLabel ?? "",
    data?.verdict ?? "",
    data?.reason ?? "",
    // A resumed (or paused) band is never the same event as the fresh band it
    // continues, even when mode/round/model/verdict/reason happen to match.
    data?.resumed === true ? "resumed" : "",
    data?.paused === true ? "paused" : "",
  ].join("|");
}

/** Consecutive-duplicate gate for mode bands (see `reviewBandKey`). */
export interface ReviewBandGate {
  /** Seed the last-seen key from a restored session entry (no emit). */
  seed(data: ReviewModeBandData | undefined): void;
  /** True when this band differs from the last accepted/seeded one. */
  accept(data: ReviewModeBandData | undefined): boolean;
}

/**
 * Create a gate that suppresses a band identical to the previous one. The
 * caller seeds it from the session on restore so a `/reload` cannot re-emit
 * the newest band, then calls `accept` before every `appendEntry`.
 */
export function createReviewBandGate(): ReviewBandGate {
  let last: string | undefined;
  return {
    seed(data) {
      last = reviewBandKey(data);
    },
    accept(data) {
      const key = reviewBandKey(data);
      if (key === last) return false;
      last = key;
      return true;
    },
  };
}

// ── Buffering ────────────────────────────────────────────────────────

const DEFAULT_MAX_LINES = 2000;

export interface ReviewLineBuffer {
  /** Apply one reviewer transcript op. */
  push(op: ReviewTranscriptOp): void;
  /** Append a synthetic line (e.g. a note the user routed to the reviewer). */
  pushLine(kind: ReviewEntryLineKind, text: string): void;
  /** Remove and return complete lines; a still-growing tail stays buffered. */
  takeComplete(max?: number): ReviewEntryLine[];
  /** Finalize the tail and return every buffered line (round end / teardown). */
  flush(): ReviewEntryLine[];
  /** True once lines had to be dropped to respect the cap. */
  readonly truncated: boolean;
  readonly size: number;
  clear(): void;
}

/**
 * Coalesce reviewer transcript ops into complete, emittable lines.
 *
 * Token deltas arrive as `append` ops that may or may not contain a newline, so
 * only lines terminated by `\n` are handed out — the caller appends one entry
 * per flush and the last partial line is kept until it finishes. Bounded by
 * `maxLines`: a long review cannot grow the buffer (or the caller's memory)
 * without limit, and dropping is recorded via `truncated`.
 */
export function createReviewLineBuffer(options?: {
  maxLines?: number;
}): ReviewLineBuffer {
  const maxLines = Math.max(
    1,
    Math.trunc(options?.maxLines ?? DEFAULT_MAX_LINES),
  );
  const complete: ReviewEntryLine[] = [];
  let tail: ReviewEntryLine | undefined;
  let truncated = false;

  const cap = (): void => {
    if (complete.length > maxLines) {
      complete.splice(0, complete.length - maxLines);
      truncated = true;
    }
  };

  const commitTail = (): void => {
    if (!tail) return;
    if (tail.text.length > 0) complete.push(tail);
    tail = undefined;
    cap();
  };

  const appendText = (kind: ReviewEntryLineKind, text: string): void => {
    if (tail && tail.kind !== kind) commitTail();
    if (!tail) tail = { kind, text: "" };
    tail.text += text;
    let idx = tail.text.indexOf("\n");
    while (idx >= 0) {
      complete.push({ kind: tail.kind, text: tail.text.slice(0, idx) });
      tail.text = tail.text.slice(idx + 1);
      idx = tail.text.indexOf("\n");
    }
    cap();
  };

  return {
    push(op) {
      if (op.op === "append") {
        appendText(op.kind, op.text);
      } else {
        commitTail();
        appendText(op.kind, op.text);
      }
    },
    pushLine(kind, text) {
      commitTail();
      appendText(kind, text);
    },
    takeComplete(max) {
      const n =
        max === undefined
          ? complete.length
          : Math.max(0, Math.trunc(Number(max) || 0));
      return complete.splice(0, n);
    },
    flush() {
      commitTail();
      return complete.splice(0, complete.length);
    },
    get truncated() {
      return truncated;
    },
    get size() {
      return complete.length + (tail && tail.text.length > 0 ? 1 : 0);
    },
    clear() {
      complete.length = 0;
      tail = undefined;
      truncated = false;
    },
  };
}

// ── Formatting ───────────────────────────────────────────────────────

/**
 * Colour map for transcript lines. `text`/`thinking` are no longer produced by
 * `translateReviewEvent` (the main-transcript stream is action headers plus the
 * summary card), but they are kept so entries restored from older sessions
 * still render readably instead of throwing.
 */
const LINE_COLORS: Record<ReviewEntryLineKind, ThemeColor> = {
  text: "accent",
  thinking: "dim",
  tool: "muted",
  finding: "warning",
  notice: "warning",
  status: "muted",
  error: "error",
  user: "success",
};

/** Colour review lines by kind; junk lines degrade to plain accent text. */
export function formatReviewTranscriptLines(
  lines: ReviewEntryLine[] | undefined,
  theme: ThemeLike,
): string[] {
  const out: string[] = [];
  for (const line of Array.isArray(lines) ? lines : []) {
    const kind = (
      line && typeof line.kind === "string" ? line.kind : "text"
    ) as ReviewEntryLineKind;
    const text = line && typeof line.text === "string" ? line.text : "";
    if (text.length === 0) continue;
    const color = LINE_COLORS[kind] ?? "accent";
    if (kind === "user") {
      out.push(theme.fg(color, theme.bold(text)));
    } else {
      out.push(theme.fg(color, text));
    }
  }
  return out;
}

/** Colour a Plan/Review/Review-done band. */
export function formatReviewModeBand(
  data: ReviewModeBandData | undefined,
  theme: ThemeLike,
): string[] {
  const mode = data?.mode;
  if (mode === "plan") {
    const title = theme.fg("warning", theme.bold("▌ PLAN MODE"));
    const hint = theme.fg(
      "muted",
      "  read-only · the reviewer audits after Plan Mode finishes",
    );
    return [title + hint];
  }
  if (mode === "review") {
    const bits: string[] = [];
    const resumed = data?.resumed === true;
    if (resumed) {
      bits.push("resumed");
      // Always name the round on a resume: "resumed · round 1" reads as a
      // continuation, while a bare "resumed" hides which round continues.
      if (typeof data?.round === "number") bits.push(`round ${data.round}`);
    } else if (typeof data?.round === "number" && data.round > 1) {
      bits.push(`round ${data.round}`);
    }
    if (typeof data?.modelLabel === "string" && data.modelLabel) {
      bits.push(data.modelLabel);
    }
    // "sequential audit" describes a fresh flow; a resumed round continues the
    // flow it was paused in.
    if (!resumed) bits.push("sequential audit");
    const title = theme.fg("accent", theme.bold("▌ REVIEW MODE"));
    return [title + theme.fg("muted", `  ${bits.join(" · ")}`)];
  }
  if (mode === "review-done") {
    const paused = data?.paused === true;
    const clean = data?.verdict === "approve" && !data?.reason;
    const color: ThemeColor = paused || !clean ? "warning" : "success";
    let detail = "";
    if (data?.reason) {
      detail = `  ${data.reason}`;
    } else if (typeof data?.verdict === "string" && data.verdict) {
      detail = `  verdict: ${data.verdict}`;
    }
    return [
      theme.fg(
        color,
        theme.bold(paused ? "▌ REVIEW PAUSED" : "▌ REVIEW DONE"),
      ) + theme.fg("muted", detail),
    ];
  }
  return [theme.fg("muted", "▌ review")];
}

/** Render one durable model-switch audit as a compact timeline row. */
export function formatModelSwitchEntry(
  data: ModelSwitchEntryData | undefined,
  theme: ThemeLike,
): string[] {
  const scope = data?.scope || data?.role || "model";
  const owner = typeof scope === "string" ? scope : "model";
  const label = (value: unknown): string =>
    typeof value === "string" && value ? value : "unknown";
  const from = label(data?.from);
  const to = label(data?.to);
  const ok = data?.ok === true;
  const changed = data?.changed === true;
  const color: ThemeColor = !ok ? "warning" : changed ? "accent" : "muted";
  const title = theme.fg(color, theme.bold("▌ MODEL SWITCH"));
  const ownerRole =
    typeof data?.ownerRole === "string" && data.ownerRole
      ? data.ownerRole
      : owner;
  const appliedLabel =
    typeof data?.applied === "string" && data.applied
      ? data.applied
      : to;
  let detail = `${ownerRole}: ${from} → ${appliedLabel}`;
  if (typeof data?.outcome === "string" && data.outcome) {
    detail += ` [${data.outcome}]`;
  } else if (!ok) {
    detail += " refused";
  } else if (!changed) {
    detail += " (unchanged)";
  }
  if (typeof data?.revision === "number") {
    detail += ` r${data.revision}`;
  }
  if (
    typeof data?.ownerSessionId === "string" &&
    data.ownerSessionId &&
    data.ownerSessionId !== ownerRole
  ) {
    detail += ` · ${data.ownerSessionId}`;
  }
  if (typeof data?.error === "string" && data.error) {
    detail += ` — ${data.error}`;
  } else if (typeof data?.reason === "string" && data.reason) {
    detail += ` · ${data.reason}`;
  }
  return [title + theme.fg("muted", `  ${detail}`)];
}

const MAX_SUMMARY_FINDINGS = 15;

/** Render one `workflow-director-transcript` entry (a delivered steer). */
export function formatDirectorTranscriptEntry(
  data: DirectorTranscriptEntryData | undefined,
  theme: ThemeLike,
): string[] {
  const text = typeof data?.text === "string" ? data.text.trim() : "";
  const body =
    text.length > 600 ? `${text.slice(0, 600)}…` : text || "(empty)";
  return [
    theme.fg("accent", theme.bold("▌ DIRECTOR → CHILD")) +
      theme.fg("muted", "  steer"),
    theme.fg("text", body),
  ];
}

/** Render one `workflow-worktree-diagnostic` entry (the legacy fallback). */
export function formatWorktreeDiagnosticEntry(
  data: WorktreeDiagnosticEntryData | undefined,
  theme: ThemeLike,
): string[] {
  const message =
    typeof data?.message === "string" && data.message.trim()
      ? data.message.trim()
      : "unknown error";
  const scope = data?.scope === "builder" ? "builder" : "reviewer";
  return [
    theme.fg("warning", theme.bold("▌ SESSION WORKTREE")) +
      theme.fg("muted", `  ${scope} · in-memory fallback`),
    theme.fg("text", message.slice(0, 600)),
  ];
}

/** Register the worktree-diagnostic renderer (idempotent). */
export function registerWorktreeDiagnosticRenderer(
  host: EntryRendererHost,
): void {
  host.registerEntryRenderer<WorktreeDiagnosticEntryData>(
    WORKTREE_DIAGNOSTIC_ENTRY,
    (entry, _options, theme) =>
      createReviewEntryComponent(
        formatWorktreeDiagnosticEntry(entry?.data, theme),
      ),
  );
}

/** Register the Director transcript renderer (idempotent, like the others). */
export function registerDirectorTranscriptRenderers(
  host: EntryRendererHost,
): void {
  host.registerEntryRenderer<DirectorTranscriptEntryData>(
    DIRECTOR_TRANSCRIPT_ENTRY,
    (entry, _options, theme) =>
      createReviewEntryComponent(
        formatDirectorTranscriptEntry(entry?.data, theme),
      ),
  );
}

/** Render the `workflow-review-submitted` audit entry as a dated summary card. */
export function formatReviewSubmittedEntry(
  data: ReviewSubmittedEntryData | undefined,
  theme: ThemeLike,
): string[] {
  const findings = Array.isArray(data?.findings) ? data.findings : [];
  const verdict = typeof data?.verdict === "string" ? data.verdict : "unknown";
  const color: ThemeColor = verdict === "approve" ? "success" : "warning";
  const count = `${findings.length} finding${findings.length === 1 ? "" : "s"}`;
  const model =
    typeof data?.modelLabel === "string" && data.modelLabel
      ? ` · ${data.modelLabel}`
      : "";
  const out: string[] = [
    theme.fg(color, theme.bold("▌ REVIEW SUMMARY")) +
      theme.fg("muted", `  ${verdict} · ${count}${model}`),
  ];
  if (typeof data?.summary === "string" && data.summary.trim()) {
    out.push(theme.fg("text", data.summary.trim()));
  }
  if (typeof data?.planPath === "string" && data.planPath) {
    out.push(theme.fg("muted", `plan: ${data.planPath}`));
  }
  const shown = findings.slice(0, MAX_SUMMARY_FINDINGS);
  for (const f of shown) {
    const sev = typeof f?.severity === "number" ? f.severity : 0;
    const conf = typeof f?.confidence === "number" ? f.confidence : 0;
    let sevColor: ThemeColor = "muted";
    if (sev >= 8) sevColor = "error";
    else if (sev >= 5) sevColor = "warning";
    const bits = [`sev ${sev}`, `conf ${conf}`];
    if (typeof f?.disposition === "string" && f.disposition) {
      bits.push(f.disposition);
    }
    if (typeof f?.category === "string" && f.category) bits.push(f.category);
    out.push(theme.fg(sevColor, `  • ${bits.join(" · ")}`));
  }
  if (findings.length > shown.length) {
    out.push(
      theme.fg(
        "muted",
        `  … +${findings.length - shown.length} more (see /review status)`,
      ),
    );
  }
  return out;
}

// ── Registration ─────────────────────────────────────────────────────

/** A component over pre-formatted lines. `render` is width-bounded. */
export function createReviewEntryComponent(
  lines: string[],
): ReviewEntryComponent {
  const content = Array.isArray(lines) ? lines : [];
  return {
    render(width: number): string[] {
      const w = Math.max(1, Math.trunc(Number(width) || 80));
      return content.map((line) => truncateToWidth(line, w, "…"));
    },
    invalidate(): void {
      /* static content */
    },
  };
}

/**
 * Render the `workflow-handoff-plan` entry: the plan is printed into the
 * transcript (scrollable, durable) while the handoff questionnaire stays a
 * compact bottom overlay. `Markdown` is deliberate here — the other renderers
 * emit pre-formatted lines truncated with `truncateToWidth`, which would clip
 * long plan lines instead of wrapping them.
 */
export function createHandoffPlanComponent(
  data: HandoffPlanEntryData | undefined,
  theme: ThemeLike,
): ReviewEntryComponent {
  const planPath =
    data && typeof data.planPath === "string" ? data.planPath : "";
  const reason =
    data && typeof data.reason === "string" ? data.reason : "reviewed";
  const base = (() => {
    if (!planPath) return "(no plan file)";
    const parts = planPath.split(/[\\/]/).filter(Boolean);
    return parts.at(-1) ?? planPath;
  })();
  const capped = capHandoffPlanText(data?.planText, planPath);
  let markdown: Markdown | undefined;
  return {
    render(width: number): string[] {
      const w = Math.max(1, Math.trunc(Number(width) || 80));
      const header =
        theme.fg("accent", theme.bold("▌ PLAN HANDOFF")) +
        theme.fg("muted", `  ${base} · ${handoffReasonLabel(reason)}`);
      const out: string[] = [truncateToWidth(header, w, "…")];
      try {
        const body = markdown
          ? markdown.render(w)
          : new Markdown(capped.text, 0, 0, getMarkdownTheme()).render(w);
        out.push(...body);
      } catch {
        // A malformed plan must render something readable, never throw.
        for (const line of capped.text.split(/\r?\n/)) {
          out.push(truncateToWidth(line, w, "…"));
        }
      }
      return out;
    },
    invalidate(): void {
      try {
        markdown?.invalidate();
      } catch {
        /* ignore */
      }
      markdown = undefined;
    },
  };
}

/** The subset of `ExtensionAPI` this module needs (test-friendly). */
export interface EntryRendererHost {
  registerEntryRenderer<T = unknown>(
    customType: string,
    renderer: EntryRenderer<T>,
  ): void;
}

/**
 * Register the Review Mode transcript renderers. Called once when the extension
 * loads; registering a customType again overwrites, so `/reload` is idempotent.
 */
export function registerReviewEntryRenderers(host: EntryRendererHost): void {
  host.registerEntryRenderer<ReviewModeBandData>(
    REVIEW_MODE_ENTRY_TYPE,
    (entry, _options, theme) =>
      createReviewEntryComponent(formatReviewModeBand(entry?.data, theme)),
  );
  host.registerEntryRenderer<ReviewTranscriptEntryData>(
    REVIEW_TRANSCRIPT_ENTRY_TYPE,
    (entry, _options, theme) =>
      createReviewEntryComponent(
        formatReviewTranscriptLines(entry?.data?.lines, theme),
      ),
  );
  host.registerEntryRenderer<ReviewSubmittedEntryData>(
    REVIEW_SUBMITTED_ENTRY_TYPE,
    (entry, _options, theme) =>
      createReviewEntryComponent(formatReviewSubmittedEntry(entry?.data, theme)),
  );
  host.registerEntryRenderer<HandoffPlanEntryData>(
    HANDOFF_PLAN_ENTRY_TYPE,
    (entry, _options, theme) =>
      createHandoffPlanComponent(entry?.data, theme),
  );
  host.registerEntryRenderer<ModelSwitchEntryData>(
    MODEL_SWITCH_ENTRY_TYPE,
    (entry, _options, theme) =>
      createReviewEntryComponent(formatModelSwitchEntry(entry?.data, theme)),
  );
}
