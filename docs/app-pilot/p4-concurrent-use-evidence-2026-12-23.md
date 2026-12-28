# AppPilot P4 · Concurrent-use native proof — evidence record (2026-12-23)

Dated evidence record for plan step 12 of
[`.pi/plans/2026-12-23-0301-p4-concurrent-use-native-proof.md`](../../.pi/plans/2026-12-23-0301-p4-concurrent-use-native-proof.md).

> **This is a failure record, not a pass.** No run of the native concurrent-use
> proof passed. The three-run loop stopped at run 1. Every number below is
> transcribed from the retained run JSON or the retained runner log named under
> [Provenance](#provenance-and-sources), or was re-measured with a command shown
> here. Where a value was never produced, the entry says **not measured** with
> the reason.

**Repository:** `C:/Users/Lenovo/Projects/pi-worktrees/app-pilot`
**Branch:** `feature/app-pilot`
**HEAD:** `c52d46c9498caf9ad6ea994139fe6223ea76b452`

## Result at a glance

| Item | Result |
| --- | --- |
| Native concurrent-use proof | **Failed.** No passing run exists. |
| Three consecutive passes required | Not reached: run 1 of 3 failed and the loop stopped (`completedRuns: 1`, `allPassed: false`). |
| Runs 2 and 3 | **Not measured** — never started, because the loop stops at the first failed assertion. |
| Negative controls (plan steps 7-8) | Not reached. |
| Preserved delta (17 paths) | Byte-identical before the run and at note-writing time: same status and SHA-256 for all 17 paths. |
| Lingering `AppPilot.Helper.exe` | None: baseline 0 PIDs, after 0 PIDs. |

## Consent and session preconditions

Transcribed from `command.env` of the run JSON:

| Variable | Value |
| --- | --- |
| `APP_PILOT_LIVE_UI_CONSENT` | `1` |
| `APP_PILOT_CONCURRENT_USE_NATIVE` | `1` |
| `SESSIONNAME` | `Console` |

The consent gate was satisfied and the session was an interactive `Console`
session, not `Services`. A locked or interfered-with desktop is not assumed
away: the test's bounded `FOCUS`/foreground assertions are what caught it, and
they did (see the per-run table).

The idle-gate line printed by this run (exact):

```text
[idle-gate] {"idle":true,"cursor":{"x":223,"y":277},"stableMs":3000,"waitedMs":3518}
```

The idle gate only waits for a quiet pointer before the run; it does not keep a
human from moving the pointer during the run.

## Commands

The exact test-process command recorded in the run JSON (`command.exact`) and
printed in the runner log:

```text
"C:\\Program Files\\nodejs\\node.exe" C:\Users\Lenovo\Projects\pi-worktrees\app-pilot\agent\extensions\app-pilot\tests\concurrent-use-native.test.mjs
```

`command.argv` is the executable plus the test file:
`C:\Program Files\nodejs\node.exe` and
`C:\Users\Lenovo\Projects\pi-worktrees\app-pilot\agent\extensions\app-pilot\tests\concurrent-use-native.test.mjs`.

Working directory (`command.cwd`):
`C:\Users\Lenovo\Projects\pi-worktrees\app-pilot\agent\extensions\app-pilot`.

The three-run loop was driven by the registered runner
(`package.json` script `test:concurrent-use:native` →
`node scripts/test-concurrent-use-native.mjs`); its log contains the
`[helper-baseline]`, `[idle-gate]`, `[topology]`, `[sampler]`,
`[evidence-json]`, `[evidence-summary]` and `[three-run-summary]` lines. The
test itself also does a `dotnet build` of the fixture first (`Build succeeded`,
`0 Warning(s)`, `0 Error(s)`, `Time Elapsed 00:00:01.61`).

## Build identity

At run time, transcribed from `buildIdentity`, `artifacts` and `toolchain` of the
run JSON:

| Field | Value |
| --- | --- |
| `head` | `c52d46c9498caf9ad6ea994139fe6223ea76b452` |
| `diffHeadBinarySha256` (SHA-256 of `git diff HEAD --binary`) | `143425d29f85597edb1e63848513ca5c219bab524e2dc6d2be7453051c0646ef` |
| Helper exe `native/artifacts/win-x64/AppPilot.Helper.exe` | `d0cf64ebf74f763249257511121afe78a13d8d6361f00313626f63b609b6328c` |
| Native assets `native/artifacts/win-x64/app-pilot-native-assets.json` | `00cf73d88c58ade6710b166d62b48b0bcfac4673aea2c23ceec463d78ad2799b` |
| Fixture exe `native/Fixture.App/bin/Debug/net10.0-windows/Fixture.App.exe` | `c6c476498c27e8438a8568986b1e810b44ceece7a3d3321e3d5bbe9190565289` |
| `dotnet --version` / SDKs | `10.0.405` / `10.0.405 [C:\Program Files\dotnet\sdk]` |
| Node.js | `v24.22.2` |
| OS | `win32` `x64`, release `10.0.26300`, `Windows 11 Home` |

Re-checked at note-writing time: HEAD is still
`c52d46c9498caf9ad6ea994139fe6223ea76b452`; `git diff HEAD --binary | sha256sum`
is still `143425d29f85597edb1e63848513ca5c219bab524e2dc6d2be7453051c0646ef`;
the helper, native-assets and fixture exe hashes are identical to the table;
`dotnet --version` is `10.0.405`, the SDK list is
`10.0.405 [C:\Program Files\dotnet\sdk]`, `node --version` is `v24.22.2`, and
`cmd /c ver` prints `Microsoft Windows [Version 10.0.26300.10253]`.

Untracked files at run time (`buildIdentity.untracked`, 5 entries, exact):

| Path | SHA-256 at run time |
| --- | --- |
| `agent/extensions/app-pilot/scripts/test-concurrent-use-native.mjs` | `bdfba39a42d2fbefff228d849cd9539b456cd7960ba535faf97f2282992a550d` |
| `agent/extensions/app-pilot/tests/concurrent-use-native.test.mjs` | `d8f13691e7ef4a4801a2b002cea207b73c950d220423d419596335ff183ce764` |
| `docs/app-pilot/p2-click-routing-evidence-2026-12-22.md` | `f4bace49006634e2b7ba8a7cd3808fce52fafd2a693d86945e8a26d27e1e98fc` |
| `docs/app-pilot/p3-launch-attach-evidence-2026-12-22.md` | `fb057805f6ef62328f09d46707956909b8256a07157f9a6136844e118b4ea401` |
| `docs/app-pilot/p4-concurrent-use-evidence-2026-12-23.md` | `fe74aab13c2f8ea657a715f3a2aaf7282ee6baea695c7b91202f9c62299c25d7` |

The last entry is the earlier version of this note, which this row replaces; its
run-time hash above is the prior content. A file cannot contain its own digest,
so the new content's hash is not recorded here.

Intended edits (`deltaFingerprint.intendedEdits`) and additions
(`deltaFingerprint.intendedAdditions`), as recorded in the run JSON. For each
intended edit the before and after hashes were equal at run time, and they still
match the worktree now:

| Path | SHA-256 before | SHA-256 after / now |
| --- | --- | --- |
| `agent/extensions/app-pilot/README.md` | `e97da6eb308e5210fea26519990ccbdaab1098b68cab0f7325473132be7da39c` | `e97da6eb308e5210fea26519990ccbdaab1098b68cab0f7325473132be7da39c` |
| `agent/extensions/app-pilot/package.json` | `1a5118dd9eefa2964e5872fbd130f038bcd5927d2b59d2730be27fbbec983b32` | `1a5118dd9eefa2964e5872fbd130f038bcd5927d2b59d2730be27fbbec983b32` |
| `agent/extensions/app-pilot/native/Fixture.App/Program.cs` | `147a7b8f4680d05a480c5046f233a0200f74373e4d819bb4fb9354567287d339` | `147a7b8f4680d05a480c5046f233a0200f74373e4d819bb4fb9354567287d339` |

| Intended addition | SHA-256 at run time |
| --- | --- |
| `agent/extensions/app-pilot/tests/concurrent-use-native.test.mjs` | `d8f13691e7ef4a4801a2b002cea207b73c950d220423d419596335ff183ce764` |
| `agent/extensions/app-pilot/scripts/test-concurrent-use-native.mjs` | `bdfba39a42d2fbefff228d849cd9539b456cd7960ba535faf97f2282992a550d` |
| `docs/app-pilot/p4-concurrent-use-evidence-2026-12-23.md` | `fe74aab13c2f8ea657a715f3a2aaf7282ee6baea695c7b91202f9c62299c25d7` (prior version, replaced by this row) |

## Preserved-delta fingerprint

Definition (plan step 3): the start-of-build `git status --porcelain` paths
**minus** the intended edits `README.md`, `package.json`,
`native/Fixture.App/Program.cs` and minus the intended additions (the two new
test/runner files and this evidence note).

**Equality result: exact equality.** All 17 preserved paths have the same status
and the same worktree SHA-256 in the run JSON (`deltaFingerprint.preserved`) and
in the recomputation at note-writing time (`git status --porcelain` +
`sha256sum`). No path was added, removed or changed.

| Path | Status | SHA-256 (before = after) |
| --- | --- | --- |
| `agent/extensions/app-pilot/contracts.ts` | `MM` | `36afe52ac94b23448a619f1de410fc567b38b11fd9761fad63d9df86d5d557fc` |
| `agent/extensions/app-pilot/index.ts` | `MM` | `33280f9ebf7f56a20440f6232b4fe9a11c57b68ab79928d0d3c2a00a7a2450bb` |
| `agent/extensions/app-pilot/launch-flow.ts` | ` M` | `69a8988fc351a6f5e8dbba4e22022f84e5d82fa0d0d6446b93be5110de5361d1` |
| `agent/extensions/app-pilot/native/AppPilot.Helper/SemanticWorker.cs` | `MM` | `f44942057d58f49f94fa8f429934fc5e0c1836bf6a26bd05b5a2be44e86c3ea6` |
| `agent/extensions/app-pilot/native/Concurrency.Tests/Program.cs` | ` M` | `e9b7715add62b0b27958194c943bda21034a846aa32299d6625aec8d0e1ed652` |
| `agent/extensions/app-pilot/native/Observation.Tests/Program.cs` | ` M` | `5acf9450e30a57bbb18a16040ea9f05956b744d3ec0f27bbb8e020e9f69a907e` |
| `agent/extensions/app-pilot/standalone-task.ts` | `MM` | `c9f224de0844bf6c060699629fda76b43a4330169bcffc9b8fcd35680141d273` |
| `agent/extensions/app-pilot/tests/connected-workflow.test.ts` | ` M` | `3954f55ede3255996cce017f47d1301813fd285532d05682ee513c4c09ce513b` |
| `agent/extensions/app-pilot/tests/demo-flow.test.ts` | ` M` | `e7b098346beef5c17c01bb0eac9919d2e2890b435156546376c93ba24406392d` |
| `agent/extensions/app-pilot/tests/launch-flow.test.ts` | ` M` | `7a51c5b762405c41e3c06b479474add2e03b26c6312cea9a652e45bc127edb82` |
| `agent/extensions/app-pilot/tests/m2-semantic-actions.test.ts` | `MM` | `90db937db0ae5ec42285c66d2e0d27593d3ad022a866c93acefa9e64dc073bc3` |
| `agent/extensions/app-pilot/tests/standalone-surfaces.test.ts` | ` M` | `a97099bd8abc2b8d322c76c507e64a2cf0ee51a3e7b97d88f57c503e1ab94741` |
| `agent/extensions/app-pilot/windows-launch.ts` | ` M` | `4661f45d4b5ea6c23a790ddeb20ac5fb19d21e52ef95881f4aefd94a3ee47de8` |
| `docs/app-pilot/p2-click-routing-evidence-2026-12-22.md` | `??` | `f4bace49006634e2b7ba8a7cd3808fce52fafd2a693d86945e8a26d27e1e98fc` |
| `docs/app-pilot/p3-launch-attach-evidence-2026-12-22.md` | `??` | `fb057805f6ef62328f09d46707956909b8256a07157f9a6136844e118b4ea401` |
| `docs/app-pilot/readiness-baseline-2026-12-22.md` | `A ` | `98a672e9ffa216f1524158bc97e0f10d4e1b7af1e2f44e2b9ee1b8a0045f4355` |
| `scripts/verify-packages.test.mjs` | ` M` | `e72c5b77bb4b50b2015fe700b1f4aab941e9cb447bd1dc542e5973d974287dd1` |

## Per-run table

The three-run loop requires 3 consecutive passes. It completed 1 run.

| Run | Result | Exit code | Bounded first cause (exact) |
| --- | --- | --- | --- |
| 1 of 3 | **failed** | 1 | `OPERATOR_NOT_FOREGROUND at 1798007546633: foreground 7209734 is not the operator fixture 6689054 (actionPending=true; setText 1798007544199..1798007547053; invoke 1798007548260..1798007549919)` |
| 2 of 3 | **not measured** | — | Never started: `[run 1/3] failed; stopping (a failure is never retried into a pass)` |
| 3 of 3 | **not measured** | — | Never started, same reason. |

Exact runner lines and summary fields:

Exact runner lines:

```text
[run 1/3] exit 1; helpers after: none lingering (waited 735 ms)
[run 1/3] failed; stopping (a failure is never retried into a pass)
RUNNER_EXIT=1
```

Exact `[three-run-summary]` field values: `"requiredConsecutivePasses": 3`,
`"completedRuns": 1`, and `"allPassed": false` (the block's only run entry is
`runIndex: 1`, `exitCode: 1`, `passed: false`).

The run JSON records `runIndex: 1`, `result: "failed"`, `startedAt`
`2026-12-23T06:32:14.573Z`, `finishedAt` `2026-12-23T06:32:30.748Z`,
`durationMs` `16175`. The Node test report printed
`tests 1 · pass 0 · fail 1 · cancelled 0 · skipped 0 · todo 0`,
`duration_ms 22855.0724`, and the failing test's own duration `16182.9827ms`
(`✖ concurrent-use native topology and real-helper action drive on two fixture
windows` at `tests\concurrent-use-native.test.mjs:1184:3`, assertion thrown at
line `1466:16`).

## Fixtures and topology

From the `[topology]` block in the runner log and `fixtures`/`topology` in the
run JSON (exact):

| Item | Value |
| --- | --- |
| Layout | `right` |
| Work area (both fixtures) | `{left:0, top:0, right:2560, bottom:1504}` |
| Target | PID `45208`, hwnd `13569238`, rect `{left:20, top:20, right:660, bottom:540}` |
| Target `processStartUtcTicks` | `639336043386025805` |
| Operator | PID `46216`, hwnd `6689054`, rect `{left:684, top:20, right:1324, bottom:540}` |
| Operator `processStartUtcTicks` | `639336043386091443` |
| Requested positions | target `{x:20, y:20}`, operator `{x:684, y:20}` |
| Intersection area | `0` |
| `FOCUS` result | `{ok:true, foregroundWindowHandle:6689054}` |

Two distinct PIDs and top-level window handles, zero intersection area, and the
operator fixture was successfully made foreground before the actions.

## Foreground / cursor / clipboard assertion summary

| Assertion | Baseline | Final / observed | Verdict |
| --- | --- | --- | --- |
| Operator window foreground | handle `6689054` | final handle `13569238` (the target) | **failed** |
| Foreground samples | — | 369 total, 368 in bracket, 291 in flight, **208 mismatches** | **failed** |
| Pointer | `(446,554)` | `(446,554)` | unchanged |
| Clipboard sequence | `8309` (available) | `8309` (available) | unchanged |
| Clipboard hash | `e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855` (available) | same (available) | unchanged |

The 208 mismatches are the count of `foreground.samples` whose
`foregroundWindowHandle` is not the operator handle `6689054`; the runner's
`[evidence-summary]` prints the same number. `cursor.changedSampleTimestamps`
and `clipboard.changedSampleTimestamps` are both empty arrays in the run JSON.
The target's final `PROBE` reported `foregroundWindowHandle 13569238` with
cursor `(446,554)` and the same clipboard sequence/hash, matching the mismatch:
during the actions the target, not the operator fixture, was foreground.

Sampler (`sampler` in the run JSON, `[sampler]` in the log): interval `10` ms,
started `1798007544198`, stopped `1798007549926`, `totalSamples 369`,
`inBracketCount 368`, `inFlightCount 291`. Brackets: `setText`
`1798007544199..1798007547053` with an in-flight sample sent at
`1798007544229`; `invoke` `1798007548260..1798007549919` with an in-flight
sample sent at `1798007548274`. The run was not failed for lack of an
in-flight sample; it was failed by the foreground assertion.

## Counter deltas observed

| Counter | Baseline | After | Delta |
| --- | ---: | ---: | ---: |
| Target `inputChangeCount` (setText) | 0 | 2 | 2 |
| Target `buttonClickCount` (invoke) | 0 | 1 | 1 |
| Operator `inputText` | `""` | `""` | unchanged |
| Operator `inputChangeCount` / `buttonClickCount` / `keyDownCount` | 0 / 0 / 0 | 0 / 0 / 0 | unchanged |

The setText delta of 2 was recorded and investigated, not rounded to 1. The
`deltaInvestigation` text, verbatim:

```text
inputChangeDelta 2 > 1: WinForms raises TextChanged per text mutation, not per action. Exactly once is evidenced by the single setText receipt (verified=true, length=39, valueDigest=d2eeb620ceaf8dd01519c5939cee0cac532d212cfbb6a2eb0b715090a3323f20) plus the exact final value "AP-c2080142-5827-4eb6-bc3d-690248bcae26"; no second setText was issued.
```

The target's final text was `AP-c2080142-5827-4eb6-bc3d-690248bcae26` (the
setText token). The setText view was `lsv_e7c5dbaf61bd75349a71b226`; the invoke
used view `lsv_2d2477db1471b91db5f1fa17` and button node
`b61ad21971d27b2c89b3b30d94c8d576be00bbf8ee014ba92d11bc52a8451b35`
(`sceneRevision c6f04ef6c5947b283855c7f57d630ed698ef9ea8d69a5fe6b8f9d5da4ec6e636`).

