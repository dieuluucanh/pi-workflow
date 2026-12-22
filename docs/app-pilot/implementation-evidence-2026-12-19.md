# AppPilot implementation evidence — 19 December 2026

Dated evidence for the **zero-setup local Windows** product pass (plan
`2026-12-19-0001-director-zero-setup-local-windows.md`, milestones M1–M7).
Earlier worker-first architecture evidence from this same date is superseded for
the normal product path and retained as historical context in
[architecture-2026-12-19.md](architecture-2026-12-19.md) and
[worker-provisioning.md](worker-provisioning.md).

**No live desktop trials, real third-party applications, live provider vision
requests or real input/capture calls were run in this pass.** All checks below are
offline/local; live user execution is described in
[real-session-testing-2026-12-19.md](real-session-testing-2026-12-19.md).

## 1. Source and artifact identity

| Item | Value |
| --- | --- |
| Git HEAD | `d03b0cff5990354fe2a5d403911fe333de1edf08` (working tree has the uncommitted M1–M7 changes preserved) |
| Node | `v24.22.2` |
| .NET SDK | `10.0.405` (`/c/Program Files/dotnet/dotnet.exe`; `global.json` pins 10.0.405 with roll-forward disabled) |
| Package | `@dieulc/app-pilot@0.3.0-beta.1` (unpublished) |
| Distributed native bundle | **rebuilt** at `native/artifacts/win-x64` (Release, win-x64, self-contained, schema 3, protocol 2, SDK 10.0.405, 252 files, helper + JournalHost) |
| `AppPilot.Helper.exe` SHA-256 | `1f1edc48f6d920568a3f2d353519de20f46d2e655ab382ec9fa8306faa629fa4` |
| `AppPilot.Helper.dll` SHA-256 | `95aa59eecc94771c96c62fa748bf638f34de3128de562b56bf10be2dcdcbe851` |
| `AppPilot.JournalHost.exe` SHA-256 | `d7f2e13b985f9f7a03a5c8688d583df9cd1990217263eeb0cde4d06cfaf684a4` |
| `app-pilot-native-assets.json` SHA-256 | `76064f745c6263dfcd114ea5a2392425ecb77dc3ac2d0339bebcb3ca98dfa623` |
| `app-pilot-build-metadata.json` SHA-256 | `9bd3fffe07613a07a4cdfc47059e38cb75a53c4f00d020dc0308778a6cb8dcaa` |
| Canonical manifest digest (`validateNativeBundle`) | `a90aa3704d4cba31601510b647349c60e218c22e303cdd87731a8dac20c47467` |
| `protected-host.cjs` closure | 4019 bytes, 33 closure modules (`--check` ok) |
| `hosted-payload.cjs` closure | `--check` ok |
| Package closure | 58 root modules / 114 packed files / 75 registered test files / 0 leaked fixtures |
| Packed tarball | 368 files; 0 test files; 0 sensitive key/config extensions |

Native rebuild command used (PATH + existing verified JournalHost executable so the
closure includes it; output is deterministic and matches the hashes above):

```bash
PATH="/c/Program Files/dotnet:$PATH" \
APP_PILOT_JOURNAL_HOST_EXE="C:\\Users\\Lenovo\\AppData\\Local\\Temp\\AppPilot.JournalHost.row7.exe" \
npm run build:native
```

## 2. What changed across M1–M7

