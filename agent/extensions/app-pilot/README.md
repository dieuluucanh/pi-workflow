# AppPilot

`@dieulc/app-pilot` is an independent Pi extension for Windows x64 desktop interaction. It does not depend on Workflow or Electron; it can be loaded on its own. Its package identity is `@dieulc/app-pilot`, its command is `/app-pilot`, and its reserved tools use the `app_pilot_*` namespace.

## Zero-setup local configuration and automation

On Windows x64, the default local configuration requires no setup and is covered by configuration and automation tests. This is not a claim that a complete live desktop journey or release gate has passed:

- **No config, manifest, worker or env flag is required for the default local path.** A fresh profile resolves `workflow.appPilot` with `enabled: true` and `mode: "local"` (config schema version 5). `mode: "off"` or `enabled: false` in global settings is the single user-facing disable. Stale `<agentDir>/runtime/app-pilot/route-qualification.json` and `worker-environments.json` files are ignored by the default local path and cannot unlock or conflict with it.
- **Just ask Pi in natural language.** Use `app_pilot_launch` or `app_pilot_select_target` with the app name; the host resolves/attaches the exact window and asks for the human target/scope approval. No PID, path, title, coordinates or manual catalog are required for normal use.
- **Background UIA is the default implementation path.** Observe, literal `setText` on a confirmed-empty editor, and node-addressed semantic actions (`invoke`/`toggle`/`select`/`expand`/`collapse`/`setValue`/`scroll`) are target-addressed through UIA. **Desired concurrent-use contract:** while an action runs on the reserved target, the operator can keep typing and using the keyboard, pointer and clipboard in another app without losing target exclusion. The offline harness covers simulated overlap and rejected negative controls ([P1 step 10](../../../docs/app-pilot/readiness-baseline-2026-12-22.md#step-10--offline-concurrent-use-harness-post-rebuild); [offline evidence](../../../docs/app-pilot/concurrent-use-evidence-2026-12-18.md)), but real concurrent use is not qualified: the opt-in native P4 attempt failed. A node-addressed click (`nodeId` + `viewId`) is background when the observed control exposes a closed UIA action pattern; it resolves to exactly one of `invoke`/`expand`/`collapse`/`select`/`toggle`.
- **Foreground takeover needs explicit approval.** Physical typing/shortcuts, pointer clicks/drag/scroll, focus and canvas/visual actions use an approved `foreground-takeover` lease. The disclosure names the target app/window, that AppPilot will use the real foreground keyboard/mouse, the action/duration budget, the visible busy state and the Stop channels (`app_pilot_stop`, `/app-pilot stop`, `Ctrl+Alt+Pause`). The operator cannot use keyboard/mouse normally during that interval; physical operator input stops and fences the takeover. A node-addressed click with no action pattern, or against an approved non-semantic view, is an explicit foreground pointer click at the node center under the normal foreground lease; the result reports `mode: foreground-takeover` and `needsForegroundApproval: true` (never silent escalation).

  | Observed control / view | Delivery | Reported result |
  | --- | --- | --- |
  | Semantic node with a closed UIA action pattern | Background UIA as exactly one of `invoke`/`expand`/`collapse`/`select`/`toggle` | `mode: background-uia`, `needsForegroundApproval: false` |
  | Semantic node with no action pattern, or an approved non-semantic view | Explicit foreground pointer click at the node center under the normal foreground lease | `mode: foreground-takeover`, `needsForegroundApproval: true` |
  | Node absent from a fresh semantic view | `LOCAL_NODE_STALE`, no dispatch | `delivery: none` |
  | Stale, unbound or unknown view | `REFRESH_REQUIRED`, no dispatch | `delivery: none` |

  Inside a sealed plan, a node click is authorized as its resolved action (for example `invoke` or `expand`): the step ceiling, grant operation set, effect receipt and report all name the resolved action, and `click` survives only as `requestedAction` intent metadata.
- **Stop and honesty.** Stop revokes authority, releases held input and never replays an uncertain effect. Elevated/UAC/secure-desktop/protected surfaces, unsupported controls and unverified/ambiguous targets refuse honestly with zero mutation.
- **Privacy and evidence.** Capture is metadata-only; helper-observed protected/password regions are masked before managed storage, and masked pixels reach only the active image-capable model through the guarded-vision route (no pixels in tool output or history). Text-only models keep semantic UIA operation and refuse visual-only actions.

Claim reconciliation: the [P1 readiness baseline and C1–C3 contradiction record](../../../docs/app-pilot/readiness-baseline-2026-12-22.md#contradictions-to-resolve-in-p6) records the original evidence boundaries, and the [claim ledger](../../../docs/app-pilot/claim-ledger-2026-12-28.md) resolves them as C01–C16. Current measured build/native identity is separately recorded in [P6 verification](../../../docs/app-pilot/p6-verification-2026-12-28.md).

See the zero-setup architecture and behavior contract ([`docs/app-pilot/architecture-2026-12-19.md`](../../../docs/app-pilot/architecture-2026-12-19.md)), capability table and limitations ([`docs/app-pilot/local-app-capability-table.md`](../../../docs/app-pilot/local-app-capability-table.md)), real-session user guide ([`docs/app-pilot/real-session-testing-2026-12-19.md`](../../../docs/app-pilot/real-session-testing-2026-12-19.md)), dated evidence ([`docs/app-pilot/implementation-evidence-2026-12-19.md`](../../../docs/app-pilot/implementation-evidence-2026-12-19.md)), and roadmap ([`docs/app-pilot/roadmap.md`](../../../docs/app-pilot/roadmap.md)). All dated sections below are historical records, not current status; the legacy/connected-beta matrices and standalone/beta runbooks are **optional advanced/legacy material**, and the old test-profile/provisioning lane and worker/route-qualification material are never required for normal use.

## Windows editor regression test

With a current native bundle in `native/artifacts/win-x64`, run `npm run test:editor:native`
from this package in an interactive Windows session. It builds and opens a disposable
fixture, restricts target discovery to that process and executable, and uses the registered
tools with the real semantic worker and reservation watchdog. It checks a literal write,
overwrite refusal, a longer Unicode replacement, button feedback, selection between two
lists and release. It skips the launch catalog and uses a test approval callback.
The [Notepad session audit](../../../docs/app-pilot/notepad-session-audit-2026-12-22.md)
explains what was reproduced on Windows and what still needs live coverage.

## Windows concurrent-use native attempt (opt-in; P4 failed)

`npm run test:concurrent-use:native` is **opt-in**. It requires `APP_PILOT_LIVE_UI_CONSENT=1`
and an interactive, unlocked Windows desktop; without consent it prints `BLOCKED` and exits 2
(never a silent skip), and it skips off Windows x64 or without the pinned .NET SDK and native
bundle. Do not set consent unless the visible fixture activity is approved. It launches and
operates only the disposable `Fixture.App` windows it spawns (a target and an independent
operator window) and never a third-party app.

The desired contract is that the real packaged helper and reservation watchdog deliver a
background semantic action to a reserved target while the independent operator window stays
foreground and usable, with pointer and clipboard unchanged, and then releases the target. The
[offline harness](../../../docs/app-pilot/concurrent-use-evidence-2026-12-18.md) passed its 21
simulated tests in the dated [P1 baseline](../../../docs/app-pilot/readiness-baseline-2026-12-22.md#step-10--offline-concurrent-use-harness-post-rebuild), using injected models/ports and simulated effects; that is not real two-app qualification.

The runner is configured to require three consecutive passes and clean helper teardown, but it
did not complete three passes. In the actual [P4 failure record](../../../docs/app-pilot/p4-concurrent-use-evidence-2026-12-23.md),
run 1 of 3 failed with exit 1: `OPERATOR_NOT_FOREGROUND at 1798007546633` (foreground `7209734`,
not operator fixture `6689054`), with **208/369 foreground mismatches**. Runs 2 and 3 never
started, and the negative controls were not reached. Successful action receipts and release in
that run do not overturn the failed foreground assertion.

A fixture pass is **not** a Notepad or third-party-app qualification.

## End-to-end reliability follow-up (2026-12-12)

- A launch that hands off to an already-running instance reports `LAUNCH_HANDOFF_REQUIRES_ATTACH` instead of a false create failure, on both classic and packaged paths; the existing instance is never stopped.
- `/connect` is the only consent. Target re-adoption after a runtime replacement is silent, standing approvals cannot outlive the target grant, and a model change suspends the session until `/app-pilot connect` resumes it on the same undo manifest.
- A click may use a UIA `nodeId` or coordinates inside the approved content area; the approved window is raised by one bounded focus first. A delivered input with an unverifiable read-back is reported as delivered, and a guardian arm expiry is retryable.
- `select_target` matches catalog identity, not just the executable name. Packaged identity resolves even when the publisher map misses (or refuses with `TARGET_PACKAGE_IDENTITY_INCOMPLETE`).
- Capture stays metadata-only. Visual grounding uses the guarded-vision `describe` route with a bounded layout question; a suggested point is advisory and is re-validated against the approved bounds before any click.

## End-to-end workflow hardening (2026-12-11)

- **Packaged apps are first-class.** Packaged discovery is generic (bounded, signature/publisher checked) instead of a two-package allowlist; a packaged variant replaces the classic System32 forwarder for the same logical app. Discovery returns `{candidates, truncated, rejected, timedOut, status}` and both `apps add` and `apps repair` report caps, rejections and timeouts instead of silently degrading.
- **Running instances are never relaunched.** A classic app that is already running returns `LAUNCH_HANDOFF_REQUIRES_ATTACH` (or `LAUNCH_APP_RUNNING_NO_WINDOW`) and `app_pilot_select_target` binds the existing window. The existing instance is never stopped.
- **Packaged identity is probed, not guessed.** The target probe reports package full name/family/AUMID/publisher for packaged processes, with one cached family→publisher lookup; incomplete package facts are refused.
- **The connected session survives a runtime replacement.** Re-registering the token after `stop`/reload means `app_pilot_select_target` keeps working without `/app-pilot disconnect`; the stale active target is cleared. `session_shutdown` silently disconnects and restores the connect-time settings for every reason (`quit|reload|new|resume|fork`).
- **Guardian baseline is the real VK domain.** It scans `0x01..0xFE`; `0xFF` is not a key and can no longer abort guardian startup.
- **Stop does not close apps.** `app_pilot_stop` revokes the plan/target grant and keeps the connection; closing a window is a planned native action that may lose unsaved work.
- **Acknowledged journal attempts stay as audit evidence.** They are excluded from admission, visible in `journal status`, and never replayed; they no longer outrank a usable session in the next-action hint.

## Historical live-action repair (2026-12-11; optional advanced/legacy record)

- **Two supported flows.** (1) Plan mode → Workflow plan → Review → handoff → Direct Build or Orchestrator; the Workflow plan is the plan. (2) Interactive Build/Default/Orchestrator directly: after `/app-pilot connect` and target selection, `app_pilot_observe` → `app_pilot_input` works from the live grant without an AppPilot sealed plan. No per-target/input/capture prompt is shown after the displayed destination is accepted.
- **One-use observed view.** Observe returns a bounded UIA view; input binds the exact view and consumes it once. A truncated view has `complete:false` and is refused for pointer actions; capture remains a separate strict path.
- **Frame/probe model.** A Win32 UIA input takes a native `discovery/probe` frame (exact HWND/geometry/foreground), not a full screenshot; capture and disclosure stay on the strict snapshot path. `HANDOFF_WAIT_MS` is the only foreground retry budget.
- **Full implemented action set.** `focus`, `move`, `click`, `doubleClick`, `rightClick`, `drag`, `scroll`, `type`, `chord`, `wait`, `close`, `detach` are exposed and grantable. Foreground `type` (including newline/tab, verified-only) and the `ctrl+n` chord are an implemented/grantable foreground action surface with automated evidence, **not** live target-addressed keyboard qualification. Target-addressed keyboard events remain a separate unsupported claim (ledger C16); semantic literal `setText` is also separate from physical typing. Unimplemented plan actions (`navigate`, `submit`, `delete`, `download`) are refused at seal with `PLAN_ACTION_UNSUPPORTED`.
- **Delivered vs verified.** Observe/capture-only steps can complete on host-recorded `delivered`; mixed steps and type still require `verified`. Reports retain the distinction.
- **Packaged Notepad/Paint (software path).** Connected allowlist and attach match package family/AUMID with `APP_IDENTITY_MISMATCH`/`APP_PACKAGED_UNSUPPORTED`; launch catalog v2 carries packaged descriptors and a `pkg:v1` digest, and packaged activation uses a fixed AUMID COM port that never stops an existing instance. The historical Windows 11 Notepad/Paint matrix was **NOT RUN** in this dated record (operator consent required), and COM qualification is environment-dependent.

Verification for this pass: [`docs/verification-2026-12-11-app-pilot-live-action-repair.md`](../../../docs/verification-2026-12-11-app-pilot-live-action-repair.md).

## Custody, connect/disconnect and input-surface repair (2026-12-11)

- A failed helper start before any effect is drained when its worker close is proved; a pre-existing hold is never auto-cleared. `/app-pilot journal recover` prints the held attempt and requires the typed `ACKNOWLEDGE UNKNOWN <run>/<attempt>` phrase (whitespace-normalized). `/connect` decides on the ack-filtered admission barrier and reports the exact command. Recovery works even when AppPilot is disabled; `apps repair` is catalog-only and never clears custody.
- `disconnect` is field-wise: unchanged AppPilot settings are restored, user edits and the launch catalog are preserved and reported, and the undo manifest is closed. A manifest from a previous Pi session is recoverable with `/app-pilot disconnect` (or the explicit `--recover-orphan` when the owner still appears live).
- Packaged Notepad/Paint are discovered by the named allowlist and the real WindowsApps alias is resolved to its verified packaged identity; `/app-pilot apps add` no longer refuses a genuine alias with `LAUNCH_ALIAS_FORWARDER`. `C:\Windows\System32\notepad.exe` is treated as a real classic image, not an alias. To migrate or refresh an existing entry: `/app-pilot disconnect`, `apps repair notepad`, `/app-pilot connect`.
- Input no longer requires full-window unocclusion: keyboard input needs foreground + no owned modal; click/drag/scroll points must hit the target. Capture keeps the strict unoccluded rule.
- The connected session enforces its hard action cap with `SESSION_ACTION_CAP`. An invalid connected session still falls back to per-action human consent; that is a convenience downgrade, not a silent grant.

Verification for this pass: [`docs/verification-2026-12-11-app-pilot-custody-input-repair.md`](../../../docs/verification-2026-12-11-app-pilot-custody-input-repair.md).

## Readiness, publication, and package status

**Unpublished. Local build only. Release remains on hold:** one limited live background `setText` write exists on the tested packaged Notepad ([Notepad audit](../../../docs/app-pilot/notepad-session-audit-2026-12-22.md); ledger C08), but the complete M2 journey and concurrent-use release gate have not passed, and [P4 failed](../../../docs/app-pilot/p4-concurrent-use-evidence-2026-12-23.md). See the [release decision](../../../docs/app-pilot/release-decision-2026-12-28.md), [claim ledger](../../../docs/app-pilot/claim-ledger-2026-12-28.md) and [P5 operator checklist](../../../docs/app-pilot/m2-operator-trial-checklist-2026-12-28.md).

| Fact | State |
| --- | --- |
| npm publication | **Not published.** `@dieulc/app-pilot` has no registry release; no tag, publish or push was performed for it |
| Desktop pin | **Not refreshed for this beta.** The existing Desktop pin/tarball hash is for `0.2.0` (251 native files, `sdk` `10.0.404`, `sha512-Xe1cqf1lsxoai7fmmz3pYVsLjgx9DtHujURrEZmqqU4uF8AESSeiWPWG01GtEWWYj3/54NxLtI2NGXl0t1U6Xg==`); repacking `0.3.0-beta.1` and restaging Pi Desktop are **NOT RUN**. Regenerate with the existing AppPilot staging/verify scripts and record the new hash before installing. |
| Native helper | **Built locally.** .NET SDK **10.0.405** at `C:\Program Files (x86)\dotnet` (not on `PATH`) produced the self-contained win-x64 helper and runtime closure; `test:native` passed with `APP_PILOT_HELPER_EXE`; the packed helper passed the isolated-`PATH` installed smoke with no .NET runtime. Local/unpublished; no signing or remote attestation |
| Live desktop | **Limited activity only.** Exact-window packaged Notepad attach and one verified background `setText` write are recorded; the complete M2 journey and concurrent-use release gate have not passed, and P4 failed. Other live desktop coverage remains unrun or unqualified |
| Role-gate integration | Implemented as a versioned Workflow-independent surface (see below) and covered by portable/deterministic tests; it is not proof of live enforcement |

The sections that follow describe implemented source and its fail-closed behaviour. Read them as a
specification of the code on disk, not as validated Windows behaviour. For the cross-role picture
(Director/Tester/User boundaries, consent, retention and the Director final-readiness matrix) see
the [roadmap M6 Director boundary](../../../docs/app-pilot/roadmap.md#m6--director-integration) and
[claim ledger C28](../../../docs/app-pilot/claim-ledger-2026-12-28.md). The historical
`docs/director-roles-operations-privacy.md` and `docs/director-final-readiness.md` artifacts are not
present in this checkout.

**Historical measured baseline (2026-12-18):**
[`docs/app-pilot/standalone-baseline-2026-12-18.md`](../../../docs/app-pilot/standalone-baseline-2026-12-18.md).
Test counts quoted inside the older dated verification records below (for example
“332 pass / 3 skipped”) are historical snapshots of those runs, not current
results. For current measured build/native identity, see [P6 verification](../../../docs/app-pilot/p6-verification-2026-12-28.md);
this README does not assert new test counts.

## Role gates and Workflow (optional, not a dependency)

AppPilot permission is **live role policy AND a scoped app/data/action/disclosure grant**. When
Workflow is loaded, it classifies provider actions and checks the current role at every executable
boundary — direct, nested, aggregate, deferred and dynamically activated calls — and a valid app
grant never overrides a role denial. A grant obtained in Build/Default therefore does not authorise
capture or input after the session switches to Plan, Explore, Review or Director. Safe
`status | stop | revoke` controls stay available without an action grant.

The contract is versioned (`APP_PILOT_RUNTIME_VERSION`, `APP_PILOT_ROLE_CEILING_VERSION`) and has no
Workflow import, so AppPilot loaded alone enforces its own consent policy independently and both
extension load orders are supported. The public tool surface remains registered and dormant:
registration, import, status or a handshake never starts the helper, acquires a lease, scans apps,
captures, injects input or mints a grant.

## Historical/advanced: test-profile lane install, rollback, and Notepad smoke (superseded; optional test tooling)

> **Superseded for normal use (2026-12-19).** The zero-setup local path above needs no provisioning, protected deployment, profile setup, manifest or worker. This section and its `provision-app-pilot-test.mjs` script are retained only as optional advanced/test tooling and are not part of the default path.

This section is the operator guide for the **local feature test** of AppPilot in the normal Pi
profile. It does not publish, sign, or claim a release, and the normal-profile feature test has
**not passed** on this machine (see *Known limits*). The full evidence — including what actually
ran, what refused, and what was not attempted — is
the historical `docs/app-pilot-testable-standalone-row8-readiness.md` artifact and per-step records
`docs/app-pilot-testable-standalone-row1…7*.md` are not present in this checkout and are retained only
as plain-text provenance, not as current evidence links.

### 1. Prerequisites and pins

- Windows x64, Node ≥ 22.19, an interactive TUI (a real `ctx.ui.confirm`), and a human at the
  terminal for every confirmation. The helper is the locally built, unpacked
  `native/artifacts/win-x64/AppPilot.Helper.exe`; there is no packaged `AppPilot.JournalHost.exe`.
- A visible target application; the worked example is **Notepad** with a text file open.
- No publish/signing, no Desktop packaging, no live matrix, and no `~/.pi` mutation by an agent.

### 2. Provision the protected deployment and the normal-profile install

One parameterized script performs the deployment, the backup, and the settings change. It starts
no helper, takes no grant, captures nothing, and sends no input.

```powershell
# From the repository root. The target must be outside the workspace, the agent dir, ~/.pi and
# any git work tree; a live Notepad window supplies the target identity.
node scripts/provision-app-pilot-test.mjs `
  --profile normal --backup `
  --target "$env:TEMP\app-pilot-target" `
  --pid <notepad-pid> `
  --operations observe,type `
  --max-actions 20

# Inspect the printed report: mode "provisioned", changedPaths, backupDir, rollback, warnings.
# Log the printed rollback command before running the test.
```

`--profile normal` requires `--backup` and real ACLs (`--acl none` is fixture-only and refused);
the model/provider default to the profile's `defaultProvider`/`defaultModel` unless
`--model-provider`/`--model-id` pin them. The script writes:

```text
<target>/app-pilot/            protected package root (read-only; protected-host.cjs + closure + jiti)
<target>/resources/            provisioned EMPTY resource root
<target>/credentials.json      deployment-owned single api_key (read-only)
<target>/target-binding.json   human-selected target identity + policy (read-only)
<target>/provisioning.json     non-secret idempotence record
<backup>/manifest.json         exact preimages, backup paths, steps, selection digest
<backup>/settings.json         pre-install settings copy
<backup>/profiles.json         copy only (never rewritten)
<backup>/extensions/<name>/    pre-existing AppPilot/Workflow source copies
```

It copies the feature-branch AppPilot/Workflow sources into `<agentDir>/extensions`, and in
settings it changes **only** `workflow.appPilot.enabled` and `workflow.appPilotManagedChild`.
The selection pins the **extracted** package root, never the source copy. An identical re-run
returns `already-provisioned` with `changedPaths: []` and no second backup; a conflicting
deployment is `ALREADY_PROVISIONED_CONFLICT` (roll back first).

### 3. Settings and JSON examples

The provisioner emits both fields; do not hand-edit the selection (it is validated field-by-field
and a project `<workspace>/.pi/settings.json` that carries either key is refused as
`PROJECT_OVERRIDE`). Shape after a successful install (paths abbreviated):

```json
{
  "workflow": {
    "appPilot": { "enabled": true },
    "appPilotManagedChild": {
      "version": 1,
      "deploymentId": "app-pilot-test",
      "generation": 1,
      "packageName": "@dieulc/app-pilot",
      "packageRoot": "C:\\Users\\<you>\\AppData\\Local\\Temp\\app-pilot-target\\app-pilot",
      "entry": "C:\\Users\\<you>\\AppData\\Local\\Temp\\app-pilot-target\\app-pilot\\hosted-payload.cjs",
      "resourceRoot": "C:\\Users\\<you>\\AppData\\Local\\Temp\\app-pilot-target\\resources",
      "role": "product-user",
      "model": { "provider": "<provider>", "id": "<model>", "thinking": "medium" },
      "auth": { "provider": "<provider>", "ref": "protected-app-pilot-test-g1-<provider>" },
      "catalog": [{ "provider": "<provider>", "id": "<model>", "input": ["text", "image"] }],
      "policy": { "revision": 1, "maxActions": 20 },
      "peers": [
        { "name": "@earendil-works/pi-ai", "version": "1.5.0" },
        { "name": "jiti", "version": "2.7.0" }
      ]
    }
  }
}
```

`<target>/credentials.json` is `{version, provider, authRef, type:"api_key", key}` and
`<target>/target-binding.json` carries the approved executable/PID/process start ticks/SHA-256/
HWND/bounds/DPI plus the approved `data`/`origins`/`operations`/`capturePolicy`/`lifetimeMs`. The
key and the binding are read-only to the runtime; the composition re-probes the live target and
refuses a stale or mismatched binding (`PROTECTED_HOST_TARGET_MISMATCH`, `…BINDING_EXPIRED`).

### 4. Exact rollback

```powershell
node scripts/provision-app-pilot-test.mjs `
  --profile normal --target "$env:TEMP\app-pilot-target" --rollback `
  --backup-dir "<printed backupDir>"
```

It records each step and (1) lifts the ACLs/read-only attributes; (2) restores each
`<agentDir>/extensions/app-pilot` and `<agentDir>/extensions/workflow` source copy from the backup,
**or deletes it when it did not exist**; (3) restores the exact `workflow.appPilot` /
`workflow.appPilotManagedChild` preimages from the settings backup (or the whole settings copy
when live settings are unreadable); (4) deletes `<target>/credentials.json`,
`<target>/target-binding.json`, `provisioning.json`, the package/resource roots and the deployment
directory; (5) writes `rollback.json`. A second rollback returns `already-rolled-back` (exit 0).
If the deployment is unrecoverable, perform steps 2–4 by hand from the backup and delete the
protected directory — the credential and target binding must never be left behind.

### 5. Notepad target setup and the authorize JSON

```powershell
Start-Process notepad "$env:TEMP\note.txt"; (Get-Process notepad).Id     # visible window
node scripts/app-pilot-authorize-json.mjs --pid <notepad-pid> --operations observe,type
```

The printer returns the exact `/app-pilot authorize <json>` scope (`appId`, `executable`,
`processId`, `processStartTime`, `data`, `origins`, `operations`, `capturePolicy` bounds,
`lifetimeMs`) plus a sealable plan fixture; `secretsIncluded:false` and
`executableDigestInAuthorizeJson:false` are always reported. The digest is host-derived and bound
by the plan fixture instead. Target identity comes from one inline PowerShell probe; a missing,
ambiguous, stale or windowless target is refused before any consent step, and one Notepad lifetime
needs a fresh binding (re-provision) after the window closes.

### 6. Standalone recipes and expected outputs

```text
/app-pilot status                     # passive: helper stays lazy, no desktop access
/app-pilot authorize <json scope>     # real human confirm; grants only target/data/actions/disclosure
app_pilot_plan { plan }               # seal, then human scope+plan approval
app_pilot_plan { approve: false }     # refuse approval: details.code = APPROVAL_REQUIRED
app_pilot_plan { approve: true }      # approve/resume an already sealed plan (no reseal)
app_pilot_propose { effect, ... }     # one bounded effect inside the approved step
app_pilot_step { action: "start" }    # host-owned advancement
app_pilot_report / app_pilot_status   # passive report and diagnostics
/app-pilot stop                       # revoke grants; plan authority is separate
```

Expected, observed strings:

| Step | Expected output |
| --- | --- |
| `/app-pilot status` | `AppPilot <version>: native helper starts only after an authorized tool call; no startup desktop access.` |
| `/app-pilot authorize` (bad JSON) | `AppPilot authorization denied: provide a valid JSON scope proposal. Identity/provider fields are host-derived.` |
| `/app-pilot authorize` (no image model, observe/capture scope) | `…the active configured model does not advertise image input; no model/profile fallback is attempted.` (plan-only scopes skip this preflight) |
| authorize granted | `Human authorization recorded for target/scope in private in-memory state only. Native helper remains lazy…` |
| `app_pilot_plan` with `approve:false` | `details.code = "APPROVAL_REQUIRED"`; nothing is approved |
| `app_pilot_propose` before approval | `AppPilot effect refused [APPROVAL_REQUIRED]: one-use … approval is required before this effect` |
| wrong concrete arguments | `AppPilot effect refused [APPROVAL_ACTION_MISMATCH]: …` |
| `app_pilot_status` | JSON with `task`/`diagnostics`; `journal.detail` states that capture/input remain blocked (unqualified journal) |

Production `app_pilot_capture`/`app_pilot_input` are expected to **refuse** on the closed journal
gate (`JOURNAL_NATIVE_EFFECT_BLOCKED_UNQUALIFIED_DURABILITY`) in this lane.

### 7. Test-only journal-omitted harness (deliberate durability bypass)

```powershell
node scripts/app-pilot-notepad-smoke.mjs --dry-run
node scripts/app-pilot-notepad-smoke.mjs --pid <notepad-pid> [--type "hello"]
```

This harness is **test-only, non-production, durability-bypass**. It builds the real
`AppPilotSessionRuntime` and packaged helper but deliberately omits `journalDirectory`, so
`undefined #custody` skips `effectDecision()` (`runtime.ts:295/338`). Every stdout record and
evidence file is labelled `production:false`, `nonProduction:true`, `durability:"bypass"`,
`journal:"omitted"`. It requires a real human readline confirmation (no `--yes`/auto-confirm, no
injected effect backend) and never records the typed text (length + SHA-256 only); an `uncertain`
delivery is reported and never replayed. Exit codes are honest refusals: target 3, helper 4,
confirmation 5, denied 6, effect 7, evidence 8.

**Never treat this harness as production capture/input, release durability, or Workflow effect
evidence.** Production `index.ts` always supplies `journalDirectory`, and a source-level test keeps
it that way.

### 8. Known limits of this lane

1. **The normal-profile install is unproven.** The reader refuses `EXTRA_RESOURCE_CONFIGURATION`
when global settings have non-empty top-level `packages`/`extensions` (the real profile here does).
The reader was not weakened and user resources were not stripped, so the feature lane cannot load
without a resource-empty profile or an explicit plan decision. Do not claim the normal-profile
feature test passed.
2. **No approved AppPilot launch.** Approved launch is deferred; **attach-to-running is the only
supported path**. The launch catalog and native identity ports remain unavailable
(`LAUNCH_CATALOG_MISMATCH` / no launch authority).
3. **Row-20 backlog.** Packaging `AppPilot.JournalHost.exe`, the owner-ACL proof and the external
crash/power-cut qualification remain deferred. Production capture/input stays journal-blocked.
4. **No OS-enforced deny-all egress harness, no real crash/power-cut VM proof, no signed
artifacts, no Desktop/live consent.** Cleanup after whole-machine/job termination is not provable.
5. The approved-plan/status/report walkthrough is manual: it needs human consent and was not run
here. A denial or a refused harness run is the correct fail-closed result, not a pass.

## Historical source-status notes: registered tools have zero initial authority and native ownership safeguards

The extension factory registers sequential `app_pilot_status`, `app_pilot_plan`, `app_pilot_propose`, `app_pilot_step`, `app_pilot_report`, `app_pilot_stop`, `app_pilot_apps`, `app_pilot_observe`, `app_pilot_capture`, `app_pilot_input`, and `app_pilot_evidence` tools plus `/app-pilot`; import/status/authorization alone does not start a helper, register hooks/hotkeys, acquire a lease, scan apps, capture, or input. The plan tools delegate to the shared `standalone-task.ts` service: a model proposal is sealed but never approved by itself; the exact human target/scope grant plus new human plan/scope/revision approvals, and an exact one-use input/disclosure confirmation, gate each effect. `app_pilot_stop` revokes plan authority independently of the model. The same `APP_PILOT_MODEL_GUIDANCE` block is exposed as tool guidelines here and read unchanged by the Workflow bridge, and the shared contract refuses rendered text/labels as plan or effect authority. Passive status/report diagnostics name verified platform/assets/route, approval state, cooldown and uncertain cleanup without starting anything. `/app-pilot authorize {JSON scope}` requires Pi's actual `ctx.ui.confirm`; identity/provider/model come from the live host. `apps` reports only human-approved scope (never OS-observed discovery). Observe/capture/input use the scoped opaque grant and known packaged helper path, with native discovery/capture/input authorization and post-await checks. Native screenshot bytes remain in process memory while a bounded strict PNG decoder applies opaque masks built from one fresh, human-approved, view-bound privacy map: the helper-observed UIA password/protected rectangles plus the human app-specific regions. The redacted pixels, never the originals, feed managed storage and hash-only provenance. Missing, stale, incomplete or unknown coverage, a geometry/DPI change, an out-of-frame region, an expired approval or mask drift fails closed before any store write and is rechecked again immediately before provider use. Authorized unmasked pixels remain visible under the approved app/data scope. Secret discovery is incomplete, and unsupported PNG encoding also blocks capture. Whole-image blackout remains an explicit metadata-only fallback, never a silent useful-capture success. The actual delivered bytes/hash correspond to the redacted PNG and correlate to immutable capture/action IDs, exact native frame IDs and geometry. The evidence service lazily creates a private run/task-local temporary directory only on authorized capture; it uses opaque IDs, scoped bounded byte lookup, atomic manifests, immutable non-overwriting files, integrity/MIME/dimension/path checks, and defaults of 7 days, 500 MiB, 500 records and 8 MiB per image. It creates no thumbnail copies. Expiry/cap/revoke/stop/session invalidation/disposal clean only recognized owned files best-effort; filesystem/memory cleanup is not secure erasure. `scavengeOwnedEvidenceOrphans(base, { aclVerified })` is the separate crash-recovery path: it deletes only the exact AppPilot-owned files in a fully expired `app-pilot-evidence-*` root, requires an external Windows ACL attestation, and refuses an active, tampered, foreign-content or unverifiable root instead of recursively deleting it. `app_pilot_evidence` takes only an opaque capture ID and returns bounded redacted **metadata** after live grant/provider checks, never a filesystem path and never an image block. A capture tool result is likewise metadata-only, so the SDK tool-result JSONL, hooks and nested dispatchers cannot forward a pixel; owned pixels reach a model only through the separately authorized guarded vision route at its final HTTP write. `APP_PILOT_RETENTION_LIMITS` records the honest boundary: already-sent bytes, renderer/TUI buffers and scrollback, SDK/host session JSONL, snapshots/exports/fork copies, spills and crash dumps, and provider-side copies are outside AppPilot custody and are not erased by revoke, expiry or scavenging. There is no secure-erasure claim and no arbitrary mask-coverage claim: masks cover only UIA-observed protected regions plus the fresh human-approved app-specific regions, while overlays, custom canvases and secure OS surfaces remain explicitly uncovered and must not be represented as captured. Revocation suppresses future replay and requests managed-file cleanup; it never retracts prior provider disclosure or promises deletion of those separately retained copies. A trusted runtime operation lazily starts the known Windows x64 helper, establishes signed owner/task/process admission, and requires the independent guardian to acquire the per-user/per-interactive-session OS lease, verify process/session/desktop identity and clean input baseline, install keyboard/mouse hooks, display a tray-owned indicator, and register Ctrl+Alt+Pause before READY. Native input is admitted only with both the live scoped human grant/role ceiling and this guardian binding; public capture/action tools are registered but fail closed without current human grant, model/provider, helper, frame, and lifecycle checks. The source path is not live-verified: no actual Windows operation is claimed in this historical source-status note; separately recorded Notepad and P4 activity remains scoped to its own evidence.

### Consent integration surface (not an enabled desktop provider)

The embedding host may construct `AppPilotConsentAuthority` with a trusted human confirmation UI bridge and a live `createAppPilotRoleCeiling` callback. `requestHumanGrant` prompts for the full app/executable/process lifetime, task/session/environment, data, origins, operations, provider/model, duration, fresh versioned `app-pilot-evidence-privacy-v3` terms, required UIA protected-region masking, authorized remaining-pixel disclosure and its secret-discovery limits, local retention/caps, separately retained standalone SDK JSONL/host transcript/export/provider copies, and limits before capture. It returns an opaque in-memory object handle only after that UI callback confirms. Handles are not serializable grants, never belong in model arguments/logs/reports, and are lost on restart. Forged approval booleans, model/persona text, predictable IDs, status/handshake/guardian readiness, and UI content do not mint authority. Cancellation, UI failure, malformed scope, or noninteractive use denies. Revoke invalidates access; role policy is independently rechecked at every gate. Sensitive operations need an exact operation confirmation; shell/configuration operations and known supervisor app identities are denied. Delegated requests may be narrowed but receive no inherited handle.

`createAppPilotNodeCapabilityFactory(runtime)` fixes effect classifications and supplies trusted task/session and current provider/model to the gate. `AppPilotSessionRuntime.startNativeHelper()` is explicit/lazy; its private issuer derives identity, target, provider/model, bounded lifetime and sequence from live runtime/grant context, and revalidates after transport awaits. Runtime revoke or detected context drift invalidates the key and closes the helper through registered cleanup. The versioned role contract (`APP_PILOT_RUNTIME_VERSION`, `APP_PILOT_ROLE_CEILING_VERSION`) remains Workflow-independent. Native transport v2 returns a scoped observation or input receipt. `consumedSequence` is the exact signed grant sequence consumed by this request, or `null` if none was consumed. For input, `stagedGuardianSequence` independently names the exact arm staged at the worker, or `null`; guardian `INPUT_ARMED` is not delivery or cleanup. Only a complete observation can yield a target for capture. A truncated snapshot is diagnostic and cannot mint that target. A pre-effect refusal, successful no-input, delivered input, and uncertain delivery are distinct; none is a postcondition or independent cleanup acknowledgment. Incompatible v1 helpers/assets must be rebuilt, not coerced. UTC process/frame ticks and opaque window handles cross stdio as canonical decimal strings, not JS numbers. The public tools enter these guarded paths only under a live grant and configured provider/model; there is no model/profile fallback. Unknown/high-impact actions still require exact human approval.

The Node client is explicit-use only (`AppPilotClient.start`), Windows x64-only, and launches a specific executable without a shell. It uses private stdio, bounded framed protocol, owner/session/process-start identities, and an independent guardian heartbeat. The helper's closed `--input-guardian` mode acquires a Windows `Local\\` named mutex scoped by current user SID and interactive session; live competitors are rejected, OS-abandoned ownership can be recovered only after a clean physical-input baseline, and no peer is killed to seize ownership. READY is withheld unless identity/session/Default input desktop, hooks, indicator, lease and hotkey setup all pass. The tray indicator is helper-owned, non-foreground, and outside target-window capture. Global `Ctrl+Alt+Pause` stops independently of Pi/LLM focus. Real physical keyboard/pointer or foreign injected events signal takeover; only the current guardian's verified tagged input is ignored. The watcher checks desktop/session, owner/worker identity and heartbeat independently of the input worker. On stop/takeover/context loss it disarms, attempts only ledger-proven owned key/button release, stops the owned worker, reports uncertainty when ownership conflicts, and releases its own lease/resources. A lost guardian heartbeat invalidates the Node runtime/grants; no action auto-resumes or replays. Windows cannot prove aggregate key ownership in all races or clean up after whole-machine/job termination; ambiguous cleanup is not reported as certain. These are source-level design claims pending SDK/native execution.
No public socket, arbitrary executable/argv command, shell, eval, script execution, elevation, or automatic startup exists. The private helper input dispatcher is wired to the authenticated v2 admission and guardian binding; native input still requires live authorization plus exact observed frame/target/geometry, foreground and safe desktop. Public model-facing tools are registered, but calls remain gated by live grant, request context, packaged helper availability, and native authority; no operation is enabled by status or authorization alone. Partial delivery is uncertain and never replayed; cleanup is limited to the independent guardian's tagged key/button ledger. Low-level hook events do not provide a universal injector identity, so foreign injection and all physical takeover pause control; conflict suppresses risky releases and yields uncertain/manual-recovery status. This is not compiled or verified Windows behavior.
## User-owned settings

The independent `workflow.appPilot` settings section is read from the supported global `<agentDir>/settings.json` and project `<cwd>/.pi/settings.json` paths (project wins field-by-field, except global-only fields) and is never written by task/model overlays. **Schema version 5** is the zero-setup local posture: defaults are `enabled: true` and `mode: "local"`, with `approval: "per-action"`, finite limits (1,000 actions per session, 7-day evidence retention, 500 MiB), an empty launch catalog, and no vision broker. Schema versions 1–4 migrate: 1–3 reject posture/catalog/vision fields and resolve to local mode with an empty catalog; schema 4 keeps its explicit stored `off`/`beta` values and its catalog. `mode` (`off`/`local`/`beta`), `approval`, `beta`, `vision` and `launchCatalog` are **global-only** operator fields; a project settings file carrying any of them is refused. Effective values carry per-field `project`/`global`/`default` provenance. Invalid JSON/sections, unknown fields/versions, non-boolean enablement and unsafe numeric limits fail closed; `enabled: false` or `mode: "off"` blocks authorization and runtime effects, and narrowed config changes retire an existing runtime/grant. Enabling the extension creates no grant, starts no helper, and authorizes no capture/input. For normal use no settings file is needed at all: a missing file resolves to the enabled local defaults. Stale `<agentDir>/runtime/app-pilot/route-qualification.json` and `worker-environments.json` are ignored by the default local path.

## Native build, package integrity, and supported platform

Native capability is supported only on **Windows x64 (win-x64 / AMD64)**. `global.json` pins .NET SDK **10.0.405** with roll-forward disabled and the project targets `net10.0-windows`. Build on Windows x64 from this package directory:

```sh
npm run build:native
```

This explicitly invokes Release `dotnet publish` for `win-x64` with `--self-contained true` and deterministic CI build flags (`SatelliteResourceLanguages=en` keeps the closure flat because the manifest only admits top-level assets). It packages the full emitted runtime closure (not single-file extraction), then writes `native/artifacts/win-x64/app-pilot-native-assets.json` and `app-pilot-build-metadata.json` with platform/protocol/SDK/build identity, sizes, and SHA-256 over raw file bytes. `NATIVE-NOTICES.md`, `LICENSE`, `global.json`, and the helper C# sources document source/license provenance. Publish output lives only in that managed artifacts directory; the build script clears only that directory before publishing and rejects unexpected output. Restore may use configured package feeds; this command does not download an SDK or publish to a registry.

The package intends installed users to need neither a .NET SDK nor a separately installed .NET runtime because the helper is self-contained. **This is proven only for the local build described here:** with .NET SDK 10.0.405 at `C:\Program Files (x86)\dotnet` (not on `PATH`) the win-x64 helper, runtime closure, `app-pilot-native-assets.json`, and `app-pilot-build-metadata.json` were published and the packed helper passed the installed smoke with an isolated `PATH`/`DOTNET_ROOT`. That evidence is local and unpublished; it is not a registry release, code signing, or remote attestation, and a source `npm pack --dry-run` is still not native inclusion proof. `npm run verify:native-package` (also `prepublishOnly`) is the strict distribution gate and fails if the real helper, runtime closure, notices, metadata, architecture, or hashes are absent/incorrect. Root source-only checks deliberately print that they are not release readiness.

Before every production worker and guardian launch AppPilot resolves the helper only inside its packaged `native/artifacts/win-x64` directory, verifies manifest/schema/protocol/platform/metadata and exact asset closure, rejects links/substitution/extra files, checks raw-byte size/hash, and parses bounded PE headers for PE32+ AMD64. Missing bundle errors are `NATIVE_ASSET_UNAVAILABLE`; malformed, mismatched, substituted, or tampered files are `NATIVE_ASSET_INVALID`. Hashes are package-integrity checks—not code signing, publisher identity, or remote attestation. No source/dev path fallback, PATH helper lookup, automatic runtime download, or user-setting mutation is performed.

## Build and tests

Requires Node.js `>=22.19.0` for extension development/tests and TypeScript tooling. Pi host peers are only required for entrypoint loading. Native development/publishing requires the pinned .NET SDK; ordinary installed helper operation is designed not to. Commands:

```sh
npm run typecheck
npm run test:unit
npm run build:native-contract        # Windows x64 + SDK 10.0.405 only
npm run test:native-contract         # requires the compiled net10.0 console; no desktop operations
npm run build:native                 # Windows x64 + SDK 10.0.405 only
npm run test:native
npm run verify:native-package        # strict, actual native packed closure
npm run test:installed-native -- <unpacked-package-root> # Windows x64, safe zero-grant status/shutdown only
npm run test:live                    # opt-in real disposable fixture UI; requires explicit consent
```

`build:native-contract` checks the SDK against package-local `global.json` and cleans only `native/Protocol.Contract.Tests/bin/contract-test`. If the SDK is not on PATH, set `APP_PILOT_DOTNET_EXE` to its absolute executable path for the contract build/test. `test:native-contract` runs that exact DLL with `dotnet exec` using .NET 10.0.16; a missing host fails with a build hint. The console links the production dispatchers, DTOs and serializers, but injects only synthetic backends. Neither the console nor its driver ships in the package. Historical packaged artifacts described above predate the v2 wire and are not v2 distribution evidence.

`npm run test:native` exercises deterministic protocol, build diagnostics, bounded PE parsing, raw-byte hashes, manifest tamper/architecture/protocol/path/closure refusals, and fake transports. The safe installed-package smoke sets an isolated PATH and empty `DOTNET_ROOT`, then checks only helper handshake/status (zero grants) and owner shutdown; it never opens the guardian or acts on a desktop. It proves no runtime requirement only when run against the actual packed helper. Live fixture tests are separate and must not be run without an approved isolated interactive environment and the explicit `APP_PILOT_LIVE_UI_CONSENT=1` confirmation where requested; default tests do not operate the user's desktop or grant authority.

The SDK replay tests use installed Pi SDK **1.5.0**, an isolated `ModelRuntime`, temporary session/auth directories, a recording fake provider, trusted test-only human confirmation injection, and a protocol-speaking fake native process. They exercise actual registered tool dispatch, signed discovery→capture ordering, persisted hash-only provenance, metadata-only tool results, revoke and warm-session projection, reload/fork/tree navigation and compaction. Raw native pixels and redacted owned pixels must never enter transcript JSONL, hooks or tool output; only bounded metadata and provenance hashes persist. `tests/guarded-vision-route.test.ts` and `tests/hosted-evidence-boundary.test.ts` prove the separate media insertion, socket/body/media refusals, retries, revocation and drift with recording transports. Revoke removes AppPilot-owned evidence files but cannot delete independent copies. These tests do not establish coverage for arbitrary third-party/provider request APIs or actual Windows desktop behavior. The retained legacy warm-history case intentionally seeds an old image-bearing tool result and proves the projection guard withholds it; that is replay defence for prior versions, not a current output path.

## Observation implementation boundary and source status

The internal Windows-only observation source now implements these fail-closed checks (not exposed by the protocol):

- Win32 identities use the resolved executable path plus PID, process start time, and HWND; packaged processes use Windows package-family/AUMID lookup when available and otherwise return `PACKAGED_IDENTITY_UNAVAILABLE` rather than treating a package host or title as the app identity.
- Observation/capture checks the live process/window lifetime, same interactive session, input desktop name, helper/target token integrity (reject mismatch and high/elevated integrity), per-monitor-v2 DPI awareness, visibility/minimize/cloak/foreground, top-level z-order overlap, display-affinity protection, and target geometry/DPI/identity again after capture. Unverifiable checks block. Native capture is target-HWND `PrintWindow`, never desktop fallback.
- UIA output is bounded to 256 nodes, depth 12, 256 KiB estimated serialized data, and a cooperative 2-second traversal budget. Names/text are redacted; password-control rectangles are included in the capture-bound privacy map; missing bounds and incomplete/timed-out snapshots or protected capture affinity block capture. PNG bytes/pixels and blank output are bounded/rejected. GDI/stream/desktop/token/process resources use deterministic disposal/closure on normal completion.
- `observation.ts` supplies deterministic injected decision/identity cases including stale lifetime, geometry/DPI drift, coverage/security errors, and packaged identity available/unavailable. The Windows fixture test sources now exercise successful target capture, minimize/partial-cover/password/stale rejection, and repeated-capture GDI resource stability.

These are **source-level safeguards for the paths described here, not validated native behavior for those paths**; this limitation does not negate separately recorded editor, Notepad or P4 activity. Observation runs only inside the explicit, private AppPilot helper process. The supervising `AppPilotClient` enforces a hard request deadline and request cancellation by terminating that owned helper process; parent-process exit also kills it. It discards the in-flight response, clears listeners, and closes the streams, so a blocked COM/UIA or `PrintWindow` call cannot continue in the caller, return a late accepted frame, or retain helper-owned native resources after process termination. This is process-lifetime supervision, not COM cancellation. Do not run observation synchronously in the Node host or accept the result of a detached/timed-out request. The deterministic protocol tests cover a deliberately hung worker, cancellation, hard deadline, oversized output, discarded late completion, and cleanup; native fixture tests separately cover actual capture/resource lifecycle when buildable.

The native target capture itself remains source-level and cannot prove absence of compositor overlays or infer semantic sensitivity. The Node privacy boundary strictly decodes native-produced 8-bit RGB/RGBA non-interlaced PNG, checks framing/CRC/dimensions and bounded inflate, masks trusted UIA password rectangles in memory, strips ancillary metadata by re-encoding, and blocks unsupported/malformed image or privacy-map content before persistence/disclosure. This does not claim discovery of every secret; human consent controls the permitted app/data scope. V3 consent is required for useful selectively visible pixels. Metadata-only full blackout remains explicit; it is not useful capture.

The native helper has a bounded private initialization and `grant-admission` route. v2 `input` admissions now flow from `Program.cs` through `AuthenticatedGrantVerifier` into `AuthenticatedInputDispatcher` and a one-command `AuthenticatedInputAuthorization`, which binds signed app/process lifetime, HWND, frame geometry/DPI/time, operation and immutable bounded payload. `NativeInput.ComposeProduction` receives that authorizer; every pre/post delivery check reuses the same consumed admission and revalidates verifier liveness. This authorizes no generic scope. The private route is connected to the real guardian binding in source; it remains unavailable through public model-facing action tools, and foreground native execution remains unqualified until the pinned SDK and a passing opt-in fixture run; P4's failed attempt does not qualify it. Handles, keys and signatures are never exposed as tool parameters or logs. `--input-guardian` is an explicit closed process argument, not default startup or a public protocol operation; its private tag/identity travel only on bounded private channels and are never logged. It accepts initial arm, exact per-action arm, heartbeat and stop controls with bounded frame/acknowledgement deadlines. `native/Fixture.App` and `native/Observation.Tests` are dedicated fixture sources only. The opt-in native observation suite contains injected input-policy cases and fixture-backed actual focus, pointer click/drag/scroll, Unicode typing, and approved chord effects; run `npm run test:observation:native` on Windows x64 with the pinned SDK. The separate real-process worker-crash fixture is invoked with `npm run test:input-crash:native` and requires Windows x64, .NET SDK 10.0.405, an interactive foreground desktop, no elevated/locked/secure desktop, no conflicting held physical input or unapproved modal, and explicit live UI consent (`APP_PILOT_LIVE_UI_CONSENT=1`). It launches and operates only a disposable AppPilot Fixture.App, takes foreground, injects real keyboard/mouse input, exercises OS lease contention/abandoned-owner recovery, and sends the global stop chord to an idle guardian worker. Do not set consent unless that visible fixture activity is approved. It builds the helper, fixture, and test runner, then asserts that a real tagged key/modifier down and mouse down reach the fixture while their worker is blocked before returning the accepted SendInput count; after killing only each test worker, the surviving production guardian hook/ledger releases the observed hold and returns `WORKER_DIED_CLEANUP_COMPLETE` with `held=0`. A third scenario closes the owner control pipe during an observed modifier hold and requires actual fixture KeyUp plus guardian exit code 0 (clean, not uncertain); baseline-held keys cause guardian readiness refusal and are never blanket-released. This native executable path is compiled from the .NET 10 sources and a self-contained win-x64 bundle was produced here, but the opt-in live fixture suites (`test:observation:native`, `test:input-crash:native`) were **not run** in the dated record above: the pinned SDK 10.0.405 was only available off `PATH` and no approved interactive desktop/consent was provided, so actual SendInput, foreground takeover and crash-cleanup behavior covered by those suites remains **unqualified**, not passed. Deterministic Node/native policy tests cover acknowledgement ordering, stale sequence/generation, absent guardian, deadlines, cancellation, and late replies; they are not actual SendInput/process-kill assertions. Those unrun foreground/crash suites do not deny the separate Windows editor fixture activity, the one limited live Notepad `setText` write, or the activity and failure recorded by [P4](../../../docs/app-pilot/p4-concurrent-use-evidence-2026-12-23.md). No actual app scan, desktop capture, or live-app consent was performed in that dated record; the separately cited Notepad and P4 records supply their own scoped activity evidence.

## Historical remaining-work and validation-gap notes

These dated notes are not current release status. Their unrun-suite statements are limited to the suites named there and do not negate separately recorded editor, Notepad or P4 activity.

Native compilation is no longer blocked: the self-contained win-x64 helper, hashed runtime closure, asset manifest, and build metadata were published with the locally installed .NET SDK 10.0.405, `npm run test:native` passed against that bundle (15/15 including the real helper lifecycle case when `APP_PILOT_HELPER_EXE` points at it), and the local `npm pack` tarball passed `verify:native-package`. The specific observation/crash fixture suites named above remain unrun in that dated record (no approved interactive desktop/consent); this does not negate the separately cited editor, Notepad or P4 activity. LSP diagnostics were unavailable/inconclusive. Native source still cannot prove universal semantic redaction or coverage of non-HWND desktop overlays. A blocked provider call is cut off by killing the isolated helper at the supervising client boundary, rather than by the cooperative UIA timer; native API behavior remains uncompiled/unexecuted here. The SDK 1.5.0 deterministic end-to-end capture→metadata-only tool result→guarded-route final-write media→revoke→next-request/provider-switch/reload/fork/tree/compaction tests exercise the supported paths described above; arbitrary external provider APIs and SDK versions other than the installed 1.5.0 are not established. AppPilot evidence-file retention, redaction and explicit orphan scavenging are implemented in source with portable tests; selective redaction combines the helper-observed password rectangles with fresh human-approved app-specific regions in the privacy map; native UIA coverage and real desktop behavior remain source-only/unverified, while non-HWND overlays and custom canvases remain explicitly uncovered. Live desktop acceptance remains unrun; packaged helper integrity verification is outstanding. The signed native authorizer/operation binding and private guardian transport are connected in source but have not been compiled or exercised on Windows. Consent APIs currently validate exact task/session/attempt/environment, canonical executable/app and PID/process lifetime, data/origin/action/provider/model context, finite expiry, and revocation; scope is process-local and intentionally not persisted. They are not a claim that Workflow role gates, provider replay guards, or native live enforcement are integrated. Input calls run as one bounded SendInput batch; the in-process worker releases only inputs identified in a confirmed accepted prefix after a short SendInput return. The opt-in real-process crash fixture source blocks inside a test-only platform adapter after forwarding a real first tagged SendInput event; the worker is killed before returning its accepted count, and the guardian's observed ledger must release that key/button and acknowledge zero held events. It also contains explicitly consent-gated OS lease contention/abandonment and global stop scenarios. This fixture source is not yet compiled or executed here. There is no protection against whole-job/whole-machine termination or universal ownership ambiguity. No operation was run against the user's applications in that dated record; separately cited Notepad and P4 records supply their own scoped activity evidence. No runtime or desktop interaction is implied by this dormant scaffold.

## Historical/advanced: Try it locally (legacy connected beta; optional)

> **Optional advanced/legacy flow (superseded for normal use, 2026-12-19).** The zero-setup local path above is the primary flow and works without `/app-pilot connect`, `apps add` or any environment setup. This connected-beta section is retained for advanced/legacy testing only.

The tested development entry is the repo launcher. It loads this exact worktree extension with the
`app_pilot_*` surface pinned and no MCP tools. Plain `pi` from `~/.pi` becomes the entry point only
after this worktree is merged into the dev branch. A local `pi-preview` wrapper is outside this
repository and is not an acceptance dependency.

```sh
node scripts/app-pilot-launch.mjs --check
node scripts/app-pilot-launch.mjs
```

Then use commands only:

```text
/app-pilot apps add
/app-pilot connect
... ask the LLM to work on an enabled app ...
/app-pilot disconnect
```

`/app-pilot connect` is the single session consent. It self-enables `workflow.appPilot` in the
current agent dir and asks one summary confirmation. After that there are no target, plan, input,
capture or describe prompts for the session. The summary shows the enabled apps, active
provider/model, capture availability and the broker destination. If capture is available, it
states verbatim:

> Connect also authorizes AppPilot capture/describe disclosure to the broker destination shown
> above for this session; there are no further disclosure prompts. Capture remains limited by the
> approved region policy and the per-capture one-use lease, and this authorization ends at
> disconnect.

The session lasts until `/app-pilot disconnect`, a model/session change or a safety stop. Enabled
apps form an allowlist; one app is active at a time and may be switched without reconnecting.
`/app-pilot apps add` offers running apps, Notepad, Paint, VS Code and a manual executable;
`/app-pilot apps remove <id|name>` edits the allowlist. Add/remove is refused while connected so
consent never expands silently.

While an AppPilot step executes, the active target is in a best-effort, target-scoped input lock:
physical keyboard/mouse input to that app is suppressed, while other apps remain usable. The lock
is not an OS security boundary; secure desktops/UAC and some overlays are outside it.
`Ctrl+Alt+Pause` releases the target and disconnects. The target is usable again after disconnect,
guardian loss or target death.

`/app-pilot disconnect` revokes the session, drains the helper and restores the exact pre-connect
`workflow.appPilot` section when it is unchanged. If the section changed during the session it is
left untouched and the summary reports `SETTINGS_CHANGED_DURING_SESSION`. `/app-pilot stop` stops
the current task and target grant but keeps the connection so you can steer a new plan.

Vision is derived from the active image-capable model when its provider has a credential and a
pinned HTTPS OpenAI-compatible `/v1/chat/completions` endpoint; otherwise observe/click/type still
work and capture/describe report `VISION_UNCONFIGURED`. Capture pixels never enter tool output,
session history or the model transcript; describe returns bounded text only.

The model calls `app_pilot_select_target` (or `app_pilot_launch` for an enabled catalog app) using
the app name. The human does not supply a PID, path, title, region or window handle. Completion is
reported only after host read-back; an unverified edit is never claimed. `/app-pilot status` shows
the connected apps, target, shield state, vision availability and action count.

Advanced raw `authorize`/`attach`/profile-setup commands remain in the expert appendix and are not
needed for normal use. Do not publish or tag this beta.

### Target identity and window selection (2026-12-10)

The picker now binds the exact HWND the human chose, not "the process's only window":

- `app_pilot_select_target` and `/app-pilot attach <pid>` filter the inventory to visible,
  titled, top-level, non-minimised, non-cloaked windows with positive bounds and a 48..960 DPI.
  A bad, elevated or unreadable record is skipped (it grants nothing); more than 64 eligible
  candidates truncate deterministically in probe order. New code: `NO_ELIGIBLE_TARGETS`.
- The selected handle is re-resolved before every effect; `TARGET_WINDOW_HANDLE_INVALID`
  (malformed/zero), `TARGET_WINDOW_MISSING` (gone) and `TARGET_MULTIPLE_WINDOWS` (ambiguous)
  are the ordered refusals.
- The signed native wire `app` is the helper's canonical id, derived from the approved
  executable: the uppercased full Windows path (or `PACKAGE:<AUMID>` for a packaged app).
  An empty/non-absolute executable fails closed with `WIN32_EXECUTABLE_IDENTITY_UNVERIFIABLE`
  instead of sending an empty `app`. `appId` remains the human-readable basename.
- If the client rect covers the whole window, the picker masks a bounded top title strip and
  requires an extra one-use confirmation whose text is exactly: "Nearly the whole client area
  will be visible to the model; only the title strip and UIA-protected fields are masked."
  The same disclosure gates `/app-pilot attach`. Framed windows keep the single grant prompt.
- Human approvals are: target selection; the content-surface disclosure when the fallback is
  used; the target/scope grant; the plan/scope approval; and each one-use input/disclosure.

#### Historical live matrix (2026-12-10; optional, not current status)

| App | Result |
|---|---|
| Notepad | **NOT RUN** — human-consented desktop proof pending |
| VS Code | **NOT RUN** — human-consented desktop proof pending |

The deterministic suite and the hashed native bundle are green. This plan's step 7 requires the
operator's unlocked desktop and explicit consent; an agent cannot attest it. Record the exact
refusal code (`CAPTURE_FIDELITY_UNPROVEN`, `UIA_CONTENT_UNVERIFIED`, `PRINTWINDOW_FAILED`,
`PROTECTED_CONTENT`, `TARGET_*`), delivered vs uncertain, and the host postcondition.

#### Deliberately deferred

- Per-window `Windows.Graphics.Capture` (WGC) for composited/Electron clients, with its
  privacy-coverage/version/terms changes. This plan does not add a desktop-DC crop or weaken the
  PrintWindow/UIA gate.
- Host-side UIA surface selection (the current fallback is the bounded title strip).
- Packaged/AUMID identity if the live run shows the target is Win32 (step 8 is conditional).
- Visual/pixel-diff postcondition verification (the existing host read-back rule still applies).
- Publication; the beta remains non-durable.

Native rebuilds are staged: back up `native/artifacts/win-x64`, build, run the hashed-closure
verify, and restore the backup on failure (see the plan's Verification).

### Status, capabilities and next action (2026-12-10)

`app_pilot_status` and `app_pilot_report` now build only a **passive** runtime when none exists: no
grant, no helper startup and no desktop access. They report the real packaged backend, asset bundle
and journal (when supplied) instead of "no backend session resolved", and `nextAction` names one
concrete step in this order:

1. the configuration fact (enable AppPilot, set `mode: "beta"`, configure `vision`);
2. the session surface (no interactive UI: run this in a terminal via `scripts/app-pilot-launch.mjs`);
3. the backend (missing platform/helper/journal);
4. the target (open the app yourself, then call `app_pilot_select_target`; AppPilot is attach-only
   and cannot launch apps);
5. the task (describe it in plain language).

A status/report call never runs the extension-level `retire()`: an existing grant, sealed plan and
attach selection survive even when the session snapshot has drifted (the runtime may still fence
itself, pre-existing). The public capability table now reports `available` for the implemented
surfaces with their human-approval/packaged-helper gating instead of stale `not-implemented` states;
`APP_PILOT_CONTRACT_VERSION` remains 2 because the descriptor shape is unchanged.

**Historical live matrix (2026-12-10; optional, not current status):** Notepad and VS Code were **NOT RUN** for the human-consented proof in that dated record; see the
"Live matrix" above for the exact runbook and refusal codes to record.

### Launch and app catalog (2026-12-10)

`app_pilot_launch` opens one app from the human-owned global catalog and binds its unique visible
window. The model supplies only the app name; it never supplies a path, arguments, digest, signer,
PID or HWND. `/app-pilot apps add` offers Notepad, Paint and VS Code (the three named candidates),
plus a bounded manual `.exe` path; the human confirms the exact executable, SHA-256 and
Authenticode publisher/signer before the catalog is written. The full installed-app/Start Menu scan
is a follow-up.

The launch path has **one confirmation, after binding**: the host launches the exact catalog entry
(no shell, visible, no capture/input), requires exactly one visible window owned by the created
pid/start-ticks, then shows the complete grant prompt (exact HWND/surface, mask regions, operations,
data, origins, provider/model, lifetime and `app-pilot-evidence-privacy-v3` terms) plus the launch
entry/executable/SHA-256/publisher/signer. Cancel stops only the exact created lifetime and mints no
grant. The sealed plan remains a separate approval.

`app_pilot_select_target({app})` attaches an already-running app without the PID picker; aliases
`vscode`/`vs code` resolve to `code`, `paint` to `mspaint`. A single-instance app that is already
running is expected to refuse `LAUNCH_WINDOW_NOT_UNIQUE` (or
`LAUNCH_SINGLE_INSTANCE_HANDOFF_UNPROVABLE`); use `app_pilot_select_target({app})`, never a launch
retry.

**Historical launch/attach state machine (P3; optional advanced/legacy record).** One decision helper handles every pre-existing instance, and
the existing instance is never activated or stopped:

- **pre-existing instance → attach.** The launch hands off (`LAUNCH_HANDOFF_REQUIRES_ATTACH`,
delivery `not-created`) and `app_pilot_select_target` binds the existing window.
- **existing instance with no eligible window → open a window.** The refusal is
  `LAUNCH_APP_RUNNING_NO_WINDOW`: open a window in the running app, then select it. It is never a
  second launch and never a stop. An unproved window count is never reported as zero, and cleanup
  uncertainty keeps its own code.
- **created-and-stopped child → select the target.** After this launch's child was created and
  stopped, an existing instance is reported for `app_pilot_select_target` (delivery
  `created-and-stopped`), never relaunched.
- **cleanup-uncertain → do not retry.** Delivery `created-cleanup-uncertain` keeps its existing
  code: inspect `app_pilot_report` and the window first, never retry the launch.

Every launch/attach refusal also carries a closed `{ stage, nextAction }` in its details: `stage` is
an existing lifecycle stage (`preflight` before any creation, `operation` after a create,
`drain` for cleanup/stop proof), and `nextAction` is one bounded value of the closed
`LAUNCH_NEXT_ACTIONS` table, keyed by `code:delivery` with fallbacks (exact key, then `code:any`,
`*:delivery`, `*:any`). The details add no free text, identity or authority.

`app_pilot_plan` accepts the simple `{goal, steps:[{description, actions, postcondition?}]}` shape
and the host fills the target, executable digest, destination and ceilings; the full contract is
still accepted.

The beta journal status now reports `qualified:false` as **non-durable**, not blocked, when the
packaged Win32 journal host and its persistence primitives are present; the owner ACL is proved at
the first native admission. A portable/missing-primitive/non-beta runtime still reports the blocker.

Limits: classic Win32 and packaged/AUMID entries are both supported; a genuine execution alias is
resolved to its verified package identity, and a packaged image path is refused with
`LAUNCH_PACKAGE_IMAGE`. No job-object containment claim; no arbitrary model-supplied path; the full
installed-app/Start-menu scan remains a follow-up. **Historical live Notepad/VS Code/Paint matrix (2026-12-10): NOT RUN** in that dated record (human-consented;
run `/app-pilot apps add`, then ask "Open Notepad and type: Hello from AppPilot!", confirm the
post-binding target and the sealed plan, and record the launch/selection, capture view,
delivered/uncertain input outcome, host postcondition and any refusal code; repeat for VS Code and
Paint).

## Standalone terminal: minimal isolated setup (verification record, 2026-12-09)

This is the smallest isolated install that was actually exercised. It does **not** use the
normal profile and it publishes nothing.

1. Local tarball only: `npm pack` in this package directory (no publish/tag/sign).
2. Unpack it into a disposable directory and load **only** that extension:
   `PI_CODING_AGENT_DIR=<disposable-agent-dir> pi -ne -e <unpacked>/index.ts --no-mcp`.
   `-ne` disables discovery, so Workflow and the normal profile's resources are not loaded.
   The CLI created only disposable state (`auth.json`, `models-store.json`) under
   the agent dir; the normal `~/.pi/agent` profile was not used.
3. Enable explicitly in that agent dir's **global** settings:
   `{ "workflow": { "appPilot": { "version": 4, "enabled": true, "mode": "beta", "approval": "session", "beta": { "sessionMinutes": 15, "sessionActions": 40 },
   "vision": { "endpoint": "https://<host>/v1/chat/completions", "model": "<model>", "provider": "<provider>" } } } }`.
   `vision` and the beta posture are global-only, have no default, and a project file may not set them. The bearer
   comes from the host credential store via `getApiKeyForProvider(provider)`; it is never
   written to settings, tool arguments, evidence or logs.
4. Journal proof is operator-installed at
   `<agentDir>/runtime/app-pilot/journal-qualification.json`. It binds the exact shipped
   Helper/JournalHost SHA-256, OS build, fixed-NTFS volume and owner-only DACL. Missing,
   stale, substituted or mismatched proof keeps capture/input blocked; see
   `docs/app-pilot-journal-qualification.md`.
5. Human flow: `/app-pilot attach <pid>` (bounded local selection through `launch-flow`),
   capture/observe (returns an opaque `viewId`), `app_pilot_describe {captureId}` (separate
   one-use broker disclosure, text-only), then `app_pilot_input {action:"click"|"type", viewId}`
   with fresh pre-dispatch scene verification.
6. `git diff --check`, `npm run typecheck`, `npm run test:unit` (332 pass / 3 skipped),
   `npm run test:native` (14 pass / 1 skipped), `npm run test:journal-native` (14 pass),
   package closure and both `verify` gates passed on this machine. The packed helper
   handshake/status passed with an isolated `PATH` and no .NET runtime.
7. **NOT RUN:** a model-driven real CLI turn (the configured provider returned a billing
   error before any model call), external VM hard-cut qualification, the second-principal
   ACL negative proof, and the qualified VS Code/Notepad live walkthrough. Deterministic
   tests, Debug fixtures and this install check are not live desktop production acceptance.

## Beta mode (local, non-durable)

Beta is an explicit `workflow.appPilot.mode: "beta"` posture, never implied by `enabled: true`.
It narrows only the external journal qualification: the packaged win32 `AppPilot.JournalHost`
with live `writeThrough`/`noReplace`/`lockFilePersistent`/`ownerAclVerified` is still required,
and every `effectDecision` check remains. Receipts stay `durable:false`/`qualified:false`; the
status label is “beta — non-durable”. **Do not treat a beta run as crash-safe.**

- `approval: "session"` (beta default) auto-confirms only per-effect sensitive exact-action
  prompts while bound to the session/binding/scope/target/route/plan step and an expiry/cap.
  It never approves the target/scope grant, plan/revision approval, or broker disclosure.
- `/app-pilot journal` shows custody; `/app-pilot journal abandon [latest|run/attempt]` (or
  `/app-pilot journal acknowledge <run> <attempt> <recordDigest> ACKNOWLEDGE UNKNOWN <run>/<attempt>`)
  releases only store-level custody after a typed human acknowledgment. These commands work
  without a live runtime (same configured root/host/policy) and refuse while a live or starting
  in-process task still owns the runtime; stop it or use `/app-pilot disconnect [--recover-orphan]`
  first. Beta mode is not required for recovery: acknowledgement never restores effect
  authority. The acknowledgement is a digest-bound schema-2 marker: a schema-1 marker or a
  drifted digest is kept as evidence and never clears admission. The old attempt stays held
  forever as evidence, is never authorized again, and any new action needs reattach plus a
  fresh plan/grant. General Start-menu discovery remains a follow-up.
- A pre-dispatch admission refusal (stage `preflight`/`journal-admission`, zero spawn) is reported
  as a bounded `blocked` result with the real journal code in content and `lastRefusal`; it is not
  an uncertain delivery and does not start a replay cooldown. Terminal/drain publication failures
  keep custody and are reported `blocked`, never `clean`.
- `app_pilot_observe` puts its bounded non-text structure in provider-facing content (control type,
  depth, in-scope bounds, offscreen/password flags; capped, untrusted) as well as `details`, and
  settles the observe receipt. No pixel, name, title or value is projected.
- The simple `app_pilot_plan` schema advertises only `APP_PILOT_PLAN_ACTIONS`; `app_pilot_describe`
  is a separately consented tool on an approved capture, never a plan action.
- Attaching a target and non-pixel `app_pilot_observe` need no vision broker.
  `app_pilot_capture` requires a configured, credentialed vision broker; without one it refuses
  with `VISION_UNCONFIGURED`. `app_pilot_describe` still requires that configured broker and
  remains text-only. Capture evidence never becomes an input view; click/type require a fresh
  UIA observe view and a node id.
- Recovery/takeover: `Ctrl+Alt+Pause` and real physical input pause control; a lost guardian
  invalidates the runtime/grant and never auto-resumes. Before acknowledging unknown custody,
  verify the exact worker/guardian process and lease state. Journal records are never deleted
  and an uncertain attempt is never replayed.
- Unsupported surfaces: elevated processes, unqualified packaged apps, locked/secure/disconnected
  desktops and out-of-scope windows refuse rather than fall back. The Notepad smoke harness
  bypass is test-only and is not release evidence.
- Electron/Chromium capture is gated by a live client-area/UIA fidelity check. If it fails the
  app is blocked (`CAPTURE_FIDELITY_UNPROVEN`/`UIA_CONTENT_UNVERIFIED`) rather than silently
  capturing a black client. `scripts/app-pilot-capture-fidelity.mjs <pid>` is a human-only
  aggregate diagnostic and is not a model tool.
- Postconditions are host-recorded UIA read-back facts bound to the exact receipt/step. A model
  cannot claim completion; without a verified host read-back the step stays blocked.
- Production qualification is unchanged and separate; beta does not imply it.
