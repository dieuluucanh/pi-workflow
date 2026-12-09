import { createHash } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync, type Dirent } from "node:fs";
import { spawnSync, type SpawnSyncOptions } from "node:child_process";
import path from "node:path";
import { NATIVE_PROTOCOL_VERSION } from "./native-wire.ts";
import { NATIVE_ASSET_SCHEMA, type NativeAssetEntry, type NativeAssetManifest } from "./native-assets.ts";
import { NATIVE_ASSET_MANIFEST_KEYS, isPe32PlusAmd64, selectNativePlatform, type NativePlatformDescriptor } from "./native-platforms.ts";

export interface NativeBuildOptions { platform?: NodeJS.Platform; arch?: string; run?: typeof spawnSync; cwd: string; project: string; output: string; prepareOutput?: () => void; /** Optional single-file JournalHost.exe to include in the same verified closure. */ journalHost?: string; }

function files(root: string, relative = ""): string[] {
  return readdirSync(path.join(root, relative), { withFileTypes: true }).flatMap((entry: Dirent) => {
    const rel = path.posix.join(relative.replaceAll("\\", "/"), entry.name);
    if (entry.isSymbolicLink()) throw new Error(`native publish output contains a symlink: ${rel}`);
    if (entry.isDirectory()) return files(root, rel);
    if (!entry.isFile() || /(?:\.pdb|\.deps\.json\.bak)$/i.test(entry.name)) throw new Error(`unexpected native publish output: ${rel}`);
    return [rel];
  });
}

/** The target tuple comes from the one selector table; no other build target exists. */
export function buildNative(options: NativeBuildOptions): { status: number; message: string } {
  const selection = selectNativePlatform({ platform: options.platform, arch: options.arch });
  if (!selection.available) return { status: 2, message: `AppPilot native publish target is ${selection.code}; build requires Windows x64 and pinned .NET SDK 10.0.404.` };
  const target = selection.descriptor;
  const run = options.run ?? spawnSync;
  const version = run("dotnet", ["--version"], { cwd: options.cwd, encoding: "utf8", shell: false } as SpawnSyncOptions);
  if (version.error || version.status !== 0 || String(version.stdout ?? "").trim() !== target.sdk) return { status: 2, message: `AppPilot native build requires pinned .NET SDK ${target.sdk} (roll-forward disabled); no SDK was downloaded.` };
  try { options.prepareOutput?.(); } catch (error) { return { status: 2, message: `AppPilot native output preparation failed: ${error instanceof Error ? error.message : String(error)}` }; }
  // Satellite cultures would add localized resource subdirectories that the flat, hash-verified asset closure does not accept.
  const args = ["publish", options.project, "--configuration", "Release", "--runtime", target.key, "--self-contained", "true", "--output", options.output, "-p:PublishSingleFile=false", "-p:Deterministic=true", "-p:ContinuousIntegrationBuild=true", "-p:DebugType=None", "-p:DebugSymbols=false", "-p:SatelliteResourceLanguages=en"];
  const result = run("dotnet", args, { cwd: options.cwd, stdio: "inherit", shell: false } as SpawnSyncOptions);
  if (result.error) return { status: 2, message: `AppPilot native build could not start dotnet: ${result.error.message}. Install pinned .NET SDK ${target.sdk}; no SDK was downloaded.` };
  if (result.status !== 0) return { status: result.status ?? 2, message: `AppPilot native publish failed (exit ${result.status ?? "signal"}); inspect SDK/restore diagnostics above.` };
  try {
    if (options.journalHost) {
      const bytes = readFileSync(options.journalHost);
      if (!isPe32PlusAmd64(bytes)) throw new Error("journal host is not a valid PE32+ AMD64 executable");
      writeFileSync(path.join(options.output, target.journalHost), bytes, { flag: "wx" });
    }
    const names = files(options.output).sort();
    const helper = names.includes(target.helper);
    if (!helper || !names.length) throw new Error(`self-contained publish did not produce ${target.helper} and runtime closure`);
    const fileEntries: NativeAssetEntry[] = names.map(name => { const bytes = readFileSync(path.join(options.output, name)); return { path: name, size: bytes.byteLength, sha256: createHash("sha256").update(bytes).digest("hex"), kind: name === target.helper ? "helper" as const : name === target.journalHost ? "journal-host" as const : "runtime" as const }; });
    const manifest: NativeAssetManifest = { schema: NATIVE_ASSET_SCHEMA, package: "@dieulc/app-pilot", platform: target.key, architecture: target.architectureMachine, protocol: NATIVE_PROTOCOL_VERSION, sdk: target.sdk, selfContained: true, helper: target.helper, journalHost: options.journalHost ? target.journalHost : null, capabilities: target.capabilities, files: fileEntries };
    writeFileSync(path.join(options.output, "app-pilot-native-assets.json"), `${JSON.stringify(manifest, null, 2)}\n`, { flag: "wx" });
    const metadata = { schema: NATIVE_ASSET_SCHEMA, package: manifest.package, platform: manifest.platform, architecture: target.architectureMachine, sdk: target.sdk, configuration: "Release", runtime: target.key, selfContained: true, protocol: NATIVE_PROTOCOL_VERSION, helper: target.helper, journalHost: manifest.journalHost, capabilities: target.capabilities, integrity: "SHA-256 over raw file bytes; package integrity only, not code-signing/remote attestation", files: fileEntries.map(({ path: file, size, sha256 }) => ({ path: file, size, sha256 })) };
    writeMetadata(path.join(options.output, "app-pilot-build-metadata.json"), metadata, target);
  } catch (error) { return { status: 2, message: `AppPilot native publish output rejected: ${error instanceof Error ? error.message : String(error)}` }; }
  return { status: 0, message: `AppPilot self-contained helper and hashed runtime closure published to ${options.output}` };
}

function writeMetadata(file: string, metadata: Record<string, unknown>, target: NativePlatformDescriptor): void {
  // The manifest/metadata key sets are shared with the verifier so a build cannot
  // emit a shape that `validateNativeBundle` would refuse.
  const expected = [...NATIVE_ASSET_MANIFEST_KEYS, "configuration", "runtime", "integrity"];
  if (Object.keys(metadata).some(key => !expected.includes(key))) throw new Error(`build metadata field set diverged from the schema for ${target.key}`);
  writeFileSync(file, `${JSON.stringify(metadata, null, 2)}\n`, { flag: "wx" });
}
