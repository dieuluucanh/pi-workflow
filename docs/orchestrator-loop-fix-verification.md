# Orchestrator loop fix — local verification receipt

- Latest verification: 2026-11-30T23:41:10Z (UTC), run
  `run-mx3vbbb6-install-declared-dependencies-an`, row 3/3 (parent verification
  completed; documentation and evidence only)
- Branch: `fix/orchestrator-loop-efficiency`
- HEAD: `a57153811e2ba77e67de12c63173b5bfe784f8d8` (unchanged; all fix work
  uncommitted)
- Plan (immutable): `.pi/plans/2026-11-30-1256-orchestrator-loop-root-cause-fix.md`
- Node/npm: v24.22.2 / 11.19.1
- Earlier receipt in this file: the 2026-11-30 blocked run
  `run-mx3ca1op-diagnose-and-fix-parent-child-bu`; it is preserved below as a
  **HISTORICAL snapshot**, not as a current claim.

## Latest status summary

**Dependency-backed local verification and the parent's complete approved
`## Verification` replay PASS. All live/manual checks remain NOT RUN. These
results cover the current working tree, not the older preserved staged snapshot.**

| Area | Latest status |
|---|---|
| Declared dependency installation (row 1) | **PASS** — user-authorized, lock-respecting, local, ignored `node_modules` only |
| Source/test repairs (row 2) | **PASS** — 18 initial test failures repaired to 0 on the production contract |
| Workflow typecheck with local TypeScript 5.5.4 + SDK 1.5.0 | **PASS** — exit 0 |
| Workflow test suite | **PASS** — all 117 registered files execute; 2131 tests pass, 0 fail, 0 skip |
| Root test suite | **PASS** — 223/223 |
| Package gate (`npm run verify`) | **PASS** — 4/4 packages; `workflow` 104 files packed |
| Session audit baseline | **PASS** — all 8 fixed assertions matched |
| `git diff --check` | **PASS** — exit 0 (LF→CRLF informational warnings only) |
| Parent replay of the complete approved `## Verification` block | **PASS** — every command exited 0; exact observations below |
| Live provider, visible Terminal/Desktop/native/GUI, real-human acceptance | **NOT RUN** |
| Stable installed extension reload/activation | **NOT RUN** — installed mission/tools remain v7 |

This receipt distinguishes three different things that must not be conflated:

1. **Child dependency-backed results** (accepted row 2, recorded below) — real
   commands against the installed local toolchain.
2. **Parent replay** of the original approved `## Verification` block — executed
   once after the row-3 child report, with independently observed results below.
3. **Live/manual acceptance** — not attempted and not implied by any local
   test, package gate or fake-host integration.

None of this promotes the branch or extension to released, stable, deployed or
live-verified. The Orchestrator remains experimental, and unit/integration
tests do not substitute for real provider, visible host or human acceptance.

## Dependency installation facts (accepted row 1)

The user authorized installing the already-declared development dependencies
locally. The install was lock-respecting and did not change manifests or locks:

- `npm ci --include=dev --ignore-scripts --no-audit --no-fund` in each of
  `agent/extensions/{workflow,autocompact,browser-inspector,server-logs}` —
  all exited 0.
- `workflow` resolved Workflow SDK `1.5.0`, `typebox` `1.3.7`,
  `@types/node` `20.19.43`, TypeScript `5.5.4`.
- The other three packages intentionally retain their locked SDK `1.1.0` /
  `0.84.4` versions per their metadata; they were not upgraded.
- Four ignored local `node_modules` trees were created (about 657 MB). No
  manifest, lockfile, `tsconfig` or ignore-file change, and no global install.
- The packaged `esbuild` binary works; no lifecycle rebuild was needed.
- A direct `.npmrc` read was refused by the sensitive-file policy and was **not
  retried**. No exemption, bypass or configuration change was made. This
  receipt does not read that file, and `check:policy` / `check:read-policy`
  were not run because they write global settings.

