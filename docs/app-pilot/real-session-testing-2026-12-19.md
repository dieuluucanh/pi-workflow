# AppPilot real-session user guide — zero setup on Windows (19 December 2026)

This is the human guide for using and manually verifying AppPilot in a **normal
Windows x64 Pi Terminal profile**. No setup steps are required: there is no
settings file to edit, no qualification manifest, no `worker-environments.json`, no
worker/VM, no channel key, no `/app-pilot connect`, no `apps add`, and no
environment flag for normal use. The installed extension resolves schema-5
defaults (`enabled: true`, `mode: "local"`). Stale
`<agentDir>/runtime/app-pilot/route-qualification.json` and
`worker-environments.json` files are ignored.

These live prompts are **not** run automatically by automated tests. Run them
yourself against disposable documents/apps with fresh synthetic tokens. Keep your
real files closed; do not test against apps/documents you are not willing to let
AppPilot drive.

## 0. Start normally

1. Start Pi in a normal Windows x64 Terminal session with the AppPilot extension
   loaded (for example the worktree launcher `node scripts/app-pilot-launch.mjs`
   if you are testing this worktree; plain `pi` works once the extension is
   installed/loaded).
2. Optionally check `/app-pilot status` or ask Pi:
   > Show AppPilot status without touching the desktop.
   Expect enabled local mode, verified native assets, background UIA ready, and no
   setup/manifest/worker instructions. `mode: "off"` or `enabled: false` in global
   settings is the only way AppPilot is disabled.
3. Ask for the task in natural language using the app name. Pi resolves the exact
   target/installed app; you approve the normal target/scope prompt. A sealed plan
   is optional for simple direct tasks.

## 1. Example prompts

### A. Notepad typing (foreground takeover)

> Open Notepad, type this exact line into the blank document: `AP-NOTE-7Q2F`, verify
> it is present, leave the document open and unsaved, then give control back to me.
> Do not save or close it.

What to expect:
- App resolution/launch and the normal target/scope approval.
- Typing is physical input, so Pi shows the **foreground takeover disclosure** naming
  the target app/window, that AppPilot will use the real foreground keyboard/mouse,
  the action/duration budget, the visible busy/tray indicator and the Stop channels.
- Approve only when you are ready to let AppPilot use the keyboard/mouse for that
  bounded interval. If you Decline, nothing is focused/typed.
- The typed line appears once, host read-back verifies it, and the app stays open
  and unsaved. The operator cannot use keyboard/mouse normally during takeover;
  using them triggers stop/fence/release rather than mixing input streams.

### B. Background UIA form/menu while you keep typing elsewhere

> In the open `{app}` window, use background UI Automation only: observe the
> controls, change the selection to `{option}` (or invoke the menu item), and read
> back the state to verify it. Do not take my keyboard/mouse or focus the window — I
> will keep typing in another app the whole time.

What to expect:
- `app_pilot_observe`/node actions run as `background-uia`; no foreground takeover
  prompt is needed and the target does not steal focus or the cursor.
- The operator's typing/pointer in another app continues normally throughout.
- Observable node IDs/roles/states come back with password/secret values redacted.
- If the app exposes no usable UIA pattern, duplicate/ambiguous control, modal,
  password/read-only node or changed scene, AppPilot refuses with a bounded code and
  zero mutation; it never substitutes foreground typing for background work.

### C. Canvas drag (foreground, image-capable model)

> Capture the open `{canvas app}` window, locate the drawn shape in the visible
> canvas, drag it from there to the marked drop target, then capture again and
> report whether the visible pixels changed. Do not read any backing file.

What to expect:
- The active model must accept image input. With a text-only model, capture/describe
  and visual-only actions refuse with a clear capability code while semantic UIA
  actions remain available.
- In an image-capable session, the masked capture returns an opaque visual `viewId`
  (no pixels in tool output/history); `app_pilot_describe` returns bounded untrusted
  layout text only. The canvas has no usable UIA control, so click/drag requests
  explicit foreground-takeover approval.
- A visual action uses coordinates/to a fresh view bound to the exact frame, scene,
  mask, DPI and target; a fresh capture with `previousViewId` verifies visible change
  or refuses. Stale scenes/DPI changes/masked points refuse.

### D. Stop and recovery

> Start a multi-step AppPilot task in `{disposable app}`, then I will press Stop or
> use the emergency hotkey mid-task. Report what was delivered, what was not, the
> cleanup state and whether any action was replayed.

