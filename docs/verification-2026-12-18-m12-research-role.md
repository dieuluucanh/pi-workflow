# M12 evidence — isolated read-only Researcher leaf

Record, 2026-12-18. Brief: `.pi/plans/2026-12-15-1742-m12-research-role.md`.
Architecture: `DIRECTOR.md`. Harness source revision: `eb6ae66` (M07).

## What was implemented in this session

| Piece | Where | Behavior |
| --- | --- | --- |
| Internal Researcher role profile | `researcher-leaf.ts` | Validated profile with depth 1, an exact tool allowlist, thinking level and policy **off by default**. It is not a user mode and adds no command. |
| Isolated leaf factory | same (`createResearcherLeaf`) | Uses the shared `createIsolatedSession` path: in-memory managers, explicit system prompt and context only, no ambient extensions/skills/templates/themes/context files, exact active-tool assertion. |
| Minimal context | same | Only the bounded identity line, the bounded question and at most eight caller-supplied, policy-filtered context blocks. |
| Read-only tools | same (`research_read`, `research_report`) | Reads go through the read/folder policy; a report must be a typed, evidenced document. No edit/write/bash/explore/questionnaire/workflow_todo/tool is enabled. |
| Request identity | same (`createResearcherIdentity`) | Pre-run requests bind root session + draft generation (with a stale-generation refusal); execution requests bind run, goal revision, milestone, dependency ids and attempt. |
| Tree projection | same (`researcherTreeNode`), `worktree-model.ts` | The Researcher is a recognized worktree role with no child roles; the leaf projects as a validated depth-one node under the Director root with a bounded display identity and no root authority. |
| Typed reporting | same (`parseResearcherReport`) | Question, evidenced findings with confidence, alternatives, uncertainties and citations; an unsourced claim, a missing question or secret-like text is refused. |

## Commands and results

Run from `agent/extensions/workflow`.

| Command | Result |
| --- | --- |
| `npm run typecheck` | exit 0 |
| `node --experimental-transform-types --test --test-timeout=120000 researcher-leaf.test.ts` | 7 tests, 7 pass |
| `node --experimental-transform-types --test isolated-session.test.ts session-lineage.test.ts worktree-model.test.ts researcher-leaf.test.ts director-memory.test.ts director-memory-brief.integration.test.ts director-nested-custody.integration.test.ts` | 95 tests, 95 pass |

## Acceptance mapping

- **The real factory creates a visible restricted leaf and refuses
  unauthorized tools.** The test drives `createResearcherLeaf` through the
  shared factory double and asserts the exact allowlist and custom tools; a
  tool injected by an ambient extension (`bash`) makes creation fail.
- **Ordinary role profiles load unchanged.** The existing role/session suites
  pass; the Researcher profile is internal and never enters `roles.json` or the
  user mode cycle.
- **Disabled startup is free of network work.** With policy off, `loadSdk` is
  never called: no session, no provider, no network.
- **Invalid model configuration / stale lineage / read-policy refusal.** Each is
  a typed refusal covered by a test.
- **Negative control.** The ambient-extra-tool case fails if the exact-tool
  assertion is disconnected, and the disabled case fails if the policy gate is
  bypassed.

## Remaining gaps

- Lifecycle admission through the Supervisor adapter is deferred: creation is
  a direct isolated-session call, not yet a Supervisor-owned operation, and no
  Director tool yet dispatches the leaf.
- Research tools are empty until retrieval is qualified (M13); no live
  research egress exists.
- No live provider or real terminal session was used.
