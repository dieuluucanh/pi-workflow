#!/usr/bin/env node
/**
 * Separate AppPilot qualification executable for a disposable, independently
 * configured isolated worker environment.
 *
 * Safety properties:
 * - Requires explicit human consent (--consent-disposable + APP_PILOT_LIVE_UI_CONSENT=1
 *   and, on a TTY, an interactive confirmation).
 * - Runs only a fixed built-in synthetic journey with a short deadline.
 * - Accepts no model command, arbitrary target, app id, URL or production override.
 * - Uses the same pinned transport, WorkerSessionController, verification,
 *   containment and stop paths as production.
 * - Works with an empty route-qualification ledger; its result is evidence for
 *   operator review and never installs a qualification manifest automatically.
 * - When no qualified worker environment is available it reports an explicit
 *   untested status with the exact setup requirement.
 */
import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import readline from "node:readline";

const QUALIFICATION_APP_ID = "apppilot-qualification-fixture";
const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_TIMEOUT_MS = 30_000;
const ALLOWED_ARGS = new Set(["--consent-disposable", "--check", "--worker-config", "--agent-dir", "--timeout-ms", "--report"]);
const FORBIDDEN_TARGET_ARGS = new Set(["--app", "--target", "--command", "--url", "--model", "--prompt", "--manifest", "--force", "--production"]);

function usage() {
  return `Usage: node scripts/qualify-apppilot.mjs [--check] [--worker-config <path>] [--agent-dir <dir>] [--timeout-ms <ms>] [--report <path>] --consent-disposable

Fixed built-in synthetic journey only (no app/target/command arguments). Requires
APP_PILOT_LIVE_UI_CONSENT=1 and an operator-configured isolated worker environment.
Prints JSON evidence; never installs a qualification manifest.`;
}

function parseArgs(argv) {
  const parsed = { consent: false, check: false, workerConfig: undefined, agentDir: undefined, timeoutMs: DEFAULT_TIMEOUT_MS, report: undefined };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") return { help: true };
    if (FORBIDDEN_TARGET_ARGS.has(arg)) return { error: "FORBIDDEN_ARGUMENT: qualification accepts only the built-in synthetic journey" };
    if (!ALLOWED_ARGS.has(arg)) return { error: `UNKNOWN_ARGUMENT: ${arg}` };
    if (arg === "--consent-disposable") { parsed.consent = true; continue; }
    if (arg === "--check") { parsed.check = true; continue; }
    const value = argv[++i];
    if (value === undefined || value.startsWith("--")) return { error: `MISSING_VALUE: ${arg}` };
    if (arg === "--worker-config") parsed.workerConfig = value;
    else if (arg === "--agent-dir") parsed.agentDir = value;
    else if (arg === "--report") parsed.report = value;
    else if (arg === "--timeout-ms") {
      const n = Number(value);
      if (!Number.isSafeInteger(n) || n < 1000 || n > MAX_TIMEOUT_MS) return { error: "TIMEOUT_INVALID: must be 1000..30000 ms" };
      parsed.timeoutMs = n;
    }
  }
  return parsed;
}

function emit(payload, code) {
  process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
  process.exit(code);
}

