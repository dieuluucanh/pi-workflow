# AppPilot standalone baseline (2026-12-18)

Reproducible baseline for [the standalone readiness plan](standalone-readiness-plan.md)
step 0.1. Captured from a non-interactive agent shell in this worktree. Facts this
shell cannot observe (DPI, monitor layout, interactive desktop, configured model)
are recorded as unavailable, never guessed.

## 1. Source identity

| Fact | Value |
| --- | --- |
| Branch | `feature/app-pilot` |
| HEAD | `ce82badc6933915a0eb61859956ad514b889f073` (`feat(app-pilot): report launch, attach and session state truthfully`) |
| Package | `@dieulc/app-pilot` `0.3.0-beta.1` |
| Staged diff fingerprint at session start | `a0b427a8cf98dcbb8a907f8a7f501df459073962a78acfaa8523ec7baae44c7a` (SHA-256 of `git diff --cached --binary`) |
| Worktree diff fingerprint at session start | `1104321d2ab8b390cce68ee90b01a0cd60c693c5741f67213328a057acecff57` (SHA-256 of `git diff --binary`; includes the untracked plan as absent) |

The staged tree contains the earlier Phase 0/1 work recorded in
[`audit-baseline.md`](audit-baseline.md): bounded observation pages, honest
action-result text, fresh node re-resolution and capture-bound advisory
grounding. This session adds the ACL principal fix, ancestry/target/expiry-bound
node verification, and a bounded host-owned record for the direct (planless)
path.

## 2. Environment

