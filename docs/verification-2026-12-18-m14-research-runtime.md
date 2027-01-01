# M14 evidence — research lifecycle through Supervisor-style coordination

Record, 2026-12-18. Brief: `.pi/plans/2026-12-15-1742-m14-research-runtime.md`.
Architecture: `DIRECTOR.md`. Harness source revision: `eb6ae66` (M07).

## What was implemented in this session

| Piece | Where | Behavior |
| --- | --- | --- |
| Typed research operation | `research-runtime.ts` | One versioned record with kind (authoring/execution), phase, bounded question, bound identity (M12), dependency (question/row/milestone), root owner, generation, budget, timestamps, receipt, result, failure and a safe return action. |
| Single-owner admission | same | A second request while one is queued/running is refused; admission is required before a job runs and happens once. |
| Durable admission before launch | same | Every transition is appended to `workflow-research-operation` before the job can run; nothing is launched from memory only. |
| One receipt, one wake | same | Settlement stores exactly one receipt with a report digest and wake id; a duplicate callback is refused; the wake is delivered once through the injected decision path.
| Pause / abort / revoke | same | A paused receipt is delivered once on resume; abort and revocation cancel queued/running jobs, refuse late settlements and never restart.
| Custody-aware queueing | same | A request waits while another owner holds custody; a pause alone does not release it; only a verified release admits it.
| Reload safety | same (`restore`) | Restores only the current generation's records; a live job becomes an interrupted failure with no wake; stale callbacks are refused.
| Status surface | same (`describe`) | Phase, budget, dependency and the legal next action only.
| Director entry point | `director-tools.ts`, `director-tool-runtime.ts`, `index.ts` | The `director_research` tool validates a bounded request and routes it to the research runtime: one live owner, durable admission, hosted launch, then one receipt and wake.
| Launch binding | `index.ts` | Admission is followed by the isolated Researcher leaf (or an injected launcher); the typed report from `research_report` (or the final assistant text) settles the operation. Nothing is relaunched on reload.
| Wake delivery | `index.ts` (`wakeDirectorWithDecision`) | The single semantic wake enters the ordinary Director decision path; a paused/fenced run keeps the receipt undelivered until resume.
| Status line | `index.ts` (`director_status`) | Reports the research phase, milestone dependency and legal next action.

Research cannot produce a `plan_ready`, `run_end`, execution TODO completion or
milestone acceptance: the runtime has no such output, and the durable entry
type is research-only.

## Commands and results

Run from `agent/extensions/workflow`.

| Command | Result |
| --- | --- |
| `npm run typecheck` | exit 0 |
| `node --experimental-transform-types --test --test-timeout=60000 research-runtime.test.ts` | 7 tests, 7 pass |
| `node --experimental-transform-types --test director-supervisor-runtime.test.ts director-wake-fence.test.ts director-nested-custody.integration.test.ts research-runtime.test.ts research-evidence.test.ts researcher-leaf.test.ts` | 77 tests, 77 pass |

## Acceptance mapping

- **One live owner.** A second enqueue is refused while one job is live.
- **One current wake.** Exactly one wake per settlement; duplicates, paused
  delivery and resume are covered.
- **Reversible handoff.** Custody queueing keeps a safe return action and admits
  only on verified release.
- **No ghost session after reload.** A restored live job becomes an explicit
  interrupted failure; nothing restarts.
- **Script authoring and execution research.** Covered at the runtime level with
  both kinds; a parked Planner question is represented by the custody test.
- **Production boundary.** `director-nested-custody.integration.test.ts` calls the
  registered `director_research` tool on a real Director run: the first request
  is admitted and launched, a second is refused while one owner is live, the
  settlement produces exactly one `workflow-director-decision` wake and durable
  admission/receipt entries.

## Commands and results (final)

| Command | Result |
| --- | --- |
| `npm run typecheck` | exit 0 |
| `node --experimental-transform-types --test research-runtime.test.ts` | 7 pass |
| `node --experimental-transform-types --test director-nested-custody.integration.test.ts` | 34 pass |
| `node --experimental-transform-types --test director-supervisor-runtime.test.ts director-wake-fence.test.ts director-nested-custody.integration.test.ts research-runtime.test.ts research-evidence.test.ts researcher-leaf.test.ts` | 78 pass |

## Remaining gaps

- The hosted leaf launch is exercised through an injected launcher in tests; a
  live SDK brainstorm session with a real provider was not run (no live
  provider use).
- Research egress stays unavailable without an approved transport
  (M13 policy).
- A cancelled or interrupted research job has no explicit retry verb yet; the
  operator can file a new request.
