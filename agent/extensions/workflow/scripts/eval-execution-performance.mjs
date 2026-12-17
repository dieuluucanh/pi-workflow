#!/usr/bin/env node
/**
 * Repeatable offline baseline command for matched Direct Build / Orchestrator
 * measurement fixtures. Never instantiates a session or provider.
 *
 * Usage: node --experimental-transform-types scripts/eval-execution-performance.mjs <fixture.json> [--json out.json] [--markdown out.md]
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const argv = process.argv.slice(2);
const input = argv.find((a) => !a.startsWith("--"));
const jsonIndex = argv.indexOf("--json");
const markdownIndex = argv.indexOf("--markdown");
const jsonPath = jsonIndex >= 0 ? argv[jsonIndex + 1] : undefined;
const markdownPath = markdownIndex >= 0 ? argv[markdownIndex + 1] : undefined;
if (!input) {
  console.error("usage: eval-execution-performance.mjs <fixture.json> [--json out.json] [--markdown out.md]");
  process.exit(2);
}
const { importExecutionFixture, evaluateMatchedExecutionPerf, renderMatchedExecutionMarkdown } =
  await import(pathToFileURL(resolve(dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "..", "execution-perf-eval.ts")).href);
let raw;
try {
  raw = JSON.parse(readFileSync(input, "utf8"));
} catch (error) {
  console.error(`error: cannot read ${input}: ${error.message}`);
  process.exit(3);
}
const cases = importExecutionFixture(raw);
if (!cases) {
  console.error(`error: ${input} is not a supported execution performance fixture`);
  process.exit(3);
}
const evaluation = evaluateMatchedExecutionPerf(cases);
const markdown = renderMatchedExecutionMarkdown(evaluation);
if (jsonPath) {
  mkdirSync(dirname(resolve(jsonPath)), { recursive: true });
  writeFileSync(jsonPath, `${JSON.stringify(evaluation, null, 2)}\n`);
}
if (markdownPath) {
  mkdirSync(dirname(resolve(markdownPath)), { recursive: true });
  writeFileSync(markdownPath, markdown);
}
if (!jsonPath && !markdownPath) process.stdout.write(markdown);
process.exit(evaluation.totalRuns > 0 ? 0 : 1);
