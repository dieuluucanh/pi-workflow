# AppPilot P3 · Launch/attach truth — evidence note (2026-12-22)

Successor evidence note for the P3 milestone. Plan:
`.pi/plans/2026-12-22-1259-p3-launch-attach-truth.md`, **plan hash `a195b817`**.

This note records the pre-change baseline for the P3 work. It is a dated,
read-only record: it does not establish live UI support or release readiness.

> **Dated baseline, not a live qualification.** Every count below is pasted
> from the command's own summary output on 2026-12-22 in this worktree. No
> count is remembered or estimated.

**Repository:** `C:/Users/Lenovo/Projects/pi-worktrees/app-pilot`
**Branch:** `feature/app-pilot`
**HEAD:** `c52d46c9498caf9ad6ea994139fe6223ea76b452`
**Artifact state:** the native artifact was rebuilt and validated in P2
(`manifestDigest 32b07bba…1ba6`, helper dll `b1ce6b03…8765`, sdk `10.0.405`,
252 manifest files); no rebuild happened in this P3 row.

The dated P1 baseline
[`readiness-baseline-2026-12-22.md`](./readiness-baseline-2026-12-22.md) is
**not** rewritten by this note; it remains the P1 record as captured.

## Environment

| Fact | Value |
| --- | --- |
| Node.js | `v24.22.2` |
| OS | Windows, `MINGW64_NT-10.0-26300` (`DESKTOP-LB81E3O`), x86_64, MSYS 3.6.7 |

## Pre-change baseline

### 1. Focused launch suites

Run from `agent/extensions/app-pilot`:

```text
node --experimental-strip-types --test tests/launch-flow.test.ts tests/launch-candidates.test.ts tests/launch-catalog.test.ts tests/launch-interlock.test.ts tests/windows-launch-parsers.test.ts tests/target-identity.test.ts tests/demo-flow.test.ts tests/standalone-surfaces.test.ts
```

Combined summary (as printed by the runner):

```text
ℹ tests 139
ℹ suites 0
ℹ pass 138
ℹ fail 1
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 19061.199
```

Exit status: `1`.

Per-file totals (each file also run on its own so the per-file summary is
exact):

| File | tests | pass | fail | cancelled | skipped | todo | exit |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `tests/launch-flow.test.ts` | 25 | 25 | 0 | 0 | 0 | 0 | 0 |
| `tests/launch-candidates.test.ts` | 9 | 9 | 0 | 0 | 0 | 0 | 0 |
| `tests/launch-catalog.test.ts` | 11 | 11 | 0 | 0 | 0 | 0 | 0 |
| `tests/launch-interlock.test.ts` | 10 | 10 | 0 | 0 | 0 | 0 | 0 |
| `tests/windows-launch-parsers.test.ts` | 2 | 2 | 0 | 0 | 0 | 0 | 0 |
| `tests/target-identity.test.ts` | 20 | 20 | 0 | 0 | 0 | 0 | 0 |
| `tests/demo-flow.test.ts` | 25 | 24 | 1 | 0 | 0 | 0 | 1 |
| `tests/standalone-surfaces.test.ts` | 37 | 37 | 0 | 0 | 0 | 0 | 0 |
| **Sum** | **139** | **138** | **1** | **0** | **0** | **0** | |

### 2. Carried demo-flow failure

Test `a launch refusal is bounded and creates no process`
(`tests/demo-flow.test.ts:173`):

```text
✖ a launch refusal is bounded and creates no process (6699.5189ms)
  AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:
  + actual - expected

  + 'LAUNCH_HANDOFF_REQUIRES_ATTACH'
  - 'LAUNCH_ENTRY_UNKNOWN'

      at TestContext.<anonymous> (file:///C:/.../tests/demo-flow.test.ts:187:12)
```

- **Observed refusal code: `LAUNCH_HANDOFF_REQUIRES_ATTACH`.**
- Expected by the test: `LAUNCH_ENTRY_UNKNOWN`.
- The P1 baseline recorded a different observed code for this same test
  (`LAUNCH_CORROBORATION_FAILED`). The code is recorded here as observed; the
  P1 note is left as written.

### 3. Extension `npm test`

Run from `agent/extensions/app-pilot`:

```text
npm test
```

(`test` → `test:unit` → `node --experimental-strip-types --test` over the full
unit file list, after the `pretest:unit` hosted-payload/protected-host build
checks.)

```text
ℹ tests 666
ℹ suites 0
ℹ pass 660
ℹ fail 3
ℹ cancelled 0
ℹ skipped 3
ℹ todo 0
ℹ duration_ms 22773.3546
```

Exit status: `1`.

Failing tests:

1. `a launch refusal is bounded and creates no process` (the carried
   demo-flow finding above: actual `LAUNCH_HANDOFF_REQUIRES_ATTACH`,
   expected `LAUNCH_ENTRY_UNKNOWN`).
2. `the second run is an idempotent no-op that reuses one backup`
   (`tests/provision-app-pilot-test.test.ts:268`): first cause
   `ACL_FAILED` — `icacls ...\deploy\app-pilot\hosted-payload.cjs failed
   (1337): *DESKTOP-LB81E3O\Lenovo: The security ID structure is invalid.`
3. `normal-profile backup restores extension copies and the exact settings
   fields` (`tests/provision-app-pilot-test.test.ts:312`): same first cause,
   `ACL_FAILED` with `icacls ... (1337)`.

Skipped (3):

