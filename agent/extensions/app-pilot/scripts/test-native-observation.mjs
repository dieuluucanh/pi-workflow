import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
if (process.platform !== "win32" || process.arch !== "x64") {
  console.log("BLOCKED: native observation fixture requires Windows x64");
  process.exit(2);
}
if (process.env.APP_PILOT_LIVE_UI_CONSENT !== "1") {
  console.log("BLOCKED: native observation fixture uses an interactive disposable desktop; set APP_PILOT_LIVE_UI_CONSENT=1 only after explicit authorization");
  process.exit(2);
}
const fixtureProject = path.join(root, "native", "Fixture.App", "Fixture.App.csproj");
const testProject = path.join(root, "native", "Observation.Tests", "Observation.Tests.csproj");
const fixtureExe = path.join(root, "native", "Fixture.App", "bin", "Debug", "net10.0-windows", "Fixture.App.exe");
const run = (args) => spawnSync("dotnet", args, { cwd: root, stdio: "inherit", shell: false });
const built = run(["build", fixtureProject, "--configuration", "Debug", "--no-self-contained"]);
if (built.error || built.status !== 0) {
  console.error("BLOCKED: pinned .NET SDK unavailable or fixture build failed");
  process.exit(built.error ? 2 : built.status ?? 1);
}
const tested = run(["run", "--project", testProject, "--", fixtureExe]);
process.exit(tested.error ? 2 : tested.status ?? 1);
