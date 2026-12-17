# M02 evidence — the product goal and delegated authority

Current host-observed record, 2026-12-17. Brief:
`.pi/plans/2026-12-15-1742-m02-goals.md`.

## What was implemented

| Piece | Where | Behavior |
| --- | --- | --- |
| Versioned project record | `agent/extensions/workflow/director-project.ts` | Immutable goal revision chain (`goal-<revision>-<digest12>`), delegated authority reference, roadmap digest, ordered stable milestone ids and dependencies |
| Goal revision append | same | Idempotent replay of one revision; a conflicting rewrite and a skipped revision are refused; history is never edited in place |
| Roadmap identity | same | Unique ids, known dependency targets, no self-dependency, no cycles, bounded size |
| Stale-draft binding | same + `director-start.ts` | An approval of an older draft cannot start newer bytes, a changed roster or a reordered milestone list |
| Run persistence | `director-run.ts` | `DirectorRun.project` is created once and restored fail-closed: a tampered record is unreadable authority, never "no project" |
| Approval capture | `index.ts` (`enterDirectorRoute`) | The record is minted from the one approved handoff pair (goal excerpt, roadmap digest, roster identity, decision id) before the run exists |

Stable milestone ids come from `milestoneIdentity(text)` (a digest of the
normalized milestone text), so a reorder, split or correction never renames an
outcome in history. Refs (`1`, `2`, …) remain the current roster projection.

## Compatibility

- Older runs have no `project` field. They restore as history with no new
  rights; nothing is inferred from migration.
- A present but unreadable project fails the whole run restore instead of
  falling back to an older goal (the same rule as the authority envelope).
- The legacy engine lane (no roster) keeps its older contract and gets no
  project record.

## Commands and results

Run from `agent/extensions/workflow`.

| Command | Result |
| --- | --- |
| `npm run typecheck` | exit 0 |
| `node --experimental-transform-types --test director-project.test.ts director-run.test.ts director-start.test.ts` | 35 tests, 35 pass |
| `node --experimental-transform-types --test director-authoring.test.ts handoff-routing.test.ts handoff-config.test.ts director-authority.test.ts` | 70 tests, 70 pass |

## Acceptance

The acceptance case ("a normal approval starts once in the same Director
session with no execution chooser; approval of an older draft cannot start a
newer one") is proved at the run/start boundary by
`director-start.test.ts: a project-bound start refuses a stale draft, roster or
milestone order`, and at the record boundary by
`director-project.test.ts: an approval of an older draft cannot start a newer
one`. The single-start property is the existing handoff route (one decision,
one `createDirectorRun`, one `roster_bound` transition), unchanged by this
milestone.

## Remaining gaps

- The questionnaire's structured fields (users, journeys, exclusions,
  priorities, budgets, unresolved decisions) are not yet projected into the
  goal revision: revision 1 records the approved roadmap text. Steering (M04)
  is the intended structured edit path.
- Dependency references default to `{}` at approval because the handoff pair
  carries no dependency metadata; M03 owns dependency edits.
- Live human approval was not exercised in this sandbox; the route is covered
  by the hosted fixtures only.
