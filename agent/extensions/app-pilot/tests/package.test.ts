import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import childProcess from "node:child_process";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import appPilotExtension from "../index.ts";
import {
  APP_PILOT_CAPABILITIES,
  APP_PILOT_CONTRACT_VERSION,
  APP_PILOT_PROTOCOL_VERSION,
  APP_PILOT_PROVIDER_VERSION,
  createAppPilotProviderDescriptor,
  unavailableResult,
} from "../contracts.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");

test("package-local imports have no undeclared cross-package runtime closure", () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")) as {
    dependencies?: Record<string, string>;
    peerDependencies?: Record<string, string>;
    files: string[];
    pi: { extensions: string[] };
  };
  assert.deepEqual(manifest.dependencies ?? {}, { jiti: "2.7.0" });
  assert.deepEqual(manifest.pi.extensions, ["./index.ts"]);
  const packed = new Set(manifest.files);
  for (const required of ["index.ts", "protected-host.ts", "protected-host.cjs", "target-identity.ts", "runtime.ts", "backend.ts", "windows-backend.ts", "privacy-map.ts", "launch-catalog.ts", "launch-interlock.ts", "launch-flow.ts", "native-platforms.ts", "native-assets.ts", "evidence-store.ts", "execution-journal.ts", "journal-qualification.ts", "vision-broker.ts", "screenshot-provenance.ts", "contracts.ts", "consent.ts", "enforcement.ts", "protocol.ts", "support-trace.ts", "native-guardian-client.ts", "native-grant-wire.ts", "observation.ts", "input.ts", "input-binding.ts", "edge-target.ts", "native-build.ts", "global.json", "native/AppPilot.Helper/AppPilot.Helper.csproj", "native/AppPilot.Helper/Program.cs", "native/AppPilot.Helper/InputGuardianHost.cs", "native/AppPilot.Helper/DesktopOwnership.cs", "native/AppPilot.Helper/PrivateGuardianBinding.cs", "native/AppPilot.Helper/GuardianLedger.cs", "native/AppPilot.Helper/WindowObservation.cs", "native/AppPilot.Helper/NativeInput.cs", "native/AppPilot.JournalHost/AppPilot.JournalHost.csproj", "native/AppPilot.JournalHost/Program.cs", "native/Fixture.App/Fixture.App.csproj", "native/Fixture.App/Program.cs", "native/Observation.Tests/Observation.Tests.csproj", "native/Observation.Tests/Program.cs", "native/Observation.Tests/InputPolicyTests.cs", "native/Observation.Tests/M6ReliabilityPolicyTests.cs", "native/Observation.Tests/ForegroundPolicyTests.cs", "native/Observation.Tests/ReservationProviderFixtureTests.cs", "native/Observation.Tests/DesktopOwnershipTests.cs", "native/Observation.Tests/NativeCrashFixture.cs", "native/Concurrency.Tests/Concurrency.Tests.csproj", "native/Concurrency.Tests/Program.cs", "native/Concurrency.Tests/ReservationExclusionTests.cs", "foreground-lease.ts", "native/AppPilot.Helper/ReservationExclusion.cs", "scripts/app-pilot-zero-setup-smoke.mjs", "scripts/app-pilot-m2-trial-packet.mjs", "scripts/build-native.mjs", "scripts/build-journal-host.mjs", "scripts/app-pilot-capture-fidelity.mjs", "scripts/test-native-observation.mjs", "scripts/test-input-crash-native.mjs", "README.md", "LICENSE", "CHANGELOG.md"]) {
    assert.ok(packed.has(required), `package closure omits ${required}`);
  }
  for (const source of ["index.ts", "protected-host.ts", "target-identity.ts", "runtime.ts", "backend.ts", "windows-backend.ts", "launch-catalog.ts", "launch-interlock.ts", "launch-flow.ts", "native-platforms.ts", "native-assets.ts", "evidence-store.ts", "execution-journal.ts", "screenshot-provenance.ts", "contracts.ts", "consent.ts", "enforcement.ts", "protocol.ts", "support-trace.ts", "native-guardian-client.ts", "native-grant-wire.ts", "observation.ts", "input.ts", "input-binding.ts", "edge-target.ts", "native-build.ts", "privacy-map.ts"]) {
    const text = fs.readFileSync(path.join(ROOT, source), "utf8");
    const imports = [...text.matchAll(/(?:from\s*|import\s*)["']([^"']+)["']/g)].map((m) => m[1]);
    for (const specifier of imports) {
      if (specifier.startsWith(".")) {
        const resolved = path.resolve(ROOT, path.dirname(source), specifier);
        assert.ok(resolved.startsWith(ROOT), `import escapes package: ${specifier}`);
      } else {
        if (specifier.startsWith("node:")) continue;
        assert.ok(["@earendil-works/pi-coding-agent", "typebox"].includes(specifier), `unexpected peer: ${specifier}`);
        assert.ok(manifest.peerDependencies?.[specifier], `undeclared peer: ${specifier}`);
      }
    }
    assert.doesNotMatch(text, /(?:from\s*|import\s*)["'][^"']*(?:workflow|electron)[^"']*["']/i);
  }
});

