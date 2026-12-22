# AppPilot extraction and Workflow integration

This record covers the clean-room extraction of the standalone AppPilot extension
from `C:/Users/Lenovo/Projects/pi` into a fresh worktree, and the minimal native
integration with the ordinary Plan → Build/Orchestrator workflow. It is a
provenance/operations record, not a claim of live desktop acceptance.

## Provenance

| Item | Value |
| --- | --- |
| Source worktree | `C:/Users/Lenovo/Projects/pi` |
| Source branch / HEAD | `feature/director-mode` / `5d5108cdf0b2b9d286fb257c38b613cdb0e47305` |
| Destination worktree | `C:/Users/Lenovo/Projects/pi-worktrees/app-pilot` |
| Destination branch | `feature/app-pilot` |
| Destination base | `dev` `a49d3d252b8fd6bf23de6dfd471cc828dd9315ae` (2026-12-06, no Director mode) |
| AppPilot package | `agent/extensions/app-pilot` (`@dieulc/app-pilot`, unpublished) |

The source worktree was only read: it was not staged, reset, checked out, or
committed. Its `git status` count was `218` at preflight and still `218` at the
end of the extraction/integration work (the same pre-existing entries).

## What was extracted

- **124 non-ignored AppPilot files** copied byte-for-byte from the source index /
  untracked-but-not-ignored set (`git ls-files --cached --others
  --exclude-standard -- agent/extensions/app-pilot`).
- **253 native win-x64 bundle files** (`native/artifacts/win-x64/`, gitignored
  build output): `AppPilot.Helper.exe`, `app-pilot-native-assets.json`,
  `app-pilot-build-metadata.json`, and the runtime closure.
- **Pre-integration parity:** `123/124` source files were byte-identical. The one
  difference was the documented test re-anchor in
  `tests/standalone-task.test.ts` (see below). Manifest SHA-256 of the 123
  identical files:
  `bb114d28b8eb61b7948ec48c599c00121fdf3593b5c858c30382133d8e5bb2d6`.
- The `.gitignore` gained the AppPilot native-output rules from the source
  (`native/artifacts/win-x64/`, `native/**/bin/`, `native/**/obj/`), because the
  `dev` base predates AppPilot. This is why the bundle stays untracked build
  output rather than appearing as source.

### Excluded on purpose

- The old managed/Director architecture: `app-pilot-child-selection.ts`,
  `stock-protected-host.ts`, `app-pilot-managed-host.ts`,
  `verified-app-pilot-loader.ts`, `app-pilot-host-admission.ts`, and the old
  tester evidence. The new integration does not use them.
- The old Workflow `app-pilot-bridge.ts` (it drags `managed-task.ts` /
  `tester-evidence.ts` types).
- The 34 `docs/app-pilot-production-*.md` historical records (old architecture).
- `node_modules/`, `dist/*.tgz`, `native/**/bin`, `native/**/obj`.

### Documented source adaptations

1. `tests/standalone-task.test.ts` imported the excluded Workflow bridge. That
   one test was re-anchored on the package's **real exports**: the
   `APP_PILOT_MODEL_GUIDANCE` constant, the actual 12-tool/`/app-pilot`
   registration, and the real plan-tool `promptGuidelines`. It no longer claims
   cross-package parity; that coverage lives in the workflow
   `app-pilot-live-ceiling.test.ts` and `app-pilot-plan-gate.test.ts` tests.
2. `tests/provision-app-pilot-test.test.ts` two "real reader" round-trip tests
   self-skip when `agent/extensions/workflow/app-pilot-child-selection.ts` is
   absent — it is the excluded legacy managed reader. The provisioner itself is
   still fully exercised by the remaining cases.

### Intentional post-integration AppPilot deltas

`consent.ts`, `runtime.ts`, `index.ts`, and `package.json` gained the host
session bridge (`host-session-bridge.ts`, `narrowChildConsentRequest`,
`adoptConfirmedGrant`, `adoptHostGrant`, live-scope publishing/adoption). New
tests: `tests/host-session-bridge.test.ts`,
`tests/host-grant-adoption.test.ts`. These are the only AppPilot source changes
after the parity proof.

