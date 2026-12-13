# Changelog

## End-to-end reliability follow-up (2026-12-12)

- Launch truthfulness: a window-only probe separates "no window" from "probe failed"; a handoff to an existing instance is detected before cleanup on classic and packaged paths; packaged `proveStopped` is true when the process is already gone; packaged activation uncertainty is never reported as a proved no-create; classic start-ticks are retried.
- Attach truthfulness: the probe reads the image path from the process handle, resolves a missing publisher with one cached family query (new `TARGET_PACKAGE_IDENTITY_INCOMPLETE`), PID-mode windows share inventory eligibility (tool windows skipped, real per-monitor `dpiY`), `select_target` resolves through catalog identity (never the picker while connected), and connect refuses a classic entry that is really an execution alias.
- Session authority: a connected target is silently re-adopted after a runtime replacement; grant identity is part of the task binding; standing approvals expire and cannot outlive the target grant; `gateEffect` checks the live target; pre-effect failures no longer fence the grant; a model change suspends the session and `/app-pilot connect` resumes it on the same undo manifest.
- Input: coordinate clicks are accepted on a fresh complete view (nodeId preferred; password/offscreen nodes refused), the approved window is raised through one bounded host-minted focus before input, guardian arm expiry is retryable instead of permanently losing the binding, a sent input with changed state stays delivered, and a held-key baseline waits briefly then names the held codes.
- Observe returns up to 120 nodes within its text bound, and a truncated UIA view can still support coordinate actions.

## End-to-end workflow hardening (2026-12-11)

- Guardian baseline scans exactly `0x01..0xFE` through `InputBaseline`; `0xFF` is never treated as a held key, and `GuardianLedger.Observe` ignores out-of-domain hook codes (no conflict, no throw). Native policy tests cover the range, `0xFF`, a real held key and ledger bounds.
- The target probe now reports host-derived packaged identity (full name, family, AUMID, publisher) with one cached `PackageFamilyName`→publisher enumeration; incomplete package facts are refused.
- Packaged discovery is generic and returns `PackagedDiscoveryResult` (`candidates`, `truncated`, `rejected`, `timedOut`, `status`); call sites report caps, signature/publisher rejections and timeouts. A packaged variant hides the classic System32 forwarder.
- Classic launch checks for an already-running instance and returns `LAUNCH_HANDOFF_REQUIRES_ATTACH`/`LAUNCH_APP_RUNNING_NO_WINDOW`; post-create handoff detection is generalized and proved stopped. `LaunchCreateUncertain` carries `created-and-stopped` vs `created-cleanup-uncertain` across the port boundary.
- Connected-session tokens are re-registered after a runtime replacement; stale targets clear; `select_target` reports the real refusal code; `session_shutdown` silently disconnects and restores settings for every reason.
- Acknowledged journal attempts remain audit evidence (excluded from admission, visible in status, never replayed) and are reworded as informational.
- `PLAN_STEP_VIEW_SOURCE_MISSING` shows a corrected step example; bare `authorize`/`attach` give targeted guidance; `TARGET_NOT_APPROVED` is connected-aware.

## Recovery reachability and catalog repair (2026-12-11)

- Journal status/acknowledge/abandon now use a recovery-only handle that ignores `workflow.appPilot.enabled`/`mode`, omits qualification, and pins `betaUnqualifiedEffects:false`; disabled recovery status reports `effectsAllowed:false`.
- `/app-pilot connect` can recover custody before its self-enable write, and the live-owner refusal is shared with `journal recover`.
- Typed custody confirmations are whitespace-normalized with a bounded mismatch diagnostic.
- `/app-pilot apps repair` is explicit: no picker, ambiguous appIds are refused, and the notice states it is catalog-only and does not clear custody.

## Custody, connect/disconnect and input-surface repair (2026-12-11)

