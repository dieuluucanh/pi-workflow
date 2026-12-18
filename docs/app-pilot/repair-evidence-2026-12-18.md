# AppPilot repair evidence — 18 December 2026

Offline pass over `docs/app-pilot/repair-plan.md`. Real interactive input, live provider journeys and the installed candidate matrix were **not run** in this pass. No safety claim or release readiness is made.

## Build fingerprints

| Item | Value |
| --- | --- |
| Git HEAD | `3d23191eb266f20d4c42850b13e8c200ad92adda` |
| Staged diff SHA-256 at evidence time | `0372a11e9674862fbdc1f0e8ea33758aa27c5eab7904475fa51572189a6315bc` |
| Unstaged diff SHA-256 at evidence time | `a6b8042a3721e49ca8c7875a9e6eafc4b27d570dbab3a2439cd6d40362fbb119` |
| Helper DLL SHA-256 | `af5b263e2790532ede09cc8a6113d099d1ff3022ca9c3c5136bdfecfda7e64f3` |
| Helper EXE SHA-256 | `557651969badb0997f0f493ad8d82074cda591347bb5271ded16aead309e960d` |
| Asset manifest SHA-256 | `13603c07b467bb9e1a6ed5ef9009590f0418fd1573cc527e44766da5d32a62af` |
| JournalHost SHA-256 | `d7f2e13b985f9f7a03a5c8688d583df9cd1990217263eeb0cde4d06cfaf684a4` |
| Node / .NET | Node `v24.22.2`, .NET SDK `10.0.405` (absolute path; not on PATH) |

The native bundle was regenerated from the repaired sources and a fresh single-file JournalHost candidate. Launch checks reported build ID `5a5cffafbb18a25d` and a verified 252-file native closure.

## Changed files

- `native/AppPilot.Helper/AuthenticatedObservationAuthorization.cs` — signed probe discovery now admits only exact-process enumeration; no semantic observation/capture authority.
- `native/AppPilot.Helper/WorkerDispatcher.cs` — preserves bounded observation refusal causes; separates guardian-armed injected actions from signed host lifecycle actions; validates payload operation.
- `native/AppPilot.Helper/InputBaseline.cs` — separates keyboard scan domain from guardian ledger identities; adds mouse button/wheel/motion routing, late-own-event expiry, and shield policy classification.
- `native/AppPilot.Helper/GuardianLedger.cs` — accounts for tagged mouse-button holds, transient events, wrong-tag and out-of-order releases; still fails closed at capacity and on takeover.
- `native/AppPilot.Helper/InputGuardianHost.cs` — uses distinct mouse/X-button/wheel mapping, lifecycle-aware arm checks, shield policy, and correct X-button release flags.
- `native/AppPilot.Helper/GuardianWire.cs`, `PrivateGuardianBinding.cs`, `GuardianDispatcher.cs` — injected vs lifecycle action sets; bounded setup refusal formatter exposed to tests.
- `native/Observation.Tests/Program.cs` — production-authorization signed probe regression.
- `native/Observation.Tests/InputPolicyTests.cs` — mouse holds, routing, baseline high-bit, late-event expiry, shield policy, action classification and setup-code tests.
- `native/Observation.Tests/NativeCrashFixture.cs`, `native/Fixture.App/Program.cs` — barrier now forwards through the selected down/mid-drag/release event; reports observed mouse-up; framed guardian diagnostics; move/down/mid-drag/complete scenarios.
- `protocol.ts` — guardian only arms injected SendInput actions; signed lifecycle input actions remain accepted; guardian start refusal guidance matches `GUARDIAN_SETUP_BASELINE_INPUT_CONFLICT_*`.
- `runtime.ts` — probe pre-effect refusal preserves the cause without retiring a live grant; test transports without an OS guardian do not fake a failed shield; focus refusal code mapping.
- `index.ts` — preserves focus failure causes; arms the target shield for standalone and connected flows before observe/capture/input; revalidates runtime/grant/task after awaited approval; reports actual input refusal cause.
- `tests/runtime-entrypoint.test.ts`, `tests/demo-flow.test.ts`, `tests/standalone-surfaces.test.ts` — regression coverage for the above.

