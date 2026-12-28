# AppPilot release decision — 2026-12-28

**Decision: HOLD**  
**Date:** 2026-12-28  
**Scope:** The current AppPilot evidence for product-roadmap M1 independent use, M2 first standalone journeys, concurrent use, and the associated build/helper identity. The authoritative claim boundary remains the [claim ledger](claim-ledger-2026-12-28.md); this record does not broaden any claim status.

## Decision rule

**HOLD unless a human trial record clears every product-roadmap M2 row and the concurrent-use evidence, including verified build/helper identity and independent read-back.** The current evidence does not satisfy that rule, so the decision is **HOLD**.

No **GO** is issued from a fixture, a synthetic sample, one limited live write, or package-only success. Automation, identity inspection, and package integrity are necessary evidence but are not substitutes for the required human journey and concurrent-use proof.

## Evidence requiring HOLD

1. **No human-completed P5 record clears the M2 rows.** The [P5 operator checklist](m2-operator-trial-checklist-2026-12-28.md) defines the existing-window, cold-launch, launch-handoff, keystroke-specific, stop/retry, and operator-in-Pi evidence requirements, but it is a human guide, not a completed trial. No human-completed P5 record exists for the applicable journeys. The [P5 sample](m2-trial-packet-sample-2026-12-28.json) is explicitly `recordKind: "synthetic-sample"`, `synthetic: true`, `redacted: true`, and `verdict: "not-run"`; it has empty receipts and claims, `independentReadback: null`, inactive operator activity, and a non-clean/not-released cleanup record. It is not live evidence. See ledger C13, C24–C27, and C31.
2. **The 22 December live evidence is one limited write, not a complete journey.** The [Notepad session audit](notepad-session-audit-2026-12-22.md) records that the second request delivered one 20-character token through background UIA at 01:57:57 UTC after the first request refused a stale view without delivery. A separate Windows UIA query at 01:58:16 UTC matched the complete value and SHA-256 `2b050be48ccebbd785a138650b50434a5bb81f966fa45420ae9704dd6ee8a966`, and no helper remained. This is valuable narrow evidence, but it does not prove repeatability, a complete existing-window/fresh-launch/handoff journey, concurrent operator use, or the other M2 rows. The audit also records `LAUNCH_CREATE_UNCERTAIN`, no second cold launch, no physical keystrokes, and no save or close. See ledger C08 and C24–C26.
3. **The required native concurrent-use proof failed.** The [P4 concurrent-use evidence](p4-concurrent-use-evidence-2026-12-23.md) records run 1 of 3 exiting 1 with `OPERATOR_NOT_FOREGROUND at 1798007546633`: foreground window `7209734` was not the operator fixture `6689054`. There were **208/369 foreground mismatches** (368 samples in bracket and 291 in flight). Runs 2 and 3 were not measured and never started because the loop stopped at the first failure; the negative controls were not reached. Successful action receipts and clean helper release do not overturn that failed assertion. The offline 21/21 harness is simulation only and does not qualify real concurrent use. See ledger C10–C14.
4. **Inert identity verification does not clear the product gate.** The [P6 identity verification](p6-verification-2026-12-28.md) and the current dry-run below establish build/helper identity only. They performed no live Notepad trial, desktop action, helper execution, or input injection. Package-closure and pack-only successes recorded in ledger C29 and the [P1 readiness baseline](readiness-baseline-2026-12-22.md) likewise establish packaging integrity only.

The missing human-completed M2 evidence and the failed concurrent-use proof are dispositive blockers. The decision remains **HOLD**.

## Measured build/helper identity

For this decision, the inert command was rerun from `agent/extensions/app-pilot`:

```bash
node --experimental-strip-types scripts/app-pilot-m2-trial-packet.mjs --dry-run --json
```

It exited 0 and returned `mode: "dry-run"`, `performedDesktopAccess: false`, `helperSpawned: false`, and `injection: "none"`. The following values are the measured `preparedIdentity` from that run, not copied pinned values:

| Identity field | Measured value |
| --- | --- |
| HEAD | `c52d46c9498caf9ad6ea994139fe6223ea76b452` |
| Package version | `0.3.0-beta.1` |
| Source-closure SHA-256 | `d548f1ef20c31bbf1bb4b42b4abfaf8d80bd8a207c3fcfac8adb4c818929d172` |
| Helper executable path | `native/artifacts/win-x64/AppPilot.Helper.exe` |
| Helper EXE SHA-256 | `d0cf64ebf74f763249257511121afe78a13d8d6361f00313626f63b609b6328c` |
| Helper DLL SHA-256 | `b1ce6b03b90af134bfb3de47cdd1c8142bafed87ea1a6a3d9ad47298438f2765` |
| Native-assets JSON SHA-256 | `00cf73d88c58ade6710b166d62b48b0bcfac4673aea2c23ceec463d78ad2799b` |
| Build-metadata JSON SHA-256 | `03d0a96672f13203163ea6aa6a950e6ee778e919876e00131a075cd2c9a7fc62` |
| Canonical manifest digest | `32b07bbaf836b994484ee08617ac65185281c9e22bb95a3c93e378fa2f451ba6` |
| Manifest schema | `3` |
| SDK | `10.0.405` |
| Journal host | `AppPilot.JournalHost.exe` |
| Manifest file count | `252` |

`sourceClosureSha256` is the deterministic SHA-256 over sorted POSIX relative paths and raw-file hashes for `package.json`, `package-lock.json` when present, and the declared `files[]` closure excluding `native/artifacts`; it is not a revision-diff hash.

### Identity and mismatch findings

- **Native baseline comparison — PASS for identity only:** all nine supplied roadmap native comparison baselines match the measured values at the stated prefix precision for hashes: helper EXE, helper DLL, native-assets JSON, build-metadata JSON, canonical manifest digest, manifest schema, SDK, journal host, and manifest file count. **No native identity/baseline mismatch was measured.**
- **Source-closure identity reconciliation — PASS:** the current measured source-closure SHA-256 is `d548f1ef20c31bbf1bb4b42b4abfaf8d80bd8a207c3fcfac8adb4c818929d172`, matching the refreshed P5 checklist and synthetic-sample preparation-time snapshots. The prior-attempt mismatch against `303b3228035e935a5469a829cc69d81cf06462c0b53484b3d6f2930b5a48ceb4` is retained only as a labeled historical finding. Both `303b3228…` and the earlier `7e2406d292e5fa98e431a8a8311b5cbd2d31cc9c354615650afc39c9464d35f0` are historical/preparation-time values, not current measurements. This documentation reconciliation does not alter the HOLD decision or any native value/evidence claim.
- **Scope limit:** these are preparation/identity measurements only. They establish no live trial, desktop action, helper execution, independent trial read-back, or release qualification.

## Required evidence to reconsider HOLD

A future reconsideration requires human-completed, trial-specific P5 records that clear every applicable [roadmap M2 row](roadmap.md) and checklist predicate, with actual receipts, verified current build/helper identity, real continuing operator activity elsewhere, clean release/cleanup, and independent Windows UIA read-back. Concurrent use must also clear the required native proof, including three consecutive passes and all negative controls. A keystroke-specific claim must remain unsupported/blocked rather than passed if the target-addressed keyboard facility is absent.

## Non-goals

Publishing, tagging, version bumps, settings changes, native rebuilds, live trials/helper launches, and commits are outside this row and were not performed. This record changes no other document and does not qualify any app, journey, or release beyond the evidence cited above.
