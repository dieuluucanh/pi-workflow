# Session worktree (default on, v2)

The session worktree gives the shipped child loops a durable session
substrate: each planner, reviewer, orchestrator and Build child is a normal Pi
session with its own file, id, `parentSession` header, immutable identity entry,
status and transcript. It is **on by default**; reviewer and Build children use
it without configuration.

## Enable / rollback

```json
{ "workflow": { "worktree": { "enabled": false } } }
```

`workflow.worktree.enabled` is read by `readWorktreeEnabled(cwd, agentDir)` in
`worktree-config.ts` with the usual precedence: defaults < global
`<agentDir>/settings.json` < project `<cwd>/.pi/settings.json`. The default is
`true`; an invalid value resolves to `true` with a diagnostic. An explicit
`false` (global or project) is the rollback: no store record and no reviewer/
Build child session is written, and those children use the legacy in-memory
path again. Director planner/orchestrator children are unaffected — their
report channel always persists its own session file under
`worktrees/<rootId>/sessions/`.

A prepare failure never refuses the work on the default path: the reviewer and
the Build child degrade to the legacy in-memory session with one warning plus a
`workflow-worktree-diagnostic` entry. Director planner/orchestrator children
stay fail-closed because their settlement is read from `sessionFile`.

## Node graph

```text
root (the interactive session)                nodeId = "root"
├── planner-9c1b     role planner            parent root
│   └── reviewer-77de role reviewer          parent planner
├── orchestrator-a1b2 role orchestrator       parent root
│   └── builder-8f3c  role builder            parent orchestrator
└── reviewer-9c1b    role reviewer            parent root
```

One record corresponds to one child **session**, not one attempt. A `continue`
re-prompts the same session (same node); a `retry` creates a new session and a
new node. The record/store/tree are depth-agnostic (`rootId` + `parentNodeId`),
but v2 deliberately caps the topology at depth 2: a planner/orchestrator node
at depth 1 and its reviewer/builder child at depth 2. The Director is a root
mode, not a node.

## Store

```text
<agentDir>/worktrees/<rootId>/
  root.json                 # {version, rootId, rootNodeId, cwd, createdAt}
  nodes/<nodeId>.json       # mutable node record (atomic replace)
  sessions/                 # child session files (dedicated SessionManager dir)
```

- Child sessions are `SessionManager.create(cwd, <root>/sessions, {id,
  parentSession})`. They are **not** in the default session directory, so
  `/resume` cannot list or open a second writer.
- `ensureRoot` writes `root.json` and `nodes/root.json` on the first
  `prepareWorktreeNode`, not on `session_start`. The root row is
  `[wt] root` (or the session name); a `--no-session` root omits `sessionFile`.
- **Growth:** there is no cap or pruning. One node plus one full child session
  file is written per reviewer round and per Build attempt, and retained for the
  session (v2 has no archive). This is deliberate; the escape is the explicit
  `false` rollback above, or deleting `<agentDir>/worktrees/<rootId>/`.
- Writes are temp-file + `rename` with a small Windows retry. There is no
  mailbox, cursor, lease or archive in v2.

## Schema v2 and compatibility

v2 adds the `planner` and `orchestrator` roles, the refs `planHash`,
`verdict`, `questionId` and `milestoneRef`, and `WORKTREE_MAX_DEPTH = 2`
(`depthOf`, `WORKTREE_CHILD_ROLES`). `prepareWorktreeNode` takes
`parentNodeId`, validates the parent role/depth, and allows a child under a
child only at depth 2. v1 records remain readable through the same reader; they
are normalized to their recorded role and cannot carry v2 refs. An unknown or
over-depth node fails the preparation instead of being silently reparented.

| Node | Role | Mode | Depth | Parent |
| --- | --- | --- | --- | --- |
| root | root | human | 0 | — |
| planner | planner | plan | 1 | root |
| reviewer | reviewer | review | 2 | planner |
| orchestrator | orchestrator | orchestrator | 1 | root |
| builder | builder | build | 2 | orchestrator |

## Identity

Before `createAgentSession`, the prepared manager appends one
`worktree-node` custom entry with the immutable identity: `rootId`, `nodeId`,
`parentNodeId`, `role`, `title`, `task`, `cwd`, `sessionId`,
`parentSessionFile`, `createdAt`. `readWorktreeIdentity(branch)` accepts only
the newest valid entry; a malformed entry never grants a role. There is no
`workflow-managed-session` mapping (the existing orchestrator contract already
demotes those old markers).

## Lifecycle

Two entry points share one body:

- `prepareWorktreeNode(input)` — the shipped loops' entry point (store record +
  session);
- `prepareChildSession({ …, persistNode })` — always creates the file-backed
  session and writes `root.json`/`nodes/*.json` only when `persistNode` is true
  (used by Director children, whose report is read from the session file).

`prepareWorktreeNode(input)` returns the contract both loops use:

```ts
interface WorktreePrepared {
  node: WorktreeNodeRecord;                 // status "starting"
  sessionManager: (sdk, sessionId) => unknown;
  finalize(sessionFile?: string): WorktreeNodeRecord; // status "running"
  release(status: "accepted" | "failed" | "cancelled"): void;
}
```

The loop calls `prepare`, passes `prepared.sessionManager` to
`createReviewSession` / `createOrchestratorBuildChild`, calls
`prepared.finalize(session.sessionFile)`, and calls `prepared.release(...)` only
on a terminal disposition. `release` is first-wins, so a generic dispose cannot
overwrite `accepted`/`failed`. **Pause is not a release:** it writes `paused` and
keeps the warm session; resume writes `running` on the same node.

