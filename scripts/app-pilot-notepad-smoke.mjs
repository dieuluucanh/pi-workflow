#!/usr/bin/env node
/**
 * AppPilot Notepad smoke — TEST-ONLY, NON-PRODUCTION, DURABILITY-BYPASS.
 *
 * This harness constructs the real `AppPilotSessionRuntime` and the real packaged native
 * helper, but deliberately omits the execution journal: with `undefined #custody` the
 * runtime skips `effectDecision` (`runtime.ts:295/338`). That is an explicit durability
 * bypass for a local effect smoke; it is never release evidence and must not be relabelled
 * as production capture/input. Production `index.ts` always supplies `journalDirectory`.
 *
 * Safety properties:
 *  - The target is a required parameter (`--pid`, `--exe`, or a pre-probed `--identity`);
 *    nothing here hardcodes Notepad.
 *  - Consent is a real human readline confirmation; there is no `--yes`/auto-confirm and
 *    no injected effect backend.
 *  - A missing target/helper/interactive confirmation fails honestly before any effect.
 *  - An `uncertain` native input is reported and never replayed.
 *  - The typed text is never recorded in evidence (length + SHA-256 only).
 *
 * Usage:
 *   node scripts/app-pilot-notepad-smoke.mjs --dry-run
 *   node scripts/app-pilot-notepad-smoke.mjs --pid 1234 [--type "hello"]
 *   node scripts/app-pilot-notepad-smoke.mjs --exe "C:\\Windows\\System32\\notepad.exe"
 */
import { createHash } from "node:crypto";
import { readFile, mkdir, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";
import { AppPilotSessionRuntime, createAppPilotNodeCapabilityFactory } from "../agent/extensions/app-pilot/runtime.ts";
import { windowsNativeHelperPath } from "../agent/extensions/app-pilot/windows-backend.ts";
import {
  buildAuthorizeScope,
  readExecutableDigest,
  resolveTargetIdentity,
  validateTargetIdentityRecord,
} from "../agent/extensions/app-pilot/target-identity.ts";

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "agent", "extensions", "app-pilot");
const DEFAULT_HELPER = windowsNativeHelperPath(PACKAGE_ROOT);

/** Machine-readable label carried by every stdout record and every evidence file. */
export const APP_PILOT_SMOKE_LABEL = Object.freeze({
  harness: "app-pilot-notepad-smoke",
  version: 1,
  production: false,
  nonProduction: true,
  durability: "bypass",
  durabilityBypass: true,
  journal: "omitted",
  durabilityReason: "execution journal deliberately omitted: undefined #custody skips effectDecision; never release durability and never production capture/input",
});

const EXIT = Object.freeze({ ok: 0, usage: 2, target: 3, helper: 4, confirmation: 5, denied: 6, effect: 7, evidence: 8 });

const USAGE = `AppPilot Notepad smoke (TEST-ONLY / NON-PRODUCTION / DURABILITY-BYPASS)

  node scripts/app-pilot-notepad-smoke.mjs --dry-run [--json]
  node scripts/app-pilot-notepad-smoke.mjs (--pid <pid> | --exe <path> | --identity <file>) [options]

Options:
  --dry-run              validate prerequisites and print the plan; no probe, prompt, helper or effect
  --pid <pid>            live target process id (host probe)
  --exe <path>           live target executable (host probe; explores all matching processes)
  --identity <file>      previously probed target identity JSON (digest is re-derived and checked)
  --helper <path>        packaged AppPilot helper (default: ${DEFAULT_HELPER})
  --type <text>          bounded text to type (default: "app-pilot smoke")
  --region x,y,w,h       capture-policy region; repeatable (default: the whole target window)
  --data <name>          approved data name; repeatable (default: visible-window-text)
  --origin <origin>      exact http(s) origin; repeatable (default: none)
  --operations a,b       approved operations (default: observe,capture,type)
  --provider <name>      grant provider label (default: app-pilot-smoke)
  --model <name>         grant model label (default: app-pilot-smoke)
  --lifetime-ms <n>      grant lifetime (default: 60000)
  --evidence-dir <dir>   evidence base directory (default: <tmp>/app-pilot-notepad-smoke-<time>)
  --evidence-out <file>  evidence report path (default: <evidence-dir>/report.json)
  --json                 accepted for symmetry; stdout is always one JSON document
  --help                 print this usage`;