- `native lifecycle integration is skipped unless a real published executable is present` — `APP_PILOT_HELPER_EXE` not set; no built native executable available.
- `test profile provisions an ACL-protected deployment the real reader accepts` — the legacy managed-child reader (`workflow/app-pilot-child-selection.ts`) is not part of this extraction.
- `an unlocked fixture deployment is refused as WRITABLE_DEPLOYMENT` — same legacy managed-child reader reason.

### 4. Repository root `npm test`

Run from the repository root:

```text
npm test
```

(`node --test scripts/check-gallery.test.mjs scripts/status.test.mjs
scripts/release.test.mjs scripts/release-gate.test.mjs
scripts/verify-packages.test.mjs scripts/audit-orchestrator-loops.test.mjs
scripts/app-pilot-profile.test.mjs scripts/app-pilot-launch.test.mjs`)

```text
ℹ tests 243
ℹ suites 0
ℹ pass 242
ℹ fail 1
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 1073.2796
```

Exit status: `1`.

Failing test (non-sandbox): `native distribution gate distinguishes source
pack from a verified complete helper closure`
(`scripts/verify-packages.test.mjs:157`, assertion at line 168):

```text
AssertionError [ERR_ASSERTION]: Expected values to be strictly deep-equal:
+ actual - expected

+ [
+   'native distribution manifest contract is invalid',
+   'native distribution build metadata does not match its asset manifest'
+ ]
- []

      at TestContext.<anonymous> (file:///C:/.../scripts/verify-packages.test.mjs:168:10)
```

First cause recorded exactly: the native distribution manifest contract is
reported invalid and the build metadata does not match its asset manifest.
This is not an artifact-state problem: the native artifact was rebuilt and
validated in P2 (`manifestDigest 32b07bba…1ba6`, helper dll `b1ce6b03…8765`,
sdk `10.0.405`, 252 manifest files) and no rebuild happened in this P3 row.
The real cause is the stale synthetic sdk fixture in
`scripts/verify-packages.test.mjs` (`sdk: "10.0.404"` while
`scripts/verify-packages.mjs` requires `10.0.405`); the fixture is now repaired
in this worktree and the root suite passes `243/243`. It is **not** the documented
sandbox `icacls` case and is not dismissed as noise here.

## Sandbox expectations

Only the documented sandbox `icacls ... (1337)` Windows ACL failures are
expected/allowed in this environment. They are the two
`provision-app-pilot-test` cases above. Everything else recorded here
(the demo-flow launch-refusal code mismatch and the root native distribution
gate failure) is reported as observed, with its first cause.

## Coverage audit (plan step 2)

The audit is against the pre-change source in this worktree. The four helper
sites are exact in `agent/extensions/app-pilot/launch-flow.ts`:
`:452` (packaged instance detected before activation), `:594` (packaged variant
running before a classic launch), `:643` (create-uncertain then an instance is
running) and `:662` (the `handoffOutcome` return; `handoffOutcome` is defined at
`:653`).

Every `existing` claim below was confirmed by reading the named test, not by
grep alone, and the suites were run:

```text
node --experimental-strip-types --test tests/launch-flow.test.ts
  -> tests 25, pass 25, fail 0, cancelled 0, skipped 0, exit 0
node --experimental-strip-types --test tests/launch-candidates.test.ts tests/launch-catalog.test.ts tests/target-identity.test.ts tests/windows-launch-parsers.test.ts
  -> tests 42, pass 42, fail 0, cancelled 0, skipped 0, exit 0
node --experimental-strip-types --test tests/standalone-surfaces.test.ts
  -> tests 37, pass 37, fail 0, cancelled 0, skipped 0, exit 0
```

`tests/demo-flow.test.ts` was not run for this audit: no row below relies on
it, and its carried failure (`a launch refusal is bounded and creates no
process`, `tests/demo-flow.test.ts:173`) is already recorded above.

