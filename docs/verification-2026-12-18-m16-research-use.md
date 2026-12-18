# M16 evidence — research during authoring, recovery and evaluation

Record, 2026-12-18. Brief: `.pi/plans/2026-12-15-1742-m16-research-use.md`.
Architecture: `DIRECTOR.md`. Harness source revision: `eb6ae66` (M07).

## What was implemented in this session

| Piece | Where | Behavior |
| --- | --- | --- |
| External-uncertainty detection | `research-return.ts` | Material external uncertainty (latest/version/docs/API/SDK/URL/benchmark/upstream...) is recognized so research can happen BEFORE an avoidable question is asked. A local rename never matches.
| One legal return action | same (`chooseResearchReturnAction`) | After research, exactly one action is chosen by precedence: answer the parked question, revise and re-review the plan, repair the same attempt through native admission, or add a corrective milestone. It carries the basis (goal revision, plan hash, row status).
| Return-action revalidation | same (`revalidateResearchReturnAction`) | A changed goal, an obsolete plan or a row that already settled voids the pending action (`goal-changed`, `plan-obsolete`, `row-settled`); it is never replayed.
| Bounded findings for children | same (`formatResearchFindings`) | Only the typed report fields (question, claims with evidence, confidence, alternatives, unresolved, sources) are formatted as untrusted evidence with an explicit verify-locally line - never raw retrieved text.
| Runtime integration | `index.ts` | A settled research report proposes and revalidates the return action, names it in the single decision wake, and records the findings as a project-memory receipt so the next Planner/Reviewer brief carries them. A goal revision voids a pending action with a visible notice. A new research request reports any pending return action.

## Commands and results

Run from `agent/extensions/workflow`.

| Command | Result |
| --- | --- |
| `npm run typecheck` | exit 0 |
| `node --experimental-transform-types --test --test-timeout=60000 research-return.test.ts` | 4 tests, 4 pass |
| `node --experimental-transform-types --test research-runtime.test.ts director-nested-custody.integration.test.ts` | 43 tests, 43 pass |
| `node --experimental-transform-types --test director-authoring.test.ts director-review.test.ts director-recovery-admission.test.ts research-return.test.ts research-quality.test.ts research-runtime.test.ts research-evidence.test.ts researcher-leaf.test.ts director-memory.test.ts director-memory-brief.integration.test.ts director-nested-custody.integration.test.ts` | 121 tests, 121 pass |

## Acceptance mapping

- **Research changes a real decision and the native loop still proves the
  result.** A settled report yields the one legal return action named in the
  wake; the row is unchanged (`plan_ready` stays `plan_ready`) so research never
  triggers a premature plan review, and the action still routes through the
  ordinary approval/repair path.
- **Disabled or unavailable research has a useful fallback.** Without a
  transport the researcher stays local-only; without a model or budget the
  request fails with an exact reason instead of silently calling out.
- **No unauthorized traffic.** A local fixture fault enqueues no research
  operation at all (negative control); retrieval itself remains gated by the
  approved-host policy from M13.
- **Stale findings after restart.** A restored reported receipt is never
  delivered again, and a return action whose basis changed is voided rather
  than replayed.

## Remaining gaps

- The documented upstream limitation exercise (Builder failure → research →
  Director replan → reviewed repair → fresh verification) is represented by the
  return-action and row-unchanged tests, not by one fully scripted end-to-end
  journey.
- Automatic research during authoring is a capability (the detection and the
  `director_research` tool), not an automatic trigger: the Director decides.
- No live provider or network retrieval was used.
