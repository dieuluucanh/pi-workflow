# AppPilot Phase 0 baseline (Revision 3)

Date: 2026-12-13
Plan: `AppPilot_RECONCILED_PLAN_V3.md`
Worktree: `C:/Users/Lenovo/Projects/pi-worktrees/app-pilot`

## 1. Source and worktree

| Fact | Value |
|---|---|
| Branch | `feature/app-pilot` |
| Local HEAD | `ce82badc6933915a0eb61859956ad514b889f073` |
| Pinned audit HEAD (plan) | `ce82badc6933915a0eb61859956ad514b889f073` |
| Parent | `3fb84ce02acfcfa388bacfd1706c4d141c97a257` |
| Newer local delta | none |

`git status --short` at baseline:

```text
A  AppPilot_RECONCILED_PLAN_V3.md
```

The plan document was staged by the operator. No user code changes were present or
reverted. Changes made by this Phase 0/1 batch are limited to:

```text
 M agent/extensions/app-pilot/index.ts
 M agent/extensions/app-pilot/observation.ts
 M agent/extensions/app-pilot/tests/observation.test.ts
```

## 2. Environment

| Fact | Value |
|---|---|
| OS | Microsoft Windows 10.0.26300.10251, x64 (`AMD64`) |
| Shell used | Git Bash |
| Node | v24.22.2 |
| npm | 11.19.1 |
| .NET SDK | `10.0.405` at `C:\Program Files (x86)\dotnet` (not on `PATH`); runtime `10.0.16`. The repository pins were updated from `10.0.404`/`10.0.15` with operator approval. |
| Pi SDK declared by package | `@earendil-works/pi-coding-agent` 1.5.0 (peer/dev) |
| AppPilot package | `@dieulc/app-pilot` 0.3.0-beta.1 (`agent/extensions/app-pilot`) |
| JournalHost asset | present: `native/artifacts/win-x64/AppPilot.JournalHost.exe` |

DPI, desktop/session details and the active interactive Pi session were not available
to a non-interactive agent shell. They must be recorded by the operator for a live run.

Native asset fingerprints (sha256, local artifacts):

```text
f67a5de47f118032581325acfeb59a8655e8ba75eab88e74bb313f917011b608  AppPilot.Helper.exe
ed1991ca393fe8c488d4e184c807a074f985b429910cdb125c463efa23927ab2  AppPilot.Helper.dll
737679ff546dc2098148867f5420d14868bd0f369a96ab3b1988307070c09a24  AppPilot.JournalHost.exe
5d0e1e73116174742c6cb4389ad562555869e445739e9b6d68a51fa72aa0ea7b  app-pilot-build-metadata.json
f0d1de45c38f75ddad67dbb779a5d4e3e2e25787720cddcaf5a72f846bf94698  app-pilot-native-assets.json
```

The Dec 12 report's `journalHost: null` readiness failure is not present in this local
artifact set: `AppPilot.JournalHost.exe` exists. The manifest must still be asserted by
`test:installed-native` on an authorized build machine.

## 3. Non-live gates executed

| Command | Result | Disposition |
|---|---|---|
| `npm run typecheck` | clean | PASS |
| `npm test` (unit) | 483 tests: 480 pass, 0 fail, 3 skipped | PASS (same counts as Dec 12 report) |
| `npm run test:native` | 18 tests: 17 pass, 0 fail, 1 skipped | PASS |
| `npm run test:runtime` | 65 tests: 65 pass | PASS |
| `npm run test:native-contract` | 7 tests: 7 pass (SDK 10.0.405, runtime 10.0.16) | PASS |
| `npm run test:journal-native` | 15 tests: 15 pass | PASS |
| `npm run test:installed-native -- <unpacked>` | packed helper handshake/status/shutdown, zero grants | PASS |
| `npm run verify:native-package` | 341 packed files, native distribution contract | PASS |
| `node scripts/app-pilot-launch.mjs --check` | `ok: false`; only error: "AppPilot is not enabled" | PASS as a passive check; readiness not enabled |

`--check` also reported: native bundle verified before cache write (schema 3, 252
files) and "No vision broker configured; capture/describe will refuse with
VISION_UNCONFIGURED." It performed no desktop access and no native effect.

Not run or not passed in this environment:

- `test:observation:native`: attempted with explicit consent and the interactive
desktop; it built and ran the fixture but ended `FAIL: WINDOW_OCCLUDED: keep the
fixture in front and fully uncovered`. That is an environment/window-stacking
failure, not a pass.
- `test:input-crash:native`: NOT RUN; the same foreground/occlusion precondition
cannot be guaranteed from this shell.
- Any real Pi-model-driven AppPilot task (G0/G1).

