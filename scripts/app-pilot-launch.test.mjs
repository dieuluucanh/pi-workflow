#!/usr/bin/env node
/**
 * app-pilot-launch.test.mjs — unit tests for scripts/app-pilot-launch.mjs.
 *
 * These tests never spawn Pi and never touch the desktop. The native-bundle hash
 * check is injected so the suite stays fast; `computeBuildId` reads only the real
 * (small) manifest/helper/index files.
 *
 *   node --test scripts/app-pilot-launch.test.mjs
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import {
  APP_PILOT_INDEX,
  APP_PILOT_TOOL_ALLOWLIST,
  buildLaunchArgs,
  checkReadiness,
  childEnvironment,
  computeBuildId,
  neutralWorkingDirectory,
  resolvePiCommand,
} from "./app-pilot-launch.mjs";

function tempAgent({ settings, auth } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "app-pilot-launch-"));
  if (settings !== undefined) fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify(settings));
  if (auth !== undefined) fs.writeFileSync(path.join(dir, "auth.json"), JSON.stringify(auth));
  return dir;
}

const OK_SETTINGS = {
  defaultProvider: "p",
  workflow: { appPilot: { version: 5, enabled: true, mode: "local", approval: "per-action" } },
};

test("buildLaunchArgs pins the tool surface and adds the explicit extension", () => {
  const args = buildLaunchArgs();
  assert.deepEqual(args.slice(0, 3), ["-e", APP_PILOT_INDEX, "-t"]);
  assert.equal(args[3], APP_PILOT_TOOL_ALLOWLIST);
  assert.ok(args.includes("--no-mcp"));
  assert.ok(!args.includes("-ne"));
  assert.ok(!args.some((arg) => arg === "read" || arg === "bash" || arg === "write"));
});

test("buildLaunchArgs supports isolated extensions and a one-run model override", () => {
  const args = buildLaunchArgs({ isolatedExtensions: true, model: "provider/model", sessionDir: "/tmp/s" });
  assert.ok(args.includes("-ne"));
  assert.deepEqual(args.slice(args.indexOf("--model"), args.indexOf("--model") + 2), ["--model", "provider/model"]);
  assert.deepEqual(args.slice(args.indexOf("--session-dir"), args.indexOf("--session-dir") + 2), ["--session-dir", "/tmp/s"]);
});

test("resolvePiCommand prefers PI_CLI and runs a JS entry through node", () => {
  const resolved = resolvePiCommand({ env: { PI_CLI: "C:/tools/cli.js" }, platform: "win32" });
  assert.equal(resolved.command, process.execPath);
  assert.deepEqual(resolved.prefix, [path.resolve("C:/tools/cli.js")]);
  assert.equal(resolved.source, "PI_CLI");
});

test("neutralWorkingDirectory is inside the agent dir and is not the repo", () => {
  const dir = neutralWorkingDirectory("C:/agent");
  assert.equal(path.resolve(dir), path.resolve("C:/agent/tmp/app-pilot-launch"));
  assert.ok(!dir.toLowerCase().includes("pi-worktrees"));
});

test("checkReadiness accepts a fresh profile with zero setup and no settings file", async () => {
  const agent = tempAgent();
  const result = await checkReadiness({ agentDir: agent, cwd: agent, validateNativeBundle: async () => ({ manifest: { schema: 3, files: [1] } }) });
  assert.equal(result.ok, true, result.errors.join("\n"));
  assert.ok(result.notes.some((note) => /zero-setup configuration resolved: enabled, mode=local/i.test(note)));
  assert.doesNotMatch(result.errors.join("\n"), /profile-setup|mode.*beta/u);
});

test("checkReadiness accepts a legacy schema-4 beta section and a stored vision credential", async () => {
  const agent = tempAgent({
    settings: { ...OK_SETTINGS, workflow: { appPilot: { version: 4, enabled: true, mode: "beta", approval: "session", beta: { sessionMinutes: 15, sessionActions: 40 }, vision: { provider: "vp", model: "vm", endpoint: "https://x/v1/chat/completions" } } } },
    auth: { vp: { type: "api_key", key: "not-a-real-key" } },
  });
  const result = await checkReadiness({ agentDir: agent, cwd: agent, validateNativeBundle: async () => ({ manifest: { schema: 3, files: [1, 2] } }) });
  assert.equal(result.ok, true, result.errors.join("\n"));
  assert.match(result.buildId ?? "", /^[a-f0-9]{16}$/);
  assert.ok(result.notes.some((note) => /vision broker credential/i.test(note)));
});

test("checkReadiness refuses a project appPilot override and an explicitly disabled mode", async () => {
  const agent = tempAgent({ settings: OK_SETTINGS });
  const project = fs.mkdtempSync(path.join(os.tmpdir(), "app-pilot-project-"));
  fs.mkdirSync(path.join(project, ".pi"), { recursive: true });
  fs.writeFileSync(path.join(project, ".pi", "settings.json"), JSON.stringify({ workflow: { appPilot: { enabled: false } } }));
  const blocked = await checkReadiness({ agentDir: agent, cwd: project, validateNativeBundle: async () => ({ manifest: { schema: 3, files: [1] } }) });
  assert.equal(blocked.ok, false);
  assert.match(blocked.errors.join("\n"), /project/);

  const off = await checkReadiness({
    agentDir: tempAgent({ settings: { workflow: { appPilot: { version: 5, enabled: true, mode: "off" } } } }),
    cwd: os.tmpdir(),
    validateNativeBundle: async () => ({ manifest: { schema: 3, files: [1] } }),
  });
  assert.equal(off.ok, false);
  assert.match(off.errors.join("\n"), /disabled/u);
});

test("childEnvironment forwards one effective profile to the child", () => {
  const env = childEnvironment({ agentDir: "C:/profile", env: { PI_CODING_AGENT_DIR: "C:/other", KEEP: "1" } });
  assert.equal(env.PI_CODING_AGENT_DIR, path.resolve("C:/profile"));
  assert.equal(env.KEEP, "1");
});

test("computeBuildId is a stable 16-hex operator build identity", () => {
  const id = computeBuildId();
  assert.match(id, /^[a-f0-9]{16}$/);
  assert.equal(id, computeBuildId());
});
