#!/usr/bin/env node
/** Repeatable offline recovery evaluation; no provider/session/deployment. */
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const root = process.cwd();
const load = (name) => import(pathToFileURL(path.resolve(root, name)).href);
const { evaluateRecoveryProgram, renderRecoveryEvaluationMarkdown } = await load("execution-recovery-eval.ts");
const { importExecutionFixture } = await load("execution-perf-eval.ts");
const heldout = JSON.parse(fs.readFileSync(path.join(root, "fixtures/recovery-heldout-cases.json"), "utf8"));
const developmentPath = path.join(root, "fixtures/recovery-development-cases.json");
const development = fs.existsSync(developmentPath)
  ? JSON.parse(fs.readFileSync(developmentPath, "utf8")).cases
  : undefined;
const perf = importExecutionFixture(
  JSON.parse(fs.readFileSync(path.join(root, "fixtures/execution-perf-cases.fake.json"), "utf8")),
);
if (!perf) {
  console.error("error: unsupported execution perf fixture");
  process.exit(3);
}
const evaluation = evaluateRecoveryProgram({
  heldout: heldout.cases,
  ...(development ? { development } : {}),
  perfCases: perf,
});
const markdown = renderRecoveryEvaluationMarkdown(evaluation);
const jsonIndex = process.argv.indexOf("--json");
const mdIndex = process.argv.indexOf("--markdown");
if (jsonIndex >= 0 && process.argv[jsonIndex + 1]) {
  const file = process.argv[jsonIndex + 1];
  fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(evaluation, null, 2)}\n`);
}
if (mdIndex >= 0 && process.argv[mdIndex + 1]) {
  const file = process.argv[mdIndex + 1];
  fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  fs.writeFileSync(file, markdown);
}
if (jsonIndex < 0 && mdIndex < 0) process.stdout.write(markdown);
const developmentOk = !evaluation.development || evaluation.development.accuracy >= 0.9;
process.exit(evaluation.heldout.accuracy >= 0.9 && developmentOk ? 0 : 1);
