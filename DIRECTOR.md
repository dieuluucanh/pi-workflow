# Director — autonomous software delivery

**Architecture authority · revision 1 · proposed target**  
This document is the single source of truth for the intended Director architecture. It is a design contract, not a claim that features have shipped. Read it before planning, implementing or reviewing Director work. The human's current instructions and grants govern authority. The running code and dated verification records establish what actually works. When the design changes, update this document and record the rationale before propagating changes to dependent briefs. Do not silently resolve a conflict by weakening a permission or acceptance requirement.

## Product promise

A user describes a project or feature, answers focused questions, reviews an evidence-backed roadmap and authorizes the work once within clear limits. Director manages the project through successive reviewed plans, verified implementation, integrated evaluation and corrective work. The user can change requirements or stop execution at the root. The product is delivered when its agreed outcomes hold on the integrated candidate. A list of green tasks alone cannot establish that.

### Runtime topology

```text
Human ↔ Director root   (project decisions and user-facing controls)
              ↕
       Supervisor       (serialized host coordination inside the root)
              ├── Researcher                    read-only leaf
              ├── Reviewer                      native roadmap review
              ├── Planner ↔ nested Reviewer      milestone plan
              └── Orchestrator → Builder        verified implementation
                  [future sibling: User via AppPilot]
```

The tree shows possible relationships. One managed child owns the active Director operation at a time. Preserve maximum session depth two. Milestone groups are visual labels. Explorer remains a lightweight retrieval capability. Director always hands an approved implementation plan to Orchestrator. Standalone Direct Build continues to exist outside Director. Direct Build as a Director destination is deferred.

## Who owns what

| Owner | Decisions, state and limits |
|---|---|
| Human | Product objective, material updates, budget and permissions. Can intervene, revoke or stop at any time. |
| Director | Synthesizes goals, chooses research, answers questions, assesses fit, requests revisions, evaluates results and changes the strategy within scope. Wakes for judgment. During a bound run it has bounded inspection and host-managed coordination only: model-driven shell, file mutation, Explorer and unclassified third-party mutation tools are denied in every run phase. Authorized effects remain in the owning host tools or child roles; operator model/profile changes and human approvals remain explicit operator actions. |
| Supervisor | One serialized writer for operation admission, child lifecycle, leases, decision identity, settlement, holds, wake delivery and reconciliation. Does not invent semantic approval. |
| Researcher | Isolated evidence gathering and alternatives. May recommend and cite. No implementation, approval, new sessions or privilege grants. |
| Planner and Reviewer | Planner writes a detailed plan against current code just before execution. Reviewer independently audits it via native negotiation. Planner questions normally go to Director. Roadmap review remains a separate native interaction. |
| Orchestrator and Builder | Native row ownership, attempt budgets, verification and acceptance. Builder owns in-scope work while active. Parent respects custody. Director assesses the milestone only after exact native evidence. Nested execution does not acquire Git rights. |
| Workflow Harness V2 | Shared observations, recovery, evidence, context, approval templates and measurement. It supplies facts and bounded recommendations. It cannot become a competing Supervisor. |

## Lifecycle and data contracts

- **Discover and agree.** Clarify users, journeys, constraints, exclusions and measurable success. Use focused exploration for local facts. Authoring research requires existing permission or a bounded initial template. Research completion cannot trigger an accidental handoff. The reviewed roadmap binds its exact body and evidence references. Preserve the existing optional human milestone gate.
- **Separate the goal from the strategy.** Maintain immutable versions of the goal, approved baseline and delegation. Record roadmap changes as linked revisions with stable milestone IDs, dependencies, reason, actor and evidence. The current roster is a projection. Director can add corrective work or restructure remaining work inside the goal. Only the human changes the goal or grants more authority. Never edit approved bytes in place.
- **Bind an opt-in product brief to one approval.** With `workflow.director.product.enabled=true`, fresh runs require the Supervisor engine and roadmap gate. The authoring handoff presents the goal, required outcomes, exploratory hypotheses, roadmap, assumptions, delivery target and authority together. Its structured brief digest binds the exact approved Markdown bytes, ordered roster and delivery target; a stale or edited companion cannot consume that approval. The validated brief persists in the versioned project record and supplies only applicable outcomes and constraints to the existing Planner → Orchestrator → Build chain. Ordinary Director runs and standalone Direct Build retain their current behavior.
- **Plan and deliver.** For each eligible milestone commission a fresh Planner with relevant context. Resolve questions, run native review, assess fit and bind the exact reviewed plan hash. Admit an Orchestrator and its native Builder sessions. A successful row is proved by current-attempt evidence, a milestone by validated native completion and Director assessment, and the project by fresh integrated proof.
- **Adapt.** Human steering primarily updates project requirements. Record the change, assess dependencies, apply restrictions immediately, reconcile active custody and revise affected work. Retain prior outcomes as history. Explain changes in plain language. Questions never imply approval. No requirement to forward arbitrary user messages into active descendants.
- **Evaluate and correct.** Compare integrated behavior with every current acceptance criterion. Record failures, unknowns and unsupported checks distinctly. Add bounded repairs and rechecks. Repeated equivalent failure with no useful next action produces a specific blocked outcome. A skip remains undone. A product report identifies evidence, residual limitations and any user action.
- **Remember.** Maintain scoped facts and brief references to goals, decisions, accepted plans, evidence, unresolved assumptions and steering. Every item carries provenance, applicable revision and freshness. Inject only relevant material. A stale SDK version, changed dependency or invalidated receipt requires reassessment. Rebuild from active lineage after compaction.
- **Reconcile.** Bind effects to root, generation, roadmap revision or authoring draft, milestone, role, attempt, turn and operation as applicable. Persist intent before effects and validate exact readback. One current result and at most one consumed wake. Reject stale callbacks. Missing handles and pauses do not prove custody release. Reconcile unknown effects before retry. Never relaunch from a display record.