## 4. Live baseline (G0): BLOCKED

No real model-driven run was attempted. This session has no operator consent for
computer use, no disposable interactive target and no way to prove a real
Pi-to-UI trace. Per the plan, this is recorded as **BLOCKED**, never PASS. A fake
transport, contract test or native delivery receipt is not substituted.

Required operator inputs for G0: an authorized interactive Windows session, a
disposable Notepad/fixture target, a configured model, and explicit consent. The
first failing stage must be captured before any further repair.

## 5. Dispositions carried from the plan

| ID | Disposition | Handling in this batch |
|---|---|---|
| A00 | still_present | G0 BLOCKED as above; no live evidence claimed. |
| A01 | partially_resolved | **Repaired in part:** observation paging/no partial IDs/completeness split. Native semantic labels still redacted (P1.03 not done). |
| A02 | partially_resolved | **Repaired in part:** broker answers are parsed into bounded image points bound to one capture, mapped by an explicit transform and surfaced as advisory text. They are not yet an input authority and no dispatch consumes them. |
| A03 | partially_resolved | **Repaired in part:** click target-hit is no longer reported as a verified edit; delivered-but-unverified is explicit; a delivered observe can no longer complete a typing step; the report separates goal outcome from delivery. Named expected-effect predicates remain. |
| A04 | partially_resolved | **Repaired in part:** UIA node clicks are re-resolved against a fresh observation after focus (exact match only; moved/gone/ambiguous refuses with no input), and `app_pilot_propose` now rejects a stale/foreign view. Exact native element identity and predicates remain. |
| A05 | still_present | Not changed. |
| A06 | partially_resolved | Not changed; focus repair is validation-first. |
| A07 | partially_resolved | JournalHost rebuilt with SDK 10.0.405; journal-native 15/15 and installed-native smoke pass. Live custody races remain. |
| A08 | partially_resolved | Not changed; authority repairs are validation-first. |
| A09 | partially_resolved | Not changed. |
| A10 | historical_unrechecked | `--check` run; AppPilot not enabled. No launcher edit. |
| A11 | not_demonstrated | Not changed. |
| A12 | not_demonstrated | Deferred. |

## 6. This batch's repairs

### P1.04 (A01): bounded, coherent observation pages

`observation.ts`

- New `ObservationNodeEntry`, `ObservationPage` and `renderObservationPage`.
- Query matches only the control type (case-insensitive); it never reads a label or
  value.
- A page is bounded by an explicit character budget and a node limit. A line is
  emitted whole or deferred: no partially emitted node ID.
- Cursor offsets are clamped; a tiny budget still returns one whole line so paging
  always advances.
- Completeness is reported separately: `queryComplete`, `modelTextComplete`
  (projection), plus `nativeTreeComplete` and `privacyCoverage` from the caller.

`index.ts`

- `app_pilot_observe` accepts optional `query`, `limit`, and `viewId` + `cursor`.
- Every projected node (up to the native 256 cap, not the previous first 120) gets a
  stable opaque ID and a host-side mapping.
- The model-visible text is built from whole lines within the 4096-character budget;
  the previous blind `slice(0, 4096)` is gone.
- Paging an existing view performs no native call and mints no new observation
  receipt, but still requires the same runtime, grant, step and view age. A stale
  view returns `REFRESH_REQUIRED`.

Not done: approved semantic labels/values (P1.03). The native projection is still
`[REDACTED]` by design, so the query surface is structural only.

### P1.06 (A03): honest action result text

- A verified click postcondition is reported as `delivered-target-hit` and described
  as target-hit evidence, never as a verified edit or goal.
- Type keeps its read-back wording; other actions name the action.
- A delivered action whose postcondition is not verified says the effect was not
  verified and the step was not completed.

### P1.06 (A03) continued: goal outcome is not delivery

`standalone-task.ts`

- `completeStep` now looks up the exact receipt behind a postcondition and accepts
  delivery-only completion only when that receipt's own effect/operation justifies it:
  capture for capture-only steps, native `type`/`chord`/`wait` for input-only steps.
  A delivered `observe` receipt can no longer complete a step that also expects typing.
- The report gains a `goal` projection with `outcome` (`verified` | `partial` | `failed` |
  `unknown`), `verifiedSteps`, `deliveredUnverifiedSteps` and a bounded detail. A plan
  that completed only on delivery reports `partial`, never `verified`.