## Standalone AppPilot (Default/Build)

**Updated 2026-12-19 (zero-setup local posture, config schema 5).** In a normal
Windows x64 Pi profile the installed extension is enabled by default with
`mode: "local"`: no settings edit, manifest, worker or environment flag is
needed, and stale `<agentDir>/runtime/app-pilot/route-qualification.json` or
`worker-environments.json` files are ignored by the default local path.

Just start Pi normally and ask for the task in natural language. The model calls
`app_pilot_launch`/`app_pilot_select_target` with the app name; the host binds the
exact window and asks for the normal human target/scope approval. Background UIA
(`observe`, literal `setText` on a confirmed-empty editor, node-addressed semantic
actions) is the default; physical typing/shortcuts, pointer input and canvas
visual actions request explicit foreground-takeover approval. `app_pilot_stop`,
`/app-pilot stop` and `Ctrl+Alt+Pause` stop and release; uncertain delivery is
never replayed. Capture/describe use the active image-capable model with
protected-region masking; text-only models keep semantic UIA operation and refuse
visual-only actions.

The previous explicit `/app-pilot authorize {...}`, `workflow.appPilot.enabled`
edits, `apps add`, route-qualification and worker-provisioning flows remain only
as optional advanced/legacy test tooling and are not needed for normal use. The
configuration section can still be disabled explicitly with global
`workflow.appPilot.enabled: false` or `mode: "off"`; mode/approval/beta/vision and
launch catalog fields are global-only and a project override carrying them is
refused. See
[`docs/app-pilot/real-session-testing-2026-12-19.md`](app-pilot/real-session-testing-2026-12-19.md)
for the zero-setup user guide and example prompts.

## Plan mode

AppPilot tools stay registered, but the workflow `tool_call` gate refuses every
`app_pilot_*` name **except** the five passive/emergency controls while
`workflowMode === "plan"` or a review round owns the turn:

Allowed always: `app_pilot_status`, `app_pilot_report`, `app_pilot_stop`,
`app_pilot_apps`, `app_pilot_evidence`.

Refused: `app_pilot_plan`, `app_pilot_propose`, `app_pilot_step`,
`app_pilot_observe`, `app_pilot_capture`, `app_pilot_input`, and any future or
renamed `app_pilot_*` tool. The rule is an allowlist, so a new native-effect
tool cannot regain Plan action by being absent from an old denylist.

AppPilot's own live ceiling independently denies capture/native-action in Plan
and in reviewer-owned turns; the tool gate covers the plan-surface trio, which
never reaches that ceiling.

## Direct Build

The parent Build session is the acting session. A human authorizes the target
once; the standalone flow is unchanged. No child grant or handoff is involved.

## Orchestrator (per-row handoff)

The parent (Orchestrator mode) holds the human-approved target. For each row
`ensureOrchestratorChildController`'s create callback:

1. Reads the parent live scope (`readParentAppPilotScope`). Absent → no handoff;
   the child simply has no grant and its AppPilot calls fail closed with
   `TARGET_NOT_APPROVED`.
2. Confirms with the human (`confirmChildHandoff`): exact app/executable/PID, the
   destination change (`parent provider/model → child builder model`), the child
   workspace/environment change, the expiry, and the release warning. If the
   child builder model does not advertise image input, the prompt says capture
   will stay blocked. A declined handoff does not release the parent.
3. Releases the parent helper (`releaseParentScope`) and **awaits**
   `runtime.stopAndDrain()`; a failed drain refuses the dispatch before a child
   exists.
4. Creates the child. If creation fails after a successful release, the error
   says the parent grant was released and must be re-authorized.
5. Publishes a one-use child grant (`publishChildGrant`) bound to the child
   session id, the child destination, and the parent expiry (capped at 30
   minutes). A publish failure tears the child down and fails the dispatch.
6. On dispose, unpublishes the child grant.

The child's AppPilot then adopts the grant in `getTask`:

- Re-derives `rootId`/`attemptId`/`sessionId`/`environmentId` from the child.
- Narrows the human-approved parent scope with `narrowChildConsentRequest`: same
  app/executable/PID/start time, lifetime ≤ parent, `operations`/`data`/`origins`
  subsets, identical privacy map. Only the destination and the child identity may
  change; both are recorded in the approval envelope.
