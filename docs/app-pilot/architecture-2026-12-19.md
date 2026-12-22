# AppPilot architecture and implementation — 19 December 2026

> **Current primary product (zero-setup local Windows, M1–M7): see Section 0 below.** Sections 1–4 record the earlier worker-first architecture from the same day and remain as optional/advanced/historical context. The isolated worker, route-qualification manifest and worker-environment registry are **not required for normal use** and are ignored by the default local path.

## 0. Zero-setup local Windows architecture and behavior contract (current)

AppPilot runs in a normal Windows x64 Pi Terminal profile with **zero setup**: no settings file, qualification manifest, worker environment, channel key, per-app adapter or environment flag is required. Config schema 5 defaults to `enabled: true` and `mode: "local"`; `mode: "off"` or `enabled: false` in global settings is the single user-facing disable. Mode/approval/beta/vision/catalog fields are global-only; versions 1–4 migrate as documented in `config.ts` and the README. Stale `<agentDir>/runtime/app-pilot/route-qualification.json` and `worker-environments.json` files are never read by the default local path and cannot unlock or conflict with it.

### Two local execution modes

1. **Background UIA (default).** Target-addressed through the verified packaged helper's semantic worker (`local-protocol.ts`, `local-uia-backend.ts`, `SemanticWorker.cs`, `ReservationExclusion.cs`, `local-route-mapping.ts`, `execution-route.ts`):
   - bounded semantic `observe` (opaque node IDs, role/control type, bounded untrusted labels, states, bounds, editable/read-only, supported patterns, modal presence, scene revision, paging/truncation);
   - literal `setText` on a confirmed-empty unique editor with full-value read-back;
   - node-addressed `invoke`, `toggle`, `select`, `expand`, `collapse`, `setValue` and semantic `scroll` through UIA patterns only, bound to a fresh view, scene revision and target identity;
   - provider-preserving target reservation/exclusion and serialized one-acting-operation custody with lease/generation fencing;
   - no foreground focus, hooks, `SendInput`, pointer injection, global screenshots or clipboard. The operator can keep typing and working in other applications while AppPilot acts on the target.
   - Refuses stale scenes/targets, duplicate/ambiguous labels, password/read-only nodes, modal/hung providers, truncated read-back, unsupported patterns and runtime identity changes with zero mutation or replay.

2. **Foreground takeover (explicit approval required).** For physical typing/shortcuts (`type`/`chord`), pointer actions (`move`/`click`/`doubleClick`/`rightClick`/`drag`/`scroll`), focus/lifecycle and canvas/visual actions, `foreground-lease.ts` and the verified native driver (`WindowObservation.cs`, `NativeInput.cs`, `InputGuardianHost.cs`, `AuthenticatedInputDispatcher.cs`) use the real Windows foreground input desktop. Before the first effect the host shows a normal Pi confirmation that discloses the target app/window, that AppPilot will use the real foreground keyboard/mouse for this scope, the approximate duration and action budget, the visible busy/tray indicator, the operator-exclusivity warning and all Stop channels (`app_pilot_stop`, `/app-pilot stop`, `Ctrl+Alt+Pause`). Declining refuses with zero focus/keyboard/pointer input. The lease is task-scoped, expires, is revalidated after every await and immediately before dispatch, and consumes budget per action. Every click/point/text action binds a fresh model-seen observe/capture view, exact frame/scene/mask/DPI and target identity; stale geometry, overlays, modals or substitution refuse.

### Windows single-input-desktop limitation and ChatGPT Computer Use comparison

Windows has one physical keyboard/mouse input desktop per interactive session. Background UIA is the only concurrent path: while a background semantic action runs, the operator keeps full keyboard/mouse control elsewhere. During an approved foreground takeover, AppPilot owns that input desktop for the bounded interval; the operator cannot use keyboard/mouse normally until release, Stop or completion. There is **no true simultaneous physical input by operator and agent** on arbitrary apps and no separate computer/VM unless an operator separately opts into the optional advanced worker path.

This matches the practical behavior of ChatGPT Computer Use on a local Windows desktop: computer-use actions take the active foreground input and interrupt normal operator input during the action interval. AppPilot's product differences are the explicit human foreground disclosure/budget, independent Stop, background UIA default for semantic surfaces, target/fresh-view binding, protected-region masking/evidence, no-replay uncertainty handling and honest refusal for unsupported/elevated/protected surfaces. **No paired live comparison trial has been run**, so this document makes no unverified Computer Use parity claim.

