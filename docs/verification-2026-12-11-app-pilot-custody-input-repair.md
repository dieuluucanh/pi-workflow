# AppPilot custody, connect/disconnect and input repair — verification (2026-12-11)

Branch: `feature/app-pilot`. Plan: `.pi/plans/2026-12-11-1013-apppilot-custody-input-repair.md`.
No publish, tag, merge, signing, or live-desktop consent was performed.

## Automated results

| Check | Result |
| --- | --- |
| `npm --prefix agent/extensions/app-pilot run build:native` | **pass** (helper + JournalHost; 339-asset closure) |
| `npm --prefix agent/extensions/app-pilot run build:native-contract` | **pass** |
| `npm test` (root) | **243/243 pass** |
| `npm --prefix agent/extensions/app-pilot run typecheck` | **pass** |
| `npm --prefix agent/extensions/app-pilot run test:unit` | **436 pass, 3 skipped, 0 fail** |
| `npm --prefix agent/extensions/app-pilot run test:runtime` | **64/64 pass** |
| `npm --prefix agent/extensions/app-pilot run test:native-contract` | **7/7 pass** (`APP_PILOT_DOTNET_EXE` set to the pinned SDK) |
| `npm --prefix agent/extensions/app-pilot run test:native` | **17 pass, 1 skipped** (real-helper integration skipped without `APP_PILOT_HELPER_EXE`) |
| `npm --prefix agent/extensions/app-pilot run test:installed-native` | **pass** |
| `APP_PILOT_JOURNAL_HOST_EXE=… npm --prefix agent/extensions/app-pilot run test:journal-native` | **15/15 pass** |
| `dotnet run --project agent/extensions/app-pilot/native/Observation.Tests -- --input-policy-only` | **pass** (input-surface/keyboard-overlap/covered-point/owned-modal cases) |
| `npm --prefix agent/extensions/app-pilot run verify:native-package` | **pass** (339 files packed) |
| `git diff --check` | **pass** (CRLF conversion warnings only) |

`build:native` needs the separately built `AppPilot.JournalHost.exe` passed through
`APP_PILOT_JOURNAL_HOST_EXE`; it was built to an external temp directory and copied into
`native/artifacts/win-x64/`. The stray parent `native/artifacts/AppPilot.JournalHost.exe` was
removed from the index/disk and the parent artifacts directory is now ignored.

## Fixed in this pass

- Pre-effect startup failures close a captured client and drain only after a proved close; a
  no-client unproven spawn stays held. The lifecycle promotes only a `blocked` outcome with a
  dispatched effect to `uncertain`; the journal maps `blocked` to `delivery:"none"`.
- `/connect` uses the ack-filtered admission barrier, and the new `/app-pilot journal recover`
  prints/requires the exact typed acknowledgement. A pre-existing hold is never auto-cleared.
- Connected-session minting carries classic and packaged identity; `packageFullName` is optional.
- Connect/disconnect are durable: one field-wise restore, owner liveness, malformed-manifest
  tolerance, preserved extra settings, and `disconnect --recover-orphan`.
- The connected hard action cap is enforced.
- Named packaged discovery, alias refusal, packaged-port parse/re-inspection fixes, and
  `LAUNCH_PACKAGE_QUERY_FAILED` fail-closed handling.
- Input and capture surfaces are split; `app_pilot_input` uses the proved startup ownership check.
- Status reports the admission hold and a bounded, non-interfering journal read.

## Operator-gated checks (not run)

`scripts/app-pilot-notepad-smoke.mjs` deliberately omits the execution journal and is labelled
non-production/durability-bypass, so it cannot verify `/journal recover`; the dotnet fixture
runner has no Pi session. The live Notepad/Paint packaged matrix, VS Code overlap/click/type
matrix, reload-disconnect, and journal recovery remain **NOT RUN** without a human at the desktop
and `APP_PILOT_LIVE_UI_CONSENT=1`.
