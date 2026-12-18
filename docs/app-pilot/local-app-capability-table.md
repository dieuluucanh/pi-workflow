# Local existing-window capability table (offline build)

Updated: 2026-12-18. This is an **offline capability table**, not a live qualification.
A row may claim existing-window support only when every required column is `qualified`.
See `docs/app-pilot/route-incident-evidence-2026-12-18.md` for the dated offline evidence, source/artifact identities and command counts, and `docs/app-pilot/live-concurrent-use-operator-script.md` for the exact human-authorized live trial commands.

| App / version | target-only read | exclusion | continued provider access | literal set-empty-text | real keyboard typing | final verification | recovery | unsaved indicator |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| cooperative-fixture / fixture-1 | qualified (offline) | qualified (cooperative fixture channel) | qualified (offline) | qualified (offline) | unavailable — no target-addressed event facility | qualified (offline) | qualified (offline) | qualified (fixture status) |
| Notepad / Windows 11 26300 packaged | unqualified — live-not-run | unqualified — live-not-run | unqualified — live-not-run | unqualified — live-not-run | unavailable (`TARGET_ADDRESSED_KEYBOARD_FACILITY_MISSING`) | unqualified — live-not-run | unqualified — live-not-run | unqualified — live-not-run |
| Notepad / classic Win32 | unqualified | unqualified | unqualified | unqualified | unavailable (`TARGET_ADDRESSED_KEYBOARD_FACILITY_MISSING`) | unqualified | unqualified | unqualified |

## Implemented / offline-passed / live-not-run / blocked status

Separate status rows; `offline passed` never substitutes for `live passed`, and the cooperative fixture never qualifies stock Notepad.

| Item | Implemented | Offline passed | Live not run | Blocked / remaining dependency |
| --- | --- | --- | --- | --- |
| Truthful route admission (status route-aware, ungated `app_pilot_step start`, effect-boundary refusal, launch refusal with `app_pilot_select_target` next action) | yes | yes — route/qualification/diagnostics focused batch (43 pass) | live provider/Pi journey not run | human-authorized live session |
| Production host-owned route authority/facts, fixed `window-root`, centralized tool/backend mapping, denial detail without raw values | yes | yes — `route-qualification.test.ts`, `local-route-mapping.test.ts`, `execution-route*.test.ts`, `route-availability.test.ts` | live runtime authority facts not observed in a real session | live trial evidence + recorded manifest |
| Qualification manifest loader, atomic install and human-only `/app-pilot route qualify <path-to-manifest.json>` | yes | yes — loader/validation/atomic/confirmation/replay tests | live install not run | human observes trial and confirms install; no model tool may invoke it |
| Blank-Notepad literal `setText` on existing window | yes for qualified local semantic path; **stock Notepad unqualified** | yes — cooperative fixture/test-host only (94 pass focused batch) | **live not run** | actual installed Notepad window demonstrated live while operator remains active in another app; observed editor `controlType` recorded in dated evidence |
| Physical keyboard `type`/`chord` | explicit refusal `TARGET_ADDRESSED_KEYBOARD_FACILITY_MISSING` | yes — zero document mutation; `setText` never reaches native keyboard path | live refusal trial not run | target-addressed event facility + independent event witness; none currently qualified |
| Diagnostics/support trace (route need/code/first cause, redacted aliases) | yes | yes — `route-availability.test.ts`, `support-trace.test.ts`; path-free/redaction assertions | live export review not run | operator collects `/app-pilot diagnostics last` after each live trial |
| Per-window `EnableWindow` exclusion / reservation watchdog | yes | yes — `reservation-watchdog-driver.test.ts`, `target-reservation.test.ts`, concurrent offline 8 pass | live crash/modal/owner-change recovery not run | disposable live qualification on an actual third-party window |
| Isolated guest/worker | protocol implemented; actual isolation unqualified | yes — loopback refused as isolation; pinned guest evidence gate tests | live guest trial not run | approved disposable interactive guest, pinned identity/package digest, independent isolation evidence |
| Distributed native artifacts (`native/artifacts/win-x64`) | not rebuilt in this pass | closure/package checks only (not a live qualification) | live not run | fresh authorized native build/verify and installed-candidate matrix |
| Stock Notepad claim (both packaged and classic Win32) | **unqualified** | none (fixture evidence cannot qualify it) | **live not run** | remains unqualified until actual installed window demonstrated live while operator remains active in another app and the human installs the exact five-pair manifest |

## Interpretation

- The cooperative fixture demonstrates the adapter contract only and **never enables a third-party app**.
- Stock local Notepad remains **unqualified** until an authorized live trial on the actual installed build proves exclusion, continued UI Automation provider access, one target-addressed literal set on a confirmed-empty editor, complete-value verification, open/unsaved state, operator input rejection and recovery.
- Actual keyboard/typing semantics are refused with `TARGET_ADDRESSED_KEYBOARD_FACILITY_MISSING`; a value assignment is never presented as physical keyboard input.
- The first failed predicate is returned as a bounded code (for example `LOCAL_EXCLUSION_UNQUALIFIED`, `PROVIDER_UNAVAILABLE_WHILE_EXCLUDED`, `UNSAVED_INDICATOR_UNAVAILABLE`) together with the available facilities list.
- Per-window `EnableWindow` exclusion is implemented by `ReservationWatchdog` with saved previous state, independent read-back, recovery on release/fence/expiry/pipe-close and a refusal when the app had already disabled the window. Watchdog-crash and modal/owner-change limits still require live qualification.