### Foreground interrupt, Stop and recovery semantics

- The foreground guardian watches for physical operator keyboard/pointer or foreign injected events. On operator input it stops, releases only ledger-proven owned held keys/buttons, fences the runtime, records the first cause and reports one terminal result rather than mixing input streams.
- `app_pilot_stop` (and `/app-pilot stop`) revokes plan/target/foreground authority, cancels/drains work, requests verified cleanup and never takes a confirmation prompt. `Ctrl+Alt+Pause` is the native emergency stop independent of Pi/LLM focus. Stop does not close an app unless closing was an approved planned action.
- Cancel, timeout, model/provider switch, grant expiry/revoke, helper crash, `/reload`, second Pi process competing for reservation and late callbacks all fence synchronously; uncertain delivery is reported uncertain and is never retried or replayed. Cleanup uncertainty blocks subsequent automation until reconciled.
- A plan/sealed step is optional for simple direct tasks; the normal human target/scope grant and foreground lease (when needed) and exact one-use sensitive confirmations remain the sole effect-authority gate. Proposal/observation text never grants authority.

### Launch, vision, privacy and evidence

- `app_pilot_launch` auto-resolves an installed app from verified installed identity trust anchors (packaged identity/publisher and named Win32 candidates with signature/publisher/path identity checks), refuses ambiguous or untrusted matches and binds the created app's unique visible window; `app_pilot_select_target` binds an already-open window. The model supplies only the app name, never a pid/path/title/signer/digest/coordinates. Manual launch-catalog repair remains optional legacy tooling only.
- `app_pilot_capture` captures the exact approved target window through the verified helper, masks helper-observed password/protected UIA rectangles plus approved regions, stores only redacted evidence with hash-only provenance, and returns an opaque visual `viewId` bound to frame/scene/mask/DPI/target. Raw or masked pixels never enter tool output, JSONL history, hooks or logs. `app_pilot_describe` makes a pinned out-of-band guarded-vision HTTPS request (bounded layout text only) using the active image-capable Pi model automatically; an optional configured vision destination is advanced-only. Text-only active models keep semantic UIA operation and refuse visual-only requests with an explicit capability code. Protected content, blank/occluded/unverifiable capture and unverifiable masks refuse.
- Evidence is run-scoped redacted metadata/bytes with retention/caps, opaque IDs, scoped lookup and best-effort cleanup of owned files; it is not secure erasure and does not retract copies already disclosed to a provider. `app_pilot_evidence` returns metadata only.
- Elevated/UAC/secure-desktop/DRM/protected surfaces, unsupported UIA controls, ambiguous targets and missing/tampered native assets refuse honestly with zero effect.

### Packaging and verification

The verified self-contained win-x64 bundle (pinned .NET SDK 10.0.405, helper + JournalHost, schema 3, protocol 2) is shipped in `native/artifacts/win-x64` and verified by manifest/hash/PE checks. `hosted-payload.cjs` and the thin `protected-host.cjs` closure are generated from registered sources and checked against them. See [implementation-evidence-2026-12-19.md](implementation-evidence-2026-12-19.md) for exact commands/results and [local-app-capability-table.md](local-app-capability-table.md) for limitations.

## 1. Three execution roles (historical worker-first architecture; optional/advanced)

> **Historical/optional (superseded for normal use).** The worker-first description in this section is retained for provenance. The default product path is Section 0; the isolated worker, `worker-environments.json` registry and qualification manifests are optional advanced/legacy paths.

This document records the revised implementation of the architecture requested by
[windows-computer-use-review.md](windows-computer-use-review.md), which supersedes
earlier architectural priorities where they conflict. Earlier safety, recovery and
evidence machinery remains in place; the execution architecture now separates the
host controller, isolated interactive worker, and optional safe local background
route.

### A. Host controller (Pi Terminal / LLM / tools)

Lives in the Pi extension (`agent/extensions/app-pilot/index.ts`) and the
platform-neutral runtime (`runtime.ts`, `contracts.ts`, `consent.ts`,
`standalone-task.ts`, `execution-journal.ts`, `target-reservation.ts`).

- Owns natural-language entry through the registered Pi tools, planning and
  orchestration, human grants/approvals, target/environment selection, progress
  reporting, emergency Stop (`app_pilot_stop` / `/app-pilot stop`), and evidence.
