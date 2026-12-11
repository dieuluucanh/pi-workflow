# AppPilot live-action repair — verification (2026-12-11)

Branch: `feature/app-pilot`; base recorded in the worktree at `79a0378`.
No commit, tag, publish, package push, signing, or live desktop consent was performed.

## Automated results

| Check | Result |
| --- | --- |
| `npm test` (root) | **243/243 pass** |
| `npm --prefix agent/extensions/app-pilot run typecheck` | **pass** |
| `npm --prefix agent/extensions/app-pilot run test:unit` | **418 tests: 415 pass, 3 skipped, 0 fail** |
| `npm --prefix agent/extensions/app-pilot run test:runtime` | **60/60 pass** |
| `npm --prefix agent/extensions/app-pilot run test:native-contract` | **7/7 pass** |
| `npm --prefix agent/extensions/app-pilot run test:native` | **17 pass, 1 skipped** (real-helper integration skipped without `APP_PILOT_HELPER_EXE`) |
| `npm --prefix agent/extensions/app-pilot run test:installed-native` | **pass** (isolated `PATH`, no .NET runtime needed) |
| `APP_PILOT_JOURNAL_HOST_EXE=…/native/artifacts/win-x64/AppPilot.JournalHost.exe npm --prefix agent/extensions/app-pilot run test:journal-native` | **15/15 pass** |
| `dotnet run --project native/Observation.Tests -- --input-policy-only` | **pass** (focus containment, `FOCUS_UNVERIFIED`, newline/tab, Ctrl+N) |
| `npm --prefix agent/extensions/app-pilot run build:native` | **pass** with pinned .NET SDK `10.0.404`; helper, JournalHost and hashed closure republished |
| `npm --prefix agent/extensions/app-pilot run build:native-contract` | **pass** |
| `git diff --check` | **pass** (CRLF conversion warnings only) |

Build artifacts updated by the native publish: `native/artifacts/win-x64/` including
`AppPilot.Helper.exe`, `AppPilot.JournalHost.exe`, `app-pilot-native-assets.json` and
`app-pilot-build-metadata.json`. No protocol version change was required.

## Operator-gated checks (not run)

The following commands returned the documented `BLOCKED` guard (exit 2) because no
`APP_PILOT_LIVE_UI_CONSENT=1`/interactive desktop consent was supplied:

- `npm --prefix agent/extensions/app-pilot run test:observation:native`
- `npm --prefix agent/extensions/app-pilot run test:live`

The live Windows 11 Notepad/Paint matrix, packaged AUMID COM activation on a real packaged
instance, provider disclosure, and real native input are therefore **NOT RUN**. The packaged
port has fake-port coverage only; COM/environment qualification remains an operator check.

## Fixed during verification

- Restored the platform-neutral boundary after the runtime packaged-identity type edit
  (`win32` moved to `enforcement.ts` as `AppPilotIdentityKind`).
- Rebuilt hosted/protected payloads after source changes.
- Journal-native required the built `AppPilot.JournalHost.exe` via
  `APP_PILOT_JOURNAL_HOST_EXE`; it was not a source failure.
- Added/updated existing test files for v2 target identity, bridge/package fields, launch
  catalog v2, packaged fake-port activation, connected package matching, and the full action
  set. No new test file needed registration in the package script lists.
