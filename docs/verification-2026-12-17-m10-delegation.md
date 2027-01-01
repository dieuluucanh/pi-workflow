# M10 evidence — session-wide preauthorization and decision routing

Record, 2026-12-18. Brief:
`.pi/plans/2026-12-15-1742-m10-delegation.md`. Architecture: `DIRECTOR.md`.
Harness source revision: `eb6ae66` (recorded at M07).

## What was delivered in this session

| Piece | Where | Behavior |
| --- | --- | --- |
| Durable delegation record | `director-delegation.ts` | Versioned record with principal, run, goal digest, operation classes and limits, restrictions, absolute expiry, revocation, branch scope and a material digest. |
| Creation validation | same | Missing principal/run/goal, a past expiry, an empty or duplicate operation set and negative limits are refused. |
| Narrowing only | same | Limits can be lowered, operations removed and restrictions added; widening a limit or extending expiry is refused, and narrowing cannot empty the grant. |
| Operation assessment | same | Revocation, expiry, branch mismatch, record tampering, an undelegated operation, any restriction, an exhausted count/cost or an unknown cost under a hard cap all refuse. |
| Single-use dispatch | same (`createDelegationDispatcher`) | Each permitted effect reserves a fresh id; commit is exactly once; an uncertain launch must be reconciled before any retry; a replay or unknown id is refused. |
| Durable budget | same | Reserved/spent/count are persisted; a reload keeps spent budget and drops in-flight ids, so nothing replays and no cap resets. |
| Fail-closed restore | same (`restoreDelegationState`) | A future version, an incomplete record or a digest mismatch is unreadable authority, never a default grant. |
| Approval capture | `index.ts` (Director handoff route) | The one roadmap approval creates a delegation bound to the run and goal digest, with an absolute 7-day expiry and the approved milestone cap on child dispatch. |
| Durable slot | `index.ts` (`persistState`, `session_start`, `session_tree`) | The delegation and its aggregate budget persist in the `workflow` entry; a present but unreadable record refuses delegated operations instead of defaulting to none. |
| Director gate | `index.ts` (`director_approve` port) | Before a child dispatch the operation is assessed and a single-use dispatch reserved; success commits `launched`, failure commits `failed`; the budget is persisted. Absent delegation keeps the ordinary path unchanged. |
| Session-scope templates | `director-session-templates.ts`, `handoff-view.ts`, `index.ts` | Eight bounded scopes (environment, workspace, provider/model, aggregate limits, verification, research egress, corrective work, exclusions) rendered in the SAME roadmap approval; each is a host fact, an explicit human authorization, or an honest unknown/not-granted value. Research egress is always separate from the roadmap approval. |
| Steering narrows or revokes | `index.ts` (`steerOrReviseRoot`) | A restrictive steering change adds a restriction to the live delegation immediately; a material goal edit revokes it so the delta needs a new specific answer; an internal roadmap amendment that leaves the goal unchanged keeps it. |

## Commands and results

Run from `agent/extensions/workflow`.

| Command | Result |
| --- | --- |
| `npm run typecheck` | exit 0 |
| `node --experimental-transform-types --test --test-timeout=60000 director-delegation.test.ts` | 10 tests, 10 pass |
| `node --experimental-transform-types --test --test-timeout=180000 director-nested-custody.integration.test.ts` | 33 tests, 33 pass |
| `node --experimental-transform-types --test --test-timeout=120000 director-decide.test.ts director-authority.test.ts questionnaire-planner.test.ts` | all pass |
| `node --experimental-transform-types --test --test-timeout=120000 director-session-templates.test.ts handoff-view.test.ts director-delegation.test.ts director-steering.test.ts` | 40 tests, 40 pass |
| Director regression batch, 12 files (nested custody, run, project, start, authority, decide, planner questionnaire, compat, lineage, two-row trace, nested recovery, approval templates) | 108 tests, 108 pass |

## Acceptance mapping

- **Routine work without another human prompt / additional privileges need a new answer.**
  The assessment refuses anything outside the delegated operation classes, and
  restrictions always win over a grant.
- **No effect runs twice.** Dispatch identities are single-use; a reload makes
  old ids unknown; an uncertain launch requires reconciliation.
- **Two milestones share permissions / overlapping requests / exhausted limits.**
  Covered by the aggregate-limit, overlap and exhaustion tests.
- **Production boundary.** `director-nested-custody.integration.test.ts` drives
  the real extension: an operation outside the captured delegation is refused
  with `operation-not-delegated` and creates no child (negative control), and a
  covered dispatch is charged exactly once and persisted.

## Remaining gaps

- There is no separate pre-roadmap research permission mechanism yet: the
  template reports research egress as not granted and separately bounded
  (retrieval is off until it is qualified in a later milestone).
- Branch-change staleness relies on the ordinary restore rule (a branch
  without the delegation entry has none) rather than an explicit branch id in
  the record; the material digest refuses a tampered record.
- The Supervisor decision table already routes answers to Director and keeps
  `human_gate` operator-only; it is covered by its existing suite rather than
  re-proved against the delegation record.
- Real human-interaction testing of the approval overlay was not performed.