- Owns the closed `ExecutionRouteAuthority` decision for one requested action:
  place (`existing-local` or `approved-worker`), operation, semantics, target,
  environment and runtime generation. The runtime no longer discards a requested
  worker place; an approved-worker request is decided by the worker authority and
  never silently reinterpreted as a local action.
- Diagnostics distinguish the earliest actually refused call (`firstCause`) from
  the first unavailable operation in the static action list (`firstUnavailable`).
  A route denial lists `missing: ["qualifiedSupportEntry"]` when the actual host
  facts are present but no qualified support entry exists, instead of claiming
  every support-key field is missing. `app_pilot_select_target` returns
  `grantedOperations` (permission), `executableOperations` (route-qualified),
  `route`, `readiness` and `next` separately; defaults are never advertised as
  executable.
- Registers the isolated worker environment registry and production worker
  session controller (`worker-environment.ts`, `worker-session.ts`). The launch
  tool shows a human disclosure for the worker app/environment and only then
  creates the pinned worker session. Observe/capture/input tools dispatch to the
  active worker session when one exists; otherwise they keep the existing local
  target-addressed semantic path or refuse honestly.
- Stop tears down any active worker session (cancel + release + close) alongside
  the local runtime/task cleanup and reports worker cleanup uncertainty separately.

### B. Isolated execution worker (historical/optional advanced backend, not required for zero-setup use)

- **Guest worker**: `native/AppPilot.Helper/GuestWorker.cs` (`--guest-worker`)
  runs in an operator-provisioned separate interactive Windows environment. It has
  its own keyboard, pointer, focus, clipboard and desktop; no operator forwarding
  is part of AppPilot. It implements:
  - authenticated closed framed protocol (`worker-transport.ts` compatible HMAC,
    sequence/replay validation, closed payload schema);
  - operator catalog launch and attach (`APP_PILOT_GUEST_CATALOG`), real process
    identity, target window lifetime;
  - UIA observation returning bounded semantic nodes (role, name, bounds, enabled,
    focused, editable, password, offscreen) plus the unique editor state;
  - bounded authenticated PNG capture frames (own reply frame budget, wall-time
    bounded, output resized to <= 360 KB/base64 budget). The guest capture path
    uses the verified helper capture where its assumptions hold and falls back to
    direct PrintWindow for visual-only surfaces/canvas windows with a painted-pixel
    check, never capturing another window;
  - exhaustive real `act` operations: `set-empty-text`, `type`, `key`, `chord`,
    `keys`, `click`, `doubleClick`, `rightClick`, `drag`, `scroll`, `move`,
    `focus`, `wait`; real `SendInput` keyboard/mouse execution and full UIA
    postcondition checks for text set/type;
  - per-operation receipts bound to operation id + payload digest; changed-payload
    reuse returns `OPERATION_ID_CONFLICT`; lost transport replies are queried by
    id and never resent;
  - guest-local lease expiry/watchdog and release/cancel cleanup; no arbitrary
    shell/file/remote-desktop surface.
- **Host worker adapter stack**:
  - `worker-transport.ts`: closed framed pinned-guest/loopback transports,
    pinned identity/package digest verification, automatic authenticated hello,
    bounded capture reply frames; loopback/simulated workers can never report
    isolation.
  - `isolated-backend.ts`: independent qualification evidence gate, route
    enforcement through `worker-ui` authority, exhaustive action-semantics
    mapping, intent/receipt journal hooks, typed cold-connector failure, duplicate
    request-identity conflict check before receipt replay, bounded capture
    validation.
  - `worker-environment.ts`: operator-owned closed `worker-environments.json`
    registry (fixed path under agent dir), strict validation, generic `worker-ui`
    support ledger projection (`app: "*"` only for the generic worker adapter),
    independent isolation evidence derived from the operator record. No model tool,
    env var or project setting can add/widen a worker environment.
  - `worker-session.ts`: session controller shared by registered tools:
    preflight/hello/capabilities, launch/attach/reserve, observe/capture, act,
    verify, release/cancel/close, stop with honest cleanup status, no local
    foreground fallback. Its route authority is bound to the environment's
    operator-approved evidence and only admits `approved-worker` place requests.

### C. Optional local background backend (existing local window)