| Milestone | Production/docs change | Primary tests |
| --- | --- | --- |
| M1 · Policy/defaults/route model | Schema-5 config (`enabled: true`, `mode: "local"`; versions 1–4 migration; global-only mode/approval/beta/vision/catalog); runtime-derived local capability ledger from verified native assets/platform/protocol; unified mode selection in `local-route-mapping.ts`/`execution-route.ts`; stale `route-qualification.json` and `worker-environments.json` ignored; status/selection diagnostics separate granted vs executable ops and contain no setup instructions. | `config.test.ts`, `execution-route*.test.ts`, `route-availability.test.ts`, `local-route-mapping.test.ts`, `m1-zero-setup.test.ts`, native policy tests |
| M2 · Background UIA semantic actions | Versioned semantic protocol/worker: bounded node tree, opaque node IDs, role/label/state/bounds/pattern/read-back; node-addressed `invoke`/`toggle`/`select`/`expand`/`collapse`/`setValue`/`scroll` via UIA patterns only plus literal confirmed-empty `setText`; stale/ambiguous/password/modal/read-only/truncated/hung-provider refusal with zero mutation/replay. | `local-protocol.test.ts`, `local-uia-backend.test.ts`, `local-semantic-dispatch.test.ts`, `m2-semantic-actions.test.ts`, native `Concurrency.Tests`/`Observation.Tests` |
| M3 · Background reservation/exclusion | Provider-preserving target-scoped `ReservationExclusion`/watchdog; lease/generation/task/route/target binding; synchronous expiry fence; failed-cleanup uncertain state blocks automation until reconcile; stop/drain ordering keeps worker alive until verified release. | `m3-background-reservation.test.ts`, `target-reservation.test.ts`, `reservation-watchdog-driver.test.ts`, `scripts/test-concurrent-use.mjs --offline`, native exclusion policy tests |
| M4 · Foreground takeover + routing + launch | Explicit task-scoped foreground lease with Pi approval disclosure (target/window, real keyboard/mouse, budget/duration, busy indicator, Stop channels); decline zero-effect; physical-operator-input guardian takeover/fence; real native action wiring for type/chord/click variants/move/drag/scroll/focus/wait/close/detach; zero-setup installed-app launch resolver with trusted identity anchors and ambiguity refusal; crash/uncertain no-replay. | `m4-foreground-takeover.test.ts`, `m5-visual-observation.test.ts` foreground cases, native foreground/input policy tests |
| M5 · Visual observation/active-model vision | Zero-config active image-capable model derivation; pinned out-of-band guarded-vision HTTPS Chat Completions request with bounded text return; target-window capture masking/provenance/opaque viewId stamped frame/scene/mask/DPI; stale/replayed/resized/DPI-changed/masked-point refusal; text-only semantic-only refusal; evidence retention/cleanup. | `m5-visual-observation.test.ts`, `guarded-vision-route.test.ts`, `privacy-map.test.ts`, `screenshot-provenance.test.ts`, `evidence-store.test.ts`, `sdk-image-replay.test.ts` |
| M6 · Reliability/recovery/smoke | Bounded observe→act→verify loop with budgets/no-progress limits; app exit/target replacement/modal/DPI/model switch/second-process/competing reservation/stop/cancel/timeout/crash/stale reinspection recovery; sanitized terminal record; inert human smoke checklist script. | `m6-reliability-recovery.test.ts`, `m6-smoke-script.test.ts`, native M6 reliability/foreground/reservation policy tests |
| M7 · Packaging/UX/docs/release gate | Model-facing guidance/descriptions/status/next actions/error remedies/README rewritten for zero-setup local modes; schema-5 docs/migrations and launcher/profile tooling updated; `package.json files[]` registers new native/source/script assets; native rebuilt with pinned SDK + JournalHost; closures checked; architecture/capability/user-guide/evidence/roadmap updated; obsolete worker/qualification docs marked optional/historical. | `package.test.ts`, `protected-host*.test.ts`, `config.test.ts`, `local-semantic-dispatch.test.ts`, root launcher/profile tests, closure/package/pack checks |

## 3. Verification commands and results

Run from `agent/extensions/app-pilot` unless noted.

