# P6 verification record — actual build/native identity — 2026-12-28

## Final row-11 regression result

**Final result: the required identity refresh and all non-suite checks passed. The extension suite exited 1 with exactly the two documented sandbox `icacls ... (1337)` failures.** The final extension totals are **679 tests / 674 pass / 2 fail / 3 skipped / 0 cancelled / 0 todo**. There is no additional P5 or identity failure. The offline harness passed **21/21**, the root suite passed **243/243**, both package gates passed, P5 dry-run/validate/render exited 0, and both diff checks exited 0.

No live trial was run. This is identity and offline regression evidence only; it does not change the release **HOLD** or qualify a live Notepad journey.

Extension commands ran from `agent/extensions/app-pilot`; root commands ran from the repository root.

| Command | Exit | Actual final result |
| --- | ---: | --- |
| `npm run typecheck` | 0 | TypeScript completed with no diagnostics. |
| `npm test` (extension) | 1 | **679 tests / 674 pass / 2 fail / 3 skipped / 0 cancelled / 0 todo**; only the two documented sandbox ACL failures below. |
| `npm run test:concurrent-use:offline` | 0 | **21 tests / 21 pass / 0 fail / 0 skipped.** |
| `node --experimental-strip-types scripts/app-pilot-m2-trial-packet.mjs --dry-run --json` | 0 | Inert dry-run; `performedDesktopAccess: false`, `helperSpawned: false`, `injection: "none"`; measured source closure `d548f1ef…`. |
| `node --experimental-strip-types scripts/app-pilot-m2-trial-packet.mjs --validate ../../../docs/app-pilot/m2-trial-packet-sample-2026-12-28.json --consent-disposable --json` | 0 | `valid: true`, `verdict: "not-run"`; prepared identity matched the sample. |
| `node --experimental-strip-types scripts/app-pilot-m2-trial-packet.mjs --render ../../../docs/app-pilot/m2-trial-packet-sample-2026-12-28.json --consent-disposable` | 0 | Rendered `SYNTHETIC SAMPLE — NOT A LIVE PASS` and `Verdict: not-run`; sample bytes unchanged. |
| `npm test` (root) | 0 | **243 tests / 243 pass / 0 fail / 0 skipped.** |
| `node scripts/check-package-closure.mjs --packages app-pilot` | 0 | **1/1 package closed.** |
| `node scripts/verify-packages.mjs --packages app-pilot --native-distribution --pack-only` | 0 | **1/1 package passed; 370 files packed.** |
| `git diff --check` | 0 | No whitespace errors; three LF-to-CRLF notices. |
| `git diff --cached --check` | 0 | No output. |
| `git status --short` | 0 | **35 unique porcelain entries**; exact output below. |

## Typecheck — exact output

```text
> @dieulc/app-pilot@0.3.0-beta.1 typecheck
> tsc --noEmit -p tsconfig.json
```

Exit result: **0**.

## Extension suite — actual final totals and every failure

```text
ℹ tests 679
ℹ suites 0
ℹ pass 674
ℹ fail 2
ℹ cancelled 0
ℹ skipped 3
ℹ todo 0
ℹ duration_ms 44776.4258
```

Exit result: **1**. The P5 tests, including `committed sample matches default identity and remains byte-identical through validate and render`, passed. The complete failing-test set was exactly:

1. `tests\provision-app-pilot-test.test.ts:255:1` — `the second run is an idempotent no-op that reuses one backup`:

```text
AssertionError [ERR_ASSERTION]: {
  "script": "provision-app-pilot-test",
  "version": 1,
  "result": "refused",
  "code": "ACL_FAILED",
  "message": "icacls C:\\Users\\Lenovo\\AppData\\Local\\Temp\\pi-app-pilot-provision-T2gnnH\\deploy\\app-pilot\\hosted-payload.cjs failed (1337): *DESKTOP-LB81E3O\\Lenovo: The security ID structure is invalid."
}

5 !== 0
```

2. `tests\provision-app-pilot-test.test.ts:291:1` — `normal-profile backup restores extension copies and the exact settings fields`:

