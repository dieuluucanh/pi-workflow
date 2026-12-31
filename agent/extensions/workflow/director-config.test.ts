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
      stallTimeoutMs: 5,
    });
    const resolved = readDirectorConfig(tmp.cwd, tmp.agentDir);
    assert.equal(resolved.config.gate, "roadmap");
    assert.equal(resolved.config.maxMilestones, DEFAULT_DIRECTOR_CONFIG.maxMilestones);
    assert.equal(
      resolved.config.stallTimeoutMs,
      DEFAULT_DIRECTOR_CONFIG.stallTimeoutMs,
    );
    // The removed cap keys are inert: they add no value and no diagnostic.
    assert.equal(resolved.diagnostics.length, 3);
  } finally {
    fs.rmSync(tmp.root, { recursive: true, force: true });
  }
});

test("removed Director cap keys are ignored without diagnostics or writes", () => {
  const tmp = layout();
  try {
    const paths = directorConfigPaths(tmp.cwd, tmp.agentDir);
    const legacy = {
      maxPlannerAttempts: 9,
      maxOrchestratorAttempts: 4,
      maxQuestionsPerMilestone: 1,
      maxPlanFeedbackRounds: 99,
      maxReviewAttempts: 8,
      maxReviewRetries: 7,
    };
    writeSettings(paths.global, { gate: "milestone", maxMilestones: 4, ...legacy });
    const before = fs.readFileSync(paths.global, "utf8");
    const resolved = readDirectorConfig(tmp.cwd, tmp.agentDir);
    assert.equal(resolved.config.gate, "milestone");
    assert.equal(resolved.config.maxMilestones, 4);
    assert.equal(resolved.config.stallTimeoutMs, DEFAULT_DIRECTOR_CONFIG.stallTimeoutMs);
    assert.deepEqual(resolved.diagnostics, []);
    assert.equal(fs.readFileSync(paths.global, "utf8"), before);
    for (const key of Object.keys(legacy)) {
      assert.equal(key in resolved.config, false);
    }
  } finally {
    fs.rmSync(tmp.root, { recursive: true, force: true });
  }
});

test("providerRetries defaults to one and is clamped to 0..2", () => {
  const tmp = layout();
  try {
    const paths = directorConfigPaths(tmp.cwd, tmp.agentDir);
    assert.equal(
      readDirectorConfig(tmp.cwd, tmp.agentDir).config.providerRetries,
      DEFAULT_DIRECTOR_CONFIG.providerRetries,
    );
    writeSettings(paths.global, { providerRetries: 2 });
    assert.equal(
      readDirectorConfig(tmp.cwd, tmp.agentDir).config.providerRetries,
      2,
    );
    writeSettings(paths.global, { providerRetries: 9 });
    const invalid = readDirectorConfig(tmp.cwd, tmp.agentDir);
    assert.equal(
      invalid.config.providerRetries,
      DEFAULT_DIRECTOR_CONFIG.providerRetries,
    );
    assert.equal(invalid.diagnostics.length, 1);
  } finally {
    fs.rmSync(tmp.root, { recursive: true, force: true });
  }
});

test("engine selector: absent defaults to legacy, both values are valid", () => {
  const tmp = layout();
  try {
    const absent = readDirectorConfig(tmp.cwd, tmp.agentDir);
    assert.equal(absent.config.engine, "legacy");
    assert.equal(absent.engineSelector.state, "absent");
    assert.equal(absent.engineSelector.effective, "legacy");

    writeSettings(directorConfigPaths(tmp.cwd, tmp.agentDir).global, {
      engine: "supervisor",
    });
    const optIn = readDirectorConfig(tmp.cwd, tmp.agentDir);
    assert.equal(optIn.config.engine, "supervisor");
    assert.equal(optIn.engineSelector.state, "valid");
    assert.equal(optIn.engineSelector.raw, "supervisor");
    assert.equal(optIn.diagnostics.length, 0);

    // Project settings keep the existing precedence over global.
    writeSettings(directorConfigPaths(tmp.cwd, tmp.agentDir).project, {
      engine: "legacy",
    });
    assert.equal(readDirectorConfig(tmp.cwd, tmp.agentDir).config.engine, "legacy");
  } finally {
    fs.rmSync(tmp.root, { recursive: true, force: true });
  }
});

