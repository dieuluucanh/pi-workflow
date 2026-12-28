# AppPilot roadmap

**Proposed delivery order · 18 December 2026**  
[Whitepaper](whitepaper.md) · [Implementation handoff for Pi Terminal](repair-plan.md)

## Product decision

**Unpublished. Local build only. Release remains on HOLD:** one limited live background `setText` write with independent full-value read-back exists on the tested packaged Notepad, but no complete M2 journey or concurrent-use qualification exists and the [P4 native attempt](p4-concurrent-use-evidence-2026-12-23.md) failed. See the [claim ledger](claim-ledger-2026-12-28.md) for authoritative claim scope, the [release decision](release-decision-2026-12-28.md) for the release disposition, and the [P5 operator checklist](m2-operator-trial-checklist-2026-12-28.md) for the mechanism that will collect future human evidence. The first milestone is a Pi Terminal user completing a real task while continuing to use other apps normally. The present implementation can observe a window in some runs, but it has no demonstrated independent input path.

Keep the Pi extension, journal, native boundary, consent and evidence machinery where they meet the contract. Change the execution architecture where it assumes control of the shared foreground. A successful foreground-only run in a test environment diagnoses the driver. It earns no concurrent-use acceptance.

This proposal updates the order in the [standalone readiness plan](standalone-readiness-plan.md) and [Revision 3](../../AppPilot_RECONCILED_PLAN_V3.md). Their test history, backlog and engineering thresholds remain useful. The requirement for **exclusive target use and uninterrupted operator use everywhere else** applies from the first milestone. A hands-off instruction, global input lock, pause on unrelated activity or automatic focus transfer is a failure.

## Delivery sequence

| Milestone | Depends on | Deliverable | Exit decision |
| --- | --- | --- | --- |
| M0 · Reproduce the failures | Current tree and dated evidence | A pinned build, redacted timeline, failing regressions and coverage map. | Pi can separate setup, launch, observation, approval, dispatch and cleanup failures without asking the operator to try random fixes. |
| M1 · Prove independent use | M0 | Correct native contracts and a working two-app test with a real input boundary. | Show that the operator retains keyboard, pointer, foreground and clipboard while the agent controls only its target. Record unsupported operations explicitly. |
| M2 · Deliver the first standalone journey | M1 | Natural-language direct Build in Pi Terminal with consent, launch or attach, verified edit, report and release. | Pass the Notepad tests below on an installed test build. Both existing-target and fresh-launch results are required for the full claim. |
| M3 · Generalize the interaction loop | M2 | Useful semantic controls, protected visual interaction, typed outcome checks and bounded recovery. | A new app with similar-looking controls and a canvas with no usable semantic control both work under concurrent use. |
| M4 · Qualify both planned paths | M2, M3 | Plan → Direct Build and Plan → Orchestrator → Builder using the same request, reservation and report. | All three standalone routes complete the same benchmark. Interrupted or stale rows cannot claim completion. |
| M5 · Decide standalone readiness | M2–M4 | Verified installation, production journal, recovery guide, measured scorecard and capability table. | Release only the combinations meeting the quality and safety gates. Record the comparison with the reference workflow separately. |
| M6 · Introduce Director's User | M5 and an approved change to the Director design | A serialized, depth-one, frontend-only User on a disposable candidate, with bounded evaluation and retest. | Director receives trustworthy simulated feedback, distinguishes automation failures and proves a corrective cycle without granting itself desktop access. |
| M7 · Expand coverage | Qualified standalone core, M6 for feedback-driven features | More apps, drivers, hosts, platforms and reusable journeys. | Each addition passes the same independent-use, evidence and safety gates before being advertised. |

The [repair plan](repair-plan.md) supplies the work items, tests and stop conditions for M0–M5. An offline Director report adapter can be designed against fixtures earlier. Live dispatch waits for a separately authorized integration in the Director tree.

### M0–M1 · Remove the causes of repeated failure

