import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  BrowserJourneyCleanupIncidentLedger,
  PinnedBrowserJourneyRunner,
  type BrowserJourneyCleanupIncident,
} from "./browser-journey-subprocess.ts";

function childFixture(source: string): { root: string; runnerPath: string; digest: string } {
  const root = mkdtempSync(path.join(tmpdir(), "row8-runner-"));
  const runnerPath = path.join(root, "child.mjs");
  writeFileSync(runnerPath, source);
  const digest = createHash("sha256").update(readFileSync(runnerPath)).digest("hex");
  return { root, runnerPath, digest };
}

async function waitForExit(pid: number): Promise<boolean> {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    try {
      process.kill(pid, 0);
    } catch {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return false;
}

test("owned child disposal uses no shell and leaves no live process", async () => {
  const fixture = childFixture("setInterval(() => {}, 1000);\n");
  let runner: PinnedBrowserJourneyRunner | undefined;
  try {
    runner = await PinnedBrowserJourneyRunner.start({
      runnerPath: fixture.runnerPath,
      runnerVersion: "1.0.0",
      runnerSha256: fixture.digest,
      args: [fixture.runnerPath],
      env: { PATH: process.env.PATH ?? "" },
    });
    const pid = runner.identity.pid;
    assert.ok(pid);
    await runner.dispose();
    assert.equal(await waitForExit(pid), true);
    assert.equal(runner.cleanupIncidents.some((entry) => entry.reason === "dispose-timeout"), false);
  } finally {
    if (runner) await runner.dispose();
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("unexpected child exit retains an unresolved incident for the durable host sink", async () => {
  const fixture = childFixture("process.exit(0);\n");
  const incidents: BrowserJourneyCleanupIncident[] = [];
  let runner: PinnedBrowserJourneyRunner | undefined;
  try {
    runner = await PinnedBrowserJourneyRunner.start({
      runnerPath: fixture.runnerPath,
      runnerVersion: "1.0.0",
      runnerSha256: fixture.digest,
      args: [fixture.runnerPath],
      env: { PATH: process.env.PATH ?? "" },
      onCleanupIncident: (incident) => { incidents.push(incident); },
      incidentFilePath: path.join(fixture.root, "cleanup-incidents.json"),
    });
    for (let attempt = 0; attempt < 80 && incidents.length === 0; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.equal(incidents.length, 1);
    assert.equal(incidents[0]?.reason, "unexpected-exit");
    assert.equal(incidents[0]?.resolved, false);
    assert.deepEqual(runner.cleanupIncidents, incidents);
    const restored = new BrowserJourneyCleanupIncidentLedger(
      path.join(fixture.root, "cleanup-incidents.json"),
    );
    assert.deepEqual(restored.incidents, incidents, "an unresolved incident survives host restart");
    await runner.dispose();
  } finally {
    if (runner) await runner.dispose();
    rmSync(fixture.root, { recursive: true, force: true });
  }
});
