import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
if (process.platform !== "win32" || process.arch !== "x64") {
  console.log("BLOCKED: native input crash fixture requires Windows x64"); process.exit(2);
}
const sdk = spawnSync("dotnet", ["--list-sdks"], { cwd: root, encoding: "utf8", shell: false });
if (sdk.error || sdk.status !== 0 || !/^10\.0\.404\s/m.test(sdk.stdout ?? "")) {
  console.log("BLOCKED: pinned .NET SDK 10.0.404 is required (not installed or dotnet unavailable)"); process.exit(2);
}
if (process.env.APP_PILOT_LIVE_UI_CONSENT !== "1") {
  console.log("BLOCKED: opt-in fixture sends real input to its visible disposable AppPilot Fixture.App; set APP_PILOT_LIVE_UI_CONSENT=1 only after consenting"); process.exit(2);
}
const fixtureProject = path.join(root, "native", "Fixture.App", "Fixture.App.csproj");
const testsProject = path.join(root, "native", "Observation.Tests", "Observation.Tests.csproj");
const helperProject = path.join(root, "native", "AppPilot.Helper", "AppPilot.Helper.csproj");
const fixtureExe = path.join(root, "native", "Fixture.App", "bin", "Debug", "net10.0-windows", "Fixture.App.exe");
const helperExe = path.join(root, "native", "AppPilot.Helper", "bin", "Debug", "net10.0-windows", "AppPilot.Helper.exe");
const testsExe = path.join(root, "native", "Observation.Tests", "bin", "Debug", "net10.0-windows", "AppPilot.Observation.Tests.exe");
const run = args => spawnSync("dotnet", args, { cwd: root, stdio: "inherit", shell: false });
for (const project of [fixtureProject, helperProject, testsProject]) {
  const result = run(["build", project, "--configuration", "Debug", "--no-self-contained"]);
  if (result.error || result.status !== 0) { console.log(`BLOCKED: build prerequisite failed for ${path.basename(project)}`); process.exit(result.error ? 2 : result.status ?? 1); }
}
console.log("LIVE UI TEST: launches only the dedicated AppPilot Fixture.App, verifies OS lease contention/abandonment, registers the tray indicator and Ctrl+Alt+Pause hotkey, steals foreground, and injects fixture-only key/mouse input; do not continue without explicit consent.");
const result = spawnSync(testsExe, ["--native-crash-fixture", fixtureExe, helperExe], { cwd: root, stdio: "inherit", shell: false });
process.exit(result.error ? 2 : result.status ?? 1);
