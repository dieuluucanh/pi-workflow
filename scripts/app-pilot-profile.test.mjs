#!/usr/bin/env node
/**
 * app-pilot-profile.test.mjs — unit tests for scripts/app-pilot-profile-setup.mjs.
 *
 * Pure planning is tested directly. End-to-end setup/undo runs against a temporary
 * agent directory; the normal profile is never read or written.
 *
 *   node --test scripts/app-pilot-profile.test.mjs
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  buildAppPilotSection,
  parseArgs,
  planSetup,
  planUndo,
  resolveAgentDir,
} from "./app-pilot-profile-setup.mjs";

const SCRIPT = fileURLToPath(new URL("./app-pilot-profile-setup.mjs", import.meta.url));

function tempDir(prefix = "app-pilot-profile-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("buildAppPilotSection writes a schema-4 beta section with bounded session defaults", () => {
  const section = buildAppPilotSection();
  assert.equal(section.version, 4);
  assert.equal(section.enabled, true);
  assert.equal(section.mode, "beta");
  assert.equal(section.approval, "session");
  assert.deepEqual(section.beta, { sessionMinutes: 15, sessionActions: 40 });
  assert.equal(section.vision, undefined);
});

test("buildAppPilotSection refuses an invalid vision endpoint and non-pinned url", () => {
  assert.throws(
    () => buildAppPilotSection({ vision: { provider: "p", model: "m", endpoint: "http://insecure/v1/chat/completions" } }),
    /HTTPS/,
  );
  assert.throws(
    () => buildAppPilotSection({ vision: { provider: "p", model: "m", endpoint: "https://example.com/chat" } }),
    /v1\/chat\/completions/,
  );
});

test("planSetup adds the section and preserves every unrelated key", () => {
  const settings = {
    defaultProvider: "x",
    packages: ["npm:y"],
    workflow: { reviewMode: { enabled: true } },
  };
  const plan = planSetup({ settings, options: {} });
  assert.equal(plan.ok, true);
  assert.deepEqual(plan.next.workflow.reviewMode, { enabled: true });
  assert.equal(plan.next.defaultProvider, "x");
  assert.deepEqual(plan.next.packages, ["npm:y"]);
  assert.equal(plan.next.workflow.appPilot.mode, "beta");
  assert.equal(plan.previousPresent, false);
});

test("planSetup refuses the legacy managed-child lane and a project appPilot override", () => {
  const legacy = planSetup({ settings: { workflow: { appPilotManagedChild: {} } }, options: {} });
  assert.equal(legacy.ok, false);
  assert.match(legacy.error, /legacy/);

  const project = planSetup({ settings: {}, projectSettings: { workflow: { appPilot: { enabled: false } } }, options: {} });
  assert.equal(project.ok, false);
  assert.match(project.error, /global-only/);
});

test("planUndo restores a previous section and refuses drift without --force", () => {
  const previous = { version: 3, enabled: true };
  const manifest = { version: 1, written: buildAppPilotSection(), previous: { present: true, value: previous }, workflowWasPresent: true };
  const live = { workflow: { appPilot: buildAppPilotSection(), other: 1 } };
  const restored = planUndo({ settings: live, manifest });
  assert.equal(restored.ok, true);
  assert.deepEqual(restored.next.workflow.appPilot, previous);
  assert.equal(restored.next.workflow.other, 1);

  const drifted = planUndo({ settings: { workflow: { appPilot: { enabled: false } } }, manifest });
  assert.equal(drifted.ok, false);
  assert.match(drifted.error, /--force/);
  assert.equal(planUndo({ settings: { workflow: { appPilot: { enabled: false } } }, manifest, force: true }).ok, true);
});

test("planUndo removes the key and a script-created empty workflow", () => {
  const manifest = { version: 1, written: buildAppPilotSection(), previous: { present: false }, workflowWasPresent: false };
  const plan = planUndo({ settings: { workflow: { appPilot: buildAppPilotSection() } }, manifest });
  assert.equal(plan.ok, true);
  assert.equal(plan.next.workflow, undefined);
});

test("parseArgs selects exactly one mode and resolves the agent dir from env", () => {
  assert.throws(() => parseArgs([]), /exactly one/);
  assert.throws(() => parseArgs(["--setup", "--undo"]), /exactly one/);
  assert.equal(parseArgs(["--setup"]).setup, true);
  assert.equal(parseArgs(["--undo", "--force"]).force, true);
  assert.equal(resolveAgentDir({ env: { PI_CODING_AGENT_DIR: "/tmp/agent" }, home: "/home/x" }), path.resolve("/tmp/agent"));
  assert.equal(resolveAgentDir({ env: {}, home: "/home/x" }), path.join("/home/x", ".pi", "agent"));
});

test("CLI preview writes nothing; --apply writes and --undo --apply restores the exact preimage", () => {
  const agent = tempDir();
  const project = tempDir("app-pilot-project-");
  const settingsPath = path.join(agent, "settings.json");
  const before = { defaultProvider: "keep-me", workflow: { reviewMode: { enabled: true } } };
  fs.writeFileSync(settingsPath, `${JSON.stringify(before, null, 2)}\n`);

  const preview = spawnSync(process.execPath, [SCRIPT, "--setup", "--agent-dir", agent, "--cwd", project], { encoding: "utf8" });
  assert.equal(preview.status, 0, preview.stderr);
  assert.match(preview.stdout, /Preview only/);
  assert.deepEqual(JSON.parse(fs.readFileSync(settingsPath, "utf8")), before);

  const applied = spawnSync(process.execPath, [SCRIPT, "--setup", "--apply", "--agent-dir", agent, "--cwd", project], { encoding: "utf8" });
  assert.equal(applied.status, 0, applied.stderr);
  const written = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
  assert.equal(written.workflow.appPilot.mode, "beta");
  assert.deepEqual(written.workflow.reviewMode, { enabled: true });
  assert.equal(written.defaultProvider, "keep-me");
  const result = JSON.parse(applied.stdout);
  assert.equal(fs.existsSync(result.manifestPath), true);

  const undo = spawnSync(process.execPath, [SCRIPT, "--undo", "--apply", "--agent-dir", agent], { encoding: "utf8" });
  assert.equal(undo.status, 0, undo.stderr);
  assert.deepEqual(JSON.parse(fs.readFileSync(settingsPath, "utf8")), before);
});

test("CLI refuses a project override end to end", () => {
  const agent = tempDir();
  const project = tempDir("app-pilot-project-");
  fs.mkdirSync(path.join(project, ".pi"), { recursive: true });
  fs.writeFileSync(path.join(project, ".pi", "settings.json"), JSON.stringify({ workflow: { appPilot: { enabled: false } } }));
  const run = spawnSync(process.execPath, [SCRIPT, "--setup", "--apply", "--agent-dir", agent, "--cwd", project], { encoding: "utf8" });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /global-only/);
});
