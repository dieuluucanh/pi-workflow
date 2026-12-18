# AppPilot repair plan for Pi Terminal

**Engineering handoff · 18 December 2026 · proposed work**  
[Product contract](whitepaper.md) · [Roadmap and release gates](roadmap.md)

## Start here

**Fix the signed window probe first. Then prove that the operator and agent can work in different apps at the same time.** The probe repair removes a reproducible denial. It cannot fix a driver that takes over the operator's foreground or stops when the operator answers a prompt.

Use the current worktree, including the existing staged work. Preserve it. Begin with R0–R2 offline and the R3 feasibility tests. Do not start another series of manual token retries. Build the smallest reproducible test at the failing layer, make it fail on the current build, repair it and keep the test. R4–R7 complete the first journey. R8–R10 qualify general computer use. All new result codes and interfaces below are proposals unless identified as existing.

> **Suggested instruction to Pi Terminal**  
> Read `docs/app-pilot/whitepaper.md`, `docs/app-pilot/roadmap.md` and this plan. Implement in dependency order, starting with the signed probe and input ownership regressions. Preserve the staged baseline. Keep the operator fully productive in other apps while reserving the target. Use disposable test environments. Record the first failure, build identity, redacted evidence and remaining gaps for every gate. Do not claim a live pass from a mock, a foreground-only run or a different target. Continue all independent work when an external test is blocked.

| Priority | Work | Decision |
| --- | --- | --- |
| P0 · R0–R2 | Reproduce the probe, ledger and crash-test defects offline. | Hold real input on the shared desktop. Use a disposable isolated worker for crash tests. |
| P0 · R3–R4 | Prove concurrent use and diagnose invalidation during proposals. | Block every backend that cannot reserve just the target and keep the operator productive. |
| P0 · R5–R7 | Resolve launch, identity, custody, approval and verification. | Demonstrate the real Pi Terminal edit on the requested instance. |
| P1 · R8–R10 | Expand UI coverage, prove Workflow handoff and qualify the installed candidate. | Make a scoped release and replacement decision. Any safety failure blocks release. |

## Evidence and confidence