## Negative controls

**Not reached.** `negativeControls` and `negativeControlCodes` are `null` in the
run JSON, and `staleView` is `null`, because the run failed before plan steps 7
and 8. No negative-control code (`RESERVATION_BUSY`, `REFRESH_REQUIRED`,
`EMERGENCY_CONTROL_UNAVAILABLE`, …) was produced, so none is recorded. They are
not fabricated or assumed.

## Release results

| Action | `releaseVerified` | `targetUsable` | `reservationState` |
| --- | --- | --- | --- |
| `setText` | `true` | `true` | `released` |
| `invoke` | `true` | `true` | `released` |

Both action replies were `status: "ok"`, `delivery: "local-semantic"`,
`verified: true`. `release.firstReservation` and `release.thirdReservation` are
`null` (**not measured**): the reservation-driver controls were not reached.
The release results do **not** make the run a pass: the foreground assertion
failed and the negative controls never ran.

## Helper cleanup

From the run JSON `lingeringHelpers` (`available: true`, `clean: true`,
`lingering: []`): baseline `[]` at `2026-12-23T06:32:12.072Z`, after `[]` at
`2026-12-23T06:32:30.747Z`. The three-run summary's post-wait check is also
empty (`[]` at `2026-12-23T06:32:35.743Z`, `waitedMs: 735`).

