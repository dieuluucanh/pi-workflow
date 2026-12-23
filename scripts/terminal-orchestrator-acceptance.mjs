#!/usr/bin/env node
/**
 * Terminal Orchestrator acceptance.
 *
 * Runs the deterministic package/stock-CLI gates and, when node-pty and the Pi
 * CLI are available, drives the REAL Pi TUI in a pseudo-terminal with a
 * credential-free scripted OpenAI-compatible provider:
 *
 *   /orchestrator → user prompt → scripted orchestrator_start
 *   → scripted orchestrator_dispatch → real in-process Build child turn
 *   → scripted child completion → root report wake → /orchestrator status
 *
 * The provider only scripts model bytes. Mode switching, tool validation,
 * persistence, the real in-process child lifecycle and the TUI are production
 * code. Unavailable prerequisites are reported as NOT RUN (exit 2), never pass.
 *
 * Env overrides: PI_NODE_PTY, PI_TERMINAL_CLI, PI_TERMINAL_TRANSCRIPT_DIR.
 */
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "..");
const workflowDir = path.join(root, "agent", "extensions", "workflow");
const workflowEntry = path.join(workflowDir, "index.ts");
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-orchestrator-regression-"));
const workdirs = [tempDir];

function probeStockCli() {
  const candidates = process.platform === "win32" ? ["pi.cmd", "pi"] : ["pi"];
  for (const command of candidates) {
    try {
      const output = execFileSync(command, ["--version"], {
        cwd: root,
        encoding: "utf8",
        timeout: 20_000,
        env: {
          ...process.env,
          PI_CODING_AGENT_DIR: tempDir,
          PI_CODING_AGENT_SESSION_DIR: path.join(tempDir, "sessions"),
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      const version = output.trim().split(/\r?\n/).pop() ?? "";
      return { ok: true, command, version };
    } catch (error) {
      if (command === candidates[candidates.length - 1]) {
        return { ok: false, reason: error instanceof Error ? error.message : String(error) };
      }
    }
  }
  return { ok: false, reason: "no pi executable found" };
}

function checkWorkflowEntry() {
  if (!fs.existsSync(workflowEntry)) return { ok: false, reason: `missing Workflow entry: ${workflowEntry}` };
  const source = fs.readFileSync(workflowEntry, "utf8");
  if (!/export default function workflowExtension/.test(source)) {
    return { ok: false, reason: "the Workflow default factory is not exported" };
  }
  if (/export function createWorkflowHostExtension/.test(source)) {
    return { ok: false, reason: "the removed host-composition adapter is still exported" };
  }
  if (/BuildCompositionPort/.test(source)) {
    return { ok: false, reason: "the removed BuildCompositionPort symbol remains" };
  }
  return { ok: true };
}

// ── PTY helpers ──────────────────────────────────────────────────────

function locatePty() {
  const candidates = [
    process.env.PI_NODE_PTY,
    path.join(root, "node_modules", "node-pty", "lib", "index.js"),
    path.join(os.homedir(), "node_modules", "node-pty", "lib", "index.js"),
  ].filter(Boolean);
  return candidates.find((candidate) => fs.existsSync(candidate));
}

function locateCli() {
  const candidates = [
    process.env.PI_TERMINAL_CLI,
    path.join(workflowDir, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "bundle", "cli.js"),
    process.env.APPDATA
      ? path.join(process.env.APPDATA, "npm", "node_modules", "@earendil-works", "pi-coding-agent", "dist", "bundle", "cli.js")
      : undefined,
  ].filter(Boolean);
  return candidates.find((candidate) => fs.existsSync(candidate));
}

async function loadPtyModule(ptyPath) {
  return (await import(pathToFileURL(ptyPath).href)).default;
}

function plain(raw) {
  return raw
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, "")
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/\r\n?/g, "\n");
}

class TerminalSession {
  constructor(pty, options) {
    this.raw = "";
    this.exited = false;
    this.exitCode = undefined;
    this.proc = pty.spawn(process.execPath, options.argv, {
      name: "xterm-256color",
      cols: options.cols ?? 80,
      rows: options.rows ?? 32,
      cwd: options.cwd,
      env: options.env,
    });
    this.proc.onData((data) => { this.raw += data; });
    this.proc.onExit(({ exitCode }) => { this.exited = true; this.exitCode = exitCode; });
  }
  text() { return plain(this.raw); }
  write(data) { this.proc.write(data); }
  async waitFor(needle, { timeout = 30_000, start = 0, label } = {}) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      const text = plain(this.raw.slice(start));
      if (typeof needle === "string" ? text.includes(needle) : needle.test(text)) return text;
      if (this.exited) {
        throw new Error(`${label ?? String(needle)}: terminal exited (${this.exitCode}).\n--- tail ---\n${text.slice(-2500)}`);
      }
      await new Promise((res) => setTimeout(res, 100));
    }
    throw new Error(`${label ?? String(needle)}: not seen within ${timeout}ms.\n--- tail ---\n${this.text().slice(-3000)}`);
  }
  async idle(ms = 400) { await new Promise((res) => setTimeout(res, ms)); }
  async close() {
    if (!this.exited) this.write("\x03");
    await this.idle(200);
    if (!this.exited) this.write("\x03");
    for (let i = 0; i < 60 && !this.exited; i += 1) await this.idle(100);
    if (!this.exited) {
      try { process.kill(this.proc.pid); } catch { /* best effort */ }
      throw new Error("CLI did not exit after Ctrl+C twice");
    }
    assert.equal(this.exitCode, 0, "CLI exit");
  }
}