```text
AssertionError [ERR_ASSERTION]: {
  "script": "provision-app-pilot-test",
  "version": 1,
  "result": "refused",
  "code": "ACL_FAILED",
  "message": "icacls C:\\Users\\Lenovo\\AppData\\Local\\Temp\\pi-app-pilot-provision-hOIFfU\\deploy\\app-pilot\\hosted-payload.cjs failed (1337): *DESKTOP-LB81E3O\\Lenovo: The security ID structure is invalid."
}

5 !== 0
```

These are the two documented sandbox `icacls ... (1337)` failures. **No other test failed.**

## Offline harness — actual final totals

```text
ℹ tests 21
ℹ suites 0
ℹ pass 21
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 2699.989
```

Exit result: **0 — 21/21 passed**.

## P5 dry-run — actual final scope and measured identity

From `agent/extensions/app-pilot`, `node --experimental-strip-types scripts/app-pilot-m2-trial-packet.mjs --dry-run --json` exited **0**. Its safety and `preparedIdentity` output was:

```json
{
  "mode": "dry-run",
  "performedDesktopAccess": false,
  "helperSpawned": false,
  "injection": "none",
  "packageVersion": "0.3.0-beta.1",
  "preparedIdentity": {
    "packageVersion": "0.3.0-beta.1",
    "source": {
      "head": "c52d46c9498caf9ad6ea994139fe6223ea76b452",
      "sourceClosureSha256": "d548f1ef20c31bbf1bb4b42b4abfaf8d80bd8a207c3fcfac8adb4c818929d172"
    },
    "nativeArtifact": {
      "helperExePath": "native/artifacts/win-x64/AppPilot.Helper.exe",
      "helperExeSha256": "d0cf64ebf74f763249257511121afe78a13d8d6361f00313626f63b609b6328c",
      "helperDllSha256": "b1ce6b03b90af134bfb3de47cdd1c8142bafed87ea1a6a3d9ad47298438f2765",
      "nativeAssetsSha256": "00cf73d88c58ade6710b166d62b48b0bcfac4673aea2c23ceec463d78ad2799b",
      "buildMetadataSha256": "03d0a96672f13203163ea6aa6a950e6ee778e919876e00131a075cd2c9a7fc62",
      "manifestDigest": "32b07bbaf836b994484ee08617ac65185281c9e22bb95a3c93e378fa2f451ba6",
      "manifestSchema": 3,
      "sdk": "10.0.405",
      "journalHost": "AppPilot.JournalHost.exe",
      "manifestFileCount": 252
    }
  }
}
```

The command also emitted the six canonical checklist rows and the empty `not-run` record. It performed no desktop access, helper spawn, or injection.

### Current measured identity and baseline comparison

| Identity field | Freshly measured | Roadmap comparison baseline | Result |
| --- | --- | --- | --- |
| HEAD | `c52d46c9498caf9ad6ea994139fe6223ea76b452` | Not supplied | Recorded |
| Package version | `0.3.0-beta.1` | Not supplied | Recorded |
| Source-closure SHA-256 | `d548f1ef20c31bbf1bb4b42b4abfaf8d80bd8a207c3fcfac8adb4c818929d172` | Not supplied | Refreshed P5 snapshots match |
| Helper executable path | `native/artifacts/win-x64/AppPilot.Helper.exe` | Not supplied | Recorded |
| Helper EXE SHA-256 | `d0cf64ebf74f763249257511121afe78a13d8d6361f00313626f63b609b6328c` | `d0cf64eb…` | Match |
| Helper DLL SHA-256 | `b1ce6b03b90af134bfb3de47cdd1c8142bafed87ea1a6a3d9ad47298438f2765` | `b1ce6b03…` | Match |
| Native-assets JSON SHA-256 | `00cf73d88c58ade6710b166d62b48b0bcfac4673aea2c23ceec463d78ad2799b` | `00cf73d8…` | Match |
| Build-metadata JSON SHA-256 | `03d0a96672f13203163ea6aa6a950e6ee778e919876e00131a075cd2c9a7fc62` | `03d0a966…` | Match |
| Canonical manifest digest | `32b07bbaf836b994484ee08617ac65185281c9e22bb95a3c93e378fa2f451ba6` | `32b07bba…` | Match |
| Manifest schema | `3` | `3` | Match |
| SDK | `10.0.405` | `10.0.405` | Match |
| Journal host | `AppPilot.JournalHost.exe` | `AppPilot.JournalHost.exe` | Match |
| Manifest file count | `252` | `252` | Match |

