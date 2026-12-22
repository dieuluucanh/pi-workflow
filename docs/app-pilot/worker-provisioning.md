# AppPilot isolated worker provisioning and setup (optional/legacy advanced path)

> **Superseded for normal use (2026-12-19).** The zero-setup local Windows product needs no worker, VM, channel key or `worker-environments.json`; the default schema-5 local path ignores a stale `worker-environments.json`. This document is retained only for the optional advanced isolated-worker path and is not a setup step for normal use.

Exact setup for the optional advanced isolated worker backend: a separately provisioned
interactive Windows worker environment. AppPilot is provider-independent; this is
one concrete adapter, not a requirement for a specific virtualization vendor.
No part of these system-level steps is executed automatically by AppPilot.

## 1. Prerequisites

- Host: Windows x64 with Pi Terminal and this AppPilot extension; Node >= 22.19;
  pinned .NET SDK 10.0.405 available to build native artifacts.
- Worker: a separately provisioned interactive Windows 10/11 x64 VM or dedicated
  test machine. It must not forward operator keyboard/mouse/clipboard, share the
  host clipboard, or map host drives/desktop input during a run. Use disposable
  test data only. The worker must have its own active interactive session/desktop
  (not a disconnected/headless session). Windows Home/edition limitations are a
  deployment choice; no Hyper-V role installation is performed by AppPilot.
- Operator channel to the worker: a pinned executable bridge that carries only
  AppPilot's closed framed stdio protocol (the worker process reads/writes framed
  JSON on stdin/stdout; the channel key arrives as `APP_PILOT_GUEST_CHANNEL_KEY`).
  Do not expose a general shell, arbitrary remote desktop, or file transfer surface.
- A guest app catalog JSON on the worker (path passed in the worker process
  environment as `APP_PILOT_GUEST_CATALOG`):
  ```json
  {
    "apps": {
      "apppilot-qualification-fixture": { "executable": "C:\\AppPilot\\Fixture.App.exe", "args": [] },
      "notepad": { "executable": "C:\\Windows\\System32\\notepad.exe", "args": [] }
    }
  }
  ```
  Ordinary compatible applications are added here; no per-app route qualification
  manifest is required for the generic worker adapter.

## 2. Build and distribute the native worker

From `C:/Users/Lenovo/Projects/pi-worktrees/app-pilot/agent/extensions/app-pilot`
(use PowerShell/CMD or prepend the .NET directory to PATH in bash):

```powershell
# Build the verified self-contained helper closure (Release, win-x64).
# Include the JournalHost executable when producing the shipped distribution.
$env:APP_PILOT_JOURNAL_HOST_EXE = (Resolve-Path 'native/artifacts/win-x64/AppPilot.JournalHost.exe').Path  # if present
npm run build:native
npm run verify:native-package
```

Artifacts are written to `native/artifacts/win-x64/` with
`app-pilot-native-assets.json` and `app-pilot-build-metadata.json`.
Copy that entire directory and the guest catalog to the worker (operator-approved
file transfer). The worker starts the helper only as:

```text
AppPilot.Helper.exe --guest-worker
```

with `APP_PILOT_GUEST_CHANNEL_KEY` (64 hex chars) supplied by the host transport
and `APP_PILOT_GUEST_CATALOG` pointing at the operator catalog.

## 3. Compute pinned identities

On the host/worker, compute raw SHA-256 of the exact files that will run:

```powershell
Get-FileHash -Algorithm SHA256 .\AppPilot.Helper.exe
Get-FileHash -Algorithm SHA256 .\AppPilot.Helper.dll
```

- `pinnedWorkerDigest`: SHA-256 of `AppPilot.Helper.exe` (the guest worker computes
  its identity digest from its own executable).
- `expectedPackageDigest`: SHA-256 of `AppPilot.Helper.dll` (the guest reports the
  package digest from that assembly file).
- If you rebuild the helper, both digests and the environment evidence revision
  change; old qualification evidence becomes stale and must be re-earned.

Generate a per-environment channel key:

