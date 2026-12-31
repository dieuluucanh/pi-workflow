import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";

import {
  acceptanceCriteriaFromManifest,
  createAcceptanceManifest,
  type AcceptanceManifestRequirement,
} from "./acceptance-manifest.ts";
import {
  createProductCandidate,
  createProductOutcomeIndex,
  evaluateProductBatch,
  fingerprintProductFiles,
  createProductRunnerRegistry,
  productBatchId,
  productRunnerInvocation,
  productScenarioDigest,
  parseProductRunnerRegistry,
  readProductRunnerRegistry,
  resolveProductRunner,
  validateProductEvaluationForRun,
  validateProductOutcomeIndex,
  type ProductHostObservation,
  type ProductManifestContext,
  type ProductOutcomeInput,
} from "./product-evidence.ts";
import {
  evaluateProject,
  restoreProjectEvaluation,
  type ProductCandidateMetadata,
  type ProductOutcomeIndex,
} from "./project-evaluation.ts";
import {
  bindMilestones,
  createDirectorRun,
  restoreDirectorRunOutcome,
  type DirectorRun,
} from "./director-run.ts";
import { createDirectorProjectRecord, createGoalRevision } from "./director-project.ts";
import {
  createDirectorSupervisorRecord,
  directorEvaluationClaim,
  reduceDirectorSupervisor,
} from "./director-supervisor.ts";

const PLAN = "1. Start\n2. Persist\n";
const CWD = path.resolve("C:/repo");
const ARTIFACT = {
  ref: "artifact-release-1",
  size: 123,
  sha256: "a".repeat(64),
  expiresAt: 9_999_999_999_999,
  summary: "bounded redacted artifact summary",
};

const REQUIREMENTS: AcceptanceManifestRequirement[] = [
  {
    id: "R1",
    stepRef: "1",
    stepText: "Start",
    outcome: "The service starts",
    sourceSpan: "plan:1",
    verification: { kind: "command", cwd: CWD, argv: [process.execPath, "--test"], exitCode: 0 },
    exceptions: ["review note"],
  },
  {
    id: "R2",
    stepRef: "2",
    stepText: "Persist",
    outcome: "The service persists data",
    dependsOn: ["1"],
    verification: { kind: "path", path: "artifact.txt" },
  },
];

function manifest(milestoneId = "m1", planText = PLAN, requirements = REQUIREMENTS) {
  return createAcceptanceManifest({
    planPath: `/${milestoneId}/plan.md`,
    planText,
    planBodyText: planText,
    milestoneId,
    requirements,
  });
}

function context(value = manifest(), planText = PLAN): ProductManifestContext {
  return {
    milestoneId: value.milestoneId!,
    manifest: value,
    steps: value.requirements.map((requirement) => requirement.stepText),
    planText,
    cwd: CWD,
  };
}

function outcomeIndex(
  outcomes: readonly ProductOutcomeInput[],
  contexts: readonly ProductManifestContext[] = [context()],
): ProductOutcomeIndex {
  const result = createProductOutcomeIndex({ outcomes, manifests: contexts });
  assert.ok(result.ok, result.ok ? "" : result.reason);
  return result.value;
}

function twoGoalIndex(): ProductOutcomeIndex {
  return outcomeIndex([
    {
      outcomeId: "startup",
      text: "Startup works",
      checks: [{ checkId: "check-startup", milestoneId: "m1", requirementId: "R1" }],
    },
    {
      outcomeId: "persistence",
      text: "Persistence works",
      checks: [{ checkId: "check-persistence", milestoneId: "m1", requirementId: "R2" }],
    },
  ]);
}