- Reproduce a signed observation followed by the exact input probe in the production authorization path. Test guardian button tracking, crash barriers, startup and what happens while the operator confirms an action in Pi. Distinguish planned one-use approvals, direct grants and connected sessions.
- Test local background control and separate interactive execution as distinct capabilities. Qualify target reservation independently from action delivery. Both are necessary. Give the existing local Notepad experiment priority because it exposes the hardest compatibility question.
- Choose the backend by evidence. A control that can change without focus still needs app-only exclusion. A shield that blocks target clicks still needs a way to act without borrowing the operator's keyboard. A dedicated worker needs verified separation from the host and a real, viewable frontend.
- If existing-window Notepad cannot be controlled safely, identify the missing capability and investigate another target-addressed backend. Continue the independent fresh-target work. Keep the existing-window milestone open and state exactly which journeys remain unsupported.

### M2 · The first user-visible demonstration

Start with a disposable blank Notepad document and a second app containing an unrelated draft. The operator sends one ordinary request to Pi.

> Use AppPilot to enter this unique token once in the blank Notepad document. Verify it, leave the document open and unsaved, then give control back to me.

Supply a fresh synthetic token for every trial. The operator works in the second app across startup, actions, verification and release. Exercise the following trials separately.

| Trial | Required evidence |
| --- | --- |
| Existing local Notepad | Same process lifetime, window and document before and after. Verify exact text once, no save or close, no operator interaction with the reserved app, no disruption elsewhere. |
| Fresh Notepad | Start with no window. Verify authorized launch, actual app identity, first editable document and the same result. Include an already-running background instance and a launch handoff. |
| Keystroke-specific instruction | Prove keyboard behavior when requested. Record a semantic text-setting result separately. A fresh isolated instance cannot replace the chosen local document. |
| Stop and retry | Stop mid-journey, show immediate fencing and bounded release, inspect state independently and begin a new authorized attempt without duplicating a write. |
| Normal activity in Pi | The operator responds to a real confirmation while the target is reserved. The response reaches Pi, no key reaches the target and the next authorized action still works. |

Run these through a clean Pi Terminal process with the intended AppPilot build. Label plain extension tests, Workflow Build, Pi Preview/Desktop and packaged production results separately. Each successful trial needs an independent observer and an evidence reference. Repeat with fresh processes and warm sessions before proceeding.

### M3–M4 · From one edit to useful computer use

Add semantic labels and states under a disclosure policy, verified control identity, exact text predicates, toggle and dialog checks, safe handling of delayed UI, and a masked visual route. Cover mixed DPI, secondary monitors, overlapping windows, same-process siblings and an inaccessible or misleading control. Preserve the distinction between interaction through the frontend and application internals used only by independent test instrumentation.

A standalone action plan describes outcomes, allowed data, budgets and limits. Execution rebinds those facts to a qualified live environment. Plan and review remain passive. Orchestrator delegates a designated UI row, releases its own authority, serializes the next owner and waits for a current report before settlement. Exercise two consecutive rows, denial, timeout, provider switch, worker death and restart. Missing access, uncertain custody and unsupported controls prevent acceptance.

### M5 · Release and comparison

The initial support table should name Pi version, Windows build and architecture, extension and native build, target app/version, local or isolated environment, model route, approval mode, action set, background behavior, capture coverage and known limitations. A broader “any app” claim requires independent evidence beyond this initial table.

**Proposed minimum gates** retain the prior numerical targets. They are not measured results.

| Gate | Pass condition |
| --- | --- |
| Native primitives | At least 100 predeclared attempts, at least 99% successful. Include every advertised action and report per-action results. |
| Model journeys | At least 30 live journeys. Each of the three routes gets four editor, four multi-control and two visual tasks. Require at least 9/10 per route and 27/30 overall. Enlarge the matrix to cover every advertised environment and action family. |
| Concurrent use | Run every counted journey with independent operator activity. Prove continued progress, target exclusion and release. Zero cross-app input, blocked unrelated events, clipboard interference, focus or pointer theft, unauthorized capture, or instructions to stay idle. |
| Negative and recovery tests | Zero unauthorized effects or disclosures, wrong targets, false verified results, uncertain replays, stranded input, orphan locks, unbounded retries or privilege expansion. Pass deliberate negative controls that prove the observers can detect violations. |
| Distribution | A clean installed production candidate passes package verification, upgrade, rollback, uninstall, version mismatch, crash and [journal qualification](../app-pilot-journal-qualification.md) checks without beta exceptions. |