| Audit case | Existing / new / not applicable | Exact test name (file:line) | Evidence that the claim is true |
| --- | --- | --- | --- |
| a. created-and-stopped child followed by a later packaged window | existing | `a classic launch that hands off to the packaged app is stopped and reported for attach` (`tests/launch-flow.test.ts:446`) | The port creates a classic child that has exited (`createdExited: true`), returns no classic windows, and its `packaged.running()` returns the existing packaged process on the second call. The test asserts `LAUNCH_HANDOFF_REQUIRES_ATTACH`, delivery `created-and-stopped`, and `stops === [[PID, TICKS]]`. The cleanup-uncertain sibling is `an unproved classic handoff stop is reported as cleanup-uncertain` (`tests/launch-flow.test.ts:493`). The windowless variant is not covered (rows h/i). |
| b. pre-existing instance handed off to attach (never stopped) | existing | `an already-running classic app is handed off for attach instead of relaunched` (`tests/launch-flow.test.ts:184`) | Asserts `LAUNCH_HANDOFF_REQUIRES_ATTACH`, `created.length === 0` and `stops.length === 0`. For a packaged pre-existing instance, `packaged activation uses the fixed package identity, never stops an existing instance, and cleans only the created process` (`tests/launch-flow.test.ts:517`) asserts zero activations and zero stops for the `running` case. |
| c. reused PID refused by start-ticks binding | existing | `stopOwnedLaunch refuses a reused pid and needs independent stop proof` (`tests/launch-flow.test.ts:386`) | The inspection reports different start ticks for the owned pid; assertion at `:389` is `LAUNCH_STOP_IDENTITY_MISMATCH` and the recorded stops stay empty. `corroboration mismatch, missing inspection and a pid reused after creation are never a pass` (`tests/launch-flow.test.ts:370`) also covers a post-create start-ticks mismatch (`LAUNCH_CORROBORATION_FAILED`). |
| d. packaged vs classic identity mismatch | existing (partially) | `packaged activation uses the fixed package identity, never stops an existing instance, and cleans only the created process` (`tests/launch-flow.test.ts:517`), assertion at `:588` | A packaged inspection reporting a different `packageFamily` refuses `LAUNCH_PACKAGED_IDENTITY` (`:588`; elevation gives the same code at `:595`). The probe layer is covered by `probe identityKind is validated, never guessed, and package facts are all-or-nothing` (`tests/target-identity.test.ts:111`), assertion at `:124` (`identityKind: "win32"` with packaged facts -> `TARGET_PROBE_INVALID`). Gap: no test feeds a classic-shaped window record to a packaged entry (or the reverse) through `chooseLaunchWindow`, so that narrow sub-case would be a new test. |
| e. ambiguous candidates refused | existing | `zero, multiple, invalid and unprobed windows are reported distinctly` (`tests/launch-flow.test.ts:338`) | Two same-lifetime windows refuse `LAUNCH_WINDOW_AMBIGUOUS` at `:347` and the created child is stopped. Packaged ambiguity is asserted at `:585`, and `launch window selection uses the exact identity predicate and a deterministic tie-break` (`tests/launch-flow.test.ts:672`) asserts `LAUNCH_WINDOW_AMBIGUOUS` at `:684`. |
| f. packaged existing instance with no window | new (added in P3) | `a packaged instance with a proved zero window count refuses without activating or stopping; one or an unavailable count still hands off (pre-change: fails)` (`tests/launch-flow.test.ts:804`) | `PackagedLaunchPort.windowCount` (`launch-flow.ts:296`) is now an optional proved count. A proved zero refuses `LAUNCH_APP_RUNNING_NO_WINDOW` with zero activations and zero stops; `windowCount: 1` and an unavailable/absent count still hand off (`LAUNCH_HANDOFF_REQUIRES_ATTACH`). |
| g. classic-branch helper site `launch-flow.ts:594` | existing | `a pre-existing packaged instance is attached instead of relaunching the classic entry` (`tests/launch-flow.test.ts:472`) | A classic launch whose packaged variant is already running refuses `LAUNCH_HANDOFF_REQUIRES_ATTACH` and creates nothing. The `windowCount: 0` branch is covered by `classic-branch helper sites report a windowless packaged variant before launch, after an uncertain create, and at handoff (pre-change: no-window halves fail)` (`tests/launch-flow.test.ts:858`). |
| h. classic-branch helper site `launch-flow.ts:643` | new (the handoff half is existing) | `a classic create that exits before start ticks reports a handoff when the app is running` (`tests/launch-flow.test.ts:657`) covers the handoff | `LaunchCreateUncertain("created-and-stopped")` followed by a running instance returns `LAUNCH_HANDOFF_REQUIRES_ATTACH` with delivery `created-and-stopped`. The same site with `windowCount: 0` (`LAUNCH_APP_RUNNING_NO_WINDOW`, delivery `created-and-stopped`) is covered by `classic-branch helper sites report a windowless packaged variant before launch, after an uncertain create, and at handoff (pre-change: no-window halves fail)` (`tests/launch-flow.test.ts:858`). |
| i. classic-branch helper site `launch-flow.ts:662` (`handoffOutcome`) | existing | `a classic launch that hands off to the packaged app is stopped and reported for attach` (`tests/launch-flow.test.ts:446`) | The packaged instance found after the created child exited is returned by `handoffOutcome`, which stops the owned child and returns `LAUNCH_HANDOFF_REQUIRES_ATTACH` with delivery `created-and-stopped` at `:662`. The windowless handoff variant is covered by `classic-branch helper sites report a windowless packaged variant before launch, after an uncertain create, and at handoff (pre-change: no-window halves fail)` (`tests/launch-flow.test.ts:858`). |
| j. `LAUNCH_CREATE_UNCERTAIN`, delivery split and guidance | partially existing / partially new | Delivery split: `a create that may have spawned carries its proved delivery across the port boundary` (`tests/launch-flow.test.ts:157`); `the unavailable production ports and an uncertain create never claim a launch` (`tests/launch-flow.test.ts:429`); packaged activation uncertainty in `a packaged handoff is reported for attach and activation uncertainty is never a proved no-create` (`tests/launch-flow.test.ts:614`). Guidance for `created-and-stopped`: `launch text distinguishes a stopped launcher from the delegated window, including unknown handoff` (`tests/standalone-surfaces.test.ts:683`). | `:157` loops both `LaunchCreateUncertain` deliveries and asserts the delivery survives the port boundary; `:429` asserts `LAUNCH_CREATE_UNCERTAIN` with `created-cleanup-uncertain`; `:614` asserts the same for a packaged activation error. At `tests/standalone-surfaces.test.ts:705` the code is `LAUNCH_CREATE_UNCERTAIN` (or `LAUNCH_HANDOFF_REQUIRES_ATTACH`) with `launchDelivery: created-and-stopped`, and `:707` asserts the text matches `/process was created.*Do not relaunch.*app_pilot_select_target/i`. The `created-cleanup-uncertain` guidance is now asserted by `create-uncertain and window-not-found guidance follows the delivery split` (`tests/launch-flow.test.ts:201`) for `LAUNCH_CREATE_UNCERTAIN` and `LAUNCH_WINDOW_NOT_FOUND`: do-not-retry/inspect `app_pilot_report`, while `created-and-stopped` names `app_pilot_select_target` and never a relaunch. `assertBoundedRefusal` (`tests/launch-flow.test.ts:59`) checks every audited refusal's `stage` is a `LifecycleStage` and its `nextAction` a value of `LAUNCH_NEXT_ACTIONS`, and `tests/demo-flow.test.ts:206` asserts `stage === "preflight"` for a configuration refusal. `a post-launch failure with unproved stop preserves created-cleanup-uncertain delivery` (`tests/standalone-surfaces.test.ts:749`) still asserts the delivery fields. |

