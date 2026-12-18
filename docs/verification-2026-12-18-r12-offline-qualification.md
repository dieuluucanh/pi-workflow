# R12 — Offline qualification verdict (source checkout)

Date: 2026-12-18. Candidate: checkout `C:/Users/Lenovo/Projects/pi-worktrees/session-worktree` on `feature/session-worktree`, HEAD `921f97e` plus preserved staged delta and R01–R11 implementation delta (uncommitted). Package `@dieulc/workflow@0.21.0`, local SDK `1.5.0`, Node `v24.22.2` on Windows. No live provider, installed profile, historical session, sibling checkout or external destination was used.

## Evidence matrix

| Milestone | Offline evidence | Negative control / limit |
| --- | --- | --- |
| R01 | Registered 8-row Workflow trace: baseline 8 accepted / 8 cancelled; after repairs 8 accepted / 8 accepted nodes (0 mismatches) | Detector detects wrong attempt, missing node, disconnected projection; genuine abort remains cancelled |
| R02 | Phase trace `starting → running → settling → reported`; zero pre-decision disposals; acceptance disposes once; warm continuation uses same session/new attempt; stale generation fenced | Hung report -> `report_timeout`; explicit abort/failure stay distinct; duplicate dispose harmless |
| R03 | Exact identity resolver + projection; terminal first-wins; commit persistence readback/`commit_failed`; restore idempotence; read-only historical diagnosis zero-byte replay | Stale handle, revision mutation, ambiguous/duplicate/foreign nodes, genuine failure/cancellation unresolved |
| R04 | Strict shared check parser/schema; executable validation; pending obligation fence refuses dropped checks (`obligation_dropped`); valid argv correction admits once | Flag/output token, unknown `command` field, conflicting/empty check, unsupported output assertion refused; review-only row still valid |
| R05 | Idempotent waiting observation and attempt outcome (no timestamp churn); repeated observation no durable change; wake/observer bounded once | Dropped settle reconciles once; duplicate settle/terminal callbacks converge; stale attempt refused |
| R06 | Fresh `startDirectorRun` binds initial revision log; roadmap revision no longer `no_roadmap_log`; stale bytes/roster/order rejected | Legacy histories preserved; engine pinning unchanged; over-cap/stale pair refused |
| R07 | Activity patches merge/preserve bounded recent preview; Builder tool/text lines published redacted; historical reported rows not ticking/active; root control matrix unchanged | Hidden thinking excluded; secrets/control chars redacted; descendant navigation read-only |
| R08 | Durable dispatch sequence persisted, reservation persisted before launch; concurrent/reconstructed dispatchers mint distinct ids; aggregate budgets survive reload | Replay/unknown dispatch refused; expired/revoked/tampered delegation refused; no budget bypass |
| R09 | Accepted milestone records outcome + native receipt facts with stable provenance; next brief uses built memory brief | Duplicate replay idempotent; stale/foreign/invalidated facts excluded; memory cannot grant authority |
| R10 | Research append failure/missing append prevents enqueue/admit/settle (no launch/wake); authoring allowed pre-run; one live owner; explicit Researcher role, retrieval off | Throwing append -> zero launches/wakes; overlapping child refused; unavailable model/transport refuses without fallback |
| R11 | Accepted rows are `row-check`, never integrated journey proof; journey requires host-observed integrated evidence; candidate digest from real git state; empty criteria incomplete | Green rows alone undelivered; skipped/unknown/failed remain visible; status rendering read-only |
| R12 | Typecheck, focused suites, full Workflow suite, root suite, packed loader, pack-only verifier, diff checks | Live provider, real human gates, other platforms, publication, legacy retirement and AppPilot remain outside offline verdict |

## Commands and results

- `npm --prefix agent/extensions/workflow run typecheck` — exit 0.
- `npm --prefix agent/extensions/workflow test` — 3378 tests, 3378 pass, 0 fail, 0 skipped, exit 0. One pre-R11 fixture was updated to the new undelivered contract for accepted rows without integrated evidence.
- `npm test` — 223 tests, 223 pass, exit 0.
- `node --experimental-transform-types --test --test-timeout=120000 agent/extensions/workflow/packed-loader.sdk.test.ts` — 1/1 pass (fresh packed extension boot).
- `node scripts/verify-packages.mjs --pack-only --packages workflow` — 1 package ok, 191 files packed, exit 0.
- `git diff --check`; `git diff --cached --check` — exit 0.

## Limitations / not run

- Live-provider acceptance, actual human approval gates, other OSes/platforms, publishing, installed-profile validation, historical node-file mutation (requires separate authority) and AppPilot remain unexecuted and are not claimed.
- Terminal PTY and full release verification are not claimed in this offline pass; commands are listed in the repair roadmap for an operator environment.