Also test these manually:
- Call `app_pilot_stop` (or `/app-pilot stop`) during a foreground takeover and
  during a background action. Expect immediate authority revocation, held-input
  release, one terminal result, no replay, and the app usable afterwards. Stop does
  not close the app unless closing was an approved planned action.
- Press `Ctrl+Alt+Pause` while a foreground takeover is active: it stops
  independently of Pi/LLM focus.
- Close/reopen the target, move it to another monitor/DPI, or open a modal before
  acting on an old `viewId`; expect a stale/modified refusal (for example
  `REFRESH_REQUIRED`, `WINDOW_GEOMETRY_CHANGED`, `UNAPPROVED_MODAL_OR_WINDOW`) and
  never auto-retargeting.
- Use `/reload`, switch model/provider, or let a grant/lease expire mid-task;
  expect fencing, no replay, and accurate cleanup status (`clean`, `pending` or
  `uncertain`).
- Try an elevated/UAC, secure-desktop or protected-content window: expect an honest
  refusal with zero mutation, not a bypass attempt.

### E. Planned and Orchestrator routes

- **Direct task (optional plan):** the prompts above work without a sealed plan
  after the target/scope grant (and foreground lease when required).
- **Planned task:** ask Pi to propose a bounded plan, for example:
  > Plan a short AppPilot task: observe the open Notepad document and set this exact
  > literal text into its confirmed-empty editor: `AP-PLAN-4M8K`; verify the full
  > value, leave it open and unsaved. Ask me before acting.
  Approve the plan, then let Pi start the step, observe, act, verify and complete.
  Background observe + literal `setText` run without foreground takeover; physical
  `type`/`chord` within a step still requires the approved foreground lease.
- **Orchestrator:** when a Workflow Orchestrator row needs desktop UI work, it hands
  off a bounded row through the normal parent→child scope handoff and one-owner
  serialization; each row gets the same target/scope/lease/Stop/evidence behavior.
  Ask for a single bounded UI row, approve the handoff, and confirm one owner at a
  time and a current report before acceptance.

### F. Zero-setup smoke checklist script (human-run, inert)

From `C:/Users/Lenovo/Projects/pi-worktrees/app-pilot/agent/extensions/app-pilot`:

```powershell
node scripts/app-pilot-zero-setup-smoke.mjs --target notepad-fixture --consent-disposable
# optional machine-readable checklist:
node scripts/app-pilot-zero-setup-smoke.mjs --target notepad-fixture --consent-disposable --json
```

The script performs **no desktop access, capture, focus, launch or input**; it only
prints a bounded pass/fail checklist (background UIA, foreground decline, approved
foreground takeover + Stop, vision/text-only behavior, modal/protected refusal,
stale target re-observe, stop/reload recovery, zero-setup policy). It refuses
missing/system/self targets and requires explicit disposable-target consent. Use it
alongside the prompts above with a disposable app and mark each item yourself only
after observing the result in Pi.

## 2. What to record for a live trial

- Pi/AppPilot build identity, native bundle manifest digest, Windows build and active
  model/provider (including whether it accepts images).
- Exact prompt, human approvals shown/accepted/declined, selected mode
  (`background-uia` vs `foreground-takeover`).
- Independent target read-back and whether operator activity in another app
  continued uninterrupted (background) or was exclusive and interrupted (foreground
  takeover).
- Stop/release/cleanup status (`clean`/`pending`/`uncertain`), any bounded refusal
  code, and whether any uncertain effect was replayed (must be none).
- Redacted `/app-pilot diagnostics last` output (no raw tokens/paths/titles/keys).

Do not claim a live pass from an offline test. The automated zero-setup evidence is
in [implementation-evidence-2026-12-19.md](implementation-evidence-2026-12-19.md);
live rows remain awaiting human execution.

## 3. Optional/legacy paths (not needed for normal use)

- [worker-provisioning.md](worker-provisioning.md) describes the optional
  advanced/legacy isolated interactive worker (separate VM/desktop). It is
  superseded for normal use and requires operator-provisioned external
  infrastructure; do not use it as a setup step for the local product.
- The `/app-pilot route qualify <path-to-manifest.json>` manifest flow and
  `worker-environments.json` registry remain advanced/legacy tooling. The default
  zero-setup local path ignores both files.
- The connected-beta `/app-pilot connect` + `apps add` flow is likewise
  optional/legacy; normal zero-setup use needs no profile setup script.
