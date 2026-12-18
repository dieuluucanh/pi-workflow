# AppPilot route-incident evidence — 18 December 2026

Offline implementation and verification evidence for the plan `2026-12-18-1635-crlf-probe.md` (the 16:08 route-admission incident repair). **No live desktop, real Notepad, real provider/Pi Terminal journey, human operator trial, live qualification manifest install or guest VM was run in this row.** Stock Notepad remains explicitly **unqualified**. No commit was made; uncommitted rows 1–11 were preserved. This file is new and does not replace or alter `docs/app-pilot/repair-evidence-2026-12-18.md`.

## Incident reproduced from the plan and source

Session `01a289e9-42c9-732a-9bd6-12c74a61ef3a` (2026-12-18 16:08 UTC): `app_pilot_status` advertised `desktop.observe`, `desktop.capture` and `desktop.native-action` as available; `app_pilot_launch({app:"notepad"})` refused `CONCURRENT_USE_UNSUPPORTED`; target selection succeeded; an approved `[observe, type]` plan then reached a late generic refusal at `app_pilot_step({action:"start"})` — a bookkeeping boundary — after the plan and scope were already sealed. Nothing was typed.

The verified repair properties now covered offline:

- Route admission is enforced only on real effect boundaries, not `app_pilot_step start` or other bookkeeping/plan-lifecycle paths.
- A production host-owned route authority derives every `RouteFacts` field from named host sources: verified native asset manifest digest (`hostBuild`/`workerBuild`), approved grant `appId`, fixed `controlClass: "window-root"`, `controlVersion: "1"`, reservation-driver `exclusionMethod`, and host-owned `liveAuthority`. The observed editor `controlType` is semantic observation/diagnostics evidence only and is never a route support key.
- One centralized existing-local operation/semantics table maps registered tool gates and `LocalUiaBackend` to the same exact support key: tool `observe` → `inspect/inspect`; `setText` → `act-set-empty-text/set-empty-text`; `type`/`chord` stay `keystrokes`; backend `reserve/lifecycle`, `compare/inspect`, `verify/inspect`; `release`/`cancel` perform no route check.
- Status and `/app-pilot diagnostics last` are route-aware: unavailable local effects are no longer advertised as available, and refusals name the route need, code, stage and first missing/mismatched key fields without raw text, titles, paths or keys.
- Literal `setText` is routed only through the qualified local semantic path after an observation in the same step; physical `type`/`chord` never substitute a value assignment and refuse with `TARGET_ADDRESSED_KEYBOARD_FACILITY_MISSING` without document mutation.
- A closed host-owned qualification manifest at the fixed path `<agentDir>/runtime/app-pilot/route-qualification.json` can be installed only by the human-only `/app-pilot route qualify <path-to-manifest.json>` command after interactive confirmation. No model tool can invoke it; missing/malformed manifests leave an empty ledger with a bounded diagnostics reason.

## Source and loaded artifact identity

Observed in this workspace on 2026-12-18. These identify the uncommitted working tree used for the offline checks below; they are **not** a live-qualified release identity.

| Item | Observed value |
| --- | --- |
| Git HEAD | `4cbce345b047c0e4cc679cea862c2760bfe99499` (rows 1–11 uncommitted; no commit made) |
| `agent/extensions/app-pilot/index.ts` SHA-256 | `0aafc2fd05f28fd783923bd068c14614b4190d87cfd1595cdeb7ae34dd0561d0` |
| `runtime.ts` SHA-256 | `af4108abe466aa15a06b9d48db9bcb0475e992ba249e62fded0c6a143ce1c03e` |
| `contracts.ts` SHA-256 | `b50bc9a7c9e60f14b8401dea16c643fc9b673976521bd17eecc3835dca9b9373` |
| `execution-route.ts` SHA-256 | `a36fae58d820821689d6d513f636a57759a37be7cf19f8b1a96cb9ae8e8cdf8d` |
| `route-qualification.ts` SHA-256 | `58aa7b3d0630291fcee7c2cd33694b7a6ec4c42998214d360900a7251a59001a` |
| `local-route-mapping.ts` SHA-256 | `a35cf906655f503992851db47d0fa3264eaaaf37e67b547c1410abe200e99846` |
| `reservation-watchdog-driver.ts` SHA-256 | `6b78065e42d1fb3d377544e9f2896a1738f9eb6d0c86313e76d5946fa0b3921f` |
| `local-uia-backend.ts` SHA-256 | `e7b14228edec55c39b375ecb47a3b8ddfd949ff158989a2f52a9da50418a6321` |
| `native-assets.ts` SHA-256 | `c6e893caf5d148f41410b98c3c27fddbf576a8dc3412d826a0c359bf5be5d334` |
| Loaded `AppPilot.Helper.exe` SHA-256 (`native/artifacts/win-x64`) | `557651969badb0997f0f493ad8d82074cda591347bb5271ded16aead309e960d` |
| Loaded `AppPilot.Helper.dll` SHA-256 | `af5b263e2790532ede09cc8a6113d099d1ff3022ca9c3c5136bdfecfda7e64f3` |
| Loaded `AppPilot.JournalHost.exe` SHA-256 | `d7f2e13b985f9f7a03a5c8688d583df9cd1990217263eeb0cde4d06cfaf684a4` |
| Loaded `app-pilot-native-assets.json` SHA-256 | `13603c07b467bb9e1a6ed5ef9009590f0418fd1573cc527e44766da5d32a62af` |
| Loaded `app-pilot-build-metadata.json` SHA-256 | `47caeed7ee643690145bfc306b68076abdcf6c38b74a5d50e49838c185ec747d` |
| Native bundle facts | schema 3, package `@dieulc/app-pilot`, `win-x64`/AMD64, Release, protocol 2, SDK `10.0.405`, 252 files |
| Node | `v24.22.2` |

