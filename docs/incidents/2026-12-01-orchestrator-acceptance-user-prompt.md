# Incident: routine Orchestrator acceptance asked the user (2026-12-01)

## Summary

During a live Orchestrator run (18 plain-string rows, no acceptance checklists),
the parent closed two reported rows only through a **human-authorized override**.
Each ordinary `orchestrator_accept` had first been refused and then the host
opened a confirmation dialog. Routine row acceptance should be the parent's own
decision; the user should be asked only for a genuine exception.

## Observed sequence (sanitized)

- `orchestrator_start` bound 18 string steps; no `acceptance` list was supplied.
  This is a supported input.
- Row 1 reported 11/11 child TODOs complete with four retained changed paths and
  no executed commands. Row 2 reported 1/1 complete. Both reports said
  `Row acceptance: not evaluated`.
- The first `orchestrator_accept` was refused as `evidence_not_evaluated`:
  “no row acceptance checklist is configured; attempt evidence coverage is
  incomplete (the attempt baseline path list was truncated; the final git status
  path list was truncated)”.
- A later call with an `overrideReason` opened a host confirmation; it was
  declined once, then authorized. Both rows were finally accepted with
  `decision: human_exception`-style override receipts.
- The worktree had ~270 pre-existing dirty paths. Both captured baselines held
  exactly 200 paths and `dirtyTruncated: true`.

## Root causes

1. **Supported start input had no normal completion path.** `orchestrator_start`
   accepts strings and criteria without `check`, but the evaluator required a
   nonempty machine-checkable checklist. A qualitative/whole-row decision could
   only pass as a privileged override.
2. **Presentation bounds truncated capture.** Baseline/delta capture used the
   200-row report window, so a large pre-existing dirty tree was permanently
   “incomplete” for every attempt, independent of the missing checklist.
3. **Guidance conflated “don't blindly accept” with “ask the human”.** Dispatch,
   wake, report and mission text pushed every unevaluated row toward a user
   decision, while status chose repair/escalation before parent acceptance.
4. **Acceptance released a warm child before validating.** A normal refusal
   could destroy the warm repair option before the request was even eligible.

## Fix (this change)

- `orchestrator_accept` has a normal parent-owned path: whole-row review for a
  no-checklist row, `reviews` for review-only criteria. Machine `check`s remain
  host-evidence-only. A human `overrideReason` is a separate exception.
- Acceptance validates identity/report/duplicates/evidence **before** releasing
  a child or prompting.
- Baseline/delta capture uses its own capture budget (10,000 paths / 8 MiB /
  120 s) with batched read-only fingerprinting; the report/detail window is
  still small and paginated. Real overflow is incomplete, never complete.
- Mission v10, wake copy, status and tool descriptions state that the parent is
  the decision maker; `workflow_todo` advice for bound rows is removed.
- Run schema 3 persists parent-decision provenance; v1/v2 snapshots still load.

## Verification

- Workflow typecheck and full explicit suite (`npm test`, 2162 tests) pass in
  the isolated fix worktree.
- New regressions cover: no-checklist/qualitative ordinary acceptance with zero
  user prompts, a two-row chain, warm-child repair after a rejected report,
  machine-check refusal without release, >200 dirty paths, source-only honesty,
  no-UI mode, a denied human exception, and the five-round cap acceptance path.
- Live provider/terminal/native verification is **NOT RUN** for this change.
