# Verification — Director situation channel and failure recovery (2026-12-12)

Status: code and focused checks done; the full package suite and the remaining
planned test areas were not run in this pass.

## Incident evidence (reviewed nested sessions, not the root transcript)

- Reviewer session `review-mxjw7pk7` (`opencode-go/subq-savant-1.4-free`,
  thinking max) audited the F1 plan, submitted round 1 (`revise`, 16 findings,
  18 required changes) at 04:26:53Z, and recorded pass 1 at 04:27:20Z.
- The Planner revised the plan body (1 of `maxRevisions` 3) at 04:30:29Z.
- The verification round was sent into the same reviewer session at
  04:36:27Z. The provider produced no stream event for 184 s; the assistant
  record is zero-usage with `stopReason: "aborted"` and
  `errorMessage: "OpenAI Responses stream ended before a terminal response
  event"` (`durationMs: 184001`).
- The 180 s review idle clock aborted the request. The child ledger recorded
  `review-failed`, `revisionsUsed: 1`, `maxRevisions: 3`; the parent row became
  `plan_ready` with `reviewVerdict: "failed"`.
- The Director settle path then recorded an auto-stop and returned without a
  wake; the model-facing retry/delegate/feedback paths refused while the stop
  applied, and the retry preflight pointed at the roadmap-only
  `/director review`.

## What changed

- `director-recovery.ts` is the single situation authority: bounded brief
  fields (identity, cause, budget, legal actions, next expected report) and
  `renderSituationBrief`; `operatorVerb` no longer sends a child-plan failure
  to the roadmap review.
- A typed settlement failure now wakes the Director with the brief
  (`allowAfterStop`/`allowPaused`, with the send closure bypassing only the
  paused checks) instead of returning silently.
- The model may use the recovery verbs the brief lists; the auto-stop remains a
  no-automatic-repetition marker, not an authorization fence.
- `director_resume` is a model tool backed by `resumeDirectorAfterFailure`,
  bounded to one resume per attempt (persisted `resumes` count).
- A quota failure is operator-only for the switch: the brief names the model
  and session, and the same-exhausted-model predicate guards resume, retry,
  feedback and delegate-review.
- Worktree nodes persist a bounded `failure {kind, reason, at}` at terminal
  release and the nested topology publishes it upward.

## Checks run

From `agent/extensions/workflow`:

```text
node --experimental-transform-types --test director-recovery.test.ts director-run.test.ts director-resume.test.ts director-tools.test.ts director-loop.test.ts director-tool-runtime.test.ts director-nested-run-port.test.ts worktree-store.test.ts
  -> pass 67, fail 0
node --experimental-transform-types --test director-nested-custody.integration.test.ts
  -> pass 10, fail 0
npm run typecheck
  -> clean
git diff --check
  -> clean
```

## Not run / known gaps

- The full package `npm test` was not run in this pass.
- New coverage still missing: model origin/quota predicate/feedback cap in
  `director-run.test.ts`, resume target resolution after a model change in
  `director-resume.test.ts`, and child-handle failure propagation in
  `director-nested-run-port.test.ts` (the child handle projection does not
  carry the failure field yet; only the direct self snapshot does).
- `workflowExtension` in `index.ts` remains a very large function; the
  complexity advisory is pre-existing and was not refactored here.