- A provably pre-effect helper startup failure now closes the captured client and drains its journal attempt; a no-client unproven spawn stays held. `blocked` terminal records use `delivery:"none"`; operation-stage failures stay `uncertain`.
- `/connect` gates on the ack-filtered admission barrier, not `custody`, and reports the exact `/app-pilot journal recover`/`journal acknowledge` command. The new `/journal recover` requires the typed phrase and never rewrites records.
- Connected-session minting maps classic and packaged identities; `packageFullName` is optional because the catalog carries family/AUMID/publisher/digest.
- `/disconnect` and `/connect` are durable: one field-wise restore preserves user edits/catalogs, closes the undo manifest, ignores malformed manifests, and supports `disconnect --recover-orphan` plus the owner-liveness check.
- The connected hard action cap is enforced (`SESSION_ACTION_CAP`).
- `apps add` discovers named packaged Notepad/Paint, refuses classic app-execution aliases with `LAUNCH_ALIAS_FORWARDER`, and labels packaged candidates without paths. The packaged port uses pure running/inspect parsers, a package-free `inspectProcess` for stop/proveStopped, and fails closed with `LAUNCH_PACKAGE_QUERY_FAILED`.
- Input and capture surfaces are split: keyboard input requires foreground/no owned modal; pointer points must hit the target. Capture keeps the strict unoccluded rule. The `app_pilot_input` catch reuses the proved startup ownership check.
- App identity: app-execution-alias detection now compares the actual WindowsApps path (so classic `System32\notepad.exe` is accepted), classic and packaged variants are offered separately, genuine aliases resolve to verified packaged entries, `/app-pilot apps repair` replaces a stale or duplicate logical app, launch resolution reports `LAUNCH_ENTRY_NEEDS_REPAIR`, and packaged process identity/classic handoff are corroborated without native protocol changes.
- Recovery no longer requires beta mode. `/app-pilot journal abandon [latest|run/attempt]` reuses the digest-bound acknowledgement, status separates blocking custody from acknowledged evidence, and the acknowledgement command always names the attempt's last record digest. The old attempt remains held forever as evidence and a fresh plan/grant is required.
- Verification: see `docs/verification-2026-12-11-app-pilot-custody-input-repair.md`.

## Live-action repair, planless AppPilot and packaged launch (2026-12-11)

- Added bounded helper-startup diagnostics (`startupCode`/`startupOwnership`/`retryable`), a separate 15 s startup deadline, and proved-close cleanup; pre-dispatch startup failures are non-fencing and retryable from a drained custody epoch.
- AppPilot input now works directly from the live grant after `/app-pilot connect`/observe (`PLAN_NOT_REQUIRED`); the one-use UIA view is authority-bound and consumed after dispatch. Bridge v2 publishes connected destination/authority and packaged identity; v1 readers fail closed.
- Added the native `discovery/probe` input frame (exact HWND/geometry/foreground, no pixels), focus containment by top-level HWND with `FOCUS_UNVERIFIED`, newline/tab mapping, Ctrl+N, and the full implemented action set. Type remains verified-only; observe/capture-only steps record `delivered` separately.
- Unimplemented plan actions (`navigate`/`submit`/`delete`/`download`) are refused at seal with `PLAN_ACTION_UNSUPPORTED`. Target identity is v2 (`win32-sha256` or domain-separated `pkg:v1`), packaged entries use launch catalog v2 and AUMID activation, and an existing packaged instance requires attach rather than restart/stop.
- Verification: root 243/243; AppPilot unit 415 pass/3 skip; runtime 60; native contract 7/7; installed-native smoke pass; journal-native 15/15 with the built host. Full observation fixture and live Notepad/Paint matrix remain operator-gated and **NOT RUN**.

## Computer-use reliability, read-only custody and verified native input (2026-12-10)

- Journal inspection is read-only (`inspect({readOnly:true})`): a missing root is reported without
  creating it, and read-only scans never delete settled markers or duplicate temp files. Win32
  admin access requires the packaged JournalHost and a live owner/DACL proof with its bounded
  `ACL_*` reason; the host now requires an explicit canonical `--root`.
- Acknowledgements are digest-bound schema-2 markers with a distinct filename; v1 markers remain
  evidence, and only the ordinary `JOURNAL_CUSTODY_HELD` entry is suppressed. `journal acknowledge`
  requires the exact record digest and routes through the existing runtime live-owner gate when a
  runtime exists, otherwise the read-only admin journal.
- Worker/guardian close requires an actual exit acknowledgement; custody publication is observed
  through a bounded settle with a JournalHost reaping deadline, rather than closing the journal on
  the bounded stop rejection.
- `--agent-dir`/`PI_CODING_AGENT_DIR` now resolve one effective profile forwarded to the Pi child;
  `computeBuildId` includes the JournalHost. Launch creation distinguishes a proved no-create
  failure and reports `EXITED_BEFORE_IDENTITY` for a created process that disappears.
