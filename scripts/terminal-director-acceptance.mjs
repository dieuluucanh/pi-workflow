#!/usr/bin/env node
/**
 * Real Terminal acceptance for the Director (parity plan row 19).
 *
 * This drives the **actual Pi TUI in a real pseudo-terminal** (`node-pty`), not
 * a mocked extension context:
 *
 *   - the real `pi` CLI (pinned SDK),
 *   - the real terminal surfaces (approval presentation, commands, reload),
 *   - the real Workflow extension entry,
 *   - a credential-free scripted provider (only the model bytes are scripted).
 *
 * The Director run is seeded into a file-backed session exactly as a resumed
 * session holds it, then the TUI is booted on that session in a narrow
 * viewport (60 columns).
 *
 * Surfaces recorded (one transcript per surface):
 *
 *   approval   scripted director_approve opens the real select menu
 *   admission  Enter admits the Orchestrator and holds its stream open
 *   status     /director status reports the active milestone
 *   pause      /director pause confirms the child stopped
 *   reload     /reload finishes loading the extension
 *   resume     /director resume presents the same gate again (cancelled)
 *
 * Usage:
 *   node --experimental-transform-types scripts/terminal-director-acceptance.mjs [--json]
 *
 * Requirements / overrides:
 *   PI_NODE_PTY      path to node-pty's `lib/index.js` when it is not resolvable.
 *   PI_TERMINAL_CLI  path to the `pi` CLI bundle.
 *
 * Exit code 0 = every scenario passed. Unavailable prerequisites are reported
 * as NOT RUN (exit 2), never as a pass.
 */

import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import assert from "node:assert/strict";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..");
const WORKFLOW_DIR = join(ROOT, "agent", "extensions", "workflow");
let EXTENSION_ENTRY;
function packCandidate() {
  const dir = mkdtempSync(join(tmpdir(), "pi-director-pack-"));
  workdirs.push(dir);
  const npm = process.env.npm_execpath ?? join(dirname(process.execPath), "node_modules/npm/bin/npm-cli.js");
  const [pkg] = JSON.parse(execFileSync(process.execPath,
    [npm, "pack", "--ignore-scripts", "--json", "--pack-destination", dir],
    { cwd: WORKFLOW_DIR, encoding: "utf8" }));
  // Relative archive name with cwd=dir: a Windows drive-letter path (C:\...)
  // is parsed as a remote host by GNU tar, which git-bash puts first on PATH.
  execFileSync("tar", ["-xf", pkg.filename, "-C", dir], { cwd: dir });
  EXTENSION_ENTRY = join(dir, "package", "index.ts");
  assert.ok(existsSync(EXTENSION_ENTRY));
}

// ── Prerequisites ────────────────────────────────────────────────────

function locatePty() {
  const candidates = [
    process.env.PI_NODE_PTY,
    join(ROOT, "node_modules", "node-pty", "lib", "index.js"),
    join(homedir(), "node_modules", "node-pty", "lib", "index.js"),
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  return undefined;
}

function locateCli() {
  const candidates = [
    process.env.PI_TERMINAL_CLI,
    join(
      WORKFLOW_DIR,
      "node_modules",
      "@earendil-works",
      "pi-coding-agent",
      "dist",
      "bundle",
      "cli.js",
    ),
    process.env.APPDATA
      ? join(
          process.env.APPDATA,
          "npm",
          "node_modules",
          "@earendil-works",
          "pi-coding-agent",
          "dist",
          "bundle",
          "cli.js",
        )
      : undefined,
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  return undefined;
}

async function loadPtyModule() {
  const explicit = locatePty();
  if (explicit) return (await import(pathToFileURL(explicit).href)).default;
  const mod = await import("node-pty");
  return mod.default;
}

// ── Deterministic provider ───────────────────────────────────────────

function writeSse(response, model, delta, finish) {
  response.write(
    `data: ${JSON.stringify({
      id: "chatcmpl-terminal-director",
      object: "chat.completion.chunk",
      created: 1_700_000_000,
      model,
      choices: [{ index: 0, delta, finish_reason: finish }],
    })}\n\n`,
  );
}

// Script only the model responses. Pi owns tool execution and lifecycle.
async function startProvider() {
  const requests = [];
  const server = createServer((request, response) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      let body = {};
      try {
        body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch {
        body = {};
      }
      requests.push(body);
      response.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });
      const model = body.model ?? "fake-1";
      writeSse(response, model, { role: "assistant", content: "" }, null);
      if (requests.length === 1) {
        writeSse(response, model, {
          tool_calls: [{
            index: 0, id: "call_gate", type: "function",
            function: { name: "director_approve", arguments: "{}" },
          }],
        }, null);
        writeSse(response, model, {}, "tool_calls");
      } else if (body.tools?.some(t => t.function.name === "orchestrator_start")) {
        // Keep the child streaming until the real pause aborts its request.
        return;
      } else {
        writeSse(response, model, { content: "Acknowledged." }, null);
        writeSse(response, model, {}, "stop");
      }
      response.write("data: [DONE]\n\n");
      response.end();
    });
  });
  await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const address = server.address();
  const baseUrl = `http://127.0.0.1:${address.port}/v1`;
  return {
    baseUrl,
    requests,
    close: () => new Promise((done) => { server.close(done); server.closeAllConnections(); }),
  };
}

