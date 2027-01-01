#!/usr/bin/env node
/**
 * Pack the Workflow package and exercise the freshly extracted tarball in a
 * disposable profile with the pinned locally installed SDK. No installed
 * profile, Director checkout or session-worktree is touched.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

const root = process.cwd();
const tempRoot = fs.mkdtempSync(path.join(root, ".tmp-pack-verify-"));
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "workflow-packed-profile-"));
const log = { pack: [], smoke: null };
try {
  fs.mkdirSync(path.join(profile, ".pi", "agent"), { recursive: true });
  fs.writeFileSync(path.join(profile, ".pi", "agent", "settings.json"), "{}");
  const packOut = execFileSync(
    process.platform === "win32" ? "cmd.exe" : "npm",
    process.platform === "win32"
      ? ["/c", "npm", "pack", "--pack-destination", tempRoot]
      : ["pack", "--pack-destination", tempRoot],
    { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  );
  const tarballName = packOut.trim().split(/\r?\n/).filter(Boolean).at(-1);
  const tarballPath = path.join(tempRoot, tarballName);
  log.pack.push(`tarball=${tarballName}`, `bytes=${fs.statSync(tarballPath).size}`);
  const extractDir = path.join(tempRoot, "extracted");
  fs.mkdirSync(extractDir, { recursive: true });
  execFileSync("tar", ["-xzf", tarballName, "-C", "extracted"], { cwd: tempRoot, stdio: "pipe" });
  const pkgDir = path.join(extractDir, "package");
  const smokePath = path.join(tempRoot, "smoke.mjs");
  fs.writeFileSync(
    smokePath,
    `import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
const pkgDir = process.env.PACKED_DIR;
const load = (name) => import(pathToFileURL(path.join(pkgDir, name)).href);
const indexMod = await load("index.ts");
if (typeof indexMod.default !== "function") throw new Error("index default export missing");
const decision = await load("decision-runtime.ts");
const state = await load("recovery-state.ts");
const perf = await load("execution-perf.ts");
const manifest = JSON.parse(fs.readFileSync(path.join(pkgDir, "package.json"), "utf8"));
const request = {
  id: "R22", scopeDigest: "digest", affectedWork: "smoke ack", verifiedFacts: ["local check"],
  outstandingFields: [{ name: "rollback", label: "Rollback reference", required: true, secret: false }],
  allowedActions: ["review", "approve", "decline"],
  recommendation: { action: "review", reason: "missing rollback" },
  effectOfApproval: "one smoke effect", denialPath: "stays paused", expiry: { kind: "until-material-change", at: null },
  material: { costCapUsd: 0, hardCostControl: true },
};
const runtime = decision.createDecisionRuntime({ now: () => 1 });
if (!runtime.open(request).ok) throw new Error("open failed");
const host = (mode, hasUI, answer) => ({ mode, hasUI, async custom(){ return { answers: [{ answer, wasCustom: false, index: 1 }] }; }, async select(){ return answer; }, async input(){ return undefined; } });
const req = runtime.get("R22").request;
const terminal = await decision.presentDecisionSheet(req, { host: host("tui", true, "Review request R22") });
if (terminal.kind !== "finished" || terminal.action !== "review") throw new Error("terminal failed");
const rpc = await decision.presentDecisionSheet(req, { host: host("rpc", true, "Decline request R22") });
if (rpc.kind !== "finished" || rpc.action !== "decline") throw new Error("rpc failed");
const headless = await decision.presentDecisionSheet(req, { host: { mode: "tui", hasUI: false } });
if (headless.kind !== "headless") throw new Error("headless failed");
const restored = decision.createDecisionRuntime({ now: () => 2 });
restored.restore(runtime.durableRecords().map((r) => ({ type: "custom", customType: r.type, data: r })));
if (restored.pending().length !== 1) throw new Error("restart restore failed");
const store = state.createRecoveryStateStore();
const downgrade = store.load([{ type: "custom", customType: "workflow-recovery-state", data: { version: 99, branchId: "main" } }], { branchId: "main", generation: 1 });
if (downgrade.status !== "unknown-version" || !downgrade.requiresRevalidation) throw new Error("downgrade failed");
if (perf.createDirectBuildPerfAdapter({ enabled: false }).enabled !== false) throw new Error("perf default failed");
console.log(JSON.stringify({ version: manifest.version, files: manifest.files.length, node: process.version, sdk: process.env.SDK_VERSION ?? "unknown", terminal: terminal.action, rpc: rpc.action, headless: headless.kind, restart: "restored", downgrade: downgrade.status, perfDefault: "off" }));
`,
  );
  const sdkVersion = JSON.parse(
    fs.readFileSync(path.join(root, "node_modules/@earendil-works/pi-coding-agent/package.json"), "utf8"),
  ).version;
  const smokeOut = execFileSync(
    process.execPath,
    ["--experimental-transform-types", smokePath],
    {
      cwd: root,
      encoding: "utf8",
      env: {
        ...process.env,
        HOME: profile,
        USERPROFILE: profile,
        PI_CODING_AGENT_DIR: undefined,
        PACKED_DIR: pkgDir,
        SDK_VERSION: sdkVersion,
      },
    },
  );
  log.smoke = JSON.parse(smokeOut.trim().split(/\r?\n/).at(-1));
  console.log(JSON.stringify(log, null, 2));
} finally {
  fs.rmSync(tempRoot, { recursive: true, force: true });
  fs.rmSync(profile, { recursive: true, force: true });
}
