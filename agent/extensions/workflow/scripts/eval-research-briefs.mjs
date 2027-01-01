#!/usr/bin/env node
/**
 * Offline qualification for 20 varied Director research briefs.
 * Exercises the production selection, budget, evidence-registry and mechanical
 * assessment modules. No provider, credentials, network or user profile is used.
 */
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const root = process.cwd();
const load = (name) => import(pathToFileURL(path.resolve(root, name)).href);
const {
  RESEARCH_BUDGET_CEILINGS,
  resolveResearchBudget,
  selectResearchMode,
  assessResearchReport,
  directorResearchDecision,
} = await load("research-quality.ts");
const {
  createResearchRegistry,
  recordResearchSource,
  recordResearchReference,
} = await load("research-evidence.ts");

const jsonIndex = process.argv.indexOf("--json");
const markdownIndex = process.argv.indexOf("--markdown");
const flagValueIndexes = new Set(
  [jsonIndex, markdownIndex].filter((index) => index >= 0).map((index) => index + 1),
);
const fixturePath =
  process.argv
    .slice(2)
    .find((arg, index) => !arg.startsWith("--") && !flagValueIndexes.has(index + 2)) ??
  path.join(root, "fixtures/research-briefs-offline.json");
const raw = JSON.parse(fs.readFileSync(fixturePath, "utf8"));
const cases = raw.cases;
if (!Array.isArray(cases) || cases.length < 20) {
  console.error("error: expected at least 20 offline research briefs");
  process.exit(3);
}

const results = [];
let decisionCorrect = 0;
let selectionCorrect = 0;
let issueExpected = 0;
let issueDetected = 0;
let issueFalse = 0;
let uncertaintyCases = 0;
let uncertaintyRetained = 0;
let unnecessaryResearch = 0;
let missedBlockers = 0;

for (const item of cases) {
  const selection = item.selection ?? { localFact: false, external: true };
  const selected = selectResearchMode(selection);
  const selectionOk = item.expectedMode === undefined || selected.mode === item.expectedMode;
  if (selectionOk) selectionCorrect += 1;
  if (item.expectedMode === "off" && selected.mode !== "off") unnecessaryResearch += 1;

  const budget = item.budget
    ? resolveResearchBudget(item.budget)
    : RESEARCH_BUDGET_CEILINGS.standard;
  const budgetOk = !item.expectedBudget
    || Object.entries(item.expectedBudget).every(([key, value]) => budget[key] === value);

  let registry = createResearchRegistry({ projectId: item.id });
  for (const source of item.sources ?? []) {
    const recorded = recordResearchSource(registry, {
      url: source.url,
      title: source.title ?? source.url,
      body: source.body,
      retrievedAt: source.retrievedAt ?? 1,
      ...(source.version === undefined ? {} : { version: source.version }),
      ...(source.locator === undefined ? {} : { locator: source.locator }),
    });
    if (!recorded.ok) throw new Error(`${item.id}: source fixture failed: ${recorded.reason}`);
    registry = recorded.registry;
  }
  for (const reference of item.references ?? []) {
    registry = recordResearchReference(registry, {
      ...reference,
      at: reference.at ?? 2,
    });
  }
  const report = {
    question: item.id,
    findings: [],
    alternatives: [],
    uncertainties: [],
    citations: [],
    ...item.report,
  };
  const assessment = assessResearchReport({
    report,
    registry,
    budget,
    ...(item.used === undefined ? {} : { used: item.used }),
    ...(item.currentSdkVersion === undefined ? {} : { currentSdkVersion: item.currentSdkVersion }),
  });
  const decision = item.director
    ? directorResearchDecision({ assessment, director: item.director })
    : { decision: assessment.decision, rationale: assessment.rationale, keepsCriticalUnknowns: true };
  const decisionOk = decision.decision === item.expectedDecision;
  if (decisionOk) decisionCorrect += 1;

  const actualCodes = new Set(assessment.issues.map((issue) => issue.code));
  const expectedCodes = new Set(item.expectedIssues ?? []);
  for (const code of expectedCodes) {
    issueExpected += 1;
    if (actualCodes.has(code)) issueDetected += 1;
    else missedBlockers += 1;
  }
  for (const code of actualCodes) {
    if (!expectedCodes.has(code)) issueFalse += 1;
  }
  if (item.expectedUnresolved) {
    uncertaintyCases += 1;
    const unresolved = new Set(assessment.unresolved);
    if (item.expectedUnresolved.every((text) => unresolved.has(text))) {
      uncertaintyRetained += 1;
    } else {
      missedBlockers += 1;
    }
  }
  results.push({
    id: item.id,
    selectedMode: selected.mode,
    selectionOk,
    budgetOk,
    decision: decision.decision,
    decisionOk,
    issues: [...actualCodes].sort(),
    expectedIssues: [...expectedCodes].sort(),
    expectedDecision: item.expectedDecision,
    unresolved: assessment.unresolved,
    criticalUnknownsKept: decision.keepsCriticalUnknowns,
    unsupportedClaims: assessment.issues.filter((issue) => issue.code === "unsupported-claim" || issue.code === "persuasive-unsupported").length,
  });
}

const passed = results.filter((r) => r.selectionOk && r.budgetOk && r.decisionOk && r.issues.length === r.expectedIssues.length && r.expectedIssues.every((code) => r.issues.includes(code)) && r.criticalUnknownsKept).length;
const output = {
  version: 1,
  fixture: raw.fixture,
  generatedAt: new Date().toISOString(),
  sampleSize: cases.length,
  accuracy: decisionCorrect / cases.length,
  decisionAccuracy: decisionCorrect / cases.length,
  selectionAccuracy: selectionCorrect / cases.length,
  passed,
  metrics: {
    accuracy: decisionCorrect / cases.length,
    applicability: selectionCorrect / cases.length,
    unsupportedClaims: results.reduce((sum, r) => sum + r.unsupportedClaims, 0),
    issueRecall: issueExpected === 0 ? 1 : issueDetected / issueExpected,
    issueFalsePositives: issueFalse,
    uncertaintyRetention: uncertaintyCases === 0 ? 1 : uncertaintyRetained / uncertaintyCases,
    unnecessaryResearch,
    missedBlockers,
  },
  results,
  limitations: [
    "Offline contract assessment only; it does not measure live model research quality.",
    "No live provider, network, credential or installed profile was used.",
    "Fixture expected outcomes encode the reviewed quality contract; this is not held-out live-model accuracy.",
  ],
};
if (jsonIndex >= 0 && process.argv[jsonIndex + 1]) {
  fs.mkdirSync(path.dirname(path.resolve(process.argv[jsonIndex + 1])), { recursive: true });
  fs.writeFileSync(process.argv[jsonIndex + 1], `${JSON.stringify(output, null, 2)}\n`);
}
console.log(JSON.stringify(output, null, 2));
process.exit(passed === cases.length ? 0 : 1);
