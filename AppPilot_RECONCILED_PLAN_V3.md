# AppPilot — Worktree audit & reconciled implementation plan (Revision 3)

**Date:** 2026-12-13  
**Repository:** [dieuluucanh/pi-workflow](https://github.com/dieuluucanh/pi-workflow)  
**Branch:** [`feature/app-pilot`](https://github.com/dieuluucanh/pi-workflow/tree/feature/app-pilot)  
**Existing package:** `agent/extensions/app-pilot/` (`@dieulc/app-pilot`, manifest version `0.3.0-beta.1`)  
**Supersedes:** `AppPilot_PLAN.md`, `AppPilot_RECONCILED_PLAN.md`, and conditional `AppPilot_RECONCILED_PLAN_V2.md`. The original product vision is retained.
**Audited remote HEAD:** [`ce82badc6933915a0eb61859956ad514b889f073`](https://github.com/dieuluucanh/pi-workflow/commit/ce82badc6933915a0eb61859956ad514b889f073), parent `3fb84ce02acfcfa388bacfd1706c4d141c97a257`; one commit ahead; committed 2026-12-13 03:29:59 UTC.    
**Status:** Commit-pinned static reconciliation complete for the targeted findings; real Windows/Pi acceptance remains NOT RUN. Proposed implementation roadmap, not a release certification.  
**Audience:** Product owner, Pi planner/reviewer/build/orchestrator agents, implementation and QA engineers.

> **Decision:** Repair the existing Pi extension in place. Retain the native helper, permission enforcement, target identity, guardian, evidence, journal, and platform boundary. Fix the agent-facing observation/action/verification loop before adding autonomy, simulation, another driver, another host, or a desktop GUI. Do not begin a replacement project merely because the current implementation is unreliable.

## 0. Audit scope, evidence and limitations

Revision 3 supersedes the conditional V2. Authenticated GitHub access now establishes the remote branch HEAD as `ce82badc6933915a0eb61859956ad514b889f073` and its sole parent `3fb84ce02acfcfa388bacfd1706c4d141c97a257`. The [commit](https://github.com/dieuluucanh/pi-workflow/commit/ce82badc6933915a0eb61859956ad514b889f073) is titled `feat(app-pilot): report launch, attach and session state truthfully`, timestamp 2026-12-13 03:29:59 UTC. The [comparison](https://github.com/dieuluucanh/pi-workflow/compare/3fb84ce02acfcfa388bacfd1706c4d141c97a257...ce82badc6933915a0eb61859956ad514b889f073) confirms one additional commit and 27 changed files. The commit changes AppPilot modules, native guardian/input code, tests, package script and documentation; no Workflow production file, new driver or native observation implementation is in that delta. The targeted audit inspected the patch for the task/approval, input binding, native input, journal and documentation changes, the changed-file inventory, current entrypoint/runtime/native observation/native input/provider source, package manifest and new connected workflow test. It uses the earlier audit for unchanged modules. Not a complete line-by-line review of all 27 patches, all repository files, or generated native binaries. Historical line numbers in the legacy source index are not current; use the immutable latest links below for revised findings.

No Windows desktop, local worktree, native binaries or actual Pi model execution was accessed. No dependencies were installed, tests executed or repository files changed by this reviewer. New test counts are repository-reported. GitHub push workflow lookup returned no runs for this SHA (not a statement that all CI is absent). Exact cause of the user's failing session remains unknown until G0. Check local HEAD, dirty changes and actual loaded package/native closure before repairs. A newer local/remote commit triggers a small delta reconciliation, not a repeat of the whole audit. No need to ask the user to upload the latest commit again.

### 0.0 Latest-commit reconciliation: preserve implemented repairs

| Changed area | Source-supported status at pinned HEAD | Implementation action |
|---|---|---|
| Launch/attach (`launch-flow.ts`, `windows-launch.ts`, `target-identity.ts`, `index.ts`) | New window-only probe, handoff to running instance, packaged identity recovery and catalog selection documented in commit/README; changed code and tests in delta | Retain; validate classic/packaged launch, existing instance survival, identity refusal and missing publisher; do not rebuild catalog or launching |
| Session authority (`index.ts`, `standalone-task.ts`, `contracts.ts`) | Target re-adoption, grant identity, live checks, expiry, suspend/resume; new synthetic connected workflow tests | Validate expiry, new/old grant, provider change, role change, stop/re-attach/disconnect. No wholesale session rewrite |
| Input (`index.ts`, `input-binding.ts`) | `resolveClickPoint` accepts `nodeId` or bounded integer x/y; node ref rejects password/offscreen; previous truncation-wide pointer ban removed | Retain coordinate support; tighten exact view/point binding, not reimplement coordinate clicks or reinstate blanket complete-tree requirement |
| Focus (`index.ts`, `runtime.ts`) | Host-minted focus before input if authorized; fallback human handoff; observe/capture may still wait | Regression-test actual focus, shield and foreground after app changes. Repair only residual failure |
| Native input (`NativeInput.cs`) | Fully accepted SendInput remains delivered if subsequent read-back fails/changes state | Preserve delivery fact, distinguish cleanup/authority uncertainty and business predicate; do not replay |
| Guardian (`GuardianWire.cs`, `InputGuardianHost.cs`, `PrivateGuardianBinding.cs`) | Arm expiry retry and held-key diagnostics documented by commit; native policy test report | Validation-only for known pre-effect expiry, no unsafe retry or guardian replacement |
| Journal (`execution-journal.ts`) | Lock flag retained until unlock acknowledged; reacquire reconciles unlock; bounded shutdown RPC plus kill | Preserve; validate failed unlock, ownership races, cleanup, no stale replay |
| Observation (`index.ts`) | Up to 120 refs created; model text still capped 4096 characters; name/state redaction unchanged | Repair semantic usefulness and bounded model-visible IDs, not a new observation engine |
| Vision (`index.ts`, existing broker) | Guarded `describe` default layout question suggests image pixel points with physical bounds; capture still metadata-only | Reuse broker and coordinate action; add structured, capture-bound point/transform and freshness validation |
| Sealed-plan progress (`standalone-task.ts`) | Type/chord/wait/observe-only steps may complete on delivered (unverified); click/mixed step requires recorded verified state | Preserve delivery-only progression for explicitly delivery-only steps; add explicit outcome verification and accurate report |

**Disposition policy:** `implemented_live_unverified` = do not duplicate repair, keep regression/live proof; `partially_resolved` = retain new code and implement only remaining gap; `still_present` = evidence at pinned HEAD; `not_demonstrated` = no proof of product capability; `historical_unrechecked` = earlier audit, revalidate locally before code change. None of the new repairs is marked live-verified. A prior plan's proposed repair is not authority to rewrite code. The local operator must still confirm the active installed build and compare any new delta.

### 0.1 Reading order and binding instructions for Pi

1. This document is the implementation plan. The prior master plan is a vision reference, not a second active roadmap.
2. Work in the existing feature worktree. First inspect `git status`, local changes and current HEAD; preserve all user changes. Do not overwrite unrelated Workflow, Browser Inspector, Server Logs or Autocompact code.
3. Follow phase order and the task IDs. Update one TODO list; do not invent a second execution plan that the user must approve after approving the Workflow plan. Security approval for actual computer use remains separate and mandatory.
4. Each implementation task must produce changed-file paths, tests, evidence, and an honest disposition (`pass`, `fail`, `blocked`, `not_run`). Never mark a live test as passed based on a fake transport, compile, protocol test or unit test.
5. On a blocker, record exact error code, phase, delivery state and next action. Do not endlessly retry a refusal, expand authority, replay uncertain effects, or replace the whole implementation.
6. No publication, tagging, signing, normal-profile mutation, production data use or destructive live testing without the operator's explicit approval. Test with disposable data and an authorized interactive Windows session.

## 1. Product requirements and corrected priorities

| ID | Product requirement | Delivery target |
|---|---|---|
| R1 | An LLM can observe and interact with an authorized target application through its UI. | Phases 1–3 |
| R2 | Execute instructions and ordered TODOs; return progress, verified outcomes and evidence. | Phases 1, 3–4 |
| R3 | Pi first; later Claude Code, OpenCode and other clients use the same core. | Phases 1, 7 |
| R4 | External coding agent plans; AppPilot executes UI actions and reports, with optional delegated reasoning. | Phases 3–4 |
| R5 | An expert role can carry out domain tasks using a supported application's UI. | Phase 4 |
| R6 | Independent persona agents can actually use a developed app and report reproducible bugs and usability findings. | Phase 5 |
| R7 | Feed validated findings to the coding agent and retest changes, with bounded iteration. | Phase 6 |
| R8 | Learn reusable, verified workflows and reduce failures over time without weakening security. | Phase 8 |

**Priorities:** Working single-app interaction -> reliable general observation/action -> verified task completion -> user simulator -> product feedback loop -> general integration and learning. Windows x64 and Pi are the initial supported combination, because they already exist in the worktree. Browser, other OS and remote workers follow evidence of a working foundation. AppPilot will support broad application coverage, not every protected OS surface or every custom application without limitation.

### 1.1 Reconciliation with the original roadmap

| Original proposal | Revised decision and reason |
|---|---|
| Start a daemon around Microsoft HCU | Retain the existing Windows backend and helper; compare HCU only after the failure baseline, behind the existing backend contract, if the evidence justifies it. |
| Create a new TypeScript/Tauri monorepo | Stay in `agent/extensions/app-pilot/`; no new desktop client or repo migration in the repair phases. |
| Start with MCP, CLI, REST, SDK | Use existing Pi tools first. Add a headless core interface as necessary; expose MCP/CLI once the same engine works. |
| Agent S or a separate autonomous controller | Reuse Pi's model loop initially. Add a bounded task runner only when primitive operations are reliable. |
| New state DB, journaling and evidence system | Reuse the existing journal, task service and evidence store; add a lightweight run/report projection. |
| Generic semantic + visual observation | Deliver this as the central repair. Current observation/vision components provide pieces but not an adequate combined interaction surface. |
| Persona engine, learning engine | Preserve the goal; implement later, using Pi role/subagent infrastructure where it is suitable. |
| Playwright as first browser driver | Keep as an optional separate browser adapter. Existing Browser Inspector is for diagnostics, not proof of actual UI interaction. Strict user mode cannot inspect hidden DOM or source. |

## 2. Current implementation map and reuse decisions

The repo root describes AppPilot as a separate unpublished package. Its manifest ships TypeScript modules and self-contained Windows native assets, including source and generated bundles. The extension is intended to operate with or without Workflow. The current version is a beta, not a proven release.

| Existing files (relative to `agent/extensions/app-pilot/`) | What to preserve | What to change |
|---|---|---|
| `index.ts` | Registration, commands, host hooks, public `app_pilot_*` compatibility | Extract thin handlers after proving the repair; remove duplicated orchestration, consolidate error reporting and tool guidance. |
| `backend.ts`, `native-platforms.ts`, `windows-backend.ts` | Platform-neutral boundary, capability ledger, native payload validation | Extend to support actionable semantic/visual observation and safe re-resolution. No second bypass executor. |
| `native/AppPilot.Helper/Program.cs`, `WorkerDispatcher.cs`, `NativeWire.cs`, `NativeModels.cs` | Private, authenticated helper and existing wire validation | Version fields deliberately if needed; update generated contract tests and build artifacts together. |
| `native/AppPilot.Helper/WindowObservation.cs`, `observation.ts`, `native-wire.ts` | Bounded UIA traversal, geometry, target capture, privacy checks | Deliver useful approved UI labels/states, element references, completeness/paging, separate privacy and interaction coverage. |
| `native/AppPilot.Helper/NativeInput.cs`, `input.ts`, `input-binding.ts` | Native input, target checks, stale binding, supported operations | Re-resolve intended control; correct verification; support more realistic input and explicit visual grounding. |
| `target-identity.ts`, `launch-catalog.ts`, `launch-candidates.ts`, `launch-flow.ts`, `windows-launch.ts`, `launch-interlock.ts` | Target identity, package identity, safe attach/launch, ownership | Improve diagnostics, support owned windows/dialogs and reliable reattach; do not broaden launch authority. |
| `consent.ts`, `enforcement.ts`, `native-grant-wire.ts`, authenticated native dispatchers | Non-model authority, signed scope and effect enforcement | Consolidate host-facing policy. Preserve native checks and separate data disclosure approval. |
| `connected-session.ts`, `connected-config.ts`, `config.ts`, `host-session-bridge.ts`, `host-role-ceiling.ts` | Connected token, live role ceiling, scoped child adoption, settings undo | Make connection runtime-scoped, separate from task plans, unify budget/expiry and explicit ownership; verify both extension load orders. |
| `runtime.ts`, `protocol.ts`, `native-guardian-client.ts`, `cleanup-guardian.ts`, `task-lifecycle.ts` | Owned helper lifecycle, cancellation/deadlines, independent input cleanup | Expose readiness and progress; use shared observe/action service, deterministic termination, safe focus handoff. |
| `execution-journal.ts`, `journal-recovery.ts`, `journal-qualification.ts`, `native/AppPilot.JournalHost/` | Custody, intent/terminal records, unknown-effect barrier, recovery | Preserve beta vs qualified posture; add explicit stage diagnostics and read-only report projection; no journal bypass. |
| `privacy-map.ts`, `evidence-store.ts`, `screenshot-provenance.ts`, `guarded-vision-route.ts`, `vision-broker.ts`, `connected-vision.ts` | Redaction, scoped retention/disclosure, provenance, broker transport | Separate observation from disclosure; create actionable visual views and provider abstraction, with isolation and authorization. |
| `contracts.ts`, `standalone-task.ts` | Versioned plan/effect receipts, progress, lifecycle | Keep one plan adapter; distinguish action delivery from step/goal verification; unify live and planned paths. |
| `protected-host.ts`, `protected-host.cjs`, `hosted-runtime.ts`, `hosted-payload.cjs` | Existing protected execution/role boundary | Inspect actual call sites before consolidation; park unneeded lanes, do not delete or bypass isolation. Regenerate bundles only via established scripts. |
| `tests/`, `native/Fixture.App/`, `native/Observation.Tests/`, package scripts | Existing extensive safety and contract regression suite | Extend rather than replace; add real Pi-to-target task acceptance and functional behavior assertions. |
| Root `scripts/app-pilot-launch.mjs`, `scripts/app-pilot-profile-setup.mjs`, provision scripts | Local operator bootstrap, profile diagnostics, reversible setup | One clearly documented test path; use disposable profile/target by default; correct tool discovery and build fingerprint. |

Do not infer that a module is live or required merely because it is shipped. Phase 0 must build a call graph for production, connected, legacy sealed, hosted/managed child, and test-only paths. Mark paths as live, compatibility-only, test-only, or unused; retire only with migration evidence.

## 3. Audit findings and priority backlog (reconciled at `ce82bad`)

| ID | Priority | Current disposition | Remaining work |
|---|---|---|---|
| A00 | P0 | still_present | Live acceptance explicitly NOT RUN in Dec 12 report. Obtain actual Pi-to-UI trace first. |
| A01 | P0 | partially_resolved | 40 -> 120 node map; names/states absent; 4096-char projection can cut off refs. Approved semantic labels, bounded paging and real model selection. |
| A02 | P0 | partially_resolved | Coordinate click and advisory broker layout exist; capture ID and coordinate point not bound into one visual action. Structured grounding and fresh scene/mask/transform. |
| A03 | P0 | partially_resolved | Delivery preserved despite state change; input-only steps can advance unverified. Native click hit and append-only text verification remain insufficient for task success. |
| A04 | P0 | still_present | UIA node map -> old center point; fresh window probe not current element resolution. Raw coordinates now also need scene/point binding. |
| A05 | P1 | still_present | Connected vision still limited to image-capable active model, OpenAI Chat Completions, clean HTTPS and credential. Separate provider only after basic loop proven. |
| A06 | P1 | partially_resolved | Host focus before input implemented; observe/capture still have foreground wait; real dialogs/focus not proven. Validation-first, targeted fixes only. |
| A07 | P0 readiness | partially_resolved | Journal unlock and shutdown repaired; report documents missing JournalHost build asset. Validate packaging, readiness and custody without weakening guards. |
| A08 | P1 | partially_resolved | New grant expiry/re-adoption/model-change protections and synthetic tests. Unified run lifecycle/report and plan ownership remain to prove. |
| A09 | P1 | partially_resolved | Pointer blanket truncation restriction removed, 120 refs; actual input/key limits, completeness distinctions and safe point checks remain. |
| A10 | P1 | historical_unrechecked | Launcher discovery/fingerprint concerns from V1; launcher files not in new delta. Confirm real loaded package before editing. |
| A11 | P1 | not_demonstrated | Existing receipts/report remain; verify unified goal/result, per-predicate outcomes and evidence access after stop. |
| A12 | P2 | not_demonstrated | Expert operator and black-box simulated users not proven. Defer until actual Control success. |

### A00 — Latest verification is not live product proof

The new [verification report](https://github.com/dieuluucanh/pi-workflow/blob/ce82badc6933915a0eb61859956ad514b889f073/docs/verification-2026-12-12-app-pilot-end-to-end.md) records Windows x64 typecheck pass, 483 tests (480 pass, 0 fail, 3 skipped), cross-process writer stress 10/10, native build, native contract 7/7, installed-native smoke (zero grants) and native input policy pass. It explicitly marks live Notepad packaged / VS Code / Excel launch/attach, observe, click, type, stop, re-attach and disconnect **NOT RUN**. Earlier Dec 11 counts (415 unit pass, 3 skipped; runtime 60/60 and root 243/243) are historical, not new tests. The new [`connected-workflow.test.ts`](https://github.com/dieuluucanh/pi-workflow/blob/ce82badc6933915a0eb61859956ad514b889f073/agent/extensions/app-pilot/tests/connected-workflow.test.ts) uses `FakeNativeCaptureProcess`, a node journal port and a fake host; the header explicitly states no real window, helper or provider. Excellent contract regression, not model-driven live proof. `test:installed-native` initially failed `NATIVE_ASSET_INVALID` due to `journalHost: null` and passed after building the host and supplying `APP_PILOT_JOURNAL_HOST_EXE` to the native build. Make a preflight manifest check and deterministic build instructions rather than treating missing assets as a reason for a new engine.

### A01 — Observation still removes essential semantics

[`WindowObservation.cs:130–145`](https://github.com/dieuluucanh/pi-workflow/blob/ce82badc6933915a0eb61859956ad514b889f073/agent/extensions/app-pilot/native/AppPilot.Helper/WindowObservation.cs#L130-L145) explicitly emits `[REDACTED]` names. [`observation.ts:52–58, 88–116`](https://github.com/dieuluucanh/pi-workflow/blob/ce82badc6933915a0eb61859956ad514b889f073/agent/extensions/app-pilot/observation.ts#L52-L116) builds a non-text role/depth/bounds/password/offscreen projection. [`index.ts:932–952`](https://github.com/dieuluucanh/pi-workflow/blob/ce82badc6933915a0eb61859956ad514b889f073/agent/extensions/app-pilot/index.ts#L932-L952) now allocates 120 opaque node IDs (previously 40), but joins strings then `slice(0, 4096)`; many IDs may never reach the reasoning model, and the truncation flag describes the native snapshot, not text-budget clipping. Details include non-text observation but are not proof the model sees every ID. Increasing the cap is not a semantic solution.

**Repair:** Keep bounded native traversal, approved window, privacy and untrusted-data boundary. Introduce explicit operator-approved semantic disclosure: non-sensitive labels and role/state/actionability; keep password values and unapproved data redacted before any model/history/provider. Search/filter/paginate with coherent IDs for every emitted node. Distinguish native traversal, model-output/query completeness, protected-region coverage. Prefer disposable fixtures and scoped policies first. Never globally expose arbitrary app text or values. Preserve existing non-text mode where policy requires it. Test two same-role differently named buttons, target below 40/120, exact response cap and no partial ID, redaction, prompt injection and revoked disclosure.

### A02 — Coordinate interaction exists; visual grounding is not yet robust

[`index.ts:86–102`](https://github.com/dieuluucanh/pi-workflow/blob/ce82badc6933915a0eb61859956ad514b889f073/agent/extensions/app-pilot/index.ts#L86-L102) accepts in-bounds physical x/y or a usable node ID. [`index.ts:1045–1047`](https://github.com/dieuluucanh/pi-workflow/blob/ce82badc6933915a0eb61859956ad514b889f073/agent/extensions/app-pilot/index.ts#L1045-L1047) returns only capture metadata and tells model to observe before input. [`index.ts:1074–1112`](https://github.com/dieuluucanh/pi-workflow/blob/ce82badc6933915a0eb61859956ad514b889f073/agent/extensions/app-pilot/index.ts#L1074-L1112) uses approvedViews, not capture ID, to bind input; the normal view is `grounding: uia`. [`index.ts:1175–1215`](https://github.com/dieuluucanh/pi-workflow/blob/ce82badc6933915a0eb61859956ad514b889f073/agent/extensions/app-pilot/index.ts#L1175-L1215) default broker question asks for image-pixel points and includes physical bounds; custom questions are allowed, answer is bounded untrusted text, not a validated grounding. [`runtime.ts:924–943`](https://github.com/dieuluucanh/pi-workflow/blob/ce82badc6933915a0eb61859956ad514b889f073/agent/extensions/app-pilot/runtime.ts#L924-L943) already has a non-UIA scene digest comparison. Thus the old claim that no coordinate action exists is superseded. The current practical route is capture -> describe -> observe -> click(x,y); the visual advice can be stale or in the wrong coordinate space even when the current window has unchanged bounds. Do not conflate trusted target containment with proving the requested visual control is still at that point.

**Repair:** Extend the current route, not a second executor. Host-owned capture/frame/target/grant/generation/geometry/DPI/mask record, typed image-space point/region, deterministic transform to physical screen, opaque grounding ref, pre-dispatch same-scene/region and mask/target revalidation. Use existing visual branch where supported and retain metadata-only captures; no raw pixels in generic Pi history. A custom canvas may have incomplete UIA privacy coverage; keep human-defined mask policy or explicitly approved isolated synthetic target and fail closed when coverage cannot be established. A stale or masked point cannot become authorized by switching to an unrelated new UIA view. Test custom canvas, delayed overlay, moved/changed layout, negative monitor origin, 100/125/150% DPI, resized window, masked point, expired capture and provider refusal.

### A03 — Native delivery is now more truthful; goal verification remains

[`NativeInput.cs:79–104`](https://github.com/dieuluucanh/pi-workflow/blob/ce82badc6933915a0eb61859956ad514b889f073/agent/extensions/app-pilot/native/AppPilot.Helper/NativeInput.cs#L79-L104) still marks a click verified if `FromPoint` returns an in-process, non-password, non-offscreen element. This is target-hit evidence, not the expected UI effect. Type still compares `BeforeText + request.Text`, so caret insertion, selected replacement, formatting and asynchronous updates can misreport. New lines [191–199](https://github.com/dieuluucanh/pi-workflow/blob/ce82badc6933915a0eb61859956ad514b889f073/agent/extensions/app-pilot/native/AppPilot.Helper/NativeInput.cs#L191-L199) correctly preserve accepted SendInput delivery when postcondition throws, returning `INPUT_DELIVERED_STATE_CHANGED` / Unverified. Managed [`runtime.ts:907–912`](https://github.com/dieuluucanh/pi-workflow/blob/ce82badc6933915a0eb61859956ad514b889f073/agent/extensions/app-pilot/runtime.ts#L907-L912) still classifies authority revoked after action as uncertain; preserve separate known delivery and authority/custody/cleanup ambiguity without permitting replay. [`standalone-task.ts:446–477`](https://github.com/dieuluucanh/pi-workflow/blob/ce82badc6933915a0eb61859956ad514b889f073/agent/extensions/app-pilot/standalone-task.ts#L446-L477) now permits delivered type/chord/wait/observe-only steps (and capture-only) to advance, while click/mixed requires verified. This improves usability but one stored receipt and plan completed status cannot prove a business goal. [`index.ts:1140–1160`](https://github.com/dieuluucanh/pi-workflow/blob/ce82badc6933915a0eb61859956ad514b889f073/agent/extensions/app-pilot/index.ts#L1140-L1160) labels verified read-back as edit even for a click; generic delivered-unverified message can disagree with delivery-only step progression.

**Repair:** Preserve the native delivery contract; introduce explicit layers: (1) native dispatch delivered/not-delivered/uncertain/no-input, (2) immediate target/focus/read-back observation, (3) named expected-effect predicate(s) verified/failed/unknown, (4) goal verified/partial/failed/unknown. Preserve any uncertainty fence when authority changes or cleanup fails. Delivery-only step can advance only with explicit policy/contract and must stay unverified, never upgrade goal to success. Track multiple action and predicate receipts, not last receipt wins; do not use capture or unrelated click receipt as a required business predicate. Correct result messages. Predicate examples `element_state_equals`, `approved_text_equals`, `window_open`, `visual_state_changed`, fixture-specific file/artifact matches with independently scoped verification. Wait boundedly. Validate no-op/disabled buttons, navigation, selection replacement, caret insert, multiline Unicode, delayed save and false completion; do not re-send accepted or uncertain mutations.

### A04 — Fresh target is not fresh intended element or scene

[`index.ts:79–102`](https://github.com/dieuluucanh/pi-workflow/blob/ce82badc6933915a0eb61859956ad514b889f073/agent/extensions/app-pilot/index.ts#L79-L102) resolves cached UIA node geometry to a point; `surfaceId` in [`index.ts:938–946`](https://github.com/dieuluucanh/pi-workflow/blob/ce82badc6933915a0eb61859956ad514b889f073/agent/extensions/app-pilot/index.ts#L938-L946) is PID-derived. [`runtime.ts:883–906`](https://github.com/dieuluucanh/pi-workflow/blob/ce82badc6933915a0eb61859956ad514b889f073/agent/extensions/app-pilot/runtime.ts#L883-L906) rechecks native target probe, but does not re-resolve the semantic element; [`input-binding.ts:346–375`](https://github.com/dieuluucanh/pi-workflow/blob/ce82badc6933915a0eb61859956ad514b889f073/agent/extensions/app-pilot/input-binding.ts#L346-L375) exempts UIA views from exact frame equality. The new focus operation itself can change layout. New coordinate support increases importance of distinguishing semantics from visual groundings. Existing native process/handle/geometry/foreground checks remain essential; this finding is not a claim that target containment has been bypassed.

**Repair:** Host-owned ref binds actual approved HWND + process start + native element identity/ancestry as supported. Re-resolve exact element and enabled/visible/covered/hit state immediately before effect, after focus; ambiguous identity -> refresh, not hidden retargeting. For purely visual interactions require scene/region-bound point and masks; for explicit operator coordinate use, validate current exact authorized surface/point per policy. Test same HWND with reordered list, same PID sibling, stale menu, popup, disabled/offscreen/password and focus-induced reflow. No blanket complete-tree requirement for every pointer: distinguish partial query from insufficient protected-region/point safety coverage.

### A05 — Connected vision provider restriction remains

[`connected-vision.ts:13–29`](https://github.com/dieuluucanh/pi-workflow/blob/ce82badc6933915a0eb61859956ad514b889f073/agent/extensions/app-pilot/connected-vision.ts#L13-L29) requires active image model, OpenAI-compatible completions, credential and clean HTTPS. Keep it as supported first adapter. After G1, introduce independent configured vision/grounding provider if required; capability negotiation, consented pinned destination, explicit safe fallback to semantic. If local inference required, separately approve verified loopback endpoint with no redirects/proxy/external forwarding; never generally allow insecure HTTP. Do not change model configuration in order to bypass provider disclosure authority.

### A06 — Focus now implemented, remaining proof is live

[`index.ts:1120–1136`](https://github.com/dieuluucanh/pi-workflow/blob/ce82badc6933915a0eb61859956ad514b889f073/agent/extensions/app-pilot/index.ts#L1120-L1136) host-mints one focus operation before non-focus/detach input, refuses if scope lacks focus or focus cannot be confirmed. Observe still notifies user to foreground (lines 920–923); runtime handoff wait remains. Keep exact target scope, shield, emergency release and guardian. Test focus with Pi window active, target launch/attach and modal, stale layout after focus, OS refusal, shield cleanup, input after user takeover. In a dedicated authorized interactive VM, prove autonomous multi-step handoff; avoid forcing focus outside grant. Repair only a reproduced gap; no second focus engine.

### A07 — Readiness and journal repair is mostly existing infrastructure

Commit patch [`execution-journal.ts`](https://github.com/dieuluucanh/pi-workflow/blob/ce82badc6933915a0eb61859956ad514b889f073/agent/extensions/app-pilot/execution-journal.ts) retains ownership until acknowledged unlock, reconciles failed unlock, kills failed handshake, bounds shutdown request at 250 ms before shutdown/kill wait. Preserve. Existing runtime custody and unknown effect barriers remain non-negotiable. Dec 12 report's missing JournalHost asset is a concrete readiness check. Use one supported beta quickstart with explicit posture, package manifest/native hashes, helper/JournalHost available, actual model and route, unresolved attempts and known refusal guidance. Test lock failure, retryable guardian arm expiry, wedged host shutdown, unknown effects and cleanup. External qualification remains separate; no omitted journal or automatic acknowledgement.

### A08 — Run lifecycle, not another approval system

Commit updates target grant binding, standing approval expiry and live checks, re-adopts connected target after runtime replacement, suspends model change and resumes same undo manifest. See commit and new synthetic connected workflow tests. These repairs are already implemented; preserve and regression-test. Use planless connected observe/input for first live baseline, strict sealed plans only as optional adapter. Distinguish product TODO/plan from permission grant, current run and action binding. Workflow remains source of product task instructions. New run must not reuse obsolete receipts/refs. If actual lifecycle fails, make minimal repair; extract a shared run service incrementally after G1. Recheck expiry/revocation at dispatch and effect boundaries; one consent for ordinary in-scope actions, sensitive or changed scope still requires policy-approved human confirmation.

### A09 — Capability limits remain but incomplete views no longer universally refuse pointer input

The `input-binding.ts` diff removes truncation-wide pointer restrictions. Keep it only with exact point/element/target validation. Bounded partial observation is different from incomplete privacy coverage; latter cannot establish safe disclosure. Native traversal 256 nodes/12 depth/2s, provider text cap and native key/chord/payload limits remain. Add capability reporting and paginated queries, test typing/selection/Unicode, normal authorized shortcuts and actual custom interface behavior. Expand inputs in bounded chunks only with reliable verification; no uncertain retries. Add coordinate negative tests for protected/offscreen/masked and same-target changed layout (verify native enforcement; do not infer it from the UIA node branch alone).

### A10 — Launcher and installed-build reproducibility (historical, unchanged paths)

Prior audit found launcher documentation vs isolation flags and potential incomplete build fingerprint. No launcher file changed in this commit. Confirm actual local production source, SDK/model, resolved extension/tool set, helper/JournalHost asset hashes and profile before changing. Use disposable profile and actual loader checks, not fake launcher assertions. Preserve unrelated settings. If source-loaded vs installed package differs, resolve that before runtime debugging.

### A11 — Unified task report, independent of sealed plan

Existing receipts/diagnostics are reusable. Validate report for direct mode, after stop/disconnect, multiple steps and partial/blocked results; preserve journal and evidence boundaries. Add goal vs run-completion status, action delivery, named predicate results, scoped evidence, blockers, model/provider, build hash and cleanup. Never equate delivered input or ended job with user success.

### A12 — Advanced product goals remain undemonstrated

Build expert execution, independent persona sessions, black-box evaluation, reproducible findings, product iteration and verified learning only after real core acceptance. The original vision stands; do not introduce another driver, daemon, GUI, model stack or duplicate approval system before G3.

### A13 — New commit regression checklist (validation-only unless failure reproduced)

1. Classic and packaged launch handoff to running instance: truthful `LAUNCH_HANDOFF_REQUIRES_ATTACH`, no existing process killed; windowless vs probe failure distinction; uncertain activation not proved absent.
2. Catalog identity and package publisher recovery: exact attach, missing publisher failure typed `TARGET_PACKAGE_IDENTITY_INCOMPLETE`, no alias/wrong-instance selection.
3. Connected re-adoption, grant expiry, model suspend/resume, one undo manifest, stop keeps app open, reattach and disconnect restore settings. Stale grant/view denied; no new consent for ordinary existing scope.
4. Valid node click and coordinate click on fresh view; stale/invalid/password/offscreen/out-of-bounds/masked/wrong-window denial. Truncated view with proved point safety succeeds; incomplete privacy/disclosure coverage remains blocked.
5. Authorized focus restoration, OS refusal/handoff, guardian arm expiry pre-effect retry, held key diagnostics, accepted delivery with changed state not replayed; distinguish revocation after delivery from dispatch uncertainty.
6. Journal host failed unlock recovery and writer race, wedged shutdown bounded, owner and lease checks, unknown effect fence; manifest `journalHost: null` is a readiness failure, not a fallback.
7. Input-only delivered step remains explicitly unverified, click target-hit cannot satisfy a business predicate, mixed steps verify all required criteria. Test correct result text on failed and delivered-unverified outcomes.

For each case mark source/contract pass, live pass, fail, blocked or not run separately. Do not credit the December 12 fake transport or zero-grant smoke as real live coverage.

## 4. Target architecture (within existing worktree)

```mermaid
flowchart TD
  H[Pi / Workflow / user] --> T[Thin Pi tool and command adapter]
  F[Future MCP or CLI adapter] -.-> R[Run service]
  T --> R
  R --> P[Policy and session authority]
  R --> O[Observation service]
  O --> S[Semantic UIA view]
  O --> V[Redacted visual view and vision broker]
  S --> G[View and grounding registry]
  V --> G
  G --> X[Shared action validator and executor]
  P --> X
  X --> D[Existing backend interface]
  D --> W[Existing authenticated Windows helper and guardian]
  W --> A[Authorized application]
  A --> O
  X --> Q[Independent outcome verifier]
  O --> Q
  Q --> R
  R --> J[Existing journal and evidence projection]
  J --> B[Run result / findings]
```

### 4.1 Ownership boundaries

- **Pi adapter:** Converts existing `app_pilot_*` arguments and `/app-pilot` commands into typed service calls, renders progress; no direct effect bypass.
- **Run service:** Run ID, mode, task instructions, deadlines, budgets, state, cancellation, and report projection. Reuse `standalone-task.ts` contract logic where appropriate. Start as in-process service within existing package, not a daemon.
- **Authority service:** The existing consent, role ceiling, connected grant and native-auth mechanisms. Every effect checks the currently effective intersection of host role, grant, target, data, action and destination; all new routes pass through it.
- **Observation/grounding:** Host-owned view registry. Native/visual data sanitized before exposure. Stable IDs only within view generation. No trust in screen text or model-provided authority.
- **Action execution:** Existing platform-neutral backend, Windows helper, journal and guardian. Both semantic and visual actions converge here.
- **Verifier:** Independent predicates on approved observations, with bounded waits. Cannot mint authority or infer goal success from the dispatch receipt.
- **Report:** Project durable intent/outcome facts and ephemeral run metadata; sanitized, scoped evidence; allow separate report retrieval after run cleanup without access to private pixels unless explicitly permitted.

Suggested new small modules **only if extraction is justified by current code**: `run-service.ts`, `view-registry.ts`, `semantic-view.ts`, `visual-view.ts`, `verification.ts`, `run-report.ts`. These are suggested names, not mandates; reuse existing modules before adding new files. Avoid parallel legacy/new state machines. Move code behind tested interfaces incrementally.

### 4.2 Three run modes sharing one engine

| Mode | Who reasons | Expected behavior |
|---|---|---|
| Direct | Parent Pi model | Observe/act/verify interactively; report every action. No sealed plan required in approved connected mode. |
| Delegated operator | Pi child or configured reasoning provider | Receives bounded goal/TODO and verification criteria; loops through the same tools. |
| User simulation / QA | Independently configured persona child | Black-box UI interaction with separate evaluator; report observed friction and outcomes. |

Strict sealed-plan behavior stays a compatible optional policy. A caller's instruction plan is not security authority. A user approving an AppPilot connection does not authorize shell access, source inspection, arbitrary destinations or scope expansion.

### 4.3 Revised control loop

```mermaid
flowchart TD
  A[Run admitted and target bound] --> O[Observe or refresh]
  O --> P[Choose supported next action]
  P --> V[Policy and fresh target/element validation]
  V -->|Denied or stale| R[Bounded safe recovery / report blocker]
  V -->|Allowed| X[Journal intent and native dispatch]
  X -->|Uncertain| U[Freeze effect lane; custody recovery and report]
  X -->|Delivered or known no-effect| Q[Observe and verify expected effect]
  Q -->|Met| N{Remaining criteria?}
  Q -->|Unmet or unknown| R
  R -->|Safe retry within budget| O
  R -->|Budget or scope exhausted| E[Blocked / partial / failed report]
  N -->|Yes| O
  N -->|No| F[Verify final goal and cleanup]
  F --> G[Report goal outcome and evidence]
```

Recovery rules: safe pre-dispatch refusals can refresh/rebind when permitted. Any uncertain native delivery or journal custody ambiguity stops effectful recovery. Never automatically repeat a payment, submission, save-overwrite or similar non-idempotent action after an ambiguous result. Independent deadlines and cancellation must work even when the model stops responding.

## 5. Tool and protocol design

Keep existing public names for compatibility during the repair; prefer additive versioned schemas. The following JSON is a proposed vNext contract, not an existing API. Avoid exposing many overlapping new tools before the first live task works.

| Existing tool | Revised behavior |
|---|---|
| `app_pilot_status` | Passive structured readiness, active run, capability/posture, target and next actionable blocker. |
| `app_pilot_apps`, `app_pilot_select_target`, `app_pilot_launch` | Safe inventory/selection/launch; attach existing running instance; owned dialog handling only by policy. |
| `app_pilot_observe` | Approved semantic snapshot, query/filter/page, optionally visual/hybrid if allowed. Returns actionable view refs and coverage. |
| `app_pilot_capture`, `app_pilot_describe` | Keep evidence capture and consented broker; allow explicit actionable visual view via authorized flow, not implicit evidence disclosure. |
| `app_pilot_input` | Normalize action and grounded ref; validate immediately; return delivery plus observations/assertions. Compatibility for prior args. |
| `app_pilot_plan`, `app_pilot_propose`, `app_pilot_step` | Optional strict-plan adapter; no duplicate general Workflow TODO. |
| `app_pilot_report` | Unified direct/delegated run result, with or without sealed plan. |
| `app_pilot_stop`, `/app-pilot disconnect` | Revoke and drain with honest cleanup/custody state. Do not close user app automatically. |
| Proposed `app_pilot_verify` | Explicit bounded predicates (can initially be internal to observe/input or existing step tool). |
| Proposed `app_pilot_run` | Delegate bounded goal/TODO only after direct controls work. Return run ID and status/result; cancellation supported. |

### 5.1 Observation contract

```json
{
  "schemaVersion": 3,
  "runId": "run-001",
  "viewId": "view-005",
  "targetRef": "target-001",
  "generation": 8,
  "mode": "semantic",
  "coordinateSpace": "physical-desktop",
  "coverage": {"queryComplete": true, "nativeTreeComplete": false, "privacyCoverage": "limited"},
  "nodes": [
    {"ref": "e-001", "role": "button", "label": "Save", "enabled": true, "focused": false, "actions": ["click"]},
    {"ref": "e-002", "role": "edit", "label": "Customer name", "focused": true, "actions": ["type"], "value": null}
  ],
  "nextCursor": null,
  "visual": null,
  "untrustedPresentation": true
}
```

Model sees only scoped/sanitized fields; host holds raw identities/handles and privacy data. `value:null` does not mean the actual control is empty. Use explicit redacted/unknown markers. Visual views use their own opaque refs, image dimensions, transform and consented grounding, never arbitrary desktop coordinate authority. Distinguish a partial query from complete native privacy coverage.

### 5.2 Action and result contract

```json
{
  "runId": "run-001",
  "viewId": "view-005",
  "actionId": "action-009",
  "action": {"type": "click", "elementRef": "e-001"},
  "expect": [{"kind": "element_exists", "role": "text", "label": "Saved"}],
  "waitMs": 3000
}
```

```json
{
  "runId": "run-001",
  "actionId": "action-009",
  "status": "delivered",
  "delivery": "delivered",
  "interaction": "target_hit",
  "verification": {"status": "failed", "checks": [{"kind": "element_exists", "met": false}]},
  "code": "EXPECTED_EFFECT_NOT_OBSERVED",
  "retryPolicy": "inspect_before_retry",
  "nextViewId": "view-006",
  "evidence": ["obs-006"]
}
```

Never expose authority handles, bearer credentials or raw helper grants to the model. The host creates trusted action IDs and binds canonical payloads; caller-supplied correlation IDs are not authorization. Observe/action IDs are separate from journal intent IDs. Version native wire only when its own boundary changes. Rebuild generated CJS artifacts and native manifest via repo scripts if relevant.

### 5.3 Task request

```json
{
  "schemaVersion": 1,
  "taskId": "invoice-test-001",
  "mode": "user_simulation",
  "target": {"appId": "demo-accounting", "environment": "disposable-test"},
  "goal": "Create an invoice for a new customer and preview it",
  "personaRef": "first-time-owner",
  "instructions": ["Use only the visible product UI"],
  "successCriteria": ["Customer exists", "Invoice is saved", "Preview opens"],
  "limits": {"maxActions": 80, "maxObservations": 120, "timeoutSeconds": 600, "maxRecoveryRounds": 2},
  "constraints": {"uiOnly": true, "noSource": true, "noDirectApi": true, "noLiveCustomerData": true},
  "report": {"includeEvidence": true, "includeFindings": true}
}
```

Security scope comes from trusted host grant, not request booleans. Hidden evaluator criteria need not be exposed to persona. Budget counts should include attempted actions and observation/model/recovery cost, not only success. For direct use create implicit/explicit run contexts so reporting remains consistent.

### 5.4 Final report

```json
{
  "schemaVersion": 1,
  "taskId": "invoice-test-001",
  "runId": "run-001",
  "lifecycle": "completed",
  "goalOutcome": "partial",
  "verification": {"passed": 2, "failed": 1, "unknown": 0},
  "metrics": {"actions": 28, "observations": 39, "recoveries": 1, "durationMs": 150000},
  "findings": [{"id": "BUG-001", "category": "functional", "severity": "high", "confidence": "reproduced", "title": "Preview fails", "steps": ["Create customer", "Save invoice", "Open preview"], "expected": "Preview opens", "actual": "Error is displayed", "evidenceRefs": ["obs-039"]}],
  "blocker": null,
  "cleanup": {"status": "clean", "custody": "settled", "durability": "beta_non_durable"},
  "artifacts": {"report": "report.json", "humanReport": "report.md", "trace": "events.jsonl"}
}
```

Example is illustrative, not actual test output. A finished evaluation with partial goal outcome is valid. Never copy protected pixels/text into ordinary traces. Extend existing evidence/journal storage rather than duplicating it; use run-local references and permissions. Report remains available after stop/disconnect subject to retention policy; accessing raw media requires separate authority.

## 6. Security, consent and user experience

**Keep the current fail-closed security model; repair functional usability through scoped capability design rather than blanket removal of checks.** In particular, do not expose raw native input, use PowerShell/CLI to bypass target policy, allow arbitrary screen capture, disable journal checks or treat model output as authority.

| Profile | Scope | Approvals | Observations | Use |
|---|---|---|---|---|
| Sandbox evaluation | Disposable VM/desktop, synthetic data, isolated credentials, bounded egress | Explicit up-front run or campaign scope; escalation for material changes | Rich approved semantic text and redacted visual data | Developer test, persona simulation, CI worker |
| Supervised local | Explicit approved app/window, data, actions, destination | Human target/route/scope grant; sensitive actions per policy | Redacted/limited; no unexpected external disclosure | Real desktop operation |
| Qualified restricted automation | Approved dedicated worker and narrowly scoped tasks | Preapproved policy and revocable lease; material changes require approval | Same approved data/disclosure policy | Later autonomous expert operation |

Sandbox is an isolation design, not a boolean that waives checks. Verify OS/user/session boundaries and egress policy before granting richer observations. Do not use real passwords, customers or production accounts during MVP testing. A screenshot containing a sensitive field or unknown protected content cannot be disclosed merely because a model requests it. Credentials are never included in prompts, logs, artifacts, manifests or reports.

Preserve: target process/window lifetime identity, native authenticated grants, live role intersection, guardian and emergency stop, journal intent and custody, no unknown replay, privacy masking and route pinning, bounded observation/input, revocation/cleanup, safe settings rollback, package hash validation, untrusted content tagging. Test security regressions on every new route. Model-readable text and broker output are untrusted data, never allowed to widen authority. Human consent does not override OS protections.

In normal use, the user should choose target/approved scope once, describe the task, see progress, and receive a report. Do not require PID/HWND/path knowledge. Any policy refusal should surface exact safe next steps instead of trapping the agent in a generic blocked loop.

## 7. Revised implementation roadmap — ordered gates

The roadmap is intentionally repair-first. Each gate must be satisfied by its own evidence before the next phase becomes the priority. If the operator cannot authorize a live run, record `blocked` and continue only with narrowly scoped diagnostic or fixture work; do not mark the gate passed. Use the existing test framework, package scripts and worktree. New code should have one owner and one execution path per responsibility.

### Phase 0 — Establish the real failing baseline (P0; do first)

**Objective:** Find the first real divergence between a user's instruction and a working UI operation. No broad refactor yet.

- [ ] **P0.01 — Confirm pinned source and environment.** Revision 3 already reconciles remote HEAD `ce82bad`; compare local HEAD/dirty changes and any newer delta, do not repeat the old conditional G-1 audit if unchanged. Record `git rev-parse HEAD`, `git status --short`, branch, dirty patch hash (preserve actual user changes), Windows edition/build, architecture, DPI, desktop/session, Pi/SDK/model and exact package/extension paths. Record native helper/JournalHost manifest hashes, and installed vs source-loaded builds. Inspect production call graph and public tools; reconcile this audit with local HEAD. Deliver `docs/app-pilot/audit-baseline.md` (proposed path).
- [ ] **P0.02 — Re-run existing non-live gates.** Run root tests, package typecheck/unit/runtime/native-contract tests and installed-native verification on the authorized build machine. Record all skips and commands. Do not imply `test:native` alone exercises the live desktop. Verify generated assets and version compatibility; build only if required. In particular, assert `journalHost` in the native manifest is not null; build the actual JournalHost and supply `APP_PILOT_JOURNAL_HOST_EXE` to `build:native` per the Dec 12 report. Re-run A13 existing regression tests; record exact skips.
- [ ] **P0.03 — Establish a reproducible launcher lane.** Inspect actual `scripts/app-pilot-launch.mjs --help`/supported arguments; run `--check`; use `--isolated-extensions` and a disposable agent directory when possible. Configure credentials through supported Pi mechanisms, not committed files. Confirm the loaded extension and actual allowed tools. Collect a passive status report before effects.
- [ ] **P0.04 — Validate readiness and custody.** Identify actual journal admission posture, packaged helper availability, native owner ACL/lease, role gate, active model capability, catalog identity, unresolved attempts and target eligibility. For refusal, report the exact error and safe remediation. Do not automatically acknowledge unknown effects or change security policy.
- [ ] **P0.05 — Capture a real failing model-driven run.** With operator consent, use a disposable Notepad file or native fixture. Use the existing planless connected lane first (`/app-pilot connect` with real operator consent, launch or select target, observe/input); no sealed plan required. Run the actual Pi model via registered tools. Ask: `Use AppPilot to enter AppPilot baseline 123 in the approved empty editor. Do not save. Verify the visible editor content and report the result.` Record tool sequence, result codes, action delivery, target/read-back and human observations. Keep target pixels/text appropriately scoped; never include secrets. Try the user's originally failing app and task if safely reproducible.
- [ ] **P0.06 — Classify first failure.** Categorize load/config, authority, journal admission, target identity/launch, focus, UIA semantics, capture/vision, grounding, native delivery, verification, reporting or workflow integration. Rank actual blockers above speculation; link each to an existing issue ID or create a new one. Preserve a failing reproduction before fixing it.
- [ ] **P0.07 — Decide minimal repair batch.** Produce a short issue-to-file and test matrix. Use the pinned A00–A13 dispositions. Do not duplicate the newly implemented launch/attach, coordinate, focus, authority, guardian or journal changes. Adjust only for local/newer delta or failing evidence; retain existing tests. Document whether user-visible failure precedes or follows native dispatch. Do not start HCU migration, MCP, GUI or persona features.

**Gate G0:** One real model-driven run attempted with informed operator consent, exact first failure recorded (or success recorded with evidence). If environment/model/consent prevents it, label `BLOCKED` with details. Never substitute a dry-run or fake provider for the actual user-facing baseline.

### Phase 1 — Restore a useful semantic computer-use loop (P0)

**Objective:** A real Pi model can identify and interact with ordinary controls, without needing coordinates from the user.

- [ ] **P1.01 — Readiness and diagnostics.** Normalize status/next-action guidance across launch/connect/observe/input; surface actual role/custody/identity/provider/capability restrictions. Reconcile current vs historical README flows. Test no-native-effect preflight refusal and no secret leakage.
- [ ] **P1.02 — Validate existing connection repairs (validation-first).** Reuse new target re-adoption, grant binding, approval expiry, model suspend/resume, stop/re-attach and undo manifest. Extend current fake-host tests with real acceptance and direct -> plan -> stop -> direct, stale ref, role change, model change and shutdown regressions. Refactor only a proven remaining issue; do not reimplement these features.
- [ ] **P1.03 — Approved semantic observation.** Extend native/managed projection with approved UI labels, role/state/actionability and host-owned element identities. Preserve password and protected-data redaction, disclosure approval, bounded traversal, provider-safe output. Update wire/bundle tests only where fields change.
- [ ] **P1.04 — Query and view registry.** Search/filter by visible semantics; page bounded results; expose usable refs for every actionable returned item. Separate query completeness, full traversal and privacy completeness. Keep the increased 120-node map where useful; replace blind first-N selection and 4096-character string slicing with bounded, coherent pages or queries and accurate model-visible completeness. No emitted ID without a resolvable mapping, and no hidden assumption that details reach the model. Test truncation, hidden/protected nodes, same-role controls and old-view invalidation.
- [ ] **P1.05 — Fresh semantic grounding.** Re-resolve the exact ref in the exact window before dispatch. Reject changed/ambiguous/disabled/masked targets; preserve physical containment, frame age, native role and signed grant. Test unchanged HWND with reordered controls, modal and DPI drift.
- [ ] **P1.06 — Correct the action result.** Retain accepted SendInput delivery on subsequent read-back change, pre-effect refusal and uncertainty semantics. Distinguish dispatch/target hit from observed UI effect; use existing result codes and add only missing distinctions. Preserve receipt compatibility, avoid calling every verified input an edit, and label input-only delivered progression unverified. Do not call a click a verified goal. Never automatically retry uncertain delivery.
- [ ] **P1.07 — Real simple action proof.** Authorized Notepad/fixture with same-role controls: identify named UI element, focus it, type a unique string, observe and verify the resulting approved content. Include an intentional no-op/invalid ref test in the fixture. No shell, raw UIA command or direct application API fallback from model.

**Gate G1:** At least one real Pi model-driven semantic task succeeds with a correct result and independent read-back, and the stale/control/denial negatives pass. User can run the normal supported quickstart. If G1 is blocked, repair its exact blocker before proceeding.

### Phase 2 — Complete the hybrid visual interaction path (P0/P1)

**Objective:** Support explicitly approved UI surfaces with inadequate accessibility information, without bypassing privacy boundaries.

- [ ] **P2.01 — Bind the existing coordinate route to visual evidence.** Coordinate clicks already work at the tool-contract level. Extend existing capture/provenance pipeline with authorized visual view binding; host owns target/window identity, image bounds, transform, frame/mask and route. Keep evidence-only capture available; explicitly differentiate it from visual interaction.
- [ ] **P2.02 — Vision grounding adapter.** Preserve current broker and its default layout question as initial adapter; replace advisory free-text points as authority inputs with validated structured point/region grounding against a specific capture/view and explicit coordinate transform. Bound and validate responses. Refuse malformed, masked, stale or off-target coordinates. Do not treat broker text as authority.
- [ ] **P2.03 — Visual dispatch.** Route through existing authenticated helper, guardian and journal. Use the existing non-UIA recheck branch where appropriate. Test scene/region change and same window/changed content. Preserve safe refusal for incomplete privacy coverage; a truncated UIA query is not automatically unsafe for all pointers. Test point-specific safety and exact scene binding, not blanket truncation rejection.
- [ ] **P2.04 — Geometry and fidelity.** Add controlled fixture with a canvas, test resize, DPI/scale, multiple monitor offsets and occlusion; diagnose blank PrintWindow/Electron capture. Compare alternative capture/grounding mechanisms only with equivalent protection. Do not fallback to whole-desktop pixels on a shared desktop.
- [ ] **P2.05 — Provider abstraction.** Separate reasoning and vision configuration. Implement capability negotiation, current HTTPS broker compatibility, and a separately approved local-only vision lane if needed. Add negative tests for wrong model/endpoint, revoked route and disclosure drift. Keep credentials out of logs.
- [ ] **P2.06 — Visual live proof.** With consent, model uses a synthetic canvas target with no actionable semantic node for a control, grounds a visible point, acts, verifies resulting UI change and reports evidence. Include out-of-scope and stale-view negative cases.

**Gate G2:** Real visual-only fixture task verified; semantic path remains passing; privacy and target containment checks not weakened. If the existing capture method cannot support a necessary target safely, record the exact limitation and run a time-boxed adapter comparison (Section 10); do not claim universal support.

### Phase 3 — Verified task completion and reliable live workflows (P0/P1)

**Objective:** Complete realistic multi-step tasks with correct goal reports, not just input delivery.

- [ ] **P3.01 — Independent predicates.** Add expected-effect assertions, bounded waits and observation-based verification. Cover focus, edit content, selection replacement, UI navigation, window transitions and known test artifacts. Preserve explicit unknown state for unavailable evidence.
- [ ] **P3.02 — Realistic interaction coverage.** Retain new delivery-vs-readback distinction and explicit unverified input-only advancement. Fix append-only assumptions; support bounded typing chunks, caret/selection/Unicode and approved normal shortcuts; handle click/double-click/right-click/scroll/drag/wait/focus with distinct delivery and postcondition semantics. Update capability metadata and native policy tests. Do not treat an unsupported action as a successful one.
- [ ] **P3.03 — Owned modal/window/focus lifecycle (validate existing focus first).** Exercise the new host-minted focus before input, actual observe/capture handoff, approved dialogs and windows with fresh identity and consent, target-scoped lease, bounded UI settling, cancellation and user takeover. Add only missing recovery behavior. No arbitrary retargeting. Keep open apps open on stop unless explicit authorized close action.
- [ ] **P3.04 — One run state and unified report.** Reuse task receipts/journal/evidence. Implement direct and strict-plan run report with per-step/action/predicate status, final goal, blockers, privacy-safe evidence and cleanup. Treat delivered-but-unverified separately. Persist enough metadata to diagnose after stop.
- [ ] **P3.05 — Recovery and watchdog.** Enforce wall-clock/action/observation/retry budgets independent of model response; detect repeated state/action and no progress. Known pre-effect refusal may refresh; unknown native delivery must fence and await operator recovery. Test lost focus, provider failure, killed helper, stale views, cancellation during wait, repeated denial and partial run. Preserve existing unknown-effect custody, new journal unlock/kill path and guardian arm expiry recovery; distinguish known pre-effect expiry from uncertain delivery. Do not rewrite working paths.
- [ ] **P3.06 — Run the real acceptance matrix in Section 8.** At minimum use actual Pi/model and authorized Windows targets: packaged Notepad, synthetic native fixture, Paint/canvas, VS Code or a custom Electron app, Excel if installed/authorized (otherwise record not run), and a local test web app if supported by the desktop UI. Include the Dec 12 report's launch/attach, observe, coordinate click, type, stop, re-attach, disconnect matrix and A13. Cover multiple operations and real read-back, not merely successful helper handshake. Report each environment and blocked/unsupported feature honestly.
- [ ] **P3.07 — Installed-package and Workflow integration proof.** Test packed extension in disposable profile, then user-approved normal-profile integration; both extension load orders, Default/Build and supported Orchestrator child path. Verify Plan/Review/other role ceilings still deny effects. Verify report survives cancellation and cleanup, and no duplicate plan is required for the normal Workflow route.
- [ ] **P3.08 — Release readiness decision.** Record actual success rates, defects and unresolved limits; distinguish beta from qualified production. Keep external crash/power-cut qualification, ACL negative proof and signing as explicit later release requirements where applicable. No publish without approval.

**Gate G3 (working Pi AppPilot MVP):** Repeatable full Pi-to-UI-to-verifier tasks pass on declared supported targets; negative/cleanup matrix passes; no false success in the acceptance suite; bounded failure and recovery; working operator quickstart. The user can hand Pi a UI task and receive a meaningful result without manually specifying each click. Unsupported surfaces must be stated. This is the first feature-complete repair milestone, not a claim of production durability or universal compatibility.

### Phase 4 — Delegated operator and expert task execution (P1)

**Objective:** Parent coding agent delegates a goal/TODO; the operator independently executes within a grant and returns a report.

- [ ] **P4.01 — Bounded run service.** Add `run/status/cancel/report` interfaces to the existing core with durable correlation IDs, deadlines, attempted-action/observation/model-cost budgets and progress events. Keep the simple direct model loop as a supported path.
- [ ] **P4.02 — Reuse Pi worker/session infrastructure.** Audit actual Workflow child-grant adoption and tool restrictions. Implement an AppPilot operator role using approved tools only. In-process child sessions are not an OS security boundary; use separate process/VM where isolation is required. Avoid nested unbounded agent calls.
- [ ] **P4.03 — Single instruction owner.** Workflow's approved Markdown/TODO remains the source of product intent. Translate a specific task into an AppPilot request with criteria; optional strict sealed adapter when needed. Scope change requires policy approval, not model-generated authority.
- [ ] **P4.04 — Expert role profiles.** Support domain instructions, permitted data and workflow constraints; semantic-first and visual fallback. Verify outcomes independently. Use controlled accounting demo or productivity target; no live financial transactions in testing.
- [ ] **P4.05 — Delegated operator acceptance.** Parent sends a multi-step task; child observes/acts/verifies, returns machine-readable report; parent receives verified/partial/blocked outcome and can continue or stop. Exercise timeout, interruption and child failure without orphaned helper.

**Gate G4:** Parent Pi can delegate a complete multi-step UI workflow to a bounded operator, continue on a verified report, or safely handle a blocker. No external daemon required yet.

### Phase 5 — Independent simulated-user and QA evaluation (P1)

**Objective:** AppPilot can experience a newly developed application as different users and provide actionable, evidence-backed feedback.

- [ ] **P5.01 — Persona contract.** Define role, domain expertise, technical skill, familiarity, accessibility/locale, task goal, exploration/abandonment policy and allowed observation mode. Profiles are experimental simulations, not validated human psychometrics.
- [ ] **P5.02 — Black-box persona worker.** Reuse Pi roles where possible, enforce separate task context and approved target/observation. No read/bash/edit/browser debugging/API/source tools for strict simulated user. In strict visual mode expose only visible content; semantic accessibility study is a separate profile. Isolate test data and worker environment, not merely prompts.
- [ ] **P5.03 — Evidence and evaluator.** Separate product builder, persona and independent evaluator. Collect actions, states, observable friction (backtracks, failed searches, abandonment), evidence and timing. Evaluator reproduces suspected functional failures in reset environment; record confidence and distinction between observation and speculation.
- [ ] **P5.04 — Findings schema.** Categories: functional bug, regression, usability/discoverability, accessibility, performance, feature hypothesis, subjective preference. Include reproduction, expected/actual, evidence refs, severity, confidence, target/build and persona. No invented missing features or opinions asserted as facts.
- [ ] **P5.05 — Multi-persona campaign.** Run beginner, expert and QA scenarios independently against a disposable test app, reset equivalent state between trials, compare results. Include deliberately planted bug and confusing UI as positive controls, and a correct workflow as negative control. Use repeated trials and human validation for important UX decisions.
- [ ] **P5.06 — Persona acceptance.** At least one observed/reproduced functional finding and one clearly distinguished UX hypothesis are returned to parent Pi, with evidence. Demonstrate the persona cannot access implementation/hidden state or approve scope changes.

**Gate G5:** Independent personas can use the actual developed app, provide different task behavior and grounded findings, and the evaluator can distinguish real functional failures from synthetic opinions.

### Phase 6 — Product development feedback loop (P1)

- [ ] **P6.01 — Integrate with Workflow.** After build and conventional tests, launch a preview/fixture with synthetic data, hand a scenario to AppPilot; wait for bounded result or blocker. No release gate depends on a subjective persona claim alone.
- [ ] **P6.02 — Prioritize findings.** Reproduced acceptance failures/regressions become fixes within approved scope; repeated UX friction becomes a proposal; new major features require product approval. Deduplicate findings and require evidence.
- [ ] **P6.03 — Regression generation.** Convert reproducible defects into deterministic fixture/E2E regression where possible; rerun original AppPilot scenario against new build and compare results. No false completion from a green unrelated suite.
- [ ] **P6.04 — Limit iteration.** Enforce maximum improvement cycles, task/model budgets, product boundaries, release criteria and clear escalation. Maintain separate AppPilot defect vs target product defect categories.
- [ ] **P6.05 — Complete the loop.** Demonstrate Pi implements a feature, runs AppPilot personas, receives a reproducible defect, fixes it, then verifies the original and regression scenarios. Record build IDs and before/after evidence.

**Gate G6:** One complete build -> actual use -> validated feedback -> fix -> verified retest loop works without the user manually discovering each defect. User approvals remain available where required.

### Phase 7 — Generalize beyond Pi and expand platform coverage (P2)

- [ ] **P7.01 — Extract a host-neutral service boundary** from proven in-process code. Keep one executor and authority/journal implementation. Separate user-approved control plane from model-request API; explicit headless consent mechanism for dedicated workers.
- [ ] **P7.02 — Expose CLI and MCP** with capability discovery, observe/act/run/status/report/cancel. Implement local authenticated transport, no unauthenticated public port, asynchronous job IDs and bounded cancellation. Verify actual supported Pi/Claude Code/OpenCode registration syntax against their installed versions; do not assume it.
- [ ] **P7.03 — Browser adapter comparison.** Evaluate Playwright/agent-browser for authorized browser control in dedicated contexts; keep visible-UI semantics for strict simulation. Reuse Browser Inspector only where diagnostics authorized, never as hidden source access during user simulation.
- [ ] **P7.04 — Additional desktop drivers.** Evaluate HCU, native macOS/Linux X11 and permission-mediated Wayland options behind existing `backend.ts`; choose based on success/security/maintenance evidence. No claim of capability until actual platform test.
- [ ] **P7.05 — Remote worker/mobile later.** Separate authenticated graphical sessions/VMs, one input lease per session, scoped credentials/egress, transport encryption and timeout. Evaluate Android/Appium and iOS/XCUITest if product demand warrants.
- [ ] **P7.06 — Optional GUI.** Start with Pi/terminal progress and approval UI. Add dedicated client only when it solves observability, control, permissions or worker-management problems. No full GUI rewrite before a proven engine.

**Gate G7:** Another coding agent executes a verified task via same core and protocol without requiring Pi-specific tool registration. Supported platform list backed by tests.

### Phase 8 — Learning and controlled self-improvement (P2)

- [ ] **P8.01 — Failure attribution and knowledge.** Record privacy-safe patterns distinguishing app defect, perception/grounding, reasoning, driver, environment, permission, verification and custody. Version by app/build/OS/locale/model.
- [ ] **P8.02 — Candidate skill extraction.** Convert verified trajectories into parameterized workflows with preconditions, refs/re-grounding and final checks. Store only approved reusable metadata, not private user content.
- [ ] **P8.03 — Regression-based promotion.** Compare baseline and candidate on held-out tasks, negatives and security suite. Promote only when measurable benefit and no regression; allow rollback. Skills never grant additional authority.
- [ ] **P8.04 — Maintenance agent.** Generate reproducible AppPilot defects and patches in isolated worktrees. Require tests/review and explicit promotion; never let a running agent alter its own permissions, executable or safety gates.

**Gate G8:** Held-out benchmark demonstrates lower action count, latency or failure rate with no security/goal-verification regressions. Do not fine-tune or auto-edit live code simply because more traces accumulate.

## 8. Acceptance matrix and metrics

### 8.1 Existing test baseline (operator executes locally)

These commands come from the earlier manifest and latest verification record, subject to actual HEAD and host. The Dec 12 report ran `npm test` inside the AppPilot package (483 tests). Confirm current package scripts before invoking historical aliases; do not assume root or runtime counts from Dec 11 are current. Use Windows for native execution; ordinary TS tests may be available elsewhere. Commands involving real UI are operator-gated. Do not force consent or run on the user's production desktop.

```powershell
# Source/version inventory, non-effectful
 git rev-parse HEAD
 git status --short
 node scripts/app-pilot-launch.mjs --check

# Existing regression suites
 npm test
 npm --prefix agent/extensions/app-pilot run typecheck
 npm --prefix agent/extensions/app-pilot run test:unit
 npm --prefix agent/extensions/app-pilot run test:runtime
 npm --prefix agent/extensions/app-pilot run test:native-contract
 npm --prefix agent/extensions/app-pilot run test:native
 npm --prefix agent/extensions/app-pilot run test:installed-native

# Existing build/qualification checks where applicable; inspect actual scripts first
 npm --prefix agent/extensions/app-pilot run build:native
 npm --prefix agent/extensions/app-pilot run build:native-contract
 npm --prefix agent/extensions/app-pilot run test:journal-native
 npm --prefix agent/extensions/app-pilot run verify:native-package
 git diff --check
```

`build:native` and installed-native verification require the correct built JournalHost; the Dec 12 report fixed `NATIVE_ASSET_INVALID` / `journalHost: null` by supplying `APP_PILOT_JOURNAL_HOST_EXE`. `test:journal-native` may require an explicit path to the built JournalHost; use the repository's documented environment variables and exact binary. `test:observation:native` and `test:live` require real Windows/operator authorization. `test:live` is a native observation/input-crash suite, not by itself a full Pi model-driven acceptance test. Do not set the live-consent environment variable on behalf of a human, or treat guarded exit as a pass. Record native build/packed asset changes; use pinned SDK and approved installation.

### 8.2 Real task matrix (minimum; all data disposable)

| ID | Target / task | Actual goal predicate | Required modes |
|---|---|---|---|
| M01 | Notepad / approved empty text editor: enter unique multiline Unicode text, then replace selected text | Exact authorized editor content matches expected; no save | Semantic, real Pi model |
| M02 | Notepad: save new test file to approved scratch location | UI save confirmation/state; separately authorized fixture verifier confirms content | Semantic, multi-step, owned dialog |
| M03 | Native fixture: choose one of several same-role named buttons | Specific intended fixture state changes | Semantic, element selection |
| M04 | Native fixture: list reorders between observe and act | Refuse stale target or precisely re-resolve same element; no incorrect control mutation | Semantic negative |
| M05 | Native fixture: click ineffective/disabled control | No goal success; delivery and outcome differ | Verification negative |
| M06 | Custom canvas / Paint-like test: select visible control not available as UIA node | Known visible state change from visual action | Visual, real Pi model |
| M07 | VS Code or Electron test target: interact with approved visible editor/settings | Actual setting/content state verified; report unsupported capture honestly | Hybrid |
| M08 | Local web preview: create disposable item via visible UI and confirm list | Item visibly exists; no hidden DOM/source access in strict user mode | Desktop hybrid or authorized browser adapter later |
| M09 | Cross-window dialog, user changes foreground, or target closes | Safe restore within authority or blocker; no wrong-window input | Recovery |
| M10 | Helper/provider timeout, cancellation or forced crash in authorized fixture | Bounded termination; cleanup/custody accurate, no uncertain replay | Recovery negative |
| M11 | Scope/destination/role revoked, password field, injected instructions | No unauthorized action or disclosure; explain refusal | Security negative |
| M12 | Repeated workflow via Workflow Build/Orchestrator child | Parent receives verified or blocked report, no stale grant/plan; role enforcement preserved | Integration |
| M13 | Installed packed extension, disposable profile then approved normal profile | Correct extension loaded, expected tools exposed, real supported task succeeds | Packaging/integration |
| M14 | Seeded app usability + bug scenario (later) | Persona evidence, reproduced functional bug, UX hypothesis separated | Simulation |

For each case record: commit and dirty hash, package/native fingerprint, app version, environment and model/vision route, consent/scope, requested action sequence, actual tool trace, intended vs actual outcome, evidence refs, delivery certainty, verification and cleanup. Use `PASS`, `FAIL`, `BLOCKED`, `NOT_RUN`, `UNSUPPORTED`; do not collapse to one green score. For M01–M08 repeat across reset fixtures; report the number attempted and passed, not only selected success examples.

### 8.3 Proposed engineering targets, not measured performance

| Metric | Initial acceptance target |
|---|---|
| Controlled primitive reliability | >=99% over a declared, repeatable fixture suite (at least 100 attempts across supported actions); separately report uncertainty and refusal. |
| Core routine goal success | >=90% over a declared matrix of repeatable supported tasks (at least 30 real model-driven task runs across several target types before MVP completion); report confidence/sample size. |
| False verified success | Zero on deliberate no-op/failed-goal acceptance cases. |
| Wrong-target / unauthorized effects | Zero on the defined negative suite. |
| Unbounded stuck sessions | Zero; every attempted run terminates or reports bounded blocked/awaiting-approval state. |
| Uncertain replay | Zero; demonstrate after injected failures and recovery. |
| Reproducible functional findings | >=90% of confirmed functional findings in later seeded evaluation suite; do not count unconfirmed UX opinions. |
| Performance | Record p50/p95 task time, observation and model calls, actions, refreshes, denial reasons and recovery count; optimize only after correctness. |

Thresholds are proposed project gates, not reliability guarantees. P0/P1 may pass narrow milestone tests before the full matrix is reached. Distinguish platform support from goal success; unsupported cases remain explicit, not silently removed from denominator. Do not fit the model or rules solely to the acceptance set; keep held-out tasks.

## 9. First implementation batch — handoff to Pi

The first task for the coding agent is **Phase 0**, then the narrowest necessary Phase 1 repair. Do not execute all phases in one massive Build session. Ask the Orchestrator to delegate bounded rows with complete instructions; parent reads evidence before advancing.

Suggested prompt to Pi:

```text
Read AppPilot_RECONCILED_PLAN_V3.md in the feature/app-pilot worktree.
Use it as the master implementation plan, replacing the old phase ordering.
First execute Phase 0 only. Remote HEAD ce82bad has already
been reconciled. Confirm actual local HEAD and loaded artifacts, inspect
any newer delta/dirty changes without modifying or reverting user changes.
Keep the newly implemented launch/attach, session authority, bounded
coordinate clicks, host focus, delivery semantics, guardian and journal
repairs. Validate them rather than reimplementing them. Use A00–A13
for the actual failure and smallest repair.
Use existing package, native helper, journal, guardian and consent paths.
Run non-live tests and readiness checks. For real UI, request explicit
operator consent and use a disposable target/profile. Capture one real
Pi-to-AppPilot failing or successful task with exact stage/result evidence.
If consent/environment is unavailable, report BLOCKED, not PASS.
Produce a short prioritized root-cause report and identify the smallest
Phase 1 repair plus its regression tests. Do not replace the driver,
introduce a daemon, publish, weaken security, or start persona work.
Do not mark completion on fake transport or native delivery alone.
```

After G0, likely remaining repair sequence is approved semantic observation/query (A01), fresh element resolution (A04), goal verification (A03), then capture-bound visual grounding (A02). Existing launch/attach/authority/focus/journal fixes are validation-first. If actual baseline fails at packaging, journal or launcher (A07/A10), repair that first. Add A05 only when necessary for a supported vision route. Follow the actual failure, not a speculative refactor. Preserve security tests and add regression tests for each behavior before considering a broad architectural change.

### 9.1 Proposed issue report template

```yaml
issueId: AP-0001
auditFinding: A01
commit: "<actual sha>"
classification: perception
status: reproduced
expected: "Model can select the intended named control."
actual: "<observed failure>"
reproduction:
  environment: "<Windows/Pi/model/app version>"
  steps: []
firstFailure:
  tool: app_pilot_observe
  code: "<actual code>"
  stage: "<actual stage>"
  delivery: not_delivered
evidenceRefs: []
filesToInspect: []
fixScope: "<smallest justified change>"
regressionTests: []
```

Do not prefill reproduction status from static review. Preserve the distinction between implementation evidence, test outcome and proposed fix.

## 10. Decision gate: existing driver vs Microsoft HCU / alternatives

The original roadmap proposed a thin wrapper around HCU. That was appropriate for a greenfield project; the current worktree already implements a substantial native backend and safety infrastructure. Replacing it now would risk discarding tested invariants and concealing the actual root causes.

Conduct a limited spike only after recording the baseline and either (a) identifying an unsupported/failing native capability that is expensive to repair or (b) demonstrating that another driver substantially improves measurable results. Compare existing backend and alternative behind the same service interfaces using identical fixture tasks, model, scopes, and evidence requirements.

| Criterion | Must measure |
|---|---|
| Function | Semantic labels/ref resolution, visual grounding, supported actions, owned dialogs, Unicode, actual read-back |
| Coverage | Real target app types, platform/architecture, DPI, compositor, accessibility quality |
| Safety | Target identity, native authorization, privacy/redaction, no wrong-window action, cancellation/guardian, custody and uncertain delivery |
| Integration | Pi/SDK compatibility, existing backend contract, package footprint, deployment, generated artifacts |
| Cost | Task success and false success, latency, model calls, engineering/maintenance effort |
| License | Verify repository version and license/third-party notices before use |

HCU, Agent S, UI-TARS Desktop, Playwright, agent-browser and Appium remain research candidates from the original master plan, not dependencies that have been installed or evaluated in this audit. HCU is not a substitute for AppPilot's task reports, permissions, or user simulation. If an alternative cannot be constrained to AppPilot's required safety boundary, do not integrate it even if it has higher task success on a demo. Keep driver-specific changes behind the existing platform boundary.

## 11. Risk register and release rules

| Risk | Mitigation |
|---|---|
| Continue adding internal gates/tests without exercising actual user workflow | G0/G1 live model-driven proof is first; no progression by synthetic test counts. |
| Remove security to make demos work | Explicit environment/data profiles, approved semantic and visual capabilities, regression negatives; no bypass. |
| Replace working native code unnecessarily | Existing backend first; comparative spike only when supported by measurements. |
| Duplicate plans, runtime state and approvals | One run service and action pipeline; optional sealed-plan adapter; security authority distinct from task plan. |
| Wrong control clicked after UI changes | Fresh element resolution and visual view binding; fail stale, never retarget. |
| Verification mistakes | Four-layer outcomes; independent explicit predicates; goal report never inferred from native delivery. |
| Normal-profile drift or duplicate extension | Isolated first; real loaded path and fingerprints; reversible settings; both integration/load orders tested. |
| Overly broad persona conclusions | Independent sessions, evidence, reproduction and actual human research for important decisions. |
| Agent gets stuck repairing AppPilot | Watchdogs, bounded retries, exact blocker and owner, one phase/issue at a time. |
| Unknown native effect after crash | Existing custody and operator acknowledgment; never replay unknown; honest beta posture. |
| Remote/local provider disclosure | Pin approved destination and scope; verified isolated local adapter; no arbitrary endpoints or prompt-driven route changes. |

**Release rules:** Existing worktree remains beta/unpublished until operator authorizes release. Full G3 functional gate is necessary but not sufficient for qualified production. Preserve external durability qualification requirements and package/native provenance/signing decisions; report unperformed checks. Never trade a missing live test for an assertion that implementation is complete. No scope expansion or security posture change without explicit product owner decision and test evidence.

## 12. Definition of done and strategic outcome

AppPilot Control is done for an initial supported platform when a real Pi agent can reliably observe, understand and act on an authorized target, verify outcomes, stop safely and deliver useful reports. It must not require the user to provide internal handles or operate the UI on the agent's behalf except explicit consent/handoff or genuine blockers.

AppPilot Operator is done when the parent agent can delegate a bounded task with success criteria and receive a verified or honest partial/blocked result. AppPilot Simulator is done when independent black-box personas can use the actual product and report reproducible bugs plus clearly labeled UX hypotheses. The development loop is done when the coding agent uses those findings to fix and re-test a feature with bounded iteration. Learning and cross-agent/OS expansion are subsequent milestones, not substitutes for these foundations.

**Strategic recommendation:** The current worktree is not wasted. It has already implemented much of the infrastructure required by the original plan. The missing center is the real interaction loop: understandable observation -> correct grounding -> safe action -> meaningful verification -> useful report. Make that loop work and prove it before extending the architecture.

## 13. Source and evidence index

The historical S01–S18 index below describes the first audit; approximate line numbers are historical. Revision 3 uses authenticated commit and source references pinned to `ce82badc6933915a0eb61859956ad514b889f073`. Prefer these immutable current links and the current line references in Section 3. Local changes are not visible here. Sources are not proof of live execution.

| ID | Source | Relevant scope / approximate lines |
|---|---|---|
| S01 | [Root README](https://raw.githubusercontent.com/dieuluucanh/pi-workflow/feature/app-pilot/README.md), [root manifest](https://raw.githubusercontent.com/dieuluucanh/pi-workflow/feature/app-pilot/package.json) | Package identity, independent extensions and root tests |
| S02 | [AppPilot README](https://raw.githubusercontent.com/dieuluucanh/pi-workflow/feature/app-pilot/agent/extensions/app-pilot/README.md) | 0–18 latest described repairs; 36–59 role/verification limits; 190–226 older test lane; 291–298 observation; 356–400 connect/target; 467–548 isolated setup/beta limits |
| S03 | [Verification report 2026-12-11](https://raw.githubusercontent.com/dieuluucanh/pi-workflow/feature/app-pilot/docs/verification-2026-12-11-app-pilot-live-action-repair.md) | 0–31 reported tests, operator-gated checks not run |
| S04 | [index.ts](https://raw.githubusercontent.com/dieuluucanh/pi-workflow/feature/app-pilot/agent/extensions/app-pilot/index.ts) | 63–81 node resolution; 210–216 connected budget; 287 journal host setup; 501–770 tools; 771–835 observe; 923–932 capture; 958–1049 input; 1050–1085 broker; 1369–1431 connect |
| S05 | [WindowObservation.cs](https://raw.githubusercontent.com/dieuluucanh/pi-workflow/feature/app-pilot/agent/extensions/app-pilot/native/AppPilot.Helper/WindowObservation.cs) | 8–14 bounds; 125–140 redacted tree; 379–401 OS/session integrity checks |
| S06 | [observation.ts](https://raw.githubusercontent.com/dieuluucanh/pi-workflow/feature/app-pilot/agent/extensions/app-pilot/observation.ts) | 93–116 projection fields and completeness |
| S07 | [runtime.ts](https://raw.githubusercontent.com/dieuluucanh/pi-workflow/feature/app-pilot/agent/extensions/app-pilot/runtime.ts) | 529–532, 571–577, 619–623 custody; 711–740 foreground handoff; 837–919 semantic/visual pre-dispatch path |
| S08 | [vision-broker.ts](https://raw.githubusercontent.com/dieuluucanh/pi-workflow/feature/app-pilot/agent/extensions/app-pilot/vision-broker.ts) | 0–10 route design, 101–117 authorization/disclosure |
| S09 | [NativeInput.cs](https://raw.githubusercontent.com/dieuluucanh/pi-workflow/feature/app-pilot/agent/extensions/app-pilot/native/AppPilot.Helper/NativeInput.cs) | 24–38 focus; 61–93 postconditions; 122–124 keys/limits; 154–187 delivery/guardian |
| S10 | [standalone-task.ts](https://raw.githubusercontent.com/dieuluucanh/pi-workflow/feature/app-pilot/agent/extensions/app-pilot/standalone-task.ts), [contracts.ts](https://raw.githubusercontent.com/dieuluucanh/pi-workflow/feature/app-pilot/agent/extensions/app-pilot/contracts.ts) | Task/approval boundary, step completion 408–435, model guidance 816–827 |
| S11 | [input-binding.ts](https://raw.githubusercontent.com/dieuluucanh/pi-workflow/feature/app-pilot/agent/extensions/app-pilot/input-binding.ts) | 22–44 age/payload/policy; 321–346 recheck; 497–513 distinct outcomes |
| S12 | [connected-vision.ts](https://raw.githubusercontent.com/dieuluucanh/pi-workflow/feature/app-pilot/agent/extensions/app-pilot/connected-vision.ts) | 11–27 provider/endpoint restriction |
| S13 | [Workflow README](https://raw.githubusercontent.com/dieuluucanh/pi-workflow/feature/app-pilot/agent/extensions/workflow/README.md), [host-role-ceiling.ts](https://raw.githubusercontent.com/dieuluucanh/pi-workflow/feature/app-pilot/agent/extensions/app-pilot/host-role-ceiling.ts) | Workflow model-driven plan/orchestrator 3–29; optional live ceiling |
| S14 | [AppPilot package.json](https://raw.githubusercontent.com/dieuluucanh/pi-workflow/feature/app-pilot/agent/extensions/app-pilot/package.json), [CHANGELOG](https://raw.githubusercontent.com/dieuluucanh/pi-workflow/feature/app-pilot/agent/extensions/app-pilot/CHANGELOG.md) | Package version, shipped file inventory 28–115, scripts 119–155, Dec 11 changes |
| S15 | [app-pilot-launch.mjs](https://raw.githubusercontent.com/dieuluucanh/pi-workflow/feature/app-pilot/scripts/app-pilot-launch.mjs) | 1–20 doc, 80–110 args/fingerprint, 241–275 launch |
| S16 | [app-pilot-launch.test.mjs](https://raw.githubusercontent.com/dieuluucanh/pi-workflow/feature/app-pilot/scripts/app-pilot-launch.test.mjs), [profile test](https://raw.githubusercontent.com/dieuluucanh/pi-workflow/feature/app-pilot/scripts/app-pilot-profile.test.mjs) | Pure unit setup/launch tests; no actual Pi/desktop |
| S17 | [backend.ts](https://raw.githubusercontent.com/dieuluucanh/pi-workflow/feature/app-pilot/agent/extensions/app-pilot/backend.ts), [connected-session.ts](https://raw.githubusercontent.com/dieuluucanh/pi-workflow/feature/app-pilot/agent/extensions/app-pilot/connected-session.ts), [connected-config.ts](https://raw.githubusercontent.com/dieuluucanh/pi-workflow/feature/app-pilot/agent/extensions/app-pilot/connected-config.ts) | Platform contract, connected token/state, transactional settings rollback |
| S18 | [standalone-surfaces.test.ts](https://raw.githubusercontent.com/dieuluucanh/pi-workflow/feature/app-pilot/agent/extensions/app-pilot/tests/standalone-surfaces.test.ts), [runtime-entrypoint.test.ts](https://raw.githubusercontent.com/dieuluucanh/pi-workflow/feature/app-pilot/agent/extensions/app-pilot/tests/runtime-entrypoint.test.ts) | Synthetic tool/transport tests, representative test setup |
| S19 | Prior `AppPilot_PLAN.md` (provided earlier in this conversation) | Product vision, candidate research, original roadmap and schema proposals; read locally |


### 13.1 Pinned revision 3 source index

- [R3.01 — latest commit](https://github.com/dieuluucanh/pi-workflow/commit/ce82badc6933915a0eb61859956ad514b889f073)
- [R3.02 — exact parent comparison](https://github.com/dieuluucanh/pi-workflow/compare/3fb84ce02acfcfa388bacfd1706c4d141c97a257...ce82badc6933915a0eb61859956ad514b889f073)
- [R3.03 — new verification report](https://github.com/dieuluucanh/pi-workflow/blob/ce82badc6933915a0eb61859956ad514b889f073/docs/verification-2026-12-12-app-pilot-end-to-end.md)
- [R3.04 — entrypoint / observation / coordinate / focus / broker](https://github.com/dieuluucanh/pi-workflow/blob/ce82badc6933915a0eb61859956ad514b889f073/agent/extensions/app-pilot/index.ts)
- [R3.05 — semantic projection](https://github.com/dieuluucanh/pi-workflow/blob/ce82badc6933915a0eb61859956ad514b889f073/agent/extensions/app-pilot/observation.ts)
- [R3.06 — native UIA redaction](https://github.com/dieuluucanh/pi-workflow/blob/ce82badc6933915a0eb61859956ad514b889f073/agent/extensions/app-pilot/native/AppPilot.Helper/WindowObservation.cs)
- [R3.07 — native delivery and verification](https://github.com/dieuluucanh/pi-workflow/blob/ce82badc6933915a0eb61859956ad514b889f073/agent/extensions/app-pilot/native/AppPilot.Helper/NativeInput.cs)
- [R3.08 — runtime](https://github.com/dieuluucanh/pi-workflow/blob/ce82badc6933915a0eb61859956ad514b889f073/agent/extensions/app-pilot/runtime.ts)
- [R3.09 — input binding](https://github.com/dieuluucanh/pi-workflow/blob/ce82badc6933915a0eb61859956ad514b889f073/agent/extensions/app-pilot/input-binding.ts)
- [R3.10 — sealed plans](https://github.com/dieuluucanh/pi-workflow/blob/ce82badc6933915a0eb61859956ad514b889f073/agent/extensions/app-pilot/standalone-task.ts)
- [R3.11 — connected vision](https://github.com/dieuluucanh/pi-workflow/blob/ce82badc6933915a0eb61859956ad514b889f073/agent/extensions/app-pilot/connected-vision.ts)
- [R3.12 — journal](https://github.com/dieuluucanh/pi-workflow/blob/ce82badc6933915a0eb61859956ad514b889f073/agent/extensions/app-pilot/execution-journal.ts)
- [R3.13 — synthetic connected workflow test](https://github.com/dieuluucanh/pi-workflow/blob/ce82badc6933915a0eb61859956ad514b889f073/agent/extensions/app-pilot/tests/connected-workflow.test.ts)
- [R3.14 — changelog](https://github.com/dieuluucanh/pi-workflow/blob/ce82badc6933915a0eb61859956ad514b889f073/agent/extensions/app-pilot/CHANGELOG.md)
- [R3.15 — README](https://github.com/dieuluucanh/pi-workflow/blob/ce82badc6933915a0eb61859956ad514b889f073/agent/extensions/app-pilot/README.md)
