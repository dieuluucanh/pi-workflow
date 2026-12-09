import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { journalProofPath, readJournalQualification } from "../journal-qualification.ts";

const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

function setup() {
  const root = mkdtempSync(path.join(os.tmpdir(), "app-pilot-journal-proof-"));
  const agentDir = path.join(root, "agent");
  const artifactRoot = path.join(root, "pkg");
  const bundle = path.join(artifactRoot, "native", "artifacts", "win-x64");
  mkdirSync(path.join(agentDir, "runtime", "app-pilot"), { recursive: true });
  mkdirSync(bundle, { recursive: true });
  const helper = Buffer.from("MZ helper fixture"), journal = Buffer.from("MZ journal fixture");
  writeFileSync(path.join(bundle, "AppPilot.Helper.exe"), helper);
  writeFileSync(path.join(bundle, "AppPilot.JournalHost.exe"), journal);
  const qualification = {
    contract: "app-pilot-journal-publication-v1", os: "win32", osBuild: "10.0.26300", filesystem: "NTFS", storage: "local-fixed",
    elevation: "non-elevated", volume: "82179da1705476f7", noReplace: "proved", atomicPublish: "proved", writeThrough: "proved",
    flushFileBuffers: "proved", ownerAcl: "proved", crashTest: "proved", provedAt: 1, evidenceRef: "jr_testevidence1",
  };
  const record = {
    version: 1, qualification,
    bundle: { helperSha256: sha(helper), journalHostSha256: sha(journal), protocol: 2, sdk: "10.0.404" },
    host: { osBuild: qualification.osBuild, filesystem: "NTFS", storage: "local-fixed", elevation: "non-elevated", volume: qualification.volume },
    provedAt: 1, evidenceRef: "jr_testevidence1",
  };
  return { root, agentDir, artifactRoot, record, write(value: unknown) { writeFileSync(journalProofPath(agentDir), JSON.stringify(value)); } };
}

test("a valid operator proof bound to the exact artifacts and tuple is accepted", () => {
  const f = setup();
  try {
    f.write(f.record);
    const accepted = readJournalQualification({ agentDir: f.agentDir, artifactRoot: f.artifactRoot });
    assert.ok(accepted);
    assert.equal(accepted.osBuild, "10.0.26300");
    assert.equal(accepted.volume, "82179da1705476f7");
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test("missing, malformed, stale or artifact-mismatched proofs keep the production gate closed", () => {
  const f = setup();
  try {
    assert.equal(readJournalQualification({ agentDir: f.agentDir, artifactRoot: f.artifactRoot }), undefined, "absent proof");
    f.write({ ...f.record, version: 2 });
    assert.equal(readJournalQualification({ agentDir: f.agentDir, artifactRoot: f.artifactRoot }), undefined, "unknown proof version");
    f.write({ ...f.record, extra: true });
    assert.equal(readJournalQualification({ agentDir: f.agentDir, artifactRoot: f.artifactRoot }), undefined, "unknown field");
    f.write({ ...f.record, bundle: { ...f.record.bundle, helperSha256: "0".repeat(64) } });
    assert.equal(readJournalQualification({ agentDir: f.agentDir, artifactRoot: f.artifactRoot }), undefined, "substituted helper");
    f.write({ ...f.record, bundle: { ...f.record.bundle, journalHostSha256: "0".repeat(64) } });
    assert.equal(readJournalQualification({ agentDir: f.agentDir, artifactRoot: f.artifactRoot }), undefined, "substituted journal host");
    f.write({ ...f.record, host: { ...f.record.host, osBuild: "10.0.99999" } });
    assert.equal(readJournalQualification({ agentDir: f.agentDir, artifactRoot: f.artifactRoot }), undefined, "live tuple mismatch");
    f.write({ ...f.record, host: { ...f.record.host, volume: "0000000000000001" } });
    assert.equal(readJournalQualification({ agentDir: f.agentDir, artifactRoot: f.artifactRoot }), undefined, "different volume");
    f.write({ ...f.record, evidenceRef: "jr_otherproof1" });
    assert.equal(readJournalQualification({ agentDir: f.agentDir, artifactRoot: f.artifactRoot }), undefined, "record/qualification mismatch");
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});