test("factory is registration-only and registers exact AppPilot names", async () => {
  const tools: Record<string, any> = {};
  const commands: Record<string, any> = {};
  const eventRegistrations: unknown[] = [];
  const pi = {
    registerTool(tool: { name: string }) { tools[tool.name] = tool; },
    registerCommand(name: string, command: unknown) { commands[name] = command; },
    on(...args: unknown[]) { eventRegistrations.push(args); },
  };
  const calls: string[] = [];
  const originals = {
    readFileSync: fs.readFileSync,
    readdirSync: fs.readdirSync,
    existsSync: fs.existsSync,
    readFile: fs.promises.readFile,
    readdir: fs.promises.readdir,
    spawn: childProcess.spawn,
    spawnSync: childProcess.spawnSync,
    setTimeout: globalThis.setTimeout,
    setInterval: globalThis.setInterval,
    setImmediate: globalThis.setImmediate,
    processOn: process.on,
    processOnce: process.once,
    processAddListener: process.addListener,
  };
  const note = (name: string) => (...args: unknown[]) => { calls.push(name); return (originals as any)[name](...args); };
  try {
    (fs as any).readFileSync = note("readFileSync");
    (fs as any).readdirSync = note("readdirSync");
    (fs as any).existsSync = note("existsSync");
    (fs.promises as any).readFile = (...args: any[]) => { calls.push("readFile"); return (originals.readFile as any)(...args); };
    (fs.promises as any).readdir = (...args: any[]) => { calls.push("readdir"); return (originals.readdir as any)(...args); };
    (childProcess as any).spawn = (...args: any[]) => { calls.push("spawn"); return (originals.spawn as any)(...args); };
    (childProcess as any).spawnSync = (...args: any[]) => { calls.push("spawnSync"); return (originals.spawnSync as any)(...args); };
    globalThis.setTimeout = ((...args: any[]) => { calls.push("timer"); return (originals.setTimeout as any)(...args); }) as typeof setTimeout;
    globalThis.setInterval = ((...args: any[]) => { calls.push("interval"); return (originals.setInterval as any)(...args); }) as typeof setInterval;
    globalThis.setImmediate = ((...args: any[]) => { calls.push("immediate"); return (originals.setImmediate as any)(...args); }) as typeof setImmediate;
    process.on = ((...args: any[]) => { calls.push("process.on"); return originals.processOn.apply(process, args as any); }) as typeof process.on;
    process.once = ((...args: any[]) => { calls.push("process.once"); return originals.processOnce.apply(process, args as any); }) as typeof process.once;
    process.addListener = ((...args: any[]) => { calls.push("process.addListener"); return originals.processAddListener.apply(process, args as any); }) as typeof process.addListener;
    appPilotExtension(pi as never);
  } finally {
    (fs as any).readFileSync = originals.readFileSync;
    (fs as any).readdirSync = originals.readdirSync;
    (fs as any).existsSync = originals.existsSync;
    (fs.promises as any).readFile = originals.readFile;
    (fs.promises as any).readdir = originals.readdir;
    (childProcess as any).spawn = originals.spawn;
    (childProcess as any).spawnSync = originals.spawnSync;
    globalThis.setTimeout = originals.setTimeout;
    globalThis.setInterval = originals.setInterval;
    globalThis.setImmediate = originals.setImmediate;
    process.on = originals.processOn;
    process.once = originals.processOnce;
    process.addListener = originals.processAddListener;
  }
  assert.deepEqual(calls, []);
  assert.deepEqual(eventRegistrations.map((e: any) => e[0]), ["session_start", "session_tree", "session_shutdown", "model_select", "context", "context_with_system", "before_provider_request"]);
  assert.deepEqual(Object.keys(tools), ["app_pilot_status", "app_pilot_select_target", "app_pilot_launch", "app_pilot_plan", "app_pilot_propose", "app_pilot_step", "app_pilot_report", "app_pilot_stop", "app_pilot_apps", "app_pilot_observe", "app_pilot_capture", "app_pilot_input", "app_pilot_describe", "app_pilot_evidence"]);
  assert.ok(Object.values(tools).every((tool: any) => tool.executionMode === "sequential"));
  assert.deepEqual(Object.keys(commands), ["app-pilot"]);
  assert.equal(tools.app_pilot_status.parameters.additionalProperties, false);
  const status = await tools.app_pilot_status.execute();
  assert.equal(status.details.descriptor.name, "app-pilot");
  assert.equal(status.details.descriptor.capabilities.find((c: any) => c.id === "desktop.capture")?.state, "available");
  assert.equal(status.details.descriptor.capabilities.find((c: any) => c.id === "desktop.evidence")?.state, "available");
  assert.doesNotMatch(status.content[0].text, /not[- ]implemented/i, "no implemented capability may claim not-implemented");
  assert.doesNotMatch(status.details.descriptor.capabilities.find((c: any) => c.id === "desktop.status")?.reason ?? "", /not[- ]implemented/i, "desktop.status reason must not claim the backend is not implemented");
  assert.equal(status.details.diagnostics.approval.plan, false);
});