- Consumes the one-use binding and mints a local grant without a second human
  dialog.
- The child's AppPilot plan/scope approvals and one-use effect confirmations use
  the existing `orchestrator-child-ui` bridge (parent dialogs prefixed
  `[child 1/1]`).

A child workspace root that changes `environmentId` is acceptable:
`environmentId` identifies the Pi task cwd, not the target app. The target app
identity (`appId`/`executable`/`processId`/`processStartTime`) must still match
exactly, and a wider operation/data/origin set or a different privacy map is
refused.

## Registries and approval envelope

All three are process-global, versioned, structural mirrors. Workflow never
imports AppPilot; AppPilot never imports Workflow.

1. `Symbol.for("@dieulc/pi/live-role-ceiling/v1")` — one entry per live session;
   the workflow publishes `{mode, role, forcedRole, reviewerOwned}` read live per
   effect. Reload/rebind replaces a stale same-session entry. A malformed
   registry is never repaired; AppPilot fails closed.
2. `Symbol.for("@dieulc/pi/app-pilot-live-scope/v2")` — AppPilot publishes the
   human-approved scope (`task`/`environmentId`/`appId`/`executable`/`processId`/
   `processStartTime`/`data`/`origins`/`operations`/`capturePolicy`/`provider`/
   `model`, plus optional `connected`/`vision` and packaged `identityKind`/
   `packageFamily`/`applicationUserModelId`/`packagePublisher`/
   `packageIdentityDigest`), the expiry, and an async `release` that awaits the
   helper drain. The opaque grant handle is never published. It is unpublished
   by `retire()`, the `app_pilot_stop` tool, and `model_select`. A v1 reader that
   sees v2 fails closed and requires a re-handoff.
3. `Symbol.for("@dieulc/pi/app-pilot-child-grant/v2")` — the workflow publishes a
   one-use child grant: `parentScope`, child `destination`, `expiresAt`, and the
   approval envelope. TTL is capped at 30 minutes and never beyond the parent
   expiry.

Approval envelope:

```ts
type AppPilotChildApproval = {
  authority: "human" | "connected-session" | "host-policy";
  authorityId: string;
  issuedAt: number;
  expiresAt: number;
  reason: string;
  destinationChange: { from: { provider; model }; to: { provider; model } };
};
```

On this base human and versioned `connected-session` approvals are accepted;
`host-policy` remains refused with `HOST_POLICY_APPROVAL_UNSUPPORTED`. The same
v2 shape is used for the interactive planless flow: after `/app-pilot connect`,
`app_pilot_observe` → `app_pilot_input` binds the live grant and a one-use fresh
UIA view; no AppPilot sealed plan is required.

## Director port (documented, not implemented here)

The Director work lives on `feature/session-worktree`, not on this base. To port:

1. Add `"director"` to `WorkflowMode` (`workflow-mode.ts`) and to the ceiling's
   denial branch — on this base a `"director"` comparison would be TS2367.
2. Add `"director"` to the `appPilotPlanToolRefusal` condition so the Director
   parent cannot mutate AppPilot authority.
3. Pass a `ChildUiBridge` when the Director dispatches its Orchestrator child
   (the ordinary Orchestrator path already passes one).
4. Replace the human approver with a Director policy approver through the
   existing `approve` port, and publish `authority: "host-policy"`. AppPilot must
   then be version/config-gated to accept it; until that gate exists, the
   Director cannot silently widen authority.
5. Keep the child identity rebase and the subset narrowing unchanged; children
   are Build sessions and remain the only actors on the target app.

## CI

No AppPilot CI jobs were added. The workflow is a single `ubuntu-latest` /
`windows-latest` matrix whose `npm run verify` has no package filter; it now
names the four publishable packages explicitly so auto-discovery does not try the
Windows-only AppPilot package without its install. **That one-line YAML change is
unverified locally** (no GitHub Actions run here). Do not claim CI green.

## Verification evidence (this worktree)

