# AppPilot custody recovery and app identity — verification (2026-12-11)

Plan: `.pi/plans/2026-12-11-1358-app-pilot-custody-app-identity.md`

No publish, tag, signing or live-desktop consent was performed.

## Automated results

| Check | Result |
| --- | --- |
| `npm --prefix agent/extensions/app-pilot run typecheck` | **pass** |
| `npm --prefix agent/extensions/app-pilot run test:unit` | **1 flaky failure** in the full run: `execution-journal.test.ts` → "two processes sharing one protected root admit at most one writer" (`clear !== held`). The same test **passes in isolation** (179 ms). All other unit tests passed. |
| `npm --prefix agent/extensions/app-pilot run test:runtime` | **64/64 pass** |
| `npm test` (root) | **243/243 pass** |
| `git diff --check` | **pass** (CRLF conversion warnings only) |

The flaky journal test is a concurrency/timing case, not a deterministic assertion changed by this work; it passes when run alone. It should be hardened separately (bounded retry/cleanup) rather than treated as a product failure.

## What was implemented

- Custody status now separates blocking holds, acknowledged-unknown evidence and unclassifiable metadata; `/app-pilot journal abandon [latest|run/attempt]` reuses the digest-bound acknowledgement; recovery no longer requires beta mode; the acknowledgement command always names the attempt's last record digest.
- App-execution-alias detection compares the actual `%LOCALAPPDATA%\Microsoft\WindowsApps\<alias>` path, so classic `System32\notepad.exe` is accepted. A packaged image path is refused with `LAUNCH_PACKAGE_IMAGE`.
- Classic and packaged variants have separate `entryId` values under one logical `appId`; genuine aliases resolve to verified packaged entries; `/app-pilot apps repair [id]` replaces a stale or duplicate logical app; launch resolution reports `LAUNCH_ENTRY_NEEDS_REPAIR` instead of masking variants.
- Packaged process identity is read with a PowerShell P/Invoke (`GetApplicationUserModelId`), and classic-to-packaged handoff is stopped exactly and reported as `LAUNCH_HANDOFF_REQUIRES_ATTACH`. No native helper protocol change was made.

## Operator-gated checks (NOT RUN)

- Classic Notepad launch and input.
- Windows Store/MSIX Notepad launch and input.
- Real WindowsApps alias resolution.
- Classic-to-packaged handoff on a live desktop.
- Real journal recovery of a crashed/closed session.

These require a human at an interactive Windows desktop with explicit AppPilot live-UI consent. They are **NOT RUN**, not passed.

## Residual custody-recovery fix (2026-12-11)

- Journal recovery/admin operations now use a recovery-only handle that ignores `workflow.appPilot.enabled`/`mode`, carries no qualification and pins `betaUnqualifiedEffects:false`; status reports `effectsAllowed:false` while disabled.
- `/app-pilot connect` recovery runs before the self-enable write, and the live-owner refusal is shared by connect and `journal recover`.
- Typed custody confirmations are whitespace-normalized (trim, collapsed whitespace, surrounding quotes) with a bounded mismatch diagnostic.
- `/app-pilot apps repair` no longer opens a picker: with no id it lists entries and refuses; an ambiguous appId is refused instead of repairing the first match. Its notice states it is catalog-only and does not clear custody.