- Non-pixel `observe` is approval-only, returns a surface-scoped `uia` view with opaque node ids
  and physical bounds, and UIA clicks require `nodeId` (`NODE_REQUIRED` for coordinate-only clicks).
  Capture/describe never mint an input view; capture requires a credentialed broker, and capture-only
  apps report `BLOCKED` rather than a claimed pass.
- Native input reports `verified`/`delivered-unverified`/`blocked`/`uncertain` truthfully, checks
  focus before SendInput, verifies exact text append, and verifies click points against the target.
- Tests cover read-only custody, v1/v2 acknowledgement, process exit, launch distinctions and input
  truthfulness; the disposable live matrix remains human-gated and NOT RUN without consent.

## Custody truthfulness, operator journal access and observe content (2026-12-10)

- `openAppPilotExecutionJournal` is the shared trusted-host constructor for the task runtime and
  the operator-only `/app-pilot journal` command. `journal`/`journal acknowledge` no longer need
  a live or fenced runtime; they resolve the same root/host/beta policy, refuse a live/starting
  in-process owner, and close the handle in `finally`.
- Acknowledgements are schema-2 reconciliation markers bound to the exact acknowledged record
  digest. Schema-1 markers and drifted digests remain evidence and never clear admission; a
  failed read-back reports `JOURNAL_PUBLICATION_FAILED` instead of a false success.
- Journal admission refusals keep their bounded code/stage across the lifecycle boundary. A
  pre-dispatch refusal is reported `blocked` with that code (not `CAPTURE_UNCERTAIN`), and a
  terminal/drain publication failure keeps custody `blocked` rather than claiming clean.
- `stop()` no longer rewrites a recorded effect outcome/cleanup with `stopped`/`pending`.
- `getTask` pins the approved grant/scope and rechecks it after `getRuntime`, the executable
  digest and config reads; a retired grant returns `TARGET_APPROVAL_STALE` instead of the observed
  `undefined.scope` crash. `app_pilot_observe` now uses the same failure fence as capture.
- The simple plan schema advertises only the sealed-plan action vocabulary; describe guidance is
  explicit. `app_pilot_observe` returns its bounded non-text structure in provider-facing content
  and settles its receipt.
- Inner `package-lock.json` root version aligned to `0.3.0-beta.1` (no dependency changes).
- Tests: registered-tool held-admission code/stage, operator journal without a runtime, schema-2
  digest binding/drift, lifecycle custody-publication failure. Live Notepad/VS Code/Paint and the
  packaged four-app matrix remain **NOT RUN** (human-consented operator required).

## Desktop interaction repair and non-pixel observe (2026-12-10)

- Refusals now carry one bounded, content-free `stage` (preflight, journal-admission,
  worker-spawn, handshake, guardian, grant-init, operation) in the existing details/logRefusal
  path. A failed capture fences the runtime/grant but preserves a read-only plan/step/receipt/
  refusal/cleanup snapshot for `app_pilot_report` instead of retiring the task.
- One clock contract: process lifetime and native frame times are .NET UTC ticks. The launch port
  now emits the same ticks as attach/the helper; the `Date.now()*10_000` target-identity epoch and
  the FILETIME frame-age decode are fixed; a fresh native frame passes the real TS input policy.
- Partial startup now reports typed ownership (`no-spawn`/`closed`/`unproven`), awaits the
  bounded drain before surfacing the failure, and releases journal custody only on proved
  no-spawn/closed startup. An unproved spawn keeps the attempt held.
- `app_pilot_propose` derives the host canonical disclosure action for capture/observe; a
  model-supplied value is checked, never trusted. The pending one-use confirmation binds the
  concrete operation, so an observe approval cannot authorize capture.
- `app_pilot_observe` is now a separate non-pixel tool over the existing guardian-bound signed
  discovery path. It returns bounded non-text UIA structure (control type, depth, in-scope bounds,
  focus/password/offscreen) and never names/titles/values. Attach/select and `nextActionFor` no
  longer require a vision broker; capture and describe keep their separate gates.
- Launch reports zero/ambiguous/invalid/unprobed windows distinctly and uses real OS session ids
  instead of the `SESSIONNAME` environment string.
- Tests: registered-tool staged failures, held custody, clock vectors, operation-bound approval,
  broker-off attach/observe with signed discovery, projector leak checks, launch window
  distinctions. Live Notepad/VS Code/Paint and native guardian fixtures: **NOT RUN**
  (human-consented; no interactive desktop was used).

## Launch, app-directed attach and truthful beta journal (2026-12-10)

