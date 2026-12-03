# Incident: Orchestrator child committed the parent's index

**Date:** 2026-12-03
**Status:** fixed on `fix/orchestrator-parent-tool-composition` (worktree `pi-parent-tool-composition`), base `60e09fd`
**Evidence:** sanitized parent session `2026-12-03T12-21-55-402Z_01a23bda-a849-74e1-b9a2-853a08222ed1.jsonl`, parent thinking lines 273, 277 and 281.

## What happened

An Orchestrator row was accepted after the child reported success, but the child had already created a commit.

- HEAD moved from `40b4501` to `1fa2661` during the child's run.
- The commit message was `steps 1,2,3,4: Read immutable plan step 9 + step 7 contract a… (+3 more)`.
- The commit contained the whole staged index, including the parent's 60 pre-existing staged Director files, plus the child's `director-docs-build.ts` change.
- The parent had told the child not to commit in prose. That sentence was not a structured restriction and did not reach the extension-driven commit path.
- The parent had to continue round 2 to repair the row.

The global setting was `workflow.commitPolicy.mode = "allow"` in `~/.pi/agent/settings.json`.

## Root cause

1. `autoCommitCompletedSteps` (`index.ts`, around 20494 before this fix) was registered in every Workflow extension instance, including an in-process Orchestrator child. It triggered on the child's own `workflow_todo` `tool_result` and on `[DONE:ref]` tags at `turn_end`.
2. Its executor called `piExecGit(["add", "-A"], cwd)` and then `piExecGit(["commit", "-m", message], cwd)`, so `git add -A` swept every dirty path — including the parent's pre-existing staged set — into the child's commit.
3. The executor bypassed `commitPolicyGate`, which only sees model-initiated shell tool calls. The gate could not stop an extension-driven commit.
4. The child re-read `readCommitPolicyConfig(cwd, getAgentDir())` for its own cwd/trust. It did not inherit a row-level no-commit constraint or the parent's effective policy snapshot. With global `allow`, `stepCommitDecision` permitted the commit.
5. The parent acceptance path (`parentTools.accept` around 16596) called `orchestratorAcceptance.accept` but never committed. The parent's legacy `autoCommitCompletedSteps` was also registered and could fire on a parent `workflow_todo`/`[DONE:row-N]` completion; it had no `workflowMode === "orchestrator"` guard. The child therefore owned commit timing while the parent owned acceptance.

## Fix

- `autoCommitCompletedSteps` returns immediately in Orchestrator mode and in an in-process child. The whole-index legacy path cannot run in either identity; the parent's acceptance commit is the only automatic commit path.
- An in-process child is blocked at `commitPolicyGate` from index/history mutation: `git add`, `commit`, `push`, `reset`, `restore`, `checkout`, `stash` (except `stash list/show`) and `clean`. Read-only git stays available. `/commit` is refused in the child.
- Acceptance commits only the accepted attempt's evidence-delta paths, and only when the delta is available, complete and head-unchanged. A moved HEAD/`committedPaths` skips the automatic commit, keeps acceptance and points to `/commit`. Sensitive or excluded candidates abort the whole commit, never a subset; baseline-dirty paths are skipped.
- A row may declare `commitPolicy: "never"`. The run schema is v6 and old rows migrate to `inherit`.
- `ORCHESTRATOR_CHILD_VERSION` stays 3: `commitPolicy` is an additive field; old v3 markers parse with `inherit`.

The five-domain policy snapshot (commit/folder/write/read/shell) and child-marker v4 remain a separate follow-up. This incident fix blocks child git/index mutation regardless of the global `allow` mode; it does not claim full policy parity.

## Verification and NOT RUN

The regression suite is captured in `orchestrator-child-policy.test.ts` and `orchestrator-child-policy.integration.test.ts`; both are registered in the package's explicit `scripts.test` list.

**NOT RUN:** live PTY/provider acceptance and a real-history check against this incident's full repository. pi-lens/MCP live behavior and Pi Desktop were not verified in this worktree. The residual risk is an exotic wrapper/alias or `sh -c` form that the text classifier cannot resolve; the gate fails closed only when the segment still looks like a git invocation.

## Boundaries

No live profile, live session file, `Projects/pi` dirty checkout or `Projects/pi-desktop` checkout was modified. Implementation and verification run only in `C:/Users/Lenovo/Projects/pi-parent-tool-composition`.