function fail(message) {
  const error = new Error(message);
  error.exitCode = EXIT.usage;
  return error;
}

export function parseArguments(argv) {
  const options = {
    dryRun: false, pid: undefined, executable: undefined, identityFile: undefined, helper: DEFAULT_HELPER,
    text: "app-pilot smoke", regions: [], data: [], origins: [], operations: undefined,
    provider: "app-pilot-smoke", model: "app-pilot-smoke", lifetimeMs: 60_000,
    evidenceDirectory: undefined, evidenceOut: undefined, json: false, help: false,
  };
  const value = (index, flag) => {
    const next = argv[index + 1];
    if (next === undefined || next.startsWith("--")) throw fail(`${flag} requires a value`);
    return next;
  };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    switch (arg) {
      case "--dry-run": options.dryRun = true; break;
      case "--json": options.json = true; break;
      case "--help": case "-h": options.help = true; break;
      case "--pid": { const raw = value(index++, arg); const pid = Number(raw); if (!Number.isSafeInteger(pid) || pid <= 0) throw fail("--pid must be a positive integer"); options.pid = pid; break; }
      case "--exe": options.executable = path.resolve(value(index++, arg)); break;
      case "--identity": options.identityFile = path.resolve(value(index++, arg)); break;
      case "--helper": options.helper = path.resolve(value(index++, arg)); break;
      case "--type": options.text = value(index++, arg); break;
      case "--region": {
        const raw = value(index++, arg).split(",").map((part) => Number(part.trim()));
        if (raw.length !== 4 || !raw.every(Number.isSafeInteger)) throw fail("--region must be x,y,width,height integers");
        options.regions.push({ x: raw[0], y: raw[1], width: raw[2], height: raw[3] });
        break;
      }
      case "--data": options.data.push(value(index++, arg)); break;
      case "--origin": options.origins.push(value(index++, arg)); break;
      case "--operations": options.operations = value(index++, arg).split(",").map((part) => part.trim()).filter(Boolean); break;
      case "--provider": options.provider = value(index++, arg); break;
      case "--model": options.model = value(index++, arg); break;
      case "--lifetime-ms": { const raw = Number(value(index++, arg)); if (!Number.isSafeInteger(raw)) throw fail("--lifetime-ms must be an integer"); options.lifetimeMs = raw; break; }
      case "--evidence-dir": options.evidenceDirectory = path.resolve(value(index++, arg)); break;
      case "--evidence-out": options.evidenceOut = path.resolve(value(index++, arg)); break;
      default: throw fail(`unknown argument: ${arg}`);
    }
  }
  if (options.text.length > 512 || /[\u0000-\u001f\u007f]/u.test(options.text)) throw fail("--type must be 1..512 characters without control characters");
  if (options.pid !== undefined && options.executable !== undefined) throw fail("supply either --pid or --exe, not both");
  if (options.identityFile && (options.pid !== undefined || options.executable !== undefined)) throw fail("supply --identity or --pid/--exe, not both");
  if (options.pid === undefined && options.executable === undefined && options.identityFile === undefined && !options.dryRun) throw fail("a live run requires --pid, --exe or --identity");
  return options;
}

function record(extra) {
  return Object.freeze({ ...APP_PILOT_SMOKE_LABEL, ...extra });
}

function textDigest(text) {
  return Object.freeze({ length: text.length, sha256: createHash("sha256").update(text, "utf8").digest("hex"), recorded: false });
}

async function helperStatus(helper) {
  try {
    const info = await stat(helper);
    return { path: helper, present: info.isFile(), bytes: info.isFile() ? info.size : 0 };
  } catch { return { path: helper, present: false, bytes: 0 }; }
}

