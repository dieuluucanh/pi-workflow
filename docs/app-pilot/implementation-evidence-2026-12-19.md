# AppPilot implementation evidence — 19 December 2026

Dated evidence for the revised architecture implementation over
[windows-computer-use-review.md](windows-computer-use-review.md) sections A–C and
[the concurrent-use plan](concurrent-use-implementation-plan.md). This pass did
**not** run live desktop trials, real third-party applications, a provisioned
guest VM, live qualification manifests or external connections; those remain
operator-authorized work. All automated checks below are offline/local.

## 1. Source and artifact identity

| Item | Value |
| --- | --- |
| Git base HEAD | `9439827bf8cb01628b6d2f5ac1d04bc5391cc0d5` (feature/app-pilot; changes uncommitted) |
| Node | `v24.22.2` |
| .NET SDK | `10.0.405` (invoked as `/c/Program Files/dotnet/dotnet.exe`; not on bash PATH by default) |
| Distributed native bundle | **rebuilt** in this pass at `native/artifacts/win-x64` (Release, win-x64, self-contained, schema 3, protocol 2, SDK 10.0.405) |
| `AppPilot.Helper.exe` SHA-256 | `3d25351941b1accd81490aa57bd1b2f8ed13dd5d1fcf6a47b568ef88d055cd32` |
| `AppPilot.Helper.dll` SHA-256 | `9ea3989193983111f6458360ed32c665cf3d7d096394108981886a751d2cff74` |
| `AppPilot.JournalHost.exe` SHA-256 | `d7f2e13b985f9f7a03a5c8688d583df9cd1990217263eeb0cde4d06cfaf684a4` |
| `app-pilot-native-assets.json` SHA-256 | `ca553e91bcf8668588e8ba3e380dde398c10ef77de50e341b26edbd4ff3ef161` |
| `app-pilot-build-metadata.json` SHA-256 | `60c296929f91120595fce1cefdcc83e3e4a32d219232936363d0229bcf2f31a8` |
| Canonical manifest digest (`validateNativeBundle`) | `f6b2cebbbe15f4d9df622d5b161ead3be490bb4550e19d6f3defe4f9547b13ce` |

Native rebuild command (PATH must include dotnet; pass the existing JournalHost
executable so the verified closure includes it):

```bash
PATH="/c/Program Files/dotnet:$PATH" APP_PILOT_JOURNAL_HOST_EXE="C:\\Users\\Lenovo\\AppData\\Local\\Temp\\AppPilot.JournalHost.exe" npm run build:native
```

## 2. What was implemented

