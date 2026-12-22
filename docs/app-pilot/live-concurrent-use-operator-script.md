# Live two-app concurrent-use operator script (historical/optional advanced qualification)

> **Superseded for normal use (2026-12-19).** Normal zero-setup use is described in [real-session-testing-2026-12-19.md](real-session-testing-2026-12-19.md); it needs no qualification manifest, worker setup, profile setup or `apps add`, and background UIA is the default concurrent path while foreground takeover is explicitly approved. This script remains as optional advanced/legacy qualification context; the manifest flow it references is ignored by the default local path.

Status: **not yet run live**. Offline implementation and negative controls are in `tests/concurrent-use.test.ts`, `tests/worker-transport.test.ts`, `tests/route-qualification.test.ts`, `tests/local-semantic-dispatch.test.ts`, `tests/route-availability.test.ts` and `native/Concurrency.Tests`. Run this only on a separately provisioned disposable Windows guest/desktop with informed consent. Never inject negative-control faults into your regular apps and never ask/require the operator to stop using B.

## Trial status matrix (separate states; no status is inferred from another)

| Item | Implemented | Offline passed | Live not run / blocked |
| --- | --- | --- | --- |
| Route admission truthfulness (route-aware status, launch refusal, ungated step start, effect-boundary refusal) | yes | yes — 43-test focused route/qualification/diagnostics batch | live provider/Pi journey **not run** |
| Production route authority / fixed `window-root` / centralized mapping | yes | yes — `route-qualification.test.ts`, `local-route-mapping.test.ts`, `route-availability.test.ts` | live trial facts **not run** |
| Qualification manifest loader + human-only `/app-pilot route qualify` | yes | yes — validation/atomic/confirmation/replay tests | live install **not run** |
| Blank-Notepad literal `setText` | yes for qualified local semantic path; **stock Notepad unqualified** | yes — cooperative fixture/test-host only | **live not run** — actual installed window with operator active in another app still required |
| Physical keyboard `type`/`chord` | explicit refusal `TARGET_ADDRESSED_KEYBOARD_FACILITY_MISSING` | yes — zero document mutation | live refusal trial **not run**; facility **blocked/unavailable** |
| Diagnostics/support trace first cause + redaction | yes | yes — `route-availability.test.ts`, `support-trace.test.ts` | live export review **not run** |
| Watchdog/exclusion, isolated guest, distributed native artifact live qualification | implemented offline only | offline/fake-spawn/contract checks only | **live not run / blocked** — disposable guest, live third-party recovery, fresh authorized native build |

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
- In a fresh trial request **actual keyboard typing** in an existing local window; require target-addressed event evidence. When no such facility is available, require the refusal `TARGET_ADDRESSED_KEYBOARD_FACILITY_MISSING` and no document change. Use the exact commands in sections 5–7 below.
- In another trial use `/app-pilot stop` mid-action, inspect both apps, then confirm a fresh attempt refuses duplicate/uncertain replay.
- Score a worker trial separately only with an explicitly approved fresh guest environment, pinned worker identity/package digest and independent operator/host isolation evidence. A synthetic fixture or isolated guest trial cannot earn a local-window Notepad pass.
- Execute negative controls only against the disposable fixture: lost B character, focus theft between samples, stray target click, accepted write after Stop, orphan reservation, duplicate write after lost receipt, route that waits for B to go quiet. The offline harness already rejects all of them; the live script must record each rejection.

## 4 · Evidence to return

Write one dated evidence row per trial with: source/loaded build IDs, route and capability table snapshot, command/script, counts (B events before/during/after, A writes, reservation transitions), first failure (if any), current proof, remaining dependency and next test. Explicitly separate implemented, offline passed, live passed, unsupported and blocked. Leave the local Notepad claim open until every required column is demonstrated on the actual installed window while the operator kept working in B.

For the Notepad live trial, also read the observed editor `controlType` from the bounded local semantic observation and `/app-pilot diagnostics last` and record it in the dated evidence file for verification. The manifest support key stays fixed at `controlClass: "window-root"` for every entry; do not put the observed `controlType` into the manifest key. After the human observes the completed live trial, write the manifest matching the exact five-pair entry set in `docs/app-pilot/local-app-capability-table.md` and install it only via the human-only command `/app-pilot route qualify <path-to-manifest.json>` (interactive confirmation required; no model tool can invoke it).

## 5 · Exact blank-Notepad literal-text trial commands

Preparation (host terminal, repository root or isolated profile checkout):

```powershell
cd agent/extensions/app-pilot
npm run typecheck
npm run build:native
npm run verify:native-package
node scripts/test-concurrent-use.mjs --offline
```

Launch Pi Terminal against an isolated disposable profile as in section 0 (for example `node scripts/app-pilot-launch.mjs` after confirming the profile setup commands). Enable the opt-in local support trace for this trial in the launching shell first:

```powershell
$env:APP_PILOT_SUPPORT_TRACE = "1"
# bash: export APP_PILOT_SUPPORT_TRACE=1
```

Then perform this exact sequence. Replace `<TOKEN>` with a fresh synthetic token (for example `AP-TOKEN-7Q3`); do not reuse real user content.

1. Human: open Notepad (packaged or classic, record exact installed build), create/confirm **one genuinely blank document** with a single empty editor, and leave another app B visibly editable and actively used by the operator.
1. In Pi Terminal check capability before any effect:

```text
/app-pilot status
/app-pilot diagnostics last
```

   Call `app_pilot_status` through the model. Record the source/loaded build IDs, the observed `routeQualification` status/reason/entryCount/evidenceRevision, the route-availability operations and `firstCause` (if any), and the loaded helper hashes.

1. Select the already-open window (never launch it for an existing-window trial):

```json
{ "tool": "app_pilot_select_target", "args": { "app": "notepad" } }
```

