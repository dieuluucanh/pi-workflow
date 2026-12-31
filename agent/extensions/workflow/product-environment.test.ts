import assert from "node:assert/strict";
import { test } from "node:test";

import {
  decodeProductEnvironmentContract,
  decodeProductEnvironmentIntake,
  dedupeProductEnvironmentPrompts,
  finalizeProductEnvironmentHandoff,
  previewProductEnvironmentIntake,
  renderProductEnvironmentPreview,
  type ProductEnvironmentContract,
  type ProductEnvironmentIntake,
  type ProductEnvironmentResult,
} from "./product-environment.ts";
import {
  bindDirectorProductBrief,
} from "./director-start.ts";
import {
  createDirectorProjectRecord,
  createGoalRevision,
  decodeDirectorProductBrief,
  directorProductBriefGoalContent,
  milestoneIdentity,
  renderDirectorProductBrief,
  validateDirectorProductBriefBinding,
} from "./director-project.ts";
import { planHash } from "./utils.ts";
import { bindMilestones, createDirectorRun } from "./director-run.ts";
import { createDirectorSupervisorRecord } from "./director-supervisor.ts";
import { nextDirectorProgression } from "./director-progression.ts";

function valueOf<T>(result: ProductEnvironmentResult<T>): T {
  assert.ok(result.ok, result.ok ? "" : result.reason);
  return result.value;
}

function localIntake(): ProductEnvironmentIntake {
  return valueOf(decodeProductEnvironmentIntake({
    platform: "linux",
    outcome: "Install and verify locally",
    delivery: "local",
  }));
}

test("local-only synthetic intake expands no cloud capabilities or cloud questions", () => {
  const intake = localIntake();
  assert.equal(intake.contract.mode, "local-only");
  assert.deepEqual(intake.contract.capabilities, []);
  assert.deepEqual(intake.mandatoryQuestions, []);
  const preview = previewProductEnvironmentIntake({
    platform: "linux",
    outcome: "Install and verify locally",
    delivery: "local",
  });
  assert.equal(preview.complete, true);
  assert.equal(preview.mandatoryQuestions.length, 0);
  assert.equal(preview.optionalQuestions.length, 0);
  assert.equal(preview.mandatoryQuestions.some((entry) => /cloud/i.test(entry.question)), false);
  assert.equal(decodeProductEnvironmentIntake({ platform: "linux", outcome: "Missing delivery" }).ok, false);
  assert.ok(renderProductEnvironmentPreview(intake).some((line) => line.includes(intake.contract.digest)));
});

test("private source synthetic answers remain read-only and produce a scoped capability", () => {
  const intake = valueOf(decodeProductEnvironmentIntake({
    platform: "linux",
    outcome: "Read the private source",
    delivery: "local",
    source: {
      owner: "synthetic-owner",
      repo: "synthetic-repo",
      visibility: "private",
      access: "read-only",
    },
  }));
  const source = intake.contract.capabilities.find((entry) => entry.id === "source-read");
  assert.ok(source);
  assert.deepEqual(source.operations, ["read"]);
  assert.equal(source.expectedPrincipal, "scoped-synthetic-owner-synthetic-repo-reader");
  assert.equal(source.target, "synthetic-owner/synthetic-repo");
  assert.equal(source.required, true);
});

test("protected production requires a named reviewer and offers a reduced fallback", () => {
  const intake = valueOf(decodeProductEnvironmentIntake({
    platform: "linux",
    outcome: "Deploy an approved artifact",
    delivery: "production",
    protectedReviewer: "release-manager",
    managedEnvironment: true,
  }));
  const deployment = intake.contract.capabilities.find((entry) => entry.id === "deploy-approved-artifact");
  assert.ok(deployment);
  assert.equal(deployment.reviewer, "release-manager");
  assert.deepEqual(deployment.operations, ["deploy", "read-health", "rollback"]);
  assert.equal(deployment.fallback, "keep-local-package-and-report-delivery-incomplete");
  const missing = decodeProductEnvironmentIntake({
    platform: "linux",
    outcome: "Deploy without a reviewer",
    delivery: "production",
  });
  assert.equal(missing.ok, false);
  const preview = previewProductEnvironmentIntake({
    platform: "linux",
    outcome: "Deploy an approved artifact",
    delivery: "production",
  });
  assert.ok(preview.mandatoryQuestions.some((entry) => /reviewer/i.test(entry.question)));
});

test("implicit services form a bounded dependency graph for a non-local target", () => {
  const intake = valueOf(decodeProductEnvironmentIntake({
    platform: "linux",
    outcome: "Deploy to staging",
    delivery: "staging",
    cloud: {
      provider: "synthetic-cloud",
      account: "synthetic-account",
      region: "synthetic-region",
    },
  }));
  const ids = new Set(intake.contract.capabilities.map((entry) => entry.id));
  for (const id of ["tls", "dns", "storage", "backups", "test-account", "deploy-approved-artifact"]) {
    assert.ok(ids.has(id), id);
  }
  const storage = intake.contract.capabilities.find((entry) => entry.id === "storage");
  assert.deepEqual(storage?.dependsOn, ["tls"]);
  const backups = intake.contract.capabilities.find((entry) => entry.id === "backups");
  assert.deepEqual(backups?.dependsOn, ["storage"]);
});