// ── PTY session ──────────────────────────────────────────────────────

function plain(raw) {
  return raw
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, "")
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/\r\n?/g, "\n");
}

class TerminalSession {
  constructor(pty, options) {
    this.pty = pty;
    this.raw = "";
    this.exited = false;
    this.exitCode = undefined;
    this.proc = pty.spawn(process.execPath, options.argv, {
      name: "xterm-256color",
      cols: options.cols ?? 60,
      rows: options.rows ?? 30,
      cwd: options.cwd,
      env: options.env,
    });
    this.proc.onData((data) => {
      this.raw += data;
    });
    this.proc.onExit(({ exitCode }) => {
      this.exited = true;
      this.exitCode = exitCode;
    });
  }

  text() {
    return plain(this.raw);
  }

  write(data) {
    this.proc.write(data);
  }

  async waitFor(needle, { timeout = 30_000, start = 0, label } = {}) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      const text = plain(this.raw.slice(start));
      if (
        typeof needle === "string" ? text.includes(needle) : needle.test(text)
      ) {
        return text;
      }
      if (this.exited) {
        throw new Error(
          `${label ?? String(needle)}: the terminal exited (code ${this.exitCode}) before it appeared.\n--- tail ---\n${text.slice(-2500)}`,
        );
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error(
      `${label ?? String(needle)}: never appeared within ${timeout}ms.\n--- tail ---\n${this.text().slice(-3000)}`,
    );
  }

  async idle(ms = 500) {
    await new Promise((r) => setTimeout(r, ms));
  }

  async close() {
    if (!this.exited) this.write("\x03");
    await this.idle(250);
    if (!this.exited) this.write("\x03");
    for (let i = 0; i < 60 && !this.exited; i++) await this.idle(100);
    if (!this.exited) {
      process.kill(this.proc.pid);
      throw new Error("CLI did not exit after Ctrl+C twice");
    }
    assert.equal(this.exitCode, 0, "CLI exit");
  }
}

// ── Profile/project/session seeding ─────────────────────────────────

const workdirs = [];

function makeProfile(providerBaseUrl) {
  const profile = mkdtempSync(join(tmpdir(), "pi-director-pty-profile-"));
  const project = mkdtempSync(join(tmpdir(), "pi-director-pty-project-"));
  workdirs.push(profile, project);
  for (const dir of [profile, project]) mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(profile, "settings.json"),
    `${JSON.stringify(
      {
        defaultProvider: "fake",
        defaultModel: "fake-1",
        workflow: {
          modelDefault: { provider: "fake", id: "fake-1" },
          commitPolicy: { mode: "never" },
        },
      },
      null,
      2,
    )}\n`,
    "utf8",
  );
  writeFileSync(
    join(profile, "models.json"),
    `${JSON.stringify(
      {
        providers: {
          fake: {
            baseUrl: providerBaseUrl,
            api: "openai-completions",
            apiKey: "fake-key",
            compat: {
              supportsDeveloperRole: false,
              supportsReasoningEffort: false,
            },
            models: [
              {
                id: "fake-1",
                name: "Fake Model",
                input: ["text"],
                contextWindow: 200000,
              },
            ],
          },
        },
      },
      null,
      2,
    )}\n`,
    "utf8",
  );
  return { profile, project };
}