- Added `app_pilot_launch`: one saved catalog entry, no shell, unique window, one post-binding
  confirmation carrying the full grant prompt plus the launch entry/path/SHA-256/signature. The
  target grant is minted through `authority.adoptConfirmedGrant` with a receipt-bound human
  envelope; the minted handle is registered on the runtime.
- Added `app_pilot_select_target({app})` with bounded aliases and no picker for a unique match;
  unknown/ambiguous apps refuse; the single-instance fallback is app-directed selection.
- Added `/app-pilot apps [add|list|remove|undo]` for the human-owned global catalog: Notepad, Paint
  and VS Code plus a bounded manual path; exact entry shape, SHA-256/Authenticode, atomic settings
  write and catalog-only undo.
- `app_pilot_plan` accepts the simple goal/steps shape and hydrates the host target/digest/
  destination/ceilings; the full contract still validates.
- Beta journal status reports non-durable instead of a hard blocker when the packaged Win32 host
  and persistence primitives are present; the owner ACL is proved at first admission.
- Deterministic tests cover the launch/post-binding confirmation, app-directed selection, the
  simple plan, the catalog command and the truthful beta journal. Live Notepad/VS Code/Paint:
  **NOT RUN** (human-consented).

## Status preflight tells the truth (2026-12-10)

- `app_pilot_status`/`app_pilot_report` build only a passive runtime when none exists (no grant,
  helper or desktop access) and report the real backend/assets/journal; a read-only call never runs
  the extension `retire()`, so an existing grant, sealed plan and attach selection survive a drifted
  session snapshot.
- `nextActionFor` orders configuration (enabled -> beta -> vision) -> session surface (interactive
  terminal) -> backend -> target, and `app_pilot_status`/`app_pilot_select_target` carry the
  attach-only guidance.
- `APP_PILOT_CAPABILITIES` no longer claims `not-implemented` for implemented surfaces (including
  `desktop.status`); contract version stays 2.
- Tests: status with and without a journal, the picker next action, drifted grant/plan preservation,
  `hasUI:false` ordering, no-ctx infallibility and the package capability assertions.
- Live Notepad/VS Code re-check: **NOT RUN** (human-consented).

## Target identity and window selection (2026-12-10)

- Inventory is eligible-window based and lenient: visible, titled, top-level, non-minimised,
  non-cloaked, positive bounds and a 48..960 DPI; invalid/elevated/unreadable records are skipped
  (`boundedInventoryCandidates`, `NO_ELIGIBLE_TARGETS`) and more than 64 eligible candidates
  truncate deterministically in probe order. The strict PID parser is unchanged.
- Exact-HWND resolution (`windowHandle` in `resolveTargetIdentity`; `TARGET_WINDOW_HANDLE_INVALID`,
  `TARGET_WINDOW_MISSING`, `TARGET_MULTIPLE_WINDOWS`) and native target-set parity
  (`EnumerateProcess` eligibility, `ResolveExactProcess` handle, `EnsureTargetSet` exact handle,
  owned/modal-only competing windows, discovery grants carry the approved handle and still cannot
  capture pixels).
- The signed wire `app` is the native canonical id derived from the approved executable (full path
  uppercase, or `PACKAGE:<AUMID>`); an unverifiable identity fails closed with
  `WIN32_EXECUTABLE_IDENTITY_UNVERIFIABLE`. `appId` stays the human-readable basename.
- Chrome-less windows use a bounded title-strip fallback with a verbatim one-use disclosure; the
  same gate covers `/app-pilot attach` as well as the picker. Framed windows keep one prompt.
- `app_pilot_status` reports a real `nextAction`; `app_pilot_select_target` builds only the passive
  runtime (no grant, no helper, no desktop access).
- Live Notepad/VS Code matrix: **NOT RUN** (human-consented; see README). The deferred list is
  per-window WGC capture, host-side UIA surface selection, conditional packaged identity and
  visual/pixel-diff postconditions.

## Local beta usability pass (2026-12-10)

One launcher for a real terminal; no PID hunting, JSON, or test matrix.

- `scripts/app-pilot-launch.mjs` loads this worktree's AppPilot in the normal Pi profile with the
  tool surface pinned to `app_pilot_*` (no shell/file/browser/MCP fallback), a neutral cwd, a
  verified native build ID, and one plain-language readiness error at a time.
- `scripts/app-pilot-profile-setup.mjs` previews/applies/undoes only `workflow.appPilot`
  (schema 4, beta, bounded session approval, optional pinned vision broker) with an exact
  preimage manifest; it refuses project overrides and the legacy managed-child lane.