- AppPilot `npm run typecheck`: exit 0.
- AppPilot `npm run test:unit`: 325 tests, 322 pass, 0 fail, 3 skipped
  (2 legacy-managed-reader skips + 1 pre-existing native skip).
- AppPilot `npm run test:native` against the copied bundle: 15 pass, 0 fail.
- Pre-integration baseline after the test re-anchor: 303 tests, 0 fail
  (300 pass, 3 skipped).
- Workflow `npm run typecheck`: exit 0.
- Workflow focused new tests: ceiling (18), plan gate (8), handoff (14),
  parent composition (6 including the path-sourced AppPilot case) — all pass.
- Root `npm test`: 225 pass.
- `npm run check:package-closure -- --packages app-pilot`: ok (34 modules / 75
  packed files / 37 test files).
- `npm run verify -- --packages app-pilot --source-only`: ok (328 packed files).
- Full workflow suite, native-distribution gate, and the workflow package gate
  are recorded in the final verification run below.

## Limitations

- Windows x64 only; no Desktop/Electron integration.
- Live desktop/provider acceptance was **not run** here: no helper was started
  against a real app, no real capture/input occurred. The manual recipe above is
  the acceptance path and must be reported NOT RUN until a human performs it.
- Capture requires a vision-capable active model; the child builder model must
  advertise image input or capture stays blocked.
- The native helper owns a desktop lease. The handoff releases and drains the
  parent first; a failed drain refuses the dispatch. Only one AppPilot owner acts
  at a time.
- The privacy map / capture policy is reused unchanged; window geometry drift
  fails closed.
- The registries are process-global and writable by any in-process extension.
  This is the same trust boundary as the existing ceiling; it is not isolation
  from malicious in-process code.
- The initial target grant remains human-typed; a friendlier "connect" UX is a
  follow-up, not part of this work.


## Final verification run (2026-12-09)

All commands were run from `C:/Users/Lenovo/Projects/pi-worktrees/app-pilot`.

| Gate | Command | Result |
| --- | --- | --- |
| AppPilot install | `npm --prefix agent/extensions/app-pilot ci` | exit 0 |
| AppPilot typecheck | `npm --prefix agent/extensions/app-pilot run typecheck` | exit 0 |
| AppPilot unit | `npm --prefix agent/extensions/app-pilot run test:unit` | **325 tests, 322 pass, 0 fail, 3 skipped** |
| AppPilot native | `APP_PILOT_HELPER_EXE=... npm --prefix agent/extensions/app-pilot run test:native` | **15 pass, 0 fail** |
| Workflow install | `npm --prefix agent/extensions/workflow ci` | exit 0 |
| Workflow typecheck | `npm --prefix agent/extensions/workflow run typecheck` | exit 0 |
| Workflow suite | `npm --prefix agent/extensions/workflow test` | **2377 tests, 2377 pass, 0 fail** |
| Root closure (AppPilot) | `npm run check:package-closure -- --packages app-pilot` | ok: 35 modules / 76 packed / 39 tests |
| AppPilot source pack | `npm run verify -- --packages app-pilot --source-only` | ok: 329 packed files |
| AppPilot native distribution | `npm run verify -- --packages app-pilot --native-distribution` | ok: 329 packed files |
| Workflow package gate | `npm run verify -- --packages workflow` | **exit 1 — pre-existing false positive (see below)** |
| Root tests | `npm test` | **225 pass, 0 fail** |
| Hygiene | `git diff --check` | exit 0 |

### Pre-existing workflow package-gate failure

`verify -- --packages workflow` exits 1 with:

```text
workflow @ 0.19.0 — FAIL (111 files packed)
  ✗ orchestrator-run.ts: import "a run this build cannot read" is not declared in dependencies
```

This is the naive `BARE_IMPORT_RE` scanner matching the word `import` in a code
comment, not an actual import. Evidence it pre-exists:

- `agent/extensions/workflow/orchestrator-run.ts` is unchanged from `HEAD`
  (`git diff HEAD --stat` is empty for it).
- The matched text is the HEAD comment line
  `Distinguish "no run" from "a run this build cannot read".`.
