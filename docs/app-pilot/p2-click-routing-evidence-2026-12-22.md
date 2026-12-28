# P2 · Click-routing contract — verification evidence (2026-12-22)

Successor note to [readiness-baseline-2026-12-22.md](readiness-baseline-2026-12-22.md)
(the dated P1 record). The P1 record and its numbers are unchanged.

- Plan: `.pi/plans/2026-12-22-0930-p2-click-routing-contract.md` (step 10).
- Repository: `C:/Users/Lenovo/Projects/pi-worktrees/app-pilot`, branch `feature/app-pilot`,
  HEAD `c52d46c9498caf9ad6ea994139fe6223ea76b452`.
- Working directory for every command below: `agent/extensions/app-pilot`.
- Nothing was reset, stashed, checked out, restored or committed. The uncommitted
  delta and this note stay in the worktree.

## Native artifact identity

Derived with `sha256sum` and with
`validateNativeBundle('native/artifacts/win-x64/AppPilot.Helper.exe')` from
`native-assets.ts`.

| Item | P2 post-change (current) | P1 pre-change |
| --- | --- | --- |
| `AppPilot.Helper.exe` SHA-256 | `d0cf64ebf74f763249257511121afe78a13d8d6361f00313626f63b609b6328c` | `d0cf64ebf74f763249257511121afe78a13d8d6361f00313626f63b609b6328c` |
| `AppPilot.Helper.dll` SHA-256 | `b1ce6b03b90af134bfb3de47cdd1c8142bafed87ea1a6a3d9ad47298438f2765` | `2f6f2cb5156ddb30cf6a9b06e9e235f148c03ecb3aa960c386c6bdddc3051c18` |
| `manifestDigest` | `32b07bbaf836b994484ee08617ac65185281c9e22bb95a3c93e378fa2f451ba6` | no digest (validation failed: `NATIVE_ASSET_INVALID: native asset manifest journal host contract mismatch`) |
| Manifest file count | `252` (the `win-x64` directory holds 254 entries: the 252 manifest files plus `app-pilot-native-assets.json` and `app-pilot-build-metadata.json`) | `251` manifest files / `253` directory entries |
| `journalHost` | `AppPilot.JournalHost.exe` | `null` (no `AppPilot.JournalHost.exe` present) |
| Capabilities | `observe`, `capture`, `input`, `cleanup` | `observe`, `capture`, `input`, `cleanup` |

The `.exe` apphost staying byte-identical is expected: the publish is
self-contained with `PublishSingleFile=false` (the ~162 KB apphost does not embed
the managed assembly). The changed `.dll` is the real-recompile proof; the P1
rebuild had republished byte-identical helper files.

Raw validation output:

```json
{
  "manifestDigest": "32b07bbaf836b994484ee08617ac65185281c9e22bb95a3c93e378fa2f451ba6",
  "journalHost": "AppPilot.JournalHost.exe",
  "files": 252,
  "capabilities": ["observe", "capture", "input", "cleanup"]
}
```

## Commands run

### 1. `npm run typecheck`

Exit `0`, no diagnostics (`tsc --noEmit -p tsconfig.json`).

### 2. Focused suite

```bash
node --experimental-strip-types --test tests/m2-semantic-actions.test.ts tests/standalone-task.test.ts tests/standalone-surfaces.test.ts tests/input-binding.test.ts tests/local-semantic-dispatch.test.ts tests/execution-route.test.ts tests/execution-route-step-start.test.ts
```

Aggregate: **105 tests, 105 pass, 0 fail, 0 cancelled, 0 skipped, 0 todo**, exit
`0`, duration `10658.4382 ms`.

Per file (each file also run alone with the TAP reporter; counts sum to 105):

| File | Tests | Pass | Fail | Skipped | Exit |
| --- | --- | --- | --- | --- | --- |
| `tests/m2-semantic-actions.test.ts` | 17 | 17 | 0 | 0 | 0 |
| `tests/standalone-task.test.ts` | 20 | 20 | 0 | 0 | 0 |
| `tests/standalone-surfaces.test.ts` | 37 | 37 | 0 | 0 | 0 |
| `tests/input-binding.test.ts` | 11 | 11 | 0 | 0 | 0 |
| `tests/local-semantic-dispatch.test.ts` | 9 | 9 | 0 | 0 | 0 |
| `tests/execution-route.test.ts` | 9 | 9 | 0 | 0 | 0 |
| `tests/execution-route-step-start.test.ts` | 2 | 2 | 0 | 0 | 0 |

