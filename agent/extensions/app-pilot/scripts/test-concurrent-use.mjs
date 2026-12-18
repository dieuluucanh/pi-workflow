#!/usr/bin/env node
/**
 * Operator-facing runner for the AppPilot concurrency harness.
 *
 * Offline mode runs deterministic tests with injectable clocks, independent
 * target/operator models and a real second process transport. Live mode is
 * separately enabled for disposable windows with informed operator consent and
 * never injects faults into regular applications.
 */
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = new Set(process.argv.slice(2));
const live = args.has("--live");
const help = args.has("--help") || args.has("-h");
const consent = args.has("--consent-disposable") && process.env.APP_PILOT_LIVE_UI_CONSENT === "1";

if (help) {
  console.log(`Usage: node scripts/test-concurrent-use.mjs [--offline] | --live --consent-disposable\n\nOffline: deterministic two-app harness and real second-process transport tests.\nLive: requires explicitly disposable interactive desktop windows, informed operator consent\n      (--consent-disposable plus APP_PILOT_LIVE_UI_CONSENT=1), and the live operator script:\n      docs/app-pilot/live-concurrent-use-operator-script.md`);
  process.exit(0);
}
if (live && !consent) {
  console.error("LIVE_CONCURRENT_USE_BLOCKED: live mode requires --consent-disposable and APP_PILOT_LIVE_UI_CONSENT=1 in a disposable interactive desktop profile. No windows were touched.");
  console.error("Follow docs/app-pilot/live-concurrent-use-operator-script.md on a separately provisioned disposable machine/guest. Offline mode remains available: node scripts/test-concurrent-use.mjs --offline");
  process.exit(2);
}
if (live) {
  console.error("LIVE_TRIAL_REQUIRES_HUMAN_OPERATOR: this offline candidate does not automate live third-party windows. Run the documented manual trial steps and collect the redacted /app-pilot diagnostics last report.");
  process.exit(3);
}
const test = path.join(root, "tests", "concurrent-use.test.ts");
const transport = path.join(root, "tests", "worker-transport.test.ts");
const result = spawnSync(process.execPath, ["--experimental-strip-types", "--test", "--test-timeout=60000", test, transport], { cwd: root, stdio: "inherit", shell: false });
process.exit(result.status ?? 1);