This review examined the [previous troubleshooting thread](codex://threads/01a2875e-c0ba-74a3-af28-64f2e56396e9), ten AppPilot Pi Preview session traces from 18 December including the later 10:11 run, associated journal metadata, the current source and staged changes. Session times below are UTC. The traces are evidence of Pi tool behavior. They do not establish a clean Terminal install, active Workflow mode, or a connected grant. The status and report samples say `grantSource: standalone`. Beta configuration saying `approval: session` is insufficient to prove a connection.

| Local review snapshot | Value |
| --- | --- |
| Git | `feature/app-pilot` at `ce82badc6933915a0eb61859956ad514b889f073` plus 39 staged files, no tracked unstaged diff at entry |
| Staged SHA-256 | `65ed2446a602599a5c4ed6b8d8116ad6f2d86a2ec70bca966c6122917f48da79` over raw `git diff --cached --binary` bytes |
| Package / environment | `@dieulc/app-pilot 0.3.0-beta.1`, Windows x64 target, Node 24.22.2 in review shell, pinned .NET SDK 10.0.405 |
| Worktree launcher build ID | `0eb474eaa166a4ef` from `computeBuildId()`. This cannot identify modules already cached inside a running Pi process. |
| Helper DLL / asset manifest SHA-256 | `8557411dfb4e0c5cbb7293abff0c66493c80b3e823dc7669e7caf7f6c7448ba7` / `3bcfa226851d807b9374833648e5093b37fc3e6b141172d4d6e25602d1668e6e` |
| JournalHost SHA-256 | `09a5df3662ef0b247bf11d9268bdfe279f145274cc6027c36082f8b0fc1e7efa` |
| Tests in this review | **145/145 focused tests passed** across AppPilot (86), Workflow (41) and launcher/profile (18). The first AppPilot run skipped one native lifecycle case. With `APP_PILOT_HELPER_EXE` set, all 86 passed, including a zero-grant status check. Separate in-memory C# checks below reproduced two defects. No live UI or model run, full package verification or product edits in this review. |

Use the [December 18 baseline](standalone-baseline-2026-12-18.md), [earlier audit](audit-baseline.md) and [December 12 verification](../verification-2026-12-12-app-pilot-end-to-end.md) as dated history. They span different binaries. The previous 494/497 unit result, 16/16 journal tests, controlled native observation fixture and first chord crash pass are useful. None exercised the entire failing path. The later session evidence supersedes earlier “not attempted” statements. Workflow exists in this checkout.

### What actually happened

Across the ten files there are **five launch results, all blocked, 21 observe results and five input results, all five input calls blocked**. Some observations succeeded. No accepted token edit, independent verification or complete release proof appears. Pair tool calls to results by tool-call ID. Use the following time and session prefixes to locate the original traces locally without copying user content.

| Session start / ID prefix | Observed sequence | Follow-up |
| --- | --- | --- |
| 06:19 / `01a287ce` | Launch corroboration failed. Selected Notepad. The first plan omitted observe in the input step. A corrected plan reached `JOURNAL_STORE_OWNER_ACL_UNVERIFIED`. | R5, R6, R7 |
| 07:17 / `01a28803` direct | `LAUNCH_CREATE_UNCERTAIN`, selection, 46 UIA nodes, then type failed with `FOCUS_NOT_AUTHORIZED (NATIVE_OBSERVATION_BLOCKED)`. A focus retry had no grant. | R1, R5 |
| Same session, planned | Another selection, plan correction and observations succeeded. `APPROVAL_REQUIRED`, then `APPROVAL_ACTION_MISMATCH`, then `EFFECT_PROPOSED`. Input found no current interactive grant. Later the journal was held. Stop said no active task and clean. | R4, R6, R7 |
| 08:05 / `01a2882f` | Corroboration failed. `HUMAN_CONFIRMATION_REQUIRED` first, selection later succeeded. Plan validation also hit `PLAN_STEP_NOT_VERIFIABLE`. Two observations succeeded. A corrected focus proposal succeeded, followed by the same missing-grant result. | R4–R7 |
| 09:18 / `01a28871` | Another held run. After acknowledgment and fresh selection, observation stopped at `GUARDIAN_DESKTOP_SETUP_FAILED`. | R4, R6 |
| 09:36 / `01a28882` and 09:42 / `01a28887` | Repeated `GUARDIAN_IDENTITY_MISMATCH`. A separate raw handshake had worked. | R2, R4. The old fallback loses the underlying cause. |
| 09:56 / `01a28894` | `GUARDIAN_REPLY_CODE_INVALID` after a diagnostic containing a colon crossed a restricted wire format. | R2. The staged format changed. Test both sides. |
| 10:00 / `01a28898` and 10:04 / `01a2889c` | Repeated `GUARDIAN_SETUP_BASELINE_INPUT_CONFLICT`, including reported idle use. The latter session also saw `TARGET_NOT_RUNNING` and uncertain creation. | R2–R5. No particular held key or injector was proved. |
| 10:11 / `01a288a2` | Selected packaged target. Observe failed preflight with changed or unverifiable attachment and `REFRESH_REQUIRED`. Selection then saw no visible target. Launch failed corroboration again. | R5. This run cannot validate the five-second baseline change. |

### Two reproducible defects and one strong hypothesis

**1. The signed probe denies its own enumeration.** In [runtime.ts](../../agent/extensions/app-pilot/runtime.ts), `focusTarget` calls `admitNativeProbe` before even checking whether the target is already foreground. The UIA input path probes again. The verifier accepts `discovery/probe`. [AuthenticatedObservationDispatcher](../../agent/extensions/app-pilot/native/AppPilot.Helper/AuthenticatedObservationDispatcher.cs) resolves the exact process via [WindowObservation.EnumerateProcess](../../agent/extensions/app-pilot/native/AppPilot.Helper/WindowObservation.cs). That method first calls `Allows("enumerate", ...)`. [AuthenticatedObservationAuthorization](../../agent/extensions/app-pilot/native/AppPilot.Helper/AuthenticatedObservationAuthorization.cs) permits discovery enumeration only for `observe`. The candidate list is empty. [WorkerDispatcher](../../agent/extensions/app-pilot/native/AppPilot.Helper/WorkerDispatcher.cs) collapses the exception into `NATIVE_OBSERVATION_BLOCKED`. The runtime invalidates itself and [index.ts](../../agent/extensions/app-pilot/index.ts) presents most focus failures as missing focus authority.

I compiled the current verifier, authorization, dispatcher, wire types and a synthetic one-window backend in memory. The backend required the real enumeration decision. Both signed messages were accepted. Observe enumerated and returned `WireDiscovery`. Probe could not enumerate and raised `APPROVED_TARGET_WINDOW_NOT_FOUND`. Neither was granted pixel capture. This is a reproducible source defect matching the 07:18 symptom. The binary loaded by that historical process was not independently identified.

**2. The guardian cannot account for its encoded mouse holds.** [InputGuardianHost.Mouse](../../agent/extensions/app-pilot/native/AppPilot.Helper/InputGuardianHost.cs) encodes buttons as `0x101/102/104/105`. [GuardianLedger.Observe](../../agent/extensions/app-pilot/native/AppPilot.Helper/GuardianLedger.cs) rejects codes outside [InputBaseline](../../agent/extensions/app-pilot/native/AppPilot.Helper/InputBaseline.cs)'s `0x01..0xFE` scan domain before recording a tagged hold. In-memory checks produced one held item and one releasable item for Ctrl, zero and zero for each of those four button codes. A clean-looking `Held=0` is insufficient. The observed drag takeover remains unexplained. A separate fixture defect makes the current drag proof impossible even without a takeover.

**3. A human approval may invalidate its own target.** The historical journal timing contradicts the earlier assumption that the first held attempt was simply the uncertain launch. The 07:18:16 launch preceded a separate, cleanly drained direct attempt. Two later journal terminal records line up with proposal completion.

| Run prefix | Intent admitted | Terminal issued | Pi returned proposed | Next input blocked |
| --- | --- | --- | --- | --- |
| `r-a746d2f0` | 07:19:53.895 | 07:20:22.876 | 07:20:22.974 | 07:20:30.181 |
| `r-e9c08b18` | 08:40:46.466 | 08:41:25.284 | 08:41:25.398 | 08:41:32.531 |

Both terminal codes were `LIFECYCLE_DRAIN_BLOCKED`, with uncertain delivery and no drain. Both have later acknowledgment markers. The journal entered uncertainty **before** Pi returned the proposal in each case. The model's later input call could not have initiated those terminal records.

The unshielded ledger classifies physical Enter as takeover, reproduced in memory. Observation can start the helper before a shield is armed. The two runs used standalone grants. Guardian exit or heartbeat failure calls `onGuardianStop → invalidate()`. A Pi confirmation is a plausible trigger. A heartbeat race, identity change or other guardian loss remains possible. No original event trace identifies the trigger. R4 must discriminate among them. Never infer delivery from a journal hold or clear a hold based on this timing.

## Work packages

Paths below are relative to [the extension](../../agent/extensions/app-pilot/) unless marked as repository paths. Each package should leave a failing-before/passing-after test and a short evidence record. Keep ordinary use independent of any fixture, diagnostic flag or test-only authority.

### R0 · Freeze a reproducible baseline

1. Capture HEAD, raw staged and unstaged fingerprints, untracked inputs, Pi and SDK versions, effective extension paths, load order, tool inventory, profile kind, Workflow owner, provider capabilities, app version, desktop/session class, DPI and monitor geometry. Use an isolated opt-in profile. Never copy credentials or an entire Pi transcript into the repo.
2. Distinguish source, the launcher build ID, the actual loaded extension closure, helper DLL, JournalHost, platform, wire/schema versions and package digest. The launcher hashes a few entry artifacts. An unchanged apphost EXE or a refreshed manifest cannot prove the running process loaded matching TypeScript. Build to a fresh location, verify the full closure and start fresh processes. Never patch a live bundle around a locked JournalHost.
3. Keep four test configurations identifiable. Use AppPilot alone for diagnosis, Workflow-enabled Pi Terminal for the user journey, the installed candidate for release and Pi Preview/Desktop for reproducing historical behavior. Inspect the actual extension set. `scripts/app-pilot-launch.mjs` pins tools, checks beta and supports `--isolated-extensions`, which can remove custom providers. An explicit tool allowlist does not prove Workflow ownership.
4. Add a bounded, opt-in event trace keyed by run, attempt, tool call, step, process generation, grant generation, view, action and journal sequence. Record monotonic offsets plus UTC, first failure, last valid stage, event category, role and authority result, reservation transition, worker exit, delivery certainty, verification and drain. Redact handles into per-run aliases. Exclude text, titles, input streams, screenshots, secrets and raw paths. Separate local support diagnostics from model-visible output.
5. Convert the ten histories into minimal event fixtures. Include out-of-order completion, delayed approval and simultaneous stop. Detect an intentionally missing event and a mismatched build. A trace ending at “no grant” without the earliest invalidation reason fails.

**Exit** — A new engineer can identify the active build, grant source, target kind and exact stage from one sanitized failure report. One blocked run does not require the user to find another JSONL.

### R1 · Repair the probe and close the test gap

1. In the native contract tests, use the real `AuthenticatedGrantVerifier`, `AuthenticatedObservationAuthorization` and dispatcher. Make the deterministic window backend consult the production authorization exactly as `EnumerateProcess` does. Demonstrate the current denial. The canned success in `tests/runtime-entrypoint.test.ts` around line 285 and broad `FixtureAuthorization` in `native/Observation.Tests/Program.cs` miss this boundary.
2. Permit only the enumeration and identity/geometry work necessary for a live, exact signed probe. Enforce app, PID, start ticks, approved window and worker generation. Require an exact handle for effect-bound probes or prove an equally narrow resolution rule. A probe must grant no semantic tree read, pixels, disclosure, mutation or new target. Keep the observe and capture paths distinct.
3. Require a fresh, one-use frame from that verifier. Test a wrong PID, lifetime, app, HWND, ambiguous set, changed geometry, expired/reused frame, replayed sequence, different verifier, altered payload, invalid signature, focus loss and revoked authority. Assert zero input and no extra disclosure. The same valid observation followed by a probe must succeed even for an already foreground target.
4. Follow the full packaged path in a disposable isolated worker. Exercise authenticated observe → probe → optional focus → new probe → signed action → read-back → stop. No test frame registration or forced success in this test. Preserve pre-effect refusal, uncertainty and consumed sequence separately. Return a bounded reason for enumeration denied, missing window, modal, focus denial and failed probe. Preserve the cause through the Pi tool text, details, status and report.

**Exit** — The historical focus symptom has a regression test. Only an actual permission failure can become `FOCUS_NOT_AUTHORIZED`. A passing isolated foreground action is driver evidence only.

### R2 · Correct guardian ownership, baseline and crash tests

**Separate three concerns.** The current guardian combines environment checks, physical-input policy and cleanup of injected holds. Give each an explicit contract.

- Keep the virtual-key scan domain separate from ledger identities. Represent keyboard, mouse buttons, wheel and motion distinctly. Bind owned down/up pairs to the proper button or key and injection generation, including left/right modifiers and X buttons where supported. Match baseline and release representations. Verify late events, tag mismatch, legitimate movement, out-of-order release, partial acceptance, held user input and expiry of the one-second arm. Never release a human-owned or ambiguous hold.
- The hook maps vertical wheel to zero and only calls `Observe` for positive codes. Check horizontal wheel, touch, pen, system shortcuts, mouse capture and cross-window drags too. Keyboard filtering currently checks one foreground HWND while mouse filtering compares PID. Neither defines an app boundary. Classify events in memory with synthetic cases. Do not log arbitrary user keys.
- In [NativeCrashFixture.cs](../../agent/extensions/app-pilot/native/Observation.Tests/NativeCrashFixture.cs), `FirstEventBarrierPlatform.Send` forwards `Take(1)`. [NativeInput.CreateRecords](../../agent/extensions/app-pilot/native/AppPilot.Helper/NativeInput.cs) emits drag as move, down, move, up. The fixture waits for mouse-down after forwarding only a move. Stop after the first accepted **down** for the hold test. Add separate crash points for move only, down, mid-drag and after release. Require a fixture-side observed down and up and independent final state. Check both worker death and owner-pipe loss. Parse guardian diagnostics with the framed reader, not line-based reads of framed output.
- The historical `USER_TAKEOVER_INPUT_UNCERTAIN` does not prove a self-tagged move caused it. Record only event family, own-tag match, injected flag, arm state, timing, desktop validity and first stop source. Test wrong/foreign injection, hook loss, emergency release, lease contention and user-held modifiers. Preserve unknown outcomes when ownership cannot be proved.
- For the isolated foreground backend, test the high bit of the baseline state, transient release, persistent holds, invalid codes, inaccessible desktop, hotkey collision, failed hook and distinct owner/worker identity failures. [GetAsyncKeyState](https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-getasynckeystate) can return zero on failure. Verify desktop eligibility separately. The staged five-second wait and held-code suffix are diagnostic changes. Raw key lists should stay out of model-visible receipts and history.
- Test actual startup budgets across lease, indicator, baseline, hooks and disposal. Production `protocol.ts` passes 15 seconds, the guardian client has a shorter default, and fixture waits differ. Use one end-to-end deadline with stage timings. Round-trip every native refusal through `GuardianDispatcher.cs`, `native-wire.ts`, `native-guardian-client.ts`, `protocol.ts` and `boundedNextAction`. Cover colon, length, suffix, truncation and unknown code. Match the real `GUARDIAN_SETUP_BASELINE_INPUT_CONFLICT` family. Assert the displayed recovery matches the state.
- Compare the advertised action set to `protocol.ts`, `GuardianWire.cs`, `PrivateGuardianBinding.cs`, `NativeInput.cs` and the result decoder. The host arms every signed input while the two C# action lists exclude `wait`, `close` and `detach`. Define safe host lifecycle operations where appropriate or supply a complete, authorized end-to-end path. Hide unsupported capabilities. A close can lose data and requires separate authority.

**Exit** — No false clean result from an empty ledger. Prove actual up events with independent controls, no release of user holds, clean worker and guardian exit, no replay and usable emergency stop. Run every scenario even if another fails, each with fresh state after proved cleanup. Keep real crash injection confined to a disposable environment.

### R3 · Make concurrent operation a hard capability check

**This changes the architecture.** The README and connect dialog promise other apps stay usable. In `index.ts`, connected step start arms the shield only if a native client already exists. The input tool attempts to arm it after helper startup. Standalone grants skip this protection. The arm helper can report success without an attached target. Planned completion disarms it. Direct calls lack an equivalent reliable per-run release boundary. Disarm currently reports idle even if the native acknowledgment failed.

`runtime.ts`, `input-binding.ts`, `NativeInput.cs` and `WindowObservation.cs` still depend on foreground checks, global keyboard focus, absolute pointer movement and unoccluded capture. The shield cannot make [shared SendInput](https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-sendinput) independent.

#### R3a · Define the reservation and routing contract

- In `backend.ts`, `windows-backend.ts`, `runtime.ts`, `task-lifecycle.ts`, `connected-session.ts` and the native worker, separate session permission, target grant, exclusive app reservation and input ownership. Make confinement depend on the actual backend, independent of how consent was issued. Advertise per-operation support for local background control, isolated control, target-only observation and keyboard fidelity.
- Resolve the authorized app instance and all associated top-level windows, documents, dialogs and transient surfaces. Use process lifetime, package/application identity, verified window ownership and environment. Avoid PID-wide suppression in shared processes. Reservation scope can exceed the permitted read/write surface. Refuse ambiguous scope before acting. Test multiple instances, tabs, shared host processes and popups appearing mid-step.
- Use a host-owned state transition such as idle → acquiring → reserved → acting → verifying → releasing → released. On loss, fence further actions, quiesce the exact worker, recover only owned state and prove release or mark cleanup uncertain. Tie acknowledgments to a generation. A stale callback cannot release a newer reservation. Verify protection before the first mutation and after each await. Bind launches before activation and quarantine unbound surfaces.
- Cover the full continuous operation, including proposal, waits and final checks. Do not leave a race between tool calls. No lock while merely connected or composing a plan. For a long pause or manual takeover, stop effects, drain, release and require fresh observation and authority on resume. Make acquisition and release bounded even after a Pi crash. Keep an independent stop control available outside the app, including the existing emergency hotkey. No reliance on the model responding.
- Gate dispatch on positive proof that unrelated activity remains usable and the target cannot be operated by the human. No system-wide input block, global idle prerequisite, polling for a quiet instant, focus stealing and restoring, pointer warping, shared clipboard transport or blanket disregard of takeover signals. A route that cannot enforce both properties must refuse before acting and expose the missing capability.

#### R3b · Test the two execution paths independently

**Existing window on the host.** Start with local Notepad and an instrumented multi-control test app. Probe supported UI Automation patterns on the exact editor. Test background reads and target-addressed edits without invoking global focus, `SendInput` or foreground waits. Require a real target-only exclusion mechanism that still permits the intended UI operation. Evaluate application cooperation or a supported platform mechanism with independent proof. A disabled window may disable the automation provider too. A topmost overlay alone cannot establish keyboard, activation, accessibility or modal exclusion.

Make every method prove its visible semantics. A whole-value replacement is unacceptable for insertion, rich-text preservation or a keyboard-specific journey. Do not use raw window messages, file writes, undocumented app internals or clipboard pastes to manufacture success. If Windows or the provider cannot satisfy this for the installed Notepad build, keep that capability open. Record whether the missing piece is exclusion, text semantics, read-back or activation. Keep investigating a target-specific UI backend without weakening the contract.

**Separate interactive worker.** For explicitly approved fresh targets, prototype a real Windows interactive environment with its own input desktop, keyboard, pointer, focus, display and clipboard, such as a local VM. Keep the host viewer read-only during execution. Disable automatic input forwarding, clipboard sharing and unapproved file or device redirection. Bind worker identity, app version, approved data, authenticated commands, evidence and a revocable lease to the run. Distinguish host and worker coordinates, logs and approvals. The host can stop the worker even if its UI hangs. Test link loss and reconnect without replay. An ordinary Windows [desktop switch](https://learn.microsoft.com/en-us/windows/win32/winstation/desktops) is inadequate.

Keep the foreground driver confined to a proven private input environment for qualifying runs. Do not remove its foreground, baseline, privilege, hook, masking or target checks to simulate background support. A local request cannot silently move to a worker, switch documents, or send data to another environment.

#### R3c · Two-app acceptance harness

Use target A, an unrelated foreground app B, Pi and an independent observer. Use disposable content only. Establish a manual baseline on B. Record synthetic markers, expected versus received event counts, foreground transitions, cursor deviations, clipboard sentinel integrity, target state and reservation timestamps. Do not collect the operator's real keystrokes. Run both deterministic stress tests and genuine operator interaction because injected test input is classified differently.

| While AppPilot runs | Required behavior |
| --- | --- |
| Start while the operator holds Ctrl, Shift or a mouse button in B. Continue typing and dragging throughout. | A starts, acts and finishes during sustained activity. B receives the expected input exactly once, including releases. No held modifier changes A's result. |
| Switch between B and Pi, answer a prompt, use shortcuts, scroll and cover A. | Pi receives the response. No cancellation, target activation, pointer jump, lost input or unintended disclosure. B remains usable even during observation and verification. |
| Try to click, type, scroll, paste, drag into or activate A through the taskbar, shortcuts, owned dialogs and supported input devices. | No operator-induced target change or stray redirected input. Busy state and Stop remain usable. Automation still reaches the approved control. |
| Open a sibling window, move monitors, change DPI, introduce a dialog or replace the target. | Revalidate or halt the affected operation. Never act on the substitute, shield B or capture its pixels. |
| Stop, cancel, disconnect, expire, crash Pi/helper/guardian, lose the worker link or race a late reply. | No new effect after fencing. Show the final known result and cleanup separately. Independently verify A becomes usable, B was uninterrupted, no held input or orphan owner remains, and reconnect never replays. |

Seed one detectable fault per observer in a simulated fixture, including one missing character in B, a transient focus change and a target edit by the wrong actor. Proposed initial engineering trial is ten cold and ten warm repetitions per claimed path. Measure progress during overlap, operator event latency against baseline and worst release time. Predeclare release deadlines before testing. Zero interference or exclusion failures are allowed. Never count waiting for B to become idle as a pass.

### R4 · Find and fix the approval-time invalidation

Trace `index.ts` → `standalone-task.ts` → `runtime.ts` → `protocol.ts` → `native-guardian-client.ts` → `InputGuardianHost.cs` / `GuardianDispatcher.cs` and back through lifecycle fencing. Preserve a first-cause event even if several stop paths fire.

Reproduce the **second** step specifically. In `standalone-task.ts`, `completeStep` invalidates beta session approval. `startStep` arms it when transitioning from approved to running, while a plan already running can advance without rearming. `proposeEffect` can then await human approval. In `index.ts`, `confirmTaskPrompt` returns true for a valid connected session. Instrument which approval path actually ran, including whether a prompt was displayed. Check that sensitive operations still get the confirmation promised to the user. Do not solve the race by broadening automatic approval.

1. Replay the two observed timelines with controlled timers. Open the confirmation after a successful observation. Compare Enter, mouse confirmation, decline, timeout, background activity and an equivalent run with no dialog. Run each with explicit human selection and a verified connected grant. Include model changes, lost UI, stale session, worker exit, takeover, missing acknowledgment and monitor/session changes as distinct controls.
2. Log prompt-open, confirmation resolution, target reservation, guardian stop category, exit and heartbeat, runtime invalidation, approval commit, input gate and journal settlement in order. The client reads replies per request and notifies loss without a detailed reason. Test unsolicited stopped frames, idle gaps, late frames and overlapping heartbeats. `armSequence` can return false when `#controlBusy` is true. Serialize normal control messages with deadlines and preserve an independent emergency stop. Distinguish busy, lost, denied and unproved cleanup.
3. Revalidate after every confirmation and before returning `EFFECT_PROPOSED`. Never show a live proposal after losing the runtime, target, role or reservation. Replace “no current interactive grant” with the actual cause. Show whether the plan remains live separately from whether the runtime can execute it.
4. Keep operator activity outside the reservation independent of takeover policy. The fix must not whitelist Enter globally or disable takeover. Test an unrelated physical key, an actual target intervention and an emergency stop at each stage.

**Exit** — In repeated confirmations, Pi can receive operator input without terminating execution. A genuine loss never dispatches and returns the first cause with truthful custody. Regression tests detect the historical proposal/terminal ordering.

### R5 · Repair launch, attach and target lifetime

First qualify an already-open local target. Keep launch defects in a separate test suite so a broken launcher cannot hide an input failure. An attach-only success leaves launch open.

- Follow `index.ts` tools, `launch-catalog.ts`, `launch-candidates.ts`, `launch-flow.ts`, `launch-interlock.ts`, `windows-launch.ts` and `target-identity.ts`. Record the selected variant, alias classification, running probe result, creation/activation, lifetime, session, image or package, containment, window eligibility and cleanup as separate facts. Preserve bounded mismatch fields. The historical corroboration text comes from the classic creation branch. A packaged target later being selected is consistent with a handoff but does not prove one.
- Distinguish a failed inventory from zero matches. Audit `.catch(() => undefined)` and process queries that drop windowless owners. Test cold classic, packaged/MSIX, execution alias, classic-to-package redirect, windowless existing owner, visible instance, multiple eligible windows, slow activation, launcher's early exit, stale catalog, malformed or failed probe and reused PID/HWND. Use exact reinspection and bounded waits. Do not attach by name alone or kill a pre-existing owner.
- Verify authority **before creation**. `launchForConfirmation` is called before post-binding grant adoption. Review live role, catalog generation, connected allowlist, user intent to launch, available reservation path, action budget and custody before any external effect. Test a denied role, disabled app, held journal, changed configuration, stop during launch and revoked consent. All must prevent any subsequently unauthorized effect. Preserve post-binding checks on the actual target.
- The launch tool currently discards `launched.delivery` on failure via `refusalDetails`, which defaults to `delivery: "none"`. Both uncertain launches show this contradiction. `stopExact` also drops cleanup failures. Preserve not-created, created-and-stopped, handed off and created-with-uncertain-cleanup distinctly. Verify ownership and stop proof before any cleanup claim. Do not advertise containment or non-elevation from a constant, or equate a matching PID/start cache with isolation. No automatic launch retry after uncertain creation.
- For the 10:11 failure, preserve the exact refusal from `resolveTargetIdentity` through `verifyAttached`. Recompute the actual identity and integrity from the fresh probe. Audit the selected app ID and elevation being echoed back as verification inputs. Check tab/document, package family, AUMID, publisher, digest, session, start ticks, eligibility, visibility and handle reuse. Exercise case-only changes separately from real substitutions. Never accept a different identity on a case-insensitive display-name match.
- Distinguish target missing, minimized, probe unavailable, modal, changed document and stale view. A retired attachment requires reselection. The 10:11 text requested reattachment but its structured next action requested another observation. Test one consistent remedy in every presentation.

**Exit** — Launch, handoff and attach each pass their own positive and negative matrix. The operator can begin with a natural request even when the app is closed. No duplicate process, accidental close, hidden target substitution or false no-effect receipt.

### R6 · Make custody, startup and recovery truthful

Use `task-lifecycle.ts`, `execution-journal.ts`, `journal-recovery.ts`, `journal-qualification.ts`, `native/AppPilot.JournalHost/Program.cs`, connected settings and status paths.

- Preserve staged fixes for numeric SID formatting in `scripts/provision-app-pilot-test.mjs`, read-only ACE classification, and case-insensitive canonical identity. Verify setup, repeat setup, settings rollback and absence of leftover deny entries. Test read-only grants, real mutation grants, foreign owners, reparse points and untrusted ancestors. A passing test in a private temp directory proves only that fixture. Never loosen the live DACL.
- Link intent, actual dispatch boundary, terminal outcome, drain and reconciliation to the exact attempt. Cover create, focus, app action and disclosure separately. Determine whether the launch path is journaled at all before blaming launch for a particular hold. Test crashes before spawn, after worker creation, after guardian start, before send, during a partial send, after the effect and before receipt, and after terminal before drain.
- A proved pre-effect failure with proved shutdown can settle cleanly. A possible effect or unproved quiescence remains held. Keep delivery, cleanup and future admission separate. Do not mark a stop clean solely because the current task is empty. Report outstanding holds, live owners, acknowledged historical attempts and corrupt records explicitly, including when status reading is skipped during a native operation.
- Exercise two Pi processes, owner exit, recovery while disabled, reconnect, stale settings and orphan recovery. Reconcile through the existing operator-only digest-bound flow after verifying no live owner. Acknowledgment preserves unknown history. Never copy an old confirmation, delete records, auto-acknowledge or replay. Restart from fresh authority and observation.
- Validate `/app-pilot stop`, `app_pilot_stop`, emergency stop, session shutdown and disconnect separately. Stop revokes the task and target, disconnect also revokes the connection and restores only unchanged owned settings. Preserve concurrent edits. Prove a late callback cannot revive authority.

**Exit** — Every fault has one bounded disposition, a reliable recovery instruction and independent ownership evidence. An acknowledged old hold cannot mask a newer blocker. Production qualification remains a separate R10 gate.

### R7 · Finish one end-to-end Pi task

**Remove avoidable model mistakes.** Reconcile `contracts.ts` guidance, schemas, connected consent, `index.ts` next actions and README. Selection currently recommends a plan even though a direct grant path exists. The connection copy, README and generic capability descriptions disagree about sensitive confirmations. Use the effective authority to determine what is required. Keep restrictions that protect sensitive actions and disclosures.

- In Build, accept a plain-language request. If a human connection is missing, offer a host-owned prompt or explain the exact connect command. Check the actual grant source. `app_pilot_apps` reads approved scope and cannot discover the whole desktop. For simple work allow direct execution under a valid grant. Start a bounded run with an expected result even without a sealed plan.
- For a planned edit, demonstrate a valid minimal template. Include `observe` in the same step as input, bind the fresh view to that step, supply concrete action arguments and let the host derive `exactAction`. Handle `PLAN_STEP_VIEW_SOURCE_MISSING`, `PLAN_STEP_NOT_VERIFIABLE`, `APPROVAL_REQUIRED` and `APPROVAL_ACTION_MISMATCH` before effects. Refuse changed payloads or stale approvals. A user should never have to paste a digest. Enforce view ownership for all proposals, beyond the current click-specific check.
- Add a versioned run record with goal, constraints, route, approved target alias, environment, deadlines, action/disclosure limits, evidence references, actual effects, verification, failure stage and release. Cover early denials, exceptions, cancellation and refusal during focus. Direct attempts today always project an unknown goal. Planned completion can project verified from counts. A click hit, observed tree or delivered action cannot certify the requested outcome. Keep the sanitized report readable after stop.
- For a blank editor use a new disposable document, verify an empty starting state, identify the exact editable control and bind a unique synthetic token locally. Confirm full, bounded post-edit equality, one occurrence, same document, no changes elsewhere and a still-open unsaved state. Check again at the end after pending UI work settles. Independently score with an observer or human witness withheld from the model. Track absence of a save command separately from proof of unsaved state. Declare any app autosave or session-restore limitations.
- Audit `WindowsPostconditionProbe` in `NativeInput.cs`. A matching top-level HWND does not identify an editor. Current type verification assumes prior text plus appended input and a bounded TextPattern read. Test two editors, search box, tab changes, selection, mid-document caret, truncated text, duplicate token, unsupported read-back, delayed rendering, reverted edit, password, Unicode and multiline input. Test focus changes between preparation and dispatch. Require the same intended recipient or send nothing. Keep local comparisons private. Never treat a failed read-back as permission to type again.
- Use one budget for the whole run across planning, observations, provider calls, retries and child handoffs. Bound unchanged views and time without progress. Re-observe following changed state. Require explicit reconciliation of ambiguous writes. Match final wording to separately recorded dispatch, control hit, effect, goal and cleanup.

**Exit** — Run the [M2 trials](roadmap.md) with the real Pi Terminal model and the R3 observer. Test a verified connected session and an explicitly selected standalone grant separately. Require a normal prompt, no alternate tools, a single edit, independent evidence, no operator interference and proven release. Do not save, close, reset or reuse the user's original document.

### R8 · Generalize observation, action and verification

| Audit area | Inspect and change | Positive and negative proof |
| --- | --- | --- |
| Semantic UI | `WindowObservation.Walk` emits a redacted name. Extend `NativeModels.cs`, `ObservationWire.cs`, TS decoding, `observation.ts`, privacy checks and page rendering together. Version the schema. Offer approved labels and enabled, selected, checked, focus and editability states. Keep arbitrary values, secrets and raw identifiers private. | Choose the correct one of two similar controls. Page a large tree without missing IDs. Truncation, privacy masking, omitted fields and unavailable state remain distinguishable. Hostile UI text cannot change the goal or permission. |
| Element identity | Keep staged ancestry and exact matching. In `index.ts` the fresh identity used by the matcher is constructed from scope. Prove actual observed identity at the native boundary. Bind element, ancestry, window, document, role, target, step, view and expiry. Apply to keyboard and all pointer actions. | Replace an element at identical bounds, swap tabs, move controls, introduce overlays or a same-process sibling. A stale or ambiguous target sends zero input. Verify the actual transition beyond a process-level hit. |
| Visual grounding | `visual-grounding.ts` maps advisory points. Mint opaque references tied to the target, environment, capture, crop, resize, physical transform, mask, scene digest and expiry. Revalidate at proposal and dispatch. Prevent raw coordinates from bypassing required binding. | Complete a canvas task with no semantic target. Change DPI, monitor origin, crop, scaling, theme, scene, overlay or mask. Mismatched or replayed points never act. Do not expose a covering app. |
| Provider and evidence | Inspect `connected-vision.ts`, `vision-broker.ts`, `guarded-vision-route.ts`, `privacy-map.ts`, `evidence-store.ts` and `screenshot-provenance.ts`. Verify advertised image support, exact authorized endpoint, model, credential availability and one-use disclosure. Recheck on switch, redirect, retry, export and teardown. | Semantic-only tasks work without vision. A supported guarded route discloses only approved masked data. A text-only or unsupported route refuses clearly. Test replay through SDK history, logs, caches and expired references with synthetic canaries. |
| Capability honesty | Trace every advertised primitive from tool schema through plan, policy, transport, native dispatch, receipt, goal and cleanup. Include selecting text, shortcuts, double/right click, drag, scrolling, waiting, dialogs, save and close where allowed. | Exercise a real visible outcome for each claimed operation. Record unsupported combinations. A no-op click, blocked shortcut, unsupported canvas or interrupted save cannot produce a verified result. |

For each application class, test one unfamiliar layout and one recovery journey. Include a classic Win32 app, packaged Notepad, an accessible form or spreadsheet, an Electron or browser frontend and a canvas. Avoid app-specific shortcuts to the hidden data model. Keep the User role limited to what a customer could learn or do through the frontend.

### R9 · Prove standalone Workflow and prepare Director

1. In this checkout inspect `agent/extensions/workflow/index.ts` around lines 19264, 21207 and 24260, `app-pilot-live-ceiling.ts`, `app-pilot-plan-gate.ts`, `app-pilot-handoff.ts`, and AppPilot's `host-role-ceiling.ts` and `host-session-bridge.ts`. The registry is process-local. Its absence can mean ordinary standalone use. A managed child must prove it has the expected host connection and fail closed if it is missing. Exercise both load orders and real child creation.
2. Ensure Plan, review and other restricted roles cannot launch, select, acquire a reservation, change a plan, observe, act or disclose. Preserve safe status and emergency stop. Exercise commands as well as tools, mid-action role changes, pending confirmations, reloads, provider switches and late callbacks. Validate the effective ceiling again at dispatch.
3. Send the journey and expected result separately from a one-use grant. Bind the exact approved plan revision, row, session, destination, workspace, target identity, capabilities and budget. Drain and prove prior release before the new owner acts. Test two rows, missing extension, duplicate consumer, declined transfer, changed environment, expiry and child death. On a process boundary use an authenticated host bridge or refuse. No copying bearer handles into prompts.
4. Require a current, sanitized child result before teardown and a bounded evidence resolver afterward. Test denied, partial, cancelled and unknown results. A blocked required row cannot be silently completed. Run identical concurrent-use journeys through Build, Plan → Direct Build and Plan → Orchestrator → Builder.
5. For future work only, compare this branch to [DIRECTOR.md](../../../session-worktree/DIRECTOR.md) and [project-evaluation.ts](../../../session-worktree/agent/extensions/workflow/project-evaluation.ts) in `../session-worktree` from the repository root. The latter declares `APP_PILOT_FEEDBACK_CONTRACT` version 1 as future. The current AppPilot bridge refuses `host-policy`. Do not turn that refusal into a blanket permission.
6. Test a fixture-only mapping to `persona`, `journey`, `steps`, `expected`, `actual`, `severity`, `evidenceRefs` and `uncertainty`. Carry candidate, run, actor and attempt identity in the outer result. Mark automation failure separately from simulated product feedback. The Director tree needs its own approved design and implementation for a serialized depth-one User, root controls, bounded preauthorization and retest. Do not edit that tree in the standalone repair.

### R10 · Install, qualify and decide

- Run clean install, upgrade, downgrade/rollback, disabled configuration and uninstall in disposable profiles. Check duplicate loading, SDK compatibility, wrong architecture, stale DLL, missing JournalHost, tampered manifest, stale generated payload, changed provider, unsupported worker and writable deployment. Preserve the original profile. Verify release bytes match tested bytes.
- Exercise the [journal qualification runbook](../app-pilot-journal-qualification.md) including live re-attestation, second-principal denial and crash/power-loss scenarios in a disposable environment. Record skipped, unavailable and destructive tests explicitly. Beta mode is non-durable. Beta evidence cannot certify production storage.
- Execute the [M5 release matrix and paired comparison](roadmap.md). Maintain a per-capability table showing version, environment, operation, proof, failure modes and limits. Stop distribution on interference, wrong target, unauthorized disclosure, false verification, stranded input, uncertain replay or unproved release. Disable the failing capability and return to a known tested build. Do not remove journal history during rollback.

## Verification commands and evidence

Use the repository root for source inventory, launcher checks and Workflow tests. Inspect the profile selected by the launcher before interpreting its result. Run builds in a separate candidate copy containing the intended staged work. Verify each exit code and preserve skips.

```powershell
git status --short --branch
git rev-parse HEAD
git diff --cached --stat
node scripts/app-pilot-launch.mjs --check
node --test scripts/app-pilot-launch.test.mjs scripts/app-pilot-profile.test.mjs
node --experimental-transform-types --test agent/extensions/workflow/app-pilot-live-ceiling.test.ts agent/extensions/workflow/app-pilot-plan-gate.test.ts agent/extensions/workflow/app-pilot-handoff.test.ts
```

From `agent/extensions/app-pilot`, the first two commands below reproduce the six-suite sample from this review against an existing verified bundle. Register all new tests in the actual package scripts. Add the permanent native regression cases to the native harness and ensure the normal verifier invokes them. A passing fake worker remains a useful unit test.

```powershell
$env:APP_PILOT_HELPER_EXE = (Resolve-Path 'native/artifacts/win-x64/AppPilot.Helper.exe').Path
node --experimental-strip-types --test tests/observation.test.ts tests/standalone-task.test.ts tests/visual-grounding.test.ts tests/input-binding.test.ts tests/launch-flow.test.ts tests/native-protocol.test.ts
npm run typecheck
npm test
npm run test:runtime
npm run test:guarded-vision
npm run test:protected-host
```

For native changes, verify the actual x64 `dotnet` on PATH, RID, SDK 10.0.405 and project pin. Set `APP_PILOT_DOTNET_EXE` to that binary in the test process. Build the single-file JournalHost with `npm run build:journal-host -- --single-file --output <absolute-external-candidate-directory>` and point `APP_PILOT_JOURNAL_HOST_EXE` to the generated executable. Build the helper and manifest together. Regenerate hosted and protected closures through their build scripts when affected. Re-run unit tests after regeneration.

```powershell
dotnet --info
npm run build:native-contract
npm run test:native-contract
npm run build:native
$env:APP_PILOT_HELPER_EXE = (Resolve-Path 'native/artifacts/win-x64/AppPilot.Helper.exe').Path
$env:APP_PILOT_JOURNAL_HOST_EXE = (Resolve-Path 'native/artifacts/win-x64/AppPilot.JournalHost.exe').Path
npm run test:native
npm run test:journal-native
dotnet run --project native/Observation.Tests/Observation.Tests.csproj -- --input-policy-only
npm run test:installed-native
npm run verify:native-package
```

Use a writable isolated npm cache. For previous provisioner skips, distinguish the absent legacy managed-child reader from the Workflow extension that is present. Cover the equivalent protected-deployment contract or document why it is outside the supported configuration. Match packed and loaded hashes. An installed handshake with zero grants proves startup only.

The live `npm run test:observation:native` and `npm run test:input-crash:native` fixtures can inject real input. Run them only with current authorization in an isolated disposable interactive environment. The live opt-in is `APP_PILOT_LIVE_UI_CONSENT=1`. Do not set it by default. The crash script builds a debug helper. Repeat critical scenarios through the actual installed artifact. Register the new two-app and real Pi journey tests separately. Keep live provider permission and pixel disclosure distinct. If live prerequisites are missing, complete the offline work and report the exact remaining gate.

### What Pi should return

For each work package, return build fingerprints, changed files, failed-before and passed-after case IDs, regression commands and counts, skipped checks, first open failure and next safe action. Each live trial must include the route and grant source, operator overlap interval, independent A and B checks, target lock and release evidence, dispatch count, visible result, unresolved constraints, journal disposition, sanitized evidence references and expiry. Publish no raw session files or private data.

Keep five verdicts independent — **driver repaired**, **existing local app usable concurrently**, **standalone journeys qualified**, **replacement demonstrated for named tasks**, and **Director integration accepted**. A pass at one level does not settle the others.