`sourceClosureSha256` is the deterministic SHA-256 over sorted POSIX relative paths and raw-file hashes for `package.json`, `package-lock.json` when present, and the declared `files[]` closure excluding `native/artifacts`; it is not a revision-diff hash. The refreshed sample, checklist, claim ledger, and release decision all carry the current measured `d548f1ef20c31bbf1bb4b42b4abfaf8d80bd8a207c3fcfac8adb4c818929d172` value. The earlier `303b3228…` and `7e2406d2…` values are labeled historical/preparation-time values only, not current measurements.

## P5 validate and render — actual final output and byte stability

The validate command exited **0** and returned:

```json
{
  "valid": true,
  "trialId": "synthetic-sample-not-run-2026-12-28",
  "verdict": "not-run",
  "preparedIdentity": {
    "packageVersion": "0.3.0-beta.1",
    "source": {
      "head": "c52d46c9498caf9ad6ea994139fe6223ea76b452",
      "sourceClosureSha256": "d548f1ef20c31bbf1bb4b42b4abfaf8d80bd8a207c3fcfac8adb4c818929d172"
    },
    "nativeArtifact": {
      "helperExePath": "native/artifacts/win-x64/AppPilot.Helper.exe",
      "helperExeSha256": "d0cf64ebf74f763249257511121afe78a13d8d6361f00313626f63b609b6328c",
      "helperDllSha256": "b1ce6b03b90af134bfb3de47cdd1c8142bafed87ea1a6a3d9ad47298438f2765",
      "nativeAssetsSha256": "00cf73d88c58ade6710b166d62b48b0bcfac4673aea2c23ceec463d78ad2799b",
      "buildMetadataSha256": "03d0a96672f13203163ea6aa6a950e6ee778e919876e00131a075cd2c9a7fc62",
      "manifestDigest": "32b07bbaf836b994484ee08617ac65185281c9e22bb95a3c93e378fa2f451ba6",
      "manifestSchema": 3,
      "sdk": "10.0.405",
      "journalHost": "AppPilot.JournalHost.exe",
      "manifestFileCount": 252
    }
  }
}
validate_exit=0
sample_sha256_before=ef8d21123bc66829d92b7d057c69641cce5c15307f08a59c7207a7e413e4d3ef
sample_sha256_after=ef8d21123bc66829d92b7d057c69641cce5c15307f08a59c7207a7e413e4d3ef
byte_stable=true
```

The render command exited **0**. Its actual principal output was:

```text
**SYNTHETIC SAMPLE — NOT A LIVE PASS**

# AppPilot M2 trial record

- Trial ID: synthetic-sample-not-run-2026-12-28
- Kind: existing-window
- Date: 2026-12-28
- Verdict: not-run

{
  "recordKind": "synthetic-sample",
  "synthetic": true,
  "redacted": true,
  "verdict": "not-run",
  "independentReadback": null,
  "receipts": [],
  "claims": []
}
render_exit=0
sample_sha256_before=ef8d21123bc66829d92b7d057c69641cce5c15307f08a59c7207a7e413e4d3ef
sample_sha256_after=ef8d21123bc66829d92b7d057c69641cce5c15307f08a59c7207a7e413e4d3ef
byte_stable=true
```

The render also emitted the build/native/target/document/prompt/operator/cleanup sections. The sample remains `recordKind: "synthetic-sample"`, `synthetic: true`, `redacted: true`, `verdict: "not-run"`, with empty receipts/claims and `independentReadback: null`. Validate and render did not rewrite it.

## Root suite — actual final totals

```text
ℹ tests 243
ℹ suites 0
ℹ pass 243
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 1165.423
```

Exit result: **0 — 243/243 passed**.

## Package gates — actual final output

### `node scripts/check-package-closure.mjs --packages app-pilot`

Exit result: **0 — PASS**.

```text
Checking package closure for 1 package(s) under agent/extensions/

── app-pilot (@dieulc/app-pilot) — ok: 58 root module(s) / 116 packed file(s) / 78 test file(s) / 0 fixture(s)
     · tests/concurrent-use-native.test.mjs is registered by the repo-root test suite, not the package suite

1/1 package(s) closed
Package closure, test registration and fixtures are consistent.
```

