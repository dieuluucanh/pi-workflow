# M04 evidence — root steering as requirement changes

Current host-observed record, 2026-12-17. Brief:
`.pi/plans/2026-12-15-1742-m04-steering.md`.

## What was implemented

| Piece | Where | Behavior |
| --- | --- | --- |
| Classification | `agent/extensions/workflow/director-steering.ts` | `control`, `question`, `goal_edit`, `constraint`, `priority`, `preference`, `ambiguous` |
| Authenticity | same | Only `source: "operator"` can apply; quoted, downstream and tool output are data |
| Injection flag | same | External text containing instructions is flagged and never becomes a requirement |
| Impact assessment | same | Affected completed/active/pending ids, assumptions, knowledge gaps, acceptance and permission changes, immediate fence for restrictions, one focused question only when ambiguous |
| Rapid updates | same | Newest update per target wins; older ones are retained as superseded history |
| Production wiring | `index.ts` (`/director steer`), `director-supervisor.ts` (`goal_revised`) | Authentic requirement changes append a goal revision through the Supervisor; restrictions fence every open row; questions/controls never mutate; ambiguous input asks once |
| Approval limits | `director-project.ts`, `index.ts` | The resolved limits (gate, max milestones, engine, review entitlement) are stored with the approval and restored with the record |

## Commands and results

Run from `agent/extensions/workflow`.

| Command | Result |
| --- | --- |
| `npm run typecheck` | exit 0 |
| `node --experimental-transform-types --test director-steering.test.ts director-project.test.ts` | 14 tests, 14 pass |
| Final combined run (all touched suites, M02-M06) | 228 tests, 228 pass |

## Acceptance

The brief's six cases are each a test: Linux support added mid-build, a cost
restriction (fenced immediately), an ambiguous suggestion (one question, no
mutation), conflicting rapid updates (newest wins, history retained), a
question (no mutation) and external text injection (no requirement taken).

## Remaining gaps

- A goal revision does not automatically produce a roadmap revision: the
  Director requests that separately with `director_revise_roadmap` (M03).
- Live provider steering (authorized: `opencode-go` / `SubQ Savant 1.4 free`,
  unlimited cap) is **NOT RUN**: a live run needs a disposable project and a
  full Director session, which was not exercised here.