## Repairs recorded by accepted row 2

Row 2 repaired real source/test drift and did not close TODOs generically:

- The fix-introduced `TS2774` duplicated always-defined baseline guard was
  replaced by `resolveBaselinePathGuard(root)`, preserving the deny-all
  fallback on policy-load error and fingerprint refusal.
- The admission-result union is properly narrowed.
- The `sampleEvidence` fixture is annotated `OrchestratorAttemptEvidence`
  (fixing `never[]` inference), not a malformed-revision field.
- Status explicitly says **row revision**.
- SDK-unblocked tests were corrected against the production contract for real
  acceptance instead of a generic TODO closure: cancellation terminal
  semantics, warm reported ownership/release, asynchronous launch-failure
  admission, cap phase/round counting, and attempt + report revision bumps.
- 18 initial test failures became 0 after those production-contract-based
  repairs; no assertion was skipped and no provider proof was manufactured.

## Latest dependency-backed command results (accepted row 2)

These results are recorded from accepted row 2 of this run. This docs row did
not re-run the suites or the package gate merely to write the receipt.

| # | cwd | Command | Exit | Recorded result |
|---|---|---|---|---|
| 1 | `agent/extensions/workflow` | `npm run typecheck` (local TypeScript 5.5.4, SDK 1.5.0) | **0** | Workflow package typecheck passed |
| 2 | `agent/extensions/workflow` | `npm test` | **0** | All 117 registered files executed; 2131 tests, 2131 pass, 0 fail, 0 skip |
| 3 | repo root | `npm test` | **0** | 223 tests, 223 pass, 0 fail |
| 4 | repo root | `npm run verify` | **0** | 4/4 packages PASS; `workflow` packed 104 files |
| 5 | repo root | `git diff --check` | **0** | No whitespace errors; LF→CRLF warnings only |

The earlier "SDK-import tests cannot load" condition was environmental and is
resolved locally by the installation above. It is **not** evidence that the
same frozen versions, environment or host will behave identically elsewhere.

## Session audit baseline (2026-11-30, read-only)

Command rerun by this docs row:

```bash
node scripts/audit-orchestrator-loops.mjs "C:/Users/Lenovo/.pi/agent/sessions/--C--Users-Lenovo-Projects-pi--/2026-11-30T04-10-56-870Z_01a22aa6-13e5-7363-a28b-1103b8c42605.jsonl" --until "2026-11-30T12:49:15.305Z" --baseline
```

Exit **0**; the audit file is read only. No raw private session content is
reproduced here.

| Snapshot item | Measured | Baseline expectation | Result |
|---|---|---|---|
| rows | 2 | 2 | PASS |
| dispatch calls | 2 | 2 | PASS |
| retry calls | 15 | 15 | PASS |
| parent dispatch/repair calls | 17 | 17 | PASS |
| instructions > 12000 chars | 16 | 16 | PASS |
| reports | 16 | 16 | PASS |
| reports all-completed | 14 | 14 | PASS |
| reports cancelled/no-open | 2 | 2 | PASS |

Scope and caveats, stated accurately:

- The snapshot covers the first call at `2026-11-30T04:10:56.870Z` through the
  **inclusive** cutoff `2026-11-30T12:49:15.305Z` — about 8 h 38 min, i.e. a
  roughly 9-hour slice, **not** the whole multi-day session.
- **461 later entries were excluded** at measurement time (first
  `12:49:15.512Z`, last `23:00:48.825Z`). These are not compared with the fixed
  baseline.
- One attempt identity is reported `missing` because its tool result landed at
  `12:49:15.792Z`, after the cutoff. That is a diagnostic, not an invented
  identity.
