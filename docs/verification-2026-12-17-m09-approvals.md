# M09 evidence — reusable approval templates for ordinary Build and Director

Current host-observed record, 2026-12-17. Brief:
`.pi/plans/2026-12-15-1742-m09-approvals.md`. Architecture: `DIRECTOR.md`.
Harness source revision: `eb6ae66` (recorded at M07).

## What was implemented in this session

| Piece | Where | Behavior |
| --- | --- | --- |
| Template family | `approval-templates.ts` | Seven composable templates: live acceptance, provider/model, isolated environment, candidate identity, rollback, operator identity, exceptional permission. |
| Fact / authorization / participation split | same | Locally discovered values are FACTS; approval effects are separate; what only a human can decide is listed as participation. Nothing discovered becomes authorization. |
| Missing fields and exact blockers | same | Required fields that could not be discovered are listed; an unenforceable spend cap or unknown rollback is a blocker, never a silently advisory approval. |
| Pre-composed package | same (`approvalPackageText`) | Facts, authorization, participation, missing fields, blockers, effect, denial path and the exact reply format. Approve is never first or recommended. |
| Registered pause integration | `index.ts` (`workflow_todo` `pause`) | `template` parameter composes a host-owned request (`A<n>`), opens it in the decision runtime, presents it, and keeps the durable pending record. |
| Restored pending UI | `index.ts` `session_start` | A durable pending decision is re-displayed after reload with its exact reply format; no authorization token survives. |

## Commands and results

Run from `agent/extensions/workflow`.

| Command | Result |
| --- | --- |
| `npm run typecheck` | exit 0 |
| `node --experimental-transform-types --test --test-timeout=120000 approval-templates.test.ts` | 6 tests, 6 pass |
| `node --experimental-transform-types --test --test-timeout=120000 approval-templates.integration.test.ts` | 4 tests, 4 pass |
| `node --experimental-transform-types --test --test-timeout=120000 clarification-presenter.test.ts questionnaire-view.test.ts director-authority.test.ts approval-templates.test.ts approval-templates.integration.test.ts` | 47 tests, 47 pass |

## Acceptance mapping

- **Valid selection launches one supported fake operation after confirmation.**
  `approval-templates.test.ts` drives the real decision runtime: an exact
  approval yields one single-use token; the fake operation consumes it exactly
  once, a replay is refused, and a changed material set forces re-review before
  any launch.
- **Conditional text or conflicting proposal launches none.** Questions,
  conditions, negations and conflicting replies never produce an authorization;
  the paused work stays pending.
- **Reload restores the pending UI without replay.** The reload test boots a new
  real extension instance over the durable records and sees the pending request
  and reply format again with zero provider requests.
- **Negative control.** An unknown template opens no decision; the pause stays a
  plain pause.
- **No secret is requested.** Every template field is non-secret and no label
  names a secret; the unit test asserts this for all seven kinds.

## Remaining gaps

- The extension itself never launches an operation from an approval (by
  design); the "approved fake operation" is the test's, run against the real
  decision-runtime token contract, while the pause/approval/reload half is
  proved through the registered extension boundary.
- Real human-interaction testing (a person driving the terminal overlay) is
  separate from the permission to run it and was not performed.
- Director preauthorization across a whole run (aggregate limits, per-effect
  fresh identity) is the next milestone (M10), not delivered here.
