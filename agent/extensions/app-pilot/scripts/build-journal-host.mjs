#!/usr/bin/env node
/**
 * Build the separately-versioned Win32 journal host into an isolated candidate
 * directory. This script never writes the package's shared native artifact
 * (`native/artifacts/win-x64`), which row 20 owns; it refuses such an output and
 * copies the project sources to the candidate so the package tree stays untouched.
 *
 * Usage:
 *   APP_PILOT_DOTNET_EXE=<abs dotnet.exe> node scripts/build-journal-host.mjs --output <abs dir>
 */
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PINNED_SDK = "10.0.404";
const SOURCES = ["AppPilot.JournalHost.csproj", "Program.cs"];

function fail(message) {
  process.stderr.write(`build-journal-host: ${message}\n`);
  process.exit(2);
}

const args = process.argv.slice(2);
const singleFile = args.includes("--single-file");
const outputIndex = args.indexOf("--output");
if (outputIndex < 0 || !args[outputIndex + 1]) fail("--output <absolute directory> is required");
const output = path.resolve(args[outputIndex + 1]);
if (!path.isAbsolute(args[outputIndex + 1])) fail("--output must be an absolute path");
const relative = path.relative(PACKAGE_ROOT, output);
if (!relative.startsWith("..") && !path.isAbsolute(relative)) fail("--output must be outside the package tree");
if (output.toLowerCase().startsWith(path.join(PACKAGE_ROOT, "native", "artifacts").toLowerCase())) fail("refusing to write the package's shared native artifact; use --single-file with an external output and pass APP_PILOT_JOURNAL_HOST_EXE to build:native");

const dotnet = process.env.APP_PILOT_DOTNET_EXE;
if (!dotnet || !path.isAbsolute(dotnet) || !existsSync(dotnet)) fail("APP_PILOT_DOTNET_EXE must be an absolute existing dotnet executable");
const version = spawnSync(dotnet, ["--version"], { cwd: PACKAGE_ROOT, encoding: "utf8", shell: false, windowsHide: true });
if (version.error || version.status !== 0 || String(version.stdout).trim() !== PINNED_SDK) fail(`requires exact .NET SDK ${PINNED_SDK}; no SDK was downloaded`);

const sourceRoot = path.join(PACKAGE_ROOT, "native", "AppPilot.JournalHost");
const candidateSource = path.join(output, "src");
mkdirSync(candidateSource, { recursive: true });
for (const source of SOURCES) copyFileSync(path.join(sourceRoot, source), path.join(candidateSource, source));
copyFileSync(path.join(PACKAGE_ROOT, "global.json"), path.join(output, "global.json"));
rmSync(path.join(output, "bin"), { recursive: true, force: true });

const publish = spawnSync(dotnet, [
  "publish",
  path.join(candidateSource, "AppPilot.JournalHost.csproj"),
  "--configuration", "Release",
  "--runtime", "win-x64",
  "--self-contained", "true",
  "--output", path.join(output, "bin"),
  "-p:PublishSingleFile=" + (singleFile ? "true" : "false"),
  ...(singleFile ? ["-p:IncludeNativeLibrariesForSelfExtract=true"] : []),
  "-p:Deterministic=true",
  "-p:ContinuousIntegrationBuild=true",
  "-p:DebugType=None",
  "-p:DebugSymbols=false",
  "-p:SatelliteResourceLanguages=en",
], { cwd: output, stdio: "inherit", shell: false, windowsHide: true });
if (publish.error) fail(`could not start dotnet: ${publish.error.message}`);
if (publish.status !== 0) fail(`dotnet publish failed (exit ${publish.status ?? "signal"})`);

const executable = path.join(output, "bin", "AppPilot.JournalHost.exe");
if (!existsSync(executable)) fail("publish did not produce AppPilot.JournalHost.exe");
const bytes = readFileSync(executable);
if (bytes.length < 1024 || bytes[0] !== 0x4d || bytes[1] !== 0x5a) fail("published host is not a Windows image");
process.stdout.write(`${JSON.stringify({ ok: true, executable, sha256: createHash("sha256").update(bytes).digest("hex"), sdk: PINNED_SDK, output })}\n`);