// ── Scripted provider ────────────────────────────────────────────────

function writeSse(response, model, delta, finish) {
  response.write(`data: ${JSON.stringify({
    id: "chatcmpl-terminal-orchestrator",
    object: "chat.completion.chunk",
    created: 1_700_000_000,
    model,
    choices: [{ index: 0, delta, finish_reason: finish }],
  })}\n\n`);
}

async function startProvider() {
  const state = { rootRequests: 0, childRequests: 0, requests: [] };
  const server = createServer((request, response) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      let body = {};
      try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { body = {}; }
      const tools = (body.tools ?? []).map((tool) => tool.function?.name).filter(Boolean);
      const isRoot = tools.includes("orchestrator_start");
      state.requests.push({ root: isRoot, tools });
      response.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });
      const model = body.model ?? "fake-1";
      writeSse(response, model, { role: "assistant", content: "" }, null);
      if (isRoot) {
        state.rootRequests += 1;
        if (state.rootRequests === 1) {
          writeSse(response, model, {
            tool_calls: [{
              index: 0,
              id: "call_orch_start",
              type: "function",
              function: {
                name: "orchestrator_start",
                arguments: JSON.stringify({ title: "PTY Orchestrator", steps: ["row one"] }),
              },
            }],
          }, null);
          writeSse(response, model, {}, "tool_calls");
        } else if (state.rootRequests === 2) {
          writeSse(response, model, {
            tool_calls: [{
              index: 0,
              id: "call_orch_dispatch",
              type: "function",
              function: {
                name: "orchestrator_dispatch",
                arguments: JSON.stringify({ rowRef: "1", instructions: "Complete row one." }),
              },
            }],
          }, null);
          writeSse(response, model, {}, "tool_calls");
        } else {
          writeSse(response, model, { content: "Orchestrator run acknowledged." }, null);
          writeSse(response, model, {}, "stop");
        }
      } else {
        state.childRequests += 1;
        writeSse(response, model, { content: "Row one is complete." }, null);
        writeSse(response, model, {}, "stop");
      }
      response.write("data: [DONE]\n\n");
      response.end();
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  return {
    state,
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    close: () => new Promise((done) => { server.close(done); server.closeAllConnections(); }),
  };
}

