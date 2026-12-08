/**
 * Workflow Extension — Director settings tests.
 *
 * Temp directories only; the real agent settings are never read.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import {
  DEFAULT_DIRECTOR_CONFIG,
  directorConfigPaths,
  readDirectorConfig,
} from "./director-config.ts";

function layout() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-director-config-"));
  const cwd = path.join(root, "project");
  const agentDir = path.join(root, "agent");
  fs.mkdirSync(path.join(cwd, ".pi"), { recursive: true });
  fs.mkdirSync(agentDir, { recursive: true });
  return { root, cwd, agentDir };
}

function writeSettings(file: string, director: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ workflow: { director } }), "utf8");
}

test("defaults apply with no settings files", () => {
  const tmp = layout();
  try {
    const resolved = readDirectorConfig(tmp.cwd, tmp.agentDir);
    assert.deepEqual(resolved.config, DEFAULT_DIRECTOR_CONFIG);
    assert.deepEqual(resolved.sources, { global: false, project: false });
    assert.deepEqual(resolved.diagnostics, []);
  } finally {
    fs.rmSync(tmp.root, { recursive: true, force: true });
  }
});

test("project settings override global settings", () => {
  const tmp = layout();
  try {
    const paths = directorConfigPaths(tmp.cwd, tmp.agentDir);
    writeSettings(paths.global, { gate: "milestone", maxMilestones: 5 });
    writeSettings(paths.project, { gate: "roadmap", maxMilestones: 7 });
    const resolved = readDirectorConfig(tmp.cwd, tmp.agentDir);
    assert.equal(resolved.config.gate, "roadmap");
    assert.equal(resolved.config.maxMilestones, 7);
    assert.deepEqual(resolved.sources, { global: true, project: true });
  } finally {
    fs.rmSync(tmp.root, { recursive: true, force: true });
  }
});

test("an invalid value falls back with one diagnostic and never throws", () => {
  const tmp = layout();
  try {
    const paths = directorConfigPaths(tmp.cwd, tmp.agentDir);
    writeSettings(paths.global, {
      gate: "sometimes",
      maxMilestones: 999,
      maxPlannerAttempts: "3",
      plannerTimeoutMs: 5,
    });
    const resolved = readDirectorConfig(tmp.cwd, tmp.agentDir);
    assert.equal(resolved.config.gate, "roadmap");
    assert.equal(resolved.config.maxMilestones, DEFAULT_DIRECTOR_CONFIG.maxMilestones);
    assert.equal(
      resolved.config.maxPlannerAttempts,
      DEFAULT_DIRECTOR_CONFIG.maxPlannerAttempts,
    );
    assert.equal(
      resolved.config.plannerTimeoutMs,
      DEFAULT_DIRECTOR_CONFIG.plannerTimeoutMs,
    );
    assert.equal(resolved.diagnostics.length, 4);
  } finally {
    fs.rmSync(tmp.root, { recursive: true, force: true });
  }
});