- The same `BARE_IMPORT_RE` is present in `HEAD:scripts/verify-packages.mjs:46`.

It is recorded here rather than masked or silently "fixed" (the scanner is
unrelated Workflow debt, outside this plan's scope).

### Scope audit

- Destination `git status --porcelain`: only the new AppPilot package, the new
  Workflow AppPilot modules/tests and `index.ts`/`package.json` edit, the root
  `scripts/`, `README.md`, `package.json`, `.gitignore`, the one CI line, and the
  new integration doc. The tree is **staged but not committed**.
- Source worktree status is still **218** entries and HEAD is still
  `5d5108cdf0b2b9d286fb257c38b613cdb0e47305`.
- No `agent/settings.json` / `agent/profiles.json` change; no tracked auth,
  session, or `native/artifacts` file (`git ls-files` count 0).
- No commit, push, tag, publish, or sign.

### Manual acceptance

**NOT RUN.** No live desktop/provider session was performed: no helper was
started against a real app, no capture/input occurred, and no live handoff was
confirmed. Use the recipe in "Standalone AppPilot" and "Orchestrator" above to
run it; a missing human, consent, vision model, or desktop means blocked/not-run,
not a pass.

### CI

The one-line matrix package-list exclusion in `.github/workflows/verify.yml` is
**unverified locally** (no GitHub Actions run). Do not claim CI green.

## Custody, connect/disconnect and input-surface repair (2026-12-11)

- `/connect` now gates on the journal's ack-filtered admission barrier and prints the exact
  `/app-pilot journal recover`, `journal abandon [latest|run/attempt]`, or
  `journal acknowledge <run> <attempt> <recordDigest> ACKNOWLEDGE UNKNOWN <run>/<attempt>` command. A pre-existing hold still
  requires the human's typed acknowledgement; only a fresh proved pre-effect failure is drained
  automatically. Recovery does not require beta mode, and an acknowledged attempt remains held
  forever as evidence: it is never replayed, and a fresh plan/grant is required. Recovery works
  while AppPilot is disabled; `apps repair` edits only the launch catalog and never clears custody.
- The connect undo manifest is now field-wise: `/disconnect` restores unchanged AppPilot settings,
  preserves user edits and the launch catalog, reports them, and closes the manifest.
  `disconnect --recover-orphan` is the explicit override when the manifest owner still appears
  live; malformed manifests never block a new connect.
- Packaged Notepad/Paint are discovered by name; a registered app-execution alias is resolved to
  its verified packaged identity instead of being refused, and the real classic
  `System32\notepad.exe` is not mislabelled as an alias. `/app-pilot apps repair <id>` refreshes a
  stale catalog entry in place.
- Input no longer reuses capture's full-window occlusion rule: keyboard input requires
  foreground/no owned modal; pointer points must hit the target. Capture stays strict.
- The connected session enforces its hard action cap; invalid sessions still fall back to
  per-action human consent, a convenience downgrade rather than a silent grant.

## End-to-end reliability follow-up (2026-12-12)

This pass fixes the remaining false failures in the connected workflow without weakening the
exact-target, masked-capture or journal invariants:

- Launch/attach: zero-window and probe-failure facts are separated; a handoff is detected before
  cleanup; packaged stop proofs treat an already-exited process as stopped; window resolution uses
  the exact packaged/classic identity predicate with a deterministic created-process tie-break.
- Identity: the probe reads the image path from the process handle, resolves a missing publisher
  with one cached family query, and refuses incomplete packaged facts by name. PID-mode windows use
  the inventory eligibility rules. `select_target` resolves through the catalog, and a connected
  session never opens the picker.
- Authority: `/connect` covers target and plan; a lost target grant is silently re-adopted inside
  the session; grant identity is part of the task binding; approvals expire and are checked by
  `gateEffect`; only uncertain native delivery fences; a model change suspends and resumes on the
  same manifest.
- Input: coordinate clicks, bounded automatic focus, retryable guardian arm expiry, truthful
  delivered-vs-verified semantics and a recoverable baseline conflict.
- Pixels still never enter AppPilot tool output. Grounding goes only to the guarded-vision
  destination, and the main model receives bounded text.