test("the environment contract is digest-bound into the row 4 product brief and handoff", () => {
  const intake = localIntake();
  const decoded = decodeDirectorProductBrief({
    mission: "Ship locally",
    deliveryTarget: "local",
    outcomes: [{ id: "install", statement: "Install locally" }],
    environmentIntake: {
      platform: "linux",
      outcome: "Install and verify locally",
      delivery: "local",
    },
  });
  assert.ok(decoded.ok, decoded.ok ? "" : decoded.reason);
  const roadmap = "# Roadmap\n\n1. Install\n";
  const roster = [{ text: "Install" }];
  const binding = bindDirectorProductBrief({ brief: decoded.value, planText: roadmap, roster });
  assert.ok(binding.ok, binding.ok ? "" : binding.reason);
  assert.equal(binding.value.brief.environment?.digest, intake.contract.digest);
  assert.ok(validateDirectorProductBriefBinding(binding.value).ok);
  const rendered = renderDirectorProductBrief(binding.value.brief).join("\n");
  assert.ok(rendered.includes(`Environment contract: ${intake.contract.digest}`));
  const goal = createGoalRevision({
    revision: 1,
    content: directorProductBriefGoalContent(binding.value.brief),
    actor: "human",
    source: "handoff/product-environment",
    at: 1,
  });
  assert.ok(goal.ok, goal.ok ? "" : goal.reason);
  const project = createDirectorProjectRecord({
    projectId: "project-environment",
    goal: goal.value,
    roadmap: {
      path: "/synthetic/roadmap.md",
      digest: planHash(roadmap),
      milestoneIds: [milestoneIdentity("Install")],
      dependencies: {},
    },
    approval: {
      decisionId: "product-environment",
      planHash: planHash(roadmap),
      rosterSha256: binding.value.rosterSha256,
      productBriefSha256: binding.value.brief.digest,
      deliveryTarget: binding.value.deliveryTarget,
      outcomeIds: binding.value.outcomeIds,
      approvedAt: 1,
    },
    productBrief: binding.value,
  });
  assert.ok(project.ok, project.ok ? "" : project.reason);
  assert.equal(project.value.approval.productBriefSha256, binding.value.brief.digest);
  assert.equal(project.value.productBrief?.brief.environment?.digest, intake.contract.digest);

  // Simulate the completed synthetic intake/evaluation through the existing
  // Director finalization projection: no later owner message is introduced.
  const run = createDirectorRun({
    runId: "run-environment",
    roadmapPath: "/synthetic/roadmap.md",
    roadmapHash: planHash(roadmap),
    gate: "roadmap",
    project: project.value,
    createdAt: 1,
  });
  const bound = bindMilestones(run, roster, { maxMilestones: 3 });
  assert.ok(bound.ok, bound.ok ? "" : bound.reason);
  const supervisor = createDirectorSupervisorRecord({
    ...bound.value,
    rows: bound.value.rows.map((row) => ({ ...row, status: "accepted" as const })),
    projectEvaluation: {
      version: 1,
      candidate: { projectRevision: 1, workspace: "/synthetic", candidateDigest: "synthetic" },
      at: 2,
      state: "complete",
      criteria: [],
      evidence: [],
      outcomes: {},
      summary: { verified: 1, failed: 0, unknown: 0, unsupported: 0, waived: 0 },
      gaps: [],
    },
  });
  assert.deepEqual(nextDirectorProgression(supervisor), { kind: "finalize", outcome: "complete" });
});

test("completed intake finalizes with zero owner messages and no new questionnaire or assessment", () => {
  const intake = localIntake();
  const finalized = finalizeProductEnvironmentHandoff({
    intake,
    ownerMessages: [],
    questionnaireEntries: [{ status: "answered", id: "old-question" }],
  });
  assert.ok(finalized.ok, finalized.ok ? "" : finalized.reason);
  assert.equal(finalized.value.ownerMessageCount, 0);
  assert.deepEqual(finalized.value.newQuestionnaire, []);
  assert.equal(finalized.value.newHumanAssessment, false);
  assert.equal(finalized.value.humanAssessment, undefined);
  const open = finalizeProductEnvironmentHandoff({
    intake,
    questionnaireEntries: [{
      type: "custom",
      customType: "workflow-child-question",
      data: { status: "open" },
    }],
  });
  assert.equal(open.ok, false);
  const laterOwnerMessage = finalizeProductEnvironmentHandoff({
    intake,
    ownerMessages: ["unexpected later owner message"],
  });
  assert.equal(laterOwnerMessage.ok, false);
});

test("future discovery prompts use the existing questionnaire shape and exact deduplication", () => {
  const preview = previewProductEnvironmentIntake({});
  const prompt = preview.mandatoryQuestions[0];
  assert.ok(prompt);
  assert.deepEqual(dedupeProductEnvironmentPrompts([prompt, { ...prompt }]), [prompt]);
  assert.ok(preview.mandatoryQuestions.every((entry) => Array.isArray(entry.options)));
  assert.ok(preview.mandatoryQuestions[0]?.context?.includes("Known facts:"));
});

test("contract decoding rejects tampering without retaining supplied values", () => {
  const contract: ProductEnvironmentContract = localIntake().contract;
  const tampered = { ...contract, outcome: "changed after approval" };
  const result = decodeProductEnvironmentContract(tampered);
  assert.equal(result.ok, false);
});
