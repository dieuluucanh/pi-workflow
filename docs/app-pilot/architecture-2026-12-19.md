# AppPilot architecture and implementation — 19 December 2026

This document records the revised implementation of the architecture requested by
[windows-computer-use-review.md](windows-computer-use-review.md), which supersedes
earlier architectural priorities where they conflict. Earlier safety, recovery and
evidence machinery remains in place; the execution architecture now separates the
host controller, isolated interactive worker, and optional safe local background
route.

## 1. Three execution roles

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

### B. Isolated execution worker (primary general-purpose backend)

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

- The existing-local **launch** path and shared foreground driver remain refused
  for normal production; they are not silently revived. The general launch path is
  the isolated worker.
- Physical keyboard (`type`/`chord`) on an existing local window still refuses
  with `TARGET_ADDRESSED_KEYBOARD_FACILITY_MISSING`; it is available through the
  isolated worker's real `SendInput` path.
- Third-party unsaved-indicator evidence is still reported separately as
  unavailable (`UNSAVED_INDICATOR_UNAVAILABLE`); absence of a save command is never
  equated with proof of unsaved state.
- The guest worker is qualified as a generic adapter (`worker-ui`, `app: "*"`) for
  operations it implements; concrete applications still require live acceptance
  trials before claiming support.