| Fact | Value |
| --- | --- |
| OS | Microsoft Windows NT 10.0.26300.0, x64 (`AMD64`) |
| Shell | PowerShell (non-interactive agent shell) |
| Node | v24.22.2 |
| npm | 11.19.1 |
| .NET SDK | 10.0.405 x64 at `C:\Program Files\dotnet` (not on this shell's `PATH`, verified `win-x64`); the earlier 10.0.405 x86 SDK at `C:\Program Files (x86)\dotnet` is also installed |
| Interactive desktop / consent / model | Not available in this session |
| DPI and monitor layout | One primary monitor `\\.\DISPLAY1`, bounds `0,0 1280x800`, 96x96 DPI (read from the desktop in this session) |
| Workflow mode | Not part of this repository extraction (no `agent/extensions/workflow`) |
| Provider capabilities | No vision broker is configured in the checked profile; `node scripts/app-pilot-launch.mjs --check` reports `VISION_UNCONFIGURED` for capture/describe |

## 3. Native artifact fingerprints (current worktree)

```text
ee2377edcbf518c4a1cda35359a0e7cd7cf72ed407ca3afbff9d6e227972068f  AppPilot.Helper.exe
baa3142084957bf6df37c92a2309e1b80653df5cbb47c52324480174355784b8  AppPilot.Helper.dll
09a5df3662ef0b247bf11d9268bdfe279f145274cc6027c36082f8b0fc1e7efa  AppPilot.JournalHost.exe
0ca628ccc7ec8489150e3e261ed30718ff3c212f69fd4c6a450f16ba569f2a9c  app-pilot-native-assets.json
4c47f52ad46b38580d35df103ffa00075a5eae2b4163d0ed024ee373409d743b  app-pilot-build-metadata.json
```

Manifest metadata: schema 3, 252 files, protocol 2, platform `win-x64`,
architecture `AMD64`, SDK `10.0.405`, self-contained, helper capabilities
`observe`, `capture`, `input`, `cleanup`. These values supersede the hashes in
`audit-baseline.md` (2026-12-13) for the current tree; they are package integrity
hashes, not code signing or remote attestation.

`AppPilot.Helper.exe` is unchanged across the 2026-12-18 rebuilds (the apphost is
deterministic). `AppPilot.Helper.dll`, the JournalHost, manifest and metadata are
from the final rebuild that includes the JournalHost ACL fix and the
case-insensitive canonical-id comparisons in `NativeInput`/`ValidateCurrent`.

## 4. Non-live checks

| Command | Result |
| --- | --- |
| `npm run typecheck` | Pass (no diagnostics) |
| `npm test` | 497 tests: 494 pass, 0 fail, 3 skipped |
| `npm run test:native` | 18 tests: 17 pass, 0 fail, 1 skipped (`APP_PILOT_HELPER_EXE` not set) |
| `npm run test:journal-native` (with `APP_PILOT_JOURNAL_HOST_EXE` set to the rebuilt host) | 16 tests: 16 pass, 0 fail |
| `npm run verify:native-package` | Pass: 341 packed files, native distribution contract. Requires a writable `npm_config_cache`; the default user cache is not writable from this shell |
| `npm run test:runtime` | Not re-run in this capture (last recorded 65/65 pass in `audit-baseline.md`) |
| `node scripts/app-pilot-launch.mjs --check` | `ok:false`, build `1a3d7fb5e5bd026f`; only error: AppPilot is not enabled in the checked profile. Notes: native bundle verified before cache write (schema 3, 252 files); no vision broker configured |

The `provision-app-pilot-test.test.ts` failures recorded in the readiness plan
(`ACL_FAILED`, Windows error 1332) are fixed in this session; the suite now
passes 6/8 with 2 self-skips.

## 4a. Work completed in this session

| Plan item | Change | Verification |
| --- | --- | --- |
| 0.3 ACL failure | `scripts/provision-app-pilot-test.mjs` now passes the resolved principal as `*S-1-5-...` to both `icacls /deny` and `icacls /remove:d`. `icacls` resolves bare names, not bare numeric SIDs, so the old form failed with Windows error 1332 and rollback could not remove the deny ACE either | The two previously failing provisioner cases now pass: idempotent reprovision and normal-profile restore |
| 0.3 skips | Every self-skipping test is listed above with its replacement or applicability | `provision-app-pilot-test` 6 pass / 2 skip; `test:native` 17 pass / 1 skip |
| 0.3 README | The readiness section now points at this baseline and marks older test counts as dated historical snapshots | Documentation only |
| 1.2 node binding | `observation.ts` adds ancestry inference, `ObservationBindingTarget` and `checkObservationBinding`; `index.ts` stores ancestry per opaque node handle and verifies target identity, frame age, window mode/visibility/occlusion, geometry/DPI, native completeness, exact node fields and ancestry before dispatching a UIA click | 4 new tests in `tests/observation.test.ts`; no live dispatch proof |
| 1.1 coverage | `observation.ts` adds `reportObservationCoverage`, which reports omitted-by-design fields, native truncation and unavailability separately; both observe call sites now use it, and the tool description no longer implies per-node focus is projected | 1 new test in `tests/observation.test.ts` |
| 1.3 direct run record | `standalone-task.ts` adds a bounded `AppPilotDirectAttempt` record (dispatch, target hit, effect, goal) to the report; `index.ts` records it on every planless input outcome and uncertain path | 2 new tests in `tests/standalone-task.test.ts` |
| 4 journal admission | `native/AppPilot.JournalHost/Program.cs` no longer treats read/execute rights as write grants; the win-x64 JournalHost and the native bundle were rebuilt | `test:journal-native` 16/16 with the rebuilt host; `verify:native-package` passes (341 files) |

Remaining in the plan and **not** implemented here because they need an
interactive desktop, a configured model route or the Director/Workflow tree:
model-driven G0 runs, native semantic labels/states, host-issued visual
references consumed by dispatch, three entry contracts, installed-product
qualification and the release scorecard.

## 5. Extension surface

Tools registered by `agent/extensions/app-pilot/index.ts`: `app_pilot_status`,
`app_pilot_select_target`, `app_pilot_launch`, `app_pilot_plan`,
`app_pilot_propose`, `app_pilot_step`, `app_pilot_report`, `app_pilot_stop`,
`app_pilot_apps`, `app_pilot_observe`, `app_pilot_capture`, `app_pilot_input`,
`app_pilot_describe`, `app_pilot_evidence`, plus the `/app-pilot` command.
Registration is not authority: no helper starts, lease is taken, app is scanned,
pixel captured or input injected by import/status alone.

## 6. Skipped tests and their disposition

| Test | Skip reason | Replacement or applicability |
| --- | --- | --- |
| `provision-app-pilot-test.test.ts` "test profile provisions an ACL-protected deployment the real reader accepts" | `READER_SKIP`: the legacy managed-child reader `agent/extensions/workflow/app-pilot-child-selection.ts` is not part of this extraction | The remaining provisioner cases still run the real exclusive-create/read-write ACL probes; the reader belongs to the superseded managed/Director architecture |
| `provision-app-pilot-test.test.ts` "an unlocked fixture deployment is refused as WRITABLE_DEPLOYMENT" | Same `READER_SKIP` | Same; the containment-refusal case covers the writable-deployment refusal through the provisioner |
| `native-assets.test.ts` native lifecycle integration | `APP_PILOT_HELPER_EXE` not set; no built native executable available to the test | Deterministic native-asset/protocol tests cover the contract; the live helper path is covered by `npm run test:installed-native` on an authorized build machine |

`ROOT_SKIP` is not active on this machine (the process is not root), so the two
provisioner cases above run here once the reader dependency is skipped.

## 7. Live baseline (G0): BLOCKED

No real model-driven AppPilot task was attempted in this session. There is no
operator consent for computer use, no disposable interactive target and no way
to prove a Pi-to-UI trace from this shell. This is recorded as **BLOCKED**, never
PASS. A scripted smoke, contract test or native delivery receipt is not a
substitute.

Operator inputs required to unblock G0: an authorized interactive Windows
session, a disposable Notepad/fixture target, a configured model route, and
explicit consent. The first failing stage must be captured before further
repair.

Note (later in the same session): the operator supplied live-UI consent and a
model route (`opencode-go` / SubQ Savant 1.4 free, vision
`commandcode/deepseek-v4.1-flash`). Consent unblocked the native fixtures below,
but no Pi CLI or interactive TUI is available in this shell, so the
model-driven G0 task remains BLOCKED. The provider selection is recorded, not
used.

### 7a. Live native observation fixture: PASS (with environment workarounds)

`scripts/test-native-observation.mjs` was run against the disposable
`Fixture.App` with `APP_PILOT_LIVE_UI_CONSENT=1`. Two environment problems were
found and worked around or fixed:

1. **Packaged-parent identity.** When launched from this Codex MSIX shell, the
   fixture inherits the package family `OpenAI.Codex_2p2nqsd0c76g0`, so native
   discovery reports a packaged identity and the test's exact win32 path lookup
   cannot match. This is an artifact of the agent host, not AppPilot. The test
   was launched through a temporary interactive scheduled task, outside the
   Codex package context, then the task was deleted.
2. **Unobservable fixture effect (real harness bug).** The effects label set
   `AccessibleName`, so its UIA `Name` was permanently "Fixture effects" and the
   harness could never observe the text change. Fixed in
   `native/Fixture.App/Program.cs` (no `AccessibleName`; UIA `Name` tracks
   `Text`) and `native/Observation.Tests/Program.cs` (locate the label by
   `AutomationId` `fixture-effects`).

Resulting run (task exit result 0) passed identity resolution for the exact PID
and process lifetime, UIA observation (13 nodes), capture (640x520 redacted
frame), focus, pointer click/drag/scroll, Unicode typing, chord, GDI bounds over
repeated captures, minimized and partially covered capture refusals, stale
window/PID lifetime rejection, and password-region mask metadata. No live model
was involved.

### 7b. Live input-crash fixture: runs, first scenario passes, drag scenario exposes a guardian question

With the x64 SDK 10.0.405 at `C:\Program Files\dotnet` (the earlier blocker was
the 32-bit-only install), the opt-in fixture now executes against the disposable
`Fixture.App`. Several harness defects were found and fixed:

- the effects label was unobservable through UIA (fixed in 7a);
- the crash harness used `Enumerate`, whose 128-character app-id cap was smaller
  than the real 135-character fixture path, instead of the production
  `EnumerateProcess` (256);
- child modes (`--crash-worker`, `--guardian-idle-worker`, lease workers) ran the
  shared source-test preamble, polluting the worker's stdout protocol;
- a bare `SetForegroundWindow` from a background task was unreliable; the
  harness now attaches thread input, makes the disposable fixture topmost and
  retries capture on transient `FOREGROUND_DRIFT`/`WINDOW_OCCLUDED`;
- the harness reports its failing stage and guardian state instead of a bare
  exception.

Two production comparisons were also corrected: `NativeInput` and
`WindowObservation.ValidateCurrent` compared the canonical app id
case-sensitively, while Windows paths/package ids are case-insensitive and every
other comparison in the code uses `OrdinalIgnoreCase`.

Result of the last run: the chord scenario passed ("real chord down reached
fixture, worker died before accepted-count return, guardian observed/released
owned hold and acknowledged Held=0"). The drag scenario did not:

`USER_TAKEOVER_INPUT_UNCERTAIN` (guardian `held:0`), after which the worker was terminated.

That is a product-behavior finding, not a harness race: the guardian does not
recognise its own tagged mouse move as self-injected and treats it as a user
takeover. It needs a decision: fix tagged mouse recognition in the guardian, or
document drag as an expected takeover in this fixture. The fixture is therefore
**not PASS** overall.

### 7c. Model-driven G0 first attempt: failed at journal admission, root cause fixed

Session: `C:\Users\Lenovo\AppData\Local\PiPreview\1b1012bca996f2579036\sessions\2026-12-18T06-19-58-676Z_01a287ce-ad54-75f0-9cd1-0696f284ce16.jsonl`
(route switched to `opencode-go` / `subq-savant-1.4-free`). The model selected the existing Notepad window, sealed a three-step observe/type/verify plan, received plan approval and started step 1. `app_pilot_observe` then refused before any native effect:

`stage journal-admission, code JOURNAL_STORE_OWNER_ACL_UNVERIFIED`

Root cause: `AppPilot.JournalHost` classified any allow ACE whose rights overlapped its "write" mask as a write grant to a foreign principal. That mask wrongly included `0x1` (`FILE_READ_DATA` / `FILE_LIST_DIRECTORY`) and `0x80` (`FILE_READ_ATTRIBUTES`), so an inherited `ReadAndExecute` ACE (numeric rights `0x001200A9`) on the journal root was treated as a write grant even though it grants no mutation. Fixed in `native/AppPilot.JournalHost/Program.cs` (mutating rights only), with a regression test in `tests/execution-journal-native.test.ts` that grants Everyone a read-only ACE and requires `OWNER_ONLY_DACL`. The journal-native suite also now establishes the documented owner-only temp-root precondition instead of depending on the machine's shared temp ACL.

The fixed JournalHost was republished as a single-file win-x64 image and the whole native bundle was rebuilt. A Pi session must be reloaded to pick up the new artifact, then the same token instruction can be retried.

Second attempt (session `2026-12-18T07-17-57-705Z_01a28803-c348-768e-ade5-1fce58b9c034`): the ACL fix held; `app_pilot_observe` returned 46 UIA nodes with the window foreground. The run then failed on stale journal custody left by an earlier `app_pilot_launch` result of `LAUNCH_CREATE_UNCERTAIN`:

`stage journal-admission, code JOURNAL_CUSTODY_HELD`

The held attempt is `r-a746d2f029f54ecdcaacfe42/a-23d8ba0e1798e6732320eab6` (terminal digest `787380773a2c98694a03638f25d03364d580be5ba25213a753ff6ddd2dba3265`, outcome `uncertain`, no drain). `app_pilot_stop` reports "no task was active" and does not clear a pre-existing hold. Recovery is the operator command `/app-pilot journal abandon r-a746d2f029f54ecdcaacfe42/a-23d8ba0e1798e6732320eab6` (type `ACKNOWLEDGE UNKNOWN r-a746d2f029f54ecdcaacfe42/a-23d8ba0e1798e6732320eab6`), or the equivalent `journal acknowledge ...` form; a fresh plan/grant is required afterwards and the attempt is never replayed.

Later attempts: the reconciliation marker `JOURNAL_ATTEMPT_ACKNOWLEDGED_UNKNOWN` confirms the custody acknowledgement was recorded (2026-12-18 15:06). Target selection and plan approval then worked, but the first native observation failed at:

`stage guardian, code GUARDIAN_DESKTOP_SETUP_FAILED` (retryable false)

The helper's guardian dispatcher caught an exception outside its named refusal set and replaced it with a generic code, so the underlying cause was not observable. `GuardianDispatcher` now returns a bounded, content-free `GUARDIAN_SETUP_<TOKEN>` code (with `_W32_<n>` for a Win32 error), and the helper bundle was updated in place without stopping the live session (only the running JournalHost file was skipped; the manifest was regenerated and verified: schema 3, 252 files).

The next attempt still reported `GUARDIAN_IDENTITY_MISMATCH` (session `2026-12-18T09-42-10-975Z_01a28887-cd1e-7392-8514-e0c4545b3a4b`). Deep-research findings:

- `GUARDIAN_IDENTITY_MISMATCH` is a **client-side fallback** in `native-guardian-client.ts`, not a helper reply code. It means a guardian message contained "identity" or "mismatch" without an explicit closed code, i.e. the READY reply failed validation (or the READY PID check).
- The exact production startup sequence was reproduced locally with the real artifact: helper handshake `HANDSHAKE_OK` with a real `workerStartUtcTicks`, then `NativeGuardianClient.start` bound to that helper PID/start → `GUARDIAN_READY`. The guardian protocol and identity math are therefore sound in an ordinary context.
- The Pi Desktop, node, Notepad and both JournalHost processes are all in session 3, so a simple session mismatch is not evident from outside.
- Every native identity branch (`OWNER_EXITED`, `WORKER_EXITED`, `WORKER_SESSION`, `OWNER_SESSION`, `WORKER_START`, `OWNER_START`) and every guardian READY reply field now has its own closed `GUARDIAN_REPLY_*`/`GUARDIAN_IDENTITY_*` code; unit tests pass (497 tests, 494 pass, 3 skips). The running Pi process caches the extension module, so a full Pi Desktop restart is required before the next retry can name the exact failing field.

The follow-up retry (session `2026-12-18T09-56-29-143Z_01a28894-e556-75e7-a760-89bdd748aa06`) reported `GUARDIAN_REPLY_CODE_INVALID`. That is itself a diagnostic defect: the helper's error code used a colon (`GUARDIAN_DESKTOP_SETUP_FAILED:<token>`), which the wire's closed-code validator rejects before the client can surface it. The code is now colon-free (`GUARDIAN_SETUP_<TOKEN>`), so the next retry reports the underlying setup cause instead of the wrapper.

The following retry (session `2026-12-18T10-00-32-285Z_01a28898-9b1d-74ee-8ae0-2c6e40019aa1`) reported the underlying cause:

`GUARDIAN_SETUP_BASELINE_INPUT_CONFLICT`

`InputGuardianHost.CheckDesktopAndBaseline` scans virtual keys `0x01..0xFE` with `GetAsyncKeyState`, waits two seconds for release, and refuses while any key or mouse button is still down. A scan from this shell after the run found nothing held, so the conflict was transient input during the startup window (or a temporarily stuck injected modifier), not a persistent lease or identity problem.

The retry still conflicted while idle, so the grace window is now five seconds and the refusal names up to six held virtual-key codes, for example `GUARDIAN_SETUP_BASELINE_INPUT_CONFLICT_11_12` (Ctrl+Alt). A named code distinguishes a genuinely stuck modifier or mouse button from a transient human press.

## 8. What this baseline does not establish

- No live task, provider disclosure, desktop input, visual grounding or
  production storage qualification.
- No journal-native qualification in this capture.
- No DPI/monitor layout, installed-production profile or Workflow routing
  evidence.
- No release readiness. The plan's release scorecard (100 primitive attempts,
  30 live journeys, negative suite) is untouched.
