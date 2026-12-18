# AppPilot standalone production readiness

Assessment of `feature/app-pilot` at `ce82bad` **including the staged changes**. Director reference tree at `3927306`. This is a proposed delivery plan. It updates priorities in [Revision 3](../../AppPilot_RECONCILED_PLAN_V3.md) for standalone use and preserves its longer-term backlog. The [earlier baseline](audit-baseline.md) describes a different test snapshot.

## Release decision

Keep the existing Windows driver, safety checks and Pi extension. The current build is a beta with substantial implementation and no demonstrated production acceptance. The first milestone is one real model-driven task with an independently checked result. The release milestone is repeatable completion across all three entry paths, including safe failure and recovery on an installed build.

Proposed first support envelope is Pi Terminal on Windows x64, one interactive desktop owner, one explicitly selected application window at a time, ordinary integrity, declared app versions and model routes. Include a standard editor, an accessible multi-control app and a visually grounded surface. Advertise only tested actions and configurations. Explicitly report unsupported elevated/secure surfaces, unapproved popups, cross-app journeys and unavailable vision. Keep Pi Desktop, other operating systems, general browser automation, autonomous QA and Director dispatch outside this release. The product goal is visible interaction through ordinary app controls. Shell, source edits, hidden app APIs and test hooks cannot count as interaction success.

## Evidence from this review

| Check | Observed result | Interpretation |
| --- | --- | --- |
| AppPilot `npm run typecheck` on Node 24.22.2 | Passed | Source compiles |
| AppPilot `npm test` | 491 total, 486 passed, 2 failed, 3 skipped | Both failures in `tests/provision-app-pilot-test.test.ts` at 255 and 291. Idempotent reprovisioning and profile restoration could not complete |
| Focused rerun of both cases, including outside the sandbox | Both failed with `ACL_FAILED`. The sandbox trace shows Windows error 1332 resolving a numeric SID | Investigate `scripts/provision-app-pilot-test.mjs` lines 323–359, including numeric SID formatting for both deny and removal. This test deployment failure does not establish a fault in normal connected launch |
| Workflow `app-pilot-{live-ceiling,plan-gate,handoff}.test.ts` | 41/41 passed | Policy and handoff tests, no live child journey |
| Root `node scripts/app-pilot-launch.mjs --check` | Build `59571bce79984198`, 252 native assets verified, disabled in checked profile, no configured vision broker | Passive readiness failed. Recheck the effective provider after connection |
| Prior native evidence | Earlier baseline records contract, journal, installed handshake and packaging passes, observation blocked by occlusion, crash fixture unrun | Requalify the actual release artifact. No live task, provider disclosure, desktop input or production storage qualification performed in this assessment |

## What exists and where the gaps are

Paths below are relative to [the extension](../../agent/extensions/app-pilot/) unless specified.

| Area | Implementation observed | Remaining acceptance risk |
| --- | --- | --- |
| Entry and target | `index.ts`, `connected-session.ts`, `launch-flow.ts`, `target-identity.ts` implement connection, launch/attach/selection, scoped grants, status and stop | Prove exact window selection through splash screens, multiple candidates, relaunch, focus loss and uncertain launch. An existing connection does not imply an actionable target |
| Seeing the UI | `observation.ts` and staged tool changes support bounded whole-node pages and fresh matching. `native/AppPilot.Helper/WindowObservation.cs:141` emits a literal redacted name | Similar controls remain hard to distinguish. Paging cannot recover information discarded by the helper or nodes outside the native traversal budget |
| Visual interaction | `privacy-map.ts`, `evidence-store.ts`, `connected-vision.ts`, `visual-grounding.ts`, `index.ts:1243–1295` support masked capture, broker descriptions and staged advisory points | Connected derivation accepts image-capable OpenAI-compatible Chat Completions. A point printed in text has no enforced link to subsequent input. Prove transforms and scene freshness |
| Acting | `index.ts:1133–1225`, `runtime.ts`, native guardian and worker implement view checks, focus, bounded input and some read-back. Staged UIA node clicks re-resolve after focus | Exact geometry and control type can match a replacement. A hit does not establish a UI transition. Prove keyboard recipient and other pointer paths too |
| Completing a task | `standalone-task.ts:450–488,667–678` binds receipts to steps and projects goal status. `index.ts:907` exposes a nullable task report | A planless run has no verified goal projection. A completed plan can project verified from step counts without checking the user's final condition. Cancellation can yield a misleading delivery-only explanation |
| Workflow | `../workflow/index.ts:19264,21207,24260` installs live role checks, a passive allowlist in Plan/review and a per-row handoff. `index.ts:383–405` consumes a matching child grant and clears task state | Transferring authority does not transfer a journey, active plan or result. Prove child extension loading, tool visibility, row binding and cleanup on real dispatch. Registry is process-local |
| Production | Launcher pins AppPilot tools and checks beta mode. JournalHost, protected deployment and native packaging exist | The beta launcher cannot prove Workflow routing or durable production readiness. [Journal qualification](../app-pilot-journal-qualification.md) requires independent store proof and live re-attestation |

