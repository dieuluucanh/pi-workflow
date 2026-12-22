import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  beginConnectedSettings,
  connectedUndoManifestPath,
  listConnectedUndoManifests,
  restoreConnectedSettings,
  type ConnectedOwnerIdentity,
} from "../connected-config.ts";

const timeout = { timeout: 10_000 };

async function tempSettings(t: { after(fn: () => Promise<void> | void): void }): Promise<{ dir: string; agentDir: string; settingsPath: string; read(): Promise<any> }> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "app-pilot-connected-config-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const agentDir = path.join(dir, "agent");
  const settingsPath = path.join(agentDir, "settings.json");
  await mkdir(agentDir, { recursive: true });
  await writeFile(settingsPath, JSON.stringify({ theme: "dark", workflow: { appPilot: { version: 4, enabled: false, mode: "off", approval: "per-action", launchCatalog: { version: 1, revision: 1, entries: [] } } } }));
  return { dir, agentDir, settingsPath, async read() { return JSON.parse(await readFile(settingsPath, "utf8")); } };
}

test("field-wise restore restores unchanged fields, preserves the edited catalog and closes the manifest", timeout, async (t) => {
  const { agentDir, settingsPath, read } = await tempSettings(t);
  const sessionId = "a".repeat(32);
  const begun = await beginConnectedSettings({ settingsPath, agentDir, sessionId });
  assert.equal(begun.ok, true);
  if (!begun.ok || !begun.written) return;
  const live = await read();
  live.workflow.appPilot.launchCatalog.revision = 9;
  await writeFile(settingsPath, JSON.stringify(live));
  const restored = await restoreConnectedSettings(begun.manifestPath, sessionId, { settingsPath });
  assert.equal(restored.status, "restored");
  assert.ok(restored.status === "restored" && restored.restoredKeys?.includes("mode"));
  assert.ok(restored.status === "restored" && restored.preserved?.includes("launchCatalog"));
  const after = await read();
  assert.equal(after.workflow.appPilot.mode, "off", "the connect-written beta mode is restored");
  assert.equal(after.workflow.appPilot.launchCatalog.revision, 9, "the user-edited catalog is left untouched");
  assert.equal(existsSync(begun.manifestPath), false, "the manifest is closed so it cannot block the next connect");
});

test("a manifest from a previous Pi session restores through allowOrphan", timeout, async (t) => {
  const { agentDir, settingsPath, read } = await tempSettings(t);
  const begun = await beginConnectedSettings({ settingsPath, agentDir, sessionId: "o".repeat(32) });
  assert.equal(begun.ok, true);
  if (!begun.ok || !begun.written) return;
  const restored = await restoreConnectedSettings(begun.manifestPath, "n".repeat(32), { allowOrphan: true, settingsPath });
  assert.equal(restored.status, "restored");
  assert.equal((await read()).workflow.appPilot.mode, "off");
  assert.equal(existsSync(begun.manifestPath), false);
});

test("a malformed manifest is reported and never blocks beginConnectedSettings", timeout, async (t) => {
  const { agentDir, settingsPath } = await tempSettings(t);
  const directory = path.join(agentDir, "runtime", "app-pilot", "connect-undo");
  await mkdir(directory, { recursive: true });
  await writeFile(path.join(directory, "bad.json"), "{");
  const scan = await listConnectedUndoManifests(agentDir);
  assert.equal(scan.valid.length, 0);
  assert.equal(scan.invalid.length, 1);
  const begun = await beginConnectedSettings({ settingsPath, agentDir, sessionId: "m".repeat(32) });
  assert.equal(begun.ok, true);
});

test("a manifest targeting a different settings file is foreign and is not restored", timeout, async (t) => {
  const { dir, agentDir, settingsPath, read } = await tempSettings(t);
  const begun = await beginConnectedSettings({ settingsPath, agentDir, sessionId: "f".repeat(32) });
  assert.equal(begun.ok, true);
  if (!begun.ok || !begun.written) return;
  const other = path.join(dir, "other", "settings.json");
  await mkdir(path.dirname(other), { recursive: true });
  await writeFile(other, JSON.stringify({ workflow: { appPilot: { version: 4, enabled: false, mode: "off" } } }));
  const restored = await restoreConnectedSettings(begun.manifestPath, "", { allowOrphan: true, settingsPath: other });
  assert.equal(restored.status, "invalid");
  assert.equal(restored.status === "invalid" ? restored.code : "", "CONNECT_MANIFEST_FOREIGN");
  assert.equal((await read()).workflow.appPilot.mode, "local", "the current settings are not touched");
});

test("a live owner refuses requireDeadOwner and is the explicit --recover-orphan override", timeout, async (t) => {
  const { agentDir, settingsPath, read } = await tempSettings(t);
  const owner = { pid: 4242, startUtcTicks: "638000000000000000" };
  const begun = await beginConnectedSettings({ settingsPath, agentDir, sessionId: "l".repeat(32), owner });
  assert.equal(begun.ok, true);
  if (!begun.ok || !begun.written) return;
  const ownerIdentity: ConnectedOwnerIdentity = { async startUtcTicks(pid) { return pid === owner.pid ? owner.startUtcTicks : undefined; } };
  const refused = await restoreConnectedSettings(begun.manifestPath, "", { allowOrphan: true, requireDeadOwner: true, ownerIdentity, settingsPath });
  assert.equal(refused.status, "invalid");
  assert.equal(refused.status === "invalid" ? refused.code : "", "OWNER_STILL_LIVE");
  const allowed = await restoreConnectedSettings(begun.manifestPath, "", { allowOrphan: true, requireDeadOwner: false, ownerIdentity, settingsPath });
  assert.equal(allowed.status, "restored");
  assert.equal((await read()).workflow.appPilot.mode, "off");
});

test("beginConnectedSettings refuses an unresolved manifest from another session", timeout, async (t) => {
  const { agentDir, settingsPath } = await tempSettings(t);
  const first = await beginConnectedSettings({ settingsPath, agentDir, sessionId: "r".repeat(32) });
  assert.equal(first.ok, true);
  if (!first.ok || !first.written) return;
  const second = await beginConnectedSettings({ settingsPath, agentDir, sessionId: "s".repeat(32) });
  assert.equal(second.ok, false);
  assert.equal(second.ok ? "" : second.code, "CONNECT_ALREADY_ACTIVE");
});

test("the manifest scan returns valid manifests newest-first and reports malformed files", timeout, async (t) => {
  const { agentDir, settingsPath } = await tempSettings(t);
  const first = await beginConnectedSettings({ settingsPath, agentDir, sessionId: "a".repeat(32) });
  assert.equal(first.ok, true);
  if (!first.ok || !first.written) return;
  const source = JSON.parse(await readFile(first.manifestPath, "utf8"));
  const secondPath = connectedUndoManifestPath(agentDir, "b".repeat(32));
  await writeFile(secondPath, JSON.stringify({ ...source, sessionId: "b".repeat(32) }));
  const directory = path.join(agentDir, "runtime", "app-pilot", "connect-undo");
  await writeFile(path.join(directory, "z-bad.json"), "{");
  const names = await readdir(directory);
  assert.ok(names.length >= 3);
  const scan = await listConnectedUndoManifests(agentDir);
  assert.equal(scan.valid.length, 2);
  assert.equal(scan.valid[0]!.manifest.sessionId, "b".repeat(32));
  assert.equal(scan.invalid.length, 1);
});
