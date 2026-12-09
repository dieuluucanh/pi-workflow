import path from "node:path";
import { lstat, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import os from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";

if (process.platform !== "win32" || process.arch !== "x64") throw new Error("installed native smoke requires Windows x64");
// This smoke executes package code. Supply only a trusted local extraction of
// the tarball just built by the verifier; layout checks do not authenticate it.
const ownPackageRoot = fileURLToPath(new URL("../", import.meta.url));
const requestedRoot = path.resolve(process.argv[2] ?? ownPackageRoot);
const packageRoot = await realpath(requestedRoot);
if (path.relative(requestedRoot, packageRoot) || !(await lstat(packageRoot)).isDirectory()) {
  throw new Error("installed smoke requires a non-redirected AppPilot package directory");
}
// Regular files in the packed client's local runtime import graph.
for (const file of ["package.json", "protocol.ts", "native-assets.ts", "native-guardian-client.ts", "native-grant-wire.ts", "native-wire.ts", "observation.ts"]) {
  const entry = path.join(packageRoot, file);
  if (!(await lstat(entry)).isFile() || path.relative(entry, await realpath(entry))) {
    throw new Error(`installed smoke requires a regular package-local ${file}`);
  }
}
const manifest = JSON.parse(await readFile(path.join(packageRoot, "package.json"), "utf8"));
if (manifest?.name !== "@dieulc/app-pilot" || manifest.type !== "module") {
  throw new Error("installed smoke requires the @dieulc/app-pilot ESM package");
}
// The packed client validates the helper relative to its own package, not this source checkout.
const { AppPilotClient } = await import(pathToFileURL(path.join(packageRoot, "protocol.ts")).href);
const executable = path.join(packageRoot, "native", "artifacts", "win-x64", "AppPilot.Helper.exe");
const isolatedPath = await mkdtemp(path.join(os.tmpdir(), "app-pilot-no-dotnet-path-"));
try {
  process.env.PATH = isolatedPath;
  process.env.DOTNET_ROOT = isolatedPath;
  process.env.DOTNET_ROOT_X64 = isolatedPath;
  process.env.DOTNET_MULTILEVEL_LOOKUP = "0";
  const client = await AppPilotClient.start({ executable, sessionId: "app-pilot-installed-smoke", safeStatusOnly: true });
  try {
    const status = await client.request("status");
    if (status.status !== "ok" || status.code !== "ZERO_GRANT_SKELETON" || status.payload?.grants !== 0) throw new Error("helper status/zero-grant assertion failed");
    const stopped = await client.request("shutdown");
    if (stopped.status !== "ok") throw new Error("helper owner shutdown was not acknowledged");
    console.log("PASS: verified packed helper handshake/status (zero grants), owner shutdown; no .NET SDK/runtime was required by this process.");
  } finally { client.close(); }
} finally { await rm(isolatedPath, { recursive: true, force: true }); }
