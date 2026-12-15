/**
 * Plan path resolution from a human prompt — pure unit tests.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";

import { planPathsFromText } from "./plan-path-from-text.ts";
import { tmpProject } from "./test-support.ts";

function setup() {
  const { root, cwd } = tmpProject();
  const planA = path.join(cwd, ".pi", "plans", "plan-a.md");
  const planB = path.join(cwd, ".pi", "plans", "plan-b.md");
  fs.mkdirSync(path.dirname(planA), { recursive: true });
  fs.writeFileSync(planA, "# Plan A\n");
  fs.writeFileSync(planB, "# Plan B\n");
  return { root, cwd, planA, planB };
}

test("plan path: absolute and relative paths inside the workspace are accepted", () => {
  const { cwd, planA } = setup();
  assert.deepEqual(planPathsFromText(`continue ${planA}`, cwd), {
    paths: [fs.realpathSync.native(planA)],
    ambiguous: false,
  });
  assert.deepEqual(
    planPathsFromText(
      "pls continue working on .pi/plans/plan-a.md now",
      cwd,
    ),
    { paths: [fs.realpathSync.native(planA)], ambiguous: false },
  );
});

test("plan path: prose around the path is accepted", () => {
  const { cwd, planA } = setup();
  const result = planPathsFromText(
    `pls examine current status and continue working on this plan\n${planA}\nplease go ahead`,
    cwd,
  );
  assert.deepEqual(result.paths, [fs.realpathSync.native(planA)]);
});

test("plan path: escapes, outside paths, non-plan paths and missing files are rejected", () => {
  const { root, cwd } = setup();
  assert.equal(
    planPathsFromText("continue ../outside/.pi/plans/plan.md", cwd).paths.length,
    0,
  );
  assert.equal(
    planPathsFromText(
      `continue ${path.join(root, "outside", ".pi", "plans", "plan.md")}`,
      cwd,
    ).paths.length,
    0,
  );
  assert.equal(planPathsFromText("continue src/index.ts", cwd).paths.length, 0);
  assert.equal(
    planPathsFromText("continue .pi/plans/missing.md", cwd).paths.length,
    0,
  );
});

test("plan path: two distinct plans are reported as ambiguous", () => {
  const { cwd, planA, planB } = setup();
  const result = planPathsFromText(`continue ${planA} and ${planB}`, cwd);
  assert.equal(result.paths.length, 2);
  assert.equal(result.ambiguous, true);
});