// ── Disposable profile/session ───────────────────────────────────────

function makeProfile(providerBaseUrl) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "pi-orch-pty-profile-"));
  const project = fs.mkdtempSync(path.join(os.tmpdir(), "pi-orch-pty-project-"));
  workdirs.push(profile, project);
  fs.mkdirSync(path.join(profile, "sessions"), { recursive: true });
  fs.writeFileSync(path.join(profile, "settings.json"), `${JSON.stringify({
    defaultProvider: "fake",
    defaultModel: "fake-1",
    workflow: {
      modelDefault: { provider: "fake", id: "fake-1" },
      commitPolicy: { mode: "never" },
    },
  }, null, 2)}\n`);
  fs.writeFileSync(path.join(profile, "models.json"), `${JSON.stringify({
    providers: {
      fake: {
        baseUrl: providerBaseUrl,
        api: "openai-completions",
        apiKey: "fake-key",
        compat: { supportsDeveloperRole: false, supportsReasoningEffort: false },
        models: [{ id: "fake-1", name: "Fake Model", input: ["text"], contextWindow: 200000 }],
      },
    },
  }, null, 2)}\n`);
  // Every role in this disposable profile points at the scripted credential-free
  // provider. Without this, the child would inherit built-in opencode-go roles.
  fs.writeFileSync(path.join(profile, "roles.json"), `${JSON.stringify({
    version: 2,
    activeRole: null,
    roles: ["planner", "explorer", "builder", "reviewer", "orchestrator", "director"].map((name) => ({
      name,
      model: { provider: "fake", id: "fake-1", thinking: "off" },
      tools: [],
      systemPromptAddendum: "",
    })),
  }, null, 2)}\n`);
  return { profile, project };
}

async function loadSdk() {
  const direct = path.join(workflowDir, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "index.js");
  if (fs.existsSync(direct)) return import(pathToFileURL(direct).href);
  const requireFromWorkflow = createRequire(path.join(workflowDir, "package.json"));
  const entry = requireFromWorkflow.resolve("@earendil-works/pi-coding-agent");
  return import(pathToFileURL(entry).href);
}

async function seedSession(project, sessionDir) {
  const sdk = await loadSdk();
  const manager = sdk.SessionManager.create(project, sessionDir);
  if (typeof manager.isPersisted === "function" && !manager.isPersisted()) manager.newSession?.();
  manager.appendMessage({ role: "user", content: [{ type: "text", text: "seeded Orchestrator session" }] });
  manager.appendCustomEntry("workflow", {
    mode: "orchestrator",
    enabled: false,
    executing: false,
    todos: [],
  });
  const sessionFile = manager.getSessionFile();
  assert.ok(sessionFile, "fresh session has a file");
  return sessionFile;
}