`tests/standalone-task.test.ts`

- A delivered observe is refused for a step whose action ceiling includes typing; the
  step completes only after its own delivered type receipt.
- The capture-only path asserts `goal.outcome === "partial"`.

### P1.05 (A04): fresh node re-resolution before a UIA click

`observation.ts`

- New `matchFreshObservationNode`: exact comparison on control type, depth, bounds,
  password and offscreen flags. One exact match is accepted; zero is `changed` when
  the same role/depth exists at different geometry and `gone` otherwise; more than
  one is `ambiguous`. It never selects a nearby control.

`index.ts`

- For a `click` with `nodeId` on a UIA view, after the bounded focus step, the host
  takes a fresh observation of the same approved window and re-resolves the node.
  A gone/changed/ambiguous node refuses with no input dispatched. Re-observation
  requires the grant's `observe` operation; otherwise the click refuses with
  `FRESH_GROUNDING_UNAVAILABLE` rather than proceeding on stale coordinates.
- `app_pilot_propose` now requires a supplied `viewId` to belong to the current
  runtime and grant, be within the input-view age bound and match the active step.
  Previously it resolved coordinates from any cached view.

Not run: the re-resolution wiring has no integration test yet (the synthetic native
fixture does not implement the input probe). It is exercised only through the pure
matcher unit test; live proof remains NOT RUN.

### P2.01/P2.02 (A02) in part: capture-bound advisory grounding

`visual-grounding.ts` (new pure module)

- `parseImagePoints` extracts at most four complete integer `(x,y)` pairs that lie
  inside the image; out-of-image and over-limit candidates are rejected, never clamped.
- `imagePointToPhysical` applies an explicit scale/offset transform that preserves a
  negative monitor origin and floors to the physical pixel.
- `bindVisualGrounding` binds points to one `captureId` + `frameId` + image size +
  physical bounds/DPI and marks them `advisory: true`.
- `checkGroundedPoint` revalidates a point against the expected frame: capture
  mismatch, staleness, changed geometry and masked points refuse.

`index.ts` (`app_pilot_describe`)

- The host records the evidence metadata used for the broker request and appends a
  bounded `[host]` advisory line mapping parsed image points to physical coordinates.
  Broker prose is never treated as authority, and no click consumes these points yet.

`tests/visual-grounding.test.ts`: parsing bounds/dedupe/cap, negative-origin
 transform, capture binding, stale/mismatched/masked refusal.

## 7. Regression tests added

`tests/observation.test.ts`:

- deterministic page advance with no repeated or dropped node;
- only whole, resolvable IDs emitted and total line length within budget;
- control-type filter, stale cursor clamping, tiny-budget progress and completeness
  flags;
- fresh node matching: exact match, moved → changed, absent → gone, duplicates →
  ambiguous, password change never matched.

`tests/standalone-task.test.ts`:

- delivered observe cannot satisfy a typing step;
- goal outcome stays `partial` for delivery-only completion.

`tests/visual-grounding.test.ts`:

- bounded image-point parsing, explicit transform, capture binding and
  stale/mismatched/masked refusals.

## 8. Native toolchain status (updated)

A .NET installation was found at `C:\Program Files (x86)\dotnet`: SDK `10.0.405`
and runtime `10.0.16`. With operator approval the repository pins were updated
(`global.json`, `native-platforms.ts`, contract host, journal host builder, package
verifier, test fixtures and current README guidance). The contract host now builds
and passes 7/7; the helper and JournalHost were republished with 10.0.405 (252-asset
manifest, `journalHost` present); journal-native passes 15/15, the packed
installed-native smoke passes, and `verify:native-package` passes on 341 packed files.
The live observation fixture was attempted with consent but failed on window
occlusion (`WINDOW_OCCLUDED`); the input-crash fixture was not run. Those remain real
desktop preconditions, not code passes.

## 9. Next steps (in plan order)

1. Operator-authorized G0 run to capture the real first failure.
2. P1.03/P1.04 remainder: approved semantic labels/states with a disclosure policy.
3. P1.05 (A04) remainder: native element identity/ancestry and integration proof
   for the new re-resolution path.
4. P1.06 remainder: named expected-effect predicates (goal projection and
   receipt-backed completion exist; predicates do not).
5. P2 (A02): capture-bound visual grounding with a validated transform.

No publication, native rebuild, profile mutation or destructive live test was
performed.
