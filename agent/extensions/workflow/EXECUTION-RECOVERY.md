# Workflow execution, recovery and human-decision rollout

The per-step implementation status is tracked in
[EXECUTION-RECOVERY-COVERAGE.md](./EXECUTION-RECOVERY-COVERAGE.md). Claims
below are limited to what that matrix marks verified.

## Configuration and default state

- Recovery mode is process-scoped (optional `PI_WORKFLOW_RECOVERY_MODE`): `off`, `observe`, `advise`, `enforce`. It is resolved **once at the extension boundary** (`index.ts`) and passed to the shell-recovery adapter. Absent/empty resolves to the **default `advise`**; an unknown value fails safe to `off`.
- `off`: no incident is recorded, no guidance is shown and no continuation directive is produced.
- `observe`: incidents and a bounded, redacted comparison are recorded as `workflow-recovery-observe` session entries; nothing is shown and no continuation directive is produced. No provider turn, blocked call, TODO change or proof change occurs.
- `advise` (default): bounded recovery guidance is appended to the failing tool result, but no applied directive reaches the continuation gate, so work is never suppressed.
- `enforce` (opt-in): guidance is shown and the already-computed disposition is applied through the existing continuation gate; an eligible identical retry may stop. It never changes tool admission, TODO rows, proof, acceptance, commit or permission authority.
- A continuation is charged as a non-discriminating attempt only after it actually started and settled without new evidence or a changed input revision. A vetoed draft, an aborted turn and a useful diagnostic are not charged.
- Decision runtime is default-off unless a host/user explicitly supplies a structured pause request or a pending record exists. The existing `workflow_todo pause` remains backward compatible; malformed structured requests fall back to a readable pause with a correction path and no authority.

## Capability fallback

- Terminal and compatible desktop hosts reuse `clarification-presenter.ts` with parent-owned overlays; busy overlay ownership returns `busy` without touching the host.
- RPC uses native select/input dialogs; headless returns a durable text summary plus a structured pending record and never fabricates consent.
- Esc/timeout/cancellation leaves work paused. Approval is never preselected and generic consent (`go ahead`, `continue`) never authorizes a pending decision.

## Recovery limits and authority

- Incident grouping is bounded to 16 recent incidents with 4 observations each. Identity is the admitted scope/lineage (hashed session ref), owner row or `unplanned` obligation, normalized command family (wrapper prefixes stripped), failure class, normalized first failing assertion/stage and expected outcome. The input revision is stored separately per observation, so an edit earns activity credit without erasing the symptom.
- Structured outcomes decide: only a structured exit-0 pass of the same command family/obligation clears an incident. Token-overlap clearance is removed; an unrelated pass, ambiguous failure text (for example a quoted `FAIL:`), a partial `PASS` with nonzero exit and a child-session result cannot clear or leak into a parent incident. Expected nonzero exits are not incidents.
- Guards always win: abort/scope change/host veto yield; forbidden/quarantined/unknown cleanup surfaces the exact restriction; provider retry/child/tool activity waits; human choices/external dependencies ask once; first failure records evidence; the second matching symptom across edits requests one different diagnostic probe; two completed non-discriminating recovery attempts suppress the identical auto-retry; open checks name the exact check; only existing verifiers/parent acceptance can close work.

- No module in this feature grants permission, completes a row, commits, launches a second agent loop, or transfers proof to a new attempt. Child report facts carry incident history only, never proof; acceptance remains current-attempt-only; parent mutation is refused while a child owns custody.
- Existing Shell Guarantee V2, folder/read/write/shell policy, plan approval, Review and commit authority are preserved.

## Pending decisions, privacy and migration