function buildArgv(cli, sessionFile) {
  return [
    cli,
    "-e",
    workflowEntry,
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

async function runLivePty({ ptyPath, cli, json }) {
  const pty = await loadPtyModule(ptyPath);
  const provider = await startProvider();
  const results = [];
  let transcript = "";
  try {
    const { profile, project } = makeProfile(provider.baseUrl);
    const sessionDir = path.join(profile, "sessions");
    const sessionFile = await seedSession(project, sessionDir);
    const session = new TerminalSession(pty, {
      cwd: project,
      cols: 88,
      rows: 32,
      argv: buildArgv(cli, sessionFile),
      env: {
        ...process.env,
        PI_CODING_AGENT_DIR: profile,
        PI_CODING_AGENT_SESSION_DIR: sessionDir,
        PI_OFFLINE: "1",
        TERM: "xterm-256color",
      },
    });
    const seen = async (needle, opts = {}) => session.waitFor(needle, opts);
    try {
      await seen(/\(fake\) fake-1|fake-1\s*$/m, { timeout: 60_000, label: "TUI startup" });
      await session.idle(600);
      session.write("Start a one-row Orchestrator run and dispatch it.\r");
      await seen(/Orchestrator run .* created with 1 row/i, { timeout: 45_000, label: "orchestrator_start result" });
      const deadline = Date.now() + 45_000;
      while (
        (provider.state.rootRequests < 3 || provider.state.childRequests < 1) &&
        Date.now() < deadline
      ) {
        if (session.exited) {
          throw new Error(`terminal exited (${session.exitCode}) before provider completion.\n${session.text().slice(-2000)}`);
        }
        await session.idle(150);
      }
      assert.ok(provider.state.childRequests >= 1, `real in-process child requested the provider (root=${provider.state.rootRequests}, child=${provider.state.childRequests})`);
      assert.ok(provider.state.rootRequests >= 2, `root dispatched through the real tool path (root=${provider.state.rootRequests})`);
      session.write("/orchestrator status\r");
      await seen(/(row one|PTY Orchestrator|Orchestrator run|Running|running|row 1)/, { timeout: 20_000, label: "orchestrator status" });
      transcript = session.text();
      assert.match(transcript, /Orchestrator run .* created with 1 row/i);
      assert.match(transcript, /row one|row 1/i);
      results.push({
        name: "live PTY: /orchestrator start+dispatch real in-process child",
        outcome: "pass",
        rootRequests: provider.state.rootRequests,
        childRequests: provider.state.childRequests,
      });
    } catch (error) {
      transcript = session.text();
      results.push({
        name: "live PTY: /orchestrator start+dispatch real in-process child",
        outcome: "fail",
        reason: error instanceof Error ? error.message : String(error),
      });
    } finally {
      try { await session.close(); } catch (error) {
        results.push({ name: "live PTY cleanup", outcome: "fail", reason: error instanceof Error ? error.message : String(error) });
      }
    }
  } finally {
    await provider.close();
  }
  const dir = process.env.PI_TERMINAL_TRANSCRIPT_DIR;
  if (dir) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "terminal-orchestrator.log"), transcript, "utf8");
    console.error("Orchestrator transcripts:", dir);
  }
  if (json) console.log(JSON.stringify({ static: "pass", live: results, provider: provider.state }, null, 2));
  else for (const result of results) {
    console.log(result.outcome === "pass" ? `PASS: ${result.name}` : `FAIL: ${result.name}: ${result.reason}`);
  }
  if (results.some((result) => result.outcome !== "pass")) process.exitCode = 1;
}

let json = false;
try {
  json = process.argv.includes("--json");
  const entry = checkWorkflowEntry();
  if (!entry.ok) {
    console.error(`FAIL: ${entry.reason}`);
    process.exitCode = 1;
  } else if (!json) {
    console.log("PASS: Workflow default factory present; removed host-composition adapter absent.");
  }

  const cliProbe = probeStockCli();
  if (!json) {
    if (cliProbe.ok) console.log(`PASS: read-only stock CLI probe (${cliProbe.command} --version -> ${cliProbe.version || "unknown"}).`);
    else console.log(`NOT RUN: installed stock CLI probe (${cliProbe.reason}).`);
  }

  const ptyPath = locatePty();
  const cli = locateCli();
  const missing = [];
  if (!ptyPath) missing.push("node-pty (set PI_NODE_PTY)");
  if (!cli) missing.push("pi CLI (set PI_TERMINAL_CLI)");
  if (missing.length > 0) {
    if (json) console.log(JSON.stringify({ static: entry.ok ? "pass" : "fail", live: "not-run", missing }, null, 2));
    else {
      console.log(`NOT RUN: live Orchestrator PTY/provider acceptance — missing ${missing.join(", ")}.`);
    }
    if (entry.ok) process.exitCode = 2;
  } else {
    await runLivePty({ ptyPath, cli, json });
  }
} catch (error) {
  console.error(`FAIL: ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
  process.exitCode = 1;
} finally {
  for (const dir of workdirs.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
}
if (process.platform === "win32") process.exit(process.exitCode ?? 0);
