#!/usr/bin/env node
/**
 * verify-packages.test.mjs — unit tests for the packed-import closure check.
 *
 * Pure logic only: every case is an in-memory packed file set, so no npm, no
 * tarball and no package install is involved.
 *
 *   node --test scripts/verify-packages.test.mjs     # also runs via `npm test`
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash } from "node:crypto";

import { checkNativeDistribution, findMissingPackedImports, packageNameForImport, resolvePackedTarget } from "./verify-packages.mjs";

/** Read a file from the in-memory map, failing loudly on an unexpected path. */
function reader(files) {
  return (rel) => {
    if (!Object.prototype.hasOwnProperty.call(files, rel)) {
      throw new Error(`unexpected read: ${rel}`);
    }
    return files[rel];
  };
}

function missingFor(files) {
  return findMissingPackedImports(Object.keys(files), reader(files));
}

// ── complete packages ──────────────────────────────────────────────────────

test("closure: a complete package has no missing imports", () => {
  const files = {
    "index.ts": [
      'import { a } from "./a.ts";',
      'export { b } from "./b.ts";',
      'import "./side-effect.ts";',
    ].join("\n"),
    "a.ts": 'import { b } from "./b.ts";',
    "b.ts": "export const b = 1;",
    "side-effect.ts": "export {};",
  };
  assert.deepEqual(missingFor(files), []);
});

test("closure: an extensionless specifier resolves to a packed .ts file", () => {
  const files = {
    "index.ts": 'import { a } from "./a";',
    "a.ts": "export const a = 1;",
  };
  assert.deepEqual(missingFor(files), []);
});

test("closure: a .js specifier resolves to a packed .ts file", () => {
  const files = {
    "index.ts": 'import { a } from "./a.js";',
    "a.ts": "export const a = 1;",
  };
  assert.deepEqual(missingFor(files), []);
});

test("closure: nested relative imports resolve inside the package", () => {
  const files = {
    "index.ts": 'import { a } from "./lib/a.ts";',
    "lib/a.ts": 'import { b } from "./b.ts";',
    "lib/b.ts": "export const b = 1;",
  };
  assert.deepEqual(missingFor(files), []);
});

test("closure: a directory specifier resolves to its packed index.ts", () => {
  const files = {
    "index.ts": 'import { a } from "./lib";',
    "lib/index.ts": "export const a = 1;",
  };
  assert.deepEqual(missingFor(files), []);
});

test("closure: non-relative imports are ignored", () => {
  const files = {
    "index.ts": ['import fs from "node:fs";', 'import { x } from "@scope/pkg";'].join(
      "\n",
    ),
  };
  assert.deepEqual(missingFor(files), []);
});

test("manifest dependency checks use package names for public export subpaths", () => {
  assert.equal(packageNameForImport("@earendil-works/pi-ai/compat"), "@earendil-works/pi-ai");
  assert.equal(packageNameForImport("@earendil-works/pi-ai"), "@earendil-works/pi-ai");
  assert.equal(packageNameForImport("typebox/value"), "typebox");
  assert.equal(packageNameForImport("undici"), "undici");
});

// ── missing targets ────────────────────────────────────────────────────────

test("closure: a missing static import is reported", () => {
  const files = {
    "index.ts": 'import { a } from "./thinking-levels.ts";',
  };
  assert.deepEqual(missingFor(files), [
    { from: "index.ts", spec: "./thinking-levels.ts" },
  ]);
});

test("closure: a missing bare side-effect import is reported", () => {
  const files = {
    "index.ts": 'import "./workflow-status.ts";',
  };
  assert.deepEqual(missingFor(files), [
    { from: "index.ts", spec: "./workflow-status.ts" },
  ]);
});

test("closure: a missing dynamic import is reported", () => {
  const files = {
    "index.ts": 'const mod = await import("./lazy.ts");',
  };
  assert.deepEqual(missingFor(files), [{ from: "index.ts", spec: "./lazy.ts" }]);
});

test("closure: a missing nested import is reported", () => {
  const files = {
    "index.ts": 'import { a } from "./lib/a.ts";',
    "lib/a.ts": 'import { b } from "./b.ts";',
  };
  assert.deepEqual(missingFor(files), [
    { from: "lib/a.ts", spec: "./b.ts" },
  ]);
});

test("closure: backslash separators are normalised", () => {
  const files = {
    "index.ts": 'import { a } from "./lib\\\\a.ts";',
    "lib/a.ts": "export const a = 1;",
  };
  assert.deepEqual(findMissingPackedImports(["index.ts", "lib\\a.ts"], reader(files)), []);
});

// ── resolver unit cases ────────────────────────────────────────────────────

test("resolvePackedTarget: returns null when no candidate is packed", () => {
  assert.equal(
    resolvePackedTarget("index.ts", "./missing.ts", new Set(["index.ts"])),
    null,
  );
});

test("resolvePackedTarget: prefers the exact packed path", () => {
  assert.equal(
    resolvePackedTarget("index.ts", "./a.ts", new Set(["a.ts", "a.ts/index.ts"])),
    "a.ts",
  );
});

