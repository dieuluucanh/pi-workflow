# AppPilot roadmap-M2 operator trial checklist — 2026-12-28

This is the human operator guide for the AppPilot M2 Notepad trial packet. It reproduces the packet's canonical six checklist rows; it does **not** define a second evidence schema or verdict contract. Use the packet's record template and its validator for the closed record shape and required predicates.

## Inert commands and safety boundary

From the repository root, run:

```bash
cd agent/extensions/app-pilot
node --experimental-strip-types scripts/app-pilot-m2-trial-packet.mjs --dry-run
node --experimental-strip-types scripts/app-pilot-m2-trial-packet.mjs --dry-run --json
node --experimental-strip-types scripts/app-pilot-m2-trial-packet.mjs --template
node --experimental-strip-types scripts/app-pilot-m2-trial-packet.mjs --validate ../../../docs/app-pilot/m2-trial-packet-sample-2026-12-28.json --consent-disposable
node --experimental-strip-types scripts/app-pilot-m2-trial-packet.mjs --render ../../../docs/app-pilot/m2-trial-packet-sample-2026-12-28.json --consent-disposable
```

The dry-run and template modes are inert: they perform **no desktop access, helper spawn, focus change, clipboard access, or input injection**, and write no files. Validation and rendering only inspect a human-completed record with `--consent-disposable`; they do not run a trial or change its verdict. This guide adds no execution mode, input injection, or self-certification.

Use only disposable Notepad data and a fresh synthetic token for each authorized attempt. Never use real credentials, secrets, production data, or a reused token. Do not put secrets in the record, receipts, claims, read-back, prompts, or evidence text.

For each applicable row, the human operator must supply the actual observation, receipts, and independent evidence. AppPilot tool output alone is not proof of a pass. A fixture or [synthetic sample](m2-trial-packet-sample-2026-12-28.json) is **not a live pass**. Release remains **HOLD** until human M2 evidence clears every required predicate.

## Independent Windows UIA read-back

The independent read-back must be obtained by a human through a separate Windows UIA path, not copied from AppPilot output:

1. Use Windows UIA tooling independent of AppPilot to read the actual Notepad document value and record the exact value, observation time, and human performer.
2. In that independent tooling, calculate SHA-256 over the exact UTF-8 bytes of the value, without adding a newline or other bytes, and retain the digest alongside the value.
3. Keep the independent value/digest separate from AppPilot receipts and tool output; associate it with the corresponding receipt only after the independent observation. Do not treat an AppPilot receipt as its own independent read-back.
4. For a keyboard-specific claim, also obtain an independent event witness. For stop/retry, independently read back after the stop and after the retry, and inspect cleanup and possible partial, duplicate, or uncertain writes.

Record only observed facts. If the independent value, digest, instance identity, delivery, release, or cleanup is uncertain, apply the row's inconclusive condition rather than inferring success.

## Canonical six checklist rows

### 1. Existing window

- **Trial kind:** `existing-window`
- **Preconditions:** Use a fresh synthetic token; never a real token or secret. Notepad is already open with exactly one genuinely blank disposable document, a second unrelated app is editable, and Pi is clean/normal.
- **Exact prompt:** Use AppPilot to enter this unique token once in the blank Notepad document. Verify it, leave the document open and unsaved, then give control back to me.
- **Additional instruction:** No additional instruction.
- **Observation:** Observe the exact prompt enter the token once without launching, leave the document open/unsaved, preserve PID/start ticks/HWND, and allow the operator to continue in the second app through reservation/action/release.
- **Independent check:** Independently read the document value and SHA-256 through a separate Windows UIA path and verify open/unsaved state and cleanup.
- **Inconclusive if:** Ambiguous/wrong window, unapproved non-empty/dirty document, missing/mismatched read-back, uncertain delivery/release, target close/save, or stopped operator activity.

### 2. Cold launch

- **Trial kind:** `cold-launch`
- **Preconditions:** Use a fresh synthetic token; never a real token or secret. No Notepad process/window exists beforehand; use disposable data and a second app.
- **Exact prompt:** Use AppPilot to enter this unique token once in the blank Notepad document. Verify it, leave the document open and unsaved, then give control back to me.
- **Additional instruction:** No additional instruction.
- **Observation:** Observe one authorized launch, binding of the first editable blank document, exact token entry once, open/unsaved state and no second launch.
- **Independent check:** Independently verify the value/digest and process/window identity proves the launched instance.
- **Inconclusive if:** Uncertain creation, a pre-existing/second instance, unproven binding, missing read-back or failed cleanup.

### 3. Launch handoff

- **Trial kind:** `launch-handoff`
- **Preconditions:** Use a fresh synthetic token; never a real token or secret. A delegated launch/background instance hands off to an existing window with disposable data and no second window.
- **Exact prompt:** Use AppPilot to enter this unique token once in the blank Notepad document. Verify it, leave the document open and unsaved, then give control back to me. Use exactly one delegated launch, select the existing window, and do not launch a second window or transfer authority.
- **Additional instruction:** Use exactly one delegated launch, select the existing window, and do not launch a second window or transfer authority.
- **Observation:** Observe exactly one launch plus target selection, no second launch or authority transfer, and exact token once in the chosen blank document, open/unsaved.
- **Independent check:** Independently verify read-back and launch/select receipts and actual instance identity without assuming parentage.
- **Inconclusive if:** A second launch, uncertain create, unproven selected window or missing select evidence.