## Offline batch 2 (trace, R2/R6/R7 residuals)

- Added `support-trace.ts`: opt-in, bounded, redacted local support trace (`APP_PILOT_SUPPORT_TRACE=1` or host-injected), per-run handle/view aliases, monotonic UTC/offset events, first failure, last valid stage, earliest invalidation cause, build mismatch detection, out-of-order detection, required-event missing detection, and `NO_GRANT_WITHOUT_EARLIEST_INVALIDATION_CAUSE`. The runtime records runtime creation/refusal/invalidation/drain/action events and exposes the report only through host-side `supportTraceReport()`; it is not placed in model tool text. Added `tests/support-trace.test.ts` and ten redacted historical fixtures in `tests/fixtures/support-trace-histories-2026-12-18.json` (including delayed approval, simultaneous stop and out-of-order detection).
- R2 residuals: exported `isHeldInputConflictCode` and wired both `startupRefusalGuidance` and `boundedNextAction` to the real `GUARDIAN_SETUP_BASELINE_INPUT_CONFLICT_*` family; added TS round-trip tests for the baseline refusal and colon/overlong guardian reply code rejection in `tests/native-protocol.test.ts`.
- R7/R6 residuals: `WindowsPostconditionProbe` now binds a focused recipient identity (including UIA runtime ID) and refuses with `RECIPIENT_CHANGED_BEFORE_SEND` when focus/read-back context changes between preparation and send; exact typed-text read-back rejects duplicate/truncated/reverted/substring drift while accepting Unicode/multiline equality. Added recipient, changed-focus, and typed-text tests in `InputPolicyTests.cs`. `app_pilot_stop` now reports runtime lifecycle cleanup facts and explicit `journalRead` status separately from the task result instead of assuming `cleanup: clean` for an empty task.
- Regenerated hosted/protected closures, contract host, native helper/manifest and JournalHost candidate.

## Offline batch 3 (R5 launch truthfulness, R3 capability honesty)

- `app_pilot_launch` now preserves launch delivery/cleanup facts on every failure: `not-created` failures remain `delivery: "none"` plus explicit `launchDelivery`/`launched: false`, while post-create failures report `created-and-stopped` or `created-cleanup-uncertain` with `cleanupProved`; `failAfterLaunch` now proves stop ownership/cleanup instead of swallowing `stopExact` failures. Added index-tool tests for proved and unproved cleanup delivery.
- Backend descriptors now advertise honest `operationSupport` (`localBackgroundControl`, `isolatedControl`, `targetOnlyObservation`, `keyboardFidelity`) and expose `concurrentUseRefusal(...)` returning `CONCURRENT_USE_UNSUPPORTED` when neither local background nor isolated control is qualified. The current Windows foreground driver advertises unsupported control and unverified target-only/keyboard support; hosted/unavailable backends advertise unsupported for everything.
- Regenerated hosted/protected closures after the backend/index changes.

## Failing-before / passing-after cases

| Case | Before repair | After repair |
| --- | --- | --- |
| Signed discovery `probe` through production verifier + authorization + dispatcher + authorization-consulting backend | Probe could not enumerate, resulting in `APPROVED_TARGET_WINDOW_NOT_FOUND` (07:18 symptom) | Enumerates exact process only; `Observe`/`Capture` counters remain 0; `observe`/`capture`/`delete` denied. Wrong PID/lifetime/HWND and ambiguous set refused; one-use verifier-bound frame enforced. |
| Guardian mouse holds | `0x101/102/104/105/106` rejected as out-of-domain; `Held=0` with zero releasable items | Every mouse button is tracked and released; keyboard and mouse holds coexist; wrong tag/out-of-order/transient cases covered. |
| Crash barrier drag | Forwarded only `Take(1)` (a move), so fixture never observed mouse-down | Forwards through first down / selected crash point / full release; tests require fixture-observed mouse-up and drag outcome. |
| Shielded operator input outside target | Unshielded/standalone flow classified physical Pi input as takeover and invalidated the runtime | Shield classification passes unrelated physical input without ledger conflict; target intervention stays suppressed; emergency/system shortcuts remain available. |
| Focus failure cause | Most focus failures surfaced as `FOCUS_NOT_AUTHORIZED`; pre-effect probe denial invalidated runtime | Only permission failures map to `FOCUS_NOT_AUTHORIZED`; bounded native causes are preserved and pre-effect refusal does not retire the grant. |
| Approval overwritten by runtime loss | `EFFECT_PROPOSED` could be returned after awaited human confirmation even if runtime/grant/task was lost | Returns refusal with bounded cause and plan-live/runtime-executable flags separately. |

