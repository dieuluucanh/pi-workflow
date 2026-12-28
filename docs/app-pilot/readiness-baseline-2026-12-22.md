# AppPilot readiness baseline (2026-12-22)

Dated read-only baseline record for the M2-readiness program milestone P1
(plan: `.pi/plans/2026-12-22-0405-p1-truthful-baseline.md`). It freezes what
exists at capture time, including the uncommitted working-tree delta.

> **This is a dated read-only baseline, not a live qualification.**
> Nothing here establishes live UI support, release readiness or a product
> qualification. It records what commands produced on 2026-12-22 in this
> worktree, and nothing else.

**Artifact-state rule.** Every recorded check result must carry the artifact
state it ran against, labelled explicitly as `pre-rebuild` or `post-rebuild`
(with respect to the native helper bundle rebuild in this milestone). A result
without an artifact-state label is not a valid entry in this record. The
pre-rebuild bundle is git-ignored build output; it is identified before any
rebuild clears it.

**Repository:** `C:/Users/Lenovo/Projects/pi-worktrees/app-pilot`, branch
`feature/app-pilot`.

## Source identity

Captured on 2026-12-22 from the repo root
`C:/Users/Lenovo/Projects/pi-worktrees/app-pilot`. Output is pasted verbatim.

```text
$ git rev-parse HEAD
c52d46c9498caf9ad6ea994139fe6223ea76b452

$ git branch --show-current
feature/app-pilot

$ git status --porcelain
 M agent/extensions/app-pilot/contracts.ts
 M agent/extensions/app-pilot/index.ts
 M agent/extensions/app-pilot/native/AppPilot.Helper/SemanticWorker.cs
 M agent/extensions/app-pilot/standalone-task.ts
 M agent/extensions/app-pilot/tests/m2-semantic-actions.test.ts
?? docs/app-pilot/readiness-baseline-2026-12-22.md

$ git diff --stat
 agent/extensions/app-pilot/contracts.ts            |  2 +-
 agent/extensions/app-pilot/index.ts                | 65 ++++++++++++++++++++--
 .../native/AppPilot.Helper/SemanticWorker.cs       | 18 ++++--
 agent/extensions/app-pilot/standalone-task.ts      |  6 +-
 .../app-pilot/tests/m2-semantic-actions.test.ts    | 40 ++++++++++++-
 5 files changed, 117 insertions(+), 14 deletions(-)

$ git diff | sha256sum
412fd459fdba9c87e0da34e0ece912a48805a2adc7102634942b0b6ff7343ab0 *-

$ git diff --check
(no output; exit status 0)
```

- **Diff SHA-256 fingerprint:** `412fd459fdba9c87e0da34e0ece912a48805a2adc7102634942b0b6ff7343ab0`
  is the fingerprint of **tracked modifications only** (`git diff`); the ignored
  native artifact is not part of it. Line-ending conversion is not applied
  (`sha256sum` reads the raw diff stream, hence the `*-` binary-mode marker on stdin).
- **`git diff --check`:** reports nothing (no whitespace errors or conflict
  markers); exit status 0.
- **HEAD vs plan-time value:** HEAD is `c52d46c9498caf9ad6ea994139fe6223ea76b452`,
  which matches the plan-time value. The pasted output remains authoritative.
- **Dirty set:** five modified tracked files (all under
  `agent/extensions/app-pilot/`) plus this baseline record as a new untracked
  file. No other untracked or staged path is present.

## Working-tree delta

Enumerated from the actual `git diff --numstat` output on 2026-12-22 (five
modified tracked files, 117 insertions and 14 deletions in total). Descriptions
are one-line summaries derived from `git diff -- <path>`; no diff bodies are
pasted.

```text
1	1	agent/extensions/app-pilot/contracts.ts
59	6	agent/extensions/app-pilot/index.ts
14	4	agent/extensions/app-pilot/native/AppPilot.Helper/SemanticWorker.cs
4	2	agent/extensions/app-pilot/standalone-task.ts
39	1	agent/extensions/app-pilot/tests/m2-semantic-actions.test.ts
```

