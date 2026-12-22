/**
 * Row 4 route-aware status/diagnostics coverage for an unqualified production runtime.
 * Everything is synthetic: no helper process, provider connection, GUI, capture or input.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createAppPilotExtensionForTest } from "../index.ts";
import { createNodeJournalNativePort, type JournalNativePort } from "../execution-journal.ts";

const DIGEST = "b".repeat(64);

function win32JournalPort(): JournalNativePort {
  const base = createNodeJournalNativePort();
  return {
    ...base,
    kind: "win32" as const,
    description: Object.freeze({ ...base.description, writeThrough: true, noReplace: true, lockFilePersistent: true, ownerAclVerified: false }),
    async verifyOwnerAcl() { return Object.freeze({ verified: true, code: "OWNER_ONLY_DACL" }); },
  };
}

function setupUnqualifiedHost() {
  const root = mkdtempSync(path.join(os.tmpdir(), "app-pilot-row4-route-availability-"));
  const settingsPaths = { global: path.join(root, "agent", "settings.json"), project: path.join(root, "project", ".pi", "settings.json") };
  mkdirSync(path.dirname(settingsPaths.global), { recursive: true });
  mkdirSync(path.dirname(settingsPaths.project), { recursive: true });
  writeFileSync(settingsPaths.global, JSON.stringify({ workflow: { appPilot: { version: 4, enabled: true, mode: "beta", approval: "session", beta: { sessionMinutes: 15, sessionActions: 40 } } } }));
  writeFileSync(settingsPaths.project, JSON.stringify({}));
  const helperPath = path.join(root, "helper.exe");
  writeFileSync(helperPath, Buffer.from([0x4d, 0x5a, 0x00, 0x00]));
  const tools: Record<string, any> = {};
  const commands: Record<string, any> = {};
  const ctx: any = {
    hasUI: true,
    cwd: "C:/project",
    model: { provider: "provider-a", id: "vision-a", input: ["text", "image"] },
    modelRegistry: { getApiKeyForProvider: async () => "test-auth" },
    signal: undefined,
    sessionManager: { getSessionId: () => "session-row4", getCwd: () => "C:/project", getBranchId: () => "branch-a", getRuntimeEpoch: () => "1", getEntries: () => [] },
    ui: { prompts: [] as any[], notices: [] as string[], async confirm(title: string, message: string) { this.prompts.push({ title, message }); return true; }, async select(_question: string, labels: string[]) { return labels[0]; }, notify(message: string) { this.notices.push(message); } },
  };
  const extension = createAppPilotExtensionForTest({
    settingsPaths,
    helperPath,
    executableDigest: DIGEST,
    nativeAssetManifestDigest: DIGEST,
    journalDirectory: path.join(root, "journal"),
    journalNativePort: win32JournalPort(),
    spawnProcess: (() => { throw new Error("fixture helper must not spawn for a passive status/diagnostics call"); }) as never,
    humanUI: { hasUI: true, async confirm() { return true; } },
  });
  extension({ registerTool(tool: any) { tools[tool.name] = tool; }, registerCommand(name: string, value: any) { commands[name] = value; }, on() {}, appendEntry() {} } as never);
  return { root, tools, commands, ctx, dispose() { rmSync(root, { recursive: true, force: true }); } };
}

test("zero-setup status is route-aware, derives local support from verified assets, and names no setup files", async () => {
  const host = setupUnqualifiedHost();
  try {
    const status = await host.tools.app_pilot_status.execute("status", {}, undefined, undefined, host.ctx);
    const descriptor = status.details.descriptor;
    assert.equal(descriptor.contractVersion, 2);
    for (const id of ["desktop.observe", "desktop.capture", "desktop.native-action"]) {
      const capability = descriptor.capabilities.find((item: any) => item.id === id);
      assert.equal(capability?.state, "unavailable", `${id} must not advertise an effect as available without a live target grant`);
      assert.match(capability?.reason ?? "", /EXECUTION_ROUTE_LIVE_AUTHORITY_REQUIRED/u);
    }
    assert.equal(descriptor.capabilities.find((item: any) => item.id === "desktop.status")?.state, "available");
    assert.equal(descriptor.capabilities.find((item: any) => item.id === "desktop.evidence")?.state, "available");
    assert.equal(status.details.diagnostics.localRouteSupport.status, "available", "verified native assets derive local routes without extra files");
    assert.equal(status.details.diagnostics.localRouteSupport.reason, "RUNTIME_LOCAL_CAPABILITIES_VERIFIED");
    assert.ok(status.details.diagnostics.localRouteSupport.modes["background-uia"].includes("observe"));
    assert.ok(status.details.diagnostics.localRouteSupport.modes["background-uia"].includes("setText"));
    assert.ok(status.details.diagnostics.localRouteSupport.modes["foreground-takeover"].includes("type"));
    const routeAvailability = descriptor.routeAvailability;
    assert.ok(routeAvailability, "route-aware status includes per-operation availability");
    assert.equal(routeAvailability.firstCause?.action, "observe");
    assert.equal(routeAvailability.firstCause?.code, "EXECUTION_ROUTE_LIVE_AUTHORITY_REQUIRED");
    assert.equal(routeAvailability.firstCause?.actual?.hostBuild, DIGEST);
    assert.equal(routeAvailability.operations.find((item: any) => item.action === "observe")?.mode, "background-uia");
    assert.equal(routeAvailability.operations.find((item: any) => item.action === "type")?.mode, "foreground-takeover");
    assert.equal(routeAvailability.operations.find((item: any) => item.action === "type")?.needsForegroundApproval, true);
    const statusText = JSON.stringify(status);
    assert.doesNotMatch(statusText, /apps add|route qualify|worker environment|route-qualification\.json|worker-environments\.json|APP_PILOT_LIVE_UI_CONSENT/u);

    await host.commands["app-pilot"].handler("diagnostics last", host.ctx);
    const exported = JSON.parse(host.ctx.ui.notices.at(-1));
    assert.equal(exported.routeAvailability.firstCause.code, "EXECUTION_ROUTE_LIVE_AUTHORITY_REQUIRED");
    assert.equal(exported.localRouteSupport.status, "available");
    const observe = exported.routeAvailability.operations.find((item: any) => item.action === "observe");
    assert.equal(observe.available, false);
    assert.equal(observe.refusal.code, "EXECUTION_ROUTE_LIVE_AUTHORITY_REQUIRED");
    assert.equal(JSON.stringify(exported).includes(host.root), false, "diagnostics remain path-free");
  } finally {
    host.dispose();
  }
});