### `node scripts/verify-packages.mjs --packages app-pilot --native-distribution --pack-only`

Exit result: **0 — PASS**.

```text
Verifying 1 package(s) under agent/extensions/

── app-pilot @ 0.3.0-beta.1 — ok (370 files packed)

1/1 package(s) passed
All publishable packages look good.
```

The second gate used `--pack-only`; no publish occurred. The root opt-in registration remains `test:app-pilot-native-registration`, with value `node --experimental-strip-types --test agent/extensions/app-pilot/tests/concurrent-use-native.test.mjs`; the default root `npm test` command was not changed by this row, and the registered native test was not run.

## Offline changed-document link audit — actual final result

An inline Node.js audit used only local filesystem existence and local Markdown heading-slug checks; it used no network access or new dependency. It covered the app-pilot README and the seven P6/P5 changed documents. After the identity edits, it exited **0** and printed:

```json
{
  "documents": 8,
  "occurrences": 181,
  "uniquePairs": 98,
  "resolved": 98,
  "broken": 0
}
```

## Diff checks — actual final output

`git diff --check` exited **0**. Git printed the following LF-to-CRLF notices; there were no whitespace errors:

```text
warning: in the working copy of 'docs/app-pilot/local-app-capability-table.md', LF will be replaced by CRLF the next time Git touches it
warning: in the working copy of 'docs/app-pilot/roadmap.md', LF will be replaced by CRLF the next time Git touches it
warning: in the working copy of 'docs/app-pilot/whitepaper.md', LF will be replaced by CRLF the next time Git touches it
```

`git diff --cached --check` exited **0** with no output.

## Final status output

`git status --short` exited **0** with these **35 unique porcelain entries**. The `MM package.json` entry is one unique path, not two:

```text
MM agent/extensions/app-pilot/README.md
M  agent/extensions/app-pilot/contracts.ts
M  agent/extensions/app-pilot/index.ts
M  agent/extensions/app-pilot/launch-flow.ts
M  agent/extensions/app-pilot/native/AppPilot.Helper/SemanticWorker.cs
M  agent/extensions/app-pilot/native/Concurrency.Tests/Program.cs
M  agent/extensions/app-pilot/native/Fixture.App/Program.cs
M  agent/extensions/app-pilot/native/Observation.Tests/Program.cs
MM agent/extensions/app-pilot/package.json
A  agent/extensions/app-pilot/scripts/test-concurrent-use-native.mjs
M  agent/extensions/app-pilot/standalone-task.ts
A  agent/extensions/app-pilot/tests/concurrent-use-native.test.mjs
M  agent/extensions/app-pilot/tests/connected-workflow.test.ts
M  agent/extensions/app-pilot/tests/demo-flow.test.ts
M  agent/extensions/app-pilot/tests/launch-flow.test.ts
M  agent/extensions/app-pilot/tests/m2-semantic-actions.test.ts
 M agent/extensions/app-pilot/tests/package.test.ts
M  agent/extensions/app-pilot/tests/standalone-surfaces.test.ts
M  agent/extensions/app-pilot/windows-launch.ts
 M docs/app-pilot/local-app-capability-table.md
A  docs/app-pilot/p2-click-routing-evidence-2026-12-22.md
A  docs/app-pilot/p3-launch-attach-evidence-2026-12-22.md
A  docs/app-pilot/p4-concurrent-use-evidence-2026-12-23.md
A  docs/app-pilot/readiness-baseline-2026-12-22.md
 M docs/app-pilot/roadmap.md
 M docs/app-pilot/whitepaper.md
 M package.json
M  scripts/verify-packages.test.mjs
?? agent/extensions/app-pilot/scripts/app-pilot-m2-trial-packet.mjs
?? agent/extensions/app-pilot/tests/m2-trial-packet.test.ts
?? docs/app-pilot/claim-ledger-2026-12-28.md
?? docs/app-pilot/m2-operator-trial-checklist-2026-12-28.md
?? docs/app-pilot/m2-trial-packet-sample-2026-12-28.json
?? docs/app-pilot/p6-verification-2026-12-28.md
?? docs/app-pilot/release-decision-2026-12-28.md
```

## Preservation against the supplied step-1 baseline

HEAD remains `c52d46c9498caf9ad6ea994139fe6223ea76b452`. A read-only comparison of the supplied **28 unique** baseline porcelain paths with the final **35 unique** paths produced:

