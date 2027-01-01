/**
 * Workflow Extension — parent orchestration tools.
 *
 * The model sees seven bounded tools: start, dispatch, continue, status,
 * retry, abort and accept. `orchestrator_continue` starts a NEW work round on
 * the retained report-ready child (same session, new attempt, bounded repair)
 * while `orchestrator_retry` is always a fresh child. Acceptance is a real
 * gate: `orchestrator_accept` takes the exact run, attempt and ROW revision and
 * requires the latest recorded report; machine `check` criteria are proved from
 * host-observed evidence, review-only criteria need the parent's own `reviews`
 * rationale, and a human exception is a separate, host-recorded decision.
 * Routine parent acceptance needs no user confirmation. `workflow_todo` cannot
 * complete a bound run row; ordinary non-orchestrator TODOs keep their
 * existing behaviour.
 *
 * Nothing here launches a session, calls a model or writes a file.
 */

export const TOOLS_SCHEMA_VERSION = 11 as const;
export const MAX_RECEIPT_TEXT = 1_000;
export const MAX_STATUS_ROWS = 100;
export const MAX_STEPS = 200;

// ── Tool descriptors ─────────────────────────────────────────────────

export const ORCHESTRATOR_TOOL_NAMES = [
  "orchestrator_start",
  "orchestrator_dispatch",
  "orchestrator_continue",
  "orchestrator_status",
  "orchestrator_resume",
  "orchestrator_steer",
  "orchestrator_retry",
  "orchestrator_abort",
  "orchestrator_accept",
  "orchestrator_release",
  "orchestrator_skip",
  "orchestrator_hold",
  "orchestrator_resume_row",
  "orchestrator_recover",
] as const;

export type OrchestratorToolName = (typeof ORCHESTRATOR_TOOL_NAMES)[number];

export interface ToolSpec {
  name: OrchestratorToolName;
  description: string;
  parameters: {
    type: "object";
    properties: Record<string, unknown>;
    required: string[];
    additionalProperties: false;
  };
  bounded: true;
}

