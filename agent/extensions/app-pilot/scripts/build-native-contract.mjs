import { spawnSync } from "node:child_process";
import { lstatSync, realpathSync, rmSync } from "node:fs";
import path from "node:path";
import { output, packageRoot, pinnedDotnet, project, requireContractAssembly } from "./native-contract-host.mjs";

if (process.platform !== "win32" || process.arch !== "x64") throw new Error("AppPilot native contract build requires a Windows x64 host");
const dotnet = pinnedDotnet();
let dir = path.resolve(packageRoot);
for (const part of output.split("/")) {
  dir = path.join(dir, part);
  const info = lstatSync(dir, { throwIfNoEntry: false });
  if (info && (!info.isDirectory() || info.isSymbolicLink() || path.relative(dir, realpathSync(dir)))) throw new Error(`Unsafe contract output ancestor: ${dir}`);
}
rmSync(dir, { recursive: true, force: true });
const build = spawnSync(dotnet, ["build", project, "--configuration", "Release", "--output", output], {
  cwd: packageRoot, stdio: "inherit", timeout: 120_000, windowsHide: true,
});
if (build.error) throw build.error;
if (build.status !== 0) process.exitCode = build.status ?? 1;
else console.log(`Built required contract host: ${requireContractAssembly()}`);