The native `native/artifacts/win-x64` bundle was **not rebuilt** in this pass; the hashes above are the packaged artifacts present in the workspace (matching the earlier recorded bundle identity). Any live trial must re-record the artifacts actually loaded by the candidate profile; do not reuse these hashes as live-trial proof.

## Offline verification observed in this row

All commands were run from `agent/extensions/app-pilot` unless noted. This row ran bounded offline checks only; the plan's full `## Verification` (including `npm test`, native `dotnet` builds/tests, `scripts/verify-packages.mjs` and the full pack gate) is **not** claimed here and remains parent-owned.

| Check | Command | Observed result |
| --- | --- | --- |
| TypeScript | `npm run typecheck` | exit 0 |
| Focused route / qualification / diagnostics / support trace | `node --experimental-strip-types --test tests/execution-route-step-start.test.ts tests/execution-route.test.ts tests/route-qualification.test.ts tests/route-availability.test.ts tests/local-route-mapping.test.ts tests/local-semantic-dispatch.test.ts tests/support-trace.test.ts tests/runtime-refusals.test.ts` | **43 pass, 0 fail, 0 skipped** |
| Focused local semantic / Notepad boundary / reservation / operator surfaces / package | `node --experimental-strip-types --test tests/local-uia-backend.test.ts tests/local-notepad-proof.test.ts tests/target-reservation.test.ts tests/reservation-watchdog-driver.test.ts tests/connected-workflow.test.ts tests/standalone-surfaces.test.ts tests/offline-qualification.test.ts tests/plan-contract.test.ts tests/concurrent-use.test.ts tests/package.test.ts` | **94 pass, 0 fail, 0 skipped** |
| Package closure and protected host | `node --experimental-strip-types --test tests/package.test.ts tests/protected-host.test.ts` | **10 pass, 0 fail, 0 skipped** |
| Hosted payload closure | `node scripts/build-hosted-payload.mjs --check` | exit 0 |
| Concurrent-use offline runner | `node scripts/test-concurrent-use.mjs --offline` | **8 pass, 0 fail** |
| Protected-host closure — first run | `node scripts/build-protected-host.mjs --check` | **exit 1** — `protected-host.cjs differs from the registered protected closure; run npm run build:protected-host` (`scripts/build-protected-host.mjs:191`) |
| Protected-host closure — after regeneration | `node scripts/build-protected-host.mjs` then `node scripts/build-protected-host.mjs --check` | regenerated `protected-host.cjs` to 32 closure modules / 3994 bytes; check exit 0 |

### First failure and remediation

The only failing offline check observed in this row was the stale generated protected-host closure: rows 1–11 added `local-route-mapping.ts` and `route-qualification.ts` to the `runtime.ts` import reachability, so the registered `protected-host.cjs` closure omitted them. Regenerating the generated artifact added the two modules (32 closure modules total) without editing any row 1–11 source; the check then passed. No other offline failure was observed. The native distributed bundle was not rebuilt.

### Row-specific acceptance evidence

