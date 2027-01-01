import assert from "node:assert/strict";
import test from "node:test";

import {
  acceptanceCriteriaFromManifest,
  createAcceptanceManifest,
  parseAcceptanceManifest,
  validateAcceptanceManifestRoster,
} from "./acceptance-manifest.ts";
import { buildWorkflowReport, parseWorkflowReport } from "./director-protocol.ts";
import { createOrchestratorRun, restoreOrchestratorRun } from "./orchestrator-run.ts";

const plan = "# Arbitrary heading\n\n1. First row\n2. Second row\n";
const requirements = [
  {
    id: "R1",
    stepRef: "1",
    stepText: "First row",
    outcome: "Implement the first row",
    verification: { kind: "command" as const, cwd: "C:/repo", argv: ["node", "--test"], exitCode: 0 },
  },
  {
    id: "R2",
    stepRef: "2",
    stepText: "Second row",
    outcome: "Review the second row",
    dependsOn: ["1"],
    verification: { kind: "review" as const, reviewId: "review-1" },
  },
];

function manifest() {
  return createAcceptanceManifest({
    planPath: "C:/repo/.pi/plans/plan.md",
    planText: plan,
    planBodyText: plan,
    planHash: "short",
    planHashBody: "body-short",
    roadmapRevision: 2,
    milestoneId: "M1",
    requirements,
  });
}

test("acceptance manifest binds exact bytes and canonical requirement order", () => {
  const value = manifest();
  const parsed = parseAcceptanceManifest(value);
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  assert.equal(parsed.value.planSha256.length, 64);
  assert.equal(parsed.value.digest, value.digest);
  assert.deepEqual(
    acceptanceCriteriaFromManifest(value).map((item) => item.id),
    ["R1", "R2"],
  );
  const reordered = createAcceptanceManifest({
    planPath: value.planPath,
    planText: plan,
    planBodyText: plan,
    planHash: value.planHash,
    planHashBody: value.planHashBody,
    roadmapRevision: 2,
    milestoneId: "M1",
    requirements: [...requirements].reverse(),
  });
  assert.equal(reordered.digest, value.digest, "mapping order is not authority");
});

test("acceptance manifest rejects companion tampering and missing legacy proof", () => {
  const value = manifest();
  const tampered = { ...value, requirements: value.requirements.slice(0, 1) };
  assert.equal(parseAcceptanceManifest(tampered).ok, false);
  assert.equal(parseAcceptanceManifest({ ...value, digest: "0".repeat(64) }).ok, false);
  assert.equal(parseAcceptanceManifest(undefined).ok, false);
  assert.equal(parseAcceptanceManifest({ ...value, version: 2 }).ok, false);
});

test("acceptance manifest rejects duplicate ids, omitted rows and substituted inline text", () => {
  const value = manifest();
  // Creation normalizes but does not silently rename duplicate IDs.
  assert.throws(() => createAcceptanceManifest({
    planPath: value.planPath,
    planText: plan,
    requirements: [requirements[0]!, { ...requirements[0]!, stepRef: "2", stepText: "Second row" }],
  }), /duplicate requirement id/);
  assert.equal(validateAcceptanceManifestRoster(value, ["First row"]).ok, false);
  assert.equal(validateAcceptanceManifestRoster(value, ["Substituted", "Second row"]).ok, false);
  assert.deepEqual(validateAcceptanceManifestRoster(value, ["First row", "Second row"]), { ok: true });
});

test("native run and report preserve the manifest and refuse weakened restore coverage", () => {
  const value = manifest();
  const run = createOrchestratorRun({
    title: "reviewed",
    planPath: value.planPath,
    acceptanceManifest: value,
    steps: [
      { text: "First row" },
      { text: "Second row", dependsOn: ["1"] },
    ],
    now: 1,
  });
  assert.equal(run.acceptanceManifest?.digest, value.digest);
  assert.deepEqual(run.rows[0]?.acceptance.items.map((item) => item.id), ["R1"]);
  assert.deepEqual(run.rows[1]?.acceptance.items.map((item) => item.id), ["R2"]);
  const restored = restoreOrchestratorRun(JSON.parse(JSON.stringify(run)));
  assert.equal(restored?.acceptanceManifest?.digest, value.digest);
  const weakened = JSON.parse(JSON.stringify(run));
  weakened.rows[0].acceptance.items = [];
  assert.equal(restoreOrchestratorRun(weakened), undefined);
  const tampered = JSON.parse(JSON.stringify(run));
  tampered.acceptanceManifest.digest = "0".repeat(64);
  assert.equal(restoreOrchestratorRun(tampered), undefined);
  assert.throws(() => createOrchestratorRun({
    acceptanceManifest: value,
    steps: [{ text: "Substituted" }, { text: "Second row" }],
  }), /substituted step/);

  const report = buildWorkflowReport({
    id: "plan-manifest",
    rootSessionId: "root",
    childKey: "planner",
    role: "planner",
    kind: "plan_ready",
    planPath: value.planPath,
    planHash: value.planHash,
    planHashBody: value.planHashBody,
    reviewVerdict: "approved",
    acceptanceManifest: value,
    summary: "ready",
    createdAt: 1,
  });
  const decoded = parseWorkflowReport(report);
  assert.equal(decoded.ok, true);
  if (decoded.ok) assert.equal(decoded.value.acceptanceManifest?.digest, value.digest);
  assert.equal(parseWorkflowReport({ ...report, acceptanceManifest: { ...value, digest: "0".repeat(64) } }).ok, false);
});

test("acceptance manifest maps commands and review-only obligations without inventing checks", () => {
  const value = manifest();
  const criteria = acceptanceCriteriaFromManifest(value);
  assert.deepEqual(criteria[0]?.check, {
    kind: "command",
    argv: ["node", "--test"],
    exitCode: 0,
  });
  assert.equal(criteria[1]?.check, undefined);
});
