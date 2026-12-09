#!/usr/bin/env node
/**
 * AppPilot authorize-JSON printer — TEST/PROVISIONING AID, NON-PRODUCTION.
 *
 * Prints the exact `/app-pilot authorize <json>` scope for one supplied target plus a sealable
 * plan fixture. It uses `target-identity.ts` for PID/start time/executable/SHA-256/HWND/bounds/DPI;
 * the executable digest stays host-derived and is intentionally absent from the authorize JSON
 * (it is bound by the plan fixture instead). No task/provider/model/secret or ambient credential
 * is read or printed; `data`, `origins`, `operations` and the capture-policy bounds come from the
 * caller's explicit flags.
 *
 * Usage:
 *   node scripts/app-pilot-authorize-json.mjs --pid 1234
 *   node scripts/app-pilot-authorize-json.mjs --exe "C:\\Windows\\System32\\notepad.exe"
 *   node scripts/app-pilot-authorize-json.mjs --identity <probed-identity.json> --dry-run
 */
import { readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { APP_PILOT_CONTRACT_VERSION, sealAppPilotPlan } from "../agent/extensions/app-pilot/contracts.ts";
import {
  buildAuthorizeScope,
  capturePolicyFromIdentity,
  readExecutableDigest,
  resolveTargetIdentity,
  validateTargetIdentityRecord,
} from "../agent/extensions/app-pilot/target-identity.ts";

const EXIT = Object.freeze({ ok: 0, usage: 2, target: 3, scope: 4, identity: 5 });
const PLAN_ACTIONS = new Set(["observe", "capture", "focus", "move", "click", "doubleClick", "rightClick", "drag", "scroll", "type", "chord", "wait", "close", "detach", "navigate", "submit", "delete", "download"]);

const USAGE = `AppPilot authorize-JSON printer (TEST/PROVISIONING AID, NON-PRODUCTION)

  node scripts/app-pilot-authorize-json.mjs (--pid <pid> | --exe <path> | --identity <file>) [options]

Options:
  --pid <pid>            live target process id (host probe)
  --exe <path>           live target executable (host probe)
  --identity <file>      previously probed identity JSON; digest is re-derived and checked
  --dry-run              require --identity and skip the live host probe (temp/offline mode)
  --app-id <id>          authorize app id (default: derived from the executable name)
  --data <name>          approved data name; repeatable (default: visible-window-text)
  --origin <origin>      exact http(s) origin; repeatable (default: none)
  --operations a,b       approved operations (default: observe,capture,type)
  --region x,y,w,h       capture-policy region; repeatable (default: the whole target window)
  --lifetime-ms <n>      authorize lifetime (default: 60000)
  --provider <name>      plan destination provider (default: app-pilot-smoke)
  --model <name>         plan destination model (default: app-pilot-smoke)
  --plan-id <id>         plan fixture id (default: notepad-smoke-plan)
  --intent <text>        bounded plan intent
  --json                 accepted for symmetry; stdout is one JSON document
  --help                 print this usage`;

function fail(message) {
  const error = new Error(message);
  error.exitCode = EXIT.usage;
  return error;
}

function parseArguments(argv) {
  const options = {
    pid: undefined, executable: undefined, identityFile: undefined, dryRun: false,
    appId: undefined, data: [], origins: [], operations: undefined, regions: [], lifetimeMs: 60_000,
    provider: "app-pilot-smoke", model: "app-pilot-smoke", planId: "notepad-smoke-plan",
    intent: "Observe one approved target window, capture it with the human mask policy, and type the approved smoke text.",
    json: false, help: false,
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
      case "--pid": { const raw = Number(value(index++, arg)); if (!Number.isSafeInteger(raw) || raw <= 0) throw fail("--pid must be a positive integer"); options.pid = raw; break; }
      case "--exe": options.executable = path.resolve(value(index++, arg)); break;
      case "--identity": options.identityFile = path.resolve(value(index++, arg)); break;
      case "--app-id": options.appId = value(index++, arg); break;
      case "--data": options.data.push(value(index++, arg)); break;
      case "--origin": options.origins.push(value(index++, arg)); break;
      case "--operations": options.operations = value(index++, arg).split(",").map((part) => part.trim()).filter(Boolean); break;
      case "--region": {
        const raw = value(index++, arg).split(",").map((part) => Number(part.trim()));
        if (raw.length !== 4 || !raw.every(Number.isSafeInteger)) throw fail("--region must be x,y,width,height integers");
        options.regions.push({ x: raw[0], y: raw[1], width: raw[2], height: raw[3] });
        break;
      }
      case "--lifetime-ms": { const raw = Number(value(index++, arg)); if (!Number.isSafeInteger(raw)) throw fail("--lifetime-ms must be an integer"); options.lifetimeMs = raw; break; }
      case "--provider": options.provider = value(index++, arg); break;
      case "--model": options.model = value(index++, arg); break;
      case "--plan-id": options.planId = value(index++, arg); break;
      case "--intent": options.intent = value(index++, arg); break;
      default: throw fail(`unknown argument: ${arg}`);
    }
  }
  if (options.identityFile && (options.pid !== undefined || options.executable !== undefined)) throw fail("supply --identity or --pid/--exe, not both");
  if (options.pid === undefined && options.executable === undefined && options.identityFile === undefined) throw fail("a target is required: --pid, --exe or --identity");
  if (options.dryRun && !options.identityFile) throw fail("--dry-run requires --identity so no live host probe runs");
  if (options.intent.length < 1 || options.intent.length > 512 || /[\u0000-\u001f\u007f]/u.test(options.intent)) throw fail("--intent must be 1..512 characters without control characters");
  return options;
}

