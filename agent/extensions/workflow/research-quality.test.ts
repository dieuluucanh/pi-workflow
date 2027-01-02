// M15 - research quality and independent Director assessment.
//
// Budgets only tighten, local facts do not trigger research, and a report is
// assessed mechanically before the Director decides: confident prose never
// outranks missing evidence, and a critical unknown stays unresolved.
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  assessResearchReport,
  directorResearchDecision,
  RESEARCH_BUDGET_CEILINGS,
  resolveResearchBudget,
  selectResearchMode,
} from "./research-quality.ts";
import {
  createResearchRegistry,
  recordResearchReference,
  recordResearchSource,
  type ResearchRegistry,
} from "./research-evidence.ts";
import type { ResearcherReport } from "./researcher-leaf.ts";

function registry(over: { sameDigestMirror?: boolean; twoVersions?: boolean; inaccessible?: boolean } = {}): {
  registry: ResearchRegistry;
  sourceId: string;
} {
  let current = createResearchRegistry({ projectId: "p" });
  const first = recordResearchSource(current, {
    url: "https://docs.example.com/page",
    title: "Docs",
    body: "the settle hook runs after the tool result",
    retrievedAt: 1,
    version: "1.5.0",
  });
  assert.equal(first.ok, true);
  current = (first as any).registry;
  const sourceId = (first as any).source.sourceId as string;
  if (over.sameDigestMirror) {
    const mirror = recordResearchSource(current, {
      url: "https://mirror.example.com/page",
      body: "the settle hook runs after the tool result",
      retrievedAt: 2,
    });
    current = (mirror as any).registry;
  }
  if (over.twoVersions) {
    const second = recordResearchSource(current, {
      url: "https://docs.example.com/page",
      body: "the settle hook now runs before the tool result",
      retrievedAt: 3,
      version: "1.6.0",
    });
    current = (second as any).registry;
  }
  if (over.inaccessible) {
    current = recordResearchReference(current, {
      kind: "inaccessible",
      text: "benchmark page",
      url: "https://docs.example.com/bench",
      reason: "404",
      at: 4,
    });
  }
  return { registry: current, sourceId };
}

function report(over: Partial<ResearcherReport> = {}): ResearcherReport {
  return {
    question: "Where is the settle hook?",
    findings: [
      { claim: "index.ts owns it", evidence: ["index.ts:1"], confidence: "high" },
    ],
    alternatives: [],
    uncertainties: [],
    citations: [],
    ...over,
  };
}

const STANDARD = RESEARCH_BUDGET_CEILINGS.standard;

test("budget: tiers clamp and stricter limits win", () => {
  assert.deepEqual(resolveResearchBudget({ tier: "quick" }), { ...RESEARCH_BUDGET_CEILINGS.quick });
  const lowered = resolveResearchBudget({
    tier: "deep",
    requested: { calls: 500, tokens: 1_000 },
  });
  assert.equal(lowered.calls, RESEARCH_BUDGET_CEILINGS.deep.calls, "a request never raises");
  assert.equal(lowered.tokens, 1_000);
  const inherited = resolveResearchBudget({
    tier: "deep",
    inherited: { calls: 2, ms: 100 },
  });
  assert.equal(inherited.calls, 2);
  assert.equal(inherited.ms, 100);
  assert.equal(inherited.retrievals, RESEARCH_BUDGET_CEILINGS.deep.retrievals);
});

test("selection: local facts avoid research; external questions justify it", () => {
  assert.equal(selectResearchMode({ localFact: true }).mode, "off");
  assert.equal(selectResearchMode({ localFact: false, crossFile: true }).mode, "explorer");
  assert.equal(selectResearchMode({ localFact: false, external: true }).mode, "researcher");
  assert.equal(
    selectResearchMode({ localFact: false, external: true, budgetAvailable: false }).mode,
    "off",
  );
});

test("assessment: a fabricated citation is critical", () => {
  const { registry: reg } = registry();
  const assessed = assessResearchReport({
    report: report({ citations: ["src-000000000000"] }),
    registry: reg,
    budget: STANDARD,
  });
  assert.equal(assessed.issues.some((issue) => issue.code === "fabricated-citation"), true);
  assert.equal(assessed.decision, "refine", "budget is available for one refinement");
  assert.ok(assessed.refinedQuestion);
  const noBudget = assessResearchReport({
    report: report({ citations: ["src-000000000000"] }),
    registry: reg,
    budget: STANDARD,
    used: { calls: STANDARD.calls },
  });
  assert.equal(noBudget.decision, "reject");
});

