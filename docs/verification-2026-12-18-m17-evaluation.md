# M17 evidence — integrated outcomes and corrective work

Record, 2026-12-18. Brief: `.pi/plans/2026-12-15-1742-m17-evaluation.md`.
Architecture: `DIRECTOR.md`. Harness source revision: `eb6ae66` (M07).

## What was implemented in this session

| Piece | Where | Behavior |
| --- | --- | --- |
| Explicit evaluation state | `project-evaluation.ts` | Criteria are mapped to evidence on the integrated candidate with separate verified, failed, unknown, unsupported and waived outcomes plus a summary and a gap list. |
| Proof-like evidence only | same | A skipped milestone, a research report or a helper-only pass can never establish a criterion; machine-check criteria need integrated or row evidence; only review-style criteria accept Director judgment. |
| Candidate binding | same | Evidence is bound to project revision, workspace and candidate digest; evidence from another candidate is stale and yields unknown. |
| Waivers | same | A waiver without a recorded reason and author is not a waiver (it falls back to unknown). |
| Corrective work | same (`planCorrectiveWork`) | A confirmed gap becomes one bounded corrective milestone; recurring findings deduplicate, a recovery budget stops repeats, and A/B oscillation stops with an explanation. The product is never expanded silently. |
| Integrated journey | same (`evaluateJourney`) | Separate green frontend and backend checks with a failing integrated login are a fail; no integrated check is a fail. |
| Delivery report | same | Reports verified and failed/unknown counts separately and never claims delivery while gaps remain. |
| Future AppPilot contract | same | A documented future feedback contract only (no User runtime, no desktop access, no authority). |
| Director run evaluation | `index.ts` (`director_status`) | A terminal Director run is evaluated from its real rows: an accepted milestone is integrated evidence, a skipped milestone is never proof, a failed/interrupted row is a failure. The status shows the delivery report. |

## Commands and results

Run from `agent/extensions/workflow`.

| Command | Result |
| --- | --- |
| `npm run typecheck` | exit 0 |
| `node --experimental-transform-types --test --test-timeout=60000 project-evaluation.test.ts` | 6 tests, 6 pass |
| `node --experimental-transform-types --test --test-timeout=180000 director-nested-custody.integration.test.ts project-evaluation.test.ts` | 43 tests, 43 pass |

## Acceptance mapping

- **All-green local rows cannot mask integrated failure.** The journey test
  keeps a failing integrated login a fail despite green components, and the
  evaluation refuses component-only evidence for machine criteria.
- **A resolved gap produces an evidence-backed delivery report.** The report
  lists outcomes and gaps with their evidence and only claims delivery when
  the evaluation is complete.
- **Repeated unresolved findings stop visibly.** The budget and oscillation
  paths return `stop` with a reason instead of another milestone.
- **Production boundary.** `director_status` for a terminal run prints the
  report from the real run: a skipped milestone yields "Delivery is NOT
  established"; an accepted run yields "Delivery is supported by current
  integrated evidence".
- **Negative control.** Without the skip/helper/research exclusion the skipped
  run would evaluate as delivered and the test would fail.

## Remaining gaps

- The evaluation is shown on status; it is not yet a durable Supervisor
  transition that gates the run's final phase.
- Corrective milestones are planned by the pure planner; automatic insertion
  into the roadmap log is still the Director's existing
  `director_revise_roadmap` decision.
- The frontend/backend/login journey is a deterministic fixture, not a live
  browser journey; a real AppPilot User runtime remains future scope.