- Row 2 ended **OPEN** in the snapshot.
- Supporting numbers: instruction lengths min 10148 / max 18353; report
  `Suggested` was 14 `complete` and 2 `complete-with-cancelled`; inferred
  parent outcomes were 1 `accepted-inferred-next-row` and 15
  `repair-retry-inferred`. The earlier blocked-run snapshot recorded 457 later
  entries; this rerun measured 461 because the growing session file had
  advanced. That difference is timing, not changed session content. Where a
  historical continuation or repair text was not persisted, its length is a
  lower bound; no exact repair-length receipt is invented.
- The 12000-character cap applies to the **assembled kickoff**, not the parent
  instruction argument alone.

## Repository preservation evidence

At the earlier blocked-run parent check, `git diff --cached --stat` was empty.
By the dependency-install preflight, 65 paths were already staged (47 modified
+ 18 added). The origin and timing of that intervening staging are unknown.
The later staged state was preserved, not recreated; it does not invalidate
the earlier empty-index observation.

Measured after the dependency-backed work and before this docs edit:

- Staged content: 65 paths — `git status --porcelain` showed 14 `A `, 43 `M `,
  4 `AM`, 4 `MM`.
- Index content listing: `git ls-files -s` produced 338 entries with
  `sha1sum` `d945dfe3e5d03fb4825bda8d50355776b987821b`. (Hashing the same
  listing through `git hash-object --stdin` gives the different encoding digest
  `a6ede3937021d62129057c0d91fdd9dbec39d22d`; both describe the same index.)
- Unstaged work on top: 8 source/test edits before these docs changes. These
  two documentation changes deliberately remain **unstaged on top**, so the
  working tree now has 10 unstaged paths (the 8 plus this receipt and
  `docs/orchestrator-operations.md`). Nothing was staged, unstaged, reset or
  checked out. Final `git status --porcelain` counts after these edits were
  13 `A `, 42 `M `, 5 `AM`, 5 `MM` — still 65 staged paths.
  Passed checks apply to the working tree, not the older staged snapshot;
  the final source/test repairs and receipt updates remain unstaged.
- All four pre-existing stash object IDs are preserved exactly:
  - `stash@{0}` `08bef2ebd92ec5454099bbaed84df74f4f47c8fa`
  - `stash@{1}` `3885e823cc0ff5299fb00bc507f949cd29d79d55`
  - `stash@{2}` `2744f20af3be50d912ba5553c9e361ae3337e4f7`
  - `stash@{3}` `b3b5dba1b00bf28c36e21478bd9ce9217e663204`
- Branch and HEAD unchanged. No commit, push, publish, stage/unstage, stash
  apply/pop/drop, `git clean` or `git reset` was performed.
- Pre-existing ignored artifacts (including the new local `node_modules`) were
  not cleaned up or relocated.

## Remaining limitations — NOT RUN

- Live provider/model turns: **NOT RUN**. No provider credential or model turn
  was exercised by the local suites, and unit tests prove sequences, not
  provider behaviour.
- Visible Terminal/Desktop rendering, child window/tab, native/physical GUI and
  packaged Desktop E2E: **NOT RUN**.
- Real-human acceptance and the live checklist in
  [orchestrator-live-acceptance.md](orchestrator-live-acceptance.md): **NOT
  RUN**. Its NOT RUN disclaimer still applies.
- Stable installed extension reload/activation: **NOT RUN**. The installed
  stable mission/tools remain at v7 and were not reloaded or activated for this
  fix.
- Fake host-confirm or in-memory integration tests are not live proof.
- The `.npmrc` sensitive read remains refused and unresolved by policy; no
  bypass was attempted.
- This receipt does not claim a fully clean project-wide editor/LSP surface,
  Windows/macOS/Linux parity, deployment, release or publication.

## Parent verification — follow-up run (PASS)

After the row-3 child report, the parent executed the original approved plan's
complete `## Verification` block once using ordinary bash. Every command exited
0. The observations below come from that execution, not from inferred child
counts. Full test/package output was captured outside the repository, with
actual command and output-filter exit statuses preserved.