```powershell
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

## 4. Operator environment registry

Create the closed operator-owned file at the host agent directory:

`<agentDir>/runtime/app-pilot/worker-environments.json`

```json
{
  "version": 1,
  "schema": "apppilot-worker-environments-v1",
  "environments": [
    {
      "id": "guest-env-1",
      "enabled": true,
      "executable": "C:\\AppPilot\\bridge\\guest-bridge.exe",
      "args": ["--endpoint", "guest://apppilot-worker-1"],
      "pinnedWorkerDigest": "<64 lowercase hex sha256 of guest AppPilot.Helper.exe>",
      "expectedPackageDigest": "<64 lowercase hex sha256 of guest AppPilot.Helper.dll>",
      "channelKeyHex": "<64 lowercase hex random key>",
      "hostBuild": "<verified manifest digest of host build>",
      "workerBuild": "<verified manifest digest of worker build>",
      "os": "win32-x64",
      "controlClass": "window",
      "controlVersion": "1",
      "exclusionMethod": "worker-isolation",
      "evidenceRevision": "guest-env-1-qualification-1",
      "observedAt": 1797636000000
    }
  ]
}
```

Notes:
- `executable` must be an absolute path to the operator-pinned launcher/bridge
  that spawns or connects to the guest worker over stdio. `args` are fixed
  operator arguments (no model-controlled arguments). The bridge must forward the
  framed protocol only and forward `APP_PILOT_GUEST_CHANNEL_KEY`.
- `observedAt` is a UTC epoch-ms timestamp from the operator's configuration
  review. `evidenceRevision` changes whenever the worker/package/environment
  evidence changes. All evidence flags (private interactive session, display/
  input/clipboard isolation, no operator forwarding, allowed endpoint, pinned
  channel) are asserted by this operator-owned record; the worker's self-declared
  flags are never accepted as proof.
- The file is closed: unknown fields, relative executables, malformed digests,
  disabled/missing evidence fields or malformed JSON leave an empty registry and a
  bounded `ROUTE/ WORKER_ENVIRONMENTS_*` diagnostic. No project settings, model
  tool, environment variable or beta flag can add/widen an environment.

## 5. Verify, qualify, and review evidence

Passive configuration check (no desktop or worker effect):

```powershell
node scripts/qualify-apppilot.mjs --check --agent-dir "$env:USERPROFILE\\.pi\\agent"
```

Consent-gated qualification (only in a disposable interactive worker profile):

```powershell
$env:APP_PILOT_LIVE_UI_CONSENT = "1"
node scripts/qualify-apppilot.mjs --agent-dir "$env:USERPROFILE\\.pi\\agent" --consent-disposable --report "$env:TEMP\\app-pilot-qualification.json"
```

The qualification executable:
- requires explicit consent and a TTY confirmation (`QUALIFY`) when interactive;
- runs only the fixed built-in synthetic journey (`apppilot-qualification-fixture`):
  preflight → launch → semantic observe → bounded capture → click → real key-event
  type of a generated token → independent full-value verify → drag → release →
  close;
- uses the same pinned transport, `WorkerSessionController`,
  `IsolatedWorkerBackend`, route authority, verification and stop paths as
  production; works with an empty route-qualification ledger;
- accepts no model command, arbitrary target, `--app`, `--command`, `--url`,
  `--manifest`, `--production` or override flag;
- exits 0 with JSON evidence on a pass, 1 on a failed journey, 2 on refusal/usage,
  3 with an explicit `untested` status when no worker environment is configured;
- never installs a route-qualification manifest. Review the JSON and the worker's
  visible result yourself before approving/using the environment.

Existing local-window semantic qualification is separate: the operator runs the
documented local trial and the human-only command
`/app-pilot route qualify <path-to-manifest.json>` in Pi Terminal. AppPilot never
generates or installs a passing local manifest automatically.

## 6. Stop, cleanup, and removal

- `app_pilot_stop` / `/app-pilot stop` cancels the guest lease, releases target
  state, closes the worker transport and reports cleanup uncertainty separately.
- A guest lease expires locally (watchdog) if the host disappears; effects after
  expiry are refused.
- To remove the environment: delete/disable its entry in
  `worker-environments.json` (or set `enabled: false`) and remove the bridge/
  worker files on the guest. No host profile files are changed by AppPilot.
- For a rollback to the previous worker, restore the prior `worker-environments.json`
  and the exact prior binary/digests; do not reuse stale qualification evidence.