### 3. `npm test`

**Exit `1`.** Summary: **666 tests, 658 pass, 3 fail, 5 skipped, 0 cancelled,
0 todo**, duration `21694.6911 ms` (P1: 658 tests, 652 pass, 3 fail, 3 skipped;
the 8 extra tests are this milestone's new tests).

The three failures, verbatim names and classification:

1. `tests/demo-flow.test.ts:173` — **a launch refusal is bounded and creates no
   process** (`8061.2146 ms`): `AssertionError`, actual
   `LAUNCH_HANDOFF_REQUIRES_ATTACH`, expected `LAUNCH_ENTRY_UNKNOWN`.
   **P1-documented** (the launch-refusal finding owned by P3; P1 recorded the
   same finding with actual `LAUNCH_CORROBORATION_FAILED`, which shows the code
   is environment-dependent while the finding is the same).
2. `tests/provision-app-pilot-test.test.ts:255` — **the second run is an
   idempotent no-op that reuses one backup** (`1396.7586 ms`): `ACL_FAILED`,
   `icacls …\hosted-payload.cjs failed (1337): *DESKTOP-LB81E3O\Lenovo: The
   security ID structure is invalid.` **P1-documented** sandbox `icacls … (1337)`
   case.
3. `tests/provision-app-pilot-test.test.ts:291` — **normal-profile backup
   restores extension copies and the exact settings fields** (`3619.5424 ms`):
   same `ACL_FAILED` / `icacls … (1337)` cause. **P1-documented** sandbox case.

No other failure. The five skips are the P1 pre-existing skips and skip reasons
(no native executable/journal in this checkout, two legacy managed-child reader
cases, two native debug guest worker cases). The once-seen order-dependent
`standalone-surfaces` failure ("refusals are self-describing",
created-cleanup-uncertain) **did not recur**: that test passed in both the
focused run and the full run.

### 4. `node scripts/test-concurrent-use.mjs --offline`

Exit `0`. **21 tests, 20 pass, 0 fail, 1 skipped, 0 cancelled, 0 todo**,
duration `2280.9247 ms`. The skip is
`real native guest worker process authenticates over the pinned framed transport without touching the desktop`
(reason: `native debug guest worker not built in this checkout`). The offline
concurrency harness, negative controls, M3 descriptor/watchdog/lease cases,
worker protocol and second-process transport all passed.

## New tests and their pre-change verdicts

Pre-change means the delta as staged (`git show :<path>`), i.e. before this P2
work. It was derived from the staged source and the plan's stated expectation,
not re-run: reverting the worktree is forbidden in this milestone. Every test
below passes now.

### Routing matrix and host tests (`tests/m2-semantic-actions.test.ts`)

| Test | Pre-change verdict | Basis |
| --- | --- | --- |
| a node-addressed click resolves one closed UIA pattern and patternless controls refuse | **FAIL** — file-level failure: `classifyClickRoute` did not exist/export, so the module import fails; the `resolveClickSemantics` assertions themselves already passed | staged `index.ts` had `resolveClickSemantics` but no `classifyClickRoute` |
| click routing matrix: one documented decision from the observed control and the view kind | **FAIL** — `TypeError: classifyClickRoute is not a function` (`classifyClickRoute` did not exist) | same |
| model-facing click on a node runs the control's UIA pattern in the background, never the foreground pointer | **FAIL** at setup: `setupHost` had no `declineForeground` option and `seedFixture` had no patternless `Fixture text` node | test-helper diff |
| patterned node click stays on the background UIA route and reports the resolved operation | **FAIL** — `'click' !== 'invoke'` on `details.operation`, then `requestedAction` was absent (`undefined !== 'click'`) | staged gate/response used `requestedAction` |
| patternless node click reaches the foreground path and a declined takeover refuses before any semantic dispatch | **FAIL** at setup (no `declineForeground`, no `Fixture text`); the foreground branch itself existed | test-helper diff |
| a node removed from the semantic view refuses `LOCAL_NODE_STALE` with zero reservations | **PASS** (regression guard): a missing node already routed to the semantic block, which refused `LOCAL_NODE_STALE` before reserving | staged `index.ts` routing |

### Sealed-plan consistency tests (`tests/m2-semantic-actions.test.ts`)

| Test | Pre-change verdict |
| --- | --- |
| sealed plan: a node click is persisted and dispatched as the resolved invoke operation | **FAIL** — proposal and dispatch receipts named `click`, so `proposalReceipt.operation === "invoke"` fails `'click' !== 'invoke'` (and `exactAction` was the click canonical) |
| sealed plan: an expander node click persists expand and dispatches an expand-collapse request | **FAIL** — `proposalReceipt.operation` was `click`, expected `expand` (`'click' !== 'expand'`) |
| sealed plan: a step that only authorizes observe and click refuses a resolved invoke with `OPERATION_OUTSIDE_STEP` before reserve or dispatch | **FAIL** — `gateEffect` received `operation: "click"`, which the step ceiling allowed, so propose returned `EFFECT_PROPOSED` instead of `OPERATION_OUTSIDE_STEP` |
| sealed plan: the literal observe+invoke step refuses a click intent at the view-source pre-check before reserve or dispatch | **FAIL** at `proposalReceipt.operation === "invoke"` (`'click' !== 'invoke'`); the view-source pre-check itself was unchanged and already refused with `PLAN_STEP_VIEW_SOURCE_MISSING` |

`tests/standalone-surfaces.test.ts` extends the existing test
**canonicalEffectAction is the one persisted action for capture and input**
(pre-change verdict of the new assertions: **FAIL** for
`canonicalEffectAction(plan, "native-action", "click", "step-open", { action: "click", nodeId: "node-a" }) === undefined`,
because the staged `SEMANTIC_NODE_ACTIONS` contained `click` and returned a canonical; the coordinate-click and invoke-vs-expand inequality assertions already held).

### Native tests

| Test | Pre-change verdict |
| --- | --- |
| `native/Concurrency.Tests/Program.cs` — `RunFailureClassificationTests` (6 matrix cases: `(false, invoke, LOCAL_NODE_STALE)`, `(false, invoke, LOCAL_UI_TIMEOUT)`, `(true, invoke, LOCAL_UI_TIMEOUT)`, `(true, set-value, LOCAL_VALUE_BINDING_MISMATCH)`, `(false, invoke, null)`, `(false, read, LOCAL_UI_TIMEOUT)`) | **FAIL** — `SemanticWorkerHost.ClassifyRunFailure` did not exist, so the test project does not compile. This is genuine failing-before coverage; no already-passing assertion is claimed. |
| `native/Observation.Tests/Program.cs` — `TestSemanticNodeIdentity` (chrome menu `NodeRef` accepted under the editor-A lease; tab-B accepted after re-observe; chrome `DocumentRef` refused `LEASE_SCOPE_MISMATCH`; sibling-window `NodeRef` refused `LOCAL_NODE_STALE`; stale scene refused `LOCAL_SCENE_STALE`; fabricated `NodeRef` refused `LOCAL_NODE_STALE` with status `denied`; `--modal` outside node refused `LOCAL_MODAL_PRESENT`) | **FAIL** — before the `NodeRef` relaxation the exact chrome node was rejected with `LOCAL_DOCUMENT_IDENTITY_CHANGED`; the fabricated-`NodeRef` case also reported status `error` rather than `denied` before the `dispatched` classification. |

The native suites were not re-run in this row (`dotnet` runs are not among the
commands this row names); their pre-change verdicts above are recorded from the
plan's failing-before procedure and the staged/HEAD source.

## Fingerprint

`git diff HEAD | sha256sum` (captured before this note was created; the note is
untracked so it does not change the hash):

```text
e8193f889f7cc539c3229200c71e4c7ae40be82f89c3ff570fa95631c38ecc16
```

`git status --porcelain` at that point:

```text
 M agent/extensions/app-pilot/README.md
MM agent/extensions/app-pilot/contracts.ts
MM agent/extensions/app-pilot/index.ts
MM agent/extensions/app-pilot/native/AppPilot.Helper/SemanticWorker.cs
 M agent/extensions/app-pilot/native/Concurrency.Tests/Program.cs
 M agent/extensions/app-pilot/native/Fixture.App/Program.cs
 M agent/extensions/app-pilot/native/Observation.Tests/Program.cs
MM agent/extensions/app-pilot/standalone-task.ts
MM agent/extensions/app-pilot/tests/m2-semantic-actions.test.ts
 M agent/extensions/app-pilot/tests/standalone-surfaces.test.ts
A  docs/app-pilot/readiness-baseline-2026-12-22.md
```

After this note was written, `git status --porcelain` additionally lists
`?? docs/app-pilot/p2-click-routing-evidence-2026-12-22.md`; the `git diff HEAD`
hash is unchanged.

## Claim boundary

node-addressed click routing is automated-verified; nothing is live-qualified and product-roadmap M2 is unchanged.
