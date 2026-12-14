#!/usr/bin/env node
/**
 * eval-orchestrator-performance.mjs — offline Orchestrator performance report.
 *
 * Usage:
 *   node scripts/eval-orchestrator-performance.mjs <recorder-export.json> [options]
 *
 * Options:
 *   --json <path>       Write the deterministic evaluation object as JSON.
 *   --markdown <path>   Write the human report as markdown.
 *   --print             Print the evaluation object to stdout.
 *   --baseline <path>   Assert this export's evaluation equals a prior export.
 *                       A mismatch prints every diverging field and exits 1.
 *   --help, -h          Print this header and exit 0.
 *
 * Exit codes:
 *   0  evaluation produced (and the baseline matched, when requested)
 *   1  baseline assertion mismatch
 *   2  invalid CLI arguments
 *   3  unreadable input, unparseable JSON, or an unsupported document version
 *
 * What it reads:
 *   A recorder export only. The script never instantiates a session, SDK or
 *   provider, never writes the input file, and its output depends only on the
 *   input bytes: no clocks, random values or locale formatting.
 *
 * Relationship to the other offline tool:
 *   `scripts/audit-orchestrator-loops.mjs` audits Pi session JSONL and asserts
 *   one fixed cutoff snapshot; it cannot compare two recorder exports. This is
 *   a separate evidence surface that reuses that tool's CONTRACT (read-only,
 *   deterministic, documented exit codes), not its code.
 *
 * Wall clock is never proven compute. A recorded span is an observed interval;
 * a missing clock or duration is reported as unknown, never as zero.
 *
 * Tests: node --test scripts/eval-orchestrator-performance.test.mjs
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..");
const WORKFLOW_DIR = join(ROOT, "agent", "extensions", "workflow");

class UsageError extends Error {}
class InputError extends Error {}

export function parseArgs(argv) {
  const options = {
    input: undefined,
    json: undefined,
    markdown: undefined,
    baseline: undefined,
    print: false,
    help: false,
  };
  const valueOf = (index, flag) => {
    const value = argv[index + 1];
    if (!value || value.startsWith("--")) {
      throw new UsageError(`${flag} needs a value`);
    }
    return value;
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--json") {
      if (options.json !== undefined) {
        throw new UsageError("--json was given more than once");
      }
      options.json = valueOf(index, arg);
      index += 1;
    } else if (arg === "--markdown") {
      if (options.markdown !== undefined) {
        throw new UsageError("--markdown was given more than once");
      }
      options.markdown = valueOf(index, arg);
      index += 1;
    } else if (arg === "--baseline") {
      if (options.baseline !== undefined) {
        throw new UsageError("--baseline was given more than once");
      }
      options.baseline = valueOf(index, arg);
      index += 1;
    } else if (arg === "--print") {
      if (options.print) throw new UsageError("--print was given more than once");
      options.print = true;
    } else if (arg === "--help" || arg === "-h") {
      options.help = true;
    } else if (arg.startsWith("--")) {
      throw new UsageError(`unknown argument "${arg}"`);
    } else if (options.input === undefined) {
      options.input = arg;
    } else {
      throw new UsageError(`unexpected extra argument "${arg}"`);
    }
  }
  if (!options.help && options.input === undefined) {
    throw new UsageError("a recorder export path is required");
  }
  return options;
}

async function loadModules() {
  const perf = await import(
    pathToFileURL(join(WORKFLOW_DIR, "orchestrator-perf.ts")).href
  );
  const evalModule = await import(
    pathToFileURL(join(WORKFLOW_DIR, "orchestrator-perf-eval.ts")).href
  );
  return { perf, evalModule };
}

function loadDocument(perf, file) {
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    throw new InputError(`cannot read ${file}: ${error.message}`);
  }
  let value;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new InputError(`cannot parse ${file}: ${error.message}`);
  }
  const document = perf.importPerfDocument(value);
  if (!document) {
    throw new InputError(
      `${file} is not a supported recorder document (bad version, phase or outcome)`,
    );
  }
  return document;
}

function writeIfRequested(file, content) {
  if (!file) return;
  mkdirSync(dirname(resolve(file)), { recursive: true });
  writeFileSync(file, content, "utf8");
}

export async function main(argv = process.argv.slice(2)) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    if (error instanceof UsageError) {
      console.error(`error: ${error.message}`);
      console.error(
        "usage: eval-orchestrator-performance.mjs <recorder-export.json> [--json out.json] [--markdown out.md] [--baseline base.json] [--print]",
      );
      return 2;
    }
    throw error;
  }
  if (options.help) {
    console.log(
      readFileSync(fileURLToPath(import.meta.url), "utf8")
        .split("*/")[0]
        .replace(/^#!.*\n/, ""),
    );
    return 0;
  }

  return (async () => {
    const { perf, evalModule } = await loadModules();
    let document;
    try {
      document = loadDocument(perf, options.input);
    } catch (error) {
      if (error instanceof InputError) {
        console.error(`error: ${error.message}`);
        return 3;
      }
      throw error;
    }
    const evaluation = evalModule.evaluatePerfDocument(document);
    const markdown = evalModule.renderPerfMarkdown(
      evaluation,
      options.input,
    );
    const json = `${JSON.stringify(evaluation, null, 2)}\n`;

    writeIfRequested(options.json, json);
    writeIfRequested(options.markdown, markdown);
    if (options.print) process.stdout.write(json);
    else if (!options.json && !options.markdown) process.stdout.write(markdown);

    if (options.baseline !== undefined) {
      let baselineDocument;
      try {
        baselineDocument = loadDocument(perf, options.baseline);
      } catch (error) {
        if (error instanceof InputError) {
          console.error(`error: ${error.message}`);
          return 3;
        }
        throw error;
      }
      const baseline = evalModule.evaluatePerfDocument(baselineDocument);
      const divergences = evalModule.comparePerfEvaluations(
        evaluation,
        baseline,
      );
      if (divergences.length > 0) {
        console.error(
          `baseline mismatch: ${divergences.length} field(s) differ from ${options.baseline}`,
        );
        for (const divergence of divergences) {
          console.error(
            `  ${divergence.scope} ${divergence.name}.${divergence.field}: current=${String(divergence.current)} baseline=${String(divergence.baseline)}`,
          );
        }
        return 1;
      }
    }
    return 0;
  })().catch((error) => {
    console.error(`error: ${error instanceof Error ? error.message : String(error)}`);
    return 3;
  });
}

const invokedDirectly =
  Boolean(process.argv[1]) &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (invokedDirectly) {
  void main().then((code) => {
    process.exitCode = code;
  });
}
