# Verification: AppPilot end-to-end reliability (2026-12-12)

Plan: `.pi/plans/2026-12-12-1610-apppilot-end-to-end-reliability.md`

All commands were run from `agent/extensions/app-pilot` on Windows x64. `dotnet` was not on
`PATH`, so `PATH` was prefixed with `C:\Program Files (x86)\dotnet` and
`APP_PILOT_DOTNET_EXE` was set for the native build.

| Gate | Command | Result |
| --- | --- | --- |
| Typecheck | `npm run typecheck` | **pass** (exit 0) |
| Unit suite | `npm test` | **483 tests, 480 pass, 0 fail, 3 skipped** |
| Cross-process writer (10 runs) | `node --experimental-strip-types --test --test-name-pattern "two processes sharing one protected root" tests/execution-journal.test.ts` | **10/10 pass** |
| Native build | `APP_PILOT_JOURNAL_HOST_EXE=... npm run build:native` | **pass**; helper and hashed closure published to `native/artifacts/win-x64` |
| Native contract | `npm run test:native-contract` | **7 tests, 7 pass, 0 fail** |
| Installed native smoke | `npm run test:installed-native` | **pass**: verified packed helper handshake/status (zero grants) and owner shutdown |
| Native input policy | `dotnet run --project native/Observation.Tests/Observation.Tests.csproj -- --input-policy-only` | **pass** (guardian baseline, arm/tag, focus containment, one-use frame, postcondition separation, delivery-vs-readback) |

Notes:

- `test:installed-native` initially failed with `NATIVE_ASSET_INVALID` because the native manifest
  had `journalHost: null`. It passed after building the journal host and passing
  `APP_PILOT_JOURNAL_HOST_EXE` into `build:native`, as the existing build scripts expect.
- One unit test (`host-grant-adoption`) asserted the old source shape of `retire`; it was updated
  for the new bounded `retire(options)` signature.
- The cross-process writer test was made deterministic by deriving the custody assertion from the
  observed admission instead of assuming a writer always won the race.

## Live acceptance

**NOT RUN.** The live desktop matrix (Notepad packaged, VS Code, Excel: launch/attach, observe,
coordinate click, type, stop, re-attach, disconnect) needs a human at an unlocked Windows desktop
with explicit consent and disposable content. An agent cannot attest it. Record PASS/BLOCKED/NOT RUN
per case with the exact refusal code when a human performs it.