test("native distribution gate distinguishes source pack from a verified complete helper closure", () => {
  const prefix = "native/artifacts/win-x64/", pe = Buffer.alloc(160);
  pe[0] = 0x4d; pe[1] = 0x5a; pe.writeUInt32LE(0x40, 0x3c); pe.write("PE\0\0", 0x40, "ascii"); pe.writeUInt16LE(0x8664, 0x44); pe.writeUInt16LE(0x20b, 0x58);
  const file = { path: "AppPilot.Helper.exe", size: pe.length, sha256: createHash("sha256").update(pe).digest("hex"), kind: "helper" };
  const journal = { path: "AppPilot.JournalHost.exe", size: pe.length, sha256: createHash("sha256").update(pe).digest("hex"), kind: "journal-host" };
  // The synthetic manifest/metadata pin the native SDK contract: bump these together with the required sdk in scripts/verify-packages.mjs.
  const manifest = { schema: 3, package: "@dieulc/app-pilot", platform: "win-x64", architecture: "AMD64", protocol: 2, sdk: "10.0.405", selfContained: true, helper: "AppPilot.Helper.exe", journalHost: "AppPilot.JournalHost.exe", capabilities: ["observe", "capture", "input", "cleanup"], files: [file, journal] };
  const metadata = { schema: 3, package: manifest.package, platform: "win-x64", architecture: "AMD64", protocol: 2, helper: manifest.helper, journalHost: manifest.journalHost, sdk: "10.0.405", capabilities: [...manifest.capabilities], configuration: "Release", runtime: "win-x64", selfContained: true, integrity: "SHA-256 over raw file bytes; package integrity only, not code-signing/remote attestation", files: [{ path: file.path, size: file.size, sha256: file.sha256 }, { path: journal.path, size: journal.size, sha256: journal.sha256 }] };
  const contents = { "NATIVE-NOTICES.md": "notice", "LICENSE": "license", "global.json": "sdk", "native/AppPilot.Helper/AppPilot.Helper.csproj": "project", "native/AppPilot.Helper/AuthenticatedGrantVerifier.cs": "source", "native/AppPilot.Helper/AuthenticatedInputAuthorization.cs": "source", "native/AppPilot.Helper/AuthenticatedInputDispatcher.cs": "source", "native/AppPilot.Helper/AuthenticatedObservationAuthorization.cs": "source", "native/AppPilot.Helper/AuthenticatedObservationDispatcher.cs": "source", "native/AppPilot.Helper/DesktopOwnership.cs": "source", "native/AppPilot.Helper/GuardianLedger.cs": "source", "native/AppPilot.Helper/InputGuardianHost.cs": "source", "native/AppPilot.Helper/NativeInput.cs": "source", "native/AppPilot.Helper/PrivateGuardianBinding.cs": "source", "native/AppPilot.Helper/Program.cs": "source", "native/AppPilot.Helper/WindowObservation.cs": "source", [`${prefix}AppPilot.Helper.exe`]: pe, [`${prefix}AppPilot.JournalHost.exe`]: pe, [`${prefix}app-pilot-native-assets.json`]: JSON.stringify(manifest), [`${prefix}app-pilot-build-metadata.json`]: JSON.stringify(metadata) };
  for (const name of ["WorkerDispatcher", "NativeWire", "NativeModels", "ObservationWire", "GuardianWire", "GuardianDispatcher"]) contents[`native/AppPilot.Helper/${name}.cs`] = "source";
  const check = (names = Object.keys(contents), map = contents) => checkNativeDistribution(names, name => map[name]);
  assert.match(check(["index.ts"]).join("\n"), /source npm pack is not a native release/);
  assert.deepEqual(check(), []);
  assert.match(check([...Object.keys(contents), `${prefix}rogue.dll`]).join("\n"), /unexpected executable\/runtime asset/);
  assert.match(check([...Object.keys(contents), "native/Protocol.Contract.Tests/Program.cs"]).join("\n"), /synthetic contract host/);
  assert.match(check(Object.keys(contents), { ...contents, [`${prefix}app-pilot-native-assets.json`]: JSON.stringify({ ...manifest, protocol: 1 }) }).join("\n"), /manifest contract is invalid/);
  assert.match(check(Object.keys(contents), { ...contents, [`${prefix}app-pilot-native-assets.json`]: JSON.stringify({ ...manifest, sdk: "10.0.404" }) }).join("\n"), /manifest contract is invalid/, "a stale sdk pin is refused");
  assert.match(check(Object.keys(contents), { ...contents, [`${prefix}app-pilot-native-assets.json`]: JSON.stringify({ ...manifest, capabilities: ["observe"] }) }).join("\n"), /manifest contract is invalid/, "a capability subset that the selector table does not qualify is refused");
  assert.match(check(Object.keys(contents), { ...contents, [`${prefix}app-pilot-build-metadata.json`]: JSON.stringify({ ...metadata, capabilities: ["observe"] }) }).join("\n"), /build metadata does not match/, "metadata capability drift is refused");
  assert.match(check(Object.keys(contents), { ...contents, [`${prefix}AppPilot.Helper.exe`]: Buffer.from("tampered") }).join("\n"), /size\/hash mismatch|PE32/);
});