| Path | +/- | One-line description |
| --- | --- | --- |
| `agent/extensions/app-pilot/contracts.ts` | +1/-1 | Rewrites the model-guidance line so a node-addressed click counts as background UIA (resolving the control's action pattern) and only coordinate-only clicks stay foreground pointer actions. |
| `agent/extensions/app-pilot/index.ts` | +59/-6 | Adds `resolveClickSemantics` (maps an observed node to one closed UIA action: expand/collapse for menu/tree/combo items, else invoke/select/toggle/expand-collapse, else an explicit `BACKGROUND_CLICK_PATTERN_UNSUPPORTED` refusal) and routes a node-addressed `click` through the semantic background path, keeping coordinate-only clicks on the foreground pointer path; tool description updated. |
| `agent/extensions/app-pilot/native/AppPilot.Helper/SemanticWorker.cs` | +14/-4 | Tracks whether a UIA pattern was actually dispatched so a pre-dispatch failure is refused as a no-effect instead of reported as uncertain delivery, and stops rejecting an exactly matched node on an editor-level document-identity mismatch (window chrome has a different document identity). |
| `agent/extensions/app-pilot/standalone-task.ts` | +4/-2 | Adds `click` to the semantic node actions set and canonicalizes a click as semantic only when a `nodeId` is present, so canonical effect payloads match the background path. |
| `agent/extensions/app-pilot/tests/m2-semantic-actions.test.ts` | +39/-1 | Imports `resolveClickSemantics` and adds two tests: pattern resolution/refusal for node clicks, and a model-facing node click running the control's UIA pattern in the background with zero foreground helper spawns. |

This baseline record itself
(`docs/app-pilot/readiness-baseline-2026-12-22.md`) is a new **untracked** file
and therefore does not appear in `git diff --numstat`; it is the only new
project path added by this milestone.

**Preservation rule.** These working-tree files are preserved as-is for the
whole milestone: no `git reset`, `stash`, `checkout`, `restore` or overwrite of
any of them is permitted. The delta is the baseline, not something to clean up,
and it is neither committed nor pushed in P1.

## Native artifact identity

All values below are **pre-rebuild**: captured on 2026-12-22 from
`agent/extensions/app-pilot` before any build cleared
`native/artifacts/win-x64`. Nothing in this section was rebuilt or modified.

```text
$ ls native/artifacts/win-x64 | wc -l
253

$ sha256sum native/artifacts/win-x64/AppPilot.Helper.exe \
            native/artifacts/win-x64/AppPilot.Helper.dll \
            native/artifacts/win-x64/app-pilot-native-assets.json \
            native/artifacts/win-x64/app-pilot-build-metadata.json
d0cf64ebf74f763249257511121afe78a13d8d6361f00313626f63b609b6328c *native/artifacts/win-x64/AppPilot.Helper.exe
2f6f2cb5156ddb30cf6a9b06e9e235f148c03ecb3aa960c386c6bdddc3051c18 *native/artifacts/win-x64/AppPilot.Helper.dll
1966ca75dc31a24aa7b09e4eb125fe4f003ffd251e723713e208a5ba43b5a3ec *native/artifacts/win-x64/app-pilot-native-assets.json
19a334926232746350c34bc187c8bf3254970e97a89a03639ee9e0042db2bc24 *native/artifacts/win-x64/app-pilot-build-metadata.json
```

| Item (`pre-rebuild`) | Value |
| --- | --- |
| `win-x64` directory file count | `253` |
| `AppPilot.Helper.exe` SHA-256 | `d0cf64ebf74f763249257511121afe78a13d8d6361f00313626f63b609b6328c` |
| `AppPilot.Helper.dll` SHA-256 | `2f6f2cb5156ddb30cf6a9b06e9e235f148c03ecb3aa960c386c6bdddc3051c18` |
| `app-pilot-native-assets.json` SHA-256 | `1966ca75dc31a24aa7b09e4eb125fe4f003ffd251e723713e208a5ba43b5a3ec` |
| `app-pilot-build-metadata.json` SHA-256 | `19a334926232746350c34bc187c8bf3254970e97a89a03639ee9e0042db2bc24` |
| `AppPilot.JournalHost.exe` present? | **No** — `ls native/artifacts/win-x64/AppPilot.JournalHost.exe` returns `No such file or directory` |

### `validateNativeBundle` result (`pre-rebuild`)

Command: `node --experimental-strip-types --input-type=module -e "..."` importing
`./native-assets.ts` and calling
`validateNativeBundle('native/artifacts/win-x64/AppPilot.Helper.exe')`.

The bundle **fails validation**; no canonical manifest digest exists for it.
The exact thrown `NativeAssetError` is:

```json
{
  "ok": false,
  "code": "NATIVE_ASSET_INVALID",
  "message": "NATIVE_ASSET_INVALID: native asset manifest journal host contract mismatch"
}
```

- **Baseline artifact finding:** `NATIVE_ASSET_INVALID` /
  `native asset manifest journal host contract mismatch`.
- **journalHost value:** not obtainable from a successful validation; the
  manifest and build metadata both contain `"journalHost": null`.
- **Capabilities:** not obtainable from a successful validation; the build
  metadata lists `observe, capture, input, cleanup`.
- The metadata's `files` array has 251 entries (`journalHost: null`), while the
  directory holds 253 files; the two extra files are the metadata JSON files
  themselves.

This matches the expected journal-host contract mismatch (manifest
`journalHost: null` while `win-x64` requires `AppPilot.JournalHost.exe`), but
it is recorded from the actual output above, not assumed.

### Preserved copy of the pre-rebuild bundle

Because `validateNativeBundle` produced no manifest digest for this bundle, the
copy was verified by file count plus the four recorded per-file SHA-256 values
(and, additionally, by a recursive per-file comparison). The source bundle was
only read; nothing in `native/artifacts/win-x64` was modified.

| Item | Value |
| --- | --- |
| Absolute temp path | `C:/Users/Lenovo/AppData/Local/Temp/apppilot-p1-baseline/win-x64` (Windows: `C:\Users\Lenovo\AppData\Local\Temp\apppilot-p1-baseline\win-x64`), outside the repository |
| Pre-existing copy at that path | none — checked with `ls -d` before copying, so no copy from another run was overwritten |
| Copy command | `mkdir -p <dest> && cp -a agent/extensions/app-pilot/native/artifacts/win-x64/. <dest>/` (exit 0) |
| Verification method | `ls <dest> | wc -l` = expected 253; `sha256sum` of the four recorded files compared to step 4; recursive comparison of sorted `relative-path + SHA-256` manifests for source vs copy |
| Verification result | **253 files** in the copy; all four hashes identical (`AppPilot.Helper.exe d0cf64eb…6328c`, `AppPilot.Helper.dll 2f6f2cb5…51c18`, `app-pilot-native-assets.json 1966ca75…5a3ec`, `app-pilot-build-metadata.json 19a33492…2bc24`); recursive manifests identical (`diff` exit 0), combined manifest SHA-256 `718d920028cb3e2322dd274ed68a9a2865695f812c242637d69de58e91cde8c1` |
| Restore-on-failure rule | If the native rebuild (P1 step 7) fails, this copy is restored over `agent/extensions/app-pilot/native/artifacts/win-x64` so the audited artifact is not lost, and the record is marked `BLOCKED` with the exact error. The old hashes are never presented as current after a failed rebuild. |

### Fresh JournalHost publish identity (`pre-rebuild`, external output)

P1 step 6. Built on 2026-12-22 into an **external** temp directory, never into
the package's shared artifact (`native/artifacts/win-x64` was not touched). The
output directory did not exist before the build
(`ls -d …/journalhost` reported it absent), so this is a fresh publish.

Prerequisite check: `"C:/Program Files/dotnet/dotnet.exe" --version` run from
`agent/extensions/app-pilot` (so `global.json` applies) printed `10.0.405`,
exactly the pinned SDK, exit 0.

Exact command as run (the script lives at
`agent/extensions/app-pilot/scripts/build-journal-host.mjs`, not at the repo
root, so it was invoked from the package directory):

```bash
cd agent/extensions/app-pilot
APP_PILOT_DOTNET_EXE="C:/Program Files/dotnet/dotnet.exe" \
  node scripts/build-journal-host.mjs --single-file \
  --output "C:/Users/Lenovo/AppData/Local/Temp/apppilot-p1-baseline/journalhost"
```

Script stdout (verbatim):

```json
{"ok":true,"executable":"C:\\Users\\Lenovo\\AppData\\Local\\Temp\\apppilot-p1-baseline\\journalhost\\bin\\AppPilot.JournalHost.exe","sha256":"d7f2e13b985f9f7a03a5c8688d583df9cd1990217263eeb0cde4d06cfaf684a4","sdk":"10.0.405","output":"C:\\Users\\Lenovo\\AppData\\Local\\Temp\\apppilot-p1-baseline\\journalhost"}
```

Exit status: `0`. The publish reported `AppPilot.JournalHost -> …\journalhost\bin\`.

| Item | Value |
| --- | --- |
| `executable` (printed) | `C:\Users\Lenovo\AppData\Local\Temp\apppilot-p1-baseline\journalhost\bin\AppPilot.JournalHost.exe` (`C:/Users/Lenovo/AppData/Local/Temp/apppilot-p1-baseline/journalhost/bin/AppPilot.JournalHost.exe`) |
| `sha256` (printed) | `d7f2e13b985f9f7a03a5c8688d583df9cd1990217263eeb0cde4d06cfaf684a4` |
| Independent re-check | `sha256sum` of the executable gives the same value `d7f2e13b985f9f7a03a5c8688d583df9cd1990217263eeb0cde4d06cfaf684a4` |
| SDK used | `10.0.405` (pinned; no SDK was downloaded) |
| Output directory | `C:/Users/Lenovo/AppData/Local/Temp/apppilot-p1-baseline/journalhost` |
| Single-file check | `bin/` contains exactly one file, `AppPilot.JournalHost.exe` (73,561,875 bytes) |
| Package artifact | `native/artifacts/win-x64` was neither read for the build nor written; the build script refuses that output path |

No source file was modified by this build; the script copies
`AppPilot.JournalHost.csproj`, `Program.cs` and `global.json` into the external
candidate directory.

### Post-rebuild native bundle identity (`post-rebuild`)

P1 step 7. Built on 2026-12-22 from the current working tree of this
worktree.

**Build input:** HEAD `c52d46c9498caf9ad6ea994139fe6223ea76b452` plus the
**5-file uncommitted delta** (117 insertions / 14 deletions) recorded in the
`## Source identity` and `## Working-tree delta` sections above. No source file
was modified for, or by, this build.

Exact command as run (from `agent/extensions/app-pilot`):

```bash
PATH="/c/Program Files/dotnet:$PATH" \
APP_PILOT_JOURNAL_HOST_EXE="C:/Users/Lenovo/AppData/Local/Temp/apppilot-p1-baseline/journalhost/bin/AppPilot.JournalHost.exe" \
  npm run build:native
```

stdout (verbatim):

```text
> @dieulc/app-pilot@0.3.0-beta.1 build:native
> node --experimental-strip-types scripts/build-native.mjs

  Determining projects to restore...
  All projects are up-to-date for restore.
  AppPilot.Helper -> C:\Users\Lenovo\Projects\pi-worktrees\app-pilot\agent\extensions\app-pilot\native\AppPilot.Helper\bin\Release\net10.0-windows\win-x64\AppPilot.Helper.dll
  AppPilot.Helper -> C:\Users\Lenovo\Projects\pi-worktrees\app-pilot\agent\extensions\app-pilot\native\artifacts\win-x64\
AppPilot self-contained helper and hashed runtime closure published to C:\Users\Lenovo\Projects\pi-worktrees\app-pilot\agent\extensions\app-pilot\native\artifacts\win-x64
```

**Exit status: `0`** (the `npm run build:native` invocation succeeded; the
artifact directory was cleared and republished by the script).

```text
$ ls native/artifacts/win-x64 | wc -l
254

$ sha256sum native/artifacts/win-x64/AppPilot.Helper.exe \
            native/artifacts/win-x64/AppPilot.Helper.dll \
            native/artifacts/win-x64/app-pilot-native-assets.json \
            native/artifacts/win-x64/app-pilot-build-metadata.json
d0cf64ebf74f763249257511121afe78a13d8d6361f00313626f63b609b6328c *native/artifacts/win-x64/AppPilot.Helper.exe
2f6f2cb5156ddb30cf6a9b06e9e235f148c03ecb3aa960c386c6bdddc3051c18 *native/artifacts/win-x64/AppPilot.Helper.dll
a4c6c28c80c26c5aff63be8b81cf98f385fd42f1f93e796414f8c1820c314c1a *native/artifacts/win-x64/app-pilot-native-assets.json
bfd5ba8c76bf1318a4f49f1fd6d4cf22d2bf1a33aede15880e7e805e2a665471 *native/artifacts/win-x64/app-pilot-build-metadata.json
```

| Item (`post-rebuild`) | Value | Pre-rebuild value |
| --- | --- | --- |
| `win-x64` directory file count | `254` | `253` |
| `AppPilot.Helper.exe` SHA-256 | `d0cf64ebf74f763249257511121afe78a13d8d6361f00313626f63b609b6328c` | same |
| `AppPilot.Helper.dll` SHA-256 | `2f6f2cb5156ddb30cf6a9b06e9e235f148c03ecb3aa960c386c6bdddc3051c18` | same |
| `app-pilot-native-assets.json` SHA-256 | `a4c6c28c80c26c5aff63be8b81cf98f385fd42f1f93e796414f8c1820c314c1a` | `1966ca75…5a3ec` |
| `app-pilot-build-metadata.json` SHA-256 | `bfd5ba8c76bf1318a4f49f1fd6d4cf22d2bf1a33aede15880e7e805e2a665471` | `19a33492…2bc24` |
| `AppPilot.JournalHost.exe` present? | **Yes** — 73,561,875 bytes, SHA-256 `d7f2e13b985f9f7a03a5c8688d583df9cd1990217263eeb0cde4d06cfaf684a4` (the fresh publish from step 6) | No |

### `validateNativeBundle` result (`post-rebuild`)

Same command as the pre-rebuild check:
`node --experimental-strip-types --input-type=module -e "..."` importing
`./native-assets.ts` and calling
`validateNativeBundle('native/artifacts/win-x64/AppPilot.Helper.exe')`.

```json
{
  "ok": true,
  "manifestDigest": "4a3b66b93fcf742b69e1d98683e72bad3c1376ea7bb659207864399dab8e1652",
  "journalHost": "AppPilot.JournalHost.exe",
  "files": 252,
  "capabilities": [
    "observe",
    "capture",
    "input",
    "cleanup"
  ]
}
```

- **Canonical `manifestDigest`:** `4a3b66b93fcf742b69e1d98683e72bad3c1376ea7bb659207864399dab8e1652`
  (the pre-rebuild bundle produced no digest; it failed with
  `NATIVE_ASSET_INVALID: native asset manifest journal host contract mismatch`).
- **`journalHost`:** `AppPilot.JournalHost.exe` (pre-rebuild manifest: `null`).
- **Manifest file count:** 252 (pre-rebuild: 251). The directory holds 254
  entries: the 252 manifest files plus `app-pilot-native-assets.json` and
  `app-pilot-build-metadata.json` themselves.
- **Capabilities:** `observe`, `capture`, `input`, `cleanup` (unchanged).
- **Observation:** `AppPilot.Helper.exe` and `AppPilot.Helper.dll` are
  byte-identical to the pre-rebuild bundle (same SHA-256 and the same
  `10:22:51` mtime, which is later than the `09:52:22` mtime of the modified
  `SemanticWorker.cs`, so MSBuild treated the intermediate output as up to
  date and republished it). The post-rebuild change is the addition of
  `AppPilot.JournalHost.exe` plus the regenerated manifest and build metadata.
  This is recorded as observed; it is not a claim that the C# delta was
  recompiled by this row.

## Offline baseline results

Each row records the exact command, the real result and the artifact state it
ran against (`pre-rebuild` or `post-rebuild`). Commands run from
`agent/extensions/app-pilot` unless noted.

| Step | Command | Artifact state | Exact result |
| --- | --- | --- | --- |
| 8 | `npm run typecheck` | `post-rebuild` | **exit status 0** — no diagnostics. Output: `> @dieulc/app-pilot@0.3.0-beta.1 typecheck` / `> tsc --noEmit -p tsconfig.json` |

### Step 9 · full unit suite (`post-rebuild`)

Command, from `agent/extensions/app-pilot`:

```bash
npm test
```

`npm test` → `npm run test:unit`; the `pretest:unit` hook
(`build-hosted-payload.mjs --check && build-protected-host.mjs --check`) passed
(`protected-host.cjs: 4019 bytes, 33 closure module(s) (check ok)`).
**Exit status 1** (the suite has failures). Duration `31294.3277` ms.

Exact summary block:

```text
ℹ tests 658
ℹ suites 0
ℹ pass 652
ℹ fail 3
ℹ cancelled 0
ℹ skipped 3
ℹ todo 0
ℹ duration_ms 31294.3277
```

Counts: 658 tests, 652 pass, 3 fail, 3 skipped, 0 cancelled, 0 todo.

#### Failures (all three, verbatim)

1. `tests/demo-flow.test.ts:173` — **a launch refusal is bounded and creates no process** (16980.0515 ms)

   ```text
   AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:
   + actual - expected

   + 'LAUNCH_CORROBORATION_FAILED'
   - 'LAUNCH_ENTRY_UNKNOWN'

       at TestContext.<anonymous> (file:///C:/Users/Lenovo/Projects/pi-worktrees/app-pilot/agent/extensions/app-pilot/tests/demo-flow.test.ts:187:12)
   ```

   **This is NOT one of the two documented environment-only failures** — it is
   recorded here as a finding, not baseline noise. No test or source was changed
   to investigate it.

2. `tests/provision-app-pilot-test.test.ts:255` — **the second run is an idempotent no-op that reuses one backup** (1635.9806 ms)

   ```text
   AssertionError [ERR_ASSERTION]: {
     "script": "provision-app-pilot-test",
     "version": 1,
     "result": "refused",
     "code": "ACL_FAILED",
     "message": "icacls C:\\Users\\Lenovo\\AppData\\Local\\Temp\\pi-app-pilot-provision-cAG2ZB\\deploy\\app-pilot\\hosted-payload.cjs failed (1337): *DESKTOP-LB81E3O\\Lenovo: The security ID structure is invalid."
   }

   provision-app-pilot-test: backup at C:\Users\Lenovo\AppData\Local\Temp\pi-app-pilot-provision-cAG2ZB\backup; rollback: node scripts/provision-app-pilot-test.mjs --target "C:\Users\Lenovo\AppData\Local\Temp\pi-app-pilot-provision-cAG2ZB\deploy" --rollback --backup-dir "C:\Users\Lenovo\AppData\Local\Temp\pi-app-pilot-provision-cAG2ZB\backup"

   5 !== 0

       at TestContext.<anonymous> (file:///C:/Users/Lenovo/Projects/pi-worktrees/app-pilot/agent/extensions/app-pilot/tests/provision-app-pilot-test.test.ts:268:10)
   ```

   This is one of the two documented environment-only failures: sandbox
   `icacls ... (1337)` in a temp deployment directory.

3. `tests/provision-app-pilot-test.test.ts:291` — **normal-profile backup restores extension copies and the exact settings fields** (4941.3393 ms)

   ```text
   AssertionError [ERR_ASSERTION]: {
     "script": "provision-app-pilot-test",
     "version": 1,
     "result": "refused",
     "code": "ACL_FAILED",
     "message": "icacls C:\\Users\\Lenovo\\AppData\\Local\\Temp\\pi-app-pilot-provision-C6txTi\\deploy\\app-pilot\\hosted-payload.cjs failed (1337): *DESKTOP-LB81E3O\\Lenovo: The security ID structure is invalid."
   }

   provision-app-pilot-test: backup at C:\Users\Lenovo\AppData\Local\Temp\pi-app-pilot-provision-C6txTi\backup; rollback: node scripts/provision-app-pilot-test.mjs --target "C:\Users\Lenovo\AppData\Local\Temp\pi-app-pilot-provision-C6txTi\deploy" --rollback --backup-dir "C:\Users\Lenovo\AppData\Local\Temp\pi-app-pilot-provision-C6txTi\backup"

   5 !== 0

       at TestContext.<anonymous> (file:///C:/Users/Lenovo/Projects/pi-worktrees/app-pilot/agent/extensions/app-pilot/tests/provision-app-pilot-test.test.ts:312:10)
   ```

   The second documented environment-only failure: same sandbox
   `icacls ... (1337)` cause.

#### Skips (3, with their runtime reasons)

| Test | File | Reason printed by the runner |
| --- | --- | --- |
| native lifecycle integration is skipped unless a real published executable is present | `tests/native-protocol.test.ts:381` | `APP_PILOT_HELPER_EXE not set; no built native executable available` |
| test profile provisions an ACL-protected deployment the real reader accepts | `tests/provision-app-pilot-test.test.ts:190` | `the legacy managed-child reader (workflow/app-pilot-child-selection.ts) is not part of this extraction` |
| an unlocked fixture deployment is refused as WRITABLE_DEPLOYMENT | `tests/provision-app-pilot-test.test.ts:434` | `the legacy managed-child reader (workflow/app-pilot-child-selection.ts) is not part of this extraction` |

No test or source file was modified by this row; the suite was run as-is.

### Step 10 · offline concurrent-use harness (`post-rebuild`)

Command, from `agent/extensions/app-pilot` (`scripts/test-concurrent-use.mjs`
confirmed present before running; Node `v24.22.2`):

```bash
node scripts/test-concurrent-use.mjs --offline
```

**Exit status: `0`.** The full stdout is pasted verbatim below; stderr was
empty. Summary block:

```text
ℹ tests 21
ℹ suites 0
ℹ pass 21
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 2383.1339
```

Full stdout (verbatim):

```text
✔ offline concurrency harness proves sustained B activity before/during/after the bounded A action with zero host desktop effects (18.253ms)
✔ negative controls are each rejected by the harness (7.4806ms)
✔ M3 descriptor binds route mode, persists intent before exclusion and refuses legacy EnableWindow mode (5.295ms)
✔ M3 watchdog request binds route mode, task/attempt/generation/route/environment and monotonic ttl; foreground mode refuses local backend (9.5708ms)
✔ M3 expiry synchronously fences the driver and blocks later dispatch; failed cleanup blocks automation until reconciled (2.0145ms)
✔ M3 late callbacks from lease A cannot release or fence a successor lease B (15.7907ms)
✔ M3 runtime stopAndDrain orders worker cancel before exclusion release and keeps the worker alive until release verification (14.8177ms)
✔ M3 uncertain runtime cleanup blocks subsequent automation until reconcileTargetReservation succeeds (1.7294ms)
✔ registered worker launch/observe/act/capture/stop flow uses only the isolated worker backend (42.8251ms)
✔ worker operation id reuse with a different payload conflicts instead of replaying the first receipt (8.2565ms)
✔ worker environment registry is closed, validates operator config and rejects malformed/unknown fields (5.9564ms)
✔ worker launch denied by the human creates no worker request and leaves no session (9.931ms)
✔ worker act transport loss is reported uncertain without replay and stop reports uncertain cleanup when release fails (13.9818ms)
✔ closed worker protocol rejects unknown commands, extra fields, wrong signatures and bad bindings (3.7994ms)
✔ real second-process transport proves request and settlement with zero host desktop effects (213.2686ms)
✔ loopback worker can never report isolation; pinned guest needs complete independent evidence and matching pin (1.3487ms)
✔ pinned guest operation settles through real second process, duplicate IDs return the existing receipt, and lost reply queries settlement without resend (20.7563ms)
✔ pinned configuration rejects unapproved endpoints, missing connect ports, self-declared isolation and lease expiry/stale stops (204.533ms)
✔ backend refuses simulated loopback operations while qualified route enforcement rejects unqualified worker routes (2.4657ms)
✔ cold pinned guest connector has configured identity and returns a typed unavailable result before connection (2.704ms)
✔ real native guest worker process authenticates over the pinned framed transport without touching the desktop (161.3122ms)
ℹ tests 21
ℹ suites 0
ℹ pass 21
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 2383.1339
```

No failures, no skips and no cancelled tests. Nothing was fixed or changed;
the harness was run as-is against the `post-rebuild` native artifact.

### Step 11 · package-closure check (`post-rebuild`)

Command, from the repo root `C:/Users/Lenovo/Projects/pi-worktrees/app-pilot`:

```bash
node scripts/check-package-closure.mjs --packages app-pilot
```

**Exit status: `0`.** Full stdout (verbatim); stderr was empty:

```text
Checking package closure for 1 package(s) under agent/extensions/

── app-pilot (@dieulc/app-pilot) — ok: 58 root module(s) / 114 packed file(s) / 76 test file(s) / 0 fixture(s)

1/1 package(s) closed
Package closure, test registration and fixtures are consistent.
```

Summary: 1/1 package closed; `app-pilot` reports 58 root module(s), 114 packed
file(s), 76 test file(s) and 0 fixture(s). No errors. Nothing was fixed or
changed; the check was run as-is against the `post-rebuild` native artifact.

### Step 12 · pack-only native distribution check (`post-rebuild`)

Command, from the repo root `C:/Users/Lenovo/Projects/pi-worktrees/app-pilot`
(run after the step 7 rebuild, so it ran against the `post-rebuild` bundle
described above):

```bash
node scripts/verify-packages.mjs --packages app-pilot --native-distribution --pack-only
```

**Exit status: `0`.** Full stdout (verbatim); stderr was empty:

```text
Verifying 1 package(s) under agent/extensions/

── app-pilot @ 0.3.0-beta.1 — ok (368 files packed)

1/1 package(s) passed
All publishable packages look good.
```

Summary: 1/1 package passed; `app-pilot @ 0.3.0-beta.1` packed 368 files and
passed the native-distribution gate. No error line exists because the check
succeeded. Nothing was fixed or changed; the check was run as-is against the
`post-rebuild` native artifact.

## Claim boundary

P1 step 13. Each row is resolved from the dated records under `docs/app-pilot/`
(and the source/tests they name), not from memory.

**Reading the table.** `allowed` means the claim, exactly as worded in the Claim
column, may be made today on the evidence named in the Evidence column.
`not allowed` means no dated record backs it, so it is explicitly unproven.
Implementation evidence (production code plus an automated test) is named even
where the live-support claim is not allowed; it never substitutes for a live
record. No row marked `allowed` establishes qualification, release readiness or
support beyond its stated scope.

| Claim | Allowed today | Evidence (production code / automated test / live record) | Not proven |
| --- | --- | --- | --- |
| product-roadmap M1 · independent use (operator keeps keyboard, pointer, foreground and clipboard during a real two-app run) | not allowed | Offline only: `docs/app-pilot/concurrent-use-evidence-2026-12-18.md` (offline overlap proof and rejected negative controls) and `docs/app-pilot/readiness-baseline-2026-12-22.md` (step 10: `node scripts/test-concurrent-use.mjs --offline`, 21/21 pass); production `agent/extensions/app-pilot/scripts/test-concurrent-use.mjs`, `agent/extensions/app-pilot/tests/concurrent-use.test.ts`. | A live two-app trial with a real operator in the other app, real target exclusion and real release. `docs/app-pilot/implementation-evidence-2026-12-19.md` records no live desktop trial. |
| product-roadmap M2 · first standalone journey (Notepad: consent, launch or attach, verified edit, report, release; existing target AND fresh launch) | not allowed | One live background write in `docs/app-pilot/notepad-session-audit-2026-12-22.md` (one token delivered and fully verified, clean release) plus the offline suite in `docs/app-pilot/implementation-evidence-2026-12-19.md`; `docs/app-pilot/roadmap.md` holds release. | The journey and its separate trials: fresh launch, keystroke-specific instruction, Stop/retry, normal activity in Pi, existing local Notepad with the same process/window/document, and an independent observer per trial. The audit also records launch uncertainty and a 60-second approval expiry with no input. |
| existing-window attach (select and authorize a running packaged Notepad window) | allowed | Live: `docs/app-pilot/notepad-session-audit-2026-12-22.md` (21 December `app_pilot_select_target` succeeded for PID 31732/HWND 2624988; 22 December selected packaged Notepad PID 8508/HWND 5178734 and authorization succeeded). Production `agent/extensions/app-pilot/index.ts` (`app_pilot_select_target`), `agent/extensions/app-pilot/target-identity.ts`; automated `agent/extensions/app-pilot/tests/target-identity.test.ts`. | Repeatability, other apps, classic Win32, multi-instance scope and ambiguous documents. Attach alone does not bind a document or prove the later action.
| cold launch (start a not-running app and bind the exact created window) | not allowed | `docs/app-pilot/notepad-session-audit-2026-12-22.md` records `LAUNCH_CREATE_UNCERTAIN` on both attempts and states that a second cold launch was not attempted. Production `agent/extensions/app-pilot/windows-launch.ts`, `agent/extensions/app-pilot/launch-flow.ts`; automated `agent/extensions/app-pilot/tests/launch-flow.test.ts`, `agent/extensions/app-pilot/tests/demo-flow.test.ts` (the launch-refusal test fails in this baseline with `LAUNCH_CORROBORATION_FAILED`). | A successful cold launch binding the exact process and window; packaged activation, an already-running background instance and multi-window handoff. |
| launch handoff (delegated launch hands the model to target selection with no second launch and no authority transfer) | not allowed | Handoff guidance exists in `agent/extensions/app-pilot/launch-flow.ts` and `agent/extensions/app-pilot/index.ts`; `docs/app-pilot/notepad-session-audit-2026-12-22.md` shows one launch followed by a target select and no second launch, but the launch returned `LAUNCH_CREATE_UNCERTAIN` and the record states process parentage is not established by the log. | A verified handoff: that the selected window belongs to the launched process, that no grant or stop right transfers, and a successful cold launch preceding it. |
| foreground takeover (real foreground keyboard/mouse on a Windows desktop with guardian and Stop) | not allowed | Implemented and automated-verified with a fake transport: `agent/extensions/app-pilot/tests/m4-foreground-takeover.test.ts`, `agent/extensions/app-pilot/foreground-lease.ts`, native input/guardian sources. `docs/app-pilot/local-app-capability-table.md` records awaiting live desktop verification; `docs/app-pilot/implementation-evidence-2026-12-19.md` records no live desktop trial. | Real Windows foreground input, physical-operator-input guardian takeover, crash/uncertain recovery and Stop during a live takeover. |
| Stop/retry (live stop mid-journey: immediate fencing, bounded release, independent state inspection, a new authorized attempt without a duplicate write) | not allowed | Automated only: `agent/extensions/app-pilot/tests/m6-reliability-recovery.test.ts`, native M6 policy tests and `docs/app-pilot/implementation-evidence-2026-12-19.md` (implemented and automated-verified offline). `docs/app-pilot/local-app-capability-table.md` records awaiting live crash/recovery verification. | A live stop/retry trial in any target app, including real held-input release and cleanup status (`clean`/`pending`/`uncertain`). |
| real vision provider (an actual image submitted to the active model/provider and answered) | not allowed | Automated with fixture PNGs and fake HTTPS: `agent/extensions/app-pilot/tests/m5-visual-observation.test.ts`, `agent/extensions/app-pilot/tests/guarded-vision-route.test.ts`, `agent/extensions/app-pilot/guarded-vision-route.ts`. `docs/app-pilot/local-app-capability-table.md` records awaiting real provider verification; `docs/app-pilot/implementation-evidence-2026-12-19.md` records no live provider vision request. | A real provider image submission and response, and live canvas/masking/DPI behavior. |
| isolated worker (independently verified interactive guest isolation) | not allowed | Protocol implemented and offline-passed: `docs/app-pilot/concurrent-use-evidence-2026-12-18.md` (a loopback worker cannot report isolation; pinned-guest evidence gate tests), `agent/extensions/app-pilot/worker-transport.ts`, `agent/extensions/app-pilot/isolated-backend.ts`, `agent/extensions/app-pilot/tests/worker-transport.test.ts`; step 10 of this baseline includes a real second-process/native guest transport that does not touch the desktop. | Actual isolation evidence from an operator-provisioned interactive guest (independent evidence, pinned identity/package digest, disposable data) and a live guest trial. |
| Director User | not allowed | `docs/app-pilot/roadmap.md` and `docs/app-pilot/local-app-capability-table.md` both record it as not implemented (separate approved design required); no Director User production code exists in this tree. | Everything: the role, the simulated-feedback loop and a real journey. Explicitly unproven. |
| background-UIA write (literal text into a confirmed-empty editor of the live packaged Notepad window) | allowed | Live record: `docs/app-pilot/notepad-session-audit-2026-12-22.md` (the second request delivered the 20-character token through background UIA, the complete value was verified and released, and independent UIA read-back plus SHA-256 `2b050be48ccebbd785a138650b50434a5bb81f966fa45420ae9704dd6ee8a966` matched). Production `agent/extensions/app-pilot/index.ts` semantic path, `agent/extensions/app-pilot/local-uia-backend.ts`, `agent/extensions/app-pilot/native/AppPilot.Helper/SemanticWorker.cs`; automated `agent/extensions/app-pilot/tests/m2-semantic-actions.test.ts`, `agent/extensions/app-pilot/tests/local-semantic-native.test.mjs`. | Repeatability beyond one run, other apps and providers, operator activity in another app during the write, an independent unsaved-state indicator (`documentUnsaved` is inferred), and keystroke fidelity. |
| keystroke-specific typing (real target-addressed keyboard events, distinct from a semantic value set) | not allowed | `docs/app-pilot/local-app-capability-table.md` records `TARGET_ADDRESSED_KEYBOARD_FACILITY_MISSING`; `docs/app-pilot/concurrent-use-evidence-2026-12-18.md` records it as explicitly unsupported; `agent/extensions/app-pilot/local-notepad-proof.ts` refuses keyboard semantics (`agent/extensions/app-pilot/tests/local-notepad-proof.test.ts`). Foreground `type`/`chord` are a different path (`agent/extensions/app-pilot/foreground-lease.ts`, `agent/extensions/app-pilot/tests/m4-foreground-takeover.test.ts`) with no live trial. | A target-addressed keyboard event facility with an independent event witness, and a live keystroke trial. |
| concurrent operator activity (a real operator types or holds modifiers while AppPilot acts on its target) | not allowed | Offline overlap proof only: `docs/app-pilot/concurrent-use-evidence-2026-12-18.md` and `node scripts/test-concurrent-use.mjs --offline` (21/21 in `docs/app-pilot/readiness-baseline-2026-12-22.md`). `docs/app-pilot/real-session-testing-2026-12-19.md` supplies the human trial prompts, not results. | A live two-app trial with real operator input during a real action, and real target exclusion. |
| "Notepad supported/qualified" | not allowed | `docs/app-pilot/roadmap.md` holds release and states the Notepad journey is unqualified; `docs/app-pilot/local-app-capability-table.md` lists stock Notepad (packaged and classic Win32) as unqualified/live-not-run; `docs/app-pilot/whitepaper.md` states that today even the Notepad journey is unqualified; `docs/app-pilot/notepad-session-audit-2026-12-22.md` records one successful background write but also launch uncertainty and an expired approval. | Qualification: all five manifest operation/semantics pairs live on the installed build, existing and fresh target, operator active elsewhere, independent unsaved-state and other-app-unaffected checks. One live write is not qualification. |

## Contradictions to resolve in P6

P1 step 14. Cross-checked on 2026-12-22 by searching `agent/extensions/app-pilot/README.md`,
`docs/app-pilot/roadmap.md`, `docs/app-pilot/local-app-capability-table.md` and
`docs/app-pilot/whitepaper.md` (case-insensitive
`supported|qualified|works|zero setup|implemented|ready|NOT RUN|hold`) against the
`## Claim boundary` table above. Only contradictions are listed; **no product claim or
source file was rewritten**. Resolution owner for every item below: **P6**.

### Recorded contradictions (3)

| # | file:line | Short exact quote | Conflicting claim-table row | Why it conflicts |
| --- | --- | --- | --- | --- |
| C1 | `agent/extensions/app-pilot/README.md:7` | "On Windows x64 the installed extension works in a normal Pi Terminal profile with **zero setup**:" | `product-roadmap M2 · first standalone journey` (not allowed) | "works" asserts live function, while the record has only offline/automated evidence and `docs/app-pilot/roadmap.md:8` states "**Hold release.** … It has no accepted model-driven Notepad result or demonstrated independent input path." The zero-setup *configuration* posture is separately automated-verified (`docs/app-pilot/local-app-capability-table.md:13`); the README itself records "Live desktop: **Not run.**" at `README.md:77`. |
| C2 | `agent/extensions/app-pilot/README.md:11` | "The operator can keep typing and working in other apps." | `concurrent operator activity` (not allowed); also `product-roadmap M1 · independent use` (not allowed) | The only concurrent-use evidence is the offline overlap harness (`node scripts/test-concurrent-use.mjs --offline`, 21/21 above) plus injected/fake transports. No live two-app trial with a real operator exists, and `roadmap.md:8` says there is no demonstrated independent input path. |
| C3 | `agent/extensions/app-pilot/README.md:52` | "`type` supports newline/tab and stays verified-only; `ctrl+n` is supported." | `keystroke-specific typing` (not allowed); also `foreground takeover` (not allowed) | Target-addressed keyboard typing is unavailable (`TARGET_ADDRESSED_KEYBOARD_FACILITY_MISSING`, `local-app-capability-table.md:61`), and the foreground `type`/`chord` path has only fake-transport automated evidence (`local-app-capability-table.md:20`) with no live trial. "supported" is stronger than "implemented and grantable". |

### Checked candidates not recorded as contradictions

- **README packaged Notepad/Paint path vs live matrix NOT RUN** (`README.md:54`, `README.md:542`, `README.md:545`) — not a contradiction: the same bullet says "The live Windows 11 Notepad/Paint matrix is **NOT RUN** (operator consent required)", line 545 repeats "**Live Notepad/VS Code/Paint matrix: NOT RUN**", and `local-app-capability-table.md:48-49,66` plus `whitepaper.md:12` mark Notepad unqualified. `README.md:542`'s "classic Win32 and packaged/AUMID entries are both supported" describes launch-catalog entry types, not app qualification. P6 may still want to scope the word "supported".
- **Capability-table "Implemented + automated-verified" vs implied live support** (`local-app-capability-table.md:13-25`) — not a contradiction: line 9 defines the label as "**not** a live desktop pass", and each affected row says "awaiting live … verification". This matches the claim table's `not allowed` rows.
- **Capability-table `state: "qualified"`** (`local-app-capability-table.md:95` and the five entries at `:120-124`) — not a contradiction: these are the required *future* manifest template fields ("for a Notepad live-trial qualification", "Template (replace only …)"), while `:48-49,66` say stock Notepad is unqualified and live-not-run.
- **implementation-evidence JournalHost hash vs the pre-rebuild bundle** (`docs/app-pilot/implementation-evidence-2026-12-19.md:23`, `:26`; also `roadmap.md:120`, `local-app-capability-table.md:26`) — not a claim-table contradiction, but an artifact-identity discrepancy for P6: the 19 December evidence documents "252 files, helper + JournalHost" with JournalHost SHA-256 `d7f2e13b…`, whereas the pre-rebuild bundle recorded above had `"journalHost": null`, no `AppPilot.JournalHost.exe`, 251 manifest files and `NATIVE_ASSET_INVALID: native asset manifest journal host contract mismatch`. The P1 fresh publish reproduced the documented JournalHost hash exactly (`d7f2e13b985f9f7a03a5c8688d583df9cd1990217263eeb0cde4d06cfaf684a4`), and the post-rebuild bundle now contains it, so the *hash* is not contradicted; the *bundle identity* is (post-rebuild manifest digest `4a3b66b9…` ≠ documented `a90aa370…`, and helper hashes differ). `roadmap.md:95` says later builds must earn their own results; P6 should decide which dated artifact identity the claim boundary cites. Nearest rows: `background-UIA write` (allowed live record) and `Stop/retry` (journal durability).
- **Audit's single successful write vs any Notepad support statement** (`docs/app-pilot/notepad-session-audit-2026-12-22.md`) — not a contradiction: none of the four documents claims Notepad support; they say unqualified / NOT RUN. The audit records one verified background write but also `LAUNCH_CREATE_UNCERTAIN` on both launch attempts, an expired 60-second approval and "A second cold launch was not attempted." This is consistent with `background-UIA write` allowed (one live record) and `Notepad supported/qualified` not allowed.
- **Whitepaper promise/constraint sentences** (`whitepaper.md:8`, `:35`) — not contradictions: they state the product promise and the required concurrent-use contract, not current status; `whitepaper.md:12` says "Today even the Notepad journey is unqualified."
- **Roadmap zero-setup milestone table "Implemented" rows** (`roadmap.md:114-120`) — not contradictions: each row's live column says awaiting live verification or "**Release/claim still held**", and `roadmap.md:8` holds release.
- **Capability-table "Distributed native artifacts … not rebuilt in this pass"** (`local-app-capability-table.md:65`) — stale after the P1 post-rebuild bundle above (no claim-table row); P6 should refresh it when reconciling the artifact identity.

## Environment

P1 step 15. Captured on 2026-12-22 in this worktree from real command output;
every value below is pasted from a command run in this session.

```text
$ cmd /c ver
Microsoft Windows [Version 10.0.26300.10253]

$ uname -a
MINGW64_NT-10.0-26300 DESKTOP-LB81E3O 3.6.7-fb42d713.x86_64 2026-03-29 11:44 UTC x86_64 Msys

$ node --version
v24.22.2

$ npm --version
11.19.1

$ git --version
git version 2.54.0.windows.1

$ cd agent/extensions/app-pilot && "C:/Program Files/dotnet/dotnet.exe" --version
10.0.405
```

| Item | Recorded value |
| --- | --- |
| OS | Windows, `Microsoft Windows [Version 10.0.26300.10253]` (Windows build `26300.10253`; shell is MSYS/MINGW64 per `uname`) |
| Node | `v24.22.2` |
| npm | `11.19.1` |
| .NET SDK | `10.0.405` — exactly the pin in `agent/extensions/app-pilot/global.json` (`"version": "10.0.405"`, `"rollForward": "disable"`, `"allowPrerelease": false`); `dotnet --list-sdks` shows only `10.0.405 [C:\Program Files\dotnet\sdk]`. `dotnet` is also on `PATH` and reports the same version. |
| git | `git version 2.54.0.windows.1` |

### Absolute temp directories used (steps 5–6)

Both are outside the repository, under
`C:/Users/Lenovo/AppData/Local/Temp/apppilot-p1-baseline/`, and both were
confirmed present on 2026-12-22 (`ls -d` printed both paths):

| Purpose | Absolute path | Observed content |
| --- | --- | --- |
| Preserved pre-rebuild bundle (step 5) | `C:/Users/Lenovo/AppData/Local/Temp/apppilot-p1-baseline/win-x64` (`C:\Users\Lenovo\AppData\Local\Temp\apppilot-p1-baseline\win-x64`) | `253` files (matches the pre-rebuild count recorded above) |
| Fresh JournalHost publish (step 6) | `C:/Users/Lenovo/AppData/Local/Temp/apppilot-p1-baseline/journalhost` (`C:\Users\Lenovo\AppData\Local\Temp\apppilot-p1-baseline\journalhost`) | `bin/` contains exactly one file, `AppPilot.JournalHost.exe` |

No package or tool version was installed, upgraded or pinned by this row; the
values above are simply what is present.

## Acceptance self-check

P1 step 16. Filled on 2026-12-22 from the actual output recorded in this record
and re-checked in this row. Each criterion names its real evidence; none is
marked satisfied from intent. There is no `BLOCKED` item.

| # | Acceptance criterion | Result | Real evidence |
| --- | --- | --- | --- |
| 1 | The record contains the exact HEAD, branch, dirty-file list, diff fingerprint and native artifact identity (digest, explicit validation error, or `BLOCKED` reason). | **met** | `## Source identity`: HEAD `c52d46c9498caf9ad6ea994139fe6223ea76b452` (re-derived this row with `git rev-parse HEAD`; matches the plan-time value), branch `feature/app-pilot`, the exact `git status --porcelain` list, and fingerprint `412fd459fdba9c87e0da34e0ece912a48805a2adc7102634942b0b6ff7343ab0`. `## Native artifact identity`: the pre-rebuild bundle has the explicit error `NATIVE_ASSET_INVALID: native asset manifest journal host contract mismatch` (no digest exists for it), and the post-rebuild bundle has canonical `manifestDigest 4a3b66b93fcf742b69e1d98683e72bad3c1376ea7bb659207864399dab8e1652` with `journalHost: AppPilot.JournalHost.exe`. No item is `BLOCKED`. |
| 2 | It contains real command output summaries, not remembered test counts. | **met** | `## Offline baseline results` records the commands as run against the `post-rebuild` artifact: `npm run typecheck` exit 0; `npm test` 658 tests / 652 pass / **3 fail** / 3 skipped / 0 cancelled (the failures are named verbatim: the `demo-flow.test.ts:173` launch-refusal finding `LAUNCH_CORROBORATION_FAILED` vs `LAUNCH_ENTRY_UNKNOWN`, and the two documented sandbox `icacls … (1337)` provision cases; the three skip reasons are listed); `node scripts/test-concurrent-use.mjs --offline` 21/21 pass exit 0; `node scripts/check-package-closure.mjs --packages app-pilot` 1/1 package closed (58 root modules / 114 packed files / 76 test files); `node scripts/verify-packages.mjs --packages app-pilot --native-distribution --pack-only` 1/1 passed (368 files packed). Every count is pasted from the command's own summary, not recalled. |
| 3 | Every "supported/qualified/implemented" statement maps to production code, an automated test, live evidence, or `explicitly unproven`. | **met** | `## Claim boundary` has 14 claim rows: **2 allowed** (`existing-window attach`, `background-UIA write`, each naming its live record plus production/test evidence) and **12 not allowed** (each naming what is not proven; `Director User` is explicitly unproven with no production code). A grep of this record for `supported\|qualified\|implemented` returned 16 occurrences: all are inside a `not allowed` row's evidence, a captured test name (`qualified route enforcement`), or a quoted source line in `## Contradictions to resolve in P6` — none is an unmapped support claim. |
| 4 | No source file is changed by this milestone; `git diff --check` is clean. | **met** | `git status --porcelain` lists exactly the original five modified tracked files (all under `agent/extensions/app-pilot/`) plus the new untracked record; `git diff --numstat` still sums to **+117/-14** and `git diff \| sha256sum` is still `412fd459…3ab0`. `git diff --check` prints nothing and exits 0. The ignored native build output is excluded and no source path is new. |
| 5 | No credentials, session content, tokens or raw window text appear in the record. | **met** | A case-insensitive grep for `api key`, `secret`, `bearer`, `authorization:`, `password`, `token=…`, `sk-…`, `ghp_…`, `xox?-…` returned **no match**. The word "token" appears only twice, both describing the audit's 20-character token without printing it. The record quotes paths, counts, hashes, PIDs/HWNDs and short source quotes; no raw window text, session content or credential is pasted. |
| 6 | The pre-rebuild bundle identity is recorded before the rebuild clears it, and the rebuild input is labelled with the HEAD and delta recorded at run time. | **met** | The `pre-rebuild` block (`## Native artifact identity`) appears before the `post-rebuild` block, and the preserved copy is still verifiable: this row re-checked `C:/Users/Lenovo/AppData/Local/Temp/apppilot-p1-baseline/win-x64` and found **253 files** with the four recorded hashes unchanged (`AppPilot.Helper.exe d0cf64eb…6328c`, `AppPilot.Helper.dll 2f6f2cb5…51c18`, `app-pilot-native-assets.json 1966ca75…5a3ec`, `app-pilot-build-metadata.json 19a33492…2bc24`). The rebuild section labels its input "HEAD `c52d46c9498caf9ad6ea994139fe6223ea76b452` plus the **5-file uncommitted delta** (117 insertions / 14 deletions)" read from this run, not the plan-time constants. |

Final checks (P1 step 16), run from the repo root on 2026-12-22 after the
self-check above was written:

```text
$ git status --porcelain
 M agent/extensions/app-pilot/contracts.ts
 M agent/extensions/app-pilot/index.ts
 M agent/extensions/app-pilot/native/AppPilot.Helper/SemanticWorker.cs
 M agent/extensions/app-pilot/standalone-task.ts
 M agent/extensions/app-pilot/tests/m2-semantic-actions.test.ts
?? docs/app-pilot/readiness-baseline-2026-12-22.md

$ git diff --check
(no output; exit status 0)

$ grep -n "^## " docs/app-pilot/readiness-baseline-2026-12-22.md
22:## Source identity
69:## Working-tree delta
102:## Native artifact identity
318:## Offline baseline results
535:## Claim boundary
565:## Contradictions to resolve in P6
593:## Environment
640:## Acceptance self-check
```

- **Only new project path:** `docs/app-pilot/readiness-baseline-2026-12-22.md`.
  No other untracked or staged path exists; the rebuilt
  `agent/extensions/app-pilot/native/artifacts/` output is git-ignored and
  therefore excluded from the status above.
- **No source file changed:** the tracked delta is still exactly the original
  five files, `+117/-14`, fingerprint
  `412fd459fdba9c87e0da34e0ece912a48805a2adc7102634942b0b6ff7343ab0`. Nothing
  was committed, pushed, reset, stashed, checked out or restored.
