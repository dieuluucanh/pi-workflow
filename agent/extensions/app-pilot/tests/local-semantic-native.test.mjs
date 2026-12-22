// Opt-in Windows integration test. Only the newly spawned disposable fixture can
// be selected. The registered tools use the real worker and reservation watchdog.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createAppPilotExtensionForTest } from "../index.ts";
import { createReservationWatchdogDriver } from "../reservation-watchdog-driver.ts";
import { probeTargetIdentityOnWindows } from "../target-identity.ts";

test("registered local UIA tools write and verify once on a disposable Windows editor", {
  skip: process.platform !== "win32" || process.env.npm_lifecycle_event !== "test:editor:native",
  timeout: 45000,
}, async () => {
  const native = path.resolve(import.meta.dirname, "../native");
  const helperPath = path.join(native, "artifacts/win-x64/AppPilot.Helper.exe");
  const fixturePath = path.join(native, "Fixture.App/bin/Debug/net10.0-windows/Fixture.App.exe");
  const digest = file => createHash("sha256").update(readFileSync(file)).digest("hex");
  const executableDigest = digest(helperPath);
  const nativeAssetManifestDigest = digest(path.join(path.dirname(helperPath), "app-pilot-native-assets.json"));
  const root = mkdtempSync(path.join(os.tmpdir(), "app-pilot-native-editor-"));
  const fixture = spawn(fixturePath, ["--no-sensitive", "--selection-lists"], { stdio: "ignore" });
  const events = {}, tools = {};
  const session = randomUUID();
  const ctx = {
    hasUI: true, cwd: root, model: { provider: "fixture", id: "text-only", input: ["text"] },
    sessionManager: { getSessionId: () => session, getCwd: () => root, getBranchId: () => "a", getRuntimeEpoch: () => "1", getEntries: () => [] },
    ui: { confirm: async () => true, notify() {} },
  };
  try {
    await once(fixture, "spawn");
    const settingsPaths = { global: path.join(root, "agent/settings.json"), project: path.join(root, ".pi/settings.json") };
    for (const p of Object.values(settingsPaths)) mkdirSync(path.dirname(p), { recursive: true });
    writeFileSync(settingsPaths.global, JSON.stringify({ workflow: { appPilot: { version: 4, enabled: true, mode: "beta", approval: "session", beta: { sessionMinutes: 15, sessionActions: 40 } } } }));
    writeFileSync(settingsPaths.project, "{}");
    const probe = async () => {
      assert.equal(fixture.exitCode, null);
      const records = await probeTargetIdentityOnWindows({ processId: fixture.pid });
      return records.filter(r => r.processId === fixture.pid && r.executable.toLowerCase() === fixturePath.toLowerCase());
    };
    const extension = createAppPilotExtensionForTest({
      settingsPaths, helperPath, executableDigest, nativeAssetManifestDigest,
      humanUI: { hasUI: true, confirm: async () => true },
      attachProbe: probe, targetProbe: probe,
      reservationDriver: createReservationWatchdogDriver({ executable: helperPath, root: path.join(root, "reservations") }),
      spawnProcess() { assert.fail("No foreground helper should start"); },
    });
    extension({ registerTool(tool) { tools[tool.name] = tool; }, registerCommand() {}, on(name, cb) { events[name] = cb; }, appendEntry() {} });
    async function call(name, params) {
      const result = await tools["app_pilot_" + name].execute(name, params, undefined, undefined, ctx);
      assert.equal(result.details.status, "ok", result.content[0].text);
      return result.details;
    }
    for (let i = 0; i < 5 && !(await probe()).some(r => r.windows.length); i++) await delay(200);
    const byImage = await probeTargetIdentityOnWindows({ executable: fixturePath });
    assert.ok(byImage.some(row => row.processId === fixture.pid), "unrelated unavailable handles cannot abort the image query");
    await call("select_target", { app: "fixture.app" });
    const observed = await call("observe", {});
    assert.equal(observed.observation.empty, true);
    const text = "AP-" + randomUUID();
    const result = await call("input", { action: "setText", text, viewId: observed.viewId });
    assert.equal(result.verified, true);
    assert.equal(result.releaseVerified, true);
    assert.equal(result.valueDigest, createHash("sha256").update(text).digest("hex"));
    const after = await call("observe", {});
    assert.equal(after.observation.empty, false);
    assert.equal(after.observation.valueDigest, result.valueDigest);
    assert.ok(after.observation.nodes.every(node => !Object.hasOwn(node, "value")));
    const again = await tools.app_pilot_input.execute("repeat", { action: "setText", text: "do not overwrite" }, undefined, undefined, ctx);
    assert.equal(again.details.code, "SET_TEXT_REQUIRES_CONFIRMED_EMPTY");
    const fresh = await call("observe", {});
    const editor = fresh.observation.nodes.find(node => node.editable);
    assert.equal(fresh.observation.valueDigest, result.valueDigest);
    const replacement = "a".repeat(300) + "🌍\u00a0\"\\";
    const updated = await call("input", { action: "setValue", nodeId: editor.nodeRef, viewId: fresh.viewId, value: replacement });
    assert.equal(updated.releaseVerified, true);
    assert.equal(updated.length, [...replacement].length);
    const final = await call("observe", {});
    assert.equal(final.observation.valueDigest, createHash("sha256").update(replacement).digest("hex"));
    const button = final.observation.nodes.find(node => node.name === "Fixture button");
    const invoked = await call("input", { action: "invoke", nodeId: button.nodeRef, viewId: final.viewId });
    assert.equal(invoked.releaseVerified, true);
    const clicked = await call("observe", {});
    assert.ok(clicked.observation.nodes.some(node => node.name.includes("clicks=1")));
    const list = clicked.observation.nodes.find(node => node.name === "First list");
    const wrong = await tools.app_pilot_input.execute("wrong", { action: "select", nodeId: list.nodeRef, viewId: clicked.viewId, option: "Other list only" }, undefined, undefined, ctx);
    assert.equal(wrong.details.code, "LOCAL_SELECT_OPTION_NOT_FOUND", wrong.content[0].text);
    const beforeSelection = await call("observe", {});
    const selected = await call("input", { action: "select", nodeId: list.nodeRef, viewId: beforeSelection.viewId, option: "Two" });
    assert.equal(selected.releaseVerified, true);
    const end = await call("observe", {});
    for (const name of ["Two", "Three"]) {
      assert.equal(end.observation.nodes.find(node => node.name === name).selectionState, "selected");
    }
  } finally {
    try { await events.session_shutdown?.({}, ctx); }
    finally {
      if (fixture.pid && fixture.exitCode === null) fixture.kill();
      rmSync(root, { recursive: true, force: true });
    }
  }
});
