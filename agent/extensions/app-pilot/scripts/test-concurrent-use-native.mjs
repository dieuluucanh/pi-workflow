// Opt-in runner for the native concurrent-use proof.
//
// Environment gaps (not Windows x64, missing pinned SDK, missing fixture/helper)
// are a SKIP with an exact reason and exit 0. Missing operator consent or a
// non-interactive desktop session is a BLOCKED and exit 2, never a silent skip:
// a locked desktop is caught later by the test's bounded FOCUS assertion.
//
// The scenario runs three times consecutively. Each run is a fresh test process
// (fresh fixtures and a fresh temp reservation root) with its own run index and
// its own evidence JSON. The loop stops at the first failed run: a failure is
// never retried into a pass. Only three consecutive passes count as a pass.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const testFile = path.join(root, "tests", "concurrent-use-native.test.mjs");
const RUN_COUNT = 3;
const HELPER_PROCESS_NAME = "AppPilot.Helper.exe";
const HELPER_SETTLE_DEADLINE_MS = 30_000;
const HELPER_SETTLE_INTERVAL_MS = 250;

function skip(reason) {
  console.log(`SKIP: ${reason}`);
  process.exit(0);
}

if (process.platform !== "win32" || process.arch !== "x64") {
  skip(`concurrent-use native proof requires Windows x64 (this host is ${process.platform}/${process.arch})`);
}

const sdk = spawnSync("dotnet", ["--list-sdks"], { cwd: root, encoding: "utf8", shell: false });
if (sdk.error || sdk.status !== 0 || !/^10\.0\.405\s/m.test(sdk.stdout ?? "")) {
  skip("pinned .NET SDK 10.0.405 is not installed (dotnet --list-sdks)");
}

const fixtureProject = path.join(root, "native", "Fixture.App", "Fixture.App.csproj");
const fixtureSource = path.join(root, "native", "Fixture.App", "Program.cs");
const helperExe = path.join(root, "native", "artifacts", "win-x64", "AppPilot.Helper.exe");
for (const [label, file] of [
  ["fixture project", fixtureProject],
  ["fixture source", fixtureSource],
  ["packaged helper", helperExe],
]) {
  if (!existsSync(file)) skip(`${label} is missing: ${path.relative(root, file)}`);
}

if (process.env.APP_PILOT_LIVE_UI_CONSENT !== "1") {
  console.log("BLOCKED: the concurrent-use native proof launches visible disposable AppPilot Fixture.App windows; set APP_PILOT_LIVE_UI_CONSENT=1 only after consenting");
  process.exit(2);
}

const sessionName = process.env.SESSIONNAME;
if (!sessionName || sessionName.toLowerCase() === "services") {
  console.log("BLOCKED: an interactive, unlocked desktop is required");
  process.exit(2);
}