- `app_pilot_select_target` opens a host-owned picker: the model cannot name a PID, title or
  region. Only the verified window's content area is approved; the rest of the window and UIA
  protected regions stay masked, and a full-window surface is refused.
- Input scene identity is one canonical raw-pixel digest on both sides (redacted PNGs are never
  compared to raw captures), with a separate bounded model-view authorization age and the
  unchanged 5s native frame TTL. A bounded 10s foreground hand-off retries discovery without
  stealing focus.
- The host derives the canonical one-use exact action from concrete input arguments; the model
  no longer has to compute a SHA-256. The broker rechecks the view-bound privacy map immediately
  before provider use.
- Postcondition recording is gated on an actual delivered effect, and refusals/verification are
  reported in plain language.
- **Not run here:** the human-consented Notepad and VS Code click-and-type walkthrough. Unit,
  native and packaging checks passed; live acceptance is still outstanding and the beta remains
  non-durable.

## 0.3.0-beta.1 — local beta (non-durable)

Beta posture only. This build does not claim crash durability or production readiness, and no VM
hard-cut qualification or live desktop acceptance has been run.

- Explicit beta contract: config schema 4 `mode: "off" | "beta"`, `approval: "session" | "per-action"`,
  bounded `beta.sessionMinutes`/`beta.sessionActions` (a window over `maxActionsPerSession`); global-only,
  v3 migration leaves mode off.
- Beta journal narrows only the external qualification record; the packaged win32 journal host with live
  `writeThrough`/`noReplace`/`lockFilePersistent`/`ownerAclVerified` and every effect check stay required.
  Receipts remain `durable:false`/`qualified:false`; custody acknowledgment keeps the old attempt held.
- Session approval auto-confirms only per-effect sensitive exact-action prompts, bounded by
  session/binding/scope/target/route/plan step/expiry/cap; scope, plan, revision and broker disclosure
  still require fresh human decisions.
- Broker-backed attach/capture for text-only main models; broker disclosure consumption is persisted per
  runtime so one capture cannot be sent twice.
- Live client-area/UIA capture fidelity gate (`CAPTURE_FIDELITY_UNPROVEN`, `UIA_CONTENT_UNVERIFIED`) and a
  human-only `scripts/app-pilot-capture-fidelity.mjs` aggregate diagnostic; no stored attestation or
  class-name bypass.
- Host-owned postconditions: model postconditions are removed; a step completes only on a host UIA
  read-back bound to the exact receipt/step.
- Beta status/refusal diagnostics, README beta limits, and the unchanged production qualification doc.
- Deferred: `.github` Windows CI, publication/tagging, VM qualification, live beta matrix.

## Unreleased — standalone AppPilot delivery (row 14)

- Added `standalone-task.ts`: the shared, Workflow-independent plan/task service. A sealed plan is a
  proposal only; target/scope, plan, revision and exact one-use input/disclosure approvals are
  human-confirmed through the shared `AppPilotApprovalAuthority`. Effects are checked against the
  active step's effect/action/time ceilings and never dispatched by the service. `stop()` revokes
  immediately; `cancel()` is terminal; uncertain outcomes record cooldown and cleanup uncertainty.
- `index.ts` now registers `app_pilot_plan`, `app_pilot_propose`, `app_pilot_step`,
  `app_pilot_report` and `app_pilot_stop` over that service, with zero grants at registration. The
  exact shared `APP_PILOT_MODEL_GUIDANCE` is applied as model-facing tool guidelines; Workflow's
  bridge reads the same block from this module namespace and now advertises the same tool surface.
- Active plans gate the existing low-level observe/capture/input path: an effect outside the active
  step is refused before any native dispatch. Without a plan the established human-grant path
  remains explicit and separately guarded; there is no authority-field or observation backdoor.
- Passive `status`/`report` diagnostics expose platform, assets, route, approval, cooldown and
  uncertain-cleanup state as actionable lines without starting a helper or prompting.
- Added `tests/standalone-task.test.ts` covering the passive factory, plan/propose/step/report,
  approval/denial/cancel/stop, revision re-approval, hostile ERP text and out-of-scope effects with
  no dispatch, the guarded legacy path, diagnostics and the provider route boundary.

## Unreleased — production evidence and screenshot boundaries (row 13)

