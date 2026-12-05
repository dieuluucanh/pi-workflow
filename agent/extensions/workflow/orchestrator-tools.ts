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

export const TOOLS_SCHEMA_VERSION = 9 as const;
export const MAX_RECEIPT_TEXT = 1_000;
export const MAX_STATUS_ROWS = 100;
export const MAX_STEPS = 200;

// ── Tool descriptors ─────────────────────────────────────────────────

export const ORCHESTRATOR_TOOL_NAMES = [
  "orchestrator_start",
  "orchestrator_dispatch",
  "orchestrator_continue",
  "orchestrator_status",
  "orchestrator_retry",
  "orchestrator_abort",
  "orchestrator_accept",
  "orchestrator_git_handoff",
  "orchestrator_git_recovery",
  "orchestrator_skip",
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
                  requiredGit: {
                    type: "object",
                    description:
                      "Declares that this row's approved outcome is a real Git artifact (for example an exact integration merge) that the PARENT must prepare and finalize. Ordinary rows omit it.",
                    properties: {
                      branch: {
                        type: "string",
                        description: "Target branch the artifact must land on.",
                      },
                      firstParent: {
                        type: "string",
                        description: "Expected first-parent commit (the current HEAD).",
                      },
                      source: {
                        type: "string",
                        description: "Commit to merge in as the second parent.",
                      },
                    },
                    required: ["branch", "firstParent", "source"],
                    additionalProperties: false,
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
    name: "orchestrator_git_handoff",
    description:
      "Parent-only custody and Git-artifact handoff. `action: \"release\"` releases a report-ready child (no work round; report/TODO/evidence preserved) so the parent can act on the worktree. `action: \"prepare\"` starts an approved required merge from an idle, clean, unprepared required-Git row; it refuses a retained child (release it first) and never runs Git inline. `action: \"finalize\"` consumes a verified_pending_git checkpoint: it stages only reviewed resolutions and must prove the exact two-parent commit before the row can complete. The child never commits.",
    parameters: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["release", "prepare", "finalize"],
          description: "Which parent-owned handoff step to run.",
        },
        rowRef: { type: "string", description: "Row ref (1..N)." },
        expectedRunId: {
          type: "string",
          description: "The current run id from orchestrator_status.",
        },
        expectedAttemptId: {
          type: ["string", "null"],
          description:
            "The latest attempt id for release/finalize; null only for prepare on an unprepared required-Git row with no attempt.",
        },
        expectedRevision: {
          type: "integer",
          minimum: 0,
          description:
            "The ROW revision from orchestrator_status (not the TODO-list revision).",
        },
        evidenceSummary: {
          type: "string",
          description:
            "For finalize: what you actually reviewed before completing the row.",
        },
      },
      required: ["action", "rowRef"],
      additionalProperties: false,
    },
    bounded: true,
  },
  {
    name: "orchestrator_git_recovery",
    description:
      "Parent-only recovery for a merge that a TERMINAL Orchestrator run left open. The run is never reopened, no row is accepted, no work round is charged and no later row is dispatched. `action: \"preview\"` is read-only and returns the exact branch/parents/tree/paths it would commit. `action: \"adopt\"` requires the preview token and a real host user decision, then records a recovery entry bound to the sealed run/row/attempt/revision and the exact repository. `action: \"finalize\"` re-verifies that exact candidate, asks once under `ask`, commits only the reviewed paths, proves the two-parent commit and records a Git receipt. Ordinary required merges of an active run use orchestrator_git_handoff instead.",
    parameters: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["preview", "adopt", "finalize"],
          description: "Which recovery step to run.",
        },
        runId: {
          type: "string",
          description: "The terminal run id from orchestrator_status.",
        },
        rowRef: { type: "string", description: "Row ref (1..N) that owns the merge." },
        attemptId: {
          type: ["string", "null"],
          description:
            "The sealed attempt id for the row; null only when the row never recorded an attempt.",
        },
        revision: {
          type: "integer",
          minimum: 0,
          description: "The sealed ROW revision from orchestrator_status (not the TODO-list revision).",
        },
        branch: {
          type: "string",
          description: "The exact target branch the merge must land on.",
        },
        firstParent: {
          type: "string",
          description: "The exact first-parent commit (the branch HEAD when the merge was opened).",
        },
        source: {
          type: "string",
          description: "The exact commit that must be the second parent.",
        },
        previewToken: {
          type: "string",
          description:
            "For adopt: the token returned by preview. It proves the same identity and candidate are still current.",
        },
        evidenceSummary: {
          type: "string",
          description:
            "For finalize: what you actually reviewed. It is recorded as provenance, never as proof.",
        },
      },
      required: ["action", "runId", "rowRef", "attemptId", "revision"],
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
];