| Command | Result |
| --- | --- |
| `npm run typecheck` | **PASS** (exit 0) |
| `npm test` | **651 tests: 646 pass, 2 fail, 3 skipped** (exit 1). `pretest:unit` hosted/protected closure checks passed. The only 2 failures are the documented pre-existing sandbox ACL tests (see below). Skips: 1 native lifecycle (requires `APP_PILOT_HELPER_EXE`), 2 legacy managed-child reader tests (reader not part of this extraction). |
| `node scripts/test-concurrent-use.mjs --offline` | **PASS** — 21 pass, 0 fail, exit 0 |
| `node scripts/build-hosted-payload.mjs --check` | **PASS** — exit 0 |
| `node scripts/build-protected-host.mjs --check` | **PASS** — `protected-host.cjs: 4019 bytes, 33 closure module(s) (check ok)` |
| `node scripts/check-package-closure.mjs --packages app-pilot` (repo root) | **PASS** — `app-pilot — ok: 58 root module(s) / 114 packed file(s) / 75 test file(s) / 0 fixture(s); 1/1 package(s) closed` |
| `"/c/Program Files/dotnet/dotnet.exe" run --project native/Concurrency.Tests/Concurrency.Tests.csproj` | **PASS** — 30 PASS lines, `ALL CONCURRENCY CONTRACT TESTS PASSED`, exit 0. (A first attempt launched in parallel with another dotnet build failed on a shared `AppPilot.Helper.deps.json` file lock; sequential rerun passed cleanly.) |
| `"/c/Program Files/dotnet/dotnet.exe" run --project native/Observation.Tests/Observation.Tests.csproj -- --input-policy-only` | **PASS** — 34 PASS lines, exit 0 (includes M6 reliability/foreground/reservation policy, semantic redaction, identity, DPI/pointer, guardian/cleanup cases) |
| Native rebuild: `PATH="/c/Program Files/dotnet:$PATH" APP_PILOT_JOURNAL_HOST_EXE="<abs>" npm run build:native` | **PASS** — exit 0; 252-file bundle, SDK 10.0.405, JournalHost included, hashes above |
| `npm run verify:native-package` | **FAIL (environment-only, exactly 1 error line)** — `── app-pilot @ 0.3.0-beta.1 — FAIL (368 files packed)` with the single `✗ npm run test failed:` error; internal `npm test` is `651 tests / 646 pass / 2 fail / 3 skipped` and the 2 failures are the documented sandbox `ACL_FAILED` / `icacls ... (1337)` cases. The package/native manifest, tarball composition, packed import closure and packed load smoke all passed (no other `✗` lines). |
| `node scripts/verify-packages.mjs --packages app-pilot --native-distribution --pack-only` (repo root) | **PASS** — real output: `Verifying 1 package(s) under agent/extensions/`, `── app-pilot @ 0.3.0-beta.1 — ok (368 files packed)`, `1/1 package(s) passed`, `All publishable packages look good.`, exit 0 (independently proves native manifest/closure/pack/load without the sandbox ACL tests) |
| Disposable-profile pack/install/upgrade/rollback closure check | **PASS (bounded clean rerun, exit 0 with complete output)** — `timeout`-bounded steps: `PACK entries=368 test_files=0 sensitive=0`; `INSTALL TOOLS 14 BUNDLE_FILES 252 SDK 10.0.405`; `PASS: verified packed helper handshake/status (zero grants), owner shutdown...`; `SMOKE_EXIT=0`; `NO_LINGERING_HELPER`; `UPGRADE_RESTORED foreground-lease.ts`; `UPGRADE TOOLS 14 BUNDLE_FILES 252 SDK 10.0.405`; `ROLLBACK_RESTORE TOOLS 14 BUNDLE_FILES 252 SDK 10.0.405`; `SETUP_SECTION 5 true local`; `UNDO_HAS_APPPILOT false`; `DISPOSABLE_SEQUENCE_EXIT=0`. Version-downgrade rollback was not possible because only one package version exists; protected-host provisioner rollback tests requiring real DACLs are covered by the sandbox-limited tests below. |
| `node scripts/app-pilot-launch.mjs --check` (repo root) | **PASS** — `ok: true`, buildId `9208a273cfa664b7`, `errors: []`, notes zero-setup local config (`enabled, mode=local`) and active-model vision |
| `node --test scripts/app-pilot-launch.test.mjs scripts/app-pilot-profile.test.mjs` (repo root) | **PASS** — 18 tests, 18 pass, 0 fail |

### Repair-round diagnosis (timeout and exit-1 explanations)

- **Disposable-sequence timeout was a verification-harness copy issue, not a
  product/helper hang.** The earlier sequence created a `node_modules` junction in
  the extracted install for loading `index.ts`, then `cp -r` copied that
directory into a rollback snapshot/back (395 MB) and the outer command hit its
  240s deadline while copying. `smoke-installed-native.mjs` printed `PASS:` and
exited; the subsequent upgrade check printed `UPGRADE_RESTORED`/`UPGRADE_BUNDLE_VALID`;
  no AppPilot helper/pipe child remained (`ps` showed no AppPilot process, and the
  bounded rerun prints `NO_LINGERING_HELPER`). No packaging/smoke script hang was
  found. The bounded rerun removed junction copying (fresh tarball extraction for
  rollback restore, per-step `timeout` wrappers, Node removes the junction in
  `finally`) and exited 0 with complete output as recorded above.
- **`build:native` exit-1 explanation:** the standalone build always exited 0
  (`BUILD_NATIVE_STANDALONE_EXIT=0`). In one earlier chained command, `build:native`
  itself wrote `BUILD_NATIVE_EXIT=0`, but a following Node hash-check snippet used
  a Git-Bash-style `/c/...` path as a Node Windows file path and threw `ENOENT`,
  making the combined shell command exit 1. Rerunning `build:native` as a clean
  single command exited 0, and a separate path-safe Node artifact identity command
  exited 0 (`MANIFEST_DIGEST a90aa370...`; hashes unchanged above).

### Known environment-only failures (not dismissed, not weakened)

`tests/provision-app-pilot-test.test.ts` fails 2 tests in this restricted sandbox
with `ACL_FAILED` / `icacls ... (1337): The security ID structure is invalid`:

- `the second run is an idempotent no-op that reuses one backup`
- `normal-profile backup restores extension copies and the exact settings fields`