- Added `privacy-map.ts`: one fresh, human-approved, view-bound map joins the native UIA
  protected rectangles with the human app-specific regions. Missing, stale, incomplete or unknown
  coverage, an expired/over-long approval, geometry/DPI mismatch, an out-of-frame region or mask
  drift fails closed before storage, and the exact map/geometry/regions are rechecked again before
  provider use. Captured text, labels, pixels and routing fields are refused as map authority.
- **Removed the legacy owned-image tool-output path.** `app_pilot_capture`/`app_pilot_observe` and
  `app_pilot_evidence` now return bounded metadata only; they never emit an image block, so SDK
  history, hooks, nested dispatchers and warm/forked sessions cannot forward owned pixels. The
  retained provenance record is hash-only. Owned pixels can reach a model only through the
  separately authorized guarded vision route at its final permitted HTTP write.
- Wired the two independent production gates through the hosted runtime: request authority before
  the socket and again synchronously before the write, and separate capture disclosure at that
  write. A media-only denial keeps independently permitted unrelated content; a stale request opens
  no socket and writes nothing. Hosted admission is now bounded by the privacy-map approval
  lifetime.
- Added explicit retention/erasure facts (`APP_PILOT_RETENTION_LIMITS`) and a crash-orphan scavenger
  (`scavengeOwnedEvidenceOrphans`). It removes only exact owned files in a fully expired
  `app-pilot-evidence-*` root, requires an external Windows ACL attestation, and refuses active,
  tampered, foreign-content or unverifiable roots. No secure-erasure or arbitrary mask-coverage
  claim is made; already-sent bytes, renderer/session/transcript/spill/export and provider copies
  remain outside AppPilot custody.
- Added focused tests: `privacy-map.test.ts` (map creation/refusals/recheck/authority smuggling),
  retention and scavenger cases in `evidence-store.test.ts`, and
  `hosted-evidence-boundary.test.ts` (pre-admission, socket/body/media separation, media-only
  revocation, stop/account/branch drift, hostile destination, one-use media). Existing runtime and
  SDK replay tests now assert the metadata-only boundary while retaining revoke/reload/fork/
  navigation/compaction replay defence.

## Unreleased — readiness, role gates, and retention boundaries (local build only)

- **Publication/delivery status: unpublished, with a real local pin.** No version here is on npm and
  no tag/publish/push was performed. Pi Desktop's `resources/app-pilot.lock.json` is now `pinned`
  for `0.2.0` (251 native files, `sdk` `10.0.404`, tarball
  `resources/app-pilot/tarballs/dieulc-app-pilot-0.2.0.tgz`, sha512
  `sha512-Xe1cqf1lsxoai7fmmz3pYVsLjgx9DtHujURrEZmqqU4uF8AESSeiWPWG01GtEWWYj3/54NxLtI2NGXl0t1U6Xg==`),
  and the Desktop-side `app-pilot:stage`, `app-pilot:verify` and `app-pilot:package:verify` pass
  against it. Staged/packaged acceptance itself was not run.
- **Native pin aligned to the installed SDK and a local bundle built.** The pin moved from 10.0.100 to
  .NET SDK **10.0.404** (`global.json` roll-forward disabled, `native-build.ts` version equality check,
  asset manifest/build-metadata `sdk` value, `scripts/verify-packages.mjs` contract, tests, and CI).
  Rationale is bounded: the CI image and this machine both carry one .NET 10 SDK, no second SDK may be
  downloaded, and the helper targets `net10.0-windows` on the same .NET 10 runtime (10.0.15); the exact
  string stays pinned and equality-checked rather than ranged. The helper project also needed two
  source fixes to compile and speak the v1 protocol: the `InternalsVisibleTo` item moved into an
  `ItemGroup` with an explicit `System.IO` implicit using (the WindowsDesktop SDK omits it), the
  `AppIdentity` construction passes its required package-family argument, and helper responses are
  serialized with a camelCase naming policy so the client's envelope contract matches.
- **Native: built and smoke-tested locally, still unpublished.** `npm run build:native` produced
  `native/artifacts/win-x64` (`AppPilot.Helper.exe` plus a 251-asset self-contained runtime closure,
  `app-pilot-native-assets.json`, `app-pilot-build-metadata.json`, manifest `sdk` = `10.0.404`),
  `npm run test:native` passed 15/15 with `APP_PILOT_HELPER_EXE` (14/15 otherwise, the lifecycle case
  skipped), the full suite passed 119 tests (118 pass, 1 skipped), `npm pack --pack-destination dist`
  wrote `dist/dieulc-app-pilot-0.2.0.tgz` (301 files, **69,300,314 bytes**, sha256
  `0c183bbc8bc3f4de63fff739a580d5d37d384d1d3bff6d6d5827775b39df6551`), and `verify:native-package`
  passed. The packed
  helper passed the isolated-`PATH` installed smoke (zero-grant handshake/status and owner shutdown)
  with no .NET SDK or runtime required. No tag, publish, push, or registry upload happened.