/** Snapshot of running AppPilot.Helper.exe PIDs; unavailable is never "clean". */
function captureHelperPids() {
  const script = [
    `$processes = @(Get-CimInstance Win32_Process -Filter "Name='${HELPER_PROCESS_NAME}'" -ErrorAction Stop)`,
    "Write-Output ('PIDS ' + ((@($processes | ForEach-Object { [int]$_.ProcessId })) -join ','))",
  ].join("\n");
  const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
    encoding: "utf8",
    timeout: 20_000,
    windowsHide: true,
  });
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}`.trim();
  const match = /^PIDS ?(.*)$/m.exec(output);
  const at = new Date().toISOString();
  if (result.error || result.status !== 0 || !match) {
    return { available: false, pids: [], at, error: result.error?.message ?? `powershell exited ${result.status}: ${output}` };
  }
  const pids = match[1]
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean)
    .map(Number)
    .filter(Number.isInteger)
    .sort((left, right) => left - right);
  return { available: true, pids, at };
}

function describeHelperCheck(helperCheck) {
  if (!helperCheck.available) return "unavailable";
  if (helperCheck.clean) return `none lingering (waited ${helperCheck.waitedMs} ms)`;
  return `LINGERING ${helperCheck.lingering.join(",")} after ${helperCheck.waitedMs} ms`;
}

function sleepSync(milliseconds) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
}

/**
 * Waits (bounded) for this run's watchdog/helper processes to exit: a helper PID
 * that was absent from the pre-run-1 baseline is polled until it disappears or
 * the deadline passes. A PID still present at the deadline is a lingering
 * helper, which is a failure, never "probably exiting".
 */
function waitForHelpersToSettle(baseline) {
  const startedAt = Date.now();
  const deadline = startedAt + HELPER_SETTLE_DEADLINE_MS;
  let after = captureHelperPids();
  for (;;) {
    if (!after.available) {
      return { available: false, clean: null, lingering: [], baseline, after, waitedMs: Date.now() - startedAt, reason: "helper process list unavailable; cleanliness is not claimed" };
    }
    const lingering = after.pids.filter((pid) => !baseline.pids.includes(pid));
    if (lingering.length === 0) {
      return { available: true, clean: true, lingering: [], baseline, after, waitedMs: Date.now() - startedAt };
    }
    if (Date.now() >= deadline) {
      return { available: true, clean: false, lingering, baseline, after, waitedMs: Date.now() - startedAt };
    }
    sleepSync(HELPER_SETTLE_INTERVAL_MS);
    after = captureHelperPids();
  }
}

const built = spawnSync("dotnet", ["build", fixtureProject, "--configuration", "Debug", "--no-self-contained"], { cwd: root, stdio: "inherit", shell: false });
if (built.error || built.status !== 0) {
  console.error("BLOCKED: pinned .NET SDK unavailable or fixture build failed");
  process.exit(built.error ? 2 : built.status ?? 1);
}

// One baseline for all three runs, captured before run 1. Every run's evidence
// and the runner's own post-run check compare against exactly this list.
const helperBaseline = captureHelperPids();
if (!helperBaseline.available) {
  console.error(`BLOCKED: cannot capture the AppPilot.Helper.exe baseline: ${helperBaseline.error}`);
  process.exit(2);
}
console.log(`[helper-baseline] ${JSON.stringify(helperBaseline)}`);

const runs = [];
for (let runIndex = 1; runIndex <= RUN_COUNT; runIndex++) {
  console.log(`\n[run ${runIndex}/${RUN_COUNT}] starting`);
  const tested = spawnSync(process.execPath, ["--experimental-strip-types", "--test", testFile], {
    cwd: root,
    stdio: "inherit",
    shell: false,
    env: {
      ...process.env,
      APP_PILOT_CONCURRENT_USE_NATIVE: "1",
      APP_PILOT_RUN_INDEX: String(runIndex),
      APP_PILOT_HELPER_PID_BASELINE: JSON.stringify(helperBaseline),
    },
  });
  const exitCode = tested.error ? 2 : tested.status ?? 1;
  const helperCheck = waitForHelpersToSettle(helperBaseline);
  const passed = exitCode === 0 && helperCheck.clean === true;
  runs.push({ runIndex, exitCode, passed, helperCheck });
  console.log(`[run ${runIndex}/${RUN_COUNT}] exit ${exitCode}; helpers after: ${describeHelperCheck(helperCheck)}`);
  if (!passed) {
    console.log(`[run ${runIndex}/${RUN_COUNT}] failed; stopping (a failure is never retried into a pass)`);
    break;
  }
}

const summary = {
  schema: "app-pilot-p4-concurrent-use-three-run-summary/v1",
  requiredConsecutivePasses: RUN_COUNT,
  completedRuns: runs.length,
  runs,
  allPassed: runs.length === RUN_COUNT && runs.every((run) => run.passed),
};
console.log(`[three-run-summary] ${JSON.stringify(summary, null, 2)}`);
process.exit(summary.allPassed ? 0 : 1);