async function resolveIdentity(options) {
  if (options.identityFile) {
    let parsed;
    try { parsed = JSON.parse(await readFile(options.identityFile, "utf8")); }
    catch { return { ok: false, code: "IDENTITY_RECORD_UNREADABLE", message: "target identity file could not be read" }; }
    const validated = validateTargetIdentityRecord(parsed);
    if (!validated.ok) return validated;
    const digest = await readExecutableDigest(validated.identity.executable);
    if (!digest.ok) return digest;
    if (digest.sha256 !== validated.identity.executableSha256) return { ok: false, code: "TARGET_DIGEST_MISMATCH", message: "supplied identity digest does not match the current executable image" };
    return { ok: true, identity: validated.identity, source: "supplied-record" };
  }
  const resolved = await resolveTargetIdentity({ ...(options.pid !== undefined ? { processId: options.pid } : {}), ...(options.executable !== undefined ? { executable: options.executable } : {}) });
  if (!resolved.ok) return resolved;
  return { ok: true, identity: resolved.identity, source: "host-probe" };
}

function planFixture(identity, scope, options) {
  const operations = scope.operations.filter((operation) => PLAN_ACTIONS.has(operation));
  if (!operations.length) return { ok: false, code: "PLAN_OPERATIONS_EMPTY", message: "no approved operation is allowed in a bounded plan" };
  const capture = operations.some((operation) => operation === "observe" || operation === "capture");
  const input = operations.some((operation) => operation !== "observe" && operation !== "capture");
  const proposal = {
    contractVersion: APP_PILOT_CONTRACT_VERSION,
    planId: options.planId,
    revision: 1,
    target: {
      appId: scope.appId,
      targetId: scope.appId,
      executableDigest: identity.executableSha256,
      intent: options.intent,
    },
    destination: { provider: options.provider, model: options.model, origin: scope.origins[0] ?? null },
    steps: [
      {
        stepId: "step-smoke",
        targetIntent: options.intent,
        expectedPostconditions: ["The approved target window still belongs to the approved process lifetime"],
        actionCeiling: operations,
        effectCeiling: [...(capture ? ["capture"] : []), ...(input ? ["native-action"] : [])],
        timeCeilingMs: 45_000,
      },
    ],
    timeCeilingMs: 60_000,
  };
  const sealed = sealAppPilotPlan(proposal);
  if (!sealed.ok) return sealed;
  return { ok: true, proposal, sealed: { revisionKey: sealed.plan.revisionKey, digest: sealed.plan.digest, canonical: sealed.plan.canonical } };
}

