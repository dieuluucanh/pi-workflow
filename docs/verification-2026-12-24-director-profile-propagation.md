# Verification — Director tree selection propagation (2026-12-24 UTC)

Plan: `.pi/plans/2026-12-24-0134-director-profile-propagation.md`

## Implemented contract

- One bounded, immutable `DirectorSelectionSnapshot` per root (`director-selection.ts`): profile (including explicit `none`), effective provider/model/thinking per role, optional routing/thinking override, monotonic revision. Same resolver for launch, preview, live change and recovery; effective thinking participates in equality.
- The snapshot is persisted in the root `workflow` entry and carried to children as a `workflow-director-selection` custom entry (latest valid read; v1 lineage/older sessions remain readable via their launch model/profile fallback).
- `director-nested-run-port.ts` gained an owner-mediated `select(selection)` control with lease/lifecycle validation before and after awaits, root identity check and stale-revision refusal. Existing pause/resume/cleanup/topology controls are preserved.
- Live owners switch in place: the retained Orchestrator switches its own session and pushes its selection to the nested Builder through its controller plus the Builder extension lease; the Planner switches its own session and its Reviewer through the review runtime. Waiting coordinators are eligible, settling children are left for their successor, and no session is aborted/restarted or re-prompted by switching alone.
- Operator entry points route through the same root reconciliation: profile activation/`none`, active-profile edit/rename/delete/retarget, `/role set`, `/role use X`/auto, explicit `/model`/cycle and explicit thinking selection. Suppressed/internal/restore SDK events and child events are ignored for selection. Rapid changes are serialized by a single chain; the latest revision is read at each round.
- Fresh Planner/Orchestrator admission resolves the role's own launch model from the selection (not `owner.model`); Builder lineage carries the inherited profile and selection entry. Warm/general/subtree resume reconciles before resuming; `sameExhaustedModelRefusal` compares the failing role's effective route so a Director-only change cannot clear an unchanged worker route.
- One consolidated root notice plus per-owner `workflow-model-switch` entries with `outcome`, `revision`, `ownerRole`, optional `ownerSessionId`, `requested` and `applied`; the Desktop renderer accepts the extended payload compatibly. Refusals name the affected session and retained route; the desired selection stays stored for reconciliation.

## Evidence in this checkout

| Command | Result |
| --- | --- |
| `node --experimental-transform-types --test director-selection.test.ts` | **9 pass, 0 fail** |
| `node --experimental-transform-types --test --test-name-pattern "root profile switch reaches an active nested Builder" director-nested-custody.integration.test.ts` | **1 pass, 0 fail** (synthetic profiles A → B while Orchestrator waits and Builder is active; same session ids, Orchestrator `qwen4`/`xhigh`, Builder `qwen4`/`high`, no extra prompts from switching, audit entries carry outcome/revision, next Orchestrator request uses B) |
| `node --experimental-transform-types --test --test-name-pattern "refused nested-owner resume" director-nested-custody.integration.test.ts` | **1 pass, 0 fail** |
| `node --experimental-transform-types --test director-nested-custody.integration.test.ts` | **60 pass, 0 fail** |
| `node --experimental-transform-types --test profile-live-switch.test.ts profiles.test.ts roles.test.ts model-default.test.ts default-mode-model.test.ts in-process-child.test.ts orchestrator-child-controller.test.ts review-runtime.test.ts review-ui.test.ts` | **253 pass, 0 fail** |
| `node --experimental-transform-types --test director-recovery.test.ts director-supervisor.test.ts director-supervisor-runtime.test.ts director-wake-fence.test.ts orchestrator-continuity.integration.test.ts session-lineage.test.ts` | **62 pass, 0 fail** |
| `node --experimental-transform-types --test director-selection.test.ts director-nested-run-port.test.ts director-nested-custody.sdk.test.ts director-resume.test.ts director-tree-control.test.ts` | **64 pass, 0 fail** |
| `npm run typecheck` (workflow package) | exit 0 |
| `npm test` (workflow package) | **3470 tests, 3470 pass, 0 fail** |
| `npm run check:policy` (isolated HOME + `PI_CODING_AGENT_DIR` temp agent dir with empty settings.json) | **104/104 checks passed** |
| `npm run check:read-policy` | all read/folder policy checks passed |
| `node scripts/verify-packages.mjs --pack-only --packages workflow` | **1/1 package passed (193 files packed)** |
| `git diff --check` / `git diff --cached --check` | clean (only pre-existing LF/CRLF warnings) |

## Known limitations / NOT RUN

- No live Terminal/preview provider run was performed; the nested evidence is deterministic real-factory/SDK-double integration plus pure unit tests. The installed-loader duplicate-module path is covered by the existing lease design and unit tests, not re-run against a live installed package.
- Planner → Reviewer live switch on a real isolated reviewer session relies on the existing `review-runtime.switchModel` path and unit tests; this handoff added no separate real-provider reviewer run.
- External paid-provider request-level testing was not run (not authorized here).
