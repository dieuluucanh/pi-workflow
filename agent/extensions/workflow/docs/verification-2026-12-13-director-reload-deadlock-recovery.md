# Verification — Reload-safe Director recovery (2026-12-13)

Status: code, focused checks and the Director integration fixture are done and
green. The full package suite was not run in this pass.

## Incident evidence

After the situation-channel work landed, the operator reloaded the stuck F1
session and asked the Director to continue. The Director listed six refusals and
no legal action:

| Verb | Refusal | Producing code |
|---|---|---|
| `director_delegate_review` | "No retained Planner child is bound" | `runDirectorDelegateReview` (`index.ts`) |
| `director_retry` / `director_resume` | `review_retry_requires_review: ... needs director_review for the exact plan` | `retryDirectorPreflight`, `director-run.ts` |
| `director_feedback` | "No Planner child is bound" | the feedback port (`index.ts`) |
| `director_dispatch` | "plan_ready; call director_approve" | dispatch's row-status guard (`index.ts`) |
| `director_approve` | refused: review failed, nothing dispatched | `approveMilestone`, `director-run.ts` |
| `director_review` | forbidden | roadmap-only by design |

The persisted state was coherent: the failed verdict was durable, but the only
producer of a new verdict (the Planner's handoff review) was memory-only, and
every path back to it was refused by a rule written for a different case.

## What changed

- `director-recovery-admission.ts` (new): one pure admission table for
  resume/retry/feedback/delegate-review/dispatch/approve/skip/abort/review,
  consumed by the tool runtime, the slash verbs and the situation brief. Every
  refusal carries a code and the legal alternative; no handler keeps a private
  guard.
- `director-resume.ts`: the newest attempt is authoritative even when it
  recorded only `nodeId`; its session is resolved from the durable worktree
  store (`nodeIdentity`) and an older attempt's session is never resumed. A
  failed verdict resolves to `mode: "re-review"` before the reopen branch.
- `director-run.ts`: `readmitForReview` keeps the exact plan identity and
  failed history (`previousPlan`), appends no attempt and charges no round
  itself. `chargeReReviewRound` charges only after an admitted child turn.
  `planDelivered` preserves the re-review count across a plan-body change while
  the verdict stays failed, so the bound is monotonic.
- `index.ts`: `director_dispatch`'s Planner admission was extracted into
  `admitPlannerTurn`, shared with the new re-review route in
  `resumeDirectorAfterFailure`; the review-only kickoff names the exact plan
  identity and forbids rewriting the body or approving. `/director status`
  prints the re-review budget, the active reviewer route/model and the row
  round cap.

## Checks run

From `agent/extensions/workflow`:

```text
node --experimental-transform-types --test director-run.test.ts director-resume.test.ts director-recovery.test.ts director-recovery-admission.test.ts director-tools.test.ts director-tool-runtime.test.ts director-loop.test.ts director-review.test.ts
  -> pass 64, fail 0
node --experimental-transform-types --test director-nested-custody.integration.test.ts
  -> pass 11, fail 0
npm run typecheck
  -> clean
```

The integration fixture now includes a reloaded `plan_ready` + failed row whose
newest attempt is `nodeId`-only: `director_resume` admits exactly one Planner
attempt, delivers the re-review kickoff, charges one re-review round and keeps
the plan identity, failed verdict and `previousPlan`.

## Not run / known gaps

- The full package suite and the live SDK/Terminal smoke were not run.
- The profile-switch case is covered at the admission-table level (exhausted
  quota refuses and names `/profile`) and by the existing
  `sameExhaustedModelRefusal` guard on the re-review route; it was not exercised
  against a real provider.