async function run() {
  const options = parseArguments(process.argv.slice(2));
  if (options.help) { process.stdout.write(`${USAGE}\n`); return EXIT.ok; }
  const resolved = await resolveIdentity(options);
  if (!resolved.ok) {
    process.stdout.write(`${JSON.stringify({ printer: "app-pilot-authorize-json", production: false, nonProduction: true, ok: false, code: resolved.code, message: resolved.message }, null, 2)}\n`);
    return options.identityFile ? EXIT.identity : EXIT.target;
  }
  const identity = resolved.identity;
  const scope = buildAuthorizeScope(identity, {
    ...(options.appId ? { appId: options.appId } : {}),
    ...(options.data.length ? { data: options.data } : {}),
    ...(options.origins.length ? { origins: options.origins } : {}),
    ...(options.operations ? { operations: options.operations } : {}),
    ...(options.regions.length ? { regions: options.regions } : {}),
    lifetimeMs: options.lifetimeMs,
  });
  if (!scope.ok) {
    process.stdout.write(`${JSON.stringify({ printer: "app-pilot-authorize-json", production: false, nonProduction: true, ok: false, code: scope.code, message: scope.message, executableDigest: identity.executableSha256 }, null, 2)}\n`);
    return EXIT.scope;
  }
  const plan = planFixture(identity, scope.scope, options);
  if (!plan.ok) {
    process.stdout.write(`${JSON.stringify({ printer: "app-pilot-authorize-json", production: false, nonProduction: true, ok: false, code: plan.code, message: plan.message }, null, 2)}\n`);
    return EXIT.scope;
  }
  const policy = scope.scope.capturePolicy;
  const policyCheck = capturePolicyFromIdentity(identity, policy ? policy.regions : undefined);
  const authorizeJson = JSON.stringify(scope.scope);
  const output = {
    printer: "app-pilot-authorize-json",
    version: 1,
    production: false,
    nonProduction: true,
    ok: true,
    mode: options.dryRun ? "dry-run" : "live-probe",
    identitySource: resolved.source,
    secretsIncluded: false,
    executableDigestInAuthorizeJson: false,
    target: {
      processId: identity.processId,
      processStartTime: identity.processStartTime,
      processStartIso: identity.processStartIso,
      executable: identity.executable,
      executableSha256: identity.executableSha256,
      windowHandle: identity.windowHandle,
      bounds: identity.bounds,
    },
    capturePolicyBounds: policyCheck.ok ? policyCheck.policy.bounds : null,
    authorize: scope.scope,
    command: `/app-pilot authorize ${authorizeJson}`,
    plan: {
      proposal: plan.proposal,
      revisionKey: plan.sealed.revisionKey,
      digest: plan.sealed.digest,
      canonical: plan.sealed.canonical,
    },
    notes: [
      "The authorize JSON intentionally omits the executable digest, task/session identity, provider/model and every secret.",
      "The plan fixture binds the host-derived executable digest; seal/approval remain human actions.",
      "Replace the default whole-window capture region with the app-specific regions the human asserts cover sensitive areas.",
      "This printer is a test/provisioning aid, not a production composition.",
    ],
  };
  process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
  return EXIT.ok;
}

const invoked = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : "";
if (import.meta.url === invoked) {
  try {
    process.exitCode = await run();
  } catch (error) {
    process.stdout.write(`${JSON.stringify({ printer: "app-pilot-authorize-json", production: false, nonProduction: true, ok: false, code: "PRINTER_USAGE", message: error instanceof Error ? error.message : "printer failed" }, null, 2)}\n`);
    process.exitCode = typeof error?.exitCode === "number" ? error.exitCode : EXIT.usage;
  }
}
