/**
 * Workflow Extension — `workflow.worktree.enabled` reader tests.
 *
 * Run with: npm test   (node --test, type-stripping — no build step)
 *
 * Temp directories only; no live settings file is read or written.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { readWorktreeEnabled } from "./worktree-config.ts";

interface TempLayout {
  root: string;
  cwd: string;
  agentDir: string;
  globalPath: string;
  projectPath: string;
}

function makeLayout(): TempLayout {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-worktree-config-"));
  const cwd = path.join(root, "project");
  const agentDir = path.join(root, "agent");
  fs.mkdirSync(path.join(cwd, ".pi"), { recursive: true });
  fs.mkdirSync(agentDir, { recursive: true });
  return {
    root,
    cwd,
    agentDir,
    globalPath: path.join(agentDir, "settings.json"),
    projectPath: path.join(cwd, ".pi", "settings.json"),
  };
}

function writeJson(filePath: string, value: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(value), "utf8");
}

test("defaults to enabled when neither settings file exists", () => {
  const layout = makeLayout();
  try {
    const resolved = readWorktreeEnabled(layout.cwd, layout.agentDir);
    assert.equal(resolved.enabled, true);
    assert.equal(resolved.sources.enabled, "default");
    assert.equal(resolved.sources.global, false);
    assert.equal(resolved.sources.project, false);
    assert.deepEqual(resolved.diagnostics, []);
  } finally {
    fs.rmSync(layout.root, { recursive: true, force: true });
  }
});

test("global enabled true wins over the default", () => {
  const layout = makeLayout();
  try {
    writeJson(layout.globalPath, { workflow: { worktree: { enabled: true } } });
    const resolved = readWorktreeEnabled(layout.cwd, layout.agentDir);
    assert.equal(resolved.enabled, true);
    assert.equal(resolved.sources.enabled, "global");
    assert.equal(resolved.sources.global, true);
    assert.equal(resolved.sources.project, false);
  } finally {
    fs.rmSync(layout.root, { recursive: true, force: true });
  }
});

test("project false overrides global true field by field", () => {
  const layout = makeLayout();
  try {
    writeJson(layout.globalPath, { workflow: { worktree: { enabled: true } } });
    writeJson(layout.projectPath, { workflow: { worktree: { enabled: false } } });
    const resolved = readWorktreeEnabled(layout.cwd, layout.agentDir);
    assert.equal(resolved.enabled, false);
    assert.equal(resolved.sources.enabled, "project");
    assert.equal(resolved.sources.global, true);
    assert.equal(resolved.sources.project, true);
  } finally {
    fs.rmSync(layout.root, { recursive: true, force: true });
  }
});

test("an invalid value resolves to the default (true) with a diagnostic", () => {
  const layout = makeLayout();
  try {
    writeJson(layout.globalPath, { workflow: { worktree: { enabled: true } } });
    writeJson(layout.projectPath, {
      workflow: { worktree: { enabled: "yes" } },
    });
    const resolved = readWorktreeEnabled(layout.cwd, layout.agentDir);
    assert.equal(resolved.enabled, true);
    assert.equal(resolved.sources.enabled, "project");
    assert.equal(resolved.diagnostics.length, 1);
    assert.match(resolved.diagnostics[0] ?? "", /project settings must be a boolean/);
  } finally {
    fs.rmSync(layout.root, { recursive: true, force: true });
  }
});

test("unrelated workflow fragments are ignored", () => {
  const layout = makeLayout();
  try {
    writeJson(layout.globalPath, {
      workflow: { reviewMode: { enabled: true } },
    });
    const resolved = readWorktreeEnabled(layout.cwd, layout.agentDir);
    assert.equal(resolved.enabled, true);
    assert.equal(resolved.sources.global, false);
  } finally {
    fs.rmSync(layout.root, { recursive: true, force: true });
  }
});

test("a corrupt settings file falls back to the default (true)", () => {
  const layout = makeLayout();
  try {
    fs.writeFileSync(layout.globalPath, "{not json", "utf8");
    const resolved = readWorktreeEnabled(layout.cwd, layout.agentDir);
    assert.equal(resolved.enabled, true);
    assert.equal(resolved.sources.enabled, "default");
  } finally {
    fs.rmSync(layout.root, { recursive: true, force: true });
  }
});