## Host-owned qualification manifest (live-trial result)

The production loader reads only the fixed host-owned path `<agentDir>/runtime/app-pilot/route-qualification.json` (never settings, model, config or environment overrides). A missing or malformed manifest yields an empty ledger plus a bounded diagnostics reason in status/`/app-pilot diagnostics last`. After a human-observed live trial, only the human-only Pi command `/app-pilot route qualify <path-to-manifest.json>` may atomically install a validated manifest; it requires interactive confirmation, refuses replay/older evidence and retires any current runtime/target/plan. No model tool can call it.

The manifest is closed and exact: `{ version: 1, schema: "apppilot-route-qualification-v1", evidenceRevision, entries: [SupportEntry...] }`, where every entry passes `validateSupportEntry` and `ExecutionRouteLedger.register`, every entry `proof.evidenceRevision` equals the manifest `evidenceRevision`, and duplicate support keys are refused.

### Exact Notepad entry set

Every one of the five entries for a Notepad live-trial qualification must share these exact fields:

- `method: "local-uia"`
- `hostBuild` and `workerBuild`: the same verified native asset manifest digest reported for the installed bundle (never `unreported` or the unverified sentinel)
- `os: "win32-x64"`
- `app: "notepad"`
- `controlClass: "window-root"` (fixed for every entry; the observed editor `controlType` is never a route support key)
- `controlVersion: String(LOCAL_SEMANTIC_PROTOCOL_VERSION)` (`"1"`)
- `exclusionMethod: "per-window-enablewindow"`
- `state: "qualified"`
- `proof: { verified: true, observedAt: <trial epoch ms>, evidenceRevision: <same manifest evidenceRevision> }`

The manifest MUST contain all five operation/semantics pairs checked by the local backend:

| operation | semantics |
| --- | --- |
| `inspect` | `inspect` |
| `reserve` | `lifecycle` |
| `act-set-empty-text` | `set-empty-text` |
| `compare` | `inspect` |
| `verify` | `inspect` |

`release` and `cancel` perform no route check and therefore have no entries in this required set. A value assignment is never presented as physical keyboard typing.

During the live trial the human reads the observed editor `controlType` from the bounded local semantic observation and `/app-pilot diagnostics last`, and records it in the dated evidence file for verification. That observed `controlType` is verification evidence only; every manifest entry above keeps the fixed support key `controlClass: "window-root"`.

Template (replace only the verified build digest, `observedAt`, and `evidenceRevision`; keep all five pairs):

```json
{
  "version": 1,
  "schema": "apppilot-route-qualification-v1",
  "evidenceRevision": "<dated-trial-evidence-revision>",
  "entries": [
    { "method": "local-uia", "hostBuild": "<verified-digest>", "workerBuild": "<verified-digest>", "os": "win32-x64", "app": "notepad", "controlClass": "window-root", "controlVersion": "1", "operation": "inspect", "semantics": "inspect", "exclusionMethod": "per-window-enablewindow", "state": "qualified", "proof": { "verified": true, "observedAt": 0, "evidenceRevision": "<dated-trial-evidence-revision>" } },
    { "method": "local-uia", "hostBuild": "<verified-digest>", "workerBuild": "<verified-digest>", "os": "win32-x64", "app": "notepad", "controlClass": "window-root", "controlVersion": "1", "operation": "reserve", "semantics": "lifecycle", "exclusionMethod": "per-window-enablewindow", "state": "qualified", "proof": { "verified": true, "observedAt": 0, "evidenceRevision": "<dated-trial-evidence-revision>" } },
    { "method": "local-uia", "hostBuild": "<verified-digest>", "workerBuild": "<verified-digest>", "os": "win32-x64", "app": "notepad", "controlClass": "window-root", "controlVersion": "1", "operation": "act-set-empty-text", "semantics": "set-empty-text", "exclusionMethod": "per-window-enablewindow", "state": "qualified", "proof": { "verified": true, "observedAt": 0, "evidenceRevision": "<dated-trial-evidence-revision>" } },
    { "method": "local-uia", "hostBuild": "<verified-digest>", "workerBuild": "<verified-digest>", "os": "win32-x64", "app": "notepad", "controlClass": "window-root", "controlVersion": "1", "operation": "compare", "semantics": "inspect", "exclusionMethod": "per-window-enablewindow", "state": "qualified", "proof": { "verified": true, "observedAt": 0, "evidenceRevision": "<dated-trial-evidence-revision>" } },
    { "method": "local-uia", "hostBuild": "<verified-digest>", "workerBuild": "<verified-digest>", "os": "win32-x64", "app": "notepad", "controlClass": "window-root", "controlVersion": "1", "operation": "verify", "semantics": "inspect", "exclusionMethod": "per-window-enablewindow", "state": "qualified", "proof": { "verified": true, "observedAt": 0, "evidenceRevision": "<dated-trial-evidence-revision>" } }
  ]
}
```

Re-run behavior: with no recorded qualification, the 16:08 sequence refuses at the observe/input effect boundary naming the exact first missing key/facts; with the complete recorded Notepad entry set above and matching verified live facts, it proceeds `observe` -> `reserve` -> `set-empty-text` -> `verify` -> `release` without claiming physical typing.
