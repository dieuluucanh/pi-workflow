# M01 baseline — Director lifecycle and acceptance baselines

Current host-observed record, 2026-12-17. Every number below was produced in
this session; nothing is copied from an earlier record. The roadmap brief is
`.pi/plans/2026-12-15-1742-m01-baseline.md` (Git-ignored local plan).

## Source identity

| Fact | Value |
| --- | --- |
| Target checkout | `C:/Users/Lenovo/Projects/pi-worktrees/session-worktree` |
| Target HEAD | `e1ed06d44888a8b0ef045af327dbe792e72da6fe` on `feature/session-worktree` |
| Target remote head observed | `origin/feature/session-worktree` = `9b8c78f` |
| Target working tree | clean (`git status --porcelain` empty) |
| Harness source checkout | `C:/Users/Lenovo/Projects/pi-workflow-direct-build-fix` |
| Harness HEAD observed | `eb6ae66` on `fix/direct-build-autonomy`, working tree clean |
| Harness review baseline | `465b697` is an ancestor of `eb6ae66` |
| Common ancestor | **not computable locally**: the two checkouts are separate
  clones with separate object stores, and `465b697` is absent from the target
  repository. A later integration must fetch the exact source commit.

The Harness checkout is moving. It is a source of review material, never an
integration pin: M07 requires a reviewed stable commit and verified behavior
first.

## Package identities and SDK

| Package | Version | Notes |
| --- | --- | --- |
| `@dieulc/workflow` (target) | 0.19.0 | this checkout |
| `@dieulc/workflow` (harness source) | 0.21.0 | sibling checkout |
| `@earendil-works/pi-agent-core` | 1.5.0 | both checkouts |
| `@earendil-works/pi-ai` | 1.5.0 | both checkouts |
| `@earendil-works/pi-coding-agent` | 1.5.0 | both checkouts |
| `@earendil-works/pi-tui` | 1.5.0 | both checkouts |
| `typebox` | 1.3.7 | both checkouts |
| `typescript` | 5.5.4 | both checkouts |
| Node / npm | v24.22.2 / 11.19.1 | test host |

## Capability matrix

Evidence commands run from `agent/extensions/workflow` (the package directory;
the fixtures derive `selfPath` from `process.cwd()`, so a repo-root invocation
reports false failures).

| Surface | Command | Result |
| --- | --- | --- |
| Typecheck | `npm run typecheck` | exit 0 |
| M01 focused | `node --experimental-transform-types --test director-supervisor-store.test.ts director-nested-custody.integration.test.ts director-supervisor-runtime.test.ts` | 54 tests, 54 pass, 0 fail |
| M01–M06 focused | the 15 suites named by the six milestone briefs | 169 tests, 169 pass, 0 fail |
| Ordinary Workflow / full package | `npm test` (from `agent/extensions/workflow`) | 2941 tests, 2935 pass, 2 fail, 3 cancelled; the process then hung on exit and was stopped |

### Director lifecycle baseline (M01 acceptance)

| Outcome | Test evidence (all passing) |
| --- | --- |
| One owner per row | `two-milestone trace: host progression drives both milestones with no mechanical verb`; `legacy Director progression trace baseline is reproducible` |
| One settlement | `plan step 3.1: a dropped settle reconciles from the bounded sample exactly once`; `a failed settlement stops automatic repetition until the operator retries` |
| Current proof per accepted row | `matrix: a stale/foreign Planner report is a typed refusal, never a plan`; `a 2/2 row without exact provenance refuses in place and skips UNDONE` |
| Negative control: a real connection breaks and is detected | `a failed Supervisor commit runs no effect and keeps the old authority`; `an after-write Supervisor append failure launches nothing`; `changed exact bytes refuse a same-plan recovery`; `a moved Git baseline refuses a same-plan recovery` |
| Recovery identities | `plan step 3.2: a transient child failure is retryable and never relaunches the same identity`; `an exhausted decision survives a restart as a typed hold` |
| Passive restore | `passive restore never rewrites a live Supervisor record`; `reload/reopen boundaries: passive restore, exact resume and retention` |

## Shared hooks: source versus target ownership

| Hook | Owner | Note |
| --- | --- | --- |
| Director lifecycle, progression and admission table | target (`director-supervisor.ts`, `director-progression.ts`) | this batch's M01/M03/M05 work |
| Custody, pause scopes and root controls | target (`director-tree-control.ts`, child controllers) | M05/M06 |
| Session tree and overlay projection | target (`worktree-model/view/overlay/store`) | M06 |
| Supervisor record, reducer and durable store | shared | must stay one implementation; M07 reconciliation boundary |
| Harness V2 recovery/decision runtime | source (sibling checkout) | not integrated yet; M07/M08 |

## Active legacy paths

- `director-authority.ts` still classifies `version` 1/2 `DirectorRun` records
  as `legacy` for conservative restore. A legacy record is history, never an
  implicit reauthorization.
- `index.ts` keeps the `directorEngineBound: "legacy" | "supervisor"` lane
  selector for ordinary (non-Supervisor) runs.
- `no-legacy-engine.test.ts` is the tripwire that removed engine modules and
  tokens do not return.
- Retirement of the legacy lane remains `policy_undone`; no deletion is part of
  this batch.

## Unsupported environments and known verifier errors

- This host runs as a sandboxed Windows account. Git reports the sibling
  checkout as *dubious ownership*; commands there need
  `git -c safe.directory=<path>`. `~/.config/git/ignore` is unreadable (EPERM).
- The real user profile is outside the sandbox writable roots; policy checks
  against it are environment-limited and must use a disposable HOME instead.
- No second OS host is available, so cross-platform behavior is unverified.

## Known verifier errors (pre-existing, reproduced in isolation)

| Suite | Result | Reading |
| --- | --- | --- |
| `composed-provider.test.ts` | 2 tests, 2 pass (fixed) | The SDK read credentials from the real profile. The test is now hermetic with `PI_CODING_AGENT_DIR` pointing at its disposable agent dir. |
| `shell-guard-process.test.ts` | 3 native tests cancelled at their 10 s deadline | `native: a silent waiting child ...`, `continuous output ...`, `partial output ...` — environment-limited in this sandbox; the runner then hangs on exit |

The full-suite process printed its summary but never exited (open handles), so
it was stopped after the summary. It is recorded as **NOT COMPLETE as a
clean run**: the counts above are real, but no clean exit was observed. The
`composed-provider` failures were fixed afterwards; the full suite was not
re-run. The `shell-guard-process` native failures persist even with a
disposable agent dir: native child spawning delivers no output in this sandbox.

## Open baseline items

- The root suite (`npm test` at the repository root) was not run in this
  session.
- Live provider acceptance (A1–A13) remains NOT RUN in this batch and is not
  claimed by any local test.
