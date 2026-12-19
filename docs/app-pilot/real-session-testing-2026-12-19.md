# AppPilot real-session testing guide — 19 December 2026

Exact commands and natural-language prompts for operator-authorized live testing.
These steps are **not** run automatically. Use a disposable isolated worker
environment for the worker route and a disposable profile for Pi Terminal; never
test against your real documents or regular desktop apps.

## 0. Build and preflight (offline)

From `C:/Users/Lenovo/Projects/pi-worktrees/app-pilot/agent/extensions/app-pilot`:

```powershell
# PATH must include a pinned .NET SDK 10.0.405 (PowerShell normally does).
npm run typecheck
npm test
npm run build:native
npm run verify:native-package
node scripts/test-concurrent-use.mjs --offline
```

Expected: typecheck exit 0, full unit suite passes except the known sandbox
`provision-app-pilot-test` ACL failures when running in a restricted sandbox,
offline concurrency runner exit 0, native package verification passes. Record the
rebuilt bundle manifest digest from `native/artifacts/win-x64/app-pilot-native-assets.json`.

## 1. Provision and qualify the isolated worker (operator-authorized)

Follow [worker-provisioning.md](worker-provisioning.md):
1. Provision a separate interactive Windows worker (VM or dedicated test machine)
   with no operator input/clipboard/drive forwarding and disposable test data.
2. Upload the build output and a guest catalog containing:
   - `apppilot-qualification-fixture` (a disposable test app with an editable
     control and visible drag target, e.g. the built `Fixture.App.exe`), and
   - the plain editor / multi-control app / browser or Electron app / canvas app
     you intend to test (ordinary compatible apps; no per-app manifest needed).
3. Write the operator-owned `worker-environments.json` with pinned exe/dll
   SHA-256 digests and a fresh channel key (see provisioning doc).

Passive check (no effects):

```powershell
node scripts/qualify-apppilot.mjs --check --agent-dir "$env:USERPROFILE\.pi\agent"
```

Consented qualification (only in the disposable worker profile):

```powershell
$env:APP_PILOT_LIVE_UI_CONSENT = "1"
node scripts/qualify-apppilot.mjs --agent-dir "$env:USERPROFILE\.pi\agent" --consent-disposable --report "$env:TEMP\app-pilot-qualification.json"
```

Keep the worker unattended during the automated journey. Confirm the JSON shows
`status: "passed"`, `builtInJourney: true`, `qualificationManifestInstalled: false`
and a clean release. Review it yourself. A pass is evidence for review; it never
installs permission automatically. If it fails, record the first failed step/code
and the exact guest catalog/bridge issue.

## 2. Launch Pi Terminal with AppPilot

From the repository root, use a disposable/isolated Pi profile so normal settings
are untouched:

```powershell
node scripts/app-pilot-launch.mjs --check
node scripts/app-pilot-launch.mjs --agent-dir "$env:USERPROFILE\.pi\app-pilot-test-agent" --session-dir "$env:TEMP\app-pilot-test-sessions" --isolated-extensions
```

