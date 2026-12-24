# Local and cloud inference latency in one Pi session

**23 December 2026 · UTC · Revised 24 December 2026**  
Session `01a2a24c-5a2f-7494-a2e4-c260ae3a189d` · [492 assistant requests](inference-latency-evidence-2026-12-23.calls.csv) · All line references use the **one-based** JSONL line number.

**First, test whether keeping the Build instruction in place restores cache reuse.** A replay of Pi’s workflow shows it moving that instruction to the end of the conversation after each tool round following a resume. Across 217 local requests, the models reused only about 20,000 tokens per call and processed 44.81 million uncached tokens in total. Those requests accounted for **96.7% of recorded local uncached input**. They occupied 374.9 minutes, including generation and transport. Moving the instruction may have prevented Basalt from using its latest saved state. A trace from the Z8 is needed to confirm which state it restored.

The short model-unload timer can explain a cold first request after a break. It cannot explain why **165 of those 217 requests began less than three seconds after the previous response**. A separate Mistral prefill slowdown and 13 body timeouts made the cost of rereading history worse.

## What the session accomplished

| Measure | Local via EliteBook and Z8 | Cloud via Command Code |
|---|---:|---:|
| Elapsed time | 11 h 42 min | 59 min 29 s |
| TODOs marked complete | 1–4, with 5 underway | 5–10 |
| Assistant requests | 314 | 178 |
| Requests with usable token counts | 290 | 178 |
| Request time including errors and aborts | 509.5 min | 24.2 min |
| Recorded tool durations, summed | 35.4 min | 27.3 min |
| Uncached prompt tokens | 46,320,628 | 743,353 |
| Reused prompt tokens | 14,030,904 | 88,196,992 |
| Share of prompt tokens reused | 23.25% | 99.16% |
| Reasoning tokens / all output | 476,571 / 544,160 | 92,832 / 159,947 |
| Output excluding reasoning | 67,589 | 67,115 |

Local time runs from the first task message at 09:49:10.535 to the last Mistral timeout at 21:31:10.603. Cloud time runs from the first DeepSeek request at 21:31:13.228 to its final response at 22:30:42.150. The 2.625-second handoff falls between them. Pi recorded the cloud model selection while the final Mistral request was still running. The tables assign each request to its actual model.

The checklist recorded step 2 through a list update at line 607. Counting only `done` actions misses it. Lines 1166–1171 show four completed steps. The cloud run marked step 5 complete at line 1729 and step 10 at line 2527. The runs covered different work, and the cloud inherited the local edits and history. Their elapsed times cannot establish a hardware speed ratio.

### Where the 702 local minutes went

| Category | Minutes | Interpretation |
|---|---:|---|
| Requests with usage | 425.1 | Includes one Qwen output limit, queueing, prompt processing, generation and transport |
| Failed requests | 79.2 | 79.1 minutes in 13 Mistral timeouts and 6.3 seconds in eight Muse 503s |
| Three aborted requests | 5.2 | Includes the first 274.4-second attempt |
| Four intervals before user continuations | 145.5 | Two followed aborts and two followed 503 clusters. Their cause is partly unknown |
| Recorded tool durations | 35.4 | Two local tool durations are missing and some tools overlap |
| Approximate remainder | 11.6 | Includes compaction, retry waits, client work and timing differences |

Excluding the four continuation intervals leaves **9 h 17 min**. The 145.5 minutes are elapsed gaps, so assigning them all to inference or to the user would overstate either contribution. Tool durations are sums. Two cloud tools also lacked durations.

## Model and phase measurements

The Pi preview profile uses `openai-completions` on both routes. The user identified Basalt on an HP Z8 G4 with two Xeon Gold 6138 CPUs, 2 × 64 GB RAM and one RTX 5060 Ti 16 GB. The always-on gateway is an HP EliteBook 8470p. The local 503 responses identify LiteLLM on the route. The Z8 is configured for machine sleep after 30 minutes of LLM inactivity and model unload after a few minutes. The exact unload threshold, implementation and deployed engine build are unverified.