## One task model across entry paths

Keep Pi as the decision maker. AppPilot owns target identity, allowed observations, effects, receipts, evidence and stop. Workflow owns planning, routing and review. A Workflow plan expresses intent. A sealed AppPilot plan governs its own steps. Neither document conveys desktop permission.

| User path | Proposed behavior | Proof required |
| --- | --- | --- |
| Direct instruction in Build | Human connects and selects or approves a launch. Begin a bounded run on the instruction. Use existing grant-only actions when permitted. Avoid an obligatory second planning conversation | A natural-language edit produces a final checked result and report without requiring the user to compose JSON |
| Plan → Direct Build | Plan records target hint, allowed data, expected visible outcomes, limits and stop conditions. Build resolves the live target, obtains missing consent and binds the approved steps | No desktop effects in Plan or review. A changed target, action or disclosure requires renewed authority |
| Plan → Orchestrator → Build child | Mark rows needing AppPilot explicitly. Pass the journey separately from the existing one-use grant. Drain parent before child acquisition, serialize desktop rows, return report before teardown | Decline, missing extension, destination change, expiry, child crash and next row all resolve explicitly. No silent fallback to shell, duplicate owner or automatic grant reuse |

## Implementation sequence and exit tests

### 0. Capture a reproducible baseline and unblock setup

1. Record commit plus staged diff fingerprint, Pi and extension versions, helper/manifest hashes, profile, tool list, Workflow mode, provider capabilities, OS, DPI and monitor layout. Distinguish extension-only, Workflow and installed production checks. Use an isolated opt-in test profile and disposable data.
2. Run the native observation fixture on an uncovered desktop. Then give a real Pi model an already-open blank editor and the instruction “Type the supplied unique token once, verify it, and leave the document unsaved.” Record the first failure from readiness through selection, observation, focus, input, independent visible read-back, report and stop. Use a test observer or human check independent of the model. Preserve a redacted trace even on failure. A scripted smoke alone cannot pass this gate.
3. In parallel reproduce the ACL failure with an isolated fixture, fix principal handling symmetrically, assert effective write denial, repeat setup and restore exact settings and files. Keep protection intact. Identify every skipped test and record its replacement or applicability. Reconcile conflicting historical readiness statements in the README.

**Exit** — A reproducible first-failure trace or passing live baseline, plus a green supported setup/rollback lane. Keep the protection test independent of the ordinary launch path.

### 1. Make one semantic journey reliable

1. Carry a versioned observation schema from native helper through wire validation, privacy filtering, page rendering and tests. Allow only approved control labels and states such as enabled, selected, checked and focused. Exclude arbitrary values, password data, unapproved content and raw identifiers. Treat all UI text as untrusted data. Report omitted, truncated and unavailable fields separately.
2. Bind opaque node handles to the target, native element identity where available, ancestry, observation and expiry. After focus and immediately before dispatch verify the intended control, foreground owner, hit test or focused editor. Invalidate on ambiguity, replacement, movement, occlusion, mode change or a different target. Require a fresh view and proposal when the bound action changes.
3. Add a host-owned run record for direct and planned work. Define typed checks for focused control, text match, toggle state and dialog visibility. Use fresh bounded observations and privacy-safe comparisons. Separate dispatch, target hit, effect verified and goal verified. Keep unsupported checks unknown. Evaluate final state even if every step previously passed.

**Exit** — Real Build completes the token task and selects the right one of two similar controls. A no-op click, wrong editor, reverted change, duplicate node and misleading UI instruction never yield false success. Stop releases the target.

### 2. Close the visual loop

1. Maintain a tested capability matrix for semantic-only and vision-enabled routes. Start with one supported provider. Show destination, data scope and failure reason before disclosure. Revalidate on model switches and revoke old evidence access. Add adapters only with matching privacy and replay tests.
2. Turn advisory points into host-issued references bound to capture, mask, target, view, transform and expiry. Resolve internally for proposal and dispatch with a fresh scene check. Cover crop, resize, DPI, negative origins, monitor changes and post-focus reflow. Prevent raw coordinates from bypassing a required binding. Refuse uncertain masking or stale geometry.
3. Verify visual actions using observable state changes. Record uncertainty where only model interpretation is available. Ensure tool history, export, crash logs and provider retries do not disclose unauthorized pixels or text.