## Commands and counts

All commands were run from `agent/extensions/app-pilot` unless noted. `PATH` included Windows `System32` first for `whoami`/`icacls` correctness.

- `npm run typecheck` — passed.
- `npm test` — **507 pass, 2 skipped, 0 fail** (509 tests). The two skips are the documented legacy managed-child reader extraction cases. Run unit tests without `APP_PILOT_JOURNAL_HOST_EXE` set (that variable intentionally switches the journal test fixture to the Win32 host path used by `test:journal-native`).
- `npm run test:runtime` — covered by unit suite; passed.
- `npm run test:guarded-vision` — covered by unit suite; passed.
- `npm run test:protected-host` — covered by unit suite; passed.
- `npm run test:native-contract` — 7/7 passed (requires `APP_PILOT_DOTNET_EXE`).
- `npm run test:native` — 18/18 passed.
- `npm run test:journal-native` — 16/16 passed.
- `npm run test:installed-native` — passed (zero-grant handshake; no SDK needed at runtime).
- `npm run verify:native-package` — 342 files packed and verified (with unit-test journal host env unset).
- `dotnet run --project native/Observation.Tests/Observation.Tests.csproj -- --source-only` — passed, including signed probe regression.
- `dotnet run --project native/Observation.Tests/Observation.Tests.csproj --no-build -- --input-policy-only` — passed, including guardian mouse/shield/action/setup-code cases, recipient-change refusal and typed-text read-back cases.
- Repo root: `node scripts/app-pilot-launch.mjs --check` — **exit 1**, native bundle verified (252 files) but the selected profile has AppPilot disabled (`AppPilot is not enabled`). No profile mutation was made.
- Repo root: `node --test scripts/app-pilot-launch.test.mjs scripts/app-pilot-profile.test.mjs` — 18/18 passed.
- Repo root: Workflow `app-pilot-live-ceiling`, `app-pilot-plan-gate`, `app-pilot-handoff` — 41/41 passed.

## Not run / remaining gaps

- `APP_PILOT_LIVE_CONSENT=1` live suites (`npm run test:observation:native`, `npm run test:input-crash:native`): **not run** — require an approved isolated disposable interactive desktop.
- No live Notepad journey, real Pi Terminal model run, or independent operator/app-B observation.
- R3 architecture work (reservation/routing contract, local background backend, separate interactive worker, two-app acceptance harness) remains open; only the existing shield path and pure shield classification were repaired.
- R0 trace/fixtures and offline portions of R2/R6/R7 are implemented as described in Offline batch 2. Remaining unexecuted work: R3 concurrent-use architecture/real isolation; R5 launch/attach matrix; R6 production qualification and live recovery; R7 real Notepad journey/independent scoring; R8 generalized UI/vision/live evidence; R9 Workflow/Director child integration; R10 installed-candidate qualification/release matrix. Existing baseline tests for those areas pass, but they do not replace live qualification.
- The launcher profile check remains blocked until the human explicitly enables AppPilot in an isolated profile.

## Next safe action

Run the opt-in live native suites and the two-app harness only in a disposable interactive environment with explicit consent; keep the target-reservation architecture (R3) and installed-candidate qualification (R10) as the next engineering gates before any release claim.