| Pi model | Configured context | Attempts | With usage | All request min | With usage min | Median prompt | Median uncached | Median seconds | Reused |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| `qwen4` | 524,288 | 164 | 161 | 128.2 | 122.9 | 202,335 | 58,702 | 36.3 | 23.09% |
| `muse-glimmer` | 524,288 | 86 | 78 | 108.9 | 108.8 | 87,176.5 | 66,561.5 | 78.3 | 22.45% |
| `mistral-5-nano` | 1,048,576 | 64 | 51 | 272.5 | 193.4 | 282,646 | 225,525 | 260.8 | 24.10% |
| `deepseek/deepseek-v4.1-flash` | 1,000,000 | 178 | 178 | 24.2 | 24.2 | 490,858 | 1,880 | 6.5 | 99.16% |

The session’s preview profile lists 1,000,000 tokens for `command-code/deepseek/deepseek-v4.1-flash`. Peak reported prompt size was 682,801. The configured context is a client setting. Server limits and tokenization can differ. The medians and cache shares above use only rows with usage.

### Timeline for matching server logs

The full JSONL spans 09:47:22.544–22:30:42.236. The initial model selections at lines 2, 6 and 9 produced no assistant requests. Use the request start times below when looking up backend events. A model change in the UI can precede the end of a request already in progress.

| Provider and model | Selection line | Selected UTC | First request line | Request start UTC |
|---|---:|---|---:|---|
| `ai-z8` Qwen4 | 17 | 09:48:25.765 | 24 | 09:49:10.592 |
| `ai-z8` Qwen4 after initial abort | 26 | 09:54:12.650 | 30 | 09:54:19.768 |
| `ai-z8` Muse Glimmer | 769 | 14:01:56.309 | 777 | 14:02:16.203 |
| `ai-z8` Mistral 5 Nano | 1153 | 16:53:12.145 | 1159 | 16:53:33.996 |
| `command-code` DeepSeek | 1517 | 21:30:39.984 | 1523 | 21:31:13.228 |

### Why model averages hide the change

| CSV phase | JSONL lines | With usage / attempts | Uncached tokens | Reused | Median uncached | Median seconds | With usage min |
|---|---:|---:|---:|---:|---:|---:|---:|
| `qwen_initial` | 24–317 | 59 / 61 | 259,994 | 96.52% | 2,033 | 7.6 | 16.8 |
| `qwen_resumed` | 325–634 | 72 / 72 | 28,824,817 | 4.68% | 412,380 | 75.0 | 98.8 |
| `qwen_compacted` | 639–760 | 29 / 30 | 1,449,689 | 28.07% | 48,145 | 12.2 | 6.7 |
| `qwen_second_resume` | 771 | 1 / 1 | 95,679 | 0.00% | 95,679 | 35.5 | 0.6 |
| `muse` | 777–1155 | 78 / 86 | 5,339,738 | 22.45% | 66,561.5 | 78.3 | 108.8 |
| `mistral_initial` | 1159–1438 | 45 / 45 | 10,350,705 | 8.11% | 247,179 | 260.8 | 172.3 |
| `mistral_timeouts` | 1443–1519 | 6 / 19 | 6 | 99.9997% | 1 | 195.9 | 21.0 |
| `cloud` | 1523–2530 | 178 / 178 | 743,353 | 99.16% | 1,880 | 6.5 | 24.2 |

The first phase includes two aborts. Its 59 measured requests reached 157.2 effective output tokens/s. The 72 calls between resume and compaction managed 33.8. Combining all 102 Qwen calls with usage after the first resume yields 6.12% reuse. Restricting that group to the 72 before compaction yields 4.68%. The change in workload makes the phase split important.

### Output and tool activity

| Model | Output | Reasoning | Reasoning share | Effective output tokens/s | Tool calls | Tool min |
|---|---:|---:|---:|---:|---:|---:|
| Qwen4 | 394,853 | 350,501 | 88.8% | 53.54 | 176 | 12.3 |
| Muse Glimmer | 32,277 | 18,058 | 55.9% | 4.95 | 79 | 19.7 |
| Mistral 5 Nano | 117,030 | 108,012 | 92.3% | 10.09 | 124 | 3.4 |
| DeepSeek | 159,947 | 92,832 | 58.0% | 110.28 | 250 | 27.3 |