`accepted` is called in the handoff/accept path before the child is disposed;
`failed` on a provider/creation error; `cancelled` on abort/stop/dispose.

**Activity is the only child deadline.** A managed Director/Build child is not
failed on a total-turn budget. The shared `stall-watch.ts` renews a silence
window on every child event and is raised to the session's effective shell cap
plus 60 s; a pause cancels it and a resume re-arms it, so paused wall time never
accumulates. A silent Build child is reported as `stalled` (a host failure
kind), which wakes its owner instead of leaving a `running` ghost.

**Blocked is derived, not stored.** A durable `failed`/`interrupted` Director row
with no live child is rendered as `blocked` in the footer, `director_status`,
`/director status` and the no-store run summary, with the exact operator verb.
The incident's restored `phase: "running"` record therefore reads honestly after
a reload without a write; `failMilestone` clears `waitingFor`/`openQuestion` so a
failed row cannot claim a live wait.

## Visibility

- `workflow-worktree` (`aboveEditor`, up to 10 lines) renders the **full
  indented tree** from the root node: status glyph, role/label, a progress bar
  (`▓▓▓░░░░░ 3/7`, from the persisted `activity.todos`), the current tool/step,
  the model and the elapsed time. Elapsed freezes at a terminal status. The
  header reads the root node's status and settled/total milestones. While a
  child is live the widget switches to the active node's ancestor path (≤4
  lines); with nothing live it shows the tree. One 1 s `unref()`ed clock
  repaints it and stops when neither a run is bound nor an owned node is live.
  Only the ROOT owner projects root status/activity (a child view never
  overwrites it), a root outside Director is not forced permanently `running`,
  and the clock is not armed while the widget gate is disabled.
- The **active marker** is an explicit `activeNodeId` from the live, owned child
  (Director child node id, or the prepared builder/reviewer node). Only for
  nodes this session does not own does a bounded `activity.lastAt` freshness
  window (≤15 s) apply; a terminal node is never active.
- The disabled gate applies to every verb, including the bare overlay, and the
  overlay's `a` abort confirms before releasing the child/run.
- `Ctrl`-free commands: `/worktree` opens the live **overlay** (↑/↓ or `j`/`k`
  select, `p` pause, `r` resume, `a` abort, `s` steer, `e` details,
  `Esc` close). The overlay panel paints a distinct background; selection is
  tracked by node id and survives refresh, and effects are serialized so a
  repeated key cannot retarget an action. `p`/`r` address the selected row
  through its owner: the root row (root session only) is the Director-wide
  pause, the direct child is that child's subtree, and a nested row is a
  leaf/subtree through the control its owner published. Resume restores only
  the sessions that scope suspended. `a` is the whole Director run on the
  direct child and stops only that nested session/round on a nested row; `s` is
  routed through the owning parent's published `control.deliver`. Rows held by
  a pause name that scope (`Director-wide pause`, `pause subtree:<anchor>`,
  `pause leaf:<anchor>`) and its resume route. `/worktree status` prints the
  full/active-path status (it is not the compact projection), `/worktree tree`
  the full tree (max 40 rows), and `/worktree show <nodeId>` one node's detail
  (session file, progress, refs). A failed Director child stops automatic
  repetition; coordinate recovery through the Director owner with
  `/director retry` or `/director review`, not a worktree key.
- **Compact pinned widget.** The pinned `workflow-worktree` widget keeps the
  root, this instance's current direct child and — when its runtime tree is
  empty — the non-root view row, plus only **live** nested sessions
  (`starting`, `running`, `pausing`, `paused`, `settling`; a long-idle paused
  one stays). Historical/reported/terminal nested rows are excluded and remain
  in `/worktree tree` and the overlay. Liveness comes from the owner-published
  runtime topology, never from a stale store status. `/worktree status` is not
  this compact projection.
- The store is root-scoped and the renderer is depth-agnostic, so an ancestor
  reads every descendant directly; there is no propagation chain. v1 ships
  two-level topologies; a synthetic deeper store is tested view-only.
- **Ancestors are read-only.** Interrupt/cancel/accept stays with the direct
  parent (or the human at the root through the existing domain commands).

## Deferred (not in v2)

Recursive `worktree_spawn` beyond depth 2, explorer or director worktree nodes
(the Director is a root mode); a mailbox with messages/cursors; leases/
heartbeats/frozen mode; crash recovery and orchestrator holds; pruning/archive;
configurable worktree caps (v2 uses constants; Director interaction caps are
not worktree limits); mapping `workflow-managed-session` to a worktree identity.

## Testing

`worktree-model.test.ts`, `worktree-config.test.ts`, `worktree-store.test.ts`,
`worktree-ledger.test.ts`, `worktree-session.test.ts`, `worktree-view.test.ts`,
`worktree-command.test.ts`, `worktree-wiring.test.ts`,
`child-session-control.test.ts`, `director-command.test.ts`,
`review-node.integration.test.ts`, `session-lineage.test.ts`,
`planner-child.test.ts`, `director-protocol.test.ts`,
`director-child-controller.test.ts`, `director-commit.test.ts`, plus the
extended `isolated-session`, `review-runtime`, `orchestrator-parity` and
`compat-baseline` suites. Tests use temporary `agentDir`/store dirs and never
touch the live agent home.
