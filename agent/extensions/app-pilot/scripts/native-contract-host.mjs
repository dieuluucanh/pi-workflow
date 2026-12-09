import { spawnSync } from "node:child_process";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const packageRoot = fileURLToPath(new URL("../", import.meta.url));
export const project = "native/Protocol.Contract.Tests/Protocol.Contract.Tests.csproj";
export const output = "native/Protocol.Contract.Tests/bin/contract-test";
const sdk = "10.0.404";
const runtime = "10.0.15";
export const assembly = path.join(packageRoot, output, "Protocol.Contract.Tests.dll");

function isRegular(file) {
  try { const info = lstatSync(file); return info.isFile() && info.size > 0 && !path.relative(file, realpathSync(file)); }
  catch { return false; }
}
export function pinnedDotnet() {
  const selection = path.join(packageRoot, "global.json");
  if (!isRegular(selection)) throw new Error("AppPilot native contract requires a regular package-local global.json");
  const config = JSON.parse(readFileSync(selection, "utf8"));
  if (config.sdk?.version !== sdk || config.sdk.rollForward !== "disable" || config.sdk.allowPrerelease !== false) throw new Error(`AppPilot global.json must pin .NET SDK ${sdk} exactly`);
  const override = process.env.APP_PILOT_DOTNET_EXE;
  if (override !== undefined && (!path.isAbsolute(override) || !isRegular(override))) throw new Error("APP_PILOT_DOTNET_EXE must be an absolute regular dotnet executable");
  const dotnet = override ?? "dotnet";
  const r = spawnSync(dotnet, ["--version"], { cwd: packageRoot, encoding: "utf8", timeout: 15_000, windowsHide: true });
  if (r.error || r.status !== 0 || r.stdout.trim() !== sdk) throw new Error(`AppPilot native contract requires exact .NET SDK ${sdk} from the package root (or set APP_PILOT_DOTNET_EXE to its absolute path)`);
  return dotnet;
}
export function requireContractAssembly() {
  const names = [assembly, assembly.replace(/\.dll$/u, ".runtimeconfig.json"), assembly.replace(/\.dll$/u, ".deps.json")];
  if (!names.every(isRegular)) throw new Error(`Missing or unsafe compiled AppPilot contract host at ${assembly}; run npm run build:native-contract from the AppPilot package root.`);
  const config = JSON.parse(readFileSync(names[1], "utf8")).runtimeOptions;
  if (config?.tfm !== "net10.0" || config.rollForward !== "Disable" || config.framework?.name !== "Microsoft.NETCore.App" || config.framework.version !== runtime) throw new Error(`Incompatible compiled AppPilot contract runtime; run npm run build:native-contract (requires .NET ${runtime}).`);
  return assembly;
}
