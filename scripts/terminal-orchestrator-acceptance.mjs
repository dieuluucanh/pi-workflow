#!/usr/bin/env node
/**
 * Terminal Orchestrator acceptance — static/liveness gate.
 *
 * A full live PTY/provider walkthrough requires a disposable interactive
 * terminal, a credential-free or authorized provider, and a real child turn.
 * This script performs the deterministic part that can run in the worktree:
 * the installed stock CLI is read-only probed with a throwaway profile dir, and
 * the packaged Workflow entry still exposes the default factory while the
 * removed host-composition adapter is absent.
 *
 * The live Orchestrator PTY/provider flow is reported as NOT RUN. The package's
 * real-SDK and hermetic tests cover the source path; this gate never claims a
 * live run it did not perform.
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "..");
const workflowEntry = path.join(root, "agent", "extensions", "workflow", "index.ts");
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-orchestrator-regression-"));

function probeStockCli() {
  const candidates =
    process.platform === "win32" ? ["pi.cmd", "pi"] : ["pi"];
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
        return {
          ok: false,
          reason: error instanceof Error ? error.message : String(error),
        };
      }
    }
  }
  return { ok: false, reason: "no pi executable found" };
}

function checkWorkflowEntry() {
  if (!fs.existsSync(workflowEntry)) {
    return { ok: false, reason: `missing Workflow entry: ${workflowEntry}` };
  }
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

try {
  const entry = checkWorkflowEntry();
  if (!entry.ok) {
    console.error(`FAIL: ${entry.reason}`);
    process.exitCode = 1;
  } else {
    console.log("PASS: Workflow default factory present; removed host-composition adapter absent.");
  }

  const cli = probeStockCli();
  if (cli.ok) {
    console.log(`PASS: read-only stock CLI probe (${cli.command} --version -> ${cli.version || "unknown"}).`);
  } else {
    console.log(`NOT RUN: installed stock CLI probe (${cli.reason}).`);
  }

  console.log("NOT RUN: live Orchestrator PTY/provider acceptance (requires an interactive disposable terminal and provider).");
} finally {
  try {
    fs.rmSync(tempDir, { recursive: true, force: true });
  } catch {
    /* best-effort temp cleanup */
  }
}