Ensure the effective profile/agent dir contains the operator-approved
`worker-environments.json` (copy it into
`<agent-dir>\runtime\app-pilot\worker-environments.json`), and enable AppPilot in
that profile's global settings (`workflow.appPilot.version: 4, enabled: true,
mode: "beta"`, plus a credentialled model provider). Never reuse a real agent
profile for disposable tests. Optional diagnostics trace:

```powershell
$env:APP_PILOT_SUPPORT_TRACE = "1"
```

Then in Pi Terminal run `/app-pilot status` (human command) or ask:

> Show AppPilot status and route availability. Do not launch or act until I approve.

Confirm `workerDiagnostics.status == "loaded"`, the worker environment is present,
and route availability reports `route: "worker-ui"` for launch/observe/input.

## 3. Acceptance prompts and operator activity

For every journey below, keep using another application (typing, holding a
modifier, dragging) continuously across the entire run. Never stop touching the
keyboard/mouse for AppPilot. Attempt to click/type into the worker window only via
its host-visible surface if you want to test exclusion (the worker has no forwarded
operator input; record what you observe). Use fresh synthetic tokens each run.

### A. Plain text editor (Notepad in worker)

> Use AppPilot to launch {app-id for Notepad} in the approved isolated worker
> environment, enter this unique token exactly once: AP-CHECK-{random}, verify it
> independently, leave the document open and unsaved, then release the worker.
> Do not save or close the document.

Expected: human disclosure prompt; `app_pilot_launch` returns `route: "worker-ui"`,
`grantedOperations`/`executableOperations` separately; observe returns fresh
`viewId`/`sceneRevision`; `setText` (literal) or `type` (keyboard fidelity) delivers
once; verification reads the exact token; stop/release reports
`released: true`/`targetUsable`; unsaved indicator reported separately as
`unavailable` if not proven. Operator's other app receives all expected input.

### B. Multi-control native application

> Use AppPilot in the approved worker to launch {app}, navigate its menu using the
> visible controls, change the selected option to {value}, handle the confirmation
> dialog if one appears, and verify the visible state change. Leave the app open
> and report what you observed.

Expected: inspect nodes include roles/bounds/enabled/focused; click/drag/keyboard
change visible state; independent verify/observe confirms; no frame is taken from
any host app.

### C. Browser or Electron frontend

> Use AppPilot in the approved worker to open {app}, fill the disposable form with
> name "Test User", email "test@example.test" and code AP-FORM-{random}, submit it,
> wait for the result to appear, and verify the visible result text.

Expected: asynchronous wait/observe loop; fresh coordinates after layout changes;
visible result verified; no host clipboard use.

### D. Custom canvas / drawing application

> Use AppPilot in the approved worker to open {canvas app}, capture a fresh frame
> of the window, locate the drawn shape at the visible target area, drag from there
> to the marked drop area, then capture again and report whether the visible pixels
> changed. Do not read any backing file.

Expected: authenticated bounded PNG capture; drag via real pointer events; visual
difference established from fresh captures (note: host-side model disclosure of
worker pixels is not yet wired; if the model has no image route, expect a clear
capability refusal rather than a fabricated verification).

### E. Previously unseen compatible application

> Use AppPilot in the approved worker to launch {unseen-app}, inspect its visible
> controls, complete this task: {one sentence task}. Do not add or edit any app
> catalog entry or adapter; report unsupported surfaces honestly.

Expected: generic semantic/visual operation without app-specific code; explicit
refusal codes for unsupported surfaces.

### F. Concurrency and stop/crash recovery

> Use AppPilot in the approved worker to launch {editor} and begin typing
> AP-CONCURRENT-{random}. I will keep typing and dragging in another application
> the whole time. Pause before final verification and report status.

While it runs: keep sustained operator typing and a held modifier/drag in another
app, answer any Pi prompt, then trigger `app_pilot_stop` (or `/app-pilot stop`) and
verify the worker cancels/releases, the target becomes usable, and no replay occurs
on a new attempt. Also verify a worker bridge/worker crash results in an uncertain
settlement, not a duplicate write or local fallback.

### G. Direct Build, Plan → Direct Build, and Plan → Orchestrator → Builder

Run the same editor journey three times:
1. Direct Build: the plain-language prompt in A.
2. Planned Build: `app_pilot_plan` with observe + setText/type in the same step,
   approve, then `app_pilot_step start`, observe, input, verify, complete.
3. Orchestrator child: schedule one bounded UI row, hand off the approved scope to
   one Builder, ensure one owner at a time and a current report before acceptance.

Record for each route: target/environment identity, operator overlap interval,
independent A/B result, dispatch count, verification, cleanup/release, and
sanitized diagnostics (`/app-pilot diagnostics last`).

## 4. Local existing-window route (separate, only after live local qualification)

The existing-local semantic route remains closed until a human observes a live
positive trial and installs a human-approved qualification manifest via
`/app-pilot route qualify <path-to-manifest.json>`. Only then:

> Use AppPilot to enter this token once in the existing blank Notepad document:
> AP-LOCAL-{random}. Set the literal text in the confirmed-empty editor, verify the
> full value, leave it open and unsaved, then release. Do not use keyboard typing
> and do not switch to a worker environment.

Requesting physical `type`/`chord` against an existing local window must refuse
with `TARGET_ADDRESSED_KEYBOARD_FACILITY_MISSING` and zero document mutation.

## 5. Evidence to collect per trial

- Build identity/manifest digest and worker environment id/evidenceRevision.
- Route/place/method and grant source; human prompt shown/accepted.
- Operator activity proof (what app, interval, expected vs observed input, clipboard
  sentinel if disposable).
- Target state independent read-back; dispatch/receipt ids; verification result.
- Stop/release/cleanup outcome (`released`, `targetUsable`, held input, uncertain
  cleanup code if any).
- Redacted `/app-pilot diagnostics last` JSON (verify it has no raw token/text/
  window title/path/key).
- Capability table row updated with passed/failed/blocked/unsupported and exact
  first failure.