```json
{
  "baselineUniquePaths": 28,
  "finalUniquePaths": 35,
  "missingBaselinePaths": [],
  "extraPaths": [
    "docs/app-pilot/local-app-capability-table.md",
    "docs/app-pilot/roadmap.md",
    "docs/app-pilot/whitepaper.md",
    "package.json",
    "docs/app-pilot/claim-ledger-2026-12-28.md",
    "docs/app-pilot/p6-verification-2026-12-28.md",
    "docs/app-pilot/release-decision-2026-12-28.md"
  ],
  "unexpectedExtraPaths": [],
  "statusChanges": [
    {
      "path": "agent/extensions/app-pilot/README.md",
      "before": "M ",
      "after": "MM"
    }
  ],
  "unexpectedStatusChanges": []
}
```

The seven additional paths are allowed intended P6 documentation edits/new P6 records, except root `package.json`, which is the explicitly allowed row-10 opt-in registration repair. `README.md` changed from staged-only `M ` to `MM` because of the intended P6 documentation edits. The `MM agent/extensions/app-pilot/package.json` path was already `MM` in the supplied baseline. No baseline path disappeared and no unexpected path or status transition appeared.

The tracked binary diffs remained byte-for-byte identical to the pre-row-11 fingerprint:

```text
HEAD before = after = c52d46c9498caf9ad6ea994139fe6223ea76b452
cached binary diff SHA-256 = 3f3064d2b8ca558fe9546126b861537a30a1453690856d0b40733cf8018ecf3c
unstaged binary diff SHA-256 = a6e3ab43b5782fca356527651b8c46113e3f1e8b395a63fbaccf6c40e0a0556d
```

Thus all pre-existing tracked staged/unstaged diffs are intact. This row edited only untracked P5/P6 documentation: the required source-closure value in the P5 sample and checklist, the current identity/historical findings in the claim ledger and release decision, and this verification record. No source or test file was edited, no native field changed, and no schema, predicate, validator, synthetic/redacted/not-run marker, or other sample content changed.

## Prior-attempt finding — historical and superseded

The first regression attempt, before the P5 identity refresh, exited 1 in the extension suite with **679 tests / 673 pass / 3 fail / 3 skipped**. It contained the two sandbox ACL failures above plus `tests\m2-trial-packet.test.ts:364:1` (`committed sample matches default identity and remains byte-identical through validate and render`). Validate and render both exited **3** with:

```text
M2_TRIAL_PACKET_BUILD_SOURCECLOSURESHA256_MISMATCH: record build.sourceClosureSha256 does not match the inspected identity
```

That attempt compared historical sample value `303b3228035e935a5469a829cc69d81cf06462c0b53484b3d6f2930b5a48ceb4` with freshly measured `d548f1ef20c31bbf1bb4b42b4abfaf8d80bd8a207c3fcfac8adb4c818929d172`. The measured identity refresh resolved that mismatch. The final suite has only the two sandbox failures, and final validate/render exit 0.

`303b3228035e935a5469a829cc69d81cf06462c0b53484b3d6f2930b5a48ceb4` and `7e2406d292e5fa98e431a8a8311b5cbd2d31cc9c354615650afc39c9464d35f0` are retained only as labeled historical/preparation-time values, not current measurements.

## Actions not performed and files changed

No commit, reset, stash, checkout, restore, stage/unstage, push, publish, tag, version bump, settings change, live trial, desktop access, native/live command, or live helper trial interaction was performed in this row. The required offline package-gate pack/load checks used `--pack-only`; no publish occurred. All changes remain uncommitted.

Files edited in this row:

- `docs/app-pilot/m2-trial-packet-sample-2026-12-28.json`
- `docs/app-pilot/m2-operator-trial-checklist-2026-12-28.md`
- `docs/app-pilot/claim-ledger-2026-12-28.md`
- `docs/app-pilot/release-decision-2026-12-28.md`
- `docs/app-pilot/p6-verification-2026-12-28.md`

## Not done

- Commit/push/stage/unstage and all other prohibited repository mutations: not done because this row is commit-opted-out and the task prohibits those actions.
- Live trial, desktop access, native/live helper execution, and release qualification: not done and not claimed; the release remains **HOLD**.