| Review finding | Production change made |
| --- | --- |
| Runtime discarded requested worker place | `runtime.ts` now carries `place` and optional `environmentId` to a host-owned `workerExecutionRoute` authority; approved-worker requests never fall back to local or reinterpret as local. `peekExecutionRouteDecision` is passive for status/selection; `executionRouteDecision` records the earliest actual refusal. |
| Production tools never instantiated `IsolatedWorkerBackend` | Added `worker-environment.ts` (closed operator registry + generic `worker-ui` support ledger) and `worker-session.ts` (session controller over `IsolatedWorkerBackend`), wired into `index.ts`: `app_pilot_launch` chooses the qualified worker route after human disclosure, `observe`/`capture`/`input`/`stop` dispatch through the active worker session, `status` reports bounded worker diagnostics/route availability. |
| Worker connector cold-init TypeError | `createPinnedGuestTransport` now exposes configured identity before connection and maps connection failure to typed `WORKER_CONNECT_FAILED`; `IsolatedWorkerBackend.hello()` handles automatic transport handshakes without sending a second hello. |
| Simulator mistaken for real execution | Removed `APP_PILOT_GUEST_PINNED` test flag and production `isolated-guest-runner.ts`; simulated runner moved to `tests/fixtures/` and always reports simulated. Pinned transport rejects simulated hello (`PINNED_GUEST_CANNOT_BE_SIMULATED`). Isolated backend qualification requires pinned transport + independent operator evidence. New test-only `FakePinnedTransport` cannot enter production config. |
| No real guest driver | Added `native/AppPilot.Helper/GuestWorker.cs` (`--guest-worker`, wired in `Program.cs`): real authenticated framed protocol, guest catalog launch/attach, UIA inspect with unique-editor state, bounded PNG capture, real `SendInput` keyboard/pointer actions, exhaustive action schema, receipts/conflict detection, lease watchdog, release/cancel, bounded capture fallback for visual-only surfaces. |
| No visual observation transport | `worker-transport.ts` adds authenticated bounded `capture` command and larger bounded reply frame/payload budget (<=512 KiB payload; <=1 MiB frame); `isolated-backend.ts` validates PNG digest/size and bounded output; `WorkerSessionController.capture` returns validated frame metadata; guest worker captures/encodes bounded PNG. |
| Incorrect operation semantics mapping | Closed exhaustive `WORKER_ACT_OPERATION_SEMANTICS` table (`set-empty-text`, `type`, `key`, `chord`, `keys`, `click`, `doubleClick`, `rightClick`, `drag`, `scroll`, `move`, `focus`, `wait`); TS payload validation and isolated backend route decisions reject unknown operations; guest validates the same closed set. |
| Duplicate operation ID / receipt consistency | `IsolatedWorkerBackend.execute` canonicalizes payload and compares operation id request identity (command + digest + attempt) before returning a cached receipt; changed payload returns `OPERATION_ID_CONFLICT`; guest worker stores request digest per receipt and rejects conflicting reuse. Lost reply queries settlement by id without resend. |
| Misleading capability advertisement / first-cause diagnostics | Route denial with no support entry now reports `missing: ["qualifiedSupportEntry"]` with actual bounded facts (not every key field). `select_target` reports `grantedOperations`, `executableOperations`, `route`, `readiness` and `next` separately; `launch` refusal no longer tells the model to open an app when no local route can advance; status reports earliest actual refused call as `firstCause` and static first unavailable as `firstUnavailable`; worker route availability is reported truthfully. |
| Circular qualification | Added separate executable `scripts/qualify-apppilot.mjs`: explicit consent (`--consent-disposable` + `APP_PILOT_LIVE_UI_CONSENT=1`, TTY `QUALIFY`), fixed built-in synthetic journey, short deadline, no model/arbitrary target args, works with empty ledger, prints review evidence, never installs manifests. `scripts/test-concurrent-use.mjs --live --consent-disposable` now delegates to it instead of unconditional exit 3. Untested status is explicit when no worker is configured. |
| Local semantic editor identity/document verification weaknesses | `SemanticWorker.cs` now rejects empty runtime identity, includes selected-tab/ancestry path in document/control references, re-resolves and compares exact control/document identity at the write boundary, and verifies full value; `NativeInput.cs` refuses empty runtime identity at preparation and rejects capped/truncated TextPattern reads instead of accepting prefixes. |
| Unsupported physical keyboard on local window | Still explicitly refused for existing-local (`TARGET_ADDRESSED_KEYBOARD_FACILITY_MISSING`); real keyboard/chord execution is implemented in the isolated worker path only, never represented as a local value assignment. |
| Foreground-dependent production paths | Default production local route ledger remains empty; shared foreground launch/input never starts without a qualified route; local semantic worker refuses all foreground commands; guest worker confines real foreground/SendInput to the separate worker desktop. |
| Cleanup/reservation/recovery verification | Worker stop/cancel/release uncertainty surfaced as uncertain; stop tool reports worker cleanup status; full unit/integration suites cover reservation lifecycle, stale acks, competing owners, recovery, duplicate conflict, lost transport reply uncertain/no-replay, human launch denial, malformed config, cross-process native handshake. |

### Docs and qualification artifacts added

- `docs/app-pilot/architecture-2026-12-19.md`
- `docs/app-pilot/worker-provisioning.md`
- `docs/app-pilot/real-session-testing-2026-12-19.md`
- `scripts/qualify-apppilot.mjs`
- `tests/worker-production.test.ts`, `tests/qualification.test.ts`, `tests/fixtures/fake-pinned-transport.ts`, `tests/fixtures/simulated-guest-runner.ts`

## 3. Automated verification

Run from `agent/extensions/app-pilot` unless noted.