Freeze tasks, budgets, disposable data, expected outcomes and holdout variants before running. Count every in-scope start including blocks and timeouts. Report first-try and eventual completion separately, sample sizes, uncertainty intervals, p50/p95 latency, tool calls, retries, prompts, intervention time, release latency and cost. Keep skipped tests and unavailable environments visible. A safety violation vetoes release regardless of the average.

**Replacement experiment.** Select the actual ChatGPT or Codex Computer Use configuration the user wants to replace. Run paired trials on equivalent reset environments with the same goals, time limits, operator workload, data and independent scoring. Randomize order. Include an editor, a form or spreadsheet, a browser or Electron app, a custom visual surface, a multi-step correction and a failure/recovery journey. Record differences in provider, policy and available tools. Compare products as actually usable, then isolate model/backend differences where possible.

Before testing, agree which journeys are indispensable and what differences in reliability, intervention time and cost are acceptable. Report wins, losses, ties, unsupported cases and inconclusive samples. The minimum release matrix alone cannot prove parity. Recommend replacement only for a named scope that clears the absolute gates and the agreed comparison. Without comparable reference runs, report independent readiness only.

### M6 · Director integration

Follow the [Director User boundary and separate-design requirement](claim-ledger-2026-12-28.md). Reconcile the two Workflow trees and pin a tested AppPilot package before enabling a role. The future User is a sibling of the other managed roles, scheduled by Director through its Supervisor. It has no descendants. Direct Build remains a standalone option. The historical sibling-checkout references `../../../session-worktree/DIRECTOR.md` and `../../../session-worktree/agent/extensions/workflow/project-evaluation.ts` are not present in this checkout and are retained only as plain-text provenance.

1. Bind the persona, journey, disposable environment, candidate revision, approved test data, budgets, allowed disclosure and expected visible outcomes. Keep implementation hints out of the User context.
2. Test the future feedback schema offline after a separate Director design defines it. Separate observed facts, persona judgments, product defects, automation failures and unknowns.
3. Prove one real journey, a seeded visible defect, an automation-only failure, root stop and an expired evidence reference. The parent receives evidence it can resolve after child teardown without inheriting live access.
4. Show Director commissioning a correction through the normal reviewed implementation path, then retesting the same journey on the new candidate. Bound attempts and spend. A passing simulation cannot replace deterministic checks or human research.

### M7 · Long-term product direction

Expand the UI task library to expert workflows, browser and multi-app journeys with explicit target handoff. Add host adapters for other agents and additional platforms after the same contracts are portable. Consider another driver where measured gaps justify it. Reuse successful strategies only after review and regression testing. Learned actions always resolve the current UI and require current authority.

## Evidence to leave after each milestone

Publish a local dated record of source and artifact identities, exact tests and environment, failures with first causal stage, independent observations, unresolved risks and the supported scope. Mark each result **passed**, **failed**, **blocked**, **unsupported** or **not run**. Later builds inherit test cases and history. They must earn their own results.

---

## Historical: zero-setup local Windows product status — 19 December 2026 (superseded snapshot)

**Current status:** the [claim ledger](claim-ledger-2026-12-28.md) supersedes this snapshot for capability claims and release disposition. This section preserves the 19 December implementation and automation record; its live/external column, including “No live desktop trial run” and “no live desktop trials,” describes only that dated snapshot. Later limited live activity is recorded in ledger C08; it does not qualify a complete M2 journey or concurrent use.

**Product path at this snapshot:** zero-setup local Windows x64. Ask Pi in a normal profile;
config schema 5 defaults to `enabled: true`, `mode: "local"`; background UIA is the
default; foreground takeover requires explicit approval; Stop and privacy/evidence
are always available. No manifest, worker, environment file, env flag or setup
command is required for normal use, and stale `route-qualification.json` /
`worker-environments.json` files are ignored. See
[architecture](architecture-2026-12-19.md),
[capability table](local-app-capability-table.md),
[evidence](implementation-evidence-2026-12-19.md), and
[real-session user guide](real-session-testing-2026-12-19.md).