Pi logged `high` thinking effort throughout. Qwen produced 13 answers longer than 10,000 tokens. Line 357 stopped at the 16,384-token output limit. Mistral called `read` 79 times and `edit` three times, with two failed edits. Long reasoning and repeated reads add work independently of caching. Compare task completion and verification results when testing a lower effort or reasoning budget. Keep effort stable within each comparison run.

## Why history reuse changed

### The first resume changed two things at once

At 10:12:42 a Qwen request was aborted. After a 74-minute break, Pi recorded a Build continuation at line 320, a user request at 323 and a hidden `workflow-build-mission` at 324. The engine might have unloaded during the gap. The workflow also started rearranging the prompt.

In workflow revision `e9e3c6d`, `agent/extensions/workflow/index.ts` removes earlier Build mission messages at line 37947 and inserts a new one near lines 38049–38050 while work remains open. Pi converts the hidden message to a user message for inference. The text can stay identical while its position changes.

| Request | Order near the end of the prompt |
|---|---|
| After resume | History → resume request → **Build instruction** |
| Next tool round, reconstructed | History → resume request → reply → tool result → **Build instruction** |
| Proposed comparison | History → resume request → **original Build instruction** → reply → tool result |

The shared beginning ends where the original instruction used to be. Basalt can save state at the system and tool boundary and near a turn boundary. If the latest state includes text that moved, it may have to return to a much earlier matching state. For recurrent layers, a usable running state must exist at the point of resumption. This could leave only the system and tools reusable even when hundreds of thousands of tokens still match. [Basalt checkpoint placement](https://github.com/jesdga95/basalt/blob/1d54da99ff28c5a8a7f7c1ae9915131f4841b3b0/src/program/serve/prompt_parts.hpp#L66-L104) · [Restore logic](https://github.com/jesdga95/basalt/blob/1d54da99ff28c5a8a7f7c1ae9915131f4841b3b0/src/program/serve/request_restore.cpp#L177-L220) · [Maintainer explanation](https://github.com/jesdga95/basalt/issues/1402)

### Checks against the actual calls

* **Before the break**, an offline replay of the TODO reminder rules predicted 17 transitions following temporary reminders. All 17 reused within four tokens of the prompt two calls earlier. The other 41 transitions reused the previous prompt plus output within two tokens. For example, lines 81 and 85 had 53,234 and 60,337 prompt tokens. Line 91 reused 53,230. Temporary changes already affected reuse while the machine was active.
* **After the first resume**, 217 of 231 local calls with usage clustered at four exact counts. The other 14 comprised eight calls with zero reuse and six Mistral responses with one uncached token. Of the 217, 206 began within a minute of the preceding response.
* **After compaction**, the next Qwen prompt shrank to 45,043 tokens. By line 642, the model again reused only 20,200 of 48,164 tokens. The compaction at line 637 records 515,807 tokens before compaction and separate summary usage of 400,572 input and 7,171 output. That summary is outside the 492 assistant rows.
* **On Mistral retries**, six responses reused 376,838–406,489 tokens each. That makes a fixed 20,000-token capacity limit unlikely. It also shows why including those six unusually warm repeats inflates the overall Mistral reuse percentage.

| Model | Reused count per affected call | Requests | Uncached tokens | Request min |
|---|---|---:|---:|---:|
| Qwen4 | 20,200 | 98 | 29,507,267 | 100.3 |
| Muse Glimmer | 20,614 on 15 calls, 20,615 on 60 | 75 | 5,053,897 | 103.4 |
| Mistral 5 Nano | 20,773 | 44 | 10,245,524 | 171.2 |

**Why a fast prefill rate can still feel slow.** Prefill is the work of processing input before generating a reply. At the user’s estimated 6,000 tokens/s, the median 412,380 uncached tokens in the resumed Qwen phase alone would take about 69 seconds to process. At the same speed, the initial median of 2,033 uncached tokens would take about 0.34 seconds. These are illustrative calculations assuming a constant rate.

### Why the same Pi session worked better in the cloud

Pi supplies conversation history. Each engine independently renders and tokenizes it, retains model-specific computation and chooses a point from which to resume. A cloud model cannot inherit the local model’s computed state. The first DeepSeek call at line 1523 processed 322,635 tokens with zero reuse. The very next prompt contained 328,568 tokens, of which **322,432 were already reusable** and 6,136 were new to the cache.

Across all 177 cloud follow-ups, reported reuse was 158–813 tokens short of the preceding prompt, with a median difference of 262. Every reused count was divisible by 128. This is consistent with the cloud recovering close to the changed text. It does not establish a specific block size or implementation at Command Code. [DeepSeek’s prefix caching guide](https://api-docs.deepseek.com/guides/kv_cache/) describes one way to retain partial prefixes. [Basalt’s configuration](https://github.com/jesdga95/basalt/blob/main/docs/configuration/index.md#conversation-cache) also offers intermediate checkpoints through `--prompt-cache-every`, disabled by default and subject to model and memory constraints.

## Unload, pause and machine sleep

The short timer matters whenever a model sits idle long enough, including during a long tool run. A gateway can remain online while a model process exits. Basalt’s `--idle-unload` ends the engine process and discards live state. The next request can require a reload and a full prompt read unless compatible saved state is available. On Linux, `--idle-sleep` can release VRAM while retaining the process and its RAM state. A separate unload timer can still expire after engine sleep. Whole-machine suspend is another event. [Basalt sleep and unload behavior](https://github.com/jesdga95/basalt/blob/main/docs/running.md#sleep---idle-sleep)

| Next line | Preceding outcome | Gap between Pi requests | Model | Reused / prompt |
|---:|---|---:|---|---:|
| 325 | Aborted | 74 min 26 s | Qwen4 | 0 / 287,348 |
| 771 | Aborted | 31 min 25 s | Qwen4 | 0 / 95,679 |
| 1063 | Paused 503 | 1 min 00 s | Muse | 0 / 111,548 |
| 1145 | Paused 503 | 38 min 39 s | Muse | 0 / 122,238 |

Among 313 gaps between local requests, 15 reached two minutes, four reached three minutes and only the three long gaps above reached five minutes. All three also exceeded 30 minutes, so the session cannot distinguish which timer acted. These are intervals visible to Pi. Other sessions, helper calls, queued requests or a controller using a different activity signal may change the server’s actual idle time.

Eight Muse 503s in two groups starting at 15:35:10 and 16:08:04 reported a paused server. The first group followed a 161.678-second gap. The second began only **0.703 seconds** after a response. Basalt’s explicit pause control can reject new work and can optionally unload a model. A 503 alone cannot identify the caller, prove a process restart or show that the Z8 slept. Inspect the pause and wake controller separately. [Basalt control API](https://github.com/jesdga95/basalt/blob/main/docs/api.md)

An additional Qwen miss at line 488 began at 12:24:16.972 after a 26.883-second gap. Its 434,848-token prompt had zero reuse and took 180.076 seconds. Check that time for competing traffic, an eviction, a reload, routing changes or memory pressure.

## Mistral prefill and streaming failures

### Measured transition and estimated speeds

The Mistral request starting at 16:59:19.550 took 138.491 seconds after the preceding one took 49.693. Prompt size rose from 154,441 to 166,622, reuse held at 20,773 and output fell from 760 to 619 tokens. This abrupt change warrants a separate investigation from the cache misses.

The table fits `duration_s = constant + input_tokens / prefill_rate + output_tokens / generation_rate` by least squares on rows with usage. The rates are estimates from elapsed time. Pi did not measure isolated GPU prefill, generation or time to first token. Negative constants illustrate why the fits cannot measure gateway overhead. RMSE is the root mean squared timing error.

| Sample | Calls | Prefill tokens/s | Generation tokens/s | Constant (s) | RMSE (s) | R² |
|---|---:|---:|---:|---:|---:|---:|
| Qwen4 | 161 | 6,020 | 169.0 | -0.31 | 10.40 | 0.9308 |
| Muse Glimmer | 78 | 830 | 34.0 | -10.98 | 1.88 | 0.9955 |
| Mistral 5 Nano pooled | 51 | 1,393 | 29.1 | 3.10 | 42.18 | 0.8535 |
| DeepSeek | 178 | 27,750 | 174.9 | 2.86 | 1.47 | 0.9346 |
| Mistral before change | 7 | 3,803 | 46.5 | -0.63 | 1.68 | 0.9593 |
| Mistral after change | 37 | 1,165 | 47.0 | 1.61 | 2.05 | 0.9992 |

The two Mistral segments use the 44 calls with exactly 20,773 reused tokens. Among chronological splits with at least five calls on each side, the smallest combined squared error occurred after seven calls. The early sample is small and the split was selected after observing the data. The prefill estimate dropped by a factor of **3.26** while estimated generation held near 47 tokens/s. The pooled estimate mixes these regimes with a cold call and six near-total cache hits.

**Scope of Basalt issue #3483, checked 24 December 2026.** The [open report](https://github.com/jesdga95/basalt/issues/3483) concerns Mistral 5 Nano when experts reside in host RAM. A wide prompt chunk can fit by itself yet prevent several chunks from sharing a transfer. Repeated copies of the experts can sharply slow fresh reads. The observed slowdown is compatible with that mechanism. Confirm it with the deployed build, chunks per pass and host-to-GPU traffic. This issue does not establish the same defect in [Qwen4](https://github.com/jesdga95/basalt/blob/main/docs/models/qwen4-35b-a3b.md) or [dense Muse Glimmer](https://github.com/jesdga95/basalt/blob/main/docs/models/museglimmer.md).

[PR #3422](https://github.com/jesdga95/basalt/pull/3422) improved fallback when chunks shrink. [PR #4035](https://github.com/jesdga95/basalt/pull/4035) corrected VRAM accounting and shipped in [Basalt v0.11.0](https://github.com/jesdga95/basalt/releases/tag/v0.11.0). These are related improvements. The full proposed change in #3483 has not been confirmed as shipped. The inspected local checkout was `v0.10.0-546-g1d54da99f`. Verify the actual Z8 binary before attributing the slowdown to a particular version or testing an upgrade.

### Thirteen body timeouts cost 79.1 minutes

Beginning at 19:50:03, Pi recorded six sequences of two `UND_ERR_BODY_TIMEOUT` failures followed by a response with one uncached token, then a final timeout. Seven first failures took 305.9–307.5 seconds and six second failures took 376.4–521.8 seconds. During the final 101 minutes of local work, only six responses returned usable counts. Their high cache share omits the unknown work of the failed attempts.

If the first failed request had the same 376,839-token prompt as line 1451 and the usual 20,773 reused tokens, the later Mistral fit predicts roughly 307 seconds before generation. The first timeout took 306.357 seconds. Failed attempts lack usable counts and the log has no first-byte trace, so this calculation is a hypothesis.

[Undici’s body timeout](https://github.com/nodejs/undici/blob/main/docs/docs/api/Client.md?plain=1) defaults to 300 seconds between chunks of response data. A response can last longer if data keep arriving. The [inspected Basalt stream handler](https://github.com/jesdga95/basalt/blob/1d54da99ff28c5a8a7f7c1ae9915131f4841b3b0/serve/api/openai.py#L97-L119) can send heartbeat events. Verify that they leave Basalt during prefill and reach Pi through LiteLLM. Check which layer retries and whether abandoned requests keep running. [LiteLLM retry and fallback controls](https://docs.litellm.ai/docs/proxy/reliability)

### A long tool run followed by a long model request

At 15:52:29 Muse requested a test at line 1091. The tool result at 1094 recorded 157.776 seconds. The next model request at 1096 took another 131.473 seconds for 98,196 uncached input and 778 output tokens. Both intervals contribute to the apparent pause. The log cannot show how long the UI waited for the first visible token.

## Tests in priority order

1. **Isolate prompt order.** Keep one worker awake and use a private synthetic 40k–60k history, fixed system text, tool definitions, model and effort. Run ten scripted tool rounds with identical replies and results. In one run, keep the mission fixed at its original position. In the other, move it to the end each time. Give each run a distinct equal-length initial prefix to avoid sharing warm state. Repeat an identical prompt as a control. If only moving the mission causes a fallback, preserve its original location and append progress as it happens. Retest temporary reminders every third turn and preserve the ability to revoke outdated instructions.
2. **Separate routing from server behavior.** Run the same comparison directly on the Z8 and through the EliteBook. Compare message order and local digests of the rendered inputs, the first differing token, worker PID, slot, checkpoint position and cached counts at Basalt, gateway and Pi. If only the gateway path fails, check request transformations, model alias routing, retries and worker affinity. If identical repeats fail directly, check checkpoint budget, evictions, competing conversations, restore warnings and model-specific support for intermediate checkpoints.
3. **Measure the short unload timer independently.** Read the configured value and identify its owner. Repeat a warm prompt immediately before and just after the threshold in separate trials below 30 minutes. Compare the first two follow-ups with the short timer enabled and disabled, leaving the machine policy unchanged. A cold first request followed by a warm second one isolates a one-time penalty. Then test a 35-minute gap and a continuous 35-minute run. Correlate load, unload, pause, wake, active jobs, engine PID and OS suspend events.
4. **Reproduce the Mistral slowdown and timeouts.** Test fresh reads around 140k, 155k, 167k and 180k in varied order with short outputs. Compare the deployed build with one containing #4035 under matching settings. Measure free VRAM, chunk width, chunks per pass, expert transfers, queue time and prompt speed. Record headers, first body byte, longest gap between bytes, first generated token, completion and cancellation on both sides of the gateway. Bound retries during diagnosis.
5. **Reduce the cost of remaining misses.** Limit large tool outputs before they enter history and trial earlier summaries at task boundaries. Test a lower reasoning budget separately. On the dual-socket Z8, verify physical DIMM placement, memory bandwidth, the GPU’s NUMA node, PCIe link width and speed under load, RAM pressure, swapping, disk reads and concurrent traffic. Two physical DIMMs would populate only a fraction of the available memory channels. [Xeon Gold 6138 specifications](https://www.intel.com/content/www/us/en/products/sku/120476/intel-xeon-gold-6138-processor-27-5m-cache-2-00-ghz/specifications.html)

Collect request IDs, effective model settings and [Basalt metrics](https://github.com/jesdga95/basalt/blob/main/docs/metrics.md) with synchronized UTC clocks. Keep raw prompts, authorization headers and credentials out of shared traces. No live benchmarks or configuration changes were performed for this report.

## Selected evidence and reproduction notes

The times below are Pi event **end** times. Blank usage in the CSV appears as a dash here. The cloud model is abbreviated to DeepSeek.

| JSONL | End UTC | Model | Outcome | Seconds | Uncached | Reused | Prompt | Output | Reasoning |
|---:|---|---|---|---:|---:|---:|---:|---:|---:|
| 24 | 09:53:45.002 | Qwen4 | abort | 274.410 | — | — | — | — | — |
| 30 | 09:54:44.450 | Qwen4 | toolUse | 24.681 | 20,265 | 0 | 20,265 | 210 | 118 |
| 81 | 09:55:37.524 | Qwen4 | toolUse | 2.412 | 344 | 52,890 | 53,234 | 138 | 35 |
| 85 | 09:55:43.553 | Qwen4 | toolUse | 5.658 | 6,966 | 53,371 | 60,337 | 472 | 168 |
| 91 | 09:55:49.413 | Qwen4 | toolUse | 4.761 | 10,416 | 53,230 | 63,646 | 236 | 135 |
| 272 | 10:05:41.192 | Qwen4 | toolUse | 14.723 | 583 | 201,752 | 202,335 | 3,102 | 2,975 |
| 297 | 10:09:19.040 | Qwen4 | toolUse | 72.968 | 17,900 | 213,640 | 231,540 | 12,426 | 12,288 |
| 302 | 10:10:10.773 | Qwen4 | toolUse | 50.617 | 4,979 | 243,968 | 248,947 | 12,399 | 12,288 |
| 307 | 10:11:05.765 | Qwen4 | toolUse | 53.785 | 700 | 261,348 | 262,048 | 12,377 | 12,260 |
| 312 | 10:12:06.203 | Qwen4 | toolUse | 59.596 | 25,660 | 248,946 | 274,606 | 12,371 | 12,260 |
| 317 | 10:12:42.553 | Qwen4 | abort | 35.321 | — | — | — | — | — |
| 325 | 11:29:14.354 | Qwen4 | toolUse | 125.619 | 287,348 | 0 | 287,348 | 7,164 | 7,052 |
| 329 | 11:30:27.815 | Qwen4 | toolUse | 73.172 | 275,127 | 20,200 | 295,327 | 4,674 | 4,537 |
| 334 | 11:32:40.226 | Qwen4 | toolUse | 131.230 | 279,973 | 20,200 | 300,173 | 12,408 | 12,288 |
| 357 | 11:41:21.076 | Qwen4 | length | 176.158 | 331,174 | 20,200 | 351,374 | 16,384 | 10,968 |
| 488 | 12:27:17.048 | Qwen4 | toolUse | 180.076 | 434,848 | 0 | 434,848 | 2,705 | 2,459 |
| 634 | 13:19:54.130 | Qwen4 | toolUse | 176.283 | 483,330 | 20,200 | 503,530 | 12,186 | 11,502 |
| 639 | 13:21:49.000 | Qwen4 | toolUse | 7.796 | 45,043 | 0 | 45,043 | 243 | 131 |
| 642 | 13:22:04.309 | Qwen4 | toolUse | 14.584 | 27,964 | 20,200 | 48,164 | 2,246 | 2,067 |
| 675 | 13:23:51.420 | Qwen4 | toolUse | 6.956 | 39,699 | 20,200 | 59,899 | 233 | 122 |
| 771 | 14:02:15.128 | Qwen4 | toolUse | 35.496 | 95,679 | 0 | 95,679 | 103 | 45 |
| 777 | 14:03:11.821 | Muse Glimmer | toolUse | 55.616 | 52,055 | 0 | 52,055 | 154 | 34 |
| 1042 | 15:35:10.699 | Muse Glimmer | paused_503 | 0.595 | — | — | — | — | — |
| 1063 | 15:38:32.022 | Muse Glimmer | toolUse | 122.988 | 111,548 | 0 | 111,548 | 228 | 99 |
| 1091 | 15:52:29.727 | Muse Glimmer | toolUse | 117.734 | 98,031 | 20,614 | 118,645 | 234 | 69 |
| 1096 | 15:57:20.046 | Muse Glimmer | toolUse | 131.473 | 98,196 | 20,614 | 118,810 | 778 | 425 |
| 1124 | 16:08:05.974 | Muse Glimmer | paused_503 | 1.280 | — | — | — | — | — |
| 1145 | 16:49:29.514 | Muse Glimmer | toolUse | 146.377 | 122,238 | 0 | 122,238 | 448 | 277 |
| 1159 | 16:54:40.044 | Mistral 5 Nano | toolUse | 66.035 | 105,181 | 0 | 105,181 | 273 | 168 |
| 1205 | 16:59:18.159 | Mistral 5 Nano | toolUse | 49.693 | 133,668 | 20,773 | 154,441 | 760 | 546 |
| 1213 | 17:01:38.041 | Mistral 5 Nano | toolUse | 138.491 | 145,849 | 20,773 | 166,622 | 619 | 442 |
| 1443 | 19:55:09.643 | Mistral 5 Nano | body_timeout | 306.357 | — | — | — | — | — |
| 1447 | 20:02:05.143 | Mistral 5 Nano | body_timeout | 412.864 | — | — | — | — | — |
| 1451 | 20:07:01.371 | Mistral 5 Nano | toolUse | 291.611 | 1 | 376,838 | 376,839 | 10,209 | 10,051 |
| 1460 | 20:20:52.736 | Mistral 5 Nano | body_timeout | 521.811 | — | — | — | — | — |
| 1519 | 21:31:10.603 | Mistral 5 Nano | body_timeout | 307.383 | — | — | — | — | — |
| 1523 | 21:31:42.773 | DeepSeek | toolUse | 29.542 | 322,635 | 0 | 322,635 | 2,673 | 2,581 |
| 1527 | 21:32:15.986 | DeepSeek | toolUse | 32.559 | 6,136 | 322,432 | 328,568 | 4,526 | 3,230 |
| 2515 | 22:26:58.600 | DeepSeek | toolUse | 10.462 | 5,511 | 675,968 | 681,479 | 856 | 620 |
| 2524 | 22:30:30.981 | DeepSeek | toolUse | 6.515 | 2,097 | 680,704 | 682,801 | 422 | 365 |
| 2530 | 22:30:42.150 | DeepSeek | stop | 9.908 | 534 | 682,240 | 682,774 | 1,134 | 592 |

### How to use the CSV

The original 16 column names and row order are preserved. Usage and derived rates are blank for 21 errors and three aborts because their all-zero usage objects do not establish how many tokens the server processed. Ten genuine zero-reuse requests retain a numeric zero. The 468 rows with usage include one `length` stop. Percentages and effective rates have additional decimal places.

| Fields | Meaning |
|---|---|
| `line`, `jsonl_line`, `request` | The original zero-based JSONL index, the one-based physical line and the one-based assistant request number |
| `timestamp_utc`, `request_start_utc`, `duration_s` | Outer event timestamp, Pi’s message timestamp converted from Unix milliseconds, and Pi’s `durationMs` divided by 1,000. The two clocks agree within 13 ms after accounting for duration |
| `gap_before_s` | Start minus the previous assistant event end, in seconds. Includes tools, waits and user gaps. Empty on the first row |
| `model`, `provider`, `stop_reason`, `prev_message_role`, `error_or_note` | Original request identity, outcome, preceding message role and original error excerpt |
| `usage_available`, `input_tokens`, `cache_read_tokens`, `total_prompt_tokens` | Filter to 1 for token statistics. Prompt is uncached input plus reused tokens. Reported cache writes were all zero |
| `cache_hit_pct` | 100 × reused / prompt for each row. For groups, divide summed reused by summed prompt and multiply by 100 |
| `output_tokens`, `reasoning_tokens`, `reasoning_pct_of_output`, `effective_out_tps` | Reasoning is included in output. Percentage is 100 × reasoning / output. Effective rate divides output by elapsed request seconds. Group rates use sums on rows with usage |
| `phase`, `pattern` | Session segment from the phase table and a descriptive classification. Filter `approx_20k` for the 217 calls or `zero` for measured misses. `near_previous_end` and `older_checkpoint` describe early Qwen counts. `one_uncached` and `cloud_partial_prefix` describe Mistral repeats and cloud follow-ups. Failures use `abort`, `paused_503` or `body_timeout` |
| `previous_prompt_minus_reused` | Prior prompt minus current reuse, only for adjacent rows with usage on the same model and provider. Negative values can reflect reuse of the previous answer. Counts do not measure the exact common token prefix |
| `build_mission_inferred`, `reminder_inferred_previous` | Offline workflow reconstruction. 1 means predicted present, 0 predicted absent. The reminder field only covers the 58 early Qwen transitions. Neither field is a capture of HTTP payloads |
| `mistral_fit_segment`, `timeout_series` | `early_7` and `late_37` mark the fitted groups. Series 1–6 group adjacent timeout pairs and the following response. Series 7 is the last timeout. The sequence does not prove which component retried |

**Source and limits.** All 492 requests were matched to the 2,534-line session by position, timestamp, model, provider, stop reason, duration and available counts. The workflow replay used the recorded TODO results, resume events and tool rounds. Its mission text matched the four stored mission messages at lines 324, 768, 1062 and 1144. The exact wire requests, token IDs, checkpoint choices, Z8 and gateway journals, GPU state and stream timings were unavailable. The proposed causes remain testable explanations.

Source JSONL on the Pi client  
`C:\Users\Lenovo\AppData\Local\PiPreview\fresh.Jy0Y3QsM\sessions\2026-12-23T09-47-22-544Z_01a2a24c-5a2f-7494-a2e4-c260ae3a189d.jsonl`

SHA-256 of that session file  
`ea083721a89f839a1a57a150e5e79860dbefe09262a56a5620c4a1167fec6472`
