#!/usr/bin/env node
/**
 * Human-only capture-fidelity diagnostic. It operates on one human-supplied PID and prints
 * aggregate counts/booleans only (no titles, text, pixels or per-element labels). It is not a
 * registered Pi tool and grants no authority.
 */
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
if (process.platform !== "win32" || process.arch !== "x64") {
  console.error("capture-fidelity diagnostic requires Windows x64");
  process.exit(2);
}
const pid = Number(process.argv[2]);
if (!Number.isSafeInteger(pid) || pid < 1) {
  console.error("Usage: node scripts/app-pilot-capture-fidelity.mjs <pid>");
  process.exit(2);
}
const run = spawnSync("dotnet", ["run", "--project", path.join(root, "native", "Observation.Tests", "Observation.Tests.csproj"), "--", "--fidelity", String(pid)], { cwd: root, stdio: "inherit", shell: false });
process.exit(run.status ?? 1);