Completing this replay does not turn the NOT RUN live/manual checks into passes.

```bash
cd C:/Users/Lenovo/Projects/pi/agent/extensions/workflow
npm run typecheck
node --test compat-baseline.test.ts orchestrator-child-contract.test.ts orchestrator-report.test.ts orchestrator-tool-runtime.test.ts orchestrator-tools.test.ts orchestrator-config.test.ts orchestrator-child-controller.test.ts orchestrator-run.test.ts orchestrator-lifecycle.test.ts orchestrator-parity.test.ts orchestrator-mission.test.ts orchestrator-activity.test.ts orchestrator-command.test.ts orchestrator-operator.test.ts orchestrator-child-view.test.ts command-surface.test.ts workflow-mode.test.ts parent-exclusion.test.ts
npm test

cd C:/Users/Lenovo/Projects/pi
node --test scripts/audit-orchestrator-loops.test.mjs
npm test
npm run verify
node scripts/audit-orchestrator-loops.mjs "C:/Users/Lenovo/.pi/agent/sessions/--C--Users-Lenovo-Projects-pi--/2026-11-30T04-10-56-870Z_01a22aa6-13e5-7363-a28b-1103b8c42605.jsonl" --until "2026-11-30T12:49:15.305Z" --baseline
git diff --check
git status --short
git stash list
```

| Command | Parent-observed exit | Parent-observed result |
|---|---|---|
| Workflow `npm run typecheck` | 0 | No TypeScript diagnostics |
| Exact 18-file focused `node --test` command | 0 | 384 tests passed; 0 fail, 0 skip |
| Workflow `npm test` | 0 | 2131 tests passed; 0 fail, 0 skip |
| Root `node --test scripts/audit-orchestrator-loops.test.mjs` | 0 | 20 tests passed; 0 fail |
| Root `npm test` | 0 | 223 tests passed; 0 fail, 0 skip; audit parser included |
| Root `npm run verify` | 0 | 4/4 packages passed; packed files: autocompact 7, browser-inspector 13, server-logs 5, workflow 104 |
| Supplied-session audit with inclusive cutoff and `--baseline` | 0 | All 8 baseline assertions passed; 461 later entries excluded |
| `git diff --check` | 0 | No whitespace errors; LF/CRLF warnings only |
| `git status --short`, `git stash list` | 0 | 65 staged paths preserved, 10 unstaged paths; all four stash object IDs unchanged |

Additional parent checks confirmed the unchanged branch/HEAD and index listing
SHA-1 `d945dfe3e5d03fb4825bda8d50355776b987821b`. The index was not staged or
unstaged by this work. Final repairs must not be confused with that older staged
snapshot.

An active parent LSP probe of eight changed source/test paths returned no
findings: one confirmed clean, six silent/inconclusive, and `index.ts` over the
5000-line limit (23718 lines). This is not a fully clean editor/LSP claim; the
successful local package typecheck is the compiler evidence. Knip's four
"unlisted" SDK-import findings were reviewed against workflow's manifest: all
four are present in both `peerDependencies` and pinned `devDependencies`. No
duplicate/root dependency or suppression was added.

---

# HISTORICAL snapshot — blocked run (2026-11-30)

The following receipt records the earlier run
`run-mx3ca1op-diagnose-and-fix-parent-child-bu` (final verification row). It is
kept verbatim in substance as historical evidence of the pre-install state. Its
"BLOCKED" result was **environmental at that time** and has been superseded by
the dependency-backed local PASS above; it is not a current claim that the SDK
packages are still missing or that overall local verification remains blocked.

- Timestamp: 2026-11-30T19:00Z (UTC), local session same day
- Row: final verification row (row 13) of run
  `run-mx3ca1op-diagnose-and-fix-parent-child-bu`