- **Diagnostics/support trace identify route need/code/first cause without raw text/titles/paths/keys**: route-aware status and `/app-pilot diagnostics last` expose `routeAvailability.operations[]` with `action`, `operation`, `semantics`, `state`, `available`, and `refusal {code, stage, missing, mismatched, expected, actual}`, plus `firstCause {action, operation, semantics, code, stage, missing, mismatched, expected, actual}`. The exported payload also carries `routeQualification {status, reason, entryCount, evidenceRevision}` and the bounded, redacted support-trace `report` (`firstFailure`, `lastValidStage`, `earliestInvalidationCause`, `issues`, `ok`, events with per-run handle/view aliases only). Route denial details pass only bounded key names and whitelisted fact values; support trace records only closed codes/bounded aliases and rejects free-form values. Offline tests assert diagnostics remain path-free and that trace fixtures replay with redacted aliases and no raw secrets.
- **Incident cannot recur as a generic late refusal**: the 16:08 regression tests prove `step start` succeeds with no route decision, side effect, worker spawn or reservation; `app_pilot_launch` keeps `CONCURRENT_USE_UNSUPPORTED` with `delivery: "none"` and next action `ask the human to open the app, then call app_pilot_select_target`; unqualified `observe`/`setText` refuse at the effect boundary with the exact missing qualification code and zero spawns/reservations/UIA/focus; status no longer advertises unavailable local effects as available and `nextAction` names the refused action, code, missing key and `/app-pilot diagnostics last`.
- **Qualified-path scope**: the complete five-pair manifest entry test (`inspect/inspect`, `reserve/lifecycle`, `act-set-empty-text/set-empty-text`, `compare/inspect`, `verify/inspect`, fixed `controlClass: "window-root"`) completes against the cooperative fixture/test host only. It is **not** evidence for stock Notepad and does not qualify Notepad.
- **Physical keyboard refusal**: offline registered-tool tests prove `type`/`chord` refuse with `TARGET_ADDRESSED_KEYBOARD_FACILITY_MISSING` and zero document mutation; `setText` never reaches native keyboard input (`decideInput`/`windowsHumanInputAction`/`canonicalWindowsInputPayload` reject or exclude it).

## Remaining dependencies and live-trial gates (not run)

| Area | State | Dependency |
| --- | --- | --- |
| Stock Notepad (packaged Windows 11 26300 and classic Win32) | **unqualified / live-not-run** | Actual installed Notepad window demonstrated live while the operator remains active in another app; observed editor `controlType` recorded from bounded local semantic observation and diagnostics; human writes and installs the exact five-pair manifest via `/app-pilot route qualify <path-to-manifest.json>` |
| Blank-Notepad literal `setText` live trial | **live-not-run** | Human-authorized disposable environment; exact commands in `docs/app-pilot/live-concurrent-use-operator-script.md`; must observe one exact token, open/unsaved state, unchanged other editor, verified release, unsaved indicator reported separately if unavailable |
| Physical-keyboard (`type`/`chord`) live refusal trial | **live-not-run** | Same live environment after qualified observation is available; require `TARGET_ADDRESSED_KEYBOARD_FACILITY_MISSING` and zero document change |
| Real provider/Pi Terminal journey, real operator in B | **live-not-run** | Human-authorized live session; not part of offline completion |
| `/app-pilot route qualify` live install | **not run** | Only after human observes completed live trial; interactive confirmation required; no model tool can invoke it |
| Target-addressed physical keyboard event facility | **blocked/unavailable** | No supported target-addressed event facility plus independent event witness currently proven; value assignment never substitutes for typing |
| Independently verified interactive guest isolation | **blocked/unqualified** | Approved disposable guest, pinned guest identity/package digest and independent isolation evidence not configured |
| Real watchdog crash/modal/owner-change recovery on a third-party window | **live-not-run** | Requires disposable live qualification; offline fake-spawn/state-machine evidence only |
| Distributed native artifact live qualification | **not run** | Bundle not rebuilt in this pass; fresh authorized native build/verify and installed-candidate matrix required before recording a live artifact identity |
| Full plan `## Verification` (`npm test`, dotnet native tests, `verify-packages.mjs` pack gate) | **not run in row 12** | Parent runs the plan's full verification before final acceptance |

## Diagnostics export instructions

For a live trial, enable the opt-in local support trace before starting Pi Terminal (or have the host inject it); never enable it by a model tool, config override or environment bypass inside AppPilot itself:

```powershell
# PowerShell: from the repo root, before launching the isolated Pi Terminal profile
$env:APP_PILOT_SUPPORT_TRACE = "1"
```

```bash
# bash equivalent
export APP_PILOT_SUPPORT_TRACE=1
```

After the trial completes, in Pi Terminal run:

```text
/app-pilot diagnostics last
```

Copy only the redacted JSON export (it is also what `/app-pilot diagnostics` returns). Verify before saving/sharing that it contains `schemaVersion: 2`, `localOnly: true`, `routeQualification`, `routeAvailability`, and the `report` with `firstFailure` / `lastValidStage` / `earliestInvalidationCause` and alias-only events, and that it contains **no raw entered text, token, window title, filesystem path or credential/key**. Store it with the dated trial evidence; never paste it into a model-visible tool result. The offline tests assert the route availability export is path-free and that support trace rejects free-form values; a live export still requires human review.

## What was not done

- No live desktop/provider/operator trial, no real Notepad interaction, no live physical-keyboard test, no guest VM, no `/app-pilot route qualify` invocation.
- No change to `docs/app-pilot/repair-evidence-2026-12-18.md`; no plan edit; no source edits outside the generated protected-host closure regeneration needed to pass the closure check; no commit.
- Full plan verification commands not run (parent-owned).