No audit case is not applicable. Since this audit, P3 added tests for f (packaged existing instance with no window), the windowless variants at h/g/i, and the `created-cleanup-uncertain` guidance and closed `stage`/`nextAction` assertions from j. The narrow cross-kind `chooseLaunchWindow` sub-case from d remains a gap.

## Post-change re-run (plan step 9)

Re-run on 2026-12-22 in this worktree after the P3 changes, with the same
environment as the baseline above (Node.js `v24.22.2`, Windows
`MINGW64_NT-10.0-26300`). The artifact state is unchanged from P2: the native
artifact was rebuilt and validated there (`manifestDigest 32b07bba…1ba6`, helper dll `b1ce6b03…8765`,
sdk `10.0.405`, 252 manifest files), and no rebuild was performed in this P3
row.

> Every count below is pasted from the command's own summary output. Nothing is
> remembered or estimated.

### 1. Focused launch suites

The host can only attribute a standalone invocation, so the suites were run
from the repository root through a temporary junction:

```text
cmd //c "mklink /J tests agent\extensions\app-pilot\tests"
```

then, in its own call:

```text
node --experimental-strip-types --test tests/launch-flow.test.ts tests/launch-candidates.test.ts tests/launch-catalog.test.ts tests/launch-interlock.test.ts tests/windows-launch-parsers.test.ts tests/target-identity.test.ts tests/demo-flow.test.ts tests/standalone-surfaces.test.ts
```

```text
ℹ tests 145
ℹ suites 0
ℹ pass 145
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 11333.0351
```

Exit status: `0`. The junction was removed afterwards with
`cmd //c rmdir tests`.

Baseline was `tests 139 / pass 138 / fail 1`; the post-change run is
`tests 145 / pass 145 / fail 0` (`+6` tests, all passing). The carried
demo-flow failure is gone: `a launch refusal is bounded and creates no process`
(`tests/demo-flow.test.ts:176`) now observes `LAUNCH_ENTRY_UNKNOWN` as the test
expects.

#### New test names added by P3

`tests/launch-flow.test.ts` (5):

1. `create-uncertain and window-not-found guidance follows the delivery split` (`:201`)
2. `a packaged instance with a proved zero window count refuses without activating or stopping; one or an unavailable count still hands off (pre-change: fails)` (`:804`)
3. `a post-create handoff to a windowless existing instance reports the no-window fact with proved cleanup (pre-change: fails)` (`:830`)
4. `a packaged pid reused after activation refuses corroboration as cleanup-uncertain and never stops the different lifetime (pre-change: guard only)` (`:844`)
5. `classic-branch helper sites report a windowless packaged variant before launch, after an uncertain create, and at handoff (pre-change: no-window halves fail)` (`:858`)

`tests/demo-flow.test.ts` (1):

1. `a created launch with no window names the target after a proved stop and the no-retry inspection when cleanup is uncertain` (`:222`)

### 2. Extension suite

Run from the repository root:

```text
npm test --prefix agent/extensions/app-pilot
```

```text
ℹ tests 672
ℹ suites 0
ℹ pass 667
ℹ fail 2
ℹ cancelled 0
ℹ skipped 3
ℹ todo 0
ℹ duration_ms 21091.3401
```

Exit status: `1`.

Failing tests (both are the documented sandbox `icacls ... (1337)` cases):

1. `the second run is an idempotent no-op that reuses one backup`
   (`tests/provision-app-pilot-test.test.ts:255`, assertion at `:268`), first
   cause `ACL_FAILED`: `icacls ...\deploy\app-pilot\hosted-payload.cjs failed
   (1337): *DESKTOP-LB81E3O\Lenovo: The security ID structure is invalid.`
2. `normal-profile backup restores extension copies and the exact settings
   fields` (`tests/provision-app-pilot-test.test.ts:291`, assertion at `:312`),
   same first cause, `ACL_FAILED` with `icacls ... (1337)`.

Skipped (3, unchanged from the baseline): `native lifecycle integration is
skipped unless a real published executable is present` (`APP_PILOT_HELPER_EXE`
not set), `test profile provisions an ACL-protected deployment the real reader
accepts` and `an unlocked fixture deployment is refused as WRITABLE_DEPLOYMENT`
(both because the legacy managed-child reader is not part of this extraction).

Baseline was `tests 666 / pass 660 / fail 3 / skipped 3`; the post-change run is
`tests 672 / pass 667 / fail 2 / skipped 3` (`+6` tests; the demo-flow failure is
fixed; only the two sandbox ACL failures remain).

### 3. Repository root suite

Run from the repository root:

```text
npm test
```

```text
ℹ tests 243
ℹ suites 0
ℹ pass 242
ℹ fail 1
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 965.196
```

Exit status: `1`.