**Historical overall result at that time: BLOCKED.** No assertion-level
regression was observed in the suites that could load, but the declared
development packages were absent from the checkout, so the workflow
typecheck, 49 of the workflow test files, and the package gate could not run.
That was not "passed with 49 failures".

## Historical command matrix (real exits, finite timeouts, no `|| true`)

| # | cwd | Command | Exit | Real result at that time |
|---|---|---|---|---|
| 1 | `agent/extensions/workflow` | `npm run typecheck` (timeout 300s) | **2** | `error TS2688: Cannot find type definition file for 'node'.` — 1 diagnostic only; no source file was type-checked |
| 2 | `agent/extensions/workflow` | plan's exact focused `node --test` line, 18 files (timeout 900s) | **1** | tests 310, pass 304, fail 6; 12 of 18 files loaded and passed, 6 files failed at module load |
| 3 | `agent/extensions/workflow` | `npm test` (timeout 1800s, 117 registered files) | **1** | tests 1314, pass 1265, fail 49; **49 unique files failed at module load, 0 assertion failures** |
| 4 | repo root | `node --test scripts/audit-orchestrator-loops.test.mjs` (timeout 300s) | **0** | tests 20, pass 20, fail 0 |
| 5 | repo root | `npm test` (timeout 900s) | **0** | tests 223, pass 223, fail 0 |
| 6 | repo root | `npm run verify` (package gate, timeout 900s) | **1** | `0/4 package(s) passed` — missing declared SDK/type packages |
| 7 | repo root | audit command with `--until "2026-11-30T12:49:15.305Z" --baseline` (timeout 300s) | **0** | baseline **PASS**, all 8 expectations matched |
| 8 | repo root | `git diff --check` | **0** | clean; only LF→CRLF informational warnings, no whitespace errors |
| 9 | repo root | `git status --short` | **0** | 64 entries at that measurement: 47 modified, 17 untracked (65 after that receipt was added) |
| 10 | repo root | `git stash list` | **0** | 4 stashes, IDs preserved exactly |

## Historical focused-suite detail (18 files)

At that time, loaded and passed (304 tests): `orchestrator-child-contract`,
`orchestrator-report`, `orchestrator-tool-runtime`, `orchestrator-tools`,
`orchestrator-config`, `orchestrator-child-controller`, `orchestrator-run`,
`orchestrator-mission`, `orchestrator-activity`, `orchestrator-command`,
`orchestrator-operator`, `parent-exclusion`.

Failed to load (6, `ERR_MODULE_NOT_FOUND`): `compat-baseline.test.ts`,
`workflow-mode.test.ts`, `command-surface.test.ts`,
`orchestrator-child-view.test.ts`, `orchestrator-lifecycle.test.ts`,
`orchestrator-parity.test.ts`. Missing packages named then:
`@earendil-works/pi-coding-agent`, `@earendil-works/pi-tui`, `typebox` (all
imported through `index.ts`).

The pinned assertions that did execute passed, including
`TOOLS_SCHEMA_VERSION === 4` and `TOOL_ADAPTER_SCHEMA_VERSION === 5`. The pinned
surface files that needed the SDK were unverified in that run, not passing.

## Historical full workflow `npm test` detail

- 49 failing entries = 49 distinct test files, each recording exactly one
  file-level `ERR_MODULE_NOT_FOUND`; `fail 49` equalled the number of failing
  files, so there was no assertion failure and no timeout in that run.
- Missing-package occurrences across that log: `@earendil-works/pi-coding-agent`
  26, `typebox` 11, `@earendil-works/pi-tui` 9, `@earendil-works/pi-ai` 3
  (total 49).
- 1265 tests still passed, but the SDK-dependent half of the surface (child
  session, parity/no-shell dispatch, compat baseline, lifecycle) did not load.

## Historical package-gate detail

