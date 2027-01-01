# Verification — Director pause/resume with nested Orchestrator work (2026-12-19)

Plan: `.pi/plans/2026-12-19-0123-director-pause-resume.md`

## Incident fixed

Incident session `01a289b4-bc0d-719f-b9d1-4a81dc7fbc86` paused a Director root
while milestone 4 was running through a retained Orchestrator with accepted
rows 1-8 and later active/paused work. `/director resume` refused with a false
`registered wake` / `owed receipt` blocker because:

1. `pendingWake` was derived from the long-lived continuity object's existence,
   not from an active pending decision;
2. `owesReceipt` counted accepted rows as unclosed because accepted rows never
   set `disposition`;
3. the retained Orchestrator's own automatic-wake owner was not suspended or
   re-armed through the owner-control seam;
4. a `pausePending` Builder was treated as settled;
5. a waiting Orchestrator was resumed with `markResumed()` (new turn token) and
   a redundant continuation prompt.

## Changes implemented

- `director-nested-run-port.ts`: exported pure `projectNestedRunState(input)`;
  `pendingWake` uses the active continuity-pending boolean, `owesReceipt`
  counts only reported (not accepted/disposed) rows, and `pendingWork` keeps
  live/retained/active-wake work truthful. Interface docs updated.
- `index.ts`: `nestedRunStateSnapshot()` is a thin sampler over the pure
  projection; the Orchestrator publishes its own lease control
  (`publishNestedRunControl`) and the Director claims it
  (`claimNestedRunControl`) during tree pause/resume; `nestedOwnedChildren()`
  maps a `pausePending` Builder to `pausing`; resume validates owner results
  and returns `owner_resume_refused` while preserving the hold; a waiting
  Orchestrator with retained descendants is restored with
  `markResumedWaiting()` and the exact existing attempt/turn binding and
  shared waiting-settlement observer, with live-projection fallback to the
  role-correct warm prompt.
- `orchestrator-continuity.ts`: added non-deadlocking parked-decision contract
  (`park()`, `parked()`, `resumeParked()`, `pending()` excludes parked).
- `director-child-controller.ts`: added `markResumedWaiting()`.
- `director-supervisor.ts`: added typed `run_paused` and `run_phase_resumed`
  warm phase transitions so pause/resume is durable on the Supervisor lane too.
- Additional fixes found during verification: the paused turn's token is
  consumed and its operation settled before a Supervisor warm successor is
  admitted; real run progress clears a stale continuity wake; `persistState`
  observes run-state progress; the owner-control send gate respects
  `nestedOwnerPaused`; `drainDirectorSettlementBeforeTurn` delivers the drained
  decision (legacy wake with `allowPaused`, Supervisor pending decision); and
  cold `resumeDirectorAfterFailure` defers host progression on the Supervisor
  lane so `/director resume` does not present a duplicate admission gate.
- Focused tests added/updated in `director-nested-run-port.test.ts`,
  `orchestrator-continuity.test.ts`, `director-child-controller.test.ts`, and
  `director-nested-custody.integration.test.ts`.
- `docs/director.md` and the workflow `CHANGELOG.md` record the corrected
  pause/resume contract and limits.

## Verification results

All commands below ran after the final code/test edits in an isolated temp
`HOME`/`USERPROFILE`/`PI_CODING_AGENT_DIR` with `{}` settings. The real profile,
installed PiPreview profile, incident sessions, nested sessions and FX project
were not used.

| Command | Result |
| --- | --- |
| `cd agent/extensions/workflow && npx tsc --noEmit -p tsconfig.json` | **PASS** — exit 0 |
| `node --experimental-transform-types --test --test-timeout=180000 director-nested-run-port.test.ts orchestrator-continuity.test.ts director-child-controller.test.ts director-tree-control.test.ts director-nested-custody.integration.test.ts` | **PASS** — 111 tests, 111 pass, 0 fail (exit 0) |
| `cd agent/extensions/workflow && npm test` | **PASS** — 3443 tests, 3443 pass, 0 fail (exit 0) |
| `cd ../../.. && npm test` | **PASS** — 223 tests, 223 pass, 0 fail (exit 0) |
| `node scripts/verify-packages.mjs --pack-only --packages workflow` | **PASS** — `workflow @ 0.21.0 — ok` (192 files packed), 1/1 passed |
| `git diff --check` | **PASS** — exit 0 |
| `git diff --cached --check` | **PASS** — exit 0 |
| `PI_NODE_PTY=C:/Users/Lenovo/node_modules/node-pty/lib/index.js PI_TERMINAL_CLI=C:/Users/Lenovo/AppData/Roaming/npm/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js npm run test:terminal-director` | **PASS** — `approval, status, pause, reload, resume` (exit 0) |

Isolation note: one earlier workflow `npm test` run in this session accidentally
overrode the shell-exported `TMP` variable with the isolation directory, which
made the pre-existing `shell-paths.test.ts` `/tmp` mapping assertion see the
isolation dir; rerunning with only `HOME`/`USERPROFILE`/`PI_CODING_AGENT_DIR`
isolated and normal `TMP`/`TEMP` passed 3443/3443. The terminal acceptance
requires explicit `PI_NODE_PTY`/`PI_TERMINAL_CLI` paths when `HOME` is isolated;
those prerequisites exist on this host and the scenario passed.

## Honest limits / remaining work

- No remaining `## Verification` command is NOT RUN: all listed checks,
  including the scripted terminal Director acceptance, ran after the final
  edits and passed.
- No live provider was called; tests use the deterministic fake/scripted host.
- The workflow test suite still relies on pre-existing lint debt outside this
  plan (not run as a gate here).
- No incident session, installed PiPreview profile, original FX project,
  credentials, commits, staging, pushes, publishes, dependency changes, or
  release defaults were modified. Pre-existing staged worktree changes were
  preserved; this session's edits remain unstaged.
