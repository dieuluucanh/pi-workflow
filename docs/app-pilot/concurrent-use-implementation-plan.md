# AppPilot follow-up implementation plan

**18 December 2026 · Engineering handoff after Pi session `01a2895a`**  
[Whitepaper](whitepaper.md) · [Roadmap](roadmap.md) · [Original repair plan](repair-plan.md) · [Pi's implementation evidence](repair-evidence-2026-12-18.md)

## Decision for the next Pi session

**Enforce concurrent use in production dispatch. Continue through a working backend and a two-app test.** The user's requirement settles the policy question raised at the end of the Pi session. This will disable the current shared foreground path for normal use until a compatible route is qualified. Returning `CONCURRENT_USE_UNSUPPORTED` everywhere is only an intermediate repair.

The original R3 defines the experience, a candidate architecture and acceptance criteria. It left the dispatch boundary, lifecycle, native changes, failure handling and build sequence for the implementer to design. This document specifies those decisions. It updates R3 and the intersecting work in R0–R10. Keep the earlier acceptance criteria.

> **Instruction to paste into Pi Terminal**  
> Read `docs/app-pilot/concurrent-use-implementation-plan.md` and the product contract. Preserve the staged changes. Implement batches 1–8 in dependency order, including enforcement on real paths, local backend code, independent reservation and release, the isolated worker adapter and the two-app harness. Start with failing tests. Do all offline work that is possible, including production code behind unqualified routes. Do not stop after adding interfaces, mocks or a refusal. Keep all live desktop, provider and operator trials for a later authorized session. For each blocked trial, continue independent batches and give me exact instructions using commands that actually exist. Never route a local document to a different instance, borrow my foreground, or require me to stay off the keyboard or mouse.

### Current status

Reviewed the requests and final handoff in Pi session `01a2895a-61e5-7400-a45e-c2711b074d94`, the staged diff and the current source. The baseline is `3d23191eb266f20d4c42850b13e8c200ad92adda` plus 30 staged files. The raw staged diff SHA-256 is `252d00c0aad0734ef291e70c8a3b7f5f8907f5ca5f2f5afae4ca911093bafd28`. The tracked working tree matched the index at review.

| Area | What Pi achieved | What remains |
| --- | --- | --- |
| R0 diagnostics | Opt-in trace, validation and ten historical fixtures | Connect actual build, prompt, guardian, reservation, dispatch and journal events to a retrievable host report. |
| R1 probe | The production authorizer now permits enumeration for a signed probe without UI or pixel access. | Retain the regression. Prove the complete installed model journey. |
| R2 input ownership | Distinct mouse identities, corrected crash barrier, protected recipient checks and separation of lifecycle actions from injected input | Test late events, slow UIA, true worker death and release. No live crash result was supplied. |
| R3 concurrent use | Support flags, refusal function, earlier shield attempts in standalone and connected paths | **Absent from dispatch.** No qualified local background control, isolated worker or independently proved app reservation. |
| R4 approval | More validation after awaited confirmation and clearer refusals | The historical first cause remains unknown. Correlate loss across the actual confirmation path. |
| R5–R7 | Better launch delivery and stop reports, focus causes and read-back checks | Pre-create admission, truthful release, an end-to-end run record and final goal proof remain incomplete. |
| R8–R10 | Existing observation, visual, Workflow and packaging foundations | Real semantic and visual actions, managed execution, installed qualification and comparison remain open. Director work stays in its separate tree. |

**Independent verification in this review.** TypeScript typecheck and 207 focused tests passed. The existing debug test executable passed `--input-policy-only`, including its source-test preamble. In-memory C# checks compiled from current sources returned `WireProbe` with enumeration allowed and observe/capture denied. Each of five tagged mouse buttons registered one held and one releasable item. This verifies the two earlier defects at the tested boundaries. Pi's broader test counts remain Pi-reported. No live target, real prompt, VM or provider trial was run.

**Build discrepancy.** The current launcher computes `3f2979da362b20b3`. Pi's record reports `5a5cffafbb18a25d`. The helper EXE, DLL, JournalHost and manifest hashes match the record. Reconcile the remaining input to the launcher ID, including the extension entry and timing of later edits. The evidence also predates the final staging state. Record both the loaded code and the distributed artifact before repeating a live test. The earlier launcher check used a disabled profile. It says nothing conclusive about the active Pi Preview profile.

## Findings requiring changes

Paths are relative to [agent/extensions/app-pilot](../../agent/extensions/app-pilot/). Prefer the named functions over line numbers as the branch moves.

| Priority | Finding | Required correction |
| --- | --- | --- |
| P0 | [backend.ts](../../agent/extensions/app-pilot/backend.ts) defines `concurrentUseRefusal`. Only platform tests call it. Its OR condition would permit a request if either backend were qualified, regardless of which backend would execute it. | Bind admission to one environment, target, operation and requested semantics. A qualified worker cannot unlock a local action. |
| P0 | [index.ts](../../agent/extensions/app-pilot/index.ts) calls `launchForConfirmation` before checking the actual connected app match and adopting authority. Observe/capture start the helper before shielding. `protocol.ts` starts the global input guardian for ordinary native work. | Gate creation and activation before effects. A local semantic read must never start the global guardian, scan held keys or seize focus. |
| P0 | `armConnectedShield` returns true for a missing runtime, grant, client or target. `runtime.armTargetShield` returns true without a cleanup guardian. Disarm swallows failure and publishes idle. | Separate test doubles from real authority. Require an acknowledged reservation for mutations. Treat failed release as unresolved. |
| P0 | `InputGuardianHost.cs` checks foreground HWND for keys and hit-process PID for mouse. `GuardianShieldPolicy.IsShieldBypassKey` lets plain Tab through in the offline check. `NativeInput.cs` still raises the window and sends global events. | A shield cannot deliver independent input. Retire this path from shared-desktop execution. Preserve emergency controls and test full key/button pairs across window changes. |
| P0 | The new second `Prepare` runs after the one-second arm is consumed. The hook ignores late tagged events before ledger accounting. A slow provider could leave a delivered down or up unaccounted for. | Test a delayed provider and a delayed callback separately. Revalidate before send, reject stale arms and preserve release accounting or uncertainty. Do not lengthen every timeout. |
| P1 | `RuntimeIdOf` can return an empty value. The type comparator tests equality to prior text plus input. The text read caps TextPattern at 8192 characters. | Establish the intended editor, complete value, initial state and document identity. Equality on a prefix or an already wrong but stable recipient cannot verify the goal. |
| P1 | `runtime.ts` defaults the trace build to `unreported`. Guardian loss is forwarded without the detailed cause. `supportTraceReport` has no operator-facing retrieval path in the reviewed code. | Supply real identity, first-cause events and an opt-in host-only report that survives retirement. A fixture history alone cannot diagnose the next live run. |

## Scope of the redesign

Keep the model-facing AppPilot tools, Pi's decision loop, Workflow role checks, grant authority, journal, privacy rules, packaging and existing Windows driver. Split **how an action executes** from **whether the user authorized it**. Keep one task lifecycle and one final report. The following files, types, codes and commands marked as new are proposed work.

| Request | Intended execution | If that execution is unavailable |
| --- | --- | --- |
| Enter literal text in this existing local blank document | Exact background UI Automation operation with an independently proved local reservation | Explain the missing local capability. Leave the same document untouched. |
| Exercise actual keystrokes, keyboard shortcuts or drag on this existing local window | Only a proven target-addressed method with the requested event fidelity | Refuse. Never substitute a value assignment or switch to a guest. |
| Launch a fresh app in an explicitly approved isolated environment | Real app and existing foreground driver inside that environment | Refuse when the worker or its isolation proof is absent. |
| Inspect an approved existing UI without changing it | A target-only read path without input hooks, focus change or global capture | Passive diagnostics remain available. For a multi-step task, check the requested write path before gathering unnecessary data. |

**Environment choice.** Start with the existing local window. The review shell reported Windows edition ID `Core`, build 26300 and no `Get-VM` command. Do not assume Hyper-V is installed or require a Windows upgrade. Microsoft limits the [Hyper-V role on Windows clients](https://learn.microsoft.com/en-us/windows-server/virtualization/hyper-v/get-started/Install-Hyper-V). Make the isolated worker usable in a separately provisioned Windows guest or test machine. No environment installation or profile mutation is part of the offline work.

## Implementation batches

### 1 · Bind a route and enforce it before side effects

**Change** `backend.ts`, `windows-backend.ts`, `runtime.ts`, `index.ts`, `launch-flow.ts`, `contracts.ts`. Add a pure `execution-route.ts`. Keep native resource access out of the platform-neutral and hosted closures.

1. Write integration tests using actual registered tools and spies on process creation, packaged activation, helper spawn, hook installation, focus, UIA writes, input and provider disclosure. With today's descriptor and a valid grant, require zero calls to those ports for an unsupported journey. Verify status, denial reporting, stop, disconnect and recovery still work.
2. Replace the global yes/no test with a closed decision over one requested action. The following is a proposed minimum internal shape. Only the host can mint a route. No model tool accepts a capability claim, environment handle or lease.

```ts
type Place = "existing-local" | "approved-worker"
type Method = "local-uia" | "worker-ui"
type Semantics = "inspect" | "set-empty-text" | "keystrokes" | "pointer" | "lifecycle"
type Need = Readonly<{
  place: Place
  operation: string
  semantics: Semantics
  targetRef: string
  environmentId: string
  generation: string
}>
type Decision =
  | { allowed: false, code: string, stage: string }
  | { allowed: true, method: Method, routeRef: string, evidenceRevision: string }
```

3. Build the support key from method, host and worker build, OS, app and control class/version, operation, semantics and exclusion method. Keep `unsupported`, `experimental` and `qualified` separate. Unknown fields, missing proof or unverified observation deny. Static support never replaces live authority. Never infer support from a file existing or from the model's provider.
4. At tool entry resolve the requested place and semantics. Apply the same decision before `startNativeHelper`, `focusTarget`, `admitNativeProbe`, `admitNativeGrant`, `admitNativeInput`, capture, disclosure and native dispatch. Cover direct callers of `createAppPilotNodeCapabilityFactory` and the hosted path. Use an opaque host-owned handle linked to runtime generation. Invalidate on revocation, model/role, environment, target or route change.
5. Before `launchForConfirmation` check the exact catalog entry, user launch intent, connected allowlist or explicit human approval, role, deadline, capacity, custody and qualified place. Pass an authorization callback into both classic creation and packaged activation. Recheck immediately before the OS call following asynchronous identity checks. Only after immutable receipt corroboration may the host bind the actual app. Treat local launch that may activate on the operator's desktop as unsupported until independently qualified.
6. Remove shared-desktop advice to release keys or bring the window forward. Report the actual missing capability and preserve `delivery: none` only when no effect occurred. Never add a model setting, environment variable or beta override to bypass this decision. Keep experimental trial entry confined to an explicit, separate test host with disposable targets and recorded consent.

**Exit test** — Qualify only a fake worker and request local typing, then reverse the pair. Both must refuse with no OS calls. A fake qualified exact route must reach its own driver once. Direct, planned and child paths must agree. Commit-sized work continues immediately into batch 2.

### 2 · Make reservation a resource owned by the task

**Add** `target-reservation.ts`, `tests/target-reservation.test.ts` and a fake clock. **Change** `task-lifecycle.ts`, `runtime.ts`, `connected-session.ts`, `index.ts`, `execution-journal.ts`, `journal-recovery.ts`.

Use one serialized owner per active task. A connection can exist without a reservation. A reservation cannot outlive its grant. Reserve the approved application boundary while limiting inspection and effects to the exact granted document and control. If multiple windows, other processes or a shared process prevent enforcing that boundary, refuse the initial local implementation.

| Transition | Work and required proof | Failure behavior |
| --- | --- | --- |
| idle → acquiring | Validate the route, live scope, exact app instance and budget. Acquire an exclusive cross-process owner for the environment and target. Persist intent before changing exclusion state. | A competing owner gets a bounded busy result. Do not touch an unowned app. |
| acquiring → reserved | Obtain a native acknowledgment tied to worker, operation owner, generation, target lifetime, covered surfaces, previous state and deadline. Recheck identity and scope. | Compensate only changes owned by this attempt, prove release or hold. |
| reserved → acting | Check the current grant, role, route, reservation, exact action, fresh view, recipient and budget. Serialize one operation. Record the dispatch boundary. | Cancelled before dispatch is safe to refuse. After crossing the boundary preserve uncertainty. |
| acting → verifying → reserved | Use fresh target-only observations and typed predicates. Keep the reservation across tool calls, pending short confirmations and verification of a continuous operation. | A mismatch can fail a goal. An uncertain mutation is never repeated automatically. |
| any live state → releasing | Fence new effects synchronously, cancel pending prompts, quiesce the actual worker, release only owned state, await acknowledgment and record independent verification. | Cleanup uncertainty blocks another attempt. Retain a bounded recovery record. |
| releasing → released | Publish the final report and drop handles. Prove target usability and absence of held input. | An old acknowledgment cannot unlock a newer reservation. |
| lost or crashed owner | Independent watchdog fences the worker and restores only the exact state it can prove it owns. Reconcile before admitting a replacement. | Keep unknown facts explicit. A timeout alone proves neither death nor release. |

Implement `acquire`, `assertCurrent`, `runExclusive`, `fence`, `releaseAndVerify` and `recover` with an injectable driver. Bind acknowledgments to a random lease ID, generation, task/attempt, route, target identity, environment and monotonic expiry. Never persist a live token in a report. Store a protected recovery descriptor sufficient to identify owned changes. A second process must encounter the same exclusion boundary. A JavaScript mutex alone is insufficient.

- Make `AppPilotSessionRuntime` own the reservation. Register cleanup with the existing lifecycle **before** acquisition can take effect. Verify ordering in `stopAndDrain`. Do not release the target while a worker can still write. If cleanup needs a live control channel, keep that channel independent from the effect worker.
- Keep a visible reservation indicator, Stop and the existing emergency shortcut outside the target. Route them to a host supervisor independent of the model, provider call and UIA thread. Preflight emergency control availability before acquisition. On Stop, block new commands immediately, signal the watchdog, settle or mark any in-flight action uncertain, and verify release. Test with a hung effect worker, a blocked Pi prompt and a dead Pi process. Ordinary typing in other apps must never trigger this path.
- Replace optimistic returns from `armConnectedShield` with an explicit decision. A test transport must supply a fake reservation adapter. No client or no target means no reservation. Replace unacknowledged disarm and unconditional idle with releasing, released or cleanup-unknown.
- In direct work, begin on admission of a bounded goal and end after final verification. In planned work, keep one reservation across contiguous actions on the same app. Explicit pause for human target use, takeover, expiry, stop, cancellation, model change, disconnect, child handoff and shutdown must drain it. Resume creates fresh authority and re-observes. Do not hold a lock during plan drafting or between unrelated instructions.
- Test cancellation before and after every awaited operation, repeated stop, stale generations, app exit, replaced document, failed state restore, two Pi processes, parent crash and a late callback racing a successor. Assert one terminal result, no effects after the fence and no false idle state.

### 3 · Split local semantic execution from the global input guardian

**Add** `local-uia-backend.ts`, a closed local protocol module and native files for a semantic worker and a reservation watchdog. **Change** `protocol.ts`, `native-wire.ts`, `native-grant-wire.ts`, `native/AppPilot.Helper/Program.cs`, native worker dispatch, authenticated verification, asset metadata and contract tests.

1. Extract an execution port with explicit reserve, inspect, act, verify, cancel and release operations. Keep the existing foreground `AppPilotClient` under the isolated driver. Route local semantic requests to a dedicated helper entry point, for example `--semantic-worker`. Keep zero-grant status separate. Do not make the existing guardian optional on a channel that can send global input.
2. Define a versioned handshake and closed commands for exact-target inspection, reservation status, one bounded text operation, comparison and release. Bind method, environment, operation, lease generation, target identity, editor and document references, action digest, sequence and deadline to authenticated messages. Use the existing canonicalization and verifier patterns. Add cross-language golden vectors. Reject wrong method, unknown commands, unsolicited output, replay, old binaries, extra fields and cross-route receipts. Keep the old protocol intact until both peers negotiate the new one.
3. The local worker must have no route to `SetForegroundWindow`, global keyboard state, desktop hooks, `SendInput`, arbitrary window messages, global screenshots, screen-coordinate clicks or clipboard operations. No client-supplied PID/path/command can override a bound target. Prove absence with spy ports and a production-path test. A semantic read must succeed in a fixture with a key held elsewhere and no reservation side effects.
4. Run UI Automation in an independently terminable worker on a [dedicated MTA thread](https://learn.microsoft.com/en-us/windows/win32/winauto/uiauto-threading). Bound node count, depth, response bytes and wall time. A hung provider must not block Stop. After a timed-out write, assume the target may still process it. Quiesce and reconcile through fresh state without replay.
5. Retain the app instance, window lifetime, selected tab/document, control runtime identity, ancestry, allowed operation, initial state and observation expiry. Resolve from the approved window root, never from the operator's current focus. Keep native IDs private behind opaque references. If the only stable identity is a top-level window, decline a document edit.

**Exit test** — A signed semantic fixture read returns the exact eligible editor and no pixels. The local worker refuses every foreground input command even with a syntactically valid frame. Aligned and mismatched wire versions run through the packaged entry point without starting a desktop guardian.

### 4 · Build the local proof for the existing Notepad document

This is the pivotal feasibility test. Implement the production adapter, a cooperative test fixture and the experimental Notepad probe in this batch. Keep real Notepad capability unqualified until the later live trial. Do not let a success against the cooperative fixture enable a third-party app.

**4a. Prove target exclusion separately.** Extend `native/Fixture.App` with two editors, a selected document, status change, modal, unrelated sibling surface and observable user-input counters. Provide a test-only cooperative reservation that rejects operator actions while preserving the normal frontend automation provider. The test control channel may establish and inspect exclusion. It may never set the token or return the expected result to Pi.

**4b. Evaluate a narrow local Windows mechanism.** The first third-party experiment should use a single disposable, initially enabled, ordinary-integrity top-level window. Verify its complete surface set, user/session, process start time and document beforehand. Require it to be in the background. The operator can keep working in B. Do not push it into the background or poll for user inactivity.

- In an isolated test profile first evaluate a reversible per-window disable using [EnableWindow](https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-enablewindow) owned by the watchdog. Save the original enabled state, arm recovery first, apply once, then read the actual enabled state independently. The call's return value describes the previous state. Never enable a window that the app had already disabled. Check for side effects on focus, activation, drag capture, owned dialogs and B.
- Verify continued exclusion and provider availability together. [UI Automation SetValue](https://learn.microsoft.com/en-us/windows/win32/api/uiautomationclient/nf-uiautomationclient-iuiautomationvaluepattern-setvalue) requires an enabled, writable control. If exclusion disables the provider, this pairing fails. Never briefly re-enable the window to write. Reject unsupported popup or independent activation paths, shared-process ambiguity and cases where the app can undo exclusion undetected. A poll that discovers a new unprotected window after user input is insufficient.
- Exercise watchdog death as well as worker death. No mechanism can qualify if a crash can strand a disabled window or if restoration can enable a new owner’s modal. Limit any experiment that cannot guarantee recovery to disposable fixtures. If this mechanism fails, record the failed predicate and keep local stock Notepad blocked. Evaluate a supported app-specific UI integration where available. Overlays, focus restoration and filtering only mouse clicks cannot close the gap.

**4c. Prove the text operation.** Probe the installed app's actual UIA tree. Require one unambiguous selected document editor, a readable complete empty value, writable pattern, no password or modal and stable identity. On the authorized route, verify exclusion and preconditions again, issue one target-addressed `SetValue` for an explicitly compatible literal-text goal, then re-resolve and compare the full value locally. Reject empty runtime identity, inaccessible state, truncation, duplicate occurrences, reversion, wrong control and a changed tab.

The operation is **set text in a confirmed empty editor**. It may never overwrite nonempty content, substitute for insertion at a caret or claim physical keyboard events. The user's original typing request needs a separately scored typing trial. When keyboard semantics are required, refuse a value-only route. Do not type the token into a guest as a substitute for the existing local document.

**4d. Verify the whole outcome.** Independently establish that the selected document contains exactly one token, remains open and unsaved, no other editor changed, the operator could not edit the target, B was unaffected and release succeeded. If an unsaved indicator cannot be established, report the text result and the missing evidence separately. A quiet desktop demonstration cannot qualify this path.

**4e. Keep an actionable result if local Notepad fails.** Write a separate regression for the first failed predicate. For ambiguous editor identity, compare observations before and after a tab switch in a disposable document. For exclusion failure, test whether a supported app-level reservation can preserve a writable provider on that same app build. For missing keyboard semantics, require a documented target-addressed frontend input facility and an independent event witness. Record which facilities were available. A fixture can demonstrate the adapter contract, never support for an app that lacks the facility. If no supported combination exists, return the exact missing capability and preserve the local document. Keep the isolated worker milestone separate.

**Exit test** — Deliver a capability table for the cooperative app and each tested local app version. Separate target-only read, exclusion, continued provider access, literal write, real typing, final verification and recovery. If any required column is missing, no claim of existing-window support. Continue batches 5–8.

### 5 · Implement isolated execution for fresh targets and keyboard fidelity

**Add** `isolated-backend.ts`, `worker-transport.ts`, a guest-side runner under `native/` or a packaged guest-side Pi-independent host, and tests with a real second process. Reuse the verified helper and guardian **inside** the worker. The Pi model, role, budget, operator prompts, evidence policy and root stop remain on the host.

1. Define a closed transport with hello, capability report, reserve, launch/attach, inspect, act, verify, release, cancel and receipt lookup. Start with framed local pipes between two processes for protocol tests. The loopback worker uses simulated effects and can never report isolation. Implement a real transport adapter for a separately provisioned guest using a mutually authenticated, pinned channel and short-lived run authorization. Restrict endpoints and identities to operator configuration. Expose no arbitrary shell, file access or general-purpose remote desktop.
2. Check the live worker identity, package digest, protocol, target catalog, interactive session, private user environment, display, input and clipboard isolation and absence of operator forwarding. Require independent environment evidence and operator-approved disposable data. A worker's self-declared flag is insufficient. No ability to prove separation means refusal. Do not assume a virtual desktop switch, an ordinary background process or a disconnected remote session provides these properties.
3. Route launch, identity resolution, observation, focus, guardian, native actions and verification to the guest. Use guest-local handles, time and coordinates. The host sees opaque references and only approved redacted observations. Provide an optional read-only progress view with stop outside the guest. No forwarded keyboard, shared clipboard, drive mapping or unapproved network path. [Enhanced VM sessions can share host devices](https://learn.microsoft.com/en-us/windows-server/virtualization/hyper-v/enhanced-session-mode), so test the active configuration.
4. Give each operation a unique ID bound to its payload and attempt. Record host intent and guest acceptance before dispatch. On duplicate submission return the existing receipt or unresolved status. On connection loss, query settlement by ID. Never resend an ambiguous action. Use an independent expiring guest lease and watchdog to stop effects if the host disappears. Keep the existing journal authoritative for the parent run and link guest receipts to it.
5. Inject stale messages, lost replies after effect, bad bindings, fake isolation claims, duplicate IDs, split frames, guest suspension, host crash, worker crash, slow verification and late stop. The host must never fall back to its local foreground driver. Use simulated UI events for automated protocol tests. A verified isolated worker can subsequently exercise the original native keyboard, drag and visual paths under live authorization.

**Exit test** — Prove one request and one settlement across a real process boundary, with zero host desktop effects. Qualify actual interactive isolation separately with the two-app harness. If no guest is configured, leave the real route unqualified and provide the precise external prerequisites.

### 6 · Close approval, cleanup and reporting gaps

**Change** `standalone-task.ts`, `index.ts`, `support-trace.ts`, `native-guardian-client.ts`, `protocol.ts`, `runtime.ts`, `task-lifecycle.ts`, native guardian/worker code and the journal.

- Record actual loaded build, route and generation and thread one trace through tool entry, proposal, prompt opened or skipped, approval result, reservation transitions, guardian lost category, first invalidation, dispatch, verification, terminal and drain. Preserve first cause even if an exit and heartbeat timeout race. Implement a human-only local export such as `/app-pilot diagnostics last` with bounded retention. Omit raw keys, user text, titles, paths, images, credentials, grants and reusable identities. Test content canaries.
- Replay the two historical second-step schedules from [R4](repair-plan.md). Compare connected and standalone flows, actual approval versus automatic scope coverage, prompt decline, timeout, guardian death and host changes. Recheck route, role, action digest, reservation, active step and grant after every await. Invalidate a stale one-use approval inside the service too. Do not mark the approval-time failure solved from correlation.
- Give `NativeGuardianClient` a single continuous framed reader and serialized normal requests. Treat unsolicited stop as terminal even between commands. Preserve deadline and emergency cancellation. Distinguish a busy control channel from a lost guardian. Test heartbeat crossing arm, disarm and stop.
- In the isolated input path inject a clock and deliberately stall the second recipient read beyond the arm deadline. Check live authorization and remaining arm lifetime immediately before delivery. An expired arm sends nothing. Test delayed owned down/up accounting, wrong tags, ownership uncertainty, simple Tab versus app switching, held modifiers, crossed button pairs and X-button cleanup. Verify actual fixture releases independently from ledger counts.
- Implement a bounded run record for direct and planned tasks. Include expected predicates, route, target alias, request and attempt IDs, budgets, action receipts, final state, evidence expiry and cleanup. Do not compute a verified goal from step count. Preserve a sanitized final report after stop. Reject a stale view for every action at proposal and delivery. Recover from pre-effect failures only after fresh checks. Test duplicate token, no-op, slow update, same-window wrong editor, reverted value and partial completion.
- Keep journal holds separate from current runtime state. Inject faults around intent, acquiring exclusion, app creation, dispatch, effect receipt, terminal, release and drain. Verify a replacement process cannot act through an unresolved hold. Do not clear real custody or mutate the installed profile in offline tests.

**Exit test** — A single redacted report distinguishes refusal before dispatch, delivery, verified local effect, complete goal, cleanup and remaining custody. It identifies the first causal event without another manual JSONL search.

### 7 · Build a two-app test that cannot pass by waiting

**Add** `tests/concurrent-use.test.ts`, `tests/worker-transport.test.ts`, `native/Concurrency.Tests` and an operator-facing runner such as `scripts/test-concurrent-use.mjs`. Register commands in `package.json`. These are new deliverables. Do not ask the operator to run them until they exist.

- **Offline mode** must use an injectable clock, independent target and operator models and a real process transport with simulated effects. Make a foreground or global-input call fail the test immediately. Stop the target runner at every transition and inject operator events before acquisition, during an approval, at dispatch, during verification and at release.
- **Live mode** must be separately enabled for disposable windows with informed operator consent. A is the precise approved target. B is an instrumented unrelated text and pointer fixture. Pi is a third input destination. B records synthetic markers and aggregate event counts in its own controls. Never install a global logger for user input. Use a clipboard sentinel only in a disposable profile. Check window activation events, focus, pointer displacement, target-side counters, input pairing, release latency and end-state equality.
- **Overlap proof** requires B activity before and after an AppPilot action inside the reservation interval plus a completed action during sustained activity. Compare B with a baseline run. Use a held modifier or ongoing drag spanning a bounded action to defeat an idle-wait implementation. A missed key-up, focus flicker, clipboard change, target edit by the operator, or instruction to stop using B fails the trial.
- **Negative controls** deliberately simulate a lost B character, focus theft between samples, a stray target click, an accepted write after Stop, an orphan reservation, duplicate write after a lost receipt and a route that waits until B goes quiet. The harness must reject each faulty case. Never inject negative-control faults into the user's regular apps.
- **Live operator script to supply later** must give actual build and profile commands, the tested route, exact empty-document setup, visible indicators, the emergency stop, prompts, what to do in B, what to try on A and how to collect the report. Distinguish an actual unsupported result from a failed test setup. Repeat with direct Build, planned Build and a real Orchestrator child once available.

**Trial sequence for that future script**

1. Confirm a clean disposable profile, one approved target, exact build, test environment, independent observer and visible stop control. Show route capability before any effect. If the local route is unavailable, record that result without switching apps or environments automatically.
2. Use B normally before starting. Give Pi a fresh synthetic token and the instruction “Use AppPilot to enter this token exactly once in the existing blank Notepad document. Verify it, leave it open and unsaved, and release it.” Continue working in B while Pi acts.
3. During the reservation try to interact with A, then continue in B and answer a real Pi prompt. Observe that no A action leaks into B or vice versa. Confirm release and manually verify the same document, exact text, unsaved state and B's expected contents.
4. In a fresh trial request actual keyboard typing. Require event evidence. In another trial stop mid-action, inspect both apps, and confirm a fresh attempt cannot duplicate an uncertain effect. Score a worker trial separately with an explicitly approved fresh guest target.

Run the original [R3c matrix](repair-plan.md) and [roadmap scorecard](roadmap.md) only after these checks. A synthetic test and an isolated guest trial cannot earn a local-window pass.

### 8 · Finish all independent offline work and package the candidate

| Package | Automated work Pi can still implement | Evidence reserved for later |
| --- | --- | --- |
| R5 / R6 | Test classic, packaged, alias and windowless owner resolution, stale catalog, cancel during creation, reattachment and unknown cleanup. Inject two-owner and journal publication faults in disposable stores. | Installed app launch/attach, real cross-principal storage and power-cut qualification. |
| R7 / R8 | Version semantic schema and coverage flags. Bind opaque recipient and visual references to the observed scene, transform, mask, grant and expiry. Test omissions, duplicates, DPI, stale scene, provider change, history replay and disclosure canaries. | Real guarded provider, unfamiliar app and canvas journeys. |
| R9 | Test role denials and both load orders, missing managed registry, two Builder rows, expired parent transfer, serialized release and report return. Build a fixture-only adapter for the sibling [feedback contract](../../../session-worktree/agent/extensions/workflow/project-evaluation.ts). | Actual child lifecycle, independently authorized Director integration and User journeys. No changes to the sibling tree in this batch. |
| R10 | Test clean pack/install/upgrade/rollback in disposable profiles, missing or mixed assets, disabled settings and stale closures. Register new files in package assets, build scripts, generated closures and verifiers where applicable. | Installed production qualification, operator matrix and paired Computer Use comparison. |

### Verification and handoff

From `agent/extensions/app-pilot`, these existing checks reproduce the review's focused TypeScript scope on a verified build. The policy-only command uses the existing debug build. Rebuild from current source in a candidate directory before using it as acceptance evidence.

```powershell
npm run typecheck
$env:APP_PILOT_HELPER_EXE = (Resolve-Path 'native/artifacts/win-x64/AppPilot.Helper.exe').Path
node --experimental-strip-types --test tests/support-trace.test.ts tests/platform-backend.test.ts tests/native-protocol.test.ts tests/standalone-surfaces.test.ts tests/runtime-entrypoint.test.ts tests/demo-flow.test.ts tests/standalone-task.test.ts tests/task-lifecycle.test.ts tests/task-lifecycle-ordering.test.ts tests/launch-flow.test.ts
& ./native/Observation.Tests/bin/Debug/net10.0-windows/AppPilot.Observation.Tests.exe --input-policy-only
```

Also run all new tests and the full [original verification sequence](repair-plan.md) on fresh artifacts. Scope native environment variables to their intended suite. Pi's evidence notes that `APP_PILOT_JOURNAL_HOST_EXE` changes unit-fixture behavior. The actual live runners check `APP_PILOT_LIVE_UI_CONSENT`. The shorter `APP_PILOT_LIVE_CONSENT` in Pi's record is incorrect. Leave live flags unset for offline runs.

Return one dated evidence file with independent rows for enforcement, local exclusion, local text entry, real keyboard fidelity, worker isolation, uninterrupted B use, release/recovery, Pi journeys and release readiness. For each give source and loaded artifact IDs, command, counts, first failure, current proof, remaining dependency and next test. Explicitly separate implemented, offline passed, live passed, unsupported and blocked. Provide the later operator script even if a route remains unavailable. Its first step must detect that condition safely.

**Completion rule.** Do not ask whether to wire enforcement. Implement it. Do not finish at enforcement. Deliver both executable paths to the extent possible offline, the positive and negative harnesses, and a precise list of unproved platform capabilities. Leave the original local Notepad requirement open until demonstrated on that actual window while the operator continues to work elsewhere.
