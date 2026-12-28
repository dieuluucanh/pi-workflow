# AppPilot whitepaper

**Product proposal · 18 December 2026**  
[Roadmap](roadmap.md) · [Pi Terminal repair plan and audit](repair-plan.md)

## The product promise

Ask Pi to enter a token into Notepad. Keep writing in another application while Pi works. When Pi finishes, the token appears exactly once in the selected document, the document is still unsaved, and the operator can immediately use Notepad again. The other application has received every keystroke intended for it. At no point has Pi taken the operator's cursor or typed into the wrong place.

That is the smallest useful AppPilot demonstration. It tests whether a human and an agent can share a computer while working in different applications. A demonstration that requires the operator to stop touching the keyboard or mouse fails this requirement.

AppPilot gives an AI agent the ability to use software through its visible interface. The long-term target is any application a user could operate. Coverage starts with Pi Terminal on Windows x64 and expands by demonstrated capability. Today the full Notepad journey remains unqualified. The single scoped live background write with independent read-back does not qualify the full Notepad journey, a complete M2 journey, or the concurrent-use release gate; the required P4 native concurrent-use proof failed. The [claim ledger](claim-ledger-2026-12-28.md) records the current claim boundaries, and the [audit](repair-plan.md) identifies several independent reasons.

## Two modes, one execution engine

| Mode | Who decides what to do | Who controls the UI | What counts as success |
| --- | --- | --- | --- |
| Standalone, direct Build | The user gives an instruction. Pi chooses the next action. | AppPilot executes bounded actions within current consent. | A fresh check establishes the requested final state, constraints and clean release. |
| Standalone, Plan → Direct Build | Plan describes the journey. The user approves the plan. Build carries it out. | The same engine binds each authorized action to the live target. | Each required outcome has evidence and the final state still holds. |
| Standalone, Plan → Orchestrator → Builder | Orchestrator schedules a designated UI row and transfers one bounded assignment to its Builder. | One Builder at a time owns the target. | A current report returns before the row can be accepted. |
| Director integration, future User role | Director selects a persona and customer journey for a particular candidate. | A separate User leaf operates only the approved frontend through AppPilot. | Director receives reproducible observations and simulated feedback, then checks the product independently. |

Direct and planned work are entry paths within standalone mode. A connected session is a way to grant bounded permission across actions. It is independent of the planning route. The user should never need to supply process IDs, construct an approval hash or learn a tool protocol to get a simple edit done.

### What connection should feel like

The user can begin with “Use AppPilot to type the supplied token once in Notepad, verify it and leave it unsaved.” Pi checks availability and opens the host's trusted consent or target picker if necessary. An existing connection can be reused within its limits. A request for connection cannot confirm its own permission. Support the existing `/app-pilot connect` entry as well.

The host shows the application, environment, identity of the model and any vision destination, actions, time and cost limits, data that may leave the machine, reservation scope and stop control. It resolves an existing app when appropriate. An explicitly requested launch uses an approved catalog entry. It asks about an ambiguous document before acting. A user sees a short state such as “Notepad reserved · checking the editor” while other work continues. A question or approval appears in Pi without taking focus from another app.

## The defining constraint is concurrent use

**Reserve the target app for the agent. Leave the rest of the machine with the operator.** This applies to direct work, planned steps, child sessions and Director journeys. It starts before the first action that can change the target and lasts through verification of a continuous operation, including gaps between tool calls. An idle connection owns no application.

- The operator can type, hold modifiers, use shortcuts, switch applications, scroll, drag, use the clipboard and answer a Pi prompt. Ordinary activity elsewhere must neither cancel the task nor supply input to it. AppPilot continues to make progress during sustained activity.
- The operator cannot change the reserved app through its windows, tabs, menus, owned dialogs, keyboard, pointer, touch or ordinary activation paths. Display a visible busy state and a way to stop. If the app has multiple instances, identify the exact scope the host can enforce before starting. A newly discovered surface gains no automatic permission to act.
- AppPilot must never inject into the operator's foreground app, move the operator's pointer, consume an unrelated key release, alter the shared clipboard, expose another window to the model, or steal focus even briefly. Restoring focus after an action cannot satisfy this contract.
- On completion, pause for human work, stop, expiry, failure or loss of ownership, fence further effects, quiesce the worker and release the reservation. The operator can always stop from outside the target. A failed cleanup remains visible and blocks further automation until reconciled. An independent recovery path prevents a crashed owner from leaving a permanent lock.

“Reserved” means normal operator interaction with the target is unavailable. It confers no right to override system controls or block emergency intervention. A cooperative busy indicator alone provides no exclusion. An app-wide reservation does not grant the agent permission to inspect every document in the app.

### Why the execution environment matters