function metadata(index: ProductOutcomeIndex, overrides: Partial<ProductCandidateMetadata> = {}): ProductCandidateMetadata {
  return {
    sourceRevision: "source-1",
    contentManifestDigest: "b".repeat(64),
    dependencyLockIdentity: "lock-1",
    buildSpecificationDigest: "c".repeat(64),
    runtimeTarget: "win32-x64",
    artifactDigest: ARTIFACT.sha256,
    goalRevision: 1,
    goalDigest: "d".repeat(64),
    scenarioDigest: "e".repeat(64),
    checkerRevision: "checker-1",
    outcomeIndexDigest: index.digest,
    fixtureRevision: "fixture-1",
    policyDigest: "f".repeat(64),
    runnerRegistryDigest: "1".repeat(64),
    ...overrides,
  };
}

function candidate(index: ProductOutcomeIndex, overrides: Partial<ProductCandidateMetadata> = {}) {
  const result = createProductCandidate({
    projectRevision: 1,
    workspace: "/workspace",
    metadata: metadata(index, overrides),
    outcomeIndex: index,
    artifact: ARTIFACT,
  });
  assert.ok(result.ok, result.ok ? "" : result.reason);
  return result.value;
}

function observation(
  checkId: string,
  candidateValue: ReturnType<typeof candidate>,
  result: ProductHostObservation["result"] = "passed",
  extra: Partial<ProductHostObservation> = {},
): ProductHostObservation {
  return {
    checkId,
    batchId: productBatchId(candidateValue.candidate, candidateValue.companion),
    candidateDigest: candidateValue.candidate.candidateDigest,
    result,
    at: 10,
    cwd: CWD,
    evidence: [`observed-${checkId}`],
    artifact: ARTIFACT,
    ...extra,
  };
}

function runForValidation(
  index: ProductOutcomeIndex,
  candidateValue: ReturnType<typeof candidate>,
  contexts: readonly ProductManifestContext[],
): DirectorRun {
  return {
    project: {
      goal: { revision: 1, digest: candidateValue.companion.metadata.goalDigest },
    },
    rows: contexts.map((entry, index) => ({
      ref: String(index + 1),
      milestoneId: entry.milestoneId,
      acceptanceManifest: entry.manifest,
      status: "accepted",
    })),
  } as unknown as DirectorRun;
}

test("outcome index preserves reviewed requirements and rejects omissions, changed bytes, cwd and weakened checks", () => {
  const index = twoGoalIndex();
  const reversed = outcomeIndex([
    {
      outcomeId: "persistence",
      text: "Persistence works",
      checks: [{ checkId: "check-persistence", milestoneId: "m1", requirementId: "R2" }],
    },
    {
      outcomeId: "startup",
      text: "Startup works",
      checks: [{ checkId: "check-startup", milestoneId: "m1", requirementId: "R1" }],
    },
  ]);
  assert.equal(reversed.digest, index.digest, "mapping order is not reviewed authority");
  const binding = index.outcomes.find((entry) => entry.outcomeId === "startup")!.checks[0]!;
  assert.equal(binding.requirement.stepText, "Start");
  assert.equal(binding.requirement.sourceSpan, "plan:1");
  assert.deepEqual(binding.requirement.exceptions, ["review note"]);
  assert.equal(binding.requirement.verification?.kind, "command");

  assert.equal(validateProductOutcomeIndex(index, [{ ...context(), steps: ["Start"] }]).ok, false);
  assert.equal(validateProductOutcomeIndex(index, [{ ...context(), steps: ["Persist"] }]).ok, false, "scoped retry cannot omit an earlier dependency");
  assert.equal(validateProductOutcomeIndex(index, [{ ...context(), planText: "changed bytes" }]).ok, false);
  assert.equal(validateProductOutcomeIndex(index, [{ ...context(), cwd: "C:/other" }]).ok, false);

  const nativeValue = manifest();
  const nativeRows = ["1", "2"].map((ref) => ({
    ref,
    acceptance: {
      items: acceptanceCriteriaFromManifest(nativeValue)
        .filter((criterion) => nativeValue.requirements.find((requirement) => requirement.id === criterion.id)?.stepRef === ref)
        .map((criterion) => ({ ...criterion, state: "pending" as const })),
    },
  }));
  assert.equal(validateProductOutcomeIndex(index, [{ ...context(), rows: nativeRows }]).ok, true);
  const weakenedRows = JSON.parse(JSON.stringify(nativeRows));
  weakenedRows[0].acceptance.items[0].check.exitCode = 1;
  assert.equal(validateProductOutcomeIndex(index, [{ ...context(), rows: weakenedRows }]).ok, false);

  const weakenedRequirements = REQUIREMENTS.map((requirement) =>
    requirement.id === "R1"
      ? { ...requirement, verification: { kind: "command" as const, cwd: CWD, argv: [process.execPath, "--test"], exitCode: 1 } }
      : requirement,
  );
  const weakened = manifest("m1", PLAN, weakenedRequirements);
  assert.equal(validateProductOutcomeIndex(index, [context(weakened)]).ok, false);
});