`row10-baseline.txt`, captured before the loop:

```text
BASELINE_AT=2026-12-23T06:29:48Z
AppPilot.Helper.exe PIDs: (none)
```

The runner log's `[helper-baseline]` matches the JSON:
`{"available":true,"pids":[],"at":"2026-12-23T06:32:12.072Z"}`. No helper
lingered.

## Bounded first cause and product-gap entry

`firstCause`, verbatim from the run JSON:

```text
OPERATOR_NOT_FOREGROUND at 1798007546633: foreground 7209734 is not the operator fixture 6689054 (actionPending=true; setText 1798007544199..1798007547053; invoke 1798007548260..1798007549919)
+ actual - expected

+ 7209734
- 6689054
```

`productGap.entry`, verbatim from the run JSON (`productGap.recorded: true`):

```text
P4 concurrent-use native proof, run 1: OPERATOR_NOT_FOREGROUND at 1798007546633: foreground 7209734 is not the operator fixture 6689054 (actionPending=true; setText 1798007544199..1798007547053; invoke 1798007548260..1798007549919)
+ actual - expected

+ 7209734
- 6689054
```

The first cause is bounded: while the target actions were pending, foreground
was window handle `7209734`, not the operator fixture `6689054` (whose own
`FOCUS` had returned `ok: true` earlier). No assertion was relaxed, no
exclusion was widened, no mock was substituted, and the failed run was not
retried into a pass.