- **Desktop-side consumption is now real (cited, not re-run here).** With the tarball pin above,
  the Desktop repository reports helper lifecycle **5/5** (including no-.NET-runtime startup and
  host-death cleanup), full `npm test` **532/532 files / 7,340 passed / 5 named skips / 0 failed**,
  and a green typecheck. That is Desktop evidence, not a W-side execution and not staged
  acceptance; no Pi Desktop file was edited for this record.
- **Live desktop still not run.** The opt-in fixture suites (`test:observation:native`,
  `test:input-crash:native`) remain unexecuted: no approved interactive desktop/consent was provided.
- **Live desktop: not run.** No interactive desktop, human consent receipt, consented browser
  profile or real app was used; no scan, capture, input or provider disclosure occurred. Live
  acceptance remains blocked rather than passed.
- Added the versioned, Workflow-independent **role-ceiling** integration surface consumed by
  Workflow's direct/nested/aggregate/deferred/dynamic action gates; a scoped app grant never
  overrides a role denial, and both extension load orders plus AppPilot-without-Workflow are
  covered by deterministic tests.
- Documented the three lifetimes explicitly: AppPilot-owned redacted **evidence** (opaque IDs,
  7-day / 500-MiB / 500-record / 8-MiB defaults, best-effort cleanup) versus host **display** versus
  the separately retained **SDK JSONL / host transcript / exports / provider copies**. Revoke
  suppresses future replay and cleans owned files; it never retracts prior provider disclosure.
- Documented the helper lifecycle in one place for operators: lazy packaged-path launch, foreground
  target checks, per-user/per-session OS lease, tray indicator, global `Ctrl+Alt+Pause` stop
  independent of Pi/LLM focus, physical-input takeover pause, ledger-bounded key release, and
  honest uncertain/manual recovery.
- Cross-role reference and the executed-command readiness matrix:
  `docs/director-roles-operations-privacy.md` and `docs/director-final-readiness.md`.

## 0.1.0

- Added the dormant AppPilot protocol v1 bounded-stdio client and closed native operation envelope.
- Added AppPilot.Helper .NET 10 source, SDK pin (10.0.100), and self-contained win-x64 `build:native` target.
- Added deterministic protocol/client/build-error and cross-platform observation/geometry contract tests.
- Added internal Windows observation and input components behind closed authorization interfaces. Input covers approved focus, pointer/click/double/right-click, drag, scroll, Unicode text, restricted chords, waits, close requests, and detach; the protocol remains deny-by-default and does not dispatch either capability.
- Extended the dedicated WinForms fixture and native test sources with actual pointer/keyboard effects and injected stale-frame, geometry, focus, unsupported-desktop, invalid-gesture, and partial-delivery cases. Added opt-in `npm run test:input-crash:native`: it builds the helper/fixture/test runner, launches only a disposable fixture app, forwards real tagged keyboard and mouse-down events from blocked worker processes, kills those workers, and requires the independent production guardian to release ledger-observed holds with a clean zero-held acknowledgement. A third live case closes the owner pipe during a modifier hold and verifies the fixture receives the guardian's actual key-up before stopping the blocked worker. Requires Windows x64, .NET SDK 10.0.100, foreground interactive desktop, and explicit `APP_PILOT_LIVE_UI_CONSENT=1`. Native fixture tests have not run here; the missing SDK blocks compilation/execution.
- Packaged fixture/test sources and added `test:observation:native`; no helper binary is bundled.

## 0.3.0