test("versioned contracts report implemented capability states and never fabricate native success", () => {
  const descriptor = createAppPilotProviderDescriptor();
  assert.equal(APP_PILOT_CONTRACT_VERSION, 2);
  assert.equal(APP_PILOT_PROVIDER_VERSION, "2.0.0");
  assert.equal(APP_PILOT_PROTOCOL_VERSION, 2);
  assert.equal(descriptor.name, "app-pilot");
  assert.equal(descriptor.capabilities, APP_PILOT_CAPABILITIES);
  assert.equal(descriptor.capabilities.find((c) => c.id === "desktop.status")?.state, "available");
  assert.equal(descriptor.capabilities.find((c) => c.id === "desktop.evidence")?.state, "available");
  assert.ok(descriptor.capabilities.filter((c) => c.id !== "desktop.status" && c.id !== "desktop.evidence").every((c) => c.state === "available"));
  assert.doesNotMatch(descriptor.capabilities.find((c) => c.id === "desktop.status")?.reason ?? "", /not[- ]implemented/i);
  const result = unavailableResult({ rootId: "r", taskId: "t", attemptId: "a", sessionId: "s", environmentId: "e" });
  assert.equal(result.contractVersion, APP_PILOT_CONTRACT_VERSION);
  assert.equal(result.status, "not-implemented");
  assert.equal(result.task?.taskId, "t");
  assert.equal(result.code, "APP_PILOT_BACKEND_NOT_IMPLEMENTED");
});

test("route-aware descriptor marks unavailable operations without adding capacity ids or changing the default identity", () => {
  const base = createAppPilotProviderDescriptor();
  const routeAvailability = Object.freeze({
    operations: Object.freeze([
      Object.freeze({ action: "observe", operation: "inspect", semantics: "inspect", state: "unavailable" as const, available: false, refusal: Object.freeze({ code: "CONCURRENT_USE_UNSUPPORTED", stage: "execution-route", missing: Object.freeze(["hostBuild", "controlClass"]), mismatched: Object.freeze([]) }) }),
      Object.freeze({ action: "capture", operation: "capture", semantics: "inspect", state: "unavailable" as const, available: false, refusal: Object.freeze({ code: "CONCURRENT_USE_UNSUPPORTED", stage: "execution-route", missing: Object.freeze(["hostBuild"]), mismatched: Object.freeze([]) }) }),
      Object.freeze({ action: "type", operation: "type", semantics: "keystrokes", state: "unavailable" as const, available: false, refusal: Object.freeze({ code: "EXECUTION_ROUTE_LIVE_AUTHORITY_REQUIRED", stage: "execution-route", missing: Object.freeze([]), mismatched: Object.freeze(["liveAuthority"]), expected: Object.freeze({ liveAuthority: true }), actual: Object.freeze({ liveAuthority: false }) }) }),
      Object.freeze({ action: "click", operation: "click", semantics: "pointer", state: "available" as const, available: true, refusal: null }),
    ]),
    firstCause: Object.freeze({ action: "observe", operation: "inspect", semantics: "inspect", code: "CONCURRENT_USE_UNSUPPORTED", stage: "execution-route", missing: Object.freeze(["hostBuild", "controlClass"]), mismatched: Object.freeze([]) }),
  });
  const aware = createAppPilotProviderDescriptor(routeAvailability);
  assert.equal(aware.contractVersion, APP_PILOT_CONTRACT_VERSION);
  assert.equal(aware.routeAvailability, routeAvailability);
  assert.deepEqual(aware.capabilities.map((capability) => capability.id), APP_PILOT_CAPABILITIES.map((capability) => capability.id), "no new AppPilotCapabilityId is added");
  const observe = aware.capabilities.find((capability) => capability.id === "desktop.observe");
  assert.equal(observe?.state, "unavailable");
  assert.match(observe?.reason ?? "", /CONCURRENT_USE_UNSUPPORTED/u);
  assert.match(observe?.reason ?? "", /missing hostBuild, controlClass/u);
  const capture = aware.capabilities.find((capability) => capability.id === "desktop.capture");
  assert.equal(capture?.state, "unavailable");
  assert.match(capture?.reason ?? "", /CONCURRENT_USE_UNSUPPORTED/u);
  const nativeAction = aware.capabilities.find((capability) => capability.id === "desktop.native-action");
  assert.equal(nativeAction?.state, "unavailable");
  assert.match(nativeAction?.reason ?? "", /EXECUTION_ROUTE_LIVE_AUTHORITY_REQUIRED/u);
  assert.match(nativeAction?.reason ?? "", /mismatched liveAuthority/u);
  assert.equal(aware.capabilities.find((capability) => capability.id === "desktop.status")?.state, "available");
  assert.equal(aware.capabilities.find((capability) => capability.id === "desktop.evidence")?.state, "available");
  // The no-argument default remains byte-identical to the base capability list.
  assert.deepEqual(createAppPilotProviderDescriptor(), base);
  assert.equal(base.capabilities, APP_PILOT_CAPABILITIES);
  assert.equal(Object.hasOwn(base, "routeAvailability"), false);
});