test("two goals with one command and partial subchecks remain unknown", () => {
  const index = twoGoalIndex();
  const candidateValue = candidate(index);
  const batchId = productBatchId(candidateValue.candidate, candidateValue.companion);
  const one = evaluateProductBatch({
    candidate: candidateValue.candidate,
    companion: candidateValue.companion,
    observations: [observation("check-startup", candidateValue)],
    at: 20,
  });
  assert.ok(one.ok);
  assert.equal(one.value.outcomes.startup, "verified");
  assert.equal(one.value.outcomes.persistence, "unknown");
  assert.equal(one.value.state, "incomplete");
  assert.equal(one.value.batchId, batchId);

  const combined = outcomeIndex([{
    outcomeId: "combined",
    text: "Startup and persistence together",
    checks: [
      { checkId: "check-startup", milestoneId: "m1", requirementId: "R1" },
      { checkId: "check-persistence", milestoneId: "m1", requirementId: "R2" },
    ],
  }]);
  const combinedCandidate = candidate(combined);
  const partial = evaluateProductBatch({
    candidate: combinedCandidate.candidate,
    companion: combinedCandidate.companion,
    observations: [observation("check-startup", combinedCandidate)],
  });
  assert.ok(partial.ok);
  assert.equal(partial.value.outcomes.combined, "unknown", "a passed sibling cannot hide a missing subcheck");
  const clean = evaluateProductBatch({
    candidate: combinedCandidate.candidate,
    companion: combinedCandidate.companion,
    observations: [
      observation("check-startup", combinedCandidate),
      observation("check-persistence", combinedCandidate),
    ],
  });
  assert.ok(clean.ok);
  assert.equal(clean.value.state, "complete");
});

test("clean product batch restores; stale, malformed, and user-claimed success cannot certify it", () => {
  const index = twoGoalIndex();
  const candidateValue = candidate(index);
  const observations = [
    observation("check-startup", candidateValue),
    observation("check-persistence", candidateValue),
  ];
  const clean = evaluateProductBatch({
    candidate: candidateValue.candidate,
    companion: candidateValue.companion,
    observations,
    at: 30,
  });
  assert.ok(clean.ok);
  assert.equal(clean.value.state, "complete");
  assert.doesNotMatch(JSON.stringify(clean.value.evidence), /--test|node_modules|secret-argv/);
  const restored = restoreProjectEvaluation(JSON.parse(JSON.stringify(clean.value)));
  assert.ok(restored);
  assert.equal(restored.state, "complete");

  const stale = evaluateProject({
    candidate: { ...candidateValue.candidate, candidateDigest: "changed-build" },
    criteria: clean.value.criteria,
    evidence: clean.value.evidence,
    strict: true,
    batchId: clean.value.batchId,
    product: clean.value.product,
  });
  assert.equal(stale.state, "incomplete");
  assert.equal(stale.outcomes.startup, "unknown");

  const alteredSummary = JSON.parse(JSON.stringify(clean.value));
  alteredSummary.summary.verified = 0;
  assert.equal(restoreProjectEvaluation(alteredSummary), undefined);
  const alteredState = JSON.parse(JSON.stringify(clean.value));
  alteredState.state = "incomplete";
  assert.equal(restoreProjectEvaluation(alteredState), undefined);
  const duplicated = JSON.parse(JSON.stringify(clean.value));
  duplicated.evidence.push({ ...duplicated.evidence[0] });
  assert.equal(restoreProjectEvaluation(duplicated), undefined);
  const orphaned = JSON.parse(JSON.stringify(clean.value));
  orphaned.evidence[0].criterionId = "orphan";
  assert.equal(restoreProjectEvaluation(orphaned), undefined);
  const mismatched = JSON.parse(JSON.stringify(clean.value));
  mismatched.evidence[0].batchId = "another-batch";
  assert.equal(restoreProjectEvaluation(mismatched), undefined);

  const feedback = evaluateProductBatch({
    candidate: candidateValue.candidate,
    companion: candidateValue.companion,
    observations: [
      observation("check-startup", candidateValue, "user-feedback", { detail: "user says it works" }),
      observation("check-persistence", candidateValue),
    ],
  });
  assert.ok(feedback.ok);
  assert.equal(feedback.value.outcomes.startup, "unknown");
  assert.equal(feedback.value.evidence.find((entry) => entry.checkId === "check-startup")?.origin, "user-feedback");
  assert.equal(feedback.value.state, "incomplete");
});

