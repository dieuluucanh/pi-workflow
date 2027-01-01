/**
 * Workflow Extension — Director tool input validation.
 *
 * Pure adapters from the host's `params` to the bounded shape the Director
 * loop consumes. They never touch a session; the tool wiring (row 37/38) uses
 * them before calling a port.
 */

import type { DirectorToolName } from "./director-tools.ts";
import { DIRECTOR_TOOL_NAMES } from "./director-tools.ts";
import type { DirectorRoadmapOperation } from "./director-roadmap.ts";

export type DirectorToolValidation =
  | { ok: true; value: Record<string, unknown> }
  | { ok: false; error: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function nonEmpty(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

export function validateDirectorToolInput(
  name: DirectorToolName,
  params: unknown,
): DirectorToolValidation {
  if (!isRecord(params)) {
    return { ok: false, error: "params must be an object" };
  }
  switch (name) {
    case "director_start": {
      const milestones = params.milestones;
      if (!Array.isArray(milestones) || milestones.length === 0) {
        return { ok: false, error: "milestones must be a non-empty array" };
      }
      const normalized: Array<{ text: string; notes?: string }> = [];
      for (const [index, entry] of milestones.entries()) {
        if (!isRecord(entry)) {
          return { ok: false, error: `milestone ${index + 1} must be an object` };
        }
        const text = nonEmpty(entry.text);
        if (!text) {
          return { ok: false, error: `milestone ${index + 1} needs text` };
        }
        const notes =
          entry.notes === undefined ? undefined : nonEmpty(entry.notes);
        if (entry.notes !== undefined && !notes) {
          return {
            ok: false,
            error: `milestone ${index + 1} has invalid notes`,
          };
        }
        normalized.push({ text, ...(notes === undefined ? {} : { notes }) });
      }
      return { ok: true, value: { milestones: normalized } };
    }
    case "director_answer": {
      const answers = params.answers;
      if (!Array.isArray(answers) || answers.length === 0) {
        return { ok: false, error: "answers must be a non-empty array" };
      }
      const normalized: string[] = [];
      for (const [index, answer] of answers.entries()) {
        const value = nonEmpty(answer);
        if (!value) {
          return { ok: false, error: `answer ${index + 1} is empty` };
        }
        normalized.push(value);
      }
      const questionId = nonEmpty(params.questionId);
      return {
        ok: true,
        value: {
          ...(questionId === undefined ? {} : { questionId }),
          answers: normalized,
        },
      };
    }
    case "director_feedback": {
      const notes = nonEmpty(params.notes);
      if (!notes) return { ok: false, error: "notes is required" };
      return { ok: true, value: { notes } };
    }
    case "director_skip":
    case "director_abort": {
      const reason = nonEmpty(params.reason);
      if (!reason) return { ok: false, error: "reason is required" };
      return { ok: true, value: { reason } };
    }
    case "director_steer": {
      const text = nonEmpty(params.text);
      if (!text) return { ok: false, error: "text is required" };
      if (text.length > 2_000) {
        return { ok: false, error: "text must be at most 2000 characters" };
      }
      return { ok: true, value: { text } };
    }
    case "director_retry": {
      if (
        params.instructions !== undefined &&
        typeof params.instructions !== "string"
      ) {
        return { ok: false, error: "instructions must be a string" };
      }
      const instructions = nonEmpty(params.instructions);
      return {
        ok: true,
        value: instructions === undefined ? {} : { instructions },
      };
    }
    case "director_accept": {
      if (params.notes !== undefined && typeof params.notes !== "string") {
        return { ok: false, error: "notes must be a string" };
      }
      const notes = nonEmpty(params.notes);
      return { ok: true, value: notes === undefined ? {} : { notes } };
    }
    case "director_delegate_review": {
      const ref = nonEmpty(params.ref);
      if (!ref) return { ok: false, error: "ref is required" };
      return { ok: true, value: { ref } };
    }
    case "director_research": {
      const question = nonEmpty(params.question);
      if (!question) return { ok: false, error: "question is required" };
      if (
        params.kind !== undefined &&
        params.kind !== "authoring" &&
        params.kind !== "execution"
      ) {
        return { ok: false, error: "kind must be 'authoring' or 'execution'" };
      }
      return {
        ok: true,
        value: {
          question,
          ...(params.kind === undefined ? {} : { kind: params.kind }),
          ...(nonEmpty(params.questionId) === undefined
            ? {}
            : { questionId: nonEmpty(params.questionId) }),
          ...(nonEmpty(params.ref) === undefined
            ? {}
            : { ref: nonEmpty(params.ref) }),
          ...(nonEmpty(params.returnAction) === undefined
            ? {}
            : { returnAction: nonEmpty(params.returnAction) }),
        },
      };
    }
    case "director_revise_roadmap": {
      const cause = nonEmpty(params.cause);
      if (!cause) return { ok: false, error: "cause is required" };
      if (!Array.isArray(params.operations) || params.operations.length === 0) {
        return { ok: false, error: "operations must be a non-empty array" };
      }
      const operations: DirectorRoadmapOperation[] = [];
      const known = new Set([
        "add",
        "split",
        "combine",
        "reorder",
        "replace",
        "retire",
      ]);
      for (const [index, entry] of params.operations.entries()) {
        if (!isRecord(entry)) {
          return { ok: false, error: `operation ${index + 1} must be an object` };
        }
        if (typeof entry.op !== "string" || !known.has(entry.op)) {
          return {
            ok: false,
            error: `operation ${index + 1} has unknown op ${String(entry.op)}`,
          };
        }
        // The roadmap module validates each field; this only keeps the shape.
        operations.push(entry as unknown as DirectorRoadmapOperation);
      }
      const evidence = Array.isArray(params.evidence)
        ? params.evidence
            .filter((entry): entry is string => typeof entry === "string")
            .map((entry) => entry.trim())
            .filter(Boolean)
        : [];
      return {
        ok: true,
        value: {
          cause,
          operations,
          ...(evidence.length === 0 ? {} : { evidence }),
        },
      };
    }
    case "director_resume": {
      const ref = nonEmpty(params.ref);
      const session = nonEmpty(params.session);
      return {
        ok: true,
        value: {
          ...(ref === undefined ? {} : { ref }),
          ...(session === undefined ? {} : { session }),
        },
      };
    }
    case "director_dispatch":
    case "director_approve":
    case "director_status":
    case "director_review":
      return { ok: true, value: {} };
    default:
      return { ok: false, error: `unknown Director tool: ${String(name)}` };
  }
}

// ── Port-based tool runtime ───────────────────────────────────────────

export interface DirectorToolResult {
  ok: boolean;
  code?: string;
  text: string;
  details?: unknown;
}

/**
 * Everything the ten tools can do, injected. The index wires the real ports;
 * tests inject fakes and prove only the routing/refusal contract here.
 */
export interface DirectorToolPorts {
  /** A mode/run/phase refusal, or undefined when the call may proceed. */
  eligibility(name: DirectorToolName): string | undefined;
  start(input: {
    milestones: Array<{ text: string; notes?: string }>;
    /** Body identity the roster was proposed beside at the human gate. */
    rosterBodyHash?: string;
  }): Promise<DirectorToolResult>;
  dispatch(): Promise<DirectorToolResult>;
  answer(input: {
    questionId?: string;
    answers: string[];
  }): Promise<DirectorToolResult>;
  feedback(input: { notes: string }): Promise<DirectorToolResult>;
  approve(): Promise<DirectorToolResult>;
  accept(input: { notes?: string }): Promise<DirectorToolResult>;
  status(): DirectorToolResult | Promise<DirectorToolResult>;
  review(): Promise<DirectorToolResult>;
  delegateReview(input: { ref: string }): Promise<DirectorToolResult>;
  reviseRoadmap(input: {
    cause: string;
    operations: DirectorRoadmapOperation[];
    evidence?: string[];
  }): Promise<DirectorToolResult>;
  /** Ask for bounded read-only research; one request is live at a time. */
  research?(input: {
    question: string;
    kind?: "authoring" | "execution";
    questionId?: string;
    ref?: string;
    returnAction?: string;
  }): Promise<DirectorToolResult>;
  resume(input: { ref?: string; session?: string }): Promise<DirectorToolResult>;
  retry(input: { instructions?: string }): Promise<DirectorToolResult>;
  skip(input: { reason: string }): Promise<DirectorToolResult>;
  abort(input: { reason: string }): Promise<DirectorToolResult>;
  /** Steer/queue one instruction for the live Director child. */
  steer(input: { text: string }): Promise<DirectorToolResult>;
}

export interface DirectorToolRuntime {
  readonly names: readonly DirectorToolName[];
  call(name: DirectorToolName, params: unknown): Promise<DirectorToolResult>;
}

export function createDirectorToolRuntime(
  ports: DirectorToolPorts,
): DirectorToolRuntime {
  const inFlight = new Map<
    string,
    { key: string; admissionId: string; promise: Promise<DirectorToolResult> }
  >();
  let admissionSeq = 0;
  return {
    names: DIRECTOR_TOOL_NAMES,
    async call(name, params) {
      const validated = validateDirectorToolInput(name, params);
      if (!validated.ok) {
        return { ok: false, code: "invalid_input", text: validated.error };
      }
      const requestKey = JSON.stringify(validated.value ?? {});
      const active = inFlight.get(name);
      if (active) {
        if (active.key !== requestKey) {
          return {
            ok: false,
            code: "duplicate_conflict",
            text: `A different ${name} request is already in flight (${active.admissionId}); wait for its receipt before sending another instruction.`,
          };
        }
        const result = await active.promise;
        const receipt = {
          ...(result.details && typeof result.details === "object" ? result.details : {}),
          coalesced: true,
          admissionId: active.admissionId,
        };
        return {
          ...result,
          text: `${result.text} [coalesced into ${active.admissionId}; no second prompt or budget charge]`,
          details: receipt,
        };
      }
      const gate = ports.eligibility(name);
      if (gate) return { ok: false, code: "not_eligible", text: gate };
      const admissionId = `${name}#${++admissionSeq}`;
      const run = (async (): Promise<DirectorToolResult> => {
      switch (name) {
        case "director_start":
          return ports.start({
            milestones: validated.value.milestones as Array<{
              text: string;
              notes?: string;
            }>,
          });
        case "director_dispatch":
          return ports.dispatch();
        case "director_answer":
          return ports.answer({
            ...(validated.value.questionId === undefined
              ? {}
              : { questionId: validated.value.questionId as string }),
            answers: validated.value.answers as string[],
          });
        case "director_feedback":
          return ports.feedback({ notes: validated.value.notes as string });
        case "director_approve":
          return ports.approve();
        case "director_accept":
          return ports.accept({
            ...(validated.value.notes === undefined
              ? {}
              : { notes: validated.value.notes as string }),
          });
        case "director_status":
          return ports.status();
        case "director_review":
          return ports.review();
        case "director_delegate_review":
          return ports.delegateReview({
            ref: validated.value.ref as string,
          });
        case "director_research":
          if (!ports.research) {
            return {
              ok: false,
              code: "unsupported",
              text: "Research is not available in this build.",
            };
          }
          return ports.research({
            question: validated.value.question as string,
            ...(validated.value.kind === undefined
              ? {}
              : { kind: validated.value.kind as "authoring" | "execution" }),
            ...(validated.value.questionId === undefined
              ? {}
              : { questionId: validated.value.questionId as string }),
            ...(validated.value.ref === undefined
              ? {}
              : { ref: validated.value.ref as string }),
            ...(validated.value.returnAction === undefined
              ? {}
              : { returnAction: validated.value.returnAction as string }),
          });
        case "director_revise_roadmap":
          return ports.reviseRoadmap({
            cause: validated.value.cause as string,
            operations: validated.value.operations as DirectorRoadmapOperation[],
            ...(validated.value.evidence === undefined
              ? {}
              : { evidence: validated.value.evidence as string[] }),
          });
        case "director_resume":
          return ports.resume({
            ...(validated.value.ref === undefined
              ? {}
              : { ref: validated.value.ref as string }),
            ...(validated.value.session === undefined
              ? {}
              : { session: validated.value.session as string }),
          });
        case "director_retry":
          return ports.retry({
            ...(validated.value.instructions === undefined
              ? {}
              : { instructions: validated.value.instructions as string }),
          });
        case "director_skip":
          return ports.skip({ reason: validated.value.reason as string });
        case "director_abort":
          return ports.abort({ reason: validated.value.reason as string });
        case "director_steer":
          return ports.steer({ text: validated.value.text as string });
      }
      })();
      const tracked = run.finally(() => {
        if (inFlight.get(name)?.admissionId === admissionId) inFlight.delete(name);
      });
      if (name !== "director_status") {
        inFlight.set(name, { key: requestKey, admissionId, promise: tracked });
      }
      return tracked;
    },
  };
}