`local-uia-backend.ts`, `local-protocol.ts`, `native/AppPilot.Helper/SemanticWorker.cs`,
`native/AppPilot.Helper/ReservationWatchdog.cs`, `reservation-watchdog-driver.ts`,
`route-qualification.ts`, `local-route-mapping.ts`.

- Keeps the strict target-addressed semantic path: inspect, reserve, literal set
  on a confirmed-empty unique editor, full-value compare/verify, release/cancel.
  No foreground activation, hooks, SendInput, pointer clicks, global screenshots or
  clipboard; the protocol explicitly refuses foreground commands.
- Editor identity now includes control runtime identity, ancestry path including
  selected tab state, control type and process lifetime. Empty runtime identity is
  refused (`LOCAL_EDITOR_IDENTITY_MISSING`). The write boundary re-resolves the
  editor and compares control/document identity before `SetValue`; a swapped
  control or tab refuses with `LOCAL_DOCUMENT_IDENTITY_CHANGED`. Read-back compares
  the full value and exact document/control identity.
- The foreground postcondition probe additionally refuses empty runtime identity at
  preparation (`RECIPIENT_IDENTITY_MISSING`) and treats capped TextPattern reads as
  unverifiable instead of accepting a prefix.
- Qualification remains human-installed evidence via the fixed route qualification
  manifest; no model tool can install it. The separate qualification executable
  (`scripts/qualify-apppilot.mjs`) never installs a manifest automatically.

## 2. Route, qualification and evidence flow

1. **Worker environment configuration**: the operator writes the closed
   `worker-environments.json` (see [worker-provisioning.md](worker-provisioning.md))
   containing the pinned worker/package digests, channel key and explicit
   operator evidence. Status reports only bounded diagnostics (no key/path).
2. **Consent-gated qualification**: `node scripts/qualify-apppilot.mjs` requires
   `--consent-disposable`, `APP_PILOT_LIVE_UI_CONSENT=1` and (on a TTY) typing
   `QUALIFY`. It runs only the fixed built-in synthetic journey with a short
   deadline, uses the production transport/session/driver/verification/cleanup
   paths, works with an empty route ledger, accepts no model command or arbitrary
   target, and prints JSON evidence for operator review. It never installs a
   qualification manifest. `scripts/test-concurrent-use.mjs --live --consent-disposable`
   now delegates to this executable instead of refusing unconditionally.
3. **Operator review/approval**: the operator reviews qualification evidence and
   the environment record before using the worker route. The normal registered
   tools remain closed until the operator-owned environment record and route
   authority admit the requested operation.
4. **Evidence and recovery**: intents and receipts link host and guest; ambiguous
   delivery is marked uncertain and never replayed; duplicate operation ids with a
   different payload conflict; stop/cancel/release failures remain visible as
   uncertain cleanup instead of false success; a simulated test fixture can never
   satisfy production qualification (`PINNED_GUEST_CANNOT_BE_SIMULATED` and
   operator evidence are required).

## 3. Status taxonomy used by implementation evidence

- **Implemented + automatically verified**: code exists in production paths and
  offline/unit/integration/native-protocol tests passed.
- **Implemented, awaiting real-environment verification**: production code exists,
  compiled and contract-tested, but real desktop/worker interaction has not been
  run (reserved for operator authorization).
- **Simulated only**: test-only fixtures (never qualify production).
- **Blocked by external infrastructure**: requires a separately provisioned
  guest/VM, external connection, or live human trial.
- **Unsupported**: deliberately refused because no safe mechanism exists (for
  example, local shared-foreground launch or local physical keyboard against an
  existing window).
- **Not implemented**: no production path yet (for example, future Director User
  role).

## 4. Deliberate limits

- These Section 1–4 limits are historical worker-first notes. The current product
  (Section 0) enables zero-setup local launch and explicit approved foreground
  takeover (`type`/`chord`, pointer, drag, canvas) on the local desktop, while
  retaining background UIA as the default. The isolated worker remains optional
  advanced tooling.
- Third-party unsaved-indicator evidence is still reported separately as
  unavailable (`UNSAVED_INDICATOR_UNAVAILABLE`); absence of a save command is never
  equated with proof of unsaved state.
- The guest worker is qualified as a generic adapter (`worker-ui`, `app: "*"`) for
  operations it implements; concrete applications still require live acceptance
  trials before claiming support.
