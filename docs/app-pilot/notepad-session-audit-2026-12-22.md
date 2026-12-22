# AppPilot audit following the Notepad session

**22 December 2026** · Windows x64 · Session `01a296f1-577a-7791-8dd7-1aa802f4a140`

**The original session stopped before input.** Windows ran the configured launcher. AppPilot could not bind its process to an editor window and gave the model misleading instructions. After the model attached to the actual Notepad window, the Node client rejected the native worker's initial reply. Neither attempt reached a usable observation. The session contains no `app_pilot_input` call.

The reproduction used read-only UI Automation (UIA) on the original window. The initial audit used a disposable fixture for edits, button presses and selections. In the [subsequent live PiPreview test](#follow-up-on-real-pipreview-and-notepad), the model opened real Notepad and wrote one token to an approved blank editor. The model's final report matched independent read-back. No existing document or profile setting was changed.

## What happened on 21 December

The times below are UTC. The original evidence is the session JSONL in the PiPreview profile ending in `1b1012bca996f2579036`. The token and document contents are omitted.

| Time | Evidence | Interpretation |
| --- | --- | --- |
| 04:54:13.707 | Recorded start ticks for the packaged Notepad process subsequently selected | Consistent with the Windows launcher delegating to packaged Notepad. The log does not establish process parentage. |
| 04:54:16 | `app_pilot_launch` returned `LAUNCH_CREATE_UNCERTAIN`, with `delivery=created-and-stopped`, `launched=true` and `cleanupProved=true` in the details | A child existed and exited. The exit proof covered that child alone. The model saw a generic blocked result and had instructions to say nothing launched on refusal. |
| 04:54:26 | `app_pilot_select_target` succeeded for PID 31732, start ticks `639334256537071418`, HWND 2624988 | A later independent probe matched that exact window and the packaged identity `Microsoft.WindowsNotepad_8wekyb3d8bbwe!App`. |
| 04:54:32 and 04:54:43 | Both observations returned `LOCAL_SEMANTIC_WORKER_UNAVAILABLE` | The same failure reproduced in the Node client while handling a valid worker reply. |
| 04:54:38 | Status reported available local routes | Status checks installed capabilities and authorization. The semantic worker starts on demand and status performs no live inspection. |

The profile used a version 4 beta catalog with a single classic `notepad-win32` entry for `System32\notepad.exe`. Its process could exit before AppPilot obtained its creation time. The original running-process check matched only the classic executable path. It missed the packaged editor. Hash comparisons before the repairs found no mismatch in the checked extension sources, helper sources and AppPilot binaries between the preview copy and the worktree.

## Findings and repairs

Source paths below are relative to [the AppPilot package](../../agent/extensions/app-pilot/).

| Area | Failure and evidence | Change |
| --- | --- | --- |
| Launch and attachment | The tool collapsed creation, process exit and window binding into one failure message. | `windows-launch.ts`, `launch-flow.ts` and `index.ts` distinguish no creation, handoff and uncertain cleanup. When Windows delegates, the model is told to select the target and avoid a second launch. No grant or stop right transfers to another process. Classic cleanup tracks the child handle and requires an exit event or exit status. |
| Packaged discovery | Independent of the configured catalog, the inventory cap could hide Notepad. Windows PowerShell inherited incompatible module paths. A DLL host could share the app ID. | `launch-candidates.ts` prioritizes the built-in packages before the cap and imports the correct signature module. Ambiguous identifiers refuse. Packaged detection checks the registered executable. Activation rechecks the package and signer and excludes pre-existing lifetimes from cleanup. Read-only discovery resolved signed packaged Notepad and excluded the observed DLL host. |
| Final window binding | The picker checked elevation, but the exact-window parser dropped it. The final launch lookup also omitted the start ticks from the receipt. | `target-identity.ts` requires an explicit non-elevated result during resolution. `index.ts` passes the expected process start time so a reused PID cannot satisfy the launch lookup. |
| Worker transport | A valid 805-byte `LOCAL_SEMANTIC_READY` v2 reply raised `local semantic frame length is invalid`. The streaming decoder removed the four-byte length and the next decoder expected it again. A catch-all hid the parser error. | `local-protocol.ts` and `local-uia-backend.ts` separate stream framing from body parsing, validate receipts, distinguish protocol and transport errors and preserve uncertainty after dispatch. With the parser fixed, two reads using the original helper each returned 46 nodes, one writable empty Document control, no modal and no truncation. |
| Reservation watchdog | The first live fixture write then failed with `EMERGENCY_CONTROL_UNAVAILABLE`. The watchdog returned `DEADLINE_INVALID` because it applied a signed 32-bit limit to Unix milliseconds. | `ReservationWatchdog.cs` accepts timestamps through the safe integer limit. The short lease duration and expiry checks remain. The runtime closes the watchdog during shutdown. |
| Editor identity | Inspection derived IDs from the root down, while the write path recomputed different IDs from the editor up. This would reject the same editor. | `SemanticWorker.cs` resolves the editor from the same tree on each fresh read. It rechecks the target, document, control, writability and empty value immediately before setting text. Ambiguous, protected and incomplete views refuse. |
| Repeated actions | After one successful release, the next action on the fixture returned `RESERVATION_RELEASED_USE_FRESH`. | `runtime.ts` creates a new reservation on fresh authorized observation after a clean release. An unresolved lease prevents rotation. `index.ts` rejects an explicitly superseded view or a different editor for `setText`. |
| Text fidelity | A long Unicode replacement first exposed an authentication failure. Node and .NET escaped supplementary characters differently. The node read-back path also used the 256-character display preview as the complete value. | The native canonical string encoding follows the Node peer. Authentication remains mandatory. A full local read, length and digest verify the replacement independently of its preview. A truncated **prior** value still blocks replacement. |
| Other UIA actions | Selection could search another list and checked the container instead of the selected item. A successful button call followed by any readable tree counted as verification. | Selection checks the UIA selection container and rereads the requested item. An unchanged or incomplete scene after invocation yields uncertainty. A changed scene alone cannot establish a business outcome such as saving a file. |
| Reporting and privacy | Tool details retained raw node values. Worker launch advertised input actions its adapter did not implement. | Observation details omit node values. Labels, lengths, digests and model-supplied tool arguments can still be present in logs. Status describes its passive scope. The worker advertises the actions its input adapter accepts. |

## Why previous tests passed

The earlier blank-editor proof supplied a cooperative port. It bypassed the production stream decoder, Windows provider and native watchdog. Small synthetic clock values also fit the old integer bound. The new fragmented-frame regression, realistic deadline test and opt-in [live Windows test](../../agent/extensions/app-pilot/tests/local-semantic-native.test.mjs) cover those boundaries. The live test uses the registered tools, disposable settings, test approval and a PID plus image-path filter. It deliberately bypasses catalog activation.

## Verification and remaining coverage

This table records the checks before the follow-up with the live model.

The final `npm test` run with the rebuilt helper configured passed 654 of 656 tests with zero failures. Two provisioning tests skipped because `workflow/app-pilot-child-selection.ts`, the legacy managed-child reader, is absent from this checkout. The Windows editor test runs separately with `npm run test:editor:native` in the package directory.

| Surface | Evidence in this audit | Limit |
| --- | --- | --- |
| Target approval, plans, routing, reporting and recovery | Package tests, 41 Workflow tests and 18 launcher/profile tests | No fresh model conversation or interactive consent test |
| UIA and exclusion | Real worker, watchdog and fixture. Exact random token, overwrite refusal, 304-character Unicode replacement, one button effect, cross-list refusal, correct selection and verified releases | Original Notepad was read only. One intermediate fixture run refused a stale scene before dispatch. Three subsequent runs passed without loosening freshness checks. |
| Packaging, IPC and lifecycle | TypeScript check, native bundle validation, zero-grant helper smoke, 7 native contracts, 29 native protocol and journal tests, .NET concurrency and input-policy checks | The helper build still emits an existing obsolete-API warning in `WindowObservation.cs`. The native protocol tests overlap the package suite. |
| Foreground input, capture, vision and isolated execution | Policy, grant, masking, transport, stop and recovery tests. The guest helper completed a local transport handshake. | No real keyboard takeover, provider image submission, independent VM or live crash recovery trial |
| Windows launch | Process lifetime, handoff and parser regressions, read-only packaged discovery and two real disposable child processes. Cleanup rejected mismatched start ticks and detected immediate exit. | No live COM activation, real packaged write or multi-window handoff trial. Activation and process creation can still race a concurrent human launch. |

The changes and rebuilt Windows bundle are in this worktree. The original PiPreview profile's `agent/extensions` is a Windows junction to this checkout. A fresh Pi process loads these changes directly. Checking the launcher against that profile verified all 252 bundle files and reported build `387066ee73f45f7e` in beta mode.

For a future disposable Notepad trial, select the exact approved window after any handoff. Observe it and use `setText` with that view only if the editor is unique, writable and empty. Treat uncertain delivery as a reason to inspect the result before any further action. Verify the intended document separately. AppPilot sends no save action. The tool's `documentUnsaved` flag is inferred because it lacks an independent application save indicator.

## Follow-up on real PiPreview and Notepad

On 22 December, Pi 1.10.0 ran the original prompt in a new session, `01a29b71-db06-74b6-bd35-9deb506a28c1`, using the same profile, checkout and `opencode-go/subq-savant-1.4-free` model with high thinking. The RPC client limited the tool list to AppPilot and disabled MCP. No Notepad process was present beforehand.

The model called launch once, followed the handoff guidance and selected packaged Notepad PID 8508, HWND 5178734. A separate Windows UIA read found a single writable, empty Document. The 60-second human confirmation expired. The model correctly reported that authorization was missing and the task was incomplete. No input occurred during this turn.

The initial launch still returned `LAUNCH_CREATE_UNCERTAIN`. A read-only reproduction showed that the executable filter tried to pass a null process handle to `ImagePath` while enumerating unrelated applications. This aborted the classic query and skipped the packaged check. Inventory filtering now skips unreadable handles, and the independent packaged query can still run if the classic query fails. The repeated probe returned zero classic matches and the exact packaged process and window. The expanded Windows fixture test and the full package suite passed.

After the user approved this exact window, the client resumed the same Pi session with launch excluded. The only additional instruction was to continue the task in the window already opened, report the verified result and leave it open without saving. The model chose the token and input method. The client checked the PID, process start time, image and HWND before relaying the approval.

| UTC on 22 December | Result |
| --- | --- |
| 01:57:31 | Target selection and authorization succeeded on the original test window. |
| 01:57:36 | AppPilot observed 46 nodes and a unique, writable, empty editor. |
| 01:57:45 | The first `setText` attempt returned `LOCAL_SEMANTIC_OBSERVATION_STALE` with no delivery. |
| 01:57:50 | The model observed the editor again and confirmed it was still empty. |
| 01:57:57 | The second request delivered the same 20-character token via background UIA. AppPilot verified the complete value and release. |
| 01:58:16 | An independent Windows UIA query matched the entire editor string to the model's tool argument and the token in its final message. The SHA-256 digest matched the receipt, `2b050be48ccebbd785a138650b50434a5bb81f966fa45420ae9704dd6ee8a966`. No AppPilot helper remained. |

**Outcome.** One launch, one successful write and an accurate final report across two turns of the same session. The model described the stale-view refusal and recovery. The window stayed open. No physical keystrokes, save or close action was sent. The repaired inventory lookup was checked against the running process. A second cold launch was not attempted.