test("engine selector: invalid value falls back once and never selects supervisor", () => {
  const tmp = layout();
  try {
    writeSettings(directorConfigPaths(tmp.cwd, tmp.agentDir).global, {
      engine: "parallel",
    });
    const resolved = readDirectorConfig(tmp.cwd, tmp.agentDir);
    assert.equal(resolved.config.engine, "legacy");
    assert.equal(resolved.engineSelector.state, "invalid");
    assert.equal(resolved.engineSelector.raw, "parallel");
    assert.equal(
      resolved.diagnostics.filter((line) => line.includes("engine")).length,
      1,
    );
  } finally {
    fs.rmSync(tmp.root, { recursive: true, force: true });
  }
});

test("product binding is opt-in and requires Supervisor plus the roadmap gate", () => {
  const tmp = layout();
  try {
    const paths = directorConfigPaths(tmp.cwd, tmp.agentDir);
    const ordinary = readDirectorConfig(tmp.cwd, tmp.agentDir);
    assert.equal(ordinary.config.product.enabled, false);
    assert.deepEqual(ordinary.productPreflight, []);

    writeSettings(paths.global, {
      engine: "supervisor",
      gate: "roadmap",
      product: { enabled: true },
    });
    const product = readDirectorConfig(tmp.cwd, tmp.agentDir);
    assert.equal(product.config.product.enabled, true);
    assert.deepEqual(product.productPreflight, []);

    writeSettings(paths.project, { gate: "milestone" });
    const gated = readDirectorConfig(tmp.cwd, tmp.agentDir);
    assert.ok(gated.productPreflight.some((line) => line.includes('gate="roadmap"')));

    writeSettings(paths.project, { engine: "parallel" });
    const invalid = readDirectorConfig(tmp.cwd, tmp.agentDir);
    assert.equal(invalid.config.engine, "legacy");
    assert.equal(invalid.engineSelector.state, "invalid");
    assert.ok(invalid.productPreflight.some((line) => line.includes("supervisor")));
    assert.ok(invalid.diagnostics.some((line) => line.includes("product")));
  } finally {
    fs.rmSync(tmp.root, { recursive: true, force: true });
  }
});

test("invalid product settings fail closed to the disabled default", () => {
  const tmp = layout();
  try {
    writeSettings(directorConfigPaths(tmp.cwd, tmp.agentDir).global, {
      product: { enabled: "yes" },
    });
    const resolved = readDirectorConfig(tmp.cwd, tmp.agentDir);
    assert.equal(resolved.config.product.enabled, false);
    assert.deepEqual(resolved.productPreflight, []);
    assert.ok(resolved.diagnostics.some((line) => line.includes("product.enabled")));
  } finally {
    fs.rmSync(tmp.root, { recursive: true, force: true });
  }
});

test("engine selector: an unreadable settings file is not 'absent'", () => {
  const tmp = layout();
  try {
    fs.writeFileSync(
      directorConfigPaths(tmp.cwd, tmp.agentDir).project,
      "{ not json",
      "utf8",
    );
    const resolved = readDirectorConfig(tmp.cwd, tmp.agentDir);
    assert.equal(resolved.config.engine, "legacy");
    assert.equal(resolved.engineSelector.state, "unreadable");
    assert.equal(
      resolved.diagnostics.filter((line) => line.includes("engine") || line.includes("could not be read"))
        .length,
      1,
    );
  } finally {
    fs.rmSync(tmp.root, { recursive: true, force: true });
  }
});
