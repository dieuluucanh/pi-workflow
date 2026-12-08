# Session worktree (opt-in, v2)

The session worktree gives the shipped child loops a durable session
substrate: each planner, reviewer, orchestrator and Build child is a normal Pi
session with its own file, id, `parentSession` header, immutable identity entry,
status and transcript. The feature is **opt-in** and does not change the
default loops.

## Enable

```json
{ "workflow": { "worktree": { "enabled": true } } }
```

`workflow.worktree.enabled` is read by `readWorktreeEnabled(cwd, agentDir)` in
`worktree-config.ts` with the usual precedence: defaults < global
`<agentDir>/settings.json` < project `<cwd>/.pi/settings.json`. The default is
`false`; an invalid value is `false` with a diagnostic. Setting it back to
`false` is the complete rollback: the legacy in-memory child path is used and
no store is read or written.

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

`prepareWorktreeNode(input)` returns the one contract both loops use:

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

## Visibility

- `workflow-worktree` (1-3 lines, `aboveEditor`) shows the direct children with
  role, status, current tool, TODO step and elapsed; a `+N descendants` roll-up;
  inside a child it also shows one parent line. A 1 s ticker runs only while a
  node is live and stops when nothing is running.
- `/worktree` prints the full indented tree (max 40 rows) and
  `/worktree show <nodeId>` prints one node detail.
- The store is root-scoped and the renderer is depth-agnostic, so an ancestor
  reads every descendant directly; there is no propagation chain. v1 ships
  two-level topologies; a synthetic deeper store is tested view-only.
- **Ancestors are read-only.** Interrupt/cancel/accept stays with the direct
  parent (or the human at the root through the existing domain commands).

## Deferred (not in v2)

Recursive `worktree_spawn` beyond depth 2, explorer or director worktree nodes
(the Director is a root mode); a mailbox with messages/cursors; leases/
heartbeats/frozen mode; crash recovery and orchestrator holds; pruning/archive;
configurable caps (v2 uses constants); mapping `workflow-managed-session` to a
worktree identity.

## Testing

`worktree-model.test.ts`, `worktree-config.test.ts`, `worktree-store.test.ts`,
`worktree-ledger.test.ts`, `worktree-session.test.ts`, `worktree-view.test.ts`,
`worktree-command.test.ts`, `worktree-wiring.test.ts`,
`review-node.integration.test.ts`, `session-lineage.test.ts`,
`planner-child.test.ts`, `director-protocol.test.ts`,
`director-child-controller.test.ts`, `director-commit.test.ts`, plus the
extended `isolated-session`, `review-runtime`, `orchestrator-parity` and
`compat-baseline` suites. Tests use temporary `agentDir`/store dirs and never
touch the live agent home.
