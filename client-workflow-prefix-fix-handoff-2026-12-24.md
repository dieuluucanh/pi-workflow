# Client-Side Handoff: Fix Build-Mission Prompt Reordering (Pi workflow)

**For:** LLM/developer working on the Pi client machine, not the Z8 server.
**Date:** 2026-12-24.
**Full audit:** `inference-latency-findings-2026-12-24.md` in the ai-server project.
**Owner constraints:** keep model contexts unchanged and do **not** reduce client `reasoning_effort` or output budget. This handoff is only for the client workflow/prompt-prefix fix and its verification.

---

## 1. Problem

The local Pi session on 2026-12-23 (`01a2a24c-5a2f-7494-a2e4-c260ae3a189d`, Windows path under `C:\Users\Lenovo\AppData\Local\PiPreview\...)` had 23% cache reuse and 46.3M uncached input tokens on Basalt, while the same agent/session on cloud DeepSeek had 99.16% cache reuse. Most affected local calls reused exactly the system-prompt root:

- Qwen4: `20,200` cached tokens
- Muse Glimmer: `20,614`/`20,615` cached tokens
- Mistral 5 Nano: `20,773` cached tokens

Basalt is not capped at 20K. The prefill cache works normally on stable histories (98–99.9% reuse observed; current live service also shows e.g. `pp=42489/41729c`). The problem is that the workflow extension **moves an earlier message on every turn**, destroying Basalt’s saved conversation checkpoint.

### Exact prompt mutation

The workflow extension version from the session (`agent/extensions/workflow/index.ts`, revision `e9e3c6d`; report references lines ~37947 and 38049–38050) does this while work remains open:

- removes earlier hidden `workflow-build-mission` user messages;
- inserts a new hidden `workflow-build-mission` near the end of the conversation.

Resulting requests:

- Request N:
  `… history → user/resume request → hidden Build mission M_N → assistant header`
- Request N+1:
  `… history → user/resume request → assistant reply_N → tool result_N → hidden Build mission M_{N+1}`

Basalt saves its turn checkpoint **after M_N** (just before the assistant header). Request N+1 deletes/moves `M_N`, so that checkpoint is no longer a prefix. Older checkpoints are also malformed, and Basalt has no checkpoint just before `M_N`. Only the pinned system-prompt root survives, so the client appears to hit a “20.6K cache ceiling”.

Meanwhile the text prefix of request N+1 still matches the previous prompt almost to the end (about the size of the moved mission, ~262 tokens as seen in the cloud cache numbers). Cloud's block/partial-prefix cache recovers almost everything; Basalt cannot because of checkpoint placement.

---

## 2. Required client fix

Locate the workflow extension in the client installation (search for `workflow-build-mission`, `Build mission`, and the code around the message removal/insertion). The actual client path may differ from the report snapshot; inspect the current source rather than relying on line numbers.

Change the workflow so normal tool rounds keep the conversation **append-only**:

1. **Keep every previously emitted mission/instruction message at its original position in the transcript.** Do not filter it out, delete it, or reinsert it later.
2. **Append updates/progress as new trailing messages** (or only change the text of the newest trailing message that was not part of the previous request).
3. Do not rewrite earlier messages, tool results, assistant replies, or reasoning content in ordinary turns.
4. Keep message order and tool result ordering/bytes stable. Do not drop old assistant `reasoning_content`/thinking blocks; Pi may resend them and the local Qwen4/Muse/Mistral templates preserve them. Keep model and `reasoning_effort` stable during a run.
5. If an old mission is no longer needed, remove/rewrite it only at a rare **phase boundary** (one intentional cache reset), never on every tool round.

### Recommended implementation shapes

Choose whichever fits the current workflow architecture best:

- **Preferred: single fixed mission.** Insert the Build mission once when the mission starts and leave it at that fixed position. Append small progress/status messages only when needed. Older instructions remain in history; latest appended update can state it supersedes earlier status.
- **If mission text must change every round:** leave the old mission message untouched and append a new small message containing the updated instruction/status at the end. Do not remove the old one. Prompt grows ~mission-size per round, which is far cheaper than rereading hundreds of thousands of tokens.
- **If a message must be rewritten:** only rewrite the very last message that did not exist in the previous request; never move an earlier message to a later position.

Also check for other client-side prefix breakers while editing:

- any logic that strips/replaces earlier thinking/reasoning blocks, tool results, or hidden messages;
- message merging/reordering that shifts earlier content;
- dynamic timestamps/reminders inserted before existing history (append dynamic content at the tail only);
- accidental system/tool-order changes.

---

## 3. How to verify on the client

### 3.1 Request-body digest check (fastest)

Instrument the client (debug-only, local, never log secrets/API keys) to serialize the exact outbound OpenAI request body (`system`/`messages`/`tools`) for two consecutive tool rounds. Compare them:

- Expected after fix: the entire previous request's message array is a **prefix** of the new request's message array (modulo the latest generation/tool result appended at the end); no earlier message index changes.
- Before fix: the old mission disappears from its former index and reappears near the end.

Keep debug dumps out of shared logs; test with synthetic content/no credentials.

### 3.2 Direct synthetic Basalt test on Z8 (no gateway)

Coordinate with the Z8 owner to run a private direct-to-Basalt test (not through LiteLLM/gateway) against an idle/staging port or safe test window. Use fixed system text, fixed tools, deterministic replies/tool results, a 40–60K-token initial history, and 10 scripted tool rounds. Use unchanged model/context/effort.

Two runs with distinct equal-length initial prefixes:

- **Run M (old behavior):** move/re-insert the mission each turn.
- **Run F (fixed behavior):** keep mission fixed and append updates.

Record per call:

- prompt tokens, cached/reused tokens (`pp=.../<cached>c` from Basalt logs or response usage `cached_tokens`),
- first-token latency / prompt read time,
- output tokens.

Expected:

- Run M reproduces the root-only count (~20.2K Qwen4 / ~20.6K Muse / ~20.8K Mistral) on every turn.
- Run F reuses approximately the previous full prompt minus the newly appended tail, and cached tokens grow each turn; TTFT drops sharply. Example: if previous prompt was 50K and new request adds 1K tail, cached should be near ~49K+, not ~20.6K.

For a full real-session verification, use the workflow on a fresh private session and compare cached token counts/reuse % before and after; the target is cloud-like reuse (most requests >90% cached, no constant root plateau).

---

## 4. Acceptance criteria

- [ ] Consecutive outbound request bodies show an append-only message prefix: no earlier message is removed, rewritten, or moved during normal tool rounds.
- [ ] Workflow still behaves correctly (mission/TODO/status updates still reach the model; completion/phase behavior unchanged).
- [ ] Synthetic 40–60K direct test: fixed-mission run no longer plateaus at the root checkpoint; cached/reused tokens grow with the conversation and TTFT drops substantially.
- [ ] No credentials/prompts leaked to shared logs; debug instrumentation is opt-in/local.
- [ ] Model context settings and client `reasoning_effort`/output budget are unchanged.

---

## 5. Out-of-scope / server-side counterpart

The server side will separately handle robustness (checkpoint placement / intermediate checkpoints / block-prefix cache), the Mistral `#3422`/`#4035` build upgrade, keepalive/cancellation, deployment tuning, and cache diagnostics. If the client cannot avoid rewriting messages, report that constraint to the server owner so the Basalt checkpoint work can be prioritized; do not attempt server changes from the client machine unless explicitly coordinated.
