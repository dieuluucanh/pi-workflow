# M03 evidence — versioned roadmap changes and corrective milestones

Current host-observed record, 2026-12-17. Brief:
`.pi/plans/2026-12-15-1742-m03-roadmap.md`.

## What was implemented

| Piece | Where | Behavior |
| --- | --- | --- |
| Append-only revision log | `agent/extensions/workflow/director-roadmap.ts` | Each revision links the previous effective digest, goal digest, actor, cause, evidence, affected ids and effective order; the approved roster identity stays separate and immutable |
| Operations | same | `add`, `split`, `combine`, `reorder`, `replace`, `retire` with dependency checks, unique stable ids, cycle refusal, budget bounds, retire/replace history |
| Idempotent ids | same | `roadmap-<revision>-<digest12>`; a replay is a no-op and a different body at the same revision is a conflict |
| Base validation | same | An obsolete base revision and a revision gap are refused |
| Serialized application | `director-supervisor.ts` | New typed `roadmap_revised` transition: base check, replay protection, accepted/skipped rows byte-identical, duplicate ref/id refusal |
| Persistence | `director-run.ts` | `roadmapLog` and row `milestoneId` restore fail-closed and survive reload |
| Projection | `director-roadmap.ts` | Corrective specs become rows with fresh refs; accepted rows are never touched; retired open rows close truthfully |
| Model-facing caller | `director-tools.ts`, `director-tool-runtime.ts`, `index.ts` | `director_revise_roadmap` validates operations, locks accepted/live rows, projects rows, applies the Supervisor transition and reschedules progression |
| Revision fence | `director-supervisor.ts` | A revision is refused while an operation or decision is outstanding (safe boundary) |

## Commands and results

Run from `agent/extensions/workflow`.

| Command | Result |
| --- | --- |
| `npm run typecheck` | exit 0 |
| `node --experimental-transform-types --test director-roadmap.test.ts director-run.test.ts director-supervisor.test.ts director-supervisor-runtime.test.ts` | 70 tests, 70 pass |

## Acceptance

`director-roadmap.test.ts: an integration failure adds repair and recheck
milestones` proves repair and recheck specs are appended with dependencies;
`the Supervisor applies a roadmap revision once and never rewrites an accepted
row` proves replay protection and that past evidence stays inspectable;
`restore is fail-closed and round-trips` proves the log survives reload.

## Remaining gaps

- A live end-to-end Director run (a real integration failure adding repair and
  recheck milestones) was not exercised in this sandbox; the behavior is
  proved at the module, reducer and tool-routing boundaries.
- The revision fence is a quiescence refusal: a revision waits for the current
  operation/decision to settle instead of invalidating an in-flight prompt.
