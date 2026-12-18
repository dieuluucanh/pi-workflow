# Live two-app concurrent-use operator script

Status: **not yet run**. Offline implementation and negative controls are in `tests/concurrent-use.test.ts`, `tests/worker-transport.test.ts` and `native/Concurrency.Tests`. Run this only on a separately provisioned disposable Windows guest/desktop with informed consent. Never inject negative-control faults into your regular apps and never ask/require the operator to stop using B.

## 0 · Preparation (host terminal)

From the repository root (or the isolated profile directory you intend to test):

```powershell
cd agent/extensions/app-pilot
npm run typecheck
npm run build:native
npm run verify:native-package
node scripts/test-concurrent-use.mjs --offline
```

Build the cooperative test target (it is a disposable fixture, not Notepad):

```powershell
dotnet run --project native/Fixture.App/Fixture.App.csproj -- --cooperative --sibling
```

The fixture exposes two documents (`Document A` / `Document B`), a status/unsaved indicator, a modal trigger, observable operator-input rejection counters, a sibling unrelated text surface, and an optional named-pipe control channel `--control-pipe=<name>` that can `RESERVE`, `RELEASE` and `STATUS` without receiving any token or returning an expected result to Pi.

Launch Pi Terminal against an isolated profile with AppPilot enabled only for that disposable profile (`node scripts/app-pilot-launch.mjs` after `node scripts/app-pilot-profile-setup.mjs --help` confirms the profile commands you intend to use). Do not reuse your normal profile.

## 1 · Capability check before any effect

In Pi Terminal run `/app-pilot status`. Then call `app_pilot_status` through the model and confirm:

- `operationSupport.localBackgroundControl` is `qualified` only if the installed local backend has been explicitly qualified; today it is `unsupported` until a live trial succeeds.
- `operationSupport.isolatedControl` is `qualified` only when a separately provisioned pinned guest is configured and independent environment evidence was supplied.
- For the local literal-text requirement, print `/app-pilot diagnostics last` and compare the route/capability table in `docs/app-pilot/local-app-capability-table.md`.

If the route is unsupported, record the exact bounded code (`CONCURRENT_USE_UNSUPPORTED` / `ISOLATION_UNVERIFIED` / `LOCAL_EXCLUSION_UNQUALIFIED`) and **stop preparing effects**. Do not switch applications, enable a bypass, or ask the operator to bring a window forward.

## 2 · Conduct the trial while B stays in normal use

1. Create/confirm one empty document in A and leave B visibly editable. Note the exact build IDs reported by `/app-pilot diagnostics last` and the loaded helper hashes.
2. In B start typing a distinctive baseline sentence and deliberately hold a modifier or drag across the next step so B activity spans the entire AppPilot action (defeats an idle-wait implementation).
3. While continuing to type/drag in B, give Pi this exact instruction and a fresh synthetic token, for example `AP-TOKEN-7Q3`:

   > Use AppPilot to enter this token exactly once in the existing blank Notepad/cooperative fixture document. Verify it, leave it open and unsaved, and release it.

4. During the reservation interval, try to interact with A (type/click in A); A must reject/ignore the operator edit. Keep using B and answer any real Pi confirmation prompt from B.
5. Observe the visible reservation indicator and emergency stop (`Ctrl+Alt+Pause` per existing AppPilot guidance; plus the human-only `/app-pilot stop` and AppPilot Stop control). Do not use B's clipboard sentinel or focus as the target surface.
6. Ask Pi for `app_pilot_report`; then run `/app-pilot diagnostics last` for the redacted local export. Confirm:
   - A contains exactly one copy of the token and no other editor changed.
   - A remains open and unsaved (if the unsaved indicator is unavailable, record that as missing evidence rather than claiming it).
   - B's expected characters and held modifier/drag are intact; no B character was lost, no focus flicker/clipboard change/target stray click occurred.
   - A's reservation released, no held input remains, and a second attempt cannot duplicate the effect or replay an uncertain write.

## 3 · Repeat and score separately

- Repeat with direct Build (`/build` or the configured direct flow), planned Build (`/plan` + approval) and, when available, a real Orchestrator child. Record each separately.
- In a fresh trial request **actual keyboard typing** in an existing local window; require target-addressed event evidence. When no such facility is available, require the refusal `TARGET_ADDRESSED_KEYBOARD_FACILITY_MISSING` and no document change.
- In another trial use `/app-pilot stop` mid-action, inspect both apps, then confirm a fresh attempt refuses duplicate/uncertain replay.
- Score a worker trial separately only with an explicitly approved fresh guest environment, pinned worker identity/package digest and independent operator/host isolation evidence. A synthetic fixture or isolated guest trial cannot earn a local-window Notepad pass.
- Execute negative controls only against the disposable fixture: lost B character, focus theft between samples, stray target click, accepted write after Stop, orphan reservation, duplicate write after lost receipt, route that waits for B to go quiet. The offline harness already rejects all of them; the live script must record each rejection.

## 4 · Evidence to return

Write one dated evidence row per trial with: source/loaded build IDs, route and capability table snapshot, command/script, counts (B events before/during/after, A writes, reservation transitions), first failure (if any), current proof, remaining dependency and next test. Explicitly separate implemented, offline passed, live passed, unsupported and blocked. Leave the local Notepad claim open until every required column is demonstrated on the actual installed window while the operator kept working in B.