test("assessment: duplicates, conflicts, inaccessible evidence and outdated guidance", () => {
  const duplicates = registry({ sameDigestMirror: true });
  const dup = assessResearchReport({
    report: report({ citations: [duplicates.sourceId] }),
    registry: duplicates.registry,
    budget: STANDARD,
  });
  assert.equal(dup.issues.some((issue) => issue.code === "duplicate-source"), true);
  assert.equal(dup.decision, "accept-partial");

  const versions = registry({ twoVersions: true });
  const conflict = assessResearchReport({
    report: report(),
    registry: versions.registry,
    budget: STANDARD,
  });
  assert.equal(conflict.issues.some((issue) => issue.code === "version-conflict"), true);
  assert.equal(conflict.decision, "refine");

  const inaccessible = registry({ inaccessible: true });
  const inaccessibleResult = assessResearchReport({
    report: report(),
    registry: inaccessible.registry,
    budget: STANDARD,
  });
  assert.equal(
    inaccessibleResult.issues.some((issue) => issue.code === "inaccessible-evidence"),
    true,
  );

  const outdated = assessResearchReport({
    report: report(),
    registry: registry().registry,
    budget: STANDARD,
    currentSdkVersion: "1.9.1",
  });
  assert.equal(outdated.issues.some((issue) => issue.code === "outdated-guidance"), true);
});

test("assessment: confident prose without enough evidence is not a pass", () => {
  const assessed = assessResearchReport({
    report: report({
      findings: [
        {
          claim: "this always proves the row is complete",
          evidence: ["one line"],
          confidence: "high",
        },
      ],
      uncertainties: ["nested rows were not checked"],
    }),
    registry: registry().registry,
    budget: STANDARD,
  });
  assert.equal(
    assessed.issues.some((issue) => issue.code === "persuasive-unsupported"),
    true,
  );
  assert.equal(assessed.decision, "accept-partial");
  assert.deepEqual(assessed.unresolved, ["nested rows were not checked"]);
  assert.ok(
    assessed.requiredLocalValidation.some((line) => /actual project tests/.test(line)),
    "research never bypasses the actual tests",
  );
});

test("director: partial coverage needs a rationale and critical unknowns stay open", () => {
  const assessed = assessResearchReport({
    report: report({ uncertainties: ["one benchmark could not be read"] }),
    registry: registry().registry,
    budget: STANDARD,
  });
  const partial = directorResearchDecision({
    assessment: assessed,
    director: {
      accept: true,
      partialCoverageRationale: "the unknown is noncritical for this milestone",
    },
  });
  assert.equal(partial.decision, "accept-partial");
  assert.equal(partial.keepsCriticalUnknowns, true);
  const noRationale = directorResearchDecision({
    assessment: assessed,
    director: { accept: true },
  });
  assert.equal(noRationale.decision, "accept-partial");
  assert.equal(noRationale.rationale, assessed.rationale);
  const refined = directorResearchDecision({
    assessment: assessed,
    director: { requestRefinement: "check the second benchmark" },
  });
  assert.equal(refined.decision, "refine");
  const rejected = directorResearchDecision({
    assessment: assessed,
    director: { reject: true },
  });
  assert.equal(rejected.decision, "reject");
});

test("assessment: finding-level fabricated citations cannot bypass review", () => {
  const assessed = assessResearchReport({
    report: report({
      citations: [],
      findings: [{
        claim: "a confident claim with a fabricated source",
        evidence: ["src-000000000000"],
        confidence: "high",
      }],
    }),
    registry: registry().registry,
    budget: STANDARD,
  });
  assert.ok(assessed.issues.some((issue) => issue.code === "fabricated-citation"));
  assert.equal(assessed.decision, "refine");
  const exhausted = assessResearchReport({
    report: report({
      citations: [],
      findings: [{
        claim: "a confident claim with a fabricated source",
        evidence: ["src-000000000000"],
        confidence: "high",
      }],
    }),
    registry: registry().registry,
    budget: STANDARD,
    used: { calls: STANDARD.calls },
  });
  assert.equal(exhausted.decision, "reject");
});