The real Windows DACL provisioning code was not weakened or bypassed. These are
the only failures in `npm test` and the only reason the full `npm run
verify:native-package` wrapper (which invokes `npm test`) exits non-zero; the
pack-only native distribution closure check passes. Re-run on a normal Windows
user profile to confirm.

## 4. Capability status matrix (strictly separated)

### Implemented + automated-verified (offline/fake native ports/fixture PNGs)

- Zero-setup schema-5 config defaults, 1–4 migration, global-only posture rules;
  stale runtime manifest/worker files ignored; missing settings file valid.
- Status/select/launch/observe/capture/input/describe/evidence/report/stop tools
  with zero-setup guidance and no setup/manifest/worker/env instructions in primary
  guidance/status/next actions/error remedies.
- Background UIA semantic observe, literal confirmed-empty `setText`, node actions
  (`invoke`/`toggle`/`select`/`expand`/`collapse`/`setValue`/`scroll`), stale/
  ambiguous/password/modal/read-only/truncated/hung-provider refusals with zero
  mutation/replay; provider-preserving reservation/exclusion and stop/drain order.
- Foreground takeover approval disclosure, decline zero-effect, lease expiry/
  revalidation, physical-operator-input fence, typed/pointer/chord/drag/focus/
  lifecycle action validation, zero-setup launch identity resolution/ambiguity
  refusal, crash/uncertain no-replay.
- Active-model vision derivation, out-of-band guarded-vision bounded text,
  masking/provenance/opaque frame-scene-mask-DPI binding, stale/replay/DPI/masked
  point refusal, text-only semantic-only refusal, evidence retention/cleanup.
- Bounded loop/recovery scenarios, second-process/competing-reservation fencing,
  inert human smoke script argument/consent/checklist contracts.
- Native bundle manifest/hash/PE validation, hosted/protected closures, package
  closure/pack/load, disposable tarball install/overlay/restore, helper zero-grant
  status/shutdown without .NET runtime.

### Implemented, awaiting live verification

- Every real Windows desktop effect: stock Notepad/classic/packaged launch and
  typing, real UIA provider behavior across third-party apps, background
  concurrent operator activity, real foreground `SendInput`/focus/drag/canvas,
  real capture/masking/occlusion/DPI/multi-monitor behavior, real active-model
  provider vision request, real operator-input guardian takeover, real crash/
  recovery/watchdog behavior, and real Plan→Build/Orchestrator journeys.
- No live desktop trial was run in this workspace.

### Simulated-only

- All automated tests use injected native ports, fake transports/guardians,
  cooperative fixtures and fixture PNGs. They cannot qualify real desktop evidence
  and are never presented as live passes.

### Blocked by environment/platform

- Live human/operator execution and real provider/desktop trials: not authorized
  in automated execution; a human must run
  [real-session-testing-2026-12-19.md](real-session-testing-2026-12-19.md) prompts
  and the inert smoke checklist.
- Elevated/UAC/secure-desktop/DRM/protected surfaces: refused by design.
- Pre-existing sandbox ACL tests (`icacls` 1337): environment-only; real DACL logic
  unchanged.
- Optional advanced isolated-worker live qualification: requires separately
  provisioned external worker infrastructure (not part of normal use).

### Unsupported (honest refusal)

- Cross-platform (Windows x64 only), simultaneous physical operator + agent input
  on the single Windows input desktop, raw clipboard/file/database/hidden-internal
  shortcuts or hardcoded coordinates, app-specific adapters, elevation/UAC bypass,
  protected-content capture, true concurrent physical input during foreground
  takeover.

### Not implemented / not claimed

- Director User role/live Storybook feedback loop; code signing/publisher
  attestation of the native bundle (SHA-256 package integrity only);
  **no unverified ChatGPT Computer Use parity claim** (no paired live comparison
  run).

## 5. Remaining blockers and honest readiness statement

- **No live desktop pass has been recorded.** All zero-setup behavior is
  implemented and automated-verified offline with simulated native boundaries.
  Remaining blockers are human-authorized live trials on disposable targets, real
  provider vision, live crash/recovery, and a real Windows profile run for the two
  sandboxed ACL provisioning tests.
- **Readiness:** the zero-setup local product path is implemented, packaged and
  automated-verified; it is **not live-qualified** and **release/claims remain
  held**. Do not claim stock Notepad, third-party app, canvas or general computer
  use support, or parity with ChatGPT Computer Use, until the dated live rows in
  the user guide are executed and recorded. The 2 sandbox `provision-app-pilot-test`
  ACL failures are documented environment-only and were not fixed by weakening the
  product.