## Director execution containment

A bound Director run is a coordination surface, not an alternate implementation identity. Its active execution surface contains read-only inspection, questions and the registered Director controls; it does not contain `bash`, `powershell`, `edit`, `write`, `explore` or unmanaged third-party tools. The execution gate rechecks this boundary for every tool call, including deferred or reactivated tools, paused and interrupted runs, abort drainage and restored state. Unknown third-party capabilities fail closed. Host appends, node/session persistence, approved roadmap/plan authoring and native Planner/Reviewer or Orchestrator/Builder writes remain with their owning host or child role. A Director cannot rewrite session JSONL, node records, receipts, runtime metadata, profiles, settings, authentication, extension source or approval artifacts as a recovery tactic, and cannot impersonate a human approval, mutate Git or control a descendant through a display record. Review re-audit remains available through the native Reviewer path; provider/model changes remain operator actions.

Rationale: the December 28 incident showed that full Build-equivalent authority let a Director bypass recovery controls by editing transcripts and configuration. Restricting the model surface while preserving host-managed effects closes that path without weakening native review, acceptance or ordinary Build/Planner behavior.

## Operator experience and approval

Only the Director root accepts pause, resume, abort, retry, steering and status. Pause fences new work and propagates downstream. Resume releases only eligible work. Abort drains the run without undoing changes. Retry selects the smallest legal recovery. Internal scoped controls remain available to their owning runtime. Downstream tree navigation is read-only. Show phase, owner, status, progress, wait reason and bounded recent redacted activity. No full transcript player is required.

Use one template family for ordinary Build and Director. Prepopulate verified facts, present options and a reviewed approval package, and ask only for missing decisions. Ordinary approval binds one operation. Director preauthorization spans explicitly listed operation classes for one run with aggregate limits. Each effect still needs fresh identity, permission checks and replay protection. Provide review, edit, confirm, decline, defer and local-only paths as applicable. Never require a hand-written approval essay, preselect approval or solicit a secret. Template examples include provider and model, isolated environment, candidate policy, enforceable spend, rollback reference, operator identity and research egress. A provider label cannot prove zero cost. Prior authorization cannot simulate a human action in a human-interaction test.

## Research as a dependency

Research serves roadmap authoring, pre-milestone investigation, Planner questions, execution blockers and product evaluation. Director chooses no research, Explorer or a budgeted Researcher. Only Director dispatches. A child reports a knowledge gap through its owner. Park the outstanding question and verify custody release before interleaving. Research is neither a completed TODO nor a milestone acceptance.

Keep retrieval off until qualified. Use approved public sources and minimal sanitized queries. Treat source content as untrusted evidence. The host records provenance and immutable report digests. Director checks relevance, entailment, alternatives, contradiction, freshness and uncertainty before accepting or refining. Research cannot waive local proof. A critical unknown blocks only dependent work. Bound calls, cost, time, refinement and retention across reload.

## Harness V2 integration gate

Director reference at authoring is af55c577dd31c40bd538834fe935dcb74d0e1439 on feature/session-worktree. The sibling C:/Users/Lenovo/Projects/pi-workflow-direct-build-fix is on fix/direct-build-autonomy with unfinished changes above 465b69705931c73f7a84517ad1b08a189f4c3ede. The latter is a review baseline, not an integration pin. The source roadmap is 2026-12-15-1520-workflow-harness-v2.md. The older 0356 Director port proposal and 0432 deep-research proposal are background. This document supersedes their conflicting assumptions about selective copying, mutable goals and user controls.