`0/4 package(s) passed`; all failures were in the same environmental class —
missing declared SDK/type packages. Per package: `autocompact` ran 12 tests,
10 pass / 2 fail, then packed load failed; `browser-inspector` typecheck
`TS2688` and packed load failed; `server-logs` packed load failed; `workflow`
(104 files packed) typecheck `TS2688` and test load failed. That package-gate
FAIL was a release-readiness blocker at the time, not a source regression
claim.

## Historical source diagnostics reconciliation

- No assertion failure was produced by any test that loaded, so the repaired
  normalizer acceptance decoding path and narrowed phase projection interfaces
  showed no new failure at that level.
- Unchanged child-view callbacks' `TS7006` (baseline SDK-context typing loss)
  could not be re-measured without a real typecheck then; it remains documented
  separately as environment/baseline typing loss, not a fix regression.
- Because `tsconfig`-level type checking aborted at `TS2688`, no claim was made
  then that the working tree was type-clean.

## Historical restrictions honoured (blocked run)

- No dependency installation, no `npx` fetch, no copying/symlinking global
  packages, no type stubs, no tsconfig relaxation, no skipped tests, no
  auth/profile/permission changes.
- Stashed feature work untouched — no apply/pop/drop/restash.
- Nothing staged, committed, pushed, published or installed. Immutable plan
  untouched. No `git clean`/`reset`/`checkout --` of the working tree.
- Working tree unchanged by that row except its receipt.

## HISTORICAL — parent-required verification of the blocked run

The parent executed the complete approved `## Verification` block once, using
ordinary bash on the same source tree, with output captured outside the
repository. At that time the dependencies were still absent.

| Command | Exit | Parent-observed result then |
|---|---|---|
| Workflow `npm run typecheck` | 2 | `TS2688`: missing Node type definitions; not a successful source typecheck |
| Exact 18-file focused `node --test` command from the plan | 1 | 310 tests: 304 pass, 6 file-level module-load failures |
| Workflow `npm test` | 1 | 1314 tests: 1265 pass, 49 file-level `ERR_MODULE_NOT_FOUND` failures |
| Root `node --test scripts/audit-orchestrator-loops.test.mjs` | 0 | 20 pass, 0 fail |
| Root `npm test` | 0 | 223 pass, 0 fail; printed script includes the audit test |
| Root `npm run verify` | 1 | 0/4 packages passed; missing declarations/SDK imports |
| Supplied-session audit with the approved inclusive cutoff and `--baseline` | 0 | All 8 baseline assertions passed; later entries excluded |
| `git diff --check` | 0 | No whitespace errors; LF/CRLF warnings only |
| `git status --short`, `git stash list` | 0 | 47 modified + 18 untracked paths; all four original stash object IDs preserved |

Additional read-only checks then confirmed the original fix-branch HEAD and an
empty `git diff --cached --stat` at that earlier time. By the later installation
preflight, 65 paths were already staged (47 modified + 18 added). The origin and
timing of the intervening staging are unknown; the install/repair run preserved
that later index. These are observations at different times, not a correction
that makes the historical empty-index observation false.

### Historical parent active LSP re-probe

The parent probed 24 changed production paths after row 12: 5 confirmed clean,
16 silent/inconclusive, 2 with findings, and `index.ts` too large (23715 lines
versus the 5000-line limit). The probe returned 10 TypeScript findings: four
unresolved timer globals in the controller (`setTimeout`/`clearTimeout`, with
Node declarations absent), and six implicit-any callback parameters in the
unchanged child-view renderer registrations whose SDK contextual types were
unavailable then. The earlier acceptance/phase `TS2345` and four cast-safety
findings were not returned by that probe. Silent files and an uncovered index
were not evidence of a fully type-clean tree. This was a historical diagnostic;
the later workflow typecheck with the local declared toolchain exited 0.

**Historical parent conclusion at that time:** verification attempted and
recorded; overall validation remained BLOCKED pending an explicit user
decision about the missing declared dependencies. The user subsequently
authorized the local installation recorded at the top of this receipt.