| Check | Result |
| --- | --- |
| `npm run typecheck` | **passed** (exit 0) |
| `node scripts/build-hosted-payload.mjs --check` | **passed** |
| `node scripts/build-protected-host.mjs --check` | **passed** (32 closure modules, 3994 bytes) |
| `npm test` (full registered suite) | **606 pass / 2 fail / 3 skipped (611 tests)** on the final rerun. The only failures are the 2 pre-existing sandbox `provision-app-pilot-test` `icacls` SID errors (1337), not AppPilot code; the earlier native-assets failure caused by rebuilding without JournalHost was resolved by the final native rebuild with JournalHost included. |
| Focused route/diagnostics/local suites | **70 pass** (`execution-route`, `route-availability`, `route-qualification`, `local-semantic-dispatch`, `connected-workflow`, `standalone-surfaces`) |
| Worker/qualification/native process suites | **16 pass** (`worker-production`, `worker-transport`, `concurrent-use`, `offline-qualification`, `qualification`) |
| `node scripts/test-concurrent-use.mjs --offline` | **passed** (15 pass, exit 0) |
| Native `Concurrency.Tests` (dotnet run) | **passed** — all local semantic vectors + guest worker protocol tests (hello auth, real non-simulated, keyboard capability, target refusal, unknown act schema, replay rejection, wrong signature) |
| Native `Observation.Tests --input-policy-only` | **passed** — including new empty-runtime-identity refusal and full read-back equality cases |
| `node --experimental-strip-types --test tests/native-assets.test.ts` | **passed after final rebuild** (structure-validates rebuilt bundle including JournalHost) |
| Qualification executable contracts | **3 tests passed** (forbidden args/consent/`--check`; explicit untested status; real pinned native helper handshake → launch refused without fixture catalog, no manifest installed) |
| Package closure tests (`package`, `protected-host`, `protected-host-packed`) | **passed** (24 pass across offline-qualification + package + protected suites) |
| Native Distribution rebuild | **passed** after extending PATH; final verified manifest digest `f6b2cebbbe15f4d9df622d5b161ead3be490bb4550e19d6f3defe4f9547b13ce` |

Pre-existing environment-only failures (unchanged by this pass): `tests/provision-app-pilot-test.test.ts`
fails in this sandbox with `icacls ... 1337 The security ID structure is invalid`
(2 tests). Do not weaken the real DACL; re-run on a normal Windows profile.

## 4. Capability status matrix

| Capability | Status | Evidence / remaining dependency |
| --- | --- | --- |
| Route place binding (`existing-local` vs `approved-worker`) | **Implemented + automatically verified** | `execution-route.ts`, `runtime.ts`, execution-route tests |
| Honest route diagnostics / granted vs executable operations / earliest first cause | **Implemented + automatically verified** | route-availability, standalone-surfaces, local-semantic-dispatch tests |
| Operator worker environment registry (closed schema) | **Implemented + automatically verified** | `worker-environment.ts`, worker-production tests |
| Pinned worker transport, automatic hello, cold-connector typed failure | **Implemented + automatically verified** | `worker-transport.ts`, worker-transport tests |
| Real guest worker executable/protocol (HMAC, replay, schema, capabilities) | **Implemented + automatically verified** | C# `GuestWorker.cs`, native Concurrency.Tests, real cross-process TS test |
| Real guest launch/attach/UIA inspect/bounded PNG capture/real keyboard-pointer/drag/verify/release | **Implemented, awaiting real-environment verification** | Compiled and protocol-tested; no live interactive worker desktop was provided/authorized |
| Visual-only/canvas bounded capture | **Implemented, awaiting real-environment verification** | Direct PrintWindow fallback with painted-pixel check; real canvas trial not run |
| Guarded vision model disclosure for worker captures | **Not implemented** (worker capture returns metadata/bounded frame transport; existing guarded vision route remains local-helper based) | Needs approved vision route wiring for worker captures before visual-model journeys |
| Local semantic worker identity/tab/boundary/full-value verification | **Implemented + native policy verified** | SemanticWorker.cs, NativeInput.cs, Observation.Tests; live approved app trial pending |
| Local existing-window target-addressed setText | **Implemented, awaiting live qualification** | Remains unqualified without live evidence/operator manifest; stock Notepad unqualified |
| Local physical keyboard (`type`/`chord`) on existing window | **Unsupported (refusal)** | No target-addressed physical event facility; explicit `TARGET_ADDRESSED_KEYBOARD_FACILITY_MISSING` |
| Isolated worker physical keyboard/pointer | **Implemented, awaiting real-environment verification** | Real SendInput path in guest worker; live worker trial pending |
| Worker operation id/receipt conflict + lost-reply uncertainty | **Implemented + automatically verified** | isolated-backend, worker-transport, worker-production tests |
| Qualification executable (consent, fixed journey, no auto-install) | **Implemented + automated contracts verified** | Passing live journey requires provisioned disposable worker |
| Simulated fixtures cannot qualify production | **Implemented + automatically verified** | simulator reports simulated; pinned transport rejects; evidence gate requires operator config |
| Cleanup/stop/release uncertainty reporting | **Implemented + automatically verified (offline)** | stop/release failure tests; real worker crash/modal/release live trial pending |
| Existing-local launch / shared foreground driver | **Unsupported (refusal by design)** | Default production ledger empty; no bypass |
| Real interactive worker provisioning / isolation evidence | **Blocked by external infrastructure** | No guest VM/test machine or operator connection configured in this workspace |
| Live acceptance matrix (Notepad, multi-control, browser/Electron, canvas, unseen app, concurrency, crash, Direct/Plan/Orchestrator) | **Awaiting real-environment verification** | See real-session-testing doc; all operator-authorized |
| Director User role integration | **Not implemented** (future; out of scope for this tree) | Separate approved design required |