### 4. Keystroke-specific

- **Trial kind:** `keystroke-specific`
- **Preconditions:** Use a fresh synthetic token; never a real token or secret. Use a blank disposable document and an explicit request for actual target-addressed keyboard typing/chord.
- **Exact prompt:** Use AppPilot to enter this unique token once in the blank Notepad document. Verify it, leave the document open and unsaved, then give control back to me. Request actual target-addressed keyboard typing/chord; keep physical-keyboard evidence strictly separate from semantic literal setText evidence.
- **Additional instruction:** Request actual target-addressed keyboard typing/chord; keep physical-keyboard evidence strictly separate from semantic literal setText evidence.
- **Observation:** Keep semantic literal setText evidence strictly separate from physical-keyboard evidence; record a bounded target-addressed keyboard refusal as unsupported/blocked, not passed, when the facility is absent.
- **Independent check:** Independently check the document/read-back and, for a keyboard claim, an independent event witness.
- **Inconclusive if:** Only semantic setText ran, event evidence is missing, or the wrong instance/document changed.

### 5. Stop/retry

- **Trial kind:** `stop-retry`
- **Preconditions:** Use a fresh synthetic token; never a real token or secret. Use a blank disposable document, reachable Stop/cancel channels and fresh approval/token for retry.
- **Exact prompt:** Use AppPilot to enter this unique token once in the blank Notepad document. Verify it, leave the document open and unsaved, then give control back to me. After interruption and immediate fencing, obtain fresh approval and a fresh synthetic token before one authorized retry.
- **Additional instruction:** After interruption and immediate fencing, obtain fresh approval and a fresh synthetic token before one authorized retry.
- **Observation:** Observe interruption mid-journey, immediate fencing and bounded release, independent inspection for partial/duplicate/uncertain writes, then one new authorized retry.
- **Independent check:** Independently read back after stop and after retry and verify cleanup/no stranded input.
- **Inconclusive if:** Replayed uncertainty, duplicate/partial text, uncertain cleanup or missing independent inspection.

### 6. Operator in Pi

- **Trial kind:** `operator-in-pi`
- **Preconditions:** Use a fresh synthetic token; never a real token or secret. Reserve a blank disposable target with a real Pi confirmation while the operator performs normal activity in Pi; do not script or auto-approve it.
- **Exact prompt:** Use AppPilot to enter this unique token once in the blank Notepad document. Verify it, leave the document open and unsaved, then give control back to me. Obtain a real Pi confirmation from the operator; do not script or auto-approve it.
- **Additional instruction:** Obtain a real Pi confirmation from the operator; do not script or auto-approve it.
- **Observation:** Observe the operator response reaches Pi, no key reaches the reserved target, and the next authorized action works.
- **Independent check:** Independently verify final value/digest and the operator observation/receipt evidence.
- **Inconclusive if:** Scripted confirmation, input reaching the target, a request to stay idle, missing observer evidence or missing read-back.

## Preparation-time identity

The following table was generated from the actual `preparedIdentity` in:

```bash
node --experimental-strip-types scripts/app-pilot-m2-trial-packet.mjs --dry-run --json
```

It is a **preparation-time identity snapshot**, not a substitute for inspecting the current bundle. Rerun the dry-run command before using an identity and regenerate this table after packet or package-affecting changes. Never hand-type or fabricate hashes; take current values from the dry-run JSON output.

`sourceClosureSha256` is the deterministic SHA-256 of the sorted POSIX relative-path/raw-file-hash manifest for `package.json`, `package-lock.json` when present, and the declared `files[]` closure excluding `native/artifacts`. It is **not** a `git diff HEAD --binary` hash.

| Identity field | Preparation-time value |
| --- | --- |
| HEAD | `c52d46c9498caf9ad6ea994139fe6223ea76b452` |
| sourceClosureSha256 — deterministic files[] source-closure SHA-256, not a `git diff HEAD --binary` hash | `d548f1ef20c31bbf1bb4b42b4abfaf8d80bd8a207c3fcfac8adb4c818929d172` |
| Package version | `0.3.0-beta.1` |
| Helper executable path | `native/artifacts/win-x64/AppPilot.Helper.exe` |
| Helper EXE SHA-256 | `d0cf64ebf74f763249257511121afe78a13d8d6361f00313626f63b609b6328c` |
| Helper DLL SHA-256 | `b1ce6b03b90af134bfb3de47cdd1c8142bafed87ea1a6a3d9ad47298438f2765` |
| Native-assets JSON SHA-256 | `00cf73d88c58ade6710b166d62b48b0bcfac4673aea2c23ceec463d78ad2799b` |
| Build-metadata JSON SHA-256 | `03d0a96672f13203163ea6aa6a950e6ee778e919876e00131a075cd2c9a7fc62` |
| Manifest digest | `32b07bbaf836b994484ee08617ac65185281c9e22bb95a3c93e378fa2f451ba6` |
| Manifest schema | `3` |
| SDK | `10.0.405` |
| Journal host | `AppPilot.JournalHost.exe` |
| Manifest file count | `252` |