Failing test (non-sandbox, unchanged from the baseline): `native distribution
gate distinguishes source pack from a verified complete helper closure`
(`scripts/verify-packages.test.mjs:157`, assertion at `:168`). First cause
recorded again exactly: the native distribution manifest contract is reported
invalid and the build metadata does not match its asset manifest
(`['native distribution manifest contract is invalid', 'native distribution
build metadata does not match its asset manifest'] !== []`). This is attributable
to the stale synthetic sdk fixture in `scripts/verify-packages.test.mjs`
(`sdk: "10.0.404"` while `scripts/verify-packages.mjs` requires `10.0.405`),
not to artifact state: the native artifact was rebuilt and validated in P2
(`manifestDigest 32b07bba…1ba6`, helper dll `b1ce6b03…8765`, sdk `10.0.405`,
252 manifest files) and no rebuild happened in this P3 row. The fixture is now
repaired in this worktree and the root suite passes `243/243`. It is **not**
dismissed as baseline noise; it is not the sandbox `icacls` case either.

## Final coverage table (plan step 9)

Same audit cases as the step-2 table above, re-stated with current line
numbers. Rows that were new in P3 are now existing tests. Helper sites in
`launch-flow.ts` are now `:551` (packaged pre-activation), `:697` (packaged
variant running before a classic launch), `:753` (create-uncertain then an
instance is running) and `:779` (`handoffOutcome` return).

| Audit case | Status | Exact test name (file:line) |
| --- | --- | --- |
| a. created-and-stopped child followed by a later packaged window | existing | `a classic launch that hands off to the packaged app is stopped and reported for attach` (`tests/launch-flow.test.ts:496`); cleanup-uncertain sibling `an unproved classic handoff stop is reported as cleanup-uncertain` (`:540`) |
| b. pre-existing instance handed off to attach (never stopped) | existing | `an already-running classic app is handed off for attach instead of relaunched` (`tests/launch-flow.test.ts:240`); packaged pre-existing: `packaged activation uses the fixed package identity, never stops an existing instance, and cleans only the created process` (`:561`) |
| c. reused PID refused by start-ticks binding | existing | `stopOwnedLaunch refuses a reused pid and needs independent stop proof` (`tests/launch-flow.test.ts:438`); post-create mismatch: `corroboration mismatch, missing inspection and a pid reused after creation are never a pass` (`:422`) |
| d. packaged vs classic identity mismatch | existing (partially) | `packaged activation uses the fixed package identity, never stops an existing instance, and cleans only the created process` (`tests/launch-flow.test.ts:561`, `LAUNCH_PACKAGED_IDENTITY` at `:631` and `:638`); probe layer: `probe identityKind is validated, never guessed, and package facts are all-or-nothing` (`tests/target-identity.test.ts:111`). **Still a gap:** no test feeds a classic-shaped window record to a packaged entry (or the reverse) through `chooseLaunchWindow`. |
| e. ambiguous candidates refused | existing | `zero, multiple, invalid and unprobed windows are reported distinctly` (`tests/launch-flow.test.ts:394`); packaged/selection ambiguity: `launch window selection uses the exact identity predicate and a deterministic tie-break` (`:709`) |
| f. packaged existing instance with no window | existing (new in P3) | `a packaged instance with a proved zero window count refuses without activating or stopping; one or an unavailable count still hands off (pre-change: fails)` (`tests/launch-flow.test.ts:804`) |
| g. classic-branch helper site `launch-flow.ts:697` | existing | `a pre-existing packaged instance is attached instead of relaunching the classic entry` (`tests/launch-flow.test.ts:519`); windowless `windowCount: 0` variant in `classic-branch helper sites report a windowless packaged variant before launch, after an uncertain create, and at handoff (pre-change: no-window halves fail)` (`:858`) |
| h. classic-branch helper site `launch-flow.ts:753` | existing (new windowless half) | handoff: `a classic create that exits before start ticks reports a handoff when the app is running` (`tests/launch-flow.test.ts:697`); windowless `LAUNCH_APP_RUNNING_NO_WINDOW` with delivery `created-and-stopped`: same `:858` test |
| i. classic-branch helper site `launch-flow.ts:779` (`handoffOutcome`) | existing | `a classic launch that hands off to the packaged app is stopped and reported for attach` (`tests/launch-flow.test.ts:496`); windowless handoff variant: same `:858` test |
| j. `LAUNCH_CREATE_UNCERTAIN`, delivery split and guidance | existing | Delivery split: `a create that may have spawned carries its proved delivery across the port boundary` (`tests/launch-flow.test.ts:190`), `the unavailable production ports and an uncertain create never claim a launch` (`:481`), `a packaged handoff is reported for attach and activation uncertainty is never a proved no-create` (`:657`). Guidance: `launch text distinguishes a stopped launcher from the delegated window, including unknown handoff` (`tests/standalone-surfaces.test.ts:683`), `create-uncertain and window-not-found guidance follows the delivery split` (`tests/launch-flow.test.ts:201`), closed `stage`/`nextAction` via `assertBoundedRefusal` (`tests/launch-flow.test.ts:59`) and `tests/demo-flow.test.ts:206-207` (`stage === "preflight"`). |

No audit case is not applicable. The only remaining gap is the narrow
cross-kind `chooseLaunchWindow` sub-case of d.

## Hermeticity inventory (plan step 10)

Every `app_pilot_launch.execute(...)` call in `tests/*.ts`, at the current line
numbers after this row's edits. Name-only references (`tests/package.test.ts:108`,
`tests/standalone-task.test.ts:87/451`) are not call sites and are excluded.