async function loadSdk() {
  const direct = join(
    WORKFLOW_DIR,
    "node_modules",
    "@earendil-works",
    "pi-coding-agent",
    "dist",
    "index.js",
  );
  if (existsSync(direct)) return import(pathToFileURL(direct).href);
  const requireFromWorkflow = createRequire(join(WORKFLOW_DIR, "package.json"));
  const entry = requireFromWorkflow.resolve("@earendil-works/pi-coding-agent");
  return import(pathToFileURL(entry).href);
}

async function loadWorkflowModules() {
  const load = async (file) => import(pathToFileURL(join(WORKFLOW_DIR, file)).href);
  const run = await load("director-run.ts");
  const supervisor = await load("director-supervisor.ts");
  const utils = await load("utils.ts");
  return { run, supervisor, utils };
}

/** A milestone-gate run whose first milestone is approved and waiting. */
async function seedSession(project, sessionDir) {
  const sdk = await loadSdk();
  const { run: runModule, supervisor, utils } = await loadWorkflowModules();
  const roadmapPath = join(project, ".pi", "plans", "roadmap.md");
  const planPath = join(project, ".pi", "plans", "m1.md");
  mkdirSync(dirname(roadmapPath), { recursive: true });
  const roadmap = [
    "# Roadmap",
    "",
    "## Milestones",
    "",
    "### M1 - one",
    "",
    "Quoted milestone one.",
    "",
  ].join("\n");
  const plan = ["# Plan: M1", "", "## Steps", "", "1. Do the thing.", ""].join(
    "\n",
  );
  writeFileSync(roadmapPath, roadmap, "utf8");
  writeFileSync(planPath, plan, "utf8");
  const gitEnv = { ...process.env };
  for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR"]) {
    delete gitEnv[key];
  }
  const git = (...args) => execFileSync("git", args, { cwd: project, env: gitEnv });
  git("init", "-q");
  git("add", "-f", ".pi/plans");
  git("-c", "commit.gpgSign=false", "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "Fixture");

  const base = runModule.createDirectorRun({
    runId: "director-pty",
    roadmapPath,
    roadmapHash: utils.planHash(roadmap),
    gate: "milestone",
    createdAt: Date.now(),
  });
  const bound = runModule.bindMilestones(base, [{ text: "M1 - one" }], {
    maxMilestones: 4,
  });
  if (!bound.ok) throw new Error(bound.reason);
  const record = supervisor.createDirectorSupervisorRecord({
    ...bound.value,
    phase: "running",
    currentRef: bound.value.rows[0].ref,
    rows: bound.value.rows.map((row) => ({
      ...row,
      status: "plan_ready",
      reviewVerdict: "approved",
      planPath,
      planHash: utils.planHash(plan),
      planHashBody: utils.planHash(plan),
    })),
  });

  const manager = sdk.SessionManager.create(project, sessionDir);
  // A freshly created manager is not persisted until a session file exists.
  if (typeof manager.isPersisted === "function" && !manager.isPersisted()) {
    manager.newSession?.();
  }
  // The manager flushes lazily: it only opens the file once the branch holds a
  // conversation entry. The seeded turn is inert; the Director entry follows.
  manager.appendMessage({
    role: "user",
    content: [{ type: "text", text: "seeded session" }],
  });
  manager.appendCustomEntry("workflow", {
    mode: "director",
    enabled: false,
    executing: false,
    directorIntent: false,
    directorRun: { version: 3, engine: "supervisor", record },
  });
  const sessionFile = manager.getSessionFile();
  assert.ok(sessionFile, "the seeded session has a file");
  return { sessionFile, record };
}

// ── Scenarios ────────────────────────────────────────────────────────

const scenarios = [];
function scenario(name, fn) {
  scenarios.push({ name, fn });
}

function buildArgv(cli, sessionFile) {
  return [
    cli,
    "-e",
    EXTENSION_ENTRY,
    "-ne",
    "-ns",
    "-np",
    "--offline",
    "--tui-mode",
    "regular",
    "--provider",
    "fake",
    "--model",
    "fake-1",
    "--session",
    sessionFile,
  ];
}

async function launch(pty, cli, { providerBaseUrl }) {
  const { profile, project } = makeProfile(providerBaseUrl);
  // The seeded session lives in the project so the TUI opens it by path.
  const sessionDir = join(profile, "sessions");
  mkdirSync(sessionDir, { recursive: true });
  const seeded = await seedSession(project, sessionDir);
  const session = new TerminalSession(pty, {
    cwd: project,
    cols: 60,
    rows: 30,
    argv: buildArgv(cli, seeded.sessionFile),
    env: {
      ...process.env,
      PI_CODING_AGENT_DIR: profile,
      PI_CODING_AGENT_SESSION_DIR: sessionDir,
      PI_OFFLINE: "1",
      TERM: "xterm-256color",
    },
  });
  try {
    await session.waitFor(/\(fake\) fake-1|fake-1\s*$/m, {
      timeout: 60_000,
      label: "TUI startup",
    });
    await session.idle(800);
  } catch (error) {
    await session.close();
    throw error;
  }
  return { session, profile, project, seeded };
}

