import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile, lstat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isAmd64Pe32Plus, validateNativeBundle } from "../native-assets.ts";
import { AppPilotSessionRuntime } from "../runtime.ts";

function pe(): Buffer {
  const b = Buffer.alloc(160); b[0] = 0x4d; b[1] = 0x5a; b.writeUInt32LE(0x40, 0x3c); b.write("PE\0\0", 0x40, "ascii"); b.writeUInt16LE(0x8664, 0x44); b.writeUInt16LE(0x20b, 0x58); b[90] = 0xff; return b;
}
async function fixture(t: any) {
  const root = await mkdtemp(path.join(os.tmpdir(), "app-pilot-assets-")), bundle = path.join(root, "native", "artifacts", "win-x64");
  await mkdir(bundle, { recursive: true });
  const bytes = pe(), hash = createHash("sha256").update(bytes).digest("hex"), files = [{ path: "AppPilot.Helper.exe", size: bytes.length, sha256: hash, kind: "helper" as const }];
  await writeFile(path.join(bundle, files[0]!.path), bytes);
  const manifest = { schema: 1 as const, package: "@dieulc/app-pilot" as const, platform: "win-x64" as const, protocol: 2 as const, sdk: "10.0.404" as const, selfContained: true as const, helper: "AppPilot.Helper.exe" as const, files };
  const metadata = { schema: 1, package: manifest.package, platform: manifest.platform, architecture: "AMD64", sdk: manifest.sdk, configuration: "Release", runtime: manifest.platform, selfContained: true, protocol: manifest.protocol, helper: manifest.helper, integrity: "SHA-256 over raw file bytes; package integrity only, not code-signing/remote attestation", files: files.map(({ path: file, size, sha256 }) => ({ path: file, size, sha256 })) };
  await writeFile(path.join(bundle, "app-pilot-native-assets.json"), JSON.stringify(manifest)); await writeFile(path.join(bundle, "app-pilot-build-metadata.json"), JSON.stringify(metadata));
  t.after(() => rm(root, { recursive: true, force: true })); return { root, bundle, manifest, metadata, executable: path.join(bundle, "AppPilot.Helper.exe"), bytes };
}

test("PE validation requires bounded PE32+ AMD64 headers and handles arbitrary binary bytes", () => {
  const image = pe(); assert.equal(isAmd64Pe32Plus(image), true); assert.equal(isAmd64Pe32Plus(image.subarray(0, 89)), false);
  const wrongArch = Buffer.from(image); wrongArch.writeUInt16LE(0x14c, 0x44); assert.equal(isAmd64Pe32Plus(wrongArch), false);
  const pe32 = Buffer.from(image); pe32.writeUInt16LE(0x10b, 0x58); assert.equal(isAmd64Pe32Plus(pe32), false);
  const badOffset = Buffer.from(image); badOffset.writeUInt32LE(0xfffffff0, 0x3c); assert.equal(isAmd64Pe32Plus(badOffset), false);
  assert.equal(isAmd64Pe32Plus(Buffer.from([0xff, 0xfe, 0x80, 0x00])), false);
});

test("trusted bundle validates raw-byte hash, manifest, metadata and exact asset closure", async t => {
  const f = await fixture(t); assert.equal((await validateNativeBundle(f.executable, f.root)).manifest.platform, "win-x64");
  await writeFile(path.join(f.bundle, "unexpected.exe"), pe()); await assert.rejects(validateNativeBundle(f.executable, f.root), /closure/);
});

test("production runtime invokes the package validator before any helper process launch", async () => {
  const host = { cwd: process.cwd(), model: { provider: "p", id: "m" }, sessionManager: { getSessionId: () => "validator-test", getCwd: () => process.cwd() } };
  const runtime = new AppPilotSessionRuntime(host, async () => false);
  try {
    // The validator runs before any spawn: a substituted helper outside the packaged
    // bundle is rejected whether or not this checkout has a built win-x64 bundle.
    const substituted = path.join(os.tmpdir(), `app-pilot-substituted-${process.pid}`, "AppPilot.Helper.exe");
    await assert.rejects(runtime.startNativeHelper(substituted), /NATIVE_ASSET_UNAVAILABLE|NATIVE_ASSET_INVALID/);
  } finally { runtime.invalidate(); }
});

test("a built package bundle validates against its own manifest and build metadata", async (t) => {
  const packageRoot = fileURLToPath(new URL("..", import.meta.url));
  const executable = path.join(packageRoot, "native", "artifacts", "win-x64", "AppPilot.Helper.exe");
  try { await lstat(executable); } catch { t.skip("native/artifacts/win-x64 is not built in this checkout"); return; }
  const { manifest } = await validateNativeBundle(executable, packageRoot);
  assert.equal(manifest.platform, "win-x64");
  assert.equal(manifest.sdk, "10.0.404");
  assert.equal(manifest.helper, "AppPilot.Helper.exe");
  assert.equal(manifest.files.filter(file => file.kind === "helper").length, 1);
});

test("trusted bundle refuses tamper, wrong architecture, protocol substitution, missing assets and untrusted paths", async t => {
  const f = await fixture(t);
  await writeFile(f.executable, Buffer.from([0xff, 0xfe, 0x80])); await assert.rejects(validateNativeBundle(f.executable, f.root), /size or file type mismatch|SHA-256/);
  await writeFile(f.executable, pe());
  const wrong = pe(); wrong.writeUInt16LE(0x14c, 0x44); await writeFile(f.executable, wrong); const hash = createHash("sha256").update(wrong).digest("hex");
  const badFiles = [{ ...f.manifest.files[0]!, size: wrong.length, sha256: hash }];
  const badManifest = { ...f.manifest, files: badFiles };
  const badMetadata = { ...f.metadata, files: badFiles.map(({ path: file, size, sha256 }) => ({ path: file, size, sha256 })) };
  await writeFile(path.join(f.bundle, "app-pilot-native-assets.json"), JSON.stringify(badManifest));
  await writeFile(path.join(f.bundle, "app-pilot-build-metadata.json"), JSON.stringify(badMetadata)); await assert.rejects(validateNativeBundle(f.executable, f.root), /PE32\+ AMD64/);
  await writeFile(f.executable, pe()); await writeFile(path.join(f.bundle, "app-pilot-native-assets.json"), JSON.stringify({ ...f.manifest, protocol: 1 })); await assert.rejects(validateNativeBundle(f.executable, f.root), /contract mismatch/);
  await writeFile(path.join(f.bundle, "app-pilot-native-assets.json"), JSON.stringify(f.manifest));
  await writeFile(path.join(f.bundle, "app-pilot-build-metadata.json"), JSON.stringify(f.metadata)); await rm(path.join(f.bundle, f.manifest.helper)); await assert.rejects(validateNativeBundle(f.executable, f.root), /missing or unsafe|closure/);
  await assert.rejects(validateNativeBundle(path.join(os.tmpdir(), "substituted.exe"), f.root), /outside the trusted package/);
});