- Added an OS-enforced `Local\\` desktop mutex scoped to current Windows user SID and interactive session; live contention rejects without killing peers, and abandoned ownership is subject to fresh clean-input validation.
- Connected production helper guardian binding to the authenticated input dispatcher. Guardian readiness now requires process/session/input-desktop validation, low-level keyboard/mouse hooks, a visible non-foreground tray indicator, and globally registered `Ctrl+Alt+Pause` emergency stop; failures refuse READY.
- Added independent idle heartbeat, takeover/foreign-injection detection, lock/disconnect/desktop monitoring, prompt stop propagation, bounded tagged key/button cleanup, owner lease release, and uncertain/manual-recovery outcomes. Physical user input is never swallowed; only currently verified tagged own injection is ignored.
- Added deterministic owner-loss/heartbeat and ledger classification tests plus opt-in native mutex contention/abandonment, global-stop, and crash/resource fixture source. No Windows native build or live desktop fixture was run; the pinned SDK is unavailable.
- Public AppPilot tools remain status-only and import/status/authorization do not register hooks or start a helper. Added the ownership helper/test sources to package closure and documented operation/stop semantics.

## 0.2.0

- Added an explicit, in-memory human-confirmed consent authority with opaque object capabilities, narrow app/process/task/environment/data/origin/action/provider/model scope, expiry, revocation, and separate exact-action approval for sensitive operations.
- Added a versioned live role-ceiling callback and provider/helper gate seams with revalidation across awaited preparation and action chunks; safe-control categories remain distinct from capture/disclosure and native action.
- Added deterministic forgery, identity/origin/model drift, expiration/revoke/race, noninteractive denial, supervisor/shell escape, sensitive action, scope narrowing, and role-denial tests; strengthened native input source to recheck authorization immediately before delivery and after completion.
- Consent remains opt-in host integration only: the extension factory creates no grants, no model-facing authorization tool exists, and the native dispatcher/helper grant binding is deliberately still closed. Native source changes are uncompiled in this environment.
- Updated package metadata to 0.2.0.

## Unreleased — native distribution (row 10)

- Added pinned .NET SDK 10.0.100 Windows x64 self-contained deterministic publish, managed output cleanup, complete non-single-file runtime closure, native source/license notices, protocol/build metadata, and raw-buffer SHA-256 manifest generation.
- Added strict package-owned asset resolver and per-worker/per-guardian launch validation for trusted path, exact closure, manifest/schema/protocol/platform/metadata, raw-byte size/hash, and bounded PE32+ AMD64 headers. Fake native transports remain explicit test-only injection.
- Added `test:unit`, expanded `test:native`, opt-in `test:live`, safe no-.NET installed-helper smoke harness, and native distribution closure/tamper gates. Source-only package checks explicitly are not native release proof; strict distribution verification refuses absent real artifacts.
- No helper was built or packaged here; SDK 10.0.100 and the production helper artifact are unavailable. Installed no-runtime operation remains intent, not execution proof.

## Unreleased — evidence/privacy (row 9)

- Added run/task/session-scoped private evidence storage with immutable opaque capture/action IDs, frame/geometry correlation, hash-checked atomic manifests, bounded byte lookup, 7-day/500-MiB/500-item/8-MiB limits, and best-effort expiry/revoke/stop/disposal cleanup. No thumbnails or original-image files are created.
- Added a strict bounded PNG sanitizer for native-produced non-interlaced 8-bit RGB/RGBA: CRC/framing/dimension/inflate validation, ancillary metadata stripping, in-memory opaque masking of helper-observed UIA password rectangles, and fail-closed required-map/geometry/DPI/codec handling. Managed evidence, provenance/hash and provider images use sanitized pixels; authorized surrounding pixels remain useful.
- Bumped disclosure terms to `app-pilot-evidence-privacy-v3`; fresh human confirmation explains required masks, allowed remaining pixels, limits of automatic secret discovery, local retention/caps, independently retained SDK JSONL/host transcript/exports/provider copies, replay suppression, and that deletion cannot retract previous disclosure.
- Added scoped `app_pilot_evidence` byte lookup by opaque ID, hash/action/frame correlation, bounded whitelisted action logs, adapter-safe parent references, and a regression proving Workflow's existing parent summary copies text only—not image or tool-result media.
- Added portable selective-pixel positive/negative tests and real SDK registered capture→sanitized image/hash→provider delivery→revoke cleanup/replay suppression checks; evidence files are removed while sanitized image bytes may remain in SDK JSONL. Updated native fixture source to assert capture-bound password rectangles and geometry (source-only until pinned SDK is available).

All notable changes to AppPilot are documented here.

## [0.1.0] - 2026-11-28

- Scaffold independent `@dieulc/app-pilot` package and `/app-pilot` status entry.
- Define versioned capability, task, authority-boundary, tool-request, and result contracts.
- Register only a status tool; the internal observation component is not exposed. Capture/control/grants/evidence remain unavailable through the public provider.
- Establish zero initial authority and dormant factory behavior.
