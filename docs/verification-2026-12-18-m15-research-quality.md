# M15 evidence — iterative research and independent Director assessment

Record, 2026-12-18. Brief: `.pi/plans/2026-12-15-1742-m15-research-quality.md`.
Architecture: `DIRECTOR.md`. Harness source revision: `eb6ae66` (M07).

## What was implemented in this session

| Piece | Where | Behavior |
| --- | --- | --- |
| Budget tiers | `research-quality.ts` | Quick, standard, deep and extended ceilings for calls, retrievals, tokens, cost and time. A request can only lower a ceiling, and an inherited parent limit lowers it again (the stricter limit always wins). |
| Mode selection | same | A local fact stays off (ordinary tools answer it), a cross-file question uses the focused Explorer, and only an external/evidence question justifies the Researcher - and only with budget. |
| Mechanical report validation | same (`assessResearchReport`) | Fabricated and forged citations, version conflicts, duplicate mirrors, inaccessible evidence, outdated SDK guidance, unsupported claims and confident-but-thin claims are named before any Director decision. Evidence is verified against the registered source digests. |
| Budget-aware stopping | same | A critical issue becomes one targeted refinement only while calls and time remain; otherwise it is a rejection. Noncritical gaps or unresolved unknowns yield accepted partial coverage. |
| Required local validation | same | Every assessment keeps the requirement that the project's actual tests still prove the result: research never bypasses them. |
| Independent Director decision | same (`directorResearchDecision`) | Accept, request a specific refinement, reject, or accept partial coverage with an explicit rationale. Critical unknowns stay unresolved in every outcome. |
| Report-tool integration | `researcher-leaf.ts` | The typed report is mechanically assessed in the registered `research_report` tool; a rejected report is refused with the issue codes and the details carry the assessment. |
| Receipt mapping | `index.ts` | A rejected/refinement report settles the research operation as a failed receipt with the exact refinement question or issue codes; accepted and partial reports settle as a reported receipt and wake once. |

## Commands and results

Run from `agent/extensions/workflow`.

| Command | Result |
| --- | --- |
| `npm run typecheck` | exit 0 |
| `node --experimental-transform-types --test --test-timeout=60000 research-quality.test.ts` | 6 tests, 6 pass |
| `node --experimental-transform-types --test director-decide.test.ts director-protocol.test.ts research-quality.test.ts research-runtime.test.ts research-evidence.test.ts researcher-leaf.test.ts director-nested-custody.integration.test.ts` | 81 tests, 81 pass |

## Acceptance mapping

- **A report can be rejected despite confident prose.** A high-confidence
  "this always proves..." claim with one evidence line is flagged, and a
  fabricated citation is critical; without budget the decision is reject.
- **A successful refinement produces a traceable decision without approving
  implementation.** Refinement is the bounded next research round with the
  exact critical issues named; the decision record keeps unresolved unknowns and
  the required local validation.
- **Critical unknowns stay unresolved.** Director decisions always report
  `keepsCriticalUnknowns` when uncertainties or critical issues remain.
- **Negative control.** Removing the mechanical assessment (or accepting a
  report with a fabricated citation) fails the citation test.

## Remaining gaps

- Question decomposition into sub-questions and comparison of alternatives is
  represented by the report contract, not by an automated multi-round loop: one
  refinement round is recorded as a failed receipt with the exact next question,
  and the Director files the next bounded request.
- Retrieval/call/token usage is not yet charged per tool call into the budget;
  the budget is enforced at selection and assessment time.
- No live provider or network retrieval was used.