/** Resolve the target identity without performing any effect. */
async function resolveIdentity(options) {
  if (options.identityFile) {
    let parsed;
    try { parsed = JSON.parse(await readFile(options.identityFile, "utf8")); }
    catch { return { ok: false, code: "IDENTITY_RECORD_UNREADABLE", message: "target identity file could not be read" }; }
    const validated = validateTargetIdentityRecord(parsed);
    if (!validated.ok) return validated;
    const digest = await readExecutableDigest(validated.identity.executable);
    if (!digest.ok) return digest;
    if (digest.sha256 !== validated.identity.executableSha256) return { ok: false, code: "TARGET_DIGEST_MISMATCH", message: "supplied target identity digest does not match the current executable image" };
    return { ok: true, identity: validated.identity, source: "supplied-record" };
  }
  const resolved = await resolveTargetIdentity({ ...(options.pid !== undefined ? { processId: options.pid } : {}), ...(options.executable !== undefined ? { executable: options.executable } : {}) });
  if (!resolved.ok) return resolved;
  return { ok: true, identity: resolved.identity, source: "host-probe" };
}

function authorizeSummary(scope) {
  const policy = scope.capturePolicy;
  return Object.freeze({
    appId: scope.appId,
    data: Object.freeze([...scope.data]),
    origins: Object.freeze([...scope.origins]),
    operations: Object.freeze([...scope.operations]),
    capturePolicyBounds: policy ? Object.freeze({ ...policy.bounds }) : null,
    capturePolicyRegionCount: policy ? policy.regions.length : 0,
    lifetimeMs: scope.lifetimeMs,
    executableDigestInScope: false,
  });
}

function targetSummary(identity, source) {
  return Object.freeze({
    processId: identity.processId,
    processStartTime: identity.processStartTime,
    processStartIso: identity.processStartIso,
    executable: identity.executable,
    executableSha256: identity.executableSha256,
    windowHandle: identity.windowHandle,
    bounds: Object.freeze({ ...identity.bounds }),
    identitySource: source,
  });
}

/** Real human confirmation. There is no auto-confirm path; only the literal "yes" grants. */
export function createHumanConfirm(input = process.stdin, output = process.stderr) {
  return async function confirm(prompt) {
    if (!input.isTTY) return false;
    output.write(`\n${prompt.title}\n\n${prompt.message}\n\nType "yes" to authorize this exact target and effects: `);
    const line = readline.createInterface({ input, output, terminal: false });
    try {
      const answer = await new Promise((resolve) => { line.once("line", resolve); line.once("close", () => resolve("")); });
      return String(answer).trim().toLowerCase() === "yes";
    } finally { line.close(); }
  };
}

async function writeReport(reportFile, report, fallbackDirectory) {
  const file = reportFile ?? path.join(fallbackDirectory, "report.json");
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  return file;
}