test("runner failure, unsupported driver, assertion failure and user friction stay distinct", () => {
  const index = twoGoalIndex();
  const candidateValue = candidate(index);
  const evaluated = evaluateProductBatch({
    candidate: candidateValue.candidate,
    companion: candidateValue.companion,
    observations: [
      observation("check-startup", candidateValue, "runner-failed"),
      observation("check-persistence", candidateValue, "assertion-failed"),
    ],
  });
  assert.ok(evaluated.ok);
  assert.equal(evaluated.value.outcomes.startup, "unknown");
  assert.equal(evaluated.value.outcomes.persistence, "failed");
  assert.equal(evaluated.value.evidence.find((entry) => entry.checkId === "check-startup")?.observation, "runner-failed");
  assert.equal(evaluated.value.evidence.find((entry) => entry.checkId === "check-persistence")?.observation, "assertion-failed");
  const unsupported = evaluateProductBatch({
    candidate: candidateValue.candidate,
    companion: candidateValue.companion,
    observations: [observation("check-startup", candidateValue, "unsupported")],
  });
  assert.ok(unsupported.ok);
  assert.equal(unsupported.value.outcomes.startup, "unsupported");
});

test("large same-size input changes are visible and missing or escaping inputs are unknown", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "product-evidence-"));
  try {
    const file = path.join(root, "large.bin");
    fs.writeFileSync(file, Buffer.alloc(2 * 1024 * 1024 + 17, "a"));
    const first = fingerprintProductFiles({ root, files: ["large.bin"] });
    assert.ok(first.ok);
    fs.writeFileSync(file, Buffer.alloc(2 * 1024 * 1024 + 17, "b"));
    const second = fingerprintProductFiles({ root, files: ["large.bin"] });
    assert.ok(second.ok);
    assert.notEqual(second.value.digest, first.value.digest, "same-size content change must change identity");
    fs.rmSync(file);
    assert.equal(fingerprintProductFiles({ root, files: ["large.bin"] }).ok, false);
    assert.equal(fingerprintProductFiles({ root, files: ["../outside"] }).ok, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("missing artifacts fail closed and frozen runner policy matches argv, cwd, fixture and checker", () => {
  const single = manifest("m1", "1. Start\n", [REQUIREMENTS[0]!]);
  const index = outcomeIndex([{
    outcomeId: "startup",
    text: "Startup works",
    checks: [{
      checkId: "check-startup",
      milestoneId: "m1",
      requirementId: "R1",
      artifactDigest: ARTIFACT.sha256,
    }],
  }], [context(single, "1. Start\n")]);
  const policyDigest = "f".repeat(64);
  const registry = createProductRunnerRegistry({
    fixtureRevision: "fixture-1",
    policyDigest,
    definitions: [{
      checkId: "check-startup",
      argv: [process.execPath, "--test"],
      cwd: CWD,
      expectedExitCode: 0,
      permittedBinary: process.execPath,
      checkerRevision: "checker-1",
    }],
  });
  assert.ok(registry.ok);
  const candidateValue = candidate(index, {
    fixtureRevision: "fixture-1",
    policyDigest,
    runnerRegistryDigest: registry.value.digest,
  });
  const missing = evaluateProductBatch({
    candidate: candidateValue.candidate,
    companion: candidateValue.companion,
    observations: [observation("check-startup", candidateValue, "passed", { artifact: undefined })],
  });
  assert.ok(missing.ok);
  assert.equal(missing.value.outcomes.startup, "unknown");
  assert.equal(missing.value.state, "incomplete");
  const wrongOutput = evaluateProductBatch({
    candidate: candidateValue.candidate,
    companion: candidateValue.companion,
    observations: [observation("check-startup", candidateValue, "passed", { outputSha256: "b".repeat(64) })],
    expectedOutputs: { "check-startup": "c".repeat(64) },
  });
  assert.ok(wrongOutput.ok);
  assert.equal(wrongOutput.value.outcomes.startup, "unknown");

  const resolved = resolveProductRunner(
    registry.value,
    index.outcomes[0]!.checks[0]!,
    candidateValue.companion.metadata,
    CWD,
  );
  assert.ok(resolved.ok);
  const invocation = productRunnerInvocation(resolved.value);
  assert.deepEqual(invocation.argv, [process.execPath, "--test"]);
  assert.deepEqual(invocation.env, {});
  assert.equal(resolveProductRunner(registry.value, index.outcomes[0]!.checks[0]!, candidateValue.companion.metadata, "C:/wrong").ok, false);
  const withUnexpectedField = JSON.parse(JSON.stringify(registry.value));
  withUnexpectedField.definitions[0].secretArgv = "must-not-be-normalized-away";
  assert.equal(parseProductRunnerRegistry(withUnexpectedField).ok, false);
});

test("trusted registry reads are bounded and refuse checkout-local storage", () => {
  const registry = createProductRunnerRegistry({
    fixtureRevision: "fixture-1",
    policyDigest: "f".repeat(64),
    definitions: [{
      checkId: "check-startup",
      argv: [process.execPath, "--test"],
      cwd: CWD,
      expectedExitCode: 0,
      permittedBinary: process.execPath,
      checkerRevision: "checker-1",
    }],
  });
  assert.ok(registry.ok);
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "product-registry-workspace-"));
  const outside = path.join(path.dirname(workspace), `${path.basename(workspace)}-registry.json`);
  try {
    fs.writeFileSync(outside, JSON.stringify(registry.value));
    assert.equal(readProductRunnerRegistry({ filePath: outside, workspace }).ok, true);
    const inside = path.join(workspace, "runner-registry.json");
    fs.writeFileSync(inside, JSON.stringify(registry.value));
    assert.equal(readProductRunnerRegistry({ filePath: inside, workspace }).ok, false);
  } finally {
    fs.rmSync(outside, { force: true });
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test("Director restore drops a product pass after reviewed manifest substitution", () => {
  const first = manifest("m1", "1. Start\n", [REQUIREMENTS[0]!]);
  const second = manifest("m2", "1. Persist\n", [{ ...REQUIREMENTS[1]!, stepRef: "1", stepText: "Persist", dependsOn: undefined }]);
  const contexts = [context(first, "1. Start\n"), context(second, "1. Persist\n")];
  const index = outcomeIndex([{
    outcomeId: "combined",
    text: "Both milestones work",
    checks: [
      { checkId: "check-startup", milestoneId: "m1", requirementId: "R1" },
      { checkId: "check-persistence", milestoneId: "m2", requirementId: "R2" },
    ],
  }], contexts);
  const goal = createGoalRevision({
    revision: 1,
    content: {
      statement: "Ship both milestones",
      constraints: [],
      successCriteria: ["Both milestones work"],
      exclusions: [],
      priorities: [],
      unresolvedDecisions: [],
    },
    actor: "human",
    source: "test/restore",
    at: 1,
  });
  assert.ok(goal.ok);
  const project = createDirectorProjectRecord({
    projectId: "project-restore",
    goal: goal.value,
    roadmap: {
      path: "/roadmap.md",
      digest: "2".repeat(64),
      milestoneIds: ["m1", "m2"],
      dependencies: {},
    },
    approval: { decisionId: "approval-1", planHash: "2".repeat(64), approvedAt: 1 },
  });
  assert.ok(project.ok, project.ok ? "" : project.reason);
  const candidateValue = candidate(index, { goalDigest: project.value.goal.digest });
  const clean = evaluateProductBatch({
    candidate: candidateValue.candidate,
    companion: candidateValue.companion,
    observations: [
      observation("check-startup", candidateValue),
      observation("check-persistence", candidateValue),
    ],
  });
  assert.ok(clean.ok);
  const base = createDirectorRun({
    runId: "run-restore",
    roadmapPath: "/roadmap.md",
    roadmapHash: "2".repeat(64),
    gate: "roadmap",
    project: project.value,
    createdAt: 1,
  });
  const bound = bindMilestones(base, contexts.map((_, index) => ({ text: `Milestone ${index + 1}` })), { maxMilestones: 4 });
  assert.ok(bound.ok);
  const run: DirectorRun = {
    ...bound.value,
    rows: bound.value.rows.map((row, index) => ({
      ...row,
      milestoneId: contexts[index]!.milestoneId,
      acceptanceManifest: contexts[index]!.manifest,
      status: "accepted",
    })),
    projectEvaluation: clean.value,
    phase: "complete",
  };
  const restored = restoreDirectorRunOutcome(JSON.parse(JSON.stringify(run)));
  assert.equal(restored.kind, "restored");
  if (restored.kind === "restored") {
    assert.equal(restored.run.projectEvaluation?.state, "complete");
  }

  const substituted = manifest("m2", "1. Different\n", [{ ...REQUIREMENTS[1]!, stepRef: "1", stepText: "Different", dependsOn: undefined }]);
  const tampered = JSON.parse(JSON.stringify(run));
  tampered.rows[1].acceptanceManifest = substituted;
  const afterSubstitution = restoreDirectorRunOutcome(tampered);
  assert.equal(afterSubstitution.kind, "restored");
  if (afterSubstitution.kind === "restored") {
    assert.equal(afterSubstitution.run.projectEvaluation, undefined);
    assert.notEqual(afterSubstitution.run.phase, "complete");
  }
});

test("multiple milestone manifests support one-to-many coverage without masking an integrated failure", () => {
  const first = manifest("m1", "1. Start\n", [REQUIREMENTS[0]!]);
  const second = manifest("m2", "1. Persist\n", [{ ...REQUIREMENTS[1]!, stepRef: "1", stepText: "Persist", dependsOn: undefined }]);
  const contexts = [context(first, "1. Start\n"), context(second, "1. Persist\n")];
  const index = outcomeIndex([{
    outcomeId: "combined",
    text: "Both milestones work",
    checks: [
      { checkId: "check-startup", milestoneId: "m1", requirementId: "R1" },
      { checkId: "check-persistence", milestoneId: "m2", requirementId: "R2" },
    ],
  }], contexts);
  const candidateValue = candidate(index);
  const clean = evaluateProductBatch({
    candidate: candidateValue.candidate,
    companion: candidateValue.companion,
    observations: [
      observation("check-startup", candidateValue),
      observation("check-persistence", candidateValue),
    ],
  });
  assert.ok(clean.ok);
  assert.equal(clean.value.state, "complete");
  const run = runForValidation(index, candidateValue, contexts);
  assert.equal(validateProductEvaluationForRun(run, clean.value).ok, true);

  const failed = evaluateProductBatch({
    candidate: candidateValue.candidate,
    companion: candidateValue.companion,
    observations: [
      observation("check-startup", candidateValue),
      observation("check-persistence", candidateValue, "assertion-failed"),
    ],
  });
  assert.ok(failed.ok);
  assert.equal(failed.value.state, "incomplete", "a complete reviewed roster does not override an integrated failure");
  assert.equal(validateProductEvaluationForRun(run, failed.value).ok, true);

  const substituted = manifest("m2", "1. Different\n", [{ ...REQUIREMENTS[1]!, stepRef: "1", stepText: "Different", dependsOn: undefined }]);
  const substitutedRun = runForValidation(index, candidateValue, [contexts[0]!, context(substituted, "1. Different\n")]);
  assert.equal(validateProductEvaluationForRun(substitutedRun, clean.value).ok, false);
});

test("healthy product checkpoints do not consume failed-repair evaluation attempts", () => {
  const first = manifest("m1", PLAN, [REQUIREMENTS[0]!]);
  const contexts = [context(first, PLAN)];
  const index = outcomeIndex([{
    outcomeId: "startup",
    text: "Startup works",
    checks: [{ checkId: "check-startup", milestoneId: "m1", requirementId: "R1" }],
  }], contexts);
  const goalDigest = "d".repeat(64);
  const baseRun = {
    project: {
      goal: { revision: 1, digest: goalDigest },
      productBrief: { brief: { digest: "brief-1" } },
    },
    rows: contexts.map((entry) => ({
      ref: "1",
      milestoneId: entry.milestoneId,
      acceptanceManifest: entry.manifest,
      status: "accepted",
    })),
  } as unknown as DirectorRun;
  const candidateValue = candidate(index, {
    goalDigest,
    scenarioDigest: productScenarioDigest(baseRun),
  });
  const clean = evaluateProductBatch({
    candidate: candidateValue.candidate,
    companion: candidateValue.companion,
    observations: [observation("check-startup", candidateValue)],
    at: 20,
  });
  assert.ok(clean.ok);
  if (!clean.ok) return;
  const run = {
    ...baseRun,
    version: 2 as const,
    runId: "run-product-budget",
    roadmapPath: "/p/roadmap.md",
    roadmapHash: "roadmap-1",
    gate: "roadmap" as const,
    phase: "running" as const,
    createdAt: 1,
    updatedAt: 1,
  } as DirectorRun;
  const admitted = reduceDirectorSupervisor(createDirectorSupervisorRecord(run), {
    type: "evaluation_admitted",
    batch: {
      batchId: clean.value.batchId!,
      runId: run.runId,
      ownerSession: "session-1",
      branchIdentity: "branch-1",
      generation: 1,
      goalDigest,
      roadmapDigest: run.roadmapHash,
      candidateDigest: candidateValue.candidate.candidateDigest,
      manifestDigest: productScenarioDigest(run),
      remainingBudget: 3,
    },
    at: 21,
  });
  assert.ok(admitted.ok);
  if (!admitted.ok) return;
  const claim = directorEvaluationClaim({
    ...admitted.record.evaluation!,
    inFlightJobId: "job-1",
    attempt: 1,
    cursor: "cursor-1",
  });
  assert.ok(claim);
  const claimed = reduceDirectorSupervisor(admitted.record, {
    type: "evaluation_job_claimed",
    claim,
    at: 22,
  });
  assert.ok(claimed.ok);
  if (!claimed.ok) return;
  const result = { ...claim, evaluation: clean.value, evidenceRefs: ["evidence:1"] };
  const closed = reduceDirectorSupervisor(claimed.record, {
    type: "evaluation_result_recorded",
    result,
    at: 23,
  });
  assert.ok(closed.ok);
  if (!closed.ok) return;
  assert.equal(closed.record.run.projectEvaluation?.state, "complete");
  assert.equal(closed.record.run.evaluationAttempts, undefined);
  const duplicate = reduceDirectorSupervisor(closed.record, {
    type: "evaluation_result_recorded",
    result,
    at: 24,
  });
  assert.ok(duplicate.ok);
  if (!duplicate.ok) return;
  assert.equal(duplicate.changed, false);
  assert.equal(duplicate.record.run.evaluationAttempts, undefined);
});