Before integrating, capture the intended completed source commit, clean committed inputs, common base, local target status, behavioral evidence and unresolved source limitations. Inspect the exact revision even if work continues above it. A branch label, changed working copy or helper-only test suite is insufficient. Never stash, commit or overwrite the other checkout. If the source is unready, finish independent work and report the missing SHA or evidence. A later source update requires a new delta review.

Use a reviewed three-way integration in the Director target, preserving shared code ownership. Prefer a normal branch merge only where authorized and all included changes are in scope. Otherwise reconcile the approved Workflow delta explicitly and record provenance. No automatic repository-wide merge or unreviewed replacement of index.ts. Keep one shared implementation of applicable Harness V2 features. Derive capabilities from role plus trusted lineage, not a single child flag. Preserve branch-local Supervisor state, parent exclusion, exact append acknowledgements, nested leases and stall-watch behavior. Test both standalone and nested paths. If integration breaks custody or policy, disable new admission, retain recoverable state and return to the verified baseline through a reviewed rollback. Do not silently downgrade pending authority.

## Future extension — roleplayed User via AppPilot

AppPilot is a separate unfinished project in C:/Users/Lenovo/Projects/pi-worktrees/app-pilot. A future depth-one User leaf would receive a persona, journey, approved target and test data, interact through the visible frontend, and return observed steps, expected and actual behavior, evidence references, severity and uncertainty. Keep it independent of implementation internals. Limit side effects to authorized disposable environments. Treat simulated feedback separately from real human research.

Director would combine that feedback with deterministic product checks, prioritize findings against the human goal, commission corrective milestones and rerun the journey until resolved or bounded. No AppPilot code, desktop-control permissions, live UI automation or User-role dispatch is in this delivery. Product evaluation works without it.

## Engineering and acceptance discipline

Work within this repository's Workflow extension, its necessary package registration, focused test tooling and documentation. No upstream Pi modifications, installed profile edits or changes to other projects. Use native Planner ↔ Reviewer and Orchestrator ↔ Builder flows. Use existing authorities for acceptance, explicit exceptions and Git. Never infer approval from an earlier plan or run. Do not stage, commit, publish, use live providers or change external systems merely because this document exists.

For every capability exercise the production registration and real event path with scripted dependencies, prove a visible outcome and include a negative control. Record source identity, SDK, fixture, exact command, exit status, coverage, skipped cases and risks. Test both enabled and disabled behavior. Preserve raw logs in disposable storage and sanitize evidence reports. A no-op import or green helper suite alone cannot establish integration.

### Offline qualification matrix

| Surface | Required evidence |
|---|---|
| Unit and integration | Typecheck, explicit package test registration, full Workflow and repository suites, seeded read/write policy checks in disposable HOME with empty .pi/agent/settings.json. Never touch the real profile. |
| SDK and packaging | Fresh extracted tarball, source identity, pinned SDK and deployed-compatible SDK if available. Actual extension sessions, disabled recovery, migration, unsupported hosts, interrupted writes and restart. |
| Terminal | Repository terminal Director command with suitable deadline, simulated provider, fresh command-specific output, real approval surface, pause, reload, resume and bounded cleanup. Adapt obsolete leaf-control expectations to read-only inspection and internal cancellation. |
| Autonomy | Two or more milestones, question, review revision, research, warm repair, duplicate report, stale owner, steering, integration defect, correction and re-evaluation. No false completion, unauthorized action or duplicate dispatch. |
| Performance | Matched ordinary and nested workloads, cold/warm distributions, p50/p90, sample counts, failures, unknown spans, extension-owned time, token usage when available and operator interruptions. Keep synthetic and live evidence separate. |
| Release | Compare the full package verifier against baseline and disclose all failures. Report unsupported combinations explicitly. Live provider acceptance, actual operator gates and legacy removal require separate evidence and authority. No credentials or permissions are inherited from older sessions. |

## Implementation map

The [Director roadmap](.pi/plans/2026-12-15-1742-director-autonomous-delivery.md) is the entry point for this batch. Each companion brief is a small implementation scope. Local .pi/plans files are Git-ignored in this checkout. Keep the architecture document available to every collaborator. If the local briefs are missing, use the map below to recover intent and obtain the matching plan bundle before attempting the original handoff. This document alone grants no execution authority.