async function confirmInteractive() {
  if (!process.stdin.isTTY) return true;
  process.stderr.write("Type QUALIFY to run the fixed synthetic journey in the configured isolated worker environment: ");
  const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
  try {
    const answer = await new Promise((resolve) => rl.question("", resolve));
    return String(answer).trim() === "QUALIFY";
  } finally { rl.close(); }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) { console.log(usage()); process.exit(0); }
  if (args.error) emit({ schemaVersion: 1, status: "refused", code: args.error, liveEffects: false, qualificationManifestInstalled: false }, 2);

  const { validateWorkerEnvironmentsManifest, loadWorkerEnvironments, primaryWorkerEnvironment, isolationEvidenceForEnvironment } = await import("../worker-environment.ts");
  const { WorkerSessionController, createDefaultWorkerTransport } = await import("../worker-session.ts");

  let environments = [];
  let configSource = "agent-dir";
  try {
    if (args.workerConfig) {
      configSource = "explicit-worker-config";
      const base = path.dirname(path.resolve(args.workerConfig));
      // Resolve relative to the provided file directly through the closed validator.
      const parsed = JSON.parse(readFileSync(args.workerConfig, "utf8"));
      const validated = validateWorkerEnvironmentsManifest(parsed);
      if (!validated.ok) emit({ schemaVersion: 1, status: "untested", code: "QUALIFICATION_UNTESTED_WORKER_CONFIG_INVALID", reason: validated.code, configSource, liveEffects: false, qualificationManifestInstalled: false }, 3);
      environments = [...validated.environments];
      void base;
    } else {
      const dir = args.agentDir ?? path.resolve(process.env.APP_PILOT_AGENT_DIR || path.join(process.env.USERPROFILE || process.env.HOME || process.cwd(), ".pi", "agent"));
      const loaded = loadWorkerEnvironments(dir);
      environments = [...loaded.environments];
      if (loaded.diagnostics.status !== "loaded") {
        const malformed = loaded.diagnostics.status === "malformed";
        emit({
          schemaVersion: 1, status: "untested",
          code: malformed ? "QUALIFICATION_UNTESTED_WORKER_CONFIG_INVALID" : "QUALIFICATION_UNTESTED_WORKER_UNAVAILABLE",
          reason: loaded.diagnostics.reason, configSource, liveEffects: false, qualificationManifestInstalled: false,
          ...(malformed ? { nextSteps: ["Fix the operator-owned worker-environments.json; no worker was contacted and no desktop effect occurred."] } : {
            nextSteps: [
              "Provision a separate interactive Windows worker (VM or dedicated test machine) with no operator input/clipboard forwarding.",
              `Install the built AppPilot.Helper.exe and write an operator-approved ${path.join(dir, "runtime", "app-pilot", "worker-environments.json")} (see docs/app-pilot/worker-provisioning.md).`,
              "Re-run this qualification executable with --consent-disposable in a disposable profile.",
            ],
          }),
        }, 3);
      }
    }
  } catch {
    emit({ schemaVersion: 1, status: "untested", code: "QUALIFICATION_UNTESTED_WORKER_CONFIG_UNREADABLE", configSource, liveEffects: false, qualificationManifestInstalled: false }, 3);
  }

  const environment = primaryWorkerEnvironment(environments);
  if (!environment) emit({ schemaVersion: 1, status: "untested", code: "QUALIFICATION_UNTESTED_NO_ENABLED_WORKER", configSource, liveEffects: false, qualificationManifestInstalled: false }, 3);

  if (args.check) {
    const evidence = isolationEvidenceForEnvironment(environment);
    emit({
      schemaVersion: 1, status: "ready", code: "QUALIFICATION_CHECK_OK", configSource,
      environmentId: environment.id, evidenceRevision: evidence.evidenceRevision,
      transport: "pinned-guest", pinnedWorkerDigest: environment.pinnedWorkerDigest,
      config: {
        id: environment.id, executable: environment.executable, args: environment.args,
        pinnedWorkerDigest: environment.pinnedWorkerDigest, expectedPackageDigest: environment.expectedPackageDigest ?? null,
        hostBuild: environment.hostBuild, workerBuild: environment.workerBuild, os: environment.os,
        controlClass: environment.controlClass, controlVersion: environment.controlVersion, exclusionMethod: environment.exclusionMethod,
      },
      qualificationAppId: QUALIFICATION_APP_ID, liveEffects: false, qualificationManifestInstalled: false,
      next: "Run without --check with --consent-disposable and APP_PILOT_LIVE_UI_CONSENT=1 in a disposable profile.",
    }, 0);
  }

  if (!args.consent || process.env.APP_PILOT_LIVE_UI_CONSENT !== "1") {
    emit({ schemaVersion: 1, status: "refused", code: "QUALIFICATION_CONSENT_REQUIRED", reason: "requires --consent-disposable and APP_PILOT_LIVE_UI_CONSENT=1 for a disposable interactive worker", liveEffects: false, qualificationManifestInstalled: false }, 2);
  }
  if (!(await confirmInteractive())) emit({ schemaVersion: 1, status: "refused", code: "QUALIFICATION_DECLINED", liveEffects: false, qualificationManifestInstalled: false }, 2);

  const startedAt = Date.now();
  const deadlineAt = startedAt + args.timeoutMs;
  const steps = [];
  const token = `QUAL-${randomBytes(6).toString("hex").toUpperCase()}`;
  const generation = `qual-${randomBytes(8).toString("hex")}`;
  const sessionId = `qual-session-${randomBytes(6).toString("hex")}`;
  const hostId = `qual-host-${randomBytes(4).toString("hex")}`;
  const workerId = `worker-${environment.id}`;
  const channelKey = Uint8Array.from(Buffer.from(environment.channelKeyHex, "hex"));
  const transport = createDefaultWorkerTransport(environment, { session: sessionId, hostId, workerId, channelKey, timeoutMs: Math.max(2000, Math.min(8000, args.timeoutMs)) });
  const session = new WorkerSessionController({ environment, transport, generation });
  const report = {
    schemaVersion: 1,
    kind: "apppilot-worker-qualification-evidence",
    startedAt: new Date(startedAt).toISOString(),
    environmentId: environment.id,
    evidenceRevision: environment.evidenceRevision,
    configSource,
    qualificationAppId: QUALIFICATION_APP_ID,
    builtInJourney: true,
    modelCommandsAccepted: false,
    qualificationManifestInstalled: false,
    steps,
  };
  const record = (name, ok, detail = {}) => { steps.push({ name, ok, atMs: Date.now() - startedAt, ...detail }); };
  const remaining = () => deadlineAt - Date.now();
  const fail = async (name, code, detail = {}) => {
    record(name, false, { code, ...detail });
    let cleanup = null;
    try { cleanup = await session.stop("qualification-failure"); } catch { cleanup = { cancelled: false, released: false, code: "QUALIFICATION_STOP_FAILED" }; }
    report.status = "failed";
    report.code = code;
    report.cleanup = cleanup;
    report.finishedAt = new Date().toISOString();
    report.readiness = "not-qualified";
    if (args.report) { try { writeFileSync(args.report, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 }); } catch { /* report path optional best effort */ } }
    emit(report, 1);
  };
  const guardDeadline = () => { if (remaining() <= 0) throw Object.assign(new Error("QUALIFICATION_TIMEOUT"), { code: "QUALIFICATION_TIMEOUT" }); };

  try {
    const preflight = await session.preflight();
    if (!preflight.ok) await fail("preflight", preflight.code);
    record("preflight", true, { protocol: 1, simulated: false });

    const launched = await session.launch(QUALIFICATION_APP_ID);
    if (!launched.ok) await fail("launch", launched.code);
    record("launch", true, { route: "worker-ui" });

    const observed = await session.observe();
    if (!observed.ok) await fail("observe", observed.code);
    const obs = observed.value;
    const nodes = Array.isArray(obs.nodes) ? obs.nodes : [];
    record("observe", true, { unique: obs.unique, writable: obs.writable, empty: obs.empty, nodes: nodes.length, sceneRevision: obs.sceneRevision });
    if (!obs.unique || !obs.writable || !obs.empty || obs.password || obs.modal) await fail("observe-preconditions", "QUALIFICATION_EDITOR_NOT_READY");
    if (nodes.length < 1) await fail("observe-nodes", "QUALIFICATION_NO_SEMANTIC_NODES");

    guardDeadline();
    const captured = await session.capture();
    if (!captured.ok) await fail("capture", captured.code);
    const cap = captured.value;
    if (typeof cap.sha256 !== "string" || !/^[a-f0-9]{64}$/u.test(cap.sha256) || typeof cap.imageBase64 !== "string" || !(cap.width > 0) || !(cap.height > 0)) await fail("capture-verify", "QUALIFICATION_CAPTURE_INVALID");
    record("capture", true, { width: cap.width, height: cap.height, bytes: cap.bytes, sha256: cap.sha256 });

    const targetNode = nodes.find((node) => node.editable && node.bounds) ?? nodes.find((node) => node.bounds) ?? nodes[0];
    const bounds = targetNode?.bounds ?? { x: 0, y: 0, width: 10, height: 10 };
    const clickX = Math.floor(bounds.x + bounds.width / 2);
    const clickY = Math.floor(bounds.y + bounds.height / 2);
    guardDeadline();
    const clicked = await session.act({ operation: "click", x: clickX, y: clickY });
    if (!clicked.ok) await fail("click", clicked.code);
    record("click", true, { x: clickX, y: clickY, operationId: clicked.operationId });

    guardDeadline();
    const typed = await session.act({ operation: "type", text: token });
    if (!typed.ok) await fail("type", typed.code);
    record("type", true, { tokenDigest: (await import("node:crypto")).createHash("sha256").update(token).digest("hex"), postcondition: typed.receipt?.postcondition ?? typed.value?.postcondition ?? null, operationId: typed.operationId });

    guardDeadline();
    const verified = await session.verify(token);
    if (!verified.ok) await fail("verify", verified.code);
    if (verified.value.verified !== true) await fail("verify-result", "QUALIFICATION_INDEPENDENT_VERIFICATION_FAILED");
    record("verify", true, { verified: true, valueLength: verified.value.valueLength ?? null, valueDigest: verified.value.valueDigest ?? null });

    guardDeadline();
    const drag = await session.act({
      operation: "drag",
      x: Math.floor(bounds.x + Math.max(1, bounds.width * 0.2)),
      y: Math.floor(bounds.y + Math.max(1, bounds.height * 0.2)),
      endX: Math.floor(bounds.x + Math.max(2, bounds.width * 0.8)),
      endY: Math.floor(bounds.y + Math.max(2, bounds.height * 0.8)),
    });
    if (!drag.ok) await fail("drag", drag.code);
    record("drag", true, { operationId: drag.operationId });

    guardDeadline();
    const released = await session.release();
    if (!released.ok) await fail("release", released.code);
    const releasePayload = released.value ?? {};
    if (releasePayload.heldInput !== false) await fail("release-verify", "QUALIFICATION_HELD_INPUT_UNCERTAIN");
    record("release", true, { heldInput: false, targetUsable: releasePayload.targetUsable === true });

    await session.close();
    report.status = "passed";
    report.code = "QUALIFICATION_PASSED";
    report.readiness = "evidence-for-operator-review";
    report.transport = { kind: transport.kind, identity: transport.identity };
    report.cleanup = { cancelled: true, released: true, closed: true };
    report.finishedAt = new Date().toISOString();
    report.operatorReviewRequired = true;
    report.note = "Passing this synthetic journey is evidence for operator review only; it never installs a route-qualification manifest.";
    if (args.report) writeFileSync(args.report, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
    emit(report, 0);
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error && /^[A-Z][A-Z0-9_]{0,63}$/u.test(String(error.code)) ? String(error.code) : "QUALIFICATION_FAILED";
    await fail("journey", code);
  }
}

void main();