async function run() {
  const options = parseArguments(process.argv.slice(2));
  if (options.help) { process.stdout.write(`${USAGE}\n`); return EXIT.ok; }
  const startedAt = new Date().toISOString();
  const evidenceDirectory = options.evidenceDirectory ?? path.join(process.env.TEMP ?? process.env.TMP ?? "/tmp", `app-pilot-notepad-smoke-${Date.now()}`);
  const evidenceOut = options.evidenceOut ?? path.join(evidenceDirectory, "report.json");
  const helper = await helperStatus(options.helper);
  const steps = [];

  if (options.dryRun) {
    let identity;
    let identityError;
    if (options.identityFile || options.pid !== undefined || options.executable !== undefined) {
      const resolved = await resolveIdentity(options);
      if (resolved.ok) identity = resolved;
      else identityError = resolved;
    }
    const report = record({
      mode: "dry-run",
      live: "not-run",
      dryRun: true,
      startedAt,
      helper,
      target: identity ? targetSummary(identity.identity, identity.source) : null,
      targetError: identityError ?? null,
      evidenceDirectory,
      evidenceOut,
      plannedSteps: Object.freeze(["observe", "capture", "type", "report", "stop"]),
      prerequisites: Object.freeze({
        helper: helper.present,
        target: identity ? "resolved" : "not-requested-in-dry-run",
        humanConfirmation: "not-requested-in-dry-run",
      }),
      effectsAttempted: false,
      helperSpawned: false,
      humanPrompted: false,
    });
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return helper.present ? EXIT.ok : EXIT.helper;
  }

  // Live path. Nothing below runs in dry-run mode.
  const resolved = await resolveIdentity(options);
  if (!resolved.ok) {
    process.stdout.write(`${JSON.stringify(record({ mode: "live", result: "refused", code: resolved.code, message: resolved.message, helper, effectsAttempted: false, helperSpawned: false, humanPrompted: false }), null, 2)}\n`);
    return EXIT.target;
  }
  const identity = resolved.identity;
  if (!helper.present) {
    process.stdout.write(`${JSON.stringify(record({ mode: "live", result: "refused", code: "HELPER_MISSING", message: "the packaged AppPilot helper is absent; no effect was attempted", helper, target: targetSummary(identity, resolved.source), effectsAttempted: false, helperSpawned: false, humanPrompted: false }), null, 2)}\n`);
    return EXIT.helper;
  }
  if (!process.stdin.isTTY) {
    process.stdout.write(`${JSON.stringify(record({ mode: "live", result: "refused", code: "HUMAN_CONFIRMATION_UNAVAILABLE", message: "live smoke requires an interactive terminal for human confirmation; no effect was attempted", helper, target: targetSummary(identity, resolved.source), effectsAttempted: false, helperSpawned: false, humanPrompted: false }), null, 2)}\n`);
    return EXIT.confirmation;
  }
  const scopeResult = buildAuthorizeScope(identity, {
    ...(options.data.length ? { data: options.data } : {}),
    ...(options.origins.length ? { origins: options.origins } : {}),
    ...(options.operations ? { operations: options.operations } : {}),
    ...(options.regions.length ? { regions: options.regions } : {}),
    lifetimeMs: options.lifetimeMs,
  });
  if (!scopeResult.ok) {
    process.stdout.write(`${JSON.stringify(record({ mode: "live", result: "refused", code: scopeResult.code, message: scopeResult.message, helper, target: targetSummary(identity, resolved.source), effectsAttempted: false, helperSpawned: false, humanPrompted: false }), null, 2)}\n`);
    return EXIT.usage;
  }
  const scope = scopeResult.scope;
  const context = {
    appId: scope.appId,
    executable: scope.executable,
    processId: scope.processId,
    processStartTime: scope.processStartTime,
    data: scope.data,
    ...(scope.origins.length ? { origin: scope.origins[0] } : {}),
  };
  await mkdir(evidenceDirectory, { recursive: true });

  const runtime = new AppPilotSessionRuntime(
    {
      sessionManager: { getSessionId: () => `app-pilot-smoke-${identity.processId}`, getCwd: () => process.cwd() },
      cwd: process.cwd(),
      model: { provider: options.provider, id: options.model },
      evidenceDirectory,
      // journalDirectory is DELIBERATELY absent: this is the documented durability bypass.
    },
    createHumanConfirm(),
  );
  const journal = runtime.journalStatus();
  if (journal.supplied !== false) {
    process.stdout.write(`${JSON.stringify(record({ mode: "live", result: "refused", code: "JOURNAL_UNEXPECTEDLY_SUPPLIED", message: "the harness must run with the journal omitted", journal }), null, 2)}\n`);
    return EXIT.effect;
  }
  const base = { mode: "live", helper, target: targetSummary(identity, resolved.source), authorize: authorizeSummary(scope), journal: { supplied: false, qualified: false, durability: "bypass" }, startedAt, evidenceDirectory };
  let exitCode = EXIT.ok;
  let grantHandle;
  try {
    const grant = await runtime.requestHumanGrant(scope);
    if (!grant.granted || !grant.handle) {
      steps.push({ step: "human-confirmation", outcome: "refused", reason: grant.reason });
      const report = record({ ...base, result: "refused", code: grant.reason, message: "the human did not authorize this exact target; no helper was started and no effect was attempted", steps, effectsAttempted: false, helperSpawned: false, humanPrompted: true, cleanup: runtime.lifecycleStatus() });
      await writeReport(evidenceOut, report, evidenceDirectory);
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
      return EXIT.denied;
    }
    grantHandle = grant.handle;
    steps.push({ step: "human-confirmation", outcome: "granted" });
    await runtime.startNativeHelper(options.helper);
    steps.push({ step: "helper-start", outcome: "ready" });
    const capabilities = createAppPilotNodeCapabilityFactory(runtime);

    const observed = await capabilities.observeNative(grantHandle, context, "app-pilot-smoke", async (image) => image);
    if (!observed.allowed || !observed.delivered) {
      steps.push({ step: "observe-capture", outcome: "refused", reason: observed.reason });
      exitCode = EXIT.effect;
    } else {
      const image = observed.delivered;
      steps.push({ step: "observe-capture", outcome: "captured", captureId: image?.evidence?.captureId ?? null, observedFrameId: image?.evidence?.observedFrameId ?? null, width: image?.width ?? null, height: image?.height ?? null, reason: observed.reason });
    }

    if (exitCode === EXIT.ok) {
      const typed = await capabilities.actNative(grantHandle, context, "app-pilot-smoke", { action: "type", text: options.text });
      const outcome = typed.allowed ? "delivered" : typed.delivery === "uncertain" ? "uncertain-no-replay" : "refused";
      steps.push({ step: "type", outcome, reason: typed.reason, delivery: typed.delivery });
      if (typed.delivery === "uncertain" || !typed.allowed) exitCode = EXIT.effect;
    }

    const evidence = runtime.listEvidence();
    const actions = runtime.listActionEvidence();
    const report = record({
      ...base,
      result: exitCode === EXIT.ok ? "passed" : "failed",
      code: exitCode === EXIT.ok ? "SMOKE_COMPLETED" : "EFFECT_REFUSED_OR_UNCERTAIN",
      steps,
      typedText: textDigest(options.text),
      evidence: evidence.map((row) => ({ captureId: row.captureId, sha256: row.sha256, frameId: row.frameId, observedFrameId: row.observedFrameId, width: row.width, height: row.height, bounds: row.bounds, createdAt: row.createdAt })),
      actions,
      effectsAttempted: steps.some((step) => step.step === "type"),
      helperSpawned: true,
      humanPrompted: true,
    });
    runtime.revoke(grantHandle, "smoke complete");
    await runtime.stopAndDrain("smoke complete");
    const final = Object.freeze({ ...report, cleanup: runtime.lifecycleStatus() });
    await writeReport(evidenceOut, final, evidenceDirectory);
    process.stdout.write(`${JSON.stringify(final, null, 2)}\n`);
    return exitCode;
  } catch (error) {
    if (grantHandle) runtime.revoke(grantHandle, "smoke failure");
    await runtime.stopAndDrain("smoke failure").catch(() => {});
    const report = record({ ...base, result: "failed", code: "SMOKE_FAILED", message: error instanceof Error ? error.message : "smoke failed", steps, typedText: textDigest(options.text), effectsAttempted: steps.some((step) => step.step === "type"), helperSpawned: steps.some((step) => step.step === "helper-start"), humanPrompted: true, cleanup: runtime.lifecycleStatus() });
    await writeReport(evidenceOut, report, evidenceDirectory).catch(() => {});
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return EXIT.evidence;
  }
}

const invoked = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : "";
if (import.meta.url === invoked) {
  try {
    process.exitCode = await run();
  } catch (error) {
    process.stdout.write(`${JSON.stringify(record({ mode: "unknown", result: "failed", code: "HARNESS_USAGE", message: error instanceof Error ? error.message : "harness failed" }), null, 2)}\n`);
    if (process.argv.includes("--help") || process.argv.includes("-h")) process.stdout.write(`${USAGE}\n`);
    process.exitCode = typeof error?.exitCode === "number" ? error.exitCode : EXIT.usage;
  }
}