## Claim boundary

`claimBoundary`, verbatim from the run JSON:

> A fixture pass is not a Notepad or third-party-app qualification; this proves only the disposable two-window fixture scenario.

This record is weaker than a fixture pass: the fixture scenario did not pass.
Nothing here qualifies stock Notepad, WPS or any third-party app, and nothing
here is a release qualification.

## Provenance and sources

| Source | What it supplied |
| --- | --- |
| `C:\Users\Lenovo\AppData\Local\Temp\app-pilot-concurrent-native-uaRgo9\p4-concurrent-use-run-evidence.json` | Command and env, build identity, preserved fingerprint (17), intended edits/additions, artifacts, toolchain, fixtures/topology, foreground/cursor/clipboard, counters, target/operator, negative controls (null), release, sampler, stale view (null), helper cleanup, first cause, product gap and claim boundary. |
| `%TEMP%\row10-logs\row10-three-run-attempt2.log` | `[helper-baseline]`, `[idle-gate]`, `[topology]` (including process start ticks), `[investigation]`, `[sampler]`, `[evidence-json]`, `[evidence-summary]`, Node test report, assertion stack and `[three-run-summary]`. |
| `%TEMP%\row10-logs\row10-baseline.txt` | Helper PID baseline before the loop (`none`, at `2026-12-23T06:29:48Z`). |
| `git status --porcelain`, `sha256sum`, `git diff HEAD --binary` (piped to `sha256sum`), `dotnet --version`, `dotnet --list-sdks`, `node --version`, `cmd /c ver` run at note-writing time | Preserved-path equality recheck and current build-artifact/toolchain values; all matched the run JSON, so only one value is shown per row above. |

No value in this record was invented or carried over from an earlier run: every
entry is from the JSON, the log, or a command that was re-run now.
