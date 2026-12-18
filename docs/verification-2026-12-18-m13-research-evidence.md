# M13 evidence — approved retrieval and verifiable research artifacts

Record, 2026-12-18. Brief: `.pi/plans/2026-12-15-1742-m13-research-evidence.md`.
Architecture: `DIRECTOR.md`. Harness source revision: `eb6ae66` (M07).

## What was implemented in this session

| Piece | Where | Behavior |
| --- | --- | --- |
| Capability probe | `researcher-leaf.ts` (`probeResearchCapabilities`) | A transport is used only when it declares real tool names and a fetch implementation; otherwise the explicit `available: false` reason is reported. No silent paid fallback. |
| Egress policy | `research-evidence.ts` (`assessResearchDestination`) | Applied before every fetch AND before recording a redirect: https only, no credentials, private/loopback/link-local addresses refused, host must be on the approved list (an empty list is a closed gate), secret-like query text refused, bounded length. |
| Query policy | same (`sanitizeResearchQuery`) | Bounded and secret-free or refused. |
| Source registry | same (`recordResearchSource`) | Sources exist only from observed retrievals: canonical final URL (tracking stripped), title, retrieval time, version, locator, content digest and a short excerpt. Mirrors deduplicate; same URL with changed content is a new version, never an overwrite. |
| Fact separation | same (`recordResearchReference`) | Model inferences, negative results and inaccessible references stay in their own list and never become sources. |
| Citation validation | same (`validateResearchCitation`) | A citation must name a registered source id or canonical URL; a forged digest is rejected. A fabricated citation is refused, never repaired. |
| Immutable artifacts | same (`writeResearchArtifact`, `readResearchArtifact`, `pruneResearchArtifacts`) | Versioned JSON under `<agentDir>/research/<project>/<branch>/`, written atomically (temp + rename) so an interrupted write leaves nothing; reads validate containment, branch ownership, name/content hash, retention, and refuse secret-like content. |
| Leaf integration | `researcher-leaf.ts` | `research_fetch` is enabled only with an approved transport; it assesses the destination, fetches, re-assesses the final URL, and registers the source. `research_report` validates every citation against the registry and can persist the report artifact. |

## Commands and results

Run from `agent/extensions/workflow`.

| Command | Result |
| --- | --- |
| `npm run typecheck` | exit 0 |
| `node --experimental-transform-types --test --test-timeout=60000 research-evidence.test.ts` | 8 tests, 8 pass |
| `node --experimental-transform-types --test --test-timeout=60000 researcher-leaf.test.ts research-evidence.test.ts` | 19 tests, 19 pass |
| `node --experimental-transform-types --test isolated-session.test.ts director-protocol.test.ts research-evidence.test.ts researcher-leaf.test.ts` | 59 tests, 59 pass |

## Acceptance mapping

- **A fabricated citation is rejected.** `validateResearchCitation` refuses an
  unknown source id/URL and a mismatched digest; the leaf's report tool refuses
  the report.
- **A disallowed destination is rejected.** The egress tests cover schemes,
  credentials, private addresses, unapproved hosts, an empty policy and secret
  queries; the leaf test proves the transport is never called for a refused
  host and that a redirect is re-assessed.
- **Approved fixture sources survive restart with verifiable provenance.**
  Artifacts are immutable files outside the repository; the registry record
  carries URL, digest, locator and excerpt, and the read path re-validates the
  hash, branch and retention.
- **No raw secret storage.** Secret-like bodies are refused before registration
  or storage, and both restore paths check again.
- **Negative controls.** Removing the citation check or the egress assessment
  makes the corresponding tests fail.
- **Untrusted content.** Retrieved text is stored as an excerpt only and is
  never executed; the leaf prompt says to treat it as evidence, not
  instructions.

## Remaining gaps

- No live network provider was used: the transport is a scripted double in
  every test. The pinned provider's real capability probe is therefore
  structural, not a live call.
- The registry is per leaf and in memory unless the caller passes one; there is
  no Director-owned persistent research registry yet (M14 runtime).
- No Director tool dispatches the Researcher yet, so retrieval has no root
  entry point (M14).
- Retention is enforced on read plus count-based pruning; there is no index
  manifest across artifacts.
