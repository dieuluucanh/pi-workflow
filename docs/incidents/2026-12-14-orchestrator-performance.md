# Orchestrator performance reconciliation — 2026-12-14

Status: in progress. This is the durable narrative record for the plan
`.pi/plans/2026-12-14-1443-orchestrator-performance-current-dev.md`. The local
machine receipt lives in `.evidence/orchestrator-perf/`; the local provenance
record is `.evidence/provenance.md` (dated section "Orchestrator performance
baseline, 2026-12-14"). Deterministic eval artifacts belong in
`docs/evaluations/`.

## Baseline identity (row 1)

- Checkout `C:/Users/Lenovo/Projects/pi-workflow-direct-build-fix`, branch
  `fix/direct-build-autonomy`, HEAD `34bc880` ("fix(workflow): drive Direct
  Build continuation from observed progress"), parent and dev pin `2761d43`,
  incident baseline worktree pin `26d606a`.
- Node v24.22.2, npm 11.19.1, workflow package 0.21.0, installed SDK 1.5.0,
  TypeScript 5.5.4.
- Dirty/index state: clean at capture.
- Module digests: `index.ts` `1e852c6b…`, `direct-build-continuation.ts`
  `7e8a6b59…`, `direct-build-progress.ts` `a4745bd4…`,
  `direct-build-verification.ts` `f5535934…`.
- Gate results: workflow `typecheck` exit 0; workflow tests 2355 pass / 0 fail;
  root `npm test` 223 pass / 0 fail. The Direct Build fix therefore starts from
  a verified green baseline.
- Known pre-existing failure, recorded but not caused here: full
  `npm run verify` reports `orchestrator-run.ts: import "a run this build
  cannot read" is not declared in dependencies` (the verifier applies
  `FROM_RE` to prose). Same failure at the incident pin; the narrower
  `verify -- --packages workflow --pack-only` is the pack proof used instead.
- NOT RUN: real-provider baseline export, live matched Direct Build vs
  Orchestrator comparison. No credentials or live provider calls were used.

## Source audit at 34bc880 (row 2)

Every addendum finding mapped to a symbol at HEAD `34bc880`. Line numbers are
current-checkout evidence only; the addendum's `26d606a` numbers are stale.

| Addendum finding | Status at 34bc880 |
| --- | --- |
| 1 recorder | **ABSENT.** No `agent/extensions/workflow/orchestrator-perf.ts` and no other instrumentation module; no timing is recorded today. |
| 2 eval runner | **ABSENT.** No `orchestrator-perf-eval.ts` and no `eval:orchestrator-performance` script. Existing offline tools: `scripts/audit-orchestrator-loops.mjs` (Pi session JSONL audit) and `scripts/eval-prompt-refinement.mjs` (the eval-runner precedent). |
| 3 checks projection | **GAP.** `buildKickoffForRow` (index.ts:24592) passes `row.ref`, `text`, `instruction`, `hardConstraints` and workspace into `buildOrchestratorChildKickoff` (orchestrator-child-contract.ts:713); `row.acceptance` never reaches the packet. Acceptance evaluation exists at `evaluateAcceptanceCriteria` (orchestrator-accept.ts:303). |
| 4 warm repair | **PARTIAL.** `reenter` (orchestrator-child-controller.ts:1736) rebuilds the full kickoff through the `buildPrompt` port, and the protocol still says `Create your task-local TODO list now with workflow_todo` (orchestrator-child-contract.ts:767, plus the earlier pre-edit line at :583). `InProcessChildSession` has no `contextProof` port. |
| 5 slow-round advisory | **PARTIAL.** `armDeadline` (orchestrator-child-controller.ts:945) arms the deadline and one generic 75 % nudge ("prefer a report or one targeted check"); it carries no required-check or last-progress awareness. |
| 6 parent context | **GAP.** `before_agent_start` (index.ts:22825-22850) builds one mission and folds that turn's BTW notes into it; the `context` filter (index.ts:23194) returns `isOrchestrator` for EVERY `ORCHESTRATOR_CONTEXT_ENTRY`, so one mission per turn accumulates; `wakeParentWithReport` (index.ts:25127) adds the report wake. |
| 7 snapshots | **GAP.** `persistState` (index.ts:8873) unconditionally calls `pi.appendEntry("workflow", {...})` with the complete payload; `publishContributions` (index.ts:8687) follows every write. |
| 8 stats reads | **GAP.** `refreshStats` (orchestrator-child-controller.ts:605) calls `child.stats()` and only then dedupes the publish on `JSON.stringify(stats)`. It runs from the `entry_appended`/`message_end`/`agent_end`/`agent_settled` listener (:1316, :1322, :1326) and on start (:682). The existing test at orchestrator-child-controller.test.ts:501 asserts `reads >= 3` for three `entry_appended` events, i.e. it expects the repeated probes. |
| 9 bootstrap | **PRESENT, unchanged.** `createInProcessChildSession` (in-process-child.ts:830) creates the settings manager, loader and session per fresh child; there is no reuse or auth cache. Conditional-optimization target only. |
| 10 Git/checkpoint | **PRESENT, unchanged.** `captureAttemptBaseline` / `collectBaselineDelta` (orchestrator-evidence.ts:588/671), `autoCommitAcceptedRow` (index.ts:22013) and the `turn_start` checkpoint hook (index.ts:22420). Conditional-optimization target only. |
| 11 comparison | **ABSENT.** `docs/evaluations/` holds only the 2026-11-24 prompt-refinement pair; no Orchestrator performance receipt exists. |
| New architectural question | **CONFIRMED as a refusal.** `armBuildContinuation` (index.ts:10895) returns false for `inProcessChildContext` (and for a non-ordinary scope), so the top-level Direct Build arm never arms for an Orchestrator child. Child settlement flows through the controller's `finish()` / `settleReported()`, and the parent then decides whether to charge a warm/fresh repair. |

What changed since `26d606a`: the Direct Build fix added
`direct-build-continuation.ts`, `direct-build-progress.ts` and
`direct-build-verification.ts`; the extension factory now exposes
`agent_before_settle` for the armed top-level arm; `buildKickoffForRow`,
`evaluateAcceptanceCriteria`, `childContractKey`, `classifyCommandMatch` and
`createStatsClock` already exist as named in the plan. What is still absent is
exactly the work this plan adds: a recorder, an offline eval runner, the
acceptance section in the row packet, the context-proof port and the one-mission
filter.

## Pre-optimization baseline (row 6)

- Deterministic fake-host Orchestrator trace with the recorder enabled (real
  clock): 23 events, 0 dropped, 0 open. Export
  `.evidence/orchestrator-perf/baseline-34bc880.json`, evaluation receipt
  `baseline-34bc880.eval.json` + `baseline-34bc880.md`, provenance sidecar
  `baseline-34bc880.provenance.json`.
- Stages observed before any optimization: dispatch 8 ms exclusive, repair
  3 ms, report 2 events, tools 4 events, snapshots 6 events, stats 5 events,
  parent 2 events, outcome 2 events. These are observed wall-clock intervals on
  a fake host, not provider compute and not a performance claim.
- Real-provider baseline: NOT RUN (needs separate isolated authorization).
- The capture script is disposable under `.pi/tmp-orchestrator-perf/`; no
  source file changed for this row.

## Activity-aware limits: decision (row 16)

Recorded decision: **no change to the defaults** (45-minute execution timeout,
300 tool calls, 5 started work rounds, 15-minute warm retention).

Evidence used: the pre-optimization baseline export
(`.evidence/orchestrator-perf/baseline-34bc880.json`, 23 events, real clock)
contains no timeout, tool-cap or round-cap termination: 0 `run.outcome` events
with `reason: timeout`, 0 `reason: cap` and 0 `reason: budget` terminations, and
no child reached the warm-retention boundary. The deterministic two-row trace
also finishes inside one round per row. The historical 12h/41m exposures are
wall-clock observations from a different trace and are explicitly not treated
as proof that the fixed limits killed productive work.

A separate activity-aware policy would need a measured population of
limit-terminated productive rounds. None exists here, so writing that proposal
now would be speculation. Revisit only with such data; the defaults stay.

## False-settlement characterization (row 17)

REPRODUCED deterministically. A child that emits a normal final while its own
task-local TODO list still has an open item, with demonstrated progress (a real
edit before the final) and no external/policy blocker, is recorded as a settled
report and handed back to the parent as a repair decision; the row is never
accepted. Test: `agent/extensions/workflow/orchestrator-false-settlement.test.ts`
(kind: deterministic fake host, no provider, no credentials).

This is the trace the row-18 continuation gate refers to. The Orchestrator child
still refuses the top-level Direct Build arm (`armBuildContinuation` returns
false for `inProcessChildContext`), so the round-trip exists by construction.

## Experiment reconciliation (rows 18-19)

IMPLEMENTED, behind the compatibility gate, with the evidence below.

- New pure policy `agent/extensions/workflow/orchestrator-child-continuation.ts`
  binds run/row/attempt/generation/contract/root, refuses a stale boundary,
  stops on every user/policy/pending-message/context/model blocker, stops when
  nothing progressed since the last boundary, caps itself at one in-attempt
  continuation, and never fabricates a report or an acceptance.
- Wired only in `inProcessChildContext`, at the existing
  `agent_before_settle` boundary, returning the SAME
  `{ message, continue: true }` shape the top-level Direct Build arm already
  uses. It is never triggered from a parent report and never charges a round.
  Parent-owned warm/fresh repair, native evidence and attempt isolation are
  unchanged; the top-level arm still refuses children.
- Evidence: `orchestrator-child-continuation.test.ts` (7/7: productive continue,
  stale ignored, no open work, no-progress, cap, every blocker, progress since
  boundary) plus the targeted compatibility run
  (false-settlement, parity loop, report, controller, continuity: 83/83 pass).
  The full regression set is row 22.
- Compatibility note: the continuation branch only exists inside the child's
  own extension instance (`inProcessChildContext`), so parent-side fake-host
  traces are unaffected; `agent_before_settle` returning `{ continue: true }`
  is already the tested top-level contract.

## Conditional optimizations (rows 23-25)

- **Row 23 — authorized real-recorder data: NOT RUN.** No authorized
  real-recorder export exists for this checkout, so the offline comparison had
  no real input. No cache or Git-path change was made. The `>= 5%` exclusive
  stage/active-time evidence rule remains in force and was not waived.
- **Row 24 — rediscovery measurement (baseline only).** From
  `baseline-34bc880.eval.json`: 23 events, active child intervals 11 ms
  (`child.initial` 8 ms, `child.repair` 3 ms), 0 `check.repeat` events,
  0 first-effect spans and 5 `stats.read` events. There is no repeated
  cross-row read/check signal in this deterministic trace, so no separate
  read-only handoff follow-up is proposed; the measurement is recorded, and a
  real-worktree measurement remains `NOT RUN`.
- **Row 25 — `>= 5%` gate on bootstrap and Git/checkpoint: DEFERRED, no
  change.** The baseline records 0 `child.bootstrap` and 0
  `evidence.checkpoint` spans, so the gated stages are 0 ms of the 11 ms
  active child interval (0 %, below the gate). No bootstrap/Git/checkpoint
  optimization was made, and the measurement limitation (fake host, no
  checkpoint path) is recorded rather than inferred.

## Operator-only live runbook (row 26) — NOT RUN

Sequential, never parallel:

1. Explicit operator authorization, isolated Preview/runtime, disposable
   `agentDir`/session state and a spend + time cap. No credentials are read or
   copied by this plan.
2. Match model/provider/thinking/tool surface/policy on both arms. Compare the
   ACTUAL selected roles (the latest dev release changed shipped role
   defaults), not nominal defaults.
3. Run the same approved deliverables and checks on both arms; treat the
   effective commit policy (`allow`/`never`) separately and apply external
   artifact/scope checks and the final verification disposition on both.
4. Capture the recorder export and run
   `npm run eval:orchestrator-performance -- <export> --json/--markdown`.
5. Report first-pass-success paired ratios and every attempt/outcome with no
   cherry-picking and no exclusion of stopped runs; the `<= 1.5x` median /
   `<= 2x` p90 target stays explicitly unverified.

Status: NOT RUN. No live provider call, no credentials, no installed-runtime
edit and no Director port were performed.

## Final disposition (row 27)

Classified separately, per the plan:

- **Baseline captured:** yes — `.evidence/orchestrator-perf/baseline-34bc880.json`
  plus its eval receipt and provenance sidecar; deterministic artifacts now in
  `docs/evaluations/2026-12-14-orchestrator-performance.{json,md}`.
- **Engineering correctness:** complete for the implemented rows. Workflow
  `typecheck` exit 0, workflow suite 2413/2413, root suite 228/228; the offline
  eval runner is deterministic with documented exit codes and a baseline
  assertion.
- **Conditional changes:** row 25 deferred below the >=5% gate (0 ms measured
  for bootstrap/Git-checkpoint); rows 23-24 real-provider evidence NOT RUN.
- **Real-provider latency/quality:** NOT RUN. No adequate live evaluation was
  authorized, so no measured performance, no `1.5x/2x` claim and no production
  readiness are claimed.
- **Rollout/port:** not performed. Director's `feature/session-worktree` was
  not touched; a port needs a separate reconciled task and the operator gates.
- No stage/commit/push, no installed-runtime edit and no credentials were used.

## Verification run (final)

- v1 `npm --prefix agent/extensions/workflow run typecheck` → exit 0.
- v2 `check:policy` → exit 0 with **disposable policy settings** (104/104):
  a disposable `HOME`/`USERPROFILE` with `PI_CODING_AGENT_DIR` unset, so the
  script's `$HOME/.pi/agent/settings.json` and the extension's agent dir are the
  same disposable file. The plain run exits 1 only because this session sets
  `PI_CODING_AGENT_DIR` to the Preview profile while the script reads
  `$HOME/.pi/agent/settings.json`, so its "persisted" assertions read a
  different file than the extension writes. That is an environment-path
  mismatch, not a policy defect; no source file was changed for it.
- v3 `check:read-policy` → exit 0 ("All read/folder policy checks passed").
- v4 workflow suite → 2413 pass / 0 fail, exit 0.
- v5 root suite → 228 pass / 0 fail, exit 0.
- v6 `mkdir -p .pi/tmp-orchestrator-perf` → exit 0.
- Also: eval CLI byte-identical on repeat, `verify --pack-only` 1/1 (114
  files), `git diff --check` clean, index restored to the clean baseline.

### v2 follow-up (cleanest invocation)

The exact `check:policy` command passes **104/104, exit 0** with a disposable
home and NO `PI_CODING_AGENT_DIR` override:
`env -u PI_CODING_AGENT_DIR HOME=<tmp> USERPROFILE=<tmp> npm --prefix agent/extensions/workflow run check:policy`.
In that mode the script's `$HOME/.pi/agent/settings.json` and the extension's
agent dir are the same disposable file, so the persistence assertions observe
the writes. The bare run inside a Pi session still fails only because the
session sets `PI_CODING_AGENT_DIR` to the Preview profile; that is an
environment path mismatch, not a policy defect, and the disposable invocation is
the plan-mandated way to run this check.

### v2 disposition (no source change)

The check's script was left exactly as shipped. The path assumption is handled
by the invocation, not by editing the tool:

`env -u PI_CODING_AGENT_DIR HOME=<tmp> USERPROFILE=<tmp> npm --prefix agent/extensions/workflow run check:policy`
→ **104/104, exit 0**.

A bare run against the live Preview profile reads a different settings file
and/or inherits its grants, so it is not the plan's prescribed way to run this
check. No user settings were cleared or edited and no script was modified.
