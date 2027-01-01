# M11 evidence — project knowledge across milestone boundaries

Record, 2026-12-18. Brief: `.pi/plans/2026-12-15-1742-m11-memory.md`.
Architecture: `DIRECTOR.md`. Harness source revision: `eb6ae66` (M07).

## What was implemented in this session

| Piece | Where | Behavior |
| --- | --- | --- |
| Durable memory record | `director-memory.ts` | Versioned project-scoped facts of seven kinds, each with provenance, applicability, revision, timestamp and an optional supersession link, plus invalidation reason. |
| Current-fact rule | same | A fact governs only when it is neither invalidated nor superseded by a live fact; history is always kept. |
| Idempotent recording | same | An identical current fact is a no-op; a supersession must target a current fact; secret-like text is refused. |
| Scope invalidation | same | A goal, SDK, workspace, plan or evidence change invalidates only the facts recorded against the matching previous value; unrelated milestone/workspace facts survive. |
| Role-specific briefs | same (`buildMemoryBrief`) | Bounded briefs grouped by kind in a role order, with provenance and revision, and an explicit "no established facts" message that distinguishes missing information from a decision. |
| Fail-closed restore | same (`restoreMemoryRecord`) | A future version, malformed fact or persisted secret is unreadable memory, never partial authority. |
| Runtime wiring | `index.ts` | The record persists in the `workflow` entry and restores on `session_start`/`session_tree`; the roadmap approval records the approved decision, constraint and workspace facts; a steering goal revision invalidates the old goal-scoped claims and records the new requirement. |
| Role briefs | `director-child-controller.ts`, `orchestrator-child-contract.ts`, `review-runtime.ts`, `index.ts` | Planner, Orchestrator and Reviewer paths carry the current applicable brief; each kickoff/prompt renders it as its own bounded section. |

## Commands and results

Run from `agent/extensions/workflow`.

| Command | Result |
| --- | --- |
| `npm run typecheck` | exit 0 |
| `node --experimental-transform-types --test --test-timeout=60000 director-memory.test.ts` | 7 tests, 7 pass |
| `node --experimental-transform-types --test --test-timeout=120000 director-memory-brief.integration.test.ts` | 3 tests, 3 pass |
| `node --experimental-transform-types --test director-prompt.test.ts director-protocol.test.ts planner-child.test.ts director-memory.test.ts director-memory-brief.integration.test.ts director-nested-custody.integration.test.ts` | 57 tests, 57 pass |

## Acceptance mapping

- **A fresh Planner can explain its applicable constraints and evidence
  sources after reload.** Facts persist in the workflow entry with provenance
  and restore fail-closed; the dispatched kickoff contains the current brief.
- **Stale, superseded and foreign facts cannot govern current work.** The
  integration test proves that a superseded decision, an invalidated SDK
  constraint and a sibling milestone's outcome are absent from the brief while
  current facts remain.
- **Three dependent milestones with a changed SDK constraint.** The brief is
  bounded for milestones 1-3; after the SDK change the old claim is invalidated
  and only the new constraint appears.
- **Negative control.** Without a memory brief the kickoff has no memory
  section, so a disconnected brief would fail the positive test.
- **Planner asks Director about conflicts.** The empty-brief text directs the
  Planner to ask the Director instead of inventing a decision, and the child
  protocol already routes Planner questions to the Director.

## Remaining gaps

- Compaction restore relies on the ordinary branch restore (the newest workflow
  entry); there is no explicit compaction hook beyond that.
- Evidence-locator links are provenance strings, not clickable references.
- No live provider or real human session was used.