**This table is the whole claim.** It does not establish suite-wide
hermeticity: a site is only listed as covered when it has an explicit
injection, and a `packagedDiscovery` that is not injected is only excused where
the injected catalog/candidates resolve the request before the discovery
branch (`index.ts:1281-1290`) can run. Anything without an injection or such a
reachability argument is marked **deferred/unverified**.

Legend:

- **injected** - the launch ports and discovery on the reached path are test
doubles.
- **repaired** - the P3 step-3 fix (empty `packagedDiscovery` plus a counting
  packaged port beside the existing process fake).
- **counting fake** - a hand-written port that counts calls so the assertion can
  prove zero (or an exact count). A throwing fake is not equivalent: cleanup
  swallows throws (`launch-flow.ts:481/494/503`), so a swallowed throw would
  look like a clean zero.
- **deferred/unverified** - no injection and no reachability argument recorded.

| # | Call site | Injected launch seams | Discovery | Classification | Assertion / reachability evidence |
| --- | --- | --- | --- | --- | --- |
| 1 | `tests/connected-workflow.test.ts:334` | `launchProcess`, `launchPackaged` | `packagedDiscovery` (empty, added in this row) | injected | `16:08 qualified connected order...` asserts `counters.created === 0`, `counters.factories === 0` and one consent prompt. |
| 2 | `tests/demo-flow.test.ts:200` | `launchProcess` (create throws), counting `launchPackaged` | `packagedDiscovery` (empty) | repaired (P3 step 3) | `a launch refusal is bounded and creates no process` asserts `LAUNCH_ENTRY_UNKNOWN`, `created === 0` and every packaged method counter `0`. |
| 3 | `tests/demo-flow.test.ts:245` | `launchCatalog`, counting `launchPackaged` | not injected; the injected catalog resolves `notepad` (`index.ts:1281-1285`), so the discovery branch is not entered. The entry is packaged, so the classic process port is not used. | injected (catalog + packaged port) | `a created launch with no window names the target after a proved stop...` asserts `stops === 1` and the delivery-split guidance; not in the plan's original list. |
| 4 | `tests/local-semantic-dispatch.test.ts:358` | `launchCatalog`, `launchProcess` (create throws), `launchPackaged` (activate throws) | not injected; catalog resolves the request | injected | Asserts `created === 0`, `foregroundSpawns === 0`, `portFactories === 0`, no prompt. |
| 5 | `tests/m4-foreground-takeover.test.ts:451` | `launchCandidates`, `launchProbe`, `launchIdentity`, counting `launchProcess` | not injected; with `launchCandidates` present the discovery branch uses those candidates (`index.ts:1288-1289`) | injected counting fake | Positive launch asserts `created === 1`. |
| 6 | `tests/m4-foreground-takeover.test.ts:464` | same host factory as #5 | same as #5 | counting fake asserted zero | Ambiguous refusal asserts `created === 0`. |
| 7 | `tests/standalone-surfaces.test.ts:664` | `launchCatalog`, `launchIdentity`, `launchProcess` (fixture fake) | not injected; catalog resolves the request (win32 entry, so no packaged port is needed) | injected | `app_pilot_launch binds a catalog app...` asserts `selectCalls === 0` and exactly one post-binding prompt. |
| 8 | `tests/standalone-surfaces.test.ts:735` | `launchCatalog`, `launchIdentity`, counting `launchProcess` (create throws `LaunchCreateUncertain`) | not injected; catalog resolves the request | counting fake | Asserts `creations === 1` for both handoff modes and `created-and-stopped` delivery. |
| 9 | `tests/standalone-surfaces.test.ts:768` | `launchCatalog`, `launchIdentity`, counting `launchProcess` (`stops`, `proveStopped` false) | not injected; catalog resolves the request | counting fake | `a post-launch failure with unproved stop...` asserts `stops === 1` and `cleanupProved === false` (count asserted exactly, not zero). |
| 10 | `tests/standalone-surfaces.test.ts:905` | counting `launchPackaged` (every method fails the test) | `packagedDiscovery` (empty) | repaired (P3 step 3) | `refusals are self-describing...` asserts delivery `none` and every packaged counter `0`. |
| 11 | `tests/standalone-surfaces.test.ts:1062` | `launchCatalog`, `launchProcess`, `launchPackaged` (running returns the existing instance) | not injected; catalog resolves the request | injected | Asserts `created === 0`, `factories === 0`, `portCalls === []`, `events === []` on the already-running refusal. |
| 12 | `tests/worker-production.test.ts:86` | `launchCatalog`, `launchProcess` (create throws), `spawnProcess` (throws) | not injected; catalog resolves the request | injected throwing guard on a worker route | The launch runs through the isolated worker backend (`workerTransportFactory` override); the host launch ports must never run. |
| 13 | `tests/worker-production.test.ts:144` | same shared `setupWorkerHost` | same | injected throwing guard on a worker route | Worker route; host launch ports unused. |
| 14 | `tests/worker-production.test.ts:193` | same shared `setupWorkerHost`, human approval denied | same | injected throwing guard on a worker route | Asserts `WORKER_LAUNCH_DENIED`, delivery `none`, `transport.requests.length === 0`. |
| 15 | `tests/worker-production.test.ts:207` | same shared `setupWorkerHost` | same | injected throwing guard on a worker route | Worker route; host launch ports unused. |
| 16 | `tests/worker-production.test.ts:222` | same shared `setupWorkerHost` (second host) | same | injected throwing guard on a worker route | Worker route; host launch ports unused. |

**Deviations from the plan's original classification, recorded as observed:**