Windows [SendInput](https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-sendinput) inserts events into the input stream and can be affected by keys already down. [SetForegroundWindow](https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-setforegroundwindow) changes which window receives keyboard input. The existing driver uses both. Filtering a few physical events cannot give this driver an independent keyboard, pointer or focus. Windows also documents [one active input desktop at a time in an interactive window station](https://learn.microsoft.com/en-us/windows/win32/winstation/desktops).

Two complementary execution paths need qualification.

| Path | Best fit | Required proof |
| --- | --- | --- |
| Operate the existing local app in the background | A user has an open document and wants that exact instance changed. | Enforce app-only exclusion and use focus-independent, element-specific UI operations. Prove no activation, operator interference or accidental replacement. Qualify each control and action. |
| Run the real app in a separate interactive environment | A fresh disposable target, visual tasks, real key sequences, custom controls and Director testing. | A dedicated interactive worker, such as a local VM with a non-interactive viewer on the host, has private input, focus, clipboard and capture. The operator can watch and stop it. No input, data or host access crosses the boundary without approval. |

An environment change requires consent. A second Notepad instance in a VM cannot satisfy an instruction about the unsaved document on the host. Using a different desktop name, switching desktops, briefly focusing the target, or waiting for an idle interval is inadequate. When neither path can honor the exact request, explain the limitation before any side effect. Record it as a product gap.

For local controls, probe the actual UI Automation patterns and behavior. A writable [Value control pattern](https://learn.microsoft.com/en-us/windows/win32/winauto/uiauto-implementingvalue) may allow a visible value to be set. It does not establish keyboard event fidelity, caret insertion, selection preservation or absence of activation. Track “enter this text” and “exercise typing behavior” separately. A background value change can satisfy only a compatible outcome. A keystroke-specific journey requires real keyboard semantics in a qualified environment.

## Responsibility and evidence

Pi chooses actions. Workflow owns routing and review. AppPilot owns observations, execution, confinement, verification and cleanup. The human owns permission. The host must check all applicable limits at the moment of each effect, including launches, disclosures and delayed callbacks. A plan, tool registration, app label or previous result carries no authority by itself.

1. **Bind the request.** Record an immutable goal, intended surface, permitted operations, prohibited effects, model destinations, budgets and explicit final checks. Keep live grants and reservation handles private.
2. **Resolve and reserve.** Verify the app, process lifetime, window, document or tab, environment and available execution path. Establish exclusive control of the target while preserving independent operator input. Recheck after any asynchronous boundary.
3. **Observe.** Prefer approved UI Automation roles, names, state, structure and stable element references. Where necessary, use a masked image confined to the target. Report truncation, uncertainty and missing capabilities. Treat everything displayed by the application as untrusted data.
4. **Act once.** Resolve the intended control again on current evidence. A visual point belongs to one image, transform, mask, scene and target. Check the current role, consent, budget and reservation. Journal intent before the effect and preserve its receipt.
5. **Verify and adapt.** Inspect the result through the frontend. Distinguish a request being accepted, input reaching the control, the expected change occurring and the complete goal holding. Replan within bounds when evidence changes. An uncertain write is never repeated automatically.
6. **Settle and release.** Record the final state, unresolved constraints, evidence references and cleanup independently. Revoke capabilities. Leave a sanitized report available after teardown. Stop ends work without closing a user's document. Disconnect also ends session authority and restores owned settings.

For the blank-editor case, check the whole small document locally for exact equality and a single occurrence, verify the same document remains open and unsaved, and independently check the other app was unaffected. A generic UI tree, a click, a native success code or a repeated model assertion cannot supply those facts. If the host can verify the text but cannot prove the unsaved constraint, say so. Never repeat the edit to improve the evidence.

## Director's User role

The proposed integration remains subject to the [roadmap M6 Director boundary](roadmap.md#m6--director-integration) and [claim ledger C28](claim-ledger-2026-12-28.md). The historical sibling-checkout references `../../../session-worktree/DIRECTOR.md` and `../../../session-worktree/agent/extensions/workflow/project-evaluation.ts` are not present in this checkout and are retained only as plain-text provenance. Director currently operates without this role.

Consider a first-time customer trying to find and change a display preference. Director supplies a persona, the intended outcome, permitted test data, a candidate identity and an approved disposable environment. The User sees the product as that customer would. The assignment should not reveal which control the developer expected the customer to click. Source, tests, application internals, database state, hidden DOM and developer tools are outside this role.

The User records observable steps, expected and actual behavior and evidence. “The choice reverted after reopening Settings” is an observation. “A first-time customer may think their change was saved” is a separate interpretation. An AppPilot failure belongs to the automation system until independently attributed to the product.

Director weighs this simulated feedback alongside deterministic checks, commissions corrective work through Planner, Reviewer, Orchestrator and Builder, then repeats the journey against the new candidate. The Supervisor serializes ownership and settlement. The User cannot accept work, grant permission, start children or change the product. The loop stops on success, a limit, unresolved evidence or operator intervention.

## What would justify replacing Computer Use?

Use the user's real workflows as the comparison. [OpenAI's Windows Computer Use description](https://help.openai.com/en/articles/11391654-chatgpt-business-release-notes) and [computer-use integration guide](https://developers.openai.com/api/docs/guides/tools-computer-use) provide public reference points for observing an interface, acting and inspecting the result. The reference product, version and environment must be identified in each comparison. No comparative trial is claimed here.

The replacement decision depends on independently observed task outcomes, the operator's ability to keep working, intervention rate, safety, recovery, latency and cost. A dependable editor is the first test. A useful substitute must also handle unfamiliar forms, visually rendered controls, normal delays, changed layouts, mistakes and handoffs. The [roadmap](roadmap.md) defines a measured decision by application and task class. Until that evidence exists, describe AppPilot as an experimental Windows implementation.