1. Observe the blank document in the same step as literal text, then set the exact literal value once:

```json
{ "tool": "app_pilot_observe", "args": {} }
```

   Record the returned `viewId`, opaque `documentRef`/`controlRef`, and the observed editor `controlType` from the bounded local semantic observation (and from `/app-pilot diagnostics last`). Then:

```json
{ "tool": "app_pilot_input", "args": { "action": "setText", "viewId": "<viewId>", "text": "<TOKEN>" } }
```

   Equivalent planned form: `app_pilot_plan` with steps `observe` + `setText` and a postcondition that the literal value is present, approve the plan and scope, `app_pilot_step({action:"start"})`, `app_pilot_observe`, then `app_pilot_input({action:"setText", viewId:"<viewId>", text:"<TOKEN>"})`. Starting an approved step must not be route-gated; no effect happens until the observe/input effect boundary.

1. Keep typing/dragging in B across the whole interval. Try typing/clicking in A during the reservation: A must reject/ignore the operator edit. Do not bring A to the foreground yourself.

1. After the result, ask Pi for `app_pilot_report`, then export diagnostics (section 7). Record: source/loaded build IDs, observed editor `controlType`, route qualification status/reason and (if missing) exact missing qualification key; command counts; A contains exactly one copy of `<TOKEN>`; document remains open and unsaved; no other editor/app changed; B's characters/held modifier/drag intact; reservation released with verified release; unsaved indicator reported separately (`UNSAVED_INDICATOR_UNAVAILABLE` if unavailable); first failure (if any); remaining dependency.

1. Negative control without an installed qualification manifest: before installing any manifest, the stock Notepad request must refuse at the observe/input effect boundary with `CONCURRENT_USE_UNSUPPORTED` naming the exact missing qualification key/facts, with zero worker spawns, reservations, UIA attempts or focus changes. Stock Notepad stays **unqualified** until the actual installed window is demonstrated live while the operator remains active in another app.

1. Only after the human observes the completed live trial and records the observed `controlType` in the dated evidence file, write the exact five-pair manifest from `docs/app-pilot/local-app-capability-table.md` (fixed `controlClass: "window-root"`, verified build digest, `observedAt`, `evidenceRevision`) and install it locally with the human-only command:

```text
/app-pilot route qualify <path-to-manifest.json>
```

   Confirm the interactive prompt. The command refuses replay/older evidence and retires any current runtime/target/plan. No model tool can call it, and the observed `controlType` is never placed into the manifest support key.

## 6 · Exact physical-keyboard refusal trial commands

Run this after the qualified observation path is available (manifest installed) in the same disposable environment, with B actively used. Use a fresh blank target document so any mutation is visible.

1. Observe the target:

```json
{ "tool": "app_pilot_observe", "args": {} }
```

1. Request physical keyboard typing (never substitute `setText`):

```json
{ "tool": "app_pilot_input", "args": { "action": "type", "viewId": "<viewId>", "text": "<TOKEN>" } }
```

   Also test a chord request:

```json
{ "tool": "app_pilot_input", "args": { "action": "chord", "viewId": "<viewId>", "chord": ["CTRL", "A"] } }
```

1. Require for each request: bounded refusal `TARGET_ADDRESSED_KEYBOARD_FACILITY_MISSING`, `delivery: "none"`, zero native keyboard/foreground helper calls, zero document mutation (target still blank), reservation not left held, and the refusal explained as physical typing having no qualified target-addressed event facility. Never accept a value assignment as physical keyboard input. If an earlier unqualified-route refusal `CONCURRENT_USE_UNSUPPORTED` appears instead, record the exact first cause and stop; do not bypass qualification.

1. Export diagnostics (section 7) and confirm `firstFailure.code` is `TARGET_ADDRESSED_KEYBOARD_FACILITY_MISSING` and the target document was unchanged.

## 7 · Diagnostics export instructions

Before the live trial, launch Pi Terminal with the opt-in local support trace enabled from the shell (or have the trusted host inject it); it is never enabled by a model tool or AppPilot setting override:

```powershell
$env:APP_PILOT_SUPPORT_TRACE = "1"
# bash: export APP_PILOT_SUPPORT_TRACE=1
```

After each trial step, run in Pi Terminal:

```text
/app-pilot diagnostics last
```

`/app-pilot diagnostics` is accepted as an alias for the same last export. Capture only the printed redacted JSON and store it with the dated evidence. Check that it contains:

- `schemaVersion: 2`, `localOnly: true`, `enabled`, `retainedReports`;
- `routeQualification`: `status` (`loaded`/`missing`/`malformed`), bounded `reason`, `entryCount`, and `evidenceRevision` when loaded;
- `routeAvailability`: `operations[]` with `action`, `operation`, `semantics`, `state`, `available`, `refusal {code, stage, missing, mismatched, expected, actual}`, and `firstCause` when any operation is unavailable;
- `report` (support trace when enabled): `runId`, `attemptId`, `buildId`, `expectedBuildId`, `buildMatches`, `role`, `eventCount`, `droppedInvalid`, `trimmed`, `bounded`, `ordered`, `firstFailure {category, stage, code, offsetMs}`, `lastValidStage`, `earliestInvalidationCause`, `endsAtNoGrantWithoutCause`, `missing`, `issues`, `ok`, and alias-only `events[]` (`handleAlias`, `viewAlias` such as `window#1`/`view#1`).

Confirm the export identifies the route need, refusal code and first cause without any raw entered text/token, window title, filesystem path or credential/key. Never paste the export into a model-visible tool result. Record the export location, build IDs, command counts, first failure and remaining dependency in the dated evidence file (`docs/app-pilot/route-incident-evidence-2026-12-18.md` for this pass; open a new dated file for a later pass).