- `tests/worker-production.test.ts` has no call counter in `setupWorkerHost`.
  Its host `launchProcess.create` throws (`"host launch must not run for a
  worker route"`) and `spawnProcess` throws. These five sites are recorded as
  throwing guards on a worker route, not as counting fakes.
- `tests/standalone-surfaces.test.ts:768` and `tests/demo-flow.test.ts:245`
  assert an exact stop count of `1`, not zero.
- `tests/demo-flow.test.ts:245` was added after the plan's list was written and
  is included here so the inventory covers every current call site.

No site in this table is deferred/unverified: each has either an explicit
injection or a recorded reachability argument. That statement is scoped to the
table; it is not a suite-wide hermeticity claim.

## P3 close-out re-run (plan step 5, 2026-12-23)

Every step-1 command was re-run in order in this worktree after the P3 close-out
edits (cross-kind selection test added; stale sdk fixture repaired). Counts are
pasted from each command's own summary output.

Artifact baseline (corrected): the native artifact was rebuilt and validated in
P2 (`manifestDigest 32b07bba…1ba6`, helper dll `b1ce6b03…8765`, sdk `10.0.405`,
252 manifest files); no rebuild happened in the P3 row.

New test name added by row 3:
`cross-kind window records prove only the exact created lifetime for packaged and classic entries (pre-change: guard only)`
(`tests/launch-flow.test.ts:738`).

### From `agent/extensions/app-pilot`

`npm run typecheck` - exit `0` (`tsc --noEmit -p tsconfig.json`, no output).

Focused eight launch suites (same file list as plan step 1):

```text
ℹ tests 146
ℹ suites 0
ℹ pass 146
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 12897.6656
```

Exit `0`. Previous post-change run was `145/145`; `+1` is the new cross-kind
test.

`npm test` (extension suite):

```text
ℹ tests 673
ℹ suites 0
ℹ pass 668
ℹ fail 2
ℹ cancelled 0
ℹ skipped 3
ℹ todo 0
ℹ duration_ms 32628.8588
```

Exit `1`. The only failures are the two sandbox ACL cases in
`tests/provision-app-pilot-test.test.ts`, both first cause `ACL_FAILED` with
`icacls ... (1337): ... The security ID structure is invalid.`:
`the second run is an idempotent no-op that reuses one backup` and
`normal-profile backup restores extension copies and the exact settings fields`.
Previous post-change run was `672` tests / `667` pass / `2` fail / `3` skipped;
`+1` test is the new cross-kind test.

`npm run test:concurrent-use:offline`:

```text
ℹ tests 21
ℹ suites 0
ℹ pass 21
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 3727.3045
```

Exit `0`.

### From the repository root

`npm test`:

```text
ℹ tests 243
ℹ suites 0
ℹ pass 243
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 1428.7991
```

Exit `0`. The stale sdk fixture failure recorded in the post-change section is
gone after the row-4 repair.

`git diff --check` - exit `0`; only CRLF replacement warnings for
`native/Observation.Tests/Program.cs`, `tests/m2-semantic-actions.test.ts` and
`scripts/verify-packages.test.mjs`.

## P3 acceptance (roadmap M2 continuation, plan step 6, 2026-12-23)

Roadmap: `.pi/plans/2026-12-23-0132-director-apppilot-m2-continuation.md`,
milestone 1 (P3 launch/attach close-out). Close-out plan:
`.pi/plans/2026-12-23-0153-p3-launch-attach-close-out.md`.

### Roadmap acceptance criteria and status

| # | Criterion | Status | Evidence |
| --- | --- | --- | --- |
| 1 | Typecheck exit 0; focused launch suites all pass; extension suite has only the two sandbox ACL failures; root suite passes after the fixture repair | **Met** | Step-5 re-run: typecheck exit `0`; focused `146/146`; extension `673` tests / `668` pass / `2` fail / `3` skipped with only the two sandbox ACL cases; root `243/243` pass / `0` fail |
| 2 | The cross-kind `chooseLaunchWindow` case is covered under the stated invariant and explicitly labelled a regression guard (or fails-before if it exposes a violation that was fixed) | **Met** | `cross-kind window records prove only the exact created lifetime for packaged and classic entries (pre-change: guard only)` (`tests/launch-flow.test.ts:738`); current code satisfies the invariant, so it is a passing regression guard, not a fails-before test |
| 3 | Every stale baseline occurrence is corrected and the note still contains no remembered counts; the root-suite failure is attributed to the stale fixture | **Met** | Searching for the old baseline term now returns no matches (exit `1`); the root-suite failure is attributed to the stale synthetic sdk fixture in `scripts/verify-packages.test.mjs`, never to artifact state. Earlier sections still contain their pasted post-change counts as historical records; the close-out block labels them explicitly as "previous" runs rather than restating them as current |
| 4 | No test launches, activates, inspects or stops a real installed app; no existing instance can be stopped by a handoff path | **Met as far as the recorded audit establishes** | Hermeticity inventory above: all 16 current `app_pilot_launch.execute(...)` call sites have an explicit injection or a recorded reachability argument, none deferred/unverified. This is scoped to that table and is not a live-launch qualification |
| 5 | No commit, reset, stash, checkout or restore: the same 18 entries remain listed and uncommitted (the P3 note is edited in place and stays untracked), plus one new test-only modification, `scripts/verify-packages.test.mjs` | **Met** | `git status --porcelain` below lists the same 18 entries plus `scripts/verify-packages.test.mjs`; no git mutation command was run in this row |

