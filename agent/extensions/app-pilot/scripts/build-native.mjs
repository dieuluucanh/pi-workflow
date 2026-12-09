import { mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildNative } from "../native-build.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const output = path.join(root, "native", "artifacts", "win-x64");
if (output !== path.join(root, "native", "artifacts", "win-x64")) throw new Error("refusing to clean outside the managed AppPilot native output directory");
const journalHost = process.env.APP_PILOT_JOURNAL_HOST_EXE;
const result = buildNative({ cwd: root, project: path.join(root, "native", "AppPilot.Helper", "AppPilot.Helper.csproj"), output, ...(journalHost ? { journalHost } : {}), prepareOutput: () => { rmSync(output, { recursive: true, force: true }); mkdirSync(output, { recursive: true }); } });
console[result.status === 0 ? "log" : "error"](result.message);
process.exitCode = result.status;