| Plan milestone (zero-setup local Windows) | Implementation status | Automated verification | Live / external status |
| --- | --- | --- | --- |
| M1 · Zero-setup policy, defaults, route model | **Implemented** — schema 5 enabled/local defaults, versions 1–4 migration, global-only posture, runtime-derived local capability ledger, mode selection in existing route mapping/authority, status/next actions free of setup instructions. | Config/route/M1 zero-setup suites and native policy tests passed; default path ignores stale runtime files. | No live desktop trial run. |
| M2 · Background UIA semantic action engine | **Implemented** — semantic observe tree, node-addressed invoke/toggle/select/expand/collapse/setValue/scroll, literal setText, stale/ambiguous/password/modal/read-back refusal, no mutation or replay. | TS local-protocol/backend/semantic tests and native Concurrency/Observation policy tests passed. | Awaiting live app verification (stock apps/UIA providers). |
| M3 · Background reservation/exclusion | **Implemented** — target-scoped provider-preserving `ReservationExclusion`, lease/generation/task binding, synchronous fencing, uncertain-cleanup block, serialized stop/drain. | M3 tests and native reservation/exclusion policy tests passed; offline concurrent-use harness passed. | Awaiting live desktop crash/modal/owner-change verification. |
| M4 · Foreground takeover + unified action routing | **Implemented** — explicit foreground lease/approval disclosure, decline zero-effect, physical-input interception/fence, real native action routing, zero-setup launch resolution with trusted identity anchors and ambiguity refusal, foreground crash/uncertain no-replay. | M4 tests and native foreground policy tests passed. | Awaiting live Windows Notepad/pointer/drag/launch verification. |
| M5 · Visual observation + active-model vision | **Implemented** — active image-capable model derivation (zero vision config), bounded out-of-band guarded-vision describe, masking/provenance/stale-frame/DPI/replay refusal, text-only semantic-only refusal, owner cleanup. | M5 tests with fixture PNGs/fake HTTPS passed. | Awaiting live canvas/real provider verification. |
| M6 · Reliability/recovery + acceptance harness | **Implemented** — bounded loop/budgets, mapped failure scenarios (app exit, target replacement, modal, DPI/monitor, model switch, stale view), second process/competing reservation, stop/cancel/timeout/crash, inert human zero-setup smoke script. | M6 reliability/smoke tests and native policy tests passed. | Awaiting live crash/recovery and human smoke execution. |
| M7 · Packaging, UX, docs, release gate | **Implemented** — model guidance/status/errors/README zero-setup; schema-5 docs; package files[] updated; native rebuilt with pinned SDK 10.0.405 + JournalHost; generated closures checked; pack/unpack/overlay/restore and helper status smoke verified; docs/evidence/roadmap updated. | Typecheck, full unit suite (except documented sandbox ACL failures), offline concurrent-use, closure/package/native tests passed; see dated evidence for exact counts. | **Release/claim still held:** no live desktop trials, no real provider vision, no live Computer Use comparison; pre-existing sandbox icacls ACL tests fail (1337). |
| Director User role | **Not implemented** (separate approved design required). | — | — |

**Snapshot readiness:** implemented and automated-verified with injected native ports/fake
transports/fixture PNGs; **not live-qualified** and **no unverified ChatGPT Computer
Use parity claim** at that dated snapshot. Live verification was the remaining gate. At that snapshot, only the zero-setup
local product path was primary; the isolated worker and qualification manifest flows
were optional/legacy advanced tooling. Current claim scope is maintained in the [claim ledger](claim-ledger-2026-12-28.md).

---

## Historical: worker-first implementation status — 19 December 2026

> **Historical/optional (superseded by the zero-setup local product status above).** This table records the earlier worker-first architecture and its external worker provisioning blockers. It is not the current product path and requires no action for normal use.