### P3-plan steps verified

P3 plan: `.pi/plans/2026-12-22-1259-p3-launch-attach-truth.md`. All ten steps
(1–10) are verified on the current tree. The shared command set from step 5
covers steps 1 and 9; step 2's coverage audit and step 10's hermeticity
inventory are present in this note; steps 3–8 are exercised by the same focused
and extension suites (they are not individually re-executed beyond that set).

Counts from the close-out plan step-5 re-run block above:

- `npm run typecheck` - exit `0`, no output.
- Focused eight launch suites - `146` tests, `146` pass, `0` fail, `0` skipped.
- Extension `npm test` - `673` tests, `668` pass, `2` fail, `3` skipped.
- `npm run test:concurrent-use:offline` - `21` tests, `21` pass, `0` fail.
- Root `npm test` - `243` tests, `243` pass, `0` fail.
- `git diff --check` - exit `0` (CRLF replacement warnings only).

### Residual environment failures

Only these two cases fail, both sandbox ACL cases in
`tests/provision-app-pilot-test.test.ts`, first cause `ACL_FAILED` with
`icacls ... (1337): ... The security ID structure is invalid.`:

- `the second run is an idempotent no-op that reuses one backup`
- `normal-profile backup restores extension copies and the exact settings fields`

They are environment-only (the host sandbox rejects the ACL operation) and are
not product failures. No other failure remains.

### Launch authority

No production launch authority was widened. The P3 close-out added only a
test (`tests/launch-flow.test.ts`) and repaired a test fixture
(`scripts/verify-packages.test.mjs`); production code was not changed to grant
new launch, attach, foreground or stop ability.

### Worktree state

`git status --porcelain` (re-run while writing this record) lists 19 entries:
the same 18 entries as the baseline delta, plus the new test-only modification
`scripts/verify-packages.test.mjs`. 19 = 18 preserved + 1 new test-only entry,
so there is no difference to reconcile. The P3 evidence note itself is edited
in place and remains untracked (`??`).

```text
 M agent/extensions/app-pilot/README.md
MM agent/extensions/app-pilot/contracts.ts
MM agent/extensions/app-pilot/index.ts
 M agent/extensions/app-pilot/launch-flow.ts
MM agent/extensions/app-pilot/native/AppPilot.Helper/SemanticWorker.cs
 M agent/extensions/app-pilot/native/Concurrency.Tests/Program.cs
 M agent/extensions/app-pilot/native/Fixture.App/Program.cs
 M agent/extensions/app-pilot/native/Observation.Tests/Program.cs
MM agent/extensions/app-pilot/standalone-task.ts
 M agent/extensions/app-pilot/tests/connected-workflow.test.ts
 M agent/extensions/app-pilot/tests/demo-flow.test.ts
 M agent/extensions/app-pilot/tests/launch-flow.test.ts
MM agent/extensions/app-pilot/tests/m2-semantic-actions.test.ts
 M agent/extensions/app-pilot/tests/standalone-surfaces.test.ts
 M agent/extensions/app-pilot/windows-launch.ts
A  docs/app-pilot/readiness-baseline-2026-12-22.md
 M scripts/verify-packages.test.mjs
?? docs/app-pilot/p2-click-routing-evidence-2026-12-22.md
?? docs/app-pilot/p3-launch-attach-evidence-2026-12-22.md
```

All 19 entries are uncommitted. No commit, reset, stash, checkout or restore
was performed.

## P3 close-out re-run (repeat after the edits, 2026-12-23)

Every step-1 command was repeated in order after the close-out edits
(cross-kind selection test present; stale sdk fixture repaired). Counts are
pasted from each command's own summary output and match the block above.

Artifact baseline (corrected): rebuilt and validated in P2
(`manifestDigest 32b07bba…1ba6`, helper dll `b1ce6b03…8765`, sdk `10.0.405`,
252 manifest files); no rebuild happened in the P3 row.

New test:
`cross-kind window records prove only the exact created lifetime for packaged and classic entries (pre-change: guard only)`
(`tests/launch-flow.test.ts:738`).

### From `agent/extensions/app-pilot`

`npm run typecheck` - exit `0` (`tsc --noEmit -p tsconfig.json`, no output).

Focused eight launch suites - exit `0`:

```text
ℹ tests 146
ℹ suites 0
ℹ pass 146
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 9063.5907
```

`npm test` (extension suite) - exit `1`; the only failures are the two sandbox
ACL cases in `tests/provision-app-pilot-test.test.ts`
(`the second run is an idempotent no-op that reuses one backup`,
`normal-profile backup restores extension copies and the exact settings fields`),
both first cause `ACL_FAILED` with `icacls ... (1337): ... The security ID
structure is invalid.`:

```text
ℹ tests 673
ℹ suites 0
ℹ pass 668
ℹ fail 2
ℹ cancelled 0
ℹ skipped 3
ℹ todo 0
ℹ duration_ms 22002.5122
```

`npm run test:concurrent-use:offline` - exit `0`:

```text
ℹ tests 21
ℹ suites 0
ℹ pass 21
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 3063.9199
```

### From the repository root

`npm test` - exit `0`:

```text
ℹ tests 243
ℹ suites 0
ℹ pass 243
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 957.7294
```

`git diff --check` - exit `0`; only CRLF replacement warnings for
`native/Observation.Tests/Program.cs`, `tests/m2-semantic-actions.test.ts` and
`scripts/verify-packages.test.mjs`.

No finding beyond the two allowed sandbox ACL cases.
