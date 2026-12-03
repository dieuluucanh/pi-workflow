# Incident: Orchestrator Build children lacked normal Build capabilities

**Date:** 2026-12-03
**Status:** fixed on `fix/orchestrator-build-parity` (worktree `pi-orchestrator-build-parity`), baseline `22fc6c5`
**Evidence:** `C:/Users/Lenovo/.pi/agent/sessions/--C--Users-Lenovo-Projects-pi--/2026-12-03T02-42-20-531Z_01a239c8-08f2-7042-8c4a-b95c2bda6216.jsonl` (JSONL line numbers below; the private transcript itself is not copied)
**Superseded:** 2026-12-03 — the host Build-composition port was removed in favor of parent callable-tool-surface sharing; see `docs/incidents/2026-12-03-orchestrator-continuation-regression.md`.

## What happened

The working checkout was `Projects/pi`, `feature/director-mode` at `40b4501`, with a large staged
delta that was the code under construction. That checkout is not the Workflow runtime. The live
`~/.pi` reflog moved to `22fc6c5` at 02:29:27 UTC, before the session opened at 02:42:20; the
transcript carries no authoritative loaded-source hash. `22fc6c5` is the Orchestrator reference
used by this fix.

| JSONL | Observed |
|---|---|
| L32–41, L92–101 | The parent inspected an older interrupted run, then bound an eight-row continuation `run-mx6yi550-resume-director-terminal-workflo`. Row 1 was the remainder of Director plan step 9. |
| L349, L355, L393–396 | Round 1 (`row-1-attempt-mx6yivqx-1`, report `080bb542`, rev 2) settled. Host evidence: 87 commands, one failed (`python3`, exit 127), complete delta coverage, no recorded policy skips. Child reported that `lens_diagnostics`/`lsp_navigation` were not exposed and that a pi-lens CLI fallback failed with `ERR_MODULE_NOT_FOUND: @earendil-works/pi-tui` (child-reported, not a typed host bootstrap failure). Piped typecheck/test/closure commands did not prove the upstream exit status. |
| L569, L572, L575 | Round 2 (same child, `row-1-attempt-mx6z5oj6-2`, report `c127f20f`, rev 4) settled. Host evidence: 54 commands, 5 nonzero exits, no policy skips — a focused run ending after ≈182.5 s, a source-inspection chain whose `grep` exited 1, broader tree tests, a `git checkout-index` misuse, and a subsequent baseline run returning nonzero. Later direct focused tests, typecheck and closure exited 0. LSP was still unavailable in the child. The parent's own active probe returned one clean, four inconclusive and one too large: zero diagnostics is not proof of a clean file. |
| L598–603 | The parent told the same child not to rerun known-red baseline suites and asked for specific correctness repairs. Round 3 (`row-1-attempt-mx7001zf-3`, work round 3/5) started; the supplied transcript contains no third settlement or acceptance. |

Both rounds also contained real correctness findings in the parent's review. The record does not
prove that the missing LSP tools caused every extra round, and it does not show a child deadline,
attempt-cap refusal, shell quarantine or lost wake on this run. The older prose-induced shell ban
(`docs/incidents/2026-12-02-orchestrator-prose-permission.md`) is a separate, already-fixed incident;
it is kept here only as a regression case.

## Root causes (reproduced on the baseline)

1. **The child was not a normal Build session.** `orchestrator-child-session.ts` forced
   `noExtensions: true`, loaded only Workflow, and handed the SDK a fixed allowlist. On the baseline:

   ```
   $ node --experimental-transform-types <repro>
   A) ordinary child tool allowlist: read,bash,edit,write,grep,find,ls,workflow_todo,explore
      lens_diagnostics present: false
   ```

   `extraTools` existed as a seam but the production factory never supplied it, and forwarding
   names alone would not load implementations or preserve deferred registration. Skills could load
   while the tools they describe were absent, so the missing capability was unreachable from the
   child by construction. No amended instruction or warm continuation can change a composition.

2. **Any nonzero historical command vetoed acceptance.** `evaluateRowAcceptance` counted every
   failed/unknown command in the attempt, whether it was a required check, an exploratory probe, a
   baseline comparison, or followed by a valid rerun. Conversely `evaluateItem` accepted the first
   successful substring match, so a pipe, `echo`, stale or wrong command could appear to satisfy a
   criterion. On the baseline:

   ```
   B) report status with benign grep miss + passing required test: not_evaluated
      reasons: 1 observed command failed
   ```

   Report/admission guidance then collapsed distinct failures into "repair", inviting another
   autonomous round. The cited review item `guarded-builder` was review-only, not a machine check.

## Baseline test state (worktree P, `22fc6c5`, `npm ci` in `agent/extensions/workflow`)

- `npm run typecheck`: exit 0.
- `orchestrator-report.test.ts` + `orchestrator-accept.test.ts` + `orchestrator-evidence.test.ts`:
  79/79 pass, 0 fail.
- Node: v24 `--experimental-transform-types`; Workflow `@dieulc/workflow@0.17.7-dev.0`;
  `@earendil-works/pi-coding-agent` 1.5.0.

## Before / after evidence

| Class | Baseline | After (worktree P) |
|---|---|---|
| Child capability | Fixed allowlist `read,bash,edit,write,grep,find,ls,workflow_todo,explore`; `lens_diagnostics` absent | Host Build-composition port: the child gets the host's direct-Build loader/factories/tools/trust/model; the reference host proves a diagnostics tool reaches `createAgentSession` and remains executable, and refusal is typed when a port is missing/old/one-shot/trust-unresolved |
| Acceptance policy | Benign `grep` miss + passing required test → `not_evaluated` (`1 observed command failed`) | Required check proved by its latest standalone argv invocation; incidental probes are residual; a declared failure still blocks; a pass before a later mutation is stale; `npm test \| tail` is masked |
| Loop cause | 5 nonzero commands in one round, none classified; separate real review findings | Failed attempts carry `failureKind`; a host failure tells the parent to remediate, not rewrite instructions; a disposition is terminal |

Automated evidence (worktree P, Node 24, `--experimental-transform-types`):

- `build-composition.test.ts` — port/plan validation, host loader/tools/trust
  wiring, fail-closed loader, runtime disposal. 8/8.
- `orchestrator-composition-gate.integration.test.ts` — missing/old/one-shot/
  unresolved/trust-changed refusal with zero child creation; supported host
  starts one child. 6/6.
- `orchestrator-command-criteria.test.ts` — argv identity, echo/pipe masking,
  latest-invocation and mutation staleness, declared nonzero, residual probes.
  8/8.
- `orchestrator-host-blockers.test.ts` — typed failure kind, host-failure
  guidance, terminal disposition, late callbacks refused. 3/3.
- `orchestrator-build-parity-loop.integration.test.ts` — required failure →
  one continue → pass → accept. 1/1.

## Remaining unverified

- Production stock CLI/Desktop adoption of the host Build-composition port. The
  reference host is proven in tests; real TUI/Desktop/provider smoke on an
  adopted host was **not run** here.
- The Director checkout (`Projects/pi`, `feature/director-mode`) was not
  exercised; integration and verification there remains a separate release gate.