const transcripts = new Map();

scenario("approval, status, pause, reload, resume", async ({ pty, cli, providerBaseUrl }) => {
  const { session } = await launch(pty, cli, { providerBaseUrl });
  const gate = /Approve milestone 1: M1 - one\?\s*→ Approve\s+Deny/;
  async function command(name, input, expected) {
    const start = session.raw.length;
    session.write(input + "\r");
    try {
      await session.waitFor(expected, { label: name, start });
    } finally {
      transcripts.set(name, plain(session.raw.slice(start)));
    }
  }
  try {
    await command("approval", "Please present the milestone gate.", gate);
    await command("admission", "", /Director turn admitted for milestone 1 \(orchestrator\)/);
    await session.waitFor("Acknowledged.");
    await command("status", "/director status", /Director: milestone 1 of 1; phase running\./);
    await command("pause", "/director pause", /Paused \d+\s+session\(s\)\./);
    await command("reload", "/reload", /Reloaded keybindings, extensions/);
    await command("resume", "/director resume", gate);
    session.write("\x1b");
    await session.waitFor("Milestone 1 was not approved");
  } finally {
    await session.close();
  }
});

// ── Runner ──────────────────────────────────────────────────────────

async function main() {
  if (process.argv.includes("--seed-only")) {
    const { profile, project } = makeProfile("http://127.0.0.1:1/v1");
    const sessionDir = join(profile, "sessions");
    mkdirSync(sessionDir, { recursive: true });
    const seeded = await seedSession(project, sessionDir);
    console.log(`session file: ${seeded.sessionFile}`);
    console.log(readFileSync(seeded.sessionFile, "utf8"));
    const sdk = await loadSdk();
    const reopened = sdk.SessionManager.open(seeded.sessionFile);
    console.log(
      `branch entries: ${JSON.stringify(reopened.getBranch()).slice(0, 2000)}`,
    );
    return;
  }
  const json = process.argv.includes("--json");
  const ptyPath = locatePty();
  const cli = locateCli();
  const unavailable = [];
  if (!ptyPath) unavailable.push("node-pty (set PI_NODE_PTY)");
  if (!cli) unavailable.push("pi CLI (set PI_TERMINAL_CLI)");
  if (unavailable.length > 0) {
    console.log(
      `NOT RUN: missing ${unavailable.join(", ")}. No terminal surface was executed.`,
    );
    process.exitCode = 2;
    return;
  }
  const pty = await loadPtyModule();
  packCandidate();
  const provider = await startProvider();
  const results = [];
  try {
    for (const { name, fn } of scenarios) {
      try {
        await fn({ pty, cli, providerBaseUrl: provider.baseUrl });
        results.push({ name, outcome: "pass" });
      } catch (error) {
        results.push({
          name,
          outcome: "fail",
          reason: error instanceof Error ? error.message : String(error),
        });
      }
    }
  } finally {
    await provider.close();
  }
  const dir = process.env.PI_TERMINAL_TRANSCRIPT_DIR ?? mkdtempSync(join(tmpdir(), "director-transcripts-"));
  console.error("Director transcripts:", dir);
  if (dir) {
    mkdirSync(dir, { recursive: true });
    for (const [name, text] of transcripts) {
      writeFileSync(join(dir, `${name}.log`), text, "utf8");
    }
  }
  if (json) console.log(JSON.stringify(results, null, 2));
  else {
    for (const result of results) {
      console.log(
        result.outcome === "pass"
          ? `PASS ${result.name}`
          : `FAIL ${result.name}: ${result.reason}`,
      );
    }
  }
  if (results.some((result) => result.outcome === "fail")) process.exitCode = 1;
}

function cleanup() {
  for (const dir of workdirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  }
}

try {
  await main();
} finally {
  cleanup();
}
// ConPTY can retain its worker port after a clean CLI exit.
if (process.platform === "win32") process.exit(process.exitCode ?? 0);
