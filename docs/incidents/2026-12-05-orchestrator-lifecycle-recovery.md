# Incident: Orchestrator lifecycle recovery (2026-12-05)

## What happened

Stopping an older run correctly cancelled that run, not the newer run in a
different session. The newer run got stuck because a temporary write-custody
wait was recorded as a terminal `dependency_blocked` disposition. Its old report
remained visible, status suggested retry, and `orchestrator_start` correctly
refused to replace an active run with pending rows.

## What changed

- Replacement follows the run record (`rowAuthority` / `accepted|disposed`), not
  TODO settlement; a report-ready row whose TODO was cancelled can no longer be
  replaced away.
- A temporary wait is a `hold` (new `orchestrator_hold` / `orchestrator_resume_row`);
  `orchestrator_skip` is final and refuses a held row.
- `/orchestrator stop` persists intent before teardown and only seals cancelled
  on proved evidence; uncertainty stays visible as `stopping —
  reconciliation required`.
- Closed work is recovered through a linked row/run (`orchestrator_recover`),
  never by reopening or relabelling it; the lineage carries spent rounds.
- Declared `dependsOn` edges are validated and require authoritative acceptance.
- The live parent custody fence reserves mutation-capable tool calls.
- Ordinary parent work and the existing `/commit` behavior are unchanged.

## Verification

Baseline on the pinned `f73d081`: typecheck exit 0; workflow suite 2305/2305.

Final on this branch: typecheck exit 0; workflow suite 2326/2326 (exit 0); root `npm test` 223/223 (exit 0); `check:policy`
104/104; `check:read-policy` pass; `verify-packages --pack-only` 1/1 package
(108 files); `git diff --check` clean. The new regression suite
`orchestrator-lifecycle-recovery.test.ts` is registered once in the pin's single
`test` list.

NOT RUN: real-provider turns and visible-host acceptance (no live provider in
this environment). The two pre-existing unregistered test files
(`utils.date.test.js`, `prompt-refinement-cross-host.test.ts`) remain a separate
hygiene follow-up, not part of this repair.

## Deterministic round trip

The incident mechanics are covered deterministically at two levels:

- **Ledger/tool contract** — `orchestrator-lifecycle-recovery.test.ts` proves
  replacement follows the run record (a cancelled TODO cannot discard a
  report-ready row), a hold is durable/identity-bound/nonterminal, a stop is
  persisted and sealed only on matching evidence, v8 records still restore and a
  future record is unreadable, recovery appends a linked row with `observedRounds`/
  `unknownHistory` and refuses stale/duplicate/open sources, and declared
  prerequisites require acceptance.
- **Real extension** — the existing booted suites
  (`orchestrator-disposition.integration.test.ts`,
  `orchestrator-lifecycle.test.ts`, `orchestrator-host-blockers.test.ts`,
  `orchestrator-same-session-restore.integration.test.ts`,
  `orchestrator-parent-build.integration.test.ts`,
  `orchestrator-todo-scopes.integration.test.ts`,
  `orchestrator-commit-handoff.integration.test.ts`) exercise the registered
  commands/tools and child lifecycle with the fake SDK and pass unchanged.

Live-provider turns and visible-host acceptance were **NOT RUN** (no provider in
this environment); no incident-specific runtime logic was added.

## Director handoff

For later Director adoption, the shared contracts to reuse are the run ledger
(`orchestrator-run.ts`: authority, `stopping`/`stopIntent`/`stopReceipt`, `hold`,
`lineage`, `recoveredFrom`, v9 restore outcome), the admission authority
(`orchestrator-admission.ts` lineage-aware budget), and the tool/runtime boundary
(`orchestrator-tools.ts` / `orchestrator-tool-runtime.ts`: hold, resume-row,
recover). Director's real managed ports, report delivery and lease/counter
accounting are out of scope here and were not edited.