export const ORCHESTRATOR_TOOLS: readonly ToolSpec[] = [
  {
    name: "orchestrator_start",
    description:
      "Bind the approved plan or the agreed steps as mutable TODO rows, then wait for the parent to dispatch row by row. Pass one step per plan row in `steps` — a string, or {text, workspace, hardConstraints, forbiddenTools, shellQuarantine, commitPolicy, acceptance} when the row targets a declared non-primary root, carries machine-enforced restrictions (shellQuarantine/no bash removes shell from the child's tools and execution gate), opts out of the parent's automatic commit, or carries the row's acceptance criteria. A `check` criterion ({kind:'command',match,exitCode?}, {kind:'path',path}, {kind:'coverage'}) is enforced from host-observed current-attempt evidence. A criterion without a check is REVIEW-ONLY: the Orchestrator parent decides it with a bounded rationale on `orchestrator_accept` (no routine user approval). A row with no acceptance list is reviewed against its own text. The model reads the plan; the extension does not compile it. Call only after the user agrees.",
    parameters: {
      type: "object",
      properties: {
        planPath: {
          type: "string",
          description: "Absolute approved plan path. Omit when using explicit standalone steps.",
        },
        title: { type: "string", description: "Short title for a standalone run." },
        acceptanceManifest: {
          type: "object",
          description: "Optional versioned reviewed requirements companion. Its exact plan digest, requirement IDs and roster are validated before start; it never grants execution authority by itself.",
          additionalProperties: true,
        },
        steps: {
          type: "array",
          maxItems: MAX_STEPS,
          items: {
            oneOf: [
              { type: "string" },
              {
                type: "object",
                properties: {
                  text: { type: "string", description: "The step, in the plan's words." },
                  workspace: {
                    type: "string",
                    description:
                      "Declared workspace id for this row; omit for the primary root.",
                  },
                  dependsOn: {
                    type: "array",
                    maxItems: 50,
                    items: { type: "string" },
                    description:
                      "Earlier row refs this row declares as prerequisites. Invalid, empty or non-earlier refs are refused at start.",
                  },
                  hardConstraints: {
                    type: "array",
                    items: { type: "string" },
                    maxItems: 20,
                    description:
                      "Row-scoped rules rendered first in the child's kickoff. Advisory prose; it never widens host policy.",
                  },
                  forbiddenTools: {
                    type: "array",
                    items: { type: "string" },
                    maxItems: 20,
                    description:
                      "Row-scoped tool names removed from the child's allowlist and enforced at its execution gate. `workflow_todo` cannot be forbidden.",
                  },
                  shellQuarantine: {
                    type: "boolean",
                    description:
                      "True when this row may not execute shell at all: bash/powershell are removed from the child's allowlist and required set, and explore is removed too.",
                  },
                  commitPolicy: {
                    type: "string",
                    enum: ["inherit", "never"],
                    description:
                      "Row commit opt-out. `never` skips the parent's automatic acceptance commit; the child is told not to commit. Defaults to `inherit`.",
                  },
                  acceptance: {
                    type: "array",
                    maxItems: 50,
                    items: {
                      oneOf: [
                        { type: "string" },
                        {
                          type: "object",
                          properties: {
                            id: { type: "string" },
                            text: { type: "string" },
                            check: {
                              type: "object",
                              description:
                                "Machine-checkable proof derived from host-observed evidence. Without it the item is review-only: the parent records its rationale on orchestrator_accept.",
                            },
                          },
                          required: ["text"],
                          additionalProperties: false,
                        },
                      ],
                    },
                    description:
                      "Row acceptance criteria. A criterion with a `check` is evaluated from this attempt's real changed paths/command exits/coverage; a criterion without one is decided by the parent's recorded review rationale.",
                  },
                },
                required: ["text"],
                additionalProperties: false,
              },
            ],
          },
          description:
            "One step per plan row. A step names `workspace` only when it targets a non-primary root, and may carry the row contract fields (hardConstraints, forbiddenTools, shellQuarantine, commitPolicy) that restrict only this row.",
        },
        workspaces: {
          type: "array",
          maxItems: 8,
          items: {
            type: "object",
            properties: {
              id: {
                type: "string",
                description:
                  "Short alias, e.g. W or D. Omit to let the extension assign one.",
              },
              path: {
                type: "string",
                description: "Absolute path, or a path relative to the session root.",
              },
            },
            required: ["path"],
            additionalProperties: false,
          },
          description:
            "Repository roots for a multi-repo plan. The session root is always resolved as a root; the extension validates every entry.",
        },
      },
      required: [],
      additionalProperties: false,
    },
    bounded: true,
  },
  {
    name: "orchestrator_dispatch",
    description:
      "Dispatch one run row to an in-process Build child with a comprehensive instruction derived from the plan. Omit rowRef to take the first pending row. The child owns its TODO list and verification; its report wakes the parent. The parent is the decision maker: review the report, then close the row with orchestrator_accept or repair it — do not ask the user for routine row approval, and never treat the child's report as committed acceptance by itself. Each started round counts against the row's shared work-round cap (workflow.orchestrator.maxAttemptsPerRow, default 5, including the initial dispatch); at the cap it refuses with code attempt_cap and names the row: review the report, accept it if genuinely complete, or close the row with orchestrator_skip and continue eligible rows. Never work around the cap with another route.",
    parameters: {
      type: "object",
      properties: {
        rowRef: {
          type: "string",
          description: "Row ref (1..N). Omit to dispatch the first pending row.",
        },
        instructions: {
          type: "string",
          description:
            "The parent's complete instruction for this row: the plan step, its verification, and any correction from a previous attempt. Length is never refused by a fixed threshold: an instruction above workflow.orchestrator.maxInstructionChars (default 8000) only WARNS, and the assembled kickoff (maximum 12000 characters) is the single authoritative size gate.",
        },
        cwd: {
          type: "string",
          description:
            "A declared workspace id or an absolute root inside the run's declared roots. Defaults to the row's workspace root.",
        },
      },
      required: ["instructions"],
      additionalProperties: false,
    },
    bounded: true,
  },
  {
    name: "orchestrator_continue",
    description:
      "Continue the SAME retained Build child after its recorded report with a new work round (same session and task-local TODOs, new attempt id). Pass a short bounded repair naming what remains in scope; the stored row instruction is reused as the base, so do not paste it back. Only available while the child is report-ready and retained (its warm window has not expired) and its contract has not changed; after expiry or a contract change use orchestrator_retry (fresh). It never accepts a row and never starts a fresh child. The round is charged to the SAME per-row budget as dispatch/retry; at the cap it refuses with code attempt_cap and the retained child keeps its original retention window; review the report, then accept if complete or close the row with orchestrator_skip.",
    parameters: {
      type: "object",
      properties: {
        rowRef: {
          type: "string",
          description:
            "Row ref (1..N) of the retained report-ready child. Omit to continue the current row.",
        },
        repair: {
          type: "string",
          maxLength: 4_000,
          description:
            "Bounded repair instructions for the new round: the concrete blocker and what remains. At most 4000 characters; the assembled kickoff is the authoritative size gate.",
        },
      },
      required: [],
      additionalProperties: false,
    },
    bounded: true,
  },
  {
    name: "orchestrator_status",
    description:
      "Read the current run read-only: phase, rows, per-row work-round count/cap, last attempt kind, last report classification, run/attempt identity and row revision, instruction/kickoff delivery sizes, remaining acceptance items, elapsed time, retained-child expiry and the next allowed action. With no arguments it is bounded and readable. Pass `rowRef` (and optionally `attemptId`/`page`/`pageSize`) to retrieve the actual retained attempt evidence: checklist, baseline/delta coverage, changed paths, commands with structural statuses, mutations, skipped-check reasons and explicit retention/omission counts. An unknown row/attempt or an out-of-range page is refused; the selector never falls back to a different row. This request mutates nothing.",
    parameters: {
      type: "object",
      properties: {
        rowRef: {
          type: "string",
          description:
            "Row ref (1..N) whose retained evidence to retrieve. Required for any detail request; an unknown ref is refused.",
        },
        attemptId: {
          type: "string",
          description:
            "Exact attempt id to inspect (from the status/row history). Omit to select the latest recorded attempt explicitly. An unknown id is refused.",
        },
        page: {
          type: "integer",
          minimum: 1,
          description:
            "1-based evidence page for the selected row/attempt (default 1). A page past the recorded evidence is refused instead of selecting different data.",
        },
        pageSize: {
          type: "integer",
          minimum: 1,
          maximum: 50,
          description:
            "Items per category per page (default 20, maximum 50). Every category prints its own showing-X-of-N and page count.",
        },
      },
      required: [],
      additionalProperties: false,
    },
    bounded: true,
  },
  {
    name: "orchestrator_resume",
    description:
      "Parent-only run-level resume: release the CURRENT explicit user pause and take the best permitted recovery action through the shared decision table (same warm suspended invocation in place with no new round; reconcile a report/failure that arrived at the pause boundary and let the parent review it before any new round; restore pending parent work between rows; recover a reopened run with a fresh capped retry; never clear an unrelated row hold). Requires the exact current run id and a current explicit user request; it refuses and keeps the pause when an owner refuses or a blocker remains. This is distinct from orchestrator_resume_row, which rechecks one row hold with evidence.",
    parameters: {
      type: "object",
      properties: {
        expectedRunId: {
          type: "string",
          description: "The current run id from orchestrator_status.",
        },
        expectedPauseId: {
          type: "string",
          description: "Optional pauseId from orchestrator_status; a stale id is refused.",
        },
        note: {
          type: "string",
          maxLength: 4000,
          description: "Optional parent-approved continuation note for a suspended warm Builder; delivered once after a successful resume.",
        },
      },
      required: ["expectedRunId"],
      additionalProperties: false,
    },
    bounded: true,
  },
  {
    name: "orchestrator_steer",
    description:
      "Parent-only, scoped instruction to the CURRENT Builder. You decide and select the bounded task-specific text; a raw user prompt is never copied automatically. It verifies current run/row/attempt identity and uses the existing controller internally. A running Builder receives one prompt; a paused or not-yet-started Builder receives a pending instruction retained at the parent (in order, deduplicated by delivery identity) only after an authorized resume. It never widens access, never accepts a row, and never starts work by itself.",
    parameters: {
      type: "object",
      properties: {
        text: {
          type: "string",
          maxLength: 4000,
          description: "Bounded task-specific instruction selected by the parent.",
        },
        expectedRunId: {
          type: "string",
          description: "The current run id from orchestrator_status.",
        },
        rowRef: {
          type: "string",
          description: "Optional row ref; must match the current child/row when supplied.",
        },
        expectedAttemptId: {
          type: "string",
          description: "Optional latest attempt id; a mismatch is refused.",
        },
      },
      required: ["text", "expectedRunId"],
      additionalProperties: false,
    },
    bounded: true,
  },
  {
    name: "orchestrator_retry",
    description:
      "Re-dispatch the current or named row and start a FRESH in-process Build child for it (a retained report-ready child is released first). Use orchestrator_continue instead when the child is still warm and only a bounded repair is needed. Pass `instructions` to amend the stored instruction when the previous attempt left in-scope work unfinished; the amended instruction is stored for later retries. This is recovery, not acceptance: a compliant row is still closed through orchestrator_accept with the new report's identity and row revision. A fresh round is one more charge against the row's shared cap; at the cap it refuses with code attempt_cap instead of retrying; review the report, then accept if complete or close the row with orchestrator_skip.",
    parameters: {
      type: "object",
      properties: {
        rowRef: {
          type: "string",
          description: "Row ref (1..N). Omit to retry the current row.",
        },
        instructions: {
          type: "string",
          description:
            "Amended instruction for this attempt: name the concrete blocker and what remains. Omit to reuse the stored instruction. As with dispatch, a long amendment only warns against workflow.orchestrator.maxInstructionChars (default 8000) and is delivered unchanged while the assembled kickoff fits 12000 characters.",
        },
      },
      required: [],
      additionalProperties: false,
    },
    bounded: true,
  },
  {
    name: "orchestrator_abort",
    description:
      "Abort the live in-process Build child of the current row after checking its status. The row stays in progress and retryable with orchestrator_retry, an existing child report is preserved, and the worktree is released. It never marks the row done.",
    parameters: {
      type: "object",
      properties: {
        reason: {
          type: "string",
          description:
            "Why the child must stop; recorded in the run and in the parent's final report.",
        },
      },
      required: ["reason"],
      additionalProperties: false,
    },
    bounded: true,
  },
  {
    name: "orchestrator_accept",
    description:
      "Close one run row through the acceptance gate. Requires the exact current run id, the latest attempt id and the ROW revision (not the TODO-list revision) from orchestrator_status, plus an evidence summary. The parent is expected to use this gate itself after reviewing the report; routine row acceptance needs NO user approval. Machine-checkable criteria are proved only from the latest attempt's host-observed evidence; a criterion without a `check` needs your own rationale in `reviews`. A machine check cannot be satisfied or waived by a parent rationale. `overrideReason` requests a genuine HUMAN EXCEPTION and only takes effect when the host records a user decision scoped to this run/row/attempt/revision; a model-supplied reason is never authorization. Use expectedAttemptId:null only for an identity-less migrated legacy row. Refuses while the child is starting/running/paused/settling. A refusal leaves a retained report-ready child untouched. Never marks an unaccepted row done.",
    parameters: {
      type: "object",
      properties: {
        rowRef: {
          type: "string",
          description: "Row ref (1..N) to accept.",
        },
        expectedRunId: {
          type: "string",
          description: "The current run id from orchestrator_status.",
        },
        expectedAttemptId: {
          type: ["string", "null"],
          description:
            "The latest attempt id for the row; null ONLY for an identity-less migrated legacy row with an authorized override.",
        },
        expectedRevision: {
          type: "integer",
          minimum: 0,
          description:
            "The row revision (OrchestratorRunRow.revision) from orchestrator_status. This is NOT the workflow_todo list revision; a stale value is refused.",
        },
        evidenceSummary: {
          type: "string",
          description:
            "What you actually reviewed for this row. It is recorded as the parent's decision provenance; it is never independent proof.",
        },
        reviews: {
          type: "array",
          maxItems: 50,
          items: {
            oneOf: [
              {
                type: "object",
                properties: {
                  itemId: {
                    type: "string",
                    description:
                      "The id of a review-only criterion (one with no machine `check`).",
                  },
                  rationale: {
                    type: "string",
                    description:
                      "Your bounded rationale for deciding this criterion.",
                  },
                },
                required: ["itemId", "rationale"],
                additionalProperties: false,
              },
              {
                type: "object",
                properties: {
                  diagnosticId: {
                    type: "string",
                    description:
                      "A bounded status id (`todo:<step>` or `command:<n>`) for one optional cancelled child step or one known incidental command.",
                  },
                  rationale: {
                    type: "string",
                    description:
                      "Why this diagnostic is not required work for the approved row.",
                  },
                },
                required: ["diagnosticId", "rationale"],
                additionalProperties: false,
              },
            ],
          },
          description:
            "Either one rationale per review-only criterion (`itemId`), or a bounded diagnostic acknowledgement (`diagnosticId`) for one optional cancelled child step or one incidental command. A machine-checkable criterion is refused; host evidence decides those.",
        },
        overrideReason: {
          type: "string",
          description:
            "Routine acceptance does NOT need this. Request a human exception only when the row cannot be proved normally (for example an identity-less migrated legacy row or a genuinely external required check). It takes effect only with a host-recorded user decision.",
        },
      },
      required: [
        "rowRef",
        "expectedRunId",
        "expectedAttemptId",
        "expectedRevision",
        "evidenceSummary",
      ],
      additionalProperties: false,
    },
    bounded: true,
  },
  {
    name: "orchestrator_release",
    description:
      "Parent-only custody release: free a report-ready (retained warm) Build child so the parent may edit or run Git in the worktree. It validates the exact run/row/latest attempt and retention generation, never spends a work round, never accepts or skips the row, and never changes the report, TODOs or evidence. It refuses a starting/running/settling child (settle or stop it first) and is inert when the child is already released. The child never receives this tool.",
    parameters: {
      type: "object",
      properties: {
        rowRef: { type: "string", description: "Row ref (1..N)." },
        expectedRunId: {
          type: "string",
          description: "The current run id from orchestrator_status.",
        },
        expectedAttemptId: {
          type: ["string", "null"],
          description: "The row's latest attempt id; null when it recorded no attempt.",
        },
        expectedRevision: {
          type: "integer",
          minimum: 0,
          description: "The ROW revision from orchestrator_status (not the TODO-list revision).",
        },
      },
      required: ["rowRef", "expectedRunId", "expectedAttemptId", "expectedRevision"],
      additionalProperties: false,
    },
    bounded: true,
  },
  {
    name: "orchestrator_skip",
    description:
      "Record an authoritative UNDONE disposition for one row without accepting it. Use `policy_undone` when a public host policy (for example workflow.commitPolicy: never) forbids a required operation, `dependency_blocked` when an explicit/later-discovered prerequisite is unmet, and `unresolved` when the row is genuinely unfinished (including at the round cap). The row is never marked completed and no acceptance receipt is minted. Requires the exact current run id, row revision and (for report/preflight kinds) the latest attempt id from orchestrator_status. It releases a report-ready child first and refuses while a child is working. Declared dependents are then skipped transitively; undeclared/plain-string rows stay eligible, and the run ends as terminal `incomplete` once nothing else can run.",
    parameters: {
      type: "object",
      properties: {
        rowRef: {
          type: "string",
          description: "Row ref (1..N) to close as undone.",
        },
        expectedRunId: {
          type: "string",
          description: "The current run id from orchestrator_status.",
        },
        expectedAttemptId: {
          type: ["string", "null"],
          description:
            "The latest attempt id for the row; null ONLY for a dependency/preflight disposition with no attempt, or an identity-less migrated legacy row.",
        },
        expectedRevision: {
          type: "integer",
          minimum: 0,
          description:
            "The ROW revision from orchestrator_status (not the TODO-list revision). A stale value is refused.",
        },
        kind: {
          type: "string",
          enum: ["policy_undone", "dependency_blocked", "unresolved"],
          description:
            "policy_undone = a public policy forbids required work; dependency_blocked = an unmet prerequisite; unresolved = genuinely unfinished.",
        },
        reason: {
          type: "string",
          description:
            "Concrete reason: the policy/refusal code or unmet prerequisite ref, which required check remains, and what was verified.",
        },
        remainingChecks: {
          type: "array",
          maxItems: 50,
          items: { type: "string" },
          description:
            "Checks that did not run, so the final result names them as not run.",
        },
      },
      required: [
        "rowRef",
        "expectedRunId",
        "expectedAttemptId",
        "expectedRevision",
        "kind",
        "reason",
      ],
      additionalProperties: false,
    },
    bounded: true,
  },
  {
    name: "orchestrator_hold",
    description:
      "Put ONE open row on a durable, nonterminal hold when it is waiting on something it does not control (a parent custody release, a host precondition, or a prerequisite). A hold is not a stop, not a disposition and not a receipt: it creates no attempt, discards no report, spends no round and never marks the row done. Use orchestrator_resume_row to recheck it; never close a waiting row with orchestrator_skip. Requires the exact row revision from orchestrator_status.",
    parameters: {
      type: "object",
      properties: {
        rowRef: { type: "string", description: "Row ref (1..N)." },
        cause: {
          type: "string",
          enum: ["custody", "preflight", "host", "prerequisite"],
          description:
            "custody = another parent tool owns the worktree; prerequisite = a declared earlier row is not accepted; host/preflight = a host precondition must clear.",
        },
        outstanding: {
          type: "array",
          maxItems: 20,
          items: { type: "string" },
          description: "Bounded checks or codes that must clear before the row may run.",
        },
        note: { type: "string", maxLength: 500 },
        expectedRevision: {
          type: "integer",
          minimum: 0,
          description: "The ROW revision from orchestrator_status.",
        },
      },
      required: ["rowRef", "cause", "outstanding", "expectedRevision"],
      additionalProperties: false,
    },
    bounded: true,
  },
  {
    name: "orchestrator_resume_row",
    description:
      "Recheck ONE held row and clear the hold only when the blocker is actually gone: parent custody is released, every declared prerequisite is accepted, or the caller supplies explicit verified evidence for a host/preflight wait. It returns the legal next action, starts no child and spends no round. A still-live or unevidenced blocker stays held.",
    parameters: {
      type: "object",
      properties: {
        rowRef: { type: "string", description: "Row ref (1..N)." },
        expectedHoldId: {
          type: "string",
          description: "The holdId from orchestrator_status; a stale id is refused.",
        },
        expectedRevision: {
          type: "integer",
          minimum: 0,
          description: "The ROW revision from orchestrator_status.",
        },
        evidence: {
          type: "string",
          maxLength: 500,
          description:
            "For host/preflight holds: what you verified. Ignored for custody/prerequisite rechecks.",
        },
      },
      required: ["rowRef", "expectedHoldId", "expectedRevision"],
      additionalProperties: false,
    },
    bounded: true,
  },
  {
    name: "orchestrator_recover",
    description:
      "Parent-only linked recovery for work that was closed by mistake. It appends a new OPEN row (or, for a sealed run, a linked successor run) with a fresh identity, no attempts and the source row's criteria/workspace/contract copied unchanged; the closed row, its report and its disposition are never reopened, relabelled or overwritten. Registration launches nothing and charges no round: the new row earns its acceptance only through a later normal dispatch with fresh evidence. Requires the exact source run/row/attempt/revision from orchestrator_status.",
    parameters: {
      type: "object",
      properties: {
        sourceRunId: { type: "string", description: "The run that holds the closed row." },
        sourceRef: { type: "string", description: "The closed row ref (1..N)." },
        sourceAttemptId: {
          type: ["string", "null"],
          description: "The closed row's latest attempt id, or null when it recorded none.",
        },
        sourceRevision: {
          type: "integer",
          minimum: 0,
          description: "The closed row's current ROW revision.",
        },
        remainingWork: {
          type: "string",
          maxLength: 4000,
          description:
            "The bounded remaining approved work. It may narrow or clarify the scope, never expand it.",
        },
      },
      required: [
        "sourceRunId",
        "sourceRef",
        "sourceAttemptId",
        "sourceRevision",
        "remainingWork",
      ],
      additionalProperties: false,
    },
    bounded: true,
  },
];