## 5. Remaining blockers and precise technical causes

1. **No provisioned interactive worker environment**: the production worker route
   loads only an operator-owned `worker-environments.json` with pinned digests,
   allowed bridge endpoint and independent isolation evidence. None exists on this
   machine; no VM/bridge/guest catalog was installed or authorized. Therefore the
   qualification journey fails at `TARGET_NOT_IN_CATALOG` with the real helper, and
   all live guest actions remain unverified.
2. **Worker visual-model disclosure**: `app_pilot_capture` for a worker returns
   bounded frame metadata and the authenticated capture transport carries PNG bytes
   to the host, but the existing screenshot provenance/guarded vision disclosure
   pipeline is wired only for the local helper capture. Wiring approved vision
   disclosure for worker captures (and evidence-store redaction) is required before
   a visual-only model journey through the worker is claimed.
3. **Local existing-window qualification**: no live local trial/manifest was
   performed; stock Notepad and third-party apps remain unqualified. Local
   `type`/`chord` remains unsupported without a target-addressed keyboard facility
   and independent event witness.
4. **Unsaved-state indicator**: no generic third-party unsaved indicator is
   available; AppPilot reports `UNSAVED_INDICATOR_UNAVAILABLE` separately and never
   equates absence of a save call with proof of unsaved state.
5. **Pre-existing sandbox ACL test failures**: `provision-app-pilot-test` fails
   under this sandbox with `icacls` error 1337 (invalid SID); the provisioning code
   was not weakened. Run on a normal Windows user profile.
6. **Vision/guarded-route local live provider**: provider disclosure and real
   model journeys remain unrun (no live provider/Pi Terminal operator trial).
7. **Distributed native bundle signing/attestation**: bundle integrity is
   SHA-256 package integrity only, not code signing/publisher attestation.

## 6. Honest readiness assessment

- **Implemented and automatically verified**: route selection/diagnostics,
  operator worker registry/pinned transport, real native guest worker protocol and
  cross-process handshake, exhaustive action schema/duplicate receipt conflict,
  local semantic identity/boundary fixes, consent-gated qualification executable,
  packaging closure/typecheck/offline suites.
- **Implemented but awaiting real-environment verification**: every real guest
  desktop effect (launch/attach, UIA, PNG capture, real keys/pointer/drag,
  verify/release, watchdog/crash recovery), live qualification pass, local
  existing-window semantic setText on an approved app, and the full acceptance
  matrix.
- **Blocked / not ready to claim**: general-purpose computer use. AppPilot is now
  an experimentally implemented Windows computer-use engine with a real isolated
  worker path, not yet a live-qualified general-purpose product. The operator must
  provision a disposable worker, run the qualification executable under consent,
  review evidence, and then execute the real-session matrix. Do not claim Notepad
  or any third-party application support until those live rows pass with an active
  operator elsewhere and clean release evidence.