- A pending decision is display-only (`nonExecutable: true`, `requiresFreshAuthorization: true`). Session restore never restores authorization tokens; an authorized/restored privileged decision requires fresh host-observed input, and material changes (model/provider/cost cap/tools/workspace/plan) require re-review.
- The extension supplies plan, branch, workspace, provider, model, tool surface and runtime generation as host material when a decision opens and when it is answered. Host values override model-supplied material and are bounded and secret-filtered; a changed value forces re-review.
- Only a complete, unambiguous exact action for one current request, or a reviewed UI selection from a supported human source, is accepted. Questions, negations, conditionals, quoted instructions, multiple targets, unparsed suffixes, stale IDs/scopes, tool output and extension/model-authored text are rejected. Edits and partial fields update the proposal and require review; generic "continue" never authorizes new effects.
- `hardCostControl` is host evidence only: it is stripped from request material and can never be supplied by the model or an answer. A `$0` cap without host evidence remains unenforceable. Duplicate or conflicting request IDs/scopes are rejected, and a materially changed request under the same ID requires re-review.
- A failed durable append marks the decision unsaved and withholds approval. The pause path invokes the parent-owned presenter (terminal/desktop, RPC select/input, or headless text with a durable pending record); approval is never preselected.
- Authorization is single-use. Consumed tokens reject replay; an interrupted launch with unknown outcome must be reconciled before another attempt. Cost enforcement blocks an unenforceable `$0` promise unless a proven hard pre-request control exists, and never presents advisory prompts as hard spending controls.
- Recovery entries are versioned (`workflow-recovery-state` v1) and bounded; unknown versions, malformed data, newer generations and sibling branches require revalidation. Append failure marks state unsaved and withholds privileged action. No raw output, prompts, secrets or transcripts are stored; secret-like text is rejected/redacted.
- Downgrade: older versions ignore additive diagnostics safely. A pending privileged record from an unknown/downgraded version is never executed; it stays paused and requires explicit fresh authorization. No destructive state migration is performed in place.

## Verification and rollback

- Production-path mode isolation: `execution-recovery-modes.integration.test.ts` boots the real extension entry point four times and drives the identical shell failure through `tool_result` for `off`, `observe`, `advise` and `enforce`, plus an unknown value that must behave as `off`. `recovery-policy.test.ts` covers the pure mode application and observe comparison.
- Incident binding/resolution: `execution-recovery-binding.test.ts` covers unrelated-pass isolation, structured exit authority, partial `PASS`, quoted `FAIL`, expected nonzero exits, session-scope isolation, recorded input revisions and stale-directive removal; `execution-recovery-phase3.test.ts` covers attempt accounting (vetoed draft, abort, useful probe, two charged retries).
- Human decisions: `decision-runtime.test.ts` covers strict reply parsing, host-only hard cost control, duplicate/conflicting IDs, materially changed requests and failed durable appends; `execution-recovery-direct-build.test.ts` drives the pause path through the real extension, including the parent-owned headless presenter and restore.
- Recovery runtime: `recovery-runtime.ts` is wired into `index.ts` as one passive owner. `execution-events.ts` correlates admitted calls, results, `tool_execution_end`, user input and settlement; `recovery-state.ts` restores branch-scoped diagnostics on `session_start`/`session_tree` and mirrors open incidents plus pending decision displays; `task-projection.ts` publishes a bounded projection on `before_agent_start`/`turn_end` only when its fingerprint changes. Every appended entry is display-only, and restore returns `authority: revalidate`. `recovery-runtime.test.ts` covers branch scope, generation fencing, redaction, one-time finalization, settle flush, projection deduplication and failed-append state; `execution-recovery-modes.integration.test.ts` drives an admitted failed call through the real extension and checks the digested execution entry, the durable incident mirror and that a restored pending display is not erased.
- Known integration gaps: `orchestrator-recovery-bridge.ts` and `evidence-scan.ts` remain offline utilities not yet wired into the `index.ts` hot path; no real privileged operation dispatch exists in this checkout, so the row-22 launch/crash/reconcile boundary is exercised at the decision-runtime contract level only. These are recorded as open, not as verified production behavior.
- Rollout requires only the packed Workflow extension; no installed profile, Director checkout or session-worktree change is needed for these checks. To roll back, set mode `off` (or remove the additive behavior) while keeping pending privileged decisions paused; do not auto-resume them. Live provider evaluation, Preview activation and publication are separate authorized steps — see `EXECUTION-RECOVERY-REPORT.md`.
