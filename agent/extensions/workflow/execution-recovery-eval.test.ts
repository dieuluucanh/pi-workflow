/** Comparative offline evaluation: accuracy, targets and honest limitations. */
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";

import { evaluateRecoveryProgram, renderRecoveryEvaluationMarkdown } from "./execution-recovery-eval.ts";
import { importExecutionFixture } from "./execution-perf-eval.ts";

test("recovery eval: held-out accuracy meets the deterministic target and reports approval cases separately", () => {
  const heldout = JSON.parse(
    fs.readFileSync(path.join(process.cwd(), "fixtures/recovery-heldout-cases.json"), "utf8"),
  ).cases;
  const development = JSON.parse(
    fs.readFileSync(path.join(process.cwd(), "fixtures/recovery-development-cases.json"), "utf8"),
  ).cases;
  const perfCases = importExecutionFixture(
    JSON.parse(fs.readFileSync(path.join(process.cwd(), "fixtures/execution-perf-cases.fake.json"), "utf8")),
  )!;
  const first = evaluateRecoveryProgram({ heldout, development, perfCases });
  const second = evaluateRecoveryProgram({ heldout, development, perfCases });
  assert.deepEqual(first, second, "offline evaluation is deterministic");
  assert.equal(first.heldout.total, 14, "the held-out split stays frozen");
  assert.ok(first.heldout.accuracy >= 0.9, `accuracy ${first.heldout.accuracy}`);
  assert.ok(first.development, "the development split is evaluated separately");
  assert.ok(first.development!.total >= 18);
  assert.equal(first.development!.errors.length, 0);
  assert.equal(first.development!.accuracy, 1);
  assert.ok((first.heldout.byClass.approval?.total ?? 0) >= 3, "approval cases are evaluated explicitly");
  assert.equal(first.heldout.errors.length, 0);
  assert.ok(first.heldout.confidence95.low <= first.heldout.accuracy);
  assert.ok(first.heldout.confidence95.high >= first.heldout.accuracy);
  const intelligence = first.targets.find((target) => target.name.includes("heldout-disposition"))!;
  assert.equal(intelligence.status, "met");
  const token = first.targets.find((target) => target.name.includes("provider-tokens"))!;
  assert.equal(token.status, "not-measured");
  const live = first.targets.find((target) => target.name.includes("orchestrator-vs-direct"))!;
  assert.equal(live.status, "not-measured");
  const markdown = renderRecoveryEvaluationMarkdown(first);
  assert.match(markdown, /NOT RUN/);
  assert.match(markdown, /Approval|approval/);
  assert.match(markdown, /Development split/);
  assert.equal(markdown.includes("secret-value"), false);
});