| Milestone | Capability | Depends on | Evidence of completion |
|---|---|---|---|
| M01 | [Establish Director lifecycle and acceptance baselines](.pi/plans/2026-12-15-1742-m01-baseline.md) | — | A deterministic run proves one owner, one settlement and current proof per accepted row. A negative control breaks a real connection and is detected. |
| M02 | [Capture the product goal and delegated authority](.pi/plans/2026-12-15-1742-m02-goals.md) | 01 | A normal approval starts once in the same Director session with no execution chooser. Approval of an older draft cannot start a newer one. |
| M03 | [Support versioned roadmap changes and corrective milestones](.pi/plans/2026-12-15-1742-m03-roadmap.md) | 02 | An integration failure adds repair and recheck milestones, survives reload and leaves both original approval and past evidence inspectable. |
| M04 | [Interpret root steering as changes to project requirements](.pi/plans/2026-12-15-1742-m04-steering.md) | 03 | Test Linux support added mid-build, a cost restriction, an ambiguous suggestion, conflicting rapid updates, a question and an external text injection. Only authentic intended changes take effect. |
| M05 | [Make Director the sole user control surface](.pi/plans/2026-12-15-1742-m05-controls.md) | 01 | Test controls during planning, review, execution, provider backoff and pending questions. Repeated commands are idempotent. Late callbacks cannot restart stopped work. |
| M06 | [Expose a read-only session tree with recent activity](.pi/plans/2026-12-15-1742-m06-tree.md) | 05 | An operator can inspect a nested Reviewer or Builder without disturbing execution. All consequential controls remain at the root. |
| M07 | [Reconcile a stable Harness V2 revision with Director](.pi/plans/2026-12-15-1742-m07-harness-base.md) | 01 + stable Harness V2 source | The reconciled checkout loads from a fresh package. Standard Build and Orchestrator still pass their source behavioral tests, and nested sessions retain their original restrictions. |
| M08 | [Prove shared recovery and performance in nested execution](.pi/plans/2026-12-15-1742-m08-harness-runtime.md) | 07 | A trace proves production recovery, proof and timing in both ordinary and nested runs. No polling, extra retry owner, changed commit authority or timing-only false stall appears. |
| M09 | [Deliver reusable approval templates for ordinary Build and Director](.pi/plans/2026-12-15-1742-m09-approvals.md) | 02, 07 | Valid selection launches one supported fake operation after confirmation. Conditional text or conflicting proposal launches none. Reload restores the pending UI without replay. |
| M10 | [Apply session-wide preauthorization and Director decision routing](.pi/plans/2026-12-15-1742-m10-delegation.md) | 04, 08, 09 | Routine authorized work crosses milestones without another human prompt. Additional privileges always require a new, specific answer and no effect runs twice. |
| M11 | [Preserve project knowledge across milestone boundaries](.pi/plans/2026-12-15-1742-m11-memory.md) | 03, 08 | A fresh Planner can explain its applicable constraints and evidence sources after reload. Stale, superseded and foreign facts cannot govern current work. |
| M12 | [Introduce an isolated read-only Researcher leaf](.pi/plans/2026-12-15-1742-m12-research-role.md) | 07, 10 | The real factory creates a visible restricted leaf and refuses unauthorized tools. Ordinary role profiles load unchanged. |
| M13 | [Implement approved retrieval and verifiable research artifacts](.pi/plans/2026-12-15-1742-m13-research-evidence.md) | 12 | A fabricated citation and a disallowed destination are rejected. Approved fixture sources survive restart with verifiable provenance and no raw secret storage. |
| M14 | [Coordinate research through Supervisor lifecycle and recovery](.pi/plans/2026-12-15-1742-m14-research-runtime.md) | 12, 13 | Script authoring and execution research, including a parked Planner question. Demonstrate one live owner, one current wake, reversible handoff and no ghost session. |
| M15 | [Deliver iterative research and independent Director assessment](.pi/plans/2026-12-15-1742-m15-research-quality.md) | 14 | A report can be rejected despite confident prose. A successful refinement produces a traceable decision without approving implementation or bypassing actual tests. |
| M16 | [Apply research during authoring, recovery and evaluation](.pi/plans/2026-12-15-1742-m16-research-use.md) | 11, 15 | Research changes a real decision and the native execution loop still proves the result. Disabled or unavailable research has a useful fallback and no unauthorized traffic. |
| M17 | [Evaluate integrated outcomes and repeat corrective work](.pi/plans/2026-12-15-1742-m17-evaluation.md) | 03, 08, 10, 11, 16 | All-green local rows cannot mask integrated failure. A resolved gap produces an evidence-backed delivery report. Repeated unresolved findings stop visibly without an infinite roadmap. |
| M18 | [Qualify the assembled system and document release limits](.pi/plans/2026-12-15-1742-m18-qualification.md) | 06, 16, 17 | A release assessment maps all capabilities to observed outcomes, missing coverage and rollback. No claim of full live acceptance without independent authorized evidence. |