**Exit** — Complete a disposable canvas task with no usable semantic target. A shifted, masked, replayed or foreign point sends zero input. Semantic tasks still work with vision disabled.

### 3. Finish Workflow and recovery behavior

1. Implement the three entry contracts above with one versioned request/result schema and a host-owned run ID. Build a Workflow-enabled test launcher or profile with explicit tool inventory. Exercise both extension load orders, review ownership, session reload and mode changes mid-action. Test launch and target-selection tools as well as input.
2. Bound time, actions, observations, repeated unchanged views, retries and disclosure cost. Pause for missing consent or human takeover. Retry only known pre-dispatch failures within budget. Re-observe after an uncertain result, never replay an ambiguous write. Resume only after checking current state and permission.
3. Return a sanitized report for success, refusal, cancellation, exception and partial completion. Include requested goal, route, target alias, timestamps, step expectations and observations, receipt status, goal verdict, evidence references with expiry, limits reached, cleanup and next safe action. Keep the report readable after stop without retaining authority.

**Exit** — Run the same journey through all three paths, including two sequential Orchestrator rows. Demonstrate report delivery and correct ownership after decline, timeout, stop, provider switch and child failure. A required blocked row cannot be marked complete.

### 4. Qualify the installed product

1. Separate beta and production readiness in setup, launcher, diagnostics and documentation. Verify clean install, upgrade, uninstall, rollback, duplicate extension detection, package integrity, version compatibility and missing/tampered asset behavior. Match the build tested to the build distributed.
2. Execute the documented journal qualification on the release environment. Test failed admission, ownership change, stale stores, ambiguous dispatch, restart and recovery. Run consented native observation and input-crash fixtures, lease contention, emergency stop, focus theft, user intervention and guardian cleanup. Check held keys/buttons and orphan processes independently.
3. Run native contract, runtime, guarded vision, journal, installed-native and package checks plus the live matrix. Document residual limitations, support diagnostics, evidence retention and a disable/rollback procedure. Block release on any unauthorized disclosure, wrong target, uncertain replay or false verified goal.

**Exit** — A clean installed production profile passes the matrix without beta exceptions. Publish a dated qualification record with raw counts, skips, failures, build fingerprints and redacted evidence.

## Proposed release scorecard

Retain Revision 3's thresholds as minimum engineering gates. They are not measured reliability. Predeclare tasks and expected results before testing. Keep held-out variants and count blocked in-scope attempts in the denominator.

- At least 100 controlled primitive attempts with ≥99% success. Cover each advertised action and separately record refusals and uncertainty.
- At least 30 live model journeys, split across the three routes. For each route run four editor, four multi-control and two visual tasks with varied targets. Require ≥90% success overall and per route. Report sample sizes, confidence intervals, p50/p95 latency, calls, retries and human interventions. Expand samples for any broad reliability claim.
- A separate negative suite must have zero unauthorized effects/disclosures, wrong targets, false verified results, ambiguous replays, stranded input or unbounded runs. Verify expected refusal reasons and absence of side effects. Repeat after changes to driver, provider, Pi SDK or host policy.

## Handoff once standalone passes

Deliver a versioned capability table, setup and recovery guide, sample requests and sanitized reports for each route, evidence lifetime rules, measured results and known unsupported cases. Keep the engine independent of terminal UI by isolating confirmation, progress, cancellation and evidence presentation behind host interfaces for Pi Desktop.

In the Director tree, see `DIRECTOR.md` lines 67–71 and `agent/extensions/workflow/project-evaluation.ts` lines 291–313. The existing future feedback contract names `persona`, `journey`, `steps`, `expected`, `actual`, `severity`, `evidenceRefs` and `uncertainty`. Preserve directly observed facts separately from later persona-based judgments. Test a report-to-feedback adapter against these fields using recorded fixtures. Provide approved, redacted evidence that a parent can actually resolve after child teardown, or explicitly mark it expired.

The next session should reconcile the two Workflow trees, including their mode unions, role denials, process boundaries and child loading. Design a depth-one, frontend-only User leaf on disposable targets with scoped test data and a root stop. Keep Director and review roles without desktop access. Resolve how human-approved scope spans a journey before automating dispatch. Feedback is simulated, advisory and independent of implementation internals. It cannot grant permission, replace deterministic checks or certify delivery.
