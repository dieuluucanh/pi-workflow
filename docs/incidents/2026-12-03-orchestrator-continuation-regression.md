# Incident: Orchestrator continuation refused after Build-parity rollout

**Date:** 2026-12-03
**Status:** fixed on `fix/orchestrator-parent-tool-composition` (worktree `pi-parent-tool-composition`), base `20fabc5`
**Evidence:** session `01a23a93-1012-73f9-995b-f41e81b82272` (JSONL lines 77, 81, 89); predecessor session `01a239c8-08f2-7042-8c4a-b95c2bda6216` (JSONL lines 11, 32–41, 91–101, 610–612). The private transcript is not copied.

## What happened

A fresh terminal session was pointed at an ancestor Orchestrator session and asked to continue the remaining work. The model read the ancestor and called `orchestrator_start` with the remaining rows. The tool refused before a run, TODO list, child or attempt existed:

```text
this host registered the stock Workflow extension without a Build-composition port, so an Orchestrator child could not be a normal Build session. Direct Build is unaffected; the host must register `createWorkflowHostExtension({ buildComposition })`. Nothing was dispatched. (build_composition_missing)
```

The observed sequence was `unbound -> build_composition_missing -> unbound`.

## Root cause

`9d85a98` introduced the mandatory `BuildCompositionPort` preflight at run start, dispatch/retry and warm continue. `20fabc5` merged it to `dev`. The installed Workflow package declared `pi.extensions: ["./index.ts"]`; stock terminal Pi loaded the default export, which never supplied a port. The safety intent was correct (the child must be a real Build, not a fixed Workflow-only allowlist), but the receiving contract shipped without a terminal composition source.

The predecessor session proves the previously working path: `01a239c8` started unbound and created `run-mx6yi550-resume-director-terminal-workflo` with eight remaining rows, dispatched a real child and continued it warm. Its final saved state was `paused`, row 1 had three attempts (two reported, one aborted), rows 2–8 were pending. This was a new run, not a transfer of the ancestor run.

## Fix

The host-composition port was removed. The default Workflow extension again captures the parent's callable tool surface from the first `orchestrator_*` tool call:

- real parent extension files are loaded in the child;
- `builtin:mcp`, `<inline:N>` and `<sdk:*>` definitions are shared through the child tool context;
- the child's active-direct allowlist, callable set, required tools, row exclusions and source identities are verified before the first provider request;
- a missing/mismatched surface refuses with `build_tools_*`; a changed warm surface refuses with `build_tools_changed`;
- a new session creates a new run with a fresh budget and never imports the ancestor's receipts, attempts, child or TODOs;
- reopening the same session restores its own run; retry/continue use the captured surface.

## Verification

- Workflow package: 2235/2235 tests pass.
- Root suite: 223 tests pass.
- `check:policy`: 104/104 checks pass.
- `check:read-policy`: all checks pass.
- `npm run verify`: 4/4 packages pack/load cleanly.
- `git diff --check`: clean.
- Static terminal gate: default factory present, removed host-composition adapter absent.
- **NOT RUN:** live Orchestrator PTY/provider acceptance. The installed stock CLI probe returned ENOENT in this worktree; the gate reports NOT RUN rather than claiming a live run. pi-lens/MCP live behavior and Pi Desktop were not verified.

## Boundaries

No live profile, live session file, `Projects/pi` dirty checkout or `Projects/pi-desktop` checkout was modified. Implementation and verification ran in the dedicated worktree. `node_modules` installs are untracked/gitignored.