Status record for the revised architecture implementation
([architecture](architecture-2026-12-19.md),
[evidence](implementation-evidence-2026-12-19.md),
[provisioning](worker-provisioning.md),
[real-session testing](real-session-testing-2026-12-19.md)).
At that snapshot, the review superseded the earlier delivery order where they
conflicted and described the isolated interactive worker as the primary
general-purpose backend. That wording is historical, not current policy: worker
provisioning is optional/legacy advanced tooling and is not required for normal
use. See the [current claim ledger](claim-ledger-2026-12-28.md).

| Milestone | Implementation status | Automated verification | Live / external status |
| --- | --- | --- | --- |
| M0 · Reproduce failures | **Implemented** — route place binding, honest `missing`/`mismatched` diagnostics, earliest `firstCause` vs `firstUnavailable`, separate `grantedOperations`/`executableOperations`/`route`/`readiness`, launch guidance no longer suggests manual open without a route; receipt/payload conflict and cold connector fixed. | Typecheck, route/diagnostics/local suites, worker/qualification suites passed. | Historical session only; no new live Pi session run. |
| M1 · Prove independent use | **Implemented, awaiting real-environment verification** — C# guest worker with separate desktop protocol, real `SendInput` keyboard/pointer, UIA, bounded PNG capture, lease watchdog; pinned transport + operator worker environment registry + `WorkerSessionController` wired into registered tools; local semantic path fixed for tab/document identity and write-boundary recipient checks. | Native Concurrency.Tests, Observation.Tests input policy, real native guest handshake over pinned framed transport, worker-production/transport/concurrent-use tests passed. | **Blocked external infrastructure**: no provisioned interactive worker/VM/bridge configured; no live two-app trial; local Notepad unqualified. |
| M2 · First standalone journey | **Partially implemented; awaiting live qualification** — worker launch/observe/act/verify/release wired through Pi tools; local semantic setText path preserved behind human-installed qualification manifest; unsaved indicator remains explicitly unavailable. | Offline production-tool composition tests (fake pinned transport) passed; native build rebuilt. | Not run: no live Notepad/worker/Pi session; any live positive manifest must be observed by the operator (`/app-pilot route qualify`) — never auto-generated. |
| M3 · Generalize interaction loop | **Implemented core, awaiting live trials** — exhaustive worker act schema (type/key/chord/click variants/drag/scroll/move/focus/wait/set-empty-text), bounded capture transport, direct PrintWindow fallback for visual-only surfaces, fresh scene revisions, verification. | Action schema/receipt conflict/capture validation tests passed; native guest protocol tests passed. | Live notepad/multi-control/browser/canvas/unseen-app trials not run; host guarded vision disclosure for worker captures is **not implemented** yet. |
| M4 · Planned / Orchestrator paths | **Partially implemented (shared runtime/route)** — direct/planned/child routes use the same runtime route authority; no separate worker child handoff live-tested. | Route-path agreement covered offline (standalone/connected surfaces, worker-production). | Live planned and Orchestrator child journeys not run. |
| M5 · Standalone readiness | **Hold** — no live acceptance matrix, scorecard or installed production qualification has been run; provisioner ACL tests fail only in this sandbox (`icacls` 1337). | Offline package/closure/protected-host/typecheck/native build passed. | Release held; requires real worker provisioning/qualification and M5 matrix. |
| M6 · Director User | **Not implemented** in this tree (future approved design required). | Fixture-only role ceiling/feedback groundwork remains from prior rows. | Blocked by design approval and live M5. |
| M7 · Expand coverage | Not started beyond generic worker operations. | — | — |

### Non-negotiable concurrency status

- Host focus/cursor/clipboard are never touched by the worker route: the real
  driver runs inside the guest worker and the host transport carries only closed
  framed messages.
- Existing-local shared-foreground launch and local physical keyboard remain
  explicitly unsupported; no silent fallback or weakening was introduced.
- Simulated fixtures cannot qualify production; worker qualification evidence
  comes only from the operator-owned environment record and reviewed qualification
  run.
- Live operator-productivity proof (sustained typing/drag in another app while the
  worker acts) remains **awaiting real-environment verification**.
