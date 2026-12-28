import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const script = path.join(root, "scripts", "app-pilot-m2-trial-packet.mjs");
const samplePath = path.resolve(root, "../../../docs/app-pilot/m2-trial-packet-sample-2026-12-28.json");
const packagePath = path.join(root, "package.json");
const packageTestPath = path.join(root, "tests", "package.test.ts");

type JsonRecord = Record<string, any>;
type PacketResult = SpawnSyncReturns<string>;
type BundleFixture = {
  root: string;
  bundle: string;
  manifest: JsonRecord;
  metadata: JsonRecord;
  files: Array<{ path: string; size: number; sha256: string; kind: string }>;
};

function run(...args: string[]): PacketResult {
  return spawnSync(process.execPath, ["--experimental-strip-types", script, ...args], {
    cwd: root,
    encoding: "utf8",
    shell: false,
  });
}

function sha256(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function clone<T>(value: T): T {
  return structuredClone(value);
}

function writeJson(file: string, value: unknown): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

function tempRoot(t: any): string {
  const directory = mkdtempSync(path.join(os.tmpdir(), "app-pilot-m2-packet-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function snapshotTree(directory: string): Record<string, string> {
  const snapshot: Record<string, string> = {};
  const walk = (current: string, relative: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const childRelative = relative ? `${relative}/${entry.name}` : entry.name;
      const child = path.join(current, entry.name);
      if (entry.isDirectory()) walk(child, childRelative);
      else if (entry.isFile()) snapshot[childRelative] = readFileSync(child).toString("base64");
    }
  };
  walk(directory, "");
  return snapshot;
}

function assertRefusal(result: PacketResult, status: number, code: string | RegExp): void {
  assert.equal(result.status, status, `${result.stdout}\n${result.stderr}`);
  const expression = typeof code === "string" ? new RegExp(`M2_TRIAL_PACKET_${code}(?::|\\s|$)`, "u") : code;
  assert.match(result.stderr, expression);
  assert.equal(result.stdout, "");
  assert.doesNotMatch(result.stderr, /\n\s+at\s/u, "refusals must not expose a stack trace");
}

let defaultDryRunCache: any = null;
function defaultDryRun(): any {
  if (defaultDryRunCache === null) {
    const result = run("--dry-run", "--json");
    assert.equal(result.status, 0, result.stderr);
    defaultDryRunCache = JSON.parse(result.stdout);
  }
  return defaultDryRunCache;
}

function pe(fill = 0x41): Buffer {
  const bytes = Buffer.alloc(160, fill);
  bytes[0] = 0x4d;
  bytes[1] = 0x5a;
  bytes.writeUInt32LE(0x40, 0x3c);
  bytes.write("PE\0\0", 0x40, "ascii");
  bytes.writeUInt16LE(0x8664, 0x44);
  bytes.writeUInt16LE(0x20b, 0x58);
  bytes[90] = 0xff;
  return bytes;
}

function makeBundle(t: any, schema: 1 | 2 | 3 = 3): BundleFixture {
  const fixtureRoot = tempRoot(t);
  const bundle = path.join(fixtureRoot, "native", "artifacts", "win-x64");
  mkdirSync(bundle, { recursive: true });
  const helper = pe(0x41);
  const library = Buffer.from("temporary AppPilot helper library fixture", "utf8");
  const journal = pe(0x4a);
  const files: BundleFixture["files"] = [
    { path: "AppPilot.Helper.exe", size: helper.length, sha256: sha256(helper), kind: "helper" },
    { path: "AppPilot.Helper.dll", size: library.length, sha256: sha256(library), kind: "runtime" },
  ];
  writeFileSync(path.join(bundle, "AppPilot.Helper.exe"), helper);
  writeFileSync(path.join(bundle, "AppPilot.Helper.dll"), library);
  if (schema === 3) {
    files.push({ path: "AppPilot.JournalHost.exe", size: journal.length, sha256: sha256(journal), kind: "journal-host" });
    writeFileSync(path.join(bundle, "AppPilot.JournalHost.exe"), journal);
  }
  const capabilities = ["observe", "capture", "input", "cleanup"];
  const manifest: JsonRecord = {
    schema,
    package: "@dieulc/app-pilot",
    platform: "win-x64",
    ...(schema >= 2 ? { architecture: "AMD64", capabilities } : {}),
    protocol: 2,
    sdk: "10.0.405",
    selfContained: true,
    helper: "AppPilot.Helper.exe",
    ...(schema === 3 ? { journalHost: "AppPilot.JournalHost.exe" } : {}),
    files,
  };
  const metadata: JsonRecord = {
    schema,
    package: manifest.package,
    platform: manifest.platform,
    architecture: "AMD64",
    sdk: manifest.sdk,
    configuration: "Release",
    runtime: "win-x64",
    selfContained: true,
    protocol: manifest.protocol,
    helper: manifest.helper,
    ...(schema === 3 ? { journalHost: manifest.journalHost } : {}),
    ...(schema >= 2 ? { capabilities } : {}),
    integrity: "SHA-256 over raw file bytes; package integrity only, not code-signing/remote attestation",
    files: files.map(({ path: file, size, sha256: hash }) => ({ path: file, size, sha256: hash })),
  };
  writeFileSync(path.join(bundle, "app-pilot-native-assets.json"), JSON.stringify(manifest));
  writeFileSync(path.join(bundle, "app-pilot-build-metadata.json"), JSON.stringify(metadata));
  return { root: fixtureRoot, bundle, manifest, metadata, files };
}

function fixtureDryRun(fixture: BundleFixture): any {
  const result = run("--dry-run", "--json", "--artifact", fixture.bundle);
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

function passedRecord(identity: any): JsonRecord {
  const value = "AP-TEST-ONLY-7F3A9C";
  const digest = sha256(value);
  return {
    schemaVersion: 1,
    recordKind: "live-trial",
    synthetic: false,
    redacted: false,
    trialId: "temporary-test-only-passed-fixture",
    trialKind: "existing-window",
    date: "2026-12-28",
    exactPrompt: "Use AppPilot to enter AP-TEST-ONLY-7F3A9C once in the blank disposable fixture document. Verify it, leave it open and unsaved, then return control.",
    build: {
      head: identity.source.head,
      packageVersion: identity.packageVersion,
      sourceClosureSha256: identity.source.sourceClosureSha256,
    },
    nativeArtifact: clone(identity.nativeArtifact),
    target: {
      app: "Notepad-Fixture",
      edition: "packaged",
      disposable: true,
      processId: 4242,
      processStartUtcTicks: "123456789",
      windowHandle: "00001234",
    },
    document: {
      stateBefore: "empty",
      stateAfter: "contains-value",
      emptyOrDirtyApproved: true,
      unsavedAfter: true,
    },
    receipts: [
      {
        id: "select-1",
        tool: "app_pilot_select_target",
        action: "selectTarget",
        route: "background-uia",
        delivery: "confirmed",
        verification: "verified",
        release: "released",
        valueDigestSha256: null,
      },
      {
        id: "input-1",
        tool: "app_pilot_input",
        action: "setText",
        route: "background-uia",
        delivery: "confirmed",
        verification: "verified",
        release: "released",
        valueDigestSha256: digest,
      },
    ],
    claims: [
      {
        id: "claim-select",
        statement: "Test-only select-target evidence; no live trial occurred.",
        receiptId: "select-1",
      },
    ],
    independentReadback: {
      method: "windows-uia-independent",
      observedAt: "2026-12-28T12:00:00Z",
      value,
      valueDigestSha256: digest,
      matchedReceiptId: "input-1",
      performedBy: "Independent Windows UIA test observer",
    },
    operatorActivity: {
      otherApp: "editor-fixture",
      activeDuringAction: true,
      focusPreserved: true,
      evidence: "Test-only operator evidence: continued typing in editor-fixture; no live trial occurred.",
    },
    stopRetryEvents: [],
    cleanup: {
      helperProcessesLingering: 0,
      reservationReleased: true,
      clean: true,
    },
    verdict: "passed",
    verdictReason: "Temporary test-only passed fixture with independent read-back; no live trial occurred.",
  };
}

function evidenceReceipt(id: string, tool: string, action: string, overrides: JsonRecord = {}): JsonRecord {
  return {
    id,
    tool,
    action,
    route: "background-uia",
    delivery: "confirmed",
    verification: "verified",
    release: "released",
    valueDigestSha256: null,
    ...overrides,
  };
}

function writeRecord(directory: string, name: string, record: JsonRecord): string {
  const file = path.join(directory, `${name}.json`);
  writeJson(file, record);
  return file;
}

function validateRecordFile(file: string, bundle?: string, json = false): PacketResult {
  const args = ["--validate", file, "--consent-disposable"];
  if (bundle) args.push("--artifact", bundle);
  if (json) args.push("--json");
  return run(...args);
}

function renderRecordFile(file: string, bundle?: string): PacketResult {
  const args = ["--render", file, "--consent-disposable"];
  if (bundle) args.push("--artifact", bundle);
  return run(...args);
}

test("M2 packet registration, CLI exits, inert output, and comment-aware source boundary", (t) => {
  const manifest = JSON.parse(readFileSync(packagePath, "utf8"));
  assert.ok(manifest.files.includes("scripts/app-pilot-m2-trial-packet.mjs"));
  assert.equal(manifest.scripts["m2-trial-packet"], "node --experimental-strip-types scripts/app-pilot-m2-trial-packet.mjs");
  assert.ok(manifest.scripts["test:unit"].includes("tests/m2-trial-packet.test.ts"));
  const packageTest = readFileSync(packageTestPath, "utf8");
  assert.ok(packageTest.includes("scripts/app-pilot-m2-trial-packet.mjs"));
  assert.ok(packageTest.includes("packed.has(required)"));

  const help = run("--help");
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /--dry-run/u);
  assert.match(help.stdout, /--validate/u);
  assert.equal(run("-h").status, 0);
  for (const args of [[], ["--unknown"], ["--live"], ["--dry-run", "--template"], ["--validate"], ["--render"]]) {
    assertRefusal(run(...args), 2, "CLI_USAGE");
  }

  const fixture = makeBundle(t);
  const before = snapshotTree(fixture.root);
  const dry = run("--dry-run", "--json", "--artifact", fixture.bundle);
  assert.equal(dry.status, 0, dry.stderr);
  const payload = JSON.parse(dry.stdout);
  assert.equal(payload.performedDesktopAccess, false);
  assert.equal(payload.helperSpawned, false);
  assert.equal(payload.injection, "none");
  assert.equal(payload.checklist.length, 6);
  const requiredRowFields = ["id", "trialKind", "title", "preconditions", "observation", "independentCheck", "inconclusiveIf"];
  for (const row of payload.checklist) {
    for (const field of requiredRowFields) assert.ok(row[field], `${row.id} lacks ${field}`);
    assert.ok(row.exactPrompt.length > 0);
  }
  assert.deepEqual(payload.checklist.map((row: any) => row.trialKind), [
    "existing-window", "cold-launch", "launch-handoff", "keystroke-specific", "stop-retry", "operator-in-pi",
  ]);
  assert.equal(payload.emptyRecord.verdict, "not-run");
  assert.equal(payload.emptyRecord.independentReadback, null);
  assert.deepEqual(payload.emptyRecord.receipts, []);
  assert.deepEqual(payload.emptyRecord.claims, []);
  assert.deepEqual(payload.emptyRecord.stopRetryEvents, []);
  assert.equal(payload.emptyRecord.target.processId, 0);
  assert.equal(payload.emptyRecord.target.processStartUtcTicks, "0");
  assert.equal(payload.emptyRecord.target.windowHandle, "0");
  assert.equal(payload.emptyRecord.document.stateAfter, "unrecorded");
  assert.equal(payload.emptyRecord.cleanup.clean, false);
  assert.equal(payload.emptyRecord.cleanup.reservationReleased, false);
  assert.ok(payload.preparedIdentity.source.head);
  assert.match(payload.preparedIdentity.source.sourceClosureSha256, /^[a-f0-9]{64}$/u);
  assert.ok(payload.preparedIdentity.nativeArtifact.helperExeSha256);

  const templateJson = run("--template", "--json", "--artifact", fixture.bundle);
  assert.equal(templateJson.status, 0, templateJson.stderr);
  assert.deepEqual(JSON.parse(templateJson.stdout).emptyRecord, payload.emptyRecord);
  assert.deepEqual(JSON.parse(templateJson.stdout).checklist, payload.checklist);
  const template = run("--template", "--artifact", fixture.bundle);
  assert.equal(template.status, 0, template.stderr);
  assert.match(template.stdout, /Safety: no desktop access, helper spawn, focus change, clipboard access or input injection/u);
  for (const row of payload.checklist) assert.ok(template.stdout.includes(row.id), row.id);
  assert.deepEqual(snapshotTree(fixture.root), before, "inert modes must not write fixture files");

  const source = readFileSync(script, "utf8");
  const commentPattern = () => /\/\*[\s\S]*?\*\/|\/\/[^\r\n]*/gu;
  const comments = [...source.matchAll(commentPattern())].map((match) => match[0]);
  assert.ok(comments.length >= 4, "the comment scan must actually inspect script comments");
  assert.doesNotMatch(comments.join("\n"), /child_process|\bspawn\b|\bexec\b|\bfork\b|\bgit\s|helper\s+(?:spawn|subprocess)|\bdesktop\b|\bfocus\b|\binput\b|sendinput|setforegroundwindow|clipboard|readline|\btty\b|koffi|node:ffi|\bffi\b|native-wire|native\s+client|writefile|appendfile/iu);
  const requiredImport = 'import { validateNativeBundle } from "../native-assets.ts";';
  assert.ok(source.includes(requiredImport));
  const code = source.replace(commentPattern(), "").replace(requiredImport, 'import { validateNativeBundle } from "validated-asset-import";');
  const forbiddenCode = [
    /node:child_process|\bchild_process\b/u,
    /\b(?:spawn|spawnSync|exec|execSync|execFile|execFileSync|fork)\s*\(/u,
    /\b(?:writeFile|writeFileSync|appendFile|appendFileSync|createWriteStream|mkdir|mkdirSync|rm|rmSync|unlink|unlinkSync|rename|renameSync|chmod|chmodSync)\s*\(/u,
    /\b(?:sendinput|setforegroundwindow|setfocus|keybdevent|sendkeys)\s*\(/iu,
    /\b(?:focus|clipboard)\s*(?:\.|\()/u,
    /\binput\s*\.\s*(?:send|type|write|inject|key|text|value)\b/u,
    /\b(?:robotjs|nut-js|koffi|node:ffi)\b/u,
    /\b(?:readline|createInterface)\s*\(|\bisTTY\b|process\.stdin/u,
    /\b(?:native-wire|native-guardian-client|native-grant-wire|native-build|native-client)\b/u,
    /\bgit(?:\.exe)?\s+/u,
  ];
  for (const expression of forbiddenCode) assert.doesNotMatch(code, expression);
  assert.doesNotMatch(code, /(?:from\s*|import\s*|require\s*\()\s*["'][^"']*native-assets[^"']*["']/u, "only the exact validator import may be replaced");
  assert.doesNotMatch(code, /native-assets\.ts/u);
});

test("committed sample matches default identity and remains byte-identical through validate and render", () => {
  const dry = defaultDryRun();
  const before = readFileSync(samplePath);
  const sample = JSON.parse(before.toString("utf8"));
  assert.deepEqual(sample.build, {
    head: dry.preparedIdentity.source.head,
    packageVersion: dry.packageVersion,
    sourceClosureSha256: dry.preparedIdentity.source.sourceClosureSha256,
  });
  assert.deepEqual(sample.nativeArtifact, dry.preparedIdentity.nativeArtifact);
  assert.equal(sample.verdict, "not-run");
  assert.equal(sample.recordKind, "synthetic-sample");
  assert.equal(sample.synthetic, true);
  assert.equal(sample.redacted, true);
  assert.match(sample.verdictReason, /deterministic files\[\] source-closure digest/u);

  const withoutConsentValidate = run("--validate", samplePath);
  assertRefusal(withoutConsentValidate, 2, "CONSENT_REQUIRED");
  const withoutConsentRender = run("--render", samplePath);
  assertRefusal(withoutConsentRender, 2, "CONSENT_REQUIRED");
  assert.deepEqual(readFileSync(samplePath), before);

  const validated = run("--validate", samplePath, "--consent-disposable", "--json");
  assert.equal(validated.status, 0, validated.stderr);
  const validation = JSON.parse(validated.stdout);
  assert.equal(validation.valid, true);
  assert.equal(validation.verdict, "not-run");
  assert.deepEqual(validation.preparedIdentity, dry.preparedIdentity);
  const rendered = run("--render", samplePath, "--consent-disposable");
  assert.equal(rendered.status, 0, rendered.stderr);
  assert.match(rendered.stdout, /SYNTHETIC SAMPLE — NOT A LIVE PASS/u);
  assert.match(rendered.stdout, /- Verdict: not-run/u);
  assert.doesNotMatch(rendered.stdout, /- Verdict: passed/u);
  assert.deepEqual(readFileSync(samplePath), before, "validate/render must not rewrite the sample");
});

test("temporary artifact identity and one complete passed record render deterministically without self-certification", (t) => {
  const fixture = makeBundle(t);
  const fixturePayload = fixtureDryRun(fixture);
  const real = defaultDryRun();
  assert.equal(fixturePayload.packageVersion, real.packageVersion);
  assert.deepEqual(fixturePayload.preparedIdentity.source, real.preparedIdentity.source);
  assert.notDeepEqual(fixturePayload.preparedIdentity.nativeArtifact, real.preparedIdentity.nativeArtifact);
  assert.equal(fixturePayload.preparedIdentity.nativeArtifact.manifestFileCount, 3);
  assert.equal(fixturePayload.preparedIdentity.nativeArtifact.helperExeSha256, fixture.files[0]!.sha256);
  assert.equal(fixturePayload.preparedIdentity.nativeArtifact.helperDllSha256, fixture.files[1]!.sha256);

  const record = passedRecord(fixturePayload.preparedIdentity);
  const file = writeRecord(fixture.root, "valid-passed", record);
  const originalBytes = readFileSync(file);
  const validated = validateRecordFile(file, fixture.bundle, true);
  assert.equal(validated.status, 0, validated.stderr);
  assert.equal(JSON.parse(validated.stdout).verdict, "passed");
  const firstRender = renderRecordFile(file, fixture.bundle);
  const secondRender = renderRecordFile(file, fixture.bundle);
  assert.equal(firstRender.status, 0, firstRender.stderr);
  assert.equal(secondRender.status, 0, secondRender.stderr);
  assert.equal(firstRender.stdout, secondRender.stdout);
  assert.match(firstRender.stdout, /- Verdict: passed/u);
  for (const section of ["Trial", "Build", "Native artifact", "Target", "Document", "Exact prompt", "Receipts", "Claims", "Independent read-back", "Operator activity", "Stop/retry events", "Cleanup"]) {
    assert.ok(firstRender.stdout.includes(`## ${section}`), section);
  }
  for (const text of ["Notepad-Fixture", "contains-value", "select-1", "input-1", "claim-select", record.independentReadback.value, record.independentReadback.valueDigestSha256, "editor-fixture", "reservationReleased"]) {
    assert.ok(firstRender.stdout.includes(text), text);
  }
  assert.deepEqual(readFileSync(file), originalBytes);
  assert.equal(JSON.parse(readFileSync(file, "utf8")).verdict, "passed");

  const wrongArtifact = validateRecordFile(file);
  assertRefusal(wrongArtifact, 3, /NATIVE_ARTIFACT_.*_MISMATCH/u);

  const noReadback = clone(record);
  noReadback.independentReadback = null;
  const noReadbackFile = writeRecord(fixture.root, "tool-output-only", noReadback);
  assertRefusal(validateRecordFile(noReadbackFile, fixture.bundle), 3, "PASS_READBACK_INVALID");
  assert.equal(JSON.parse(readFileSync(noReadbackFile, "utf8")).verdict, "passed");

  const failed = clone(record);
  failed.verdict = "failed";
  failed.verdictReason = "Temporary failed fixture; no live trial occurred.";
  const failedFile = writeRecord(fixture.root, "valid-failed", failed);
  const failedBytes = readFileSync(failedFile);
  const failedValidation = validateRecordFile(failedFile, fixture.bundle, true);
  assert.equal(failedValidation.status, 0, failedValidation.stderr);
  assert.equal(JSON.parse(failedValidation.stdout).verdict, "failed");
  const failedRender = renderRecordFile(failedFile, fixture.bundle);
  assert.equal(failedRender.status, 0, failedRender.stderr);
  assert.match(failedRender.stdout, /- Verdict: failed/u);
  assert.doesNotMatch(failedRender.stdout, /- Verdict: passed/u);
  assert.deepEqual(readFileSync(failedFile), failedBytes);
  assert.equal(JSON.parse(readFileSync(failedFile, "utf8")).verdict, "failed");
});

test("M2 packet refusal tables cover targets, evidence, identity, secrets, and synthetic markers", (t) => {
  const fixture = makeBundle(t);
  const identity = fixtureDryRun(fixture).preparedIdentity;
  const base = passedRecord(identity);
  const cases: Array<{ name: string; code: string | RegExp; mutate: (record: JsonRecord) => void }> = [];
  for (const app of ["explorer", "pi", "pi-agent", "app-pilot", "Windows-Terminal.exe", " Windows-Terminal.EXE ", "powershell", "Task Manager", "systemsettings", "Control"]) {
    cases.push({ name: `blocked target ${app}`, code: "TARGET_NOT_DISPOSABLE", mutate: (record) => { record.target.app = app; } });
  }
  cases.push(
    { name: "non-disposable target", code: "TARGET_DISPOSABLE_REQUIRED", mutate: (record) => { record.target.disposable = false; } },
    { name: "empty target", code: "RECORD_INVALID", mutate: (record) => { record.target.app = ""; } },
    { name: "zero passed identity", code: "TARGET_IDENTITY_INVALID", mutate: (record) => { record.target.processId = 0; } },
    { name: "unapproved empty document", code: "DOCUMENT_APPROVAL_INVALID", mutate: (record) => { record.document.stateBefore = "empty"; record.document.emptyOrDirtyApproved = false; } },
    { name: "unapproved dirty document", code: "DOCUMENT_APPROVAL_INVALID", mutate: (record) => { record.document.stateBefore = "dirty"; record.document.emptyOrDirtyApproved = false; } },
    { name: "passed document without value", code: "PASS_DOCUMENT_INVALID", mutate: (record) => { record.document.stateAfter = "empty"; record.document.unsavedAfter = false; } },
    { name: "missing readback", code: "PASS_READBACK_INVALID", mutate: (record) => { record.independentReadback = null; } },
    { name: "malformed readback", code: "RECORD_INVALID", mutate: (record) => { record.independentReadback.value = ""; } },
    { name: "wrong readback method", code: "READBACK_METHOD_INVALID", mutate: (record) => { record.independentReadback.method = "local-semantic"; } },
    { name: "readback digest mismatch", code: "READBACK_DIGEST_MISMATCH", mutate: (record) => { record.independentReadback.valueDigestSha256 = "0".repeat(64); } },
    { name: "readback receipt mismatch", code: "READBACK_RECEIPT_MISMATCH", mutate: (record) => { record.independentReadback.matchedReceiptId = "select-1"; } },
    { name: "readback receipt missing", code: "READBACK_RECEIPT_UNRESOLVED", mutate: (record) => { record.independentReadback.matchedReceiptId = "missing-receipt"; } },
    { name: "claim receipt missing", code: "CLAIM_RECEIPT_UNRESOLVED", mutate: (record) => { record.claims[0].receiptId = "missing-receipt"; } },
    { name: "uncertain delivery", code: "PASS_RECEIPT_UNCERTAIN", mutate: (record) => { record.receipts[1].delivery = "uncertain"; } },
    { name: "failed release", code: "PASS_RELEASE_INVALID", mutate: (record) => { record.receipts[0].release = "failed"; } },
    { name: "uncertain release", code: "PASS_RELEASE_INVALID", mutate: (record) => { record.receipts[1].release = "uncertain"; } },
    { name: "missing cleanup field", code: "RECORD_INVALID", mutate: (record) => { delete record.cleanup.clean; } },
    { name: "false cleanup", code: "PASS_CLEANUP_INVALID", mutate: (record) => { record.cleanup.clean = false; } },
    { name: "lingering helper", code: "PASS_CLEANUP_INVALID", mutate: (record) => { record.cleanup.helperProcessesLingering = 1; } },
    { name: "unreleased reservation", code: "PASS_CLEANUP_INVALID", mutate: (record) => { record.cleanup.reservationReleased = false; } },
    { name: "existing window missing select", code: "PASS_TRIAL_RECEIPT_INVALID", mutate: (record) => { record.receipts[0].tool = "other_tool"; record.receipts[0].action = "observe"; } },
    { name: "cold launch missing launch", code: "PASS_TRIAL_RECEIPT_INVALID", mutate: (record) => { record.trialKind = "cold-launch"; } },
    { name: "handoff missing launch", code: "PASS_TRIAL_RECEIPT_INVALID", mutate: (record) => { record.trialKind = "launch-handoff"; } },
    { name: "semantic text is not keyboard evidence", code: "PASS_KEYBOARD_EVIDENCE_INVALID", mutate: (record) => { record.trialKind = "keystroke-specific"; } },
    { name: "stop retry evidence missing", code: "PASS_STOP_RETRY_EVIDENCE_INVALID", mutate: (record) => { record.trialKind = "stop-retry"; } },
    { name: "operator in pi evidence inconsistent", code: "PASS_OPERATOR_ACTIVITY_INVALID", mutate: (record) => { record.trialKind = "operator-in-pi"; } },
    { name: "pending stop cleanup", code: "PASS_CLEANUP_INVALID", mutate: (record) => { record.stopRetryEvents.push({ at: "2026-12-28T12:00:00Z", event: "stop", outcome: "fenced", cleanup: "pending" }); } },
    { name: "build head mismatch", code: "BUILD_HEAD_MISMATCH", mutate: (record) => { record.build.head = "0".repeat(40); } },
    { name: "build package mismatch", code: "BUILD_PACKAGEVERSION_MISMATCH", mutate: (record) => { record.build.packageVersion = "0.0.0-fixture"; } },
    { name: "build source closure mismatch", code: "BUILD_SOURCECLOSURESHA256_MISMATCH", mutate: (record) => { record.build.sourceClosureSha256 = "0".repeat(64); } },
    { name: "native helper path mismatch", code: "RECORD_INVALID", mutate: (record) => { record.nativeArtifact.helperExePath = "native/artifacts/win-x64/Other.exe"; } },
    { name: "native helper mismatch", code: "NATIVE_ARTIFACT_HELPEREXESHA256_MISMATCH", mutate: (record) => { record.nativeArtifact.helperExeSha256 = "0".repeat(64); } },
    { name: "native library mismatch", code: "NATIVE_ARTIFACT_HELPERDLLSHA256_MISMATCH", mutate: (record) => { record.nativeArtifact.helperDllSha256 = "0".repeat(64); } },
    { name: "native assets mismatch", code: "NATIVE_ARTIFACT_NATIVEASSETSSHA256_MISMATCH", mutate: (record) => { record.nativeArtifact.nativeAssetsSha256 = "0".repeat(64); } },
    { name: "native metadata mismatch", code: "NATIVE_ARTIFACT_BUILDMETADATASHA256_MISMATCH", mutate: (record) => { record.nativeArtifact.buildMetadataSha256 = "0".repeat(64); } },
    { name: "native manifest schema mismatch", code: "RECORD_INVALID", mutate: (record) => { record.nativeArtifact.manifestSchema = 2; } },
    { name: "native manifest mismatch", code: "NATIVE_ARTIFACT_MANIFESTDIGEST_MISMATCH", mutate: (record) => { record.nativeArtifact.manifestDigest = "0".repeat(64); } },
    { name: "native journal host mismatch", code: "RECORD_INVALID", mutate: (record) => { record.nativeArtifact.journalHost = "Other.exe"; } },
    { name: "native sdk mismatch", code: "NATIVE_ARTIFACT_SDK_MISMATCH", mutate: (record) => { record.nativeArtifact.sdk = "0.0.0-fixture"; } },
    { name: "native file count mismatch", code: "NATIVE_ARTIFACT_MANIFESTFILECOUNT_MISMATCH", mutate: (record) => { record.nativeArtifact.manifestFileCount += 1; } },
    { name: "synthetic passed marker", code: "SYNTHETIC_RECORD_INVALID", mutate: (record) => { record.recordKind = "synthetic-sample"; record.synthetic = true; record.redacted = true; } },
    { name: "redacted failed marker", code: "SYNTHETIC_RECORD_INVALID", mutate: (record) => { record.redacted = true; record.verdict = "failed"; } },
  );

  cases.push(
    { name: "unknown top-level field", code: "RECORD_INVALID", mutate: (record) => { record.unexpected = true; } },
    { name: "multiline tab control", code: "RECORD_INVALID", mutate: (record) => { record.exactPrompt = "line one\tline two"; } },
    { name: "closed schema precedes target refusal", code: "RECORD_INVALID", mutate: (record) => { record.unexpected = true; record.target.app = "explorer"; } },
    { name: "target refusal precedes identity mismatch", code: "TARGET_NOT_DISPOSABLE", mutate: (record) => { record.target.app = "explorer"; record.build.head = "0".repeat(40); } },
    { name: "document approval precedes identity mismatch", code: "DOCUMENT_APPROVAL_INVALID", mutate: (record) => { record.document.emptyOrDirtyApproved = false; record.build.head = "0".repeat(40); } },
    { name: "identity mismatch precedes claim reference", code: "BUILD_HEAD_MISMATCH", mutate: (record) => { record.build.head = "0".repeat(40); record.claims[0].receiptId = "missing-receipt"; } },
    { name: "receipt array bound", code: "RECORD_INVALID", mutate: (record) => { record.receipts = Array.from({ length: 65 }, () => ({})); } },
    { name: "claim array bound", code: "RECORD_INVALID", mutate: (record) => { record.claims = Array.from({ length: 33 }, () => ({})); } },
    { name: "stop retry array bound", code: "RECORD_INVALID", mutate: (record) => { record.stopRetryEvents = Array.from({ length: 33 }, () => ({})); } },
    { name: "receipt delivery enum", code: "RECORD_INVALID", mutate: (record) => { record.receipts[0].delivery = "verified"; } },
    { name: "duplicate receipt id", code: "RECORD_INVALID", mutate: (record) => { record.receipts[1].id = record.receipts[0].id; } },
    { name: "duplicate claim id", code: "RECORD_INVALID", mutate: (record) => { record.claims.push(clone(record.claims[0])); } },
    { name: "readback timestamp", code: "RECORD_INVALID", mutate: (record) => { record.independentReadback.observedAt = "not-a-timestamp"; } },
    { name: "oversized target", code: "RECORD_INVALID", mutate: (record) => { record.target.app = "x".repeat(65); } },
    { name: "target control character", code: "RECORD_INVALID", mutate: (record) => { record.target.app = "Notepad\nFixture"; } },
    { name: "zero passed ticks", code: "TARGET_IDENTITY_INVALID", mutate: (record) => { record.target.processStartUtcTicks = "0"; } },
    { name: "zero passed window handle", code: "TARGET_IDENTITY_INVALID", mutate: (record) => { record.target.windowHandle = "0"; } },
    { name: "passed document saved", code: "PASS_DOCUMENT_INVALID", mutate: (record) => { record.document.unsavedAfter = false; } },
    { name: "passed document before unrecorded", code: "PASS_DOCUMENT_INVALID", mutate: (record) => { record.document.stateBefore = "unrecorded"; } },
    { name: "self certified readback", code: "PASS_READBACK_INVALID", mutate: (record) => { record.independentReadback.performedBy = "AppPilot tool output"; } },
    { name: "uncertain non-write receipt", code: "PASS_RECEIPT_UNCERTAIN", mutate: (record) => { record.receipts[0].delivery = "uncertain"; } },
    { name: "failed write verification", code: "PASS_WRITE_RECEIPT_INVALID", mutate: (record) => { record.receipts[1].verification = "failed"; } },
    { name: "refused write action", code: "PASS_WRITE_RECEIPT_INVALID", mutate: (record) => { record.receipts[1].action = "refused setText"; } },
    { name: "input release not required", code: "PASS_WRITE_RECEIPT_INVALID", mutate: (record) => { record.receipts[1].release = "not-required"; } },
    { name: "input delivery none", code: "PASS_WRITE_RECEIPT_INVALID", mutate: (record) => { record.receipts[1].delivery = "none"; } },
    { name: "claim receipt delivery none", code: "PASS_CLAIM_RECEIPT_INVALID", mutate: (record) => { record.receipts[0].delivery = "none"; } },
    { name: "claim receipt verification failed", code: "PASS_CLAIM_RECEIPT_INVALID", mutate: (record) => { record.receipts[0].verification = "failed"; } },
    { name: "passed without claims", code: "PASS_CLAIM_INVALID", mutate: (record) => { record.claims = []; } },
    { name: "wrong input receipt tool", code: "PASS_INPUT_RECEIPT_INVALID", mutate: (record) => { record.receipts[1].tool = "other_tool"; } },
    { name: "input and readback digest disagree", code: "READBACK_RECEIPT_MISMATCH", mutate: (record) => { record.receipts[1].valueDigestSha256 = "0".repeat(64); } },
    { name: "operator stopped activity", code: "PASS_OPERATOR_ACTIVITY_INVALID", mutate: (record) => { record.operatorActivity.evidence = "Operator stopped typing in editor-fixture."; } },
    { name: "operator inactive", code: "PASS_OPERATOR_ACTIVITY_INVALID", mutate: (record) => { record.operatorActivity.activeDuringAction = false; } },
    { name: "pi scripted confirmation", code: "PASS_OPERATOR_ACTIVITY_INVALID", mutate: (record) => { record.trialKind = "operator-in-pi"; record.operatorActivity.otherApp = "pi"; record.operatorActivity.focusPreserved = true; record.operatorActivity.evidence = "Operator replied in Pi and continued working; scripted confirmation was used."; } },
    { name: "pi negated reply", code: "PASS_OPERATOR_ACTIVITY_INVALID", mutate: (record) => { record.trialKind = "operator-in-pi"; record.operatorActivity.otherApp = "pi"; record.operatorActivity.focusPreserved = true; record.operatorActivity.evidence = "Operator did not reply in Pi but kept typing."; } },
    { name: "handoff missing select", code: "PASS_TRIAL_RECEIPT_INVALID", mutate: (record) => { record.trialKind = "launch-handoff"; record.receipts[0].tool = "other_tool"; record.receipts[0].action = "observe"; record.receipts.push(evidenceReceipt("launch-1", "app_pilot_launch", "launch", { route: "launch" })); } },
    { name: "keyboard missing event witness", code: "PASS_KEYBOARD_EVIDENCE_INVALID", mutate: (record) => { record.trialKind = "keystroke-specific"; record.receipts.push(evidenceReceipt("keyboard-1", "app_pilot_input", "type")); } },
    { name: "keyboard missing physical evidence", code: "PASS_KEYBOARD_EVIDENCE_INVALID", mutate: (record) => { record.trialKind = "keystroke-specific"; record.receipts.push(evidenceReceipt("witness-1", "independent_uia_witness", "keyboard event observed")); } },
    { name: "stop retry missing fresh approval", code: "PASS_STOP_RETRY_EVIDENCE_INVALID", mutate: (record) => { record.trialKind = "stop-retry"; record.stopRetryEvents.push({ at: "2026-12-28T12:00:00Z", event: "stop", outcome: "fenced", cleanup: "clean" }, { at: "2026-12-28T12:01:00Z", event: "retry", outcome: "observed", cleanup: "clean" }); } },
    { name: "stop retry failed stop", code: "PASS_STOP_RETRY_EVIDENCE_INVALID", mutate: (record) => { record.trialKind = "stop-retry"; record.receipts.push(evidenceReceipt("retry-1", "app_pilot_retry", "fresh approval token retry", { route: "other" })); record.stopRetryEvents.push({ at: "2026-12-28T12:00:00Z", event: "stop", outcome: "failed", cleanup: "clean" }, { at: "2026-12-28T12:01:00Z", event: "retry", outcome: "observed", cleanup: "clean" }); } },
    { name: "inconsistent synthetic sample markers", code: "SYNTHETIC_RECORD_INVALID", mutate: (record) => { record.recordKind = "synthetic-sample"; record.synthetic = false; record.redacted = true; record.verdict = "not-run"; } },
    { name: "synthetic live marker", code: "SYNTHETIC_RECORD_INVALID", mutate: (record) => { record.recordKind = "live-trial"; record.synthetic = true; record.redacted = false; record.verdict = "not-run"; } },
    { name: "failed document mutation without readback", code: "MUTATION_READBACK_REQUIRED", mutate: (record) => { record.verdict = "failed"; record.independentReadback = null; } },
    { name: "blocked changed document without evidence", code: "MUTATION_READBACK_REQUIRED", mutate: (record) => { record.verdict = "blocked"; record.document.stateAfter = "changed"; record.receipts = []; record.claims = []; record.independentReadback = null; } },
    { name: "mutation claim without readback", code: "MUTATION_READBACK_REQUIRED", mutate: (record) => { record.verdict = "failed"; record.document.stateAfter = "unrecorded"; record.receipts = [clone(record.receipts[0])]; record.claims = [{ id: "mutation-claim", statement: "Mutation completed", receiptId: "select-1" }]; record.independentReadback = null; } },
    { name: "non-write readback receipt for mutation", code: "MUTATION_RECEIPT_INVALID", mutate: (record) => { record.verdict = "failed"; record.receipts = [clone(record.receipts[0])]; record.receipts[0].valueDigestSha256 = record.independentReadback.valueDigestSha256; record.claims = []; record.independentReadback.matchedReceiptId = "select-1"; } },
  );

  for (const [index, item] of cases.entries()) {
    const record = clone(base);
    item.mutate(record);
    const file = writeRecord(fixture.root, `refusal-${index}`, record);
    const before = readFileSync(file);
    assertRefusal(validateRecordFile(file, fixture.bundle), 3, item.code);
    assert.deepEqual(readFileSync(file), before, item.name);
  }

  const secret = "sk-test-only-1234567890";
  const secretCases: Array<{ name: string; mutate: (record: JsonRecord) => void }> = [
    { name: "secret key", mutate: (record) => { record.apiKey = secret; } },
    { name: "secret value", mutate: (record) => { record.verdictReason = `password = ${secret}`; } },
    { name: "nested secret value before schema", mutate: (record) => { record.receipts[0].extra = { note: `password = ${secret}` }; } },
    { name: "credential-shaped key", mutate: (record) => { record[`note-${secret}`] = "ordinary"; } },
  ];
  for (const [index, item] of secretCases.entries()) {
    const record = clone(base);
    item.mutate(record);
    const file = writeRecord(fixture.root, `secret-${index}`, record);
    const result = validateRecordFile(file, fixture.bundle);
    assertRefusal(result, 3, "RECORD_SECRET");
    assert.ok(!result.stderr.includes(secret) && !result.stdout.includes(secret), `${item.name} echoed a secret`);
  }
});

test("M2 packet accepts complete trial-specific evidence and honest non-passed partial records", (t) => {
  const fixture = makeBundle(t);
  const identity = fixtureDryRun(fixture).preparedIdentity;
  const base = passedRecord(identity);
  const validate = (name: string, record: JsonRecord): string => {
    const file = writeRecord(fixture.root, name, record);
    const result = validateRecordFile(file, fixture.bundle);
    assert.equal(result.status, 0, result.stderr);
    return file;
  };
  const launch = () => evidenceReceipt("launch-1", "app_pilot_launch", "launch", { route: "launch" });

  const cold = clone(base);
  cold.trialKind = "cold-launch";
  cold.receipts.push(launch());
  validate("valid-cold-launch", cold);

  const handoff = clone(base);
  handoff.trialKind = "launch-handoff";
  handoff.receipts.push(launch());
  validate("valid-launch-handoff", handoff);

  const keyboard = clone(base);
  keyboard.trialKind = "keystroke-specific";
  keyboard.receipts.push(
    evidenceReceipt("keyboard-1", "app_pilot_input", "type"),
    evidenceReceipt("witness-1", "independent_uia_witness", "keyboard event observed"),
  );
  validate("valid-keystroke-specific", keyboard);

  const retry = clone(base);
  retry.trialKind = "stop-retry";
  retry.receipts.push(evidenceReceipt("retry-1", "app_pilot_retry", "fresh approval token retry", { route: "other" }));
  retry.stopRetryEvents.push(
    { at: "2026-12-28T12:00:00Z", event: "stop", outcome: "fenced", cleanup: "clean" },
    { at: "2026-12-28T12:01:00Z", event: "retry", outcome: "observed", cleanup: "clean" },
  );
  validate("valid-stop-retry", retry);

  const pi = clone(base);
  pi.trialKind = "operator-in-pi";
  pi.operatorActivity.otherApp = "pi";
  pi.operatorActivity.focusPreserved = true;
  pi.operatorActivity.evidence = "Operator replied in Pi and continued working; no scripted confirmation.";
  validate("valid-operator-in-pi", pi);

  const failed = clone(base);
  failed.verdict = "failed";
  failed.verdictReason = "Temporary failed fixture; token = AP-SAMPLE-NOT-A-PASS; no live trial occurred.";
  failed.receipts[1].delivery = "uncertain";
  failed.receipts[1].release = "failed";
  failed.operatorActivity.activeDuringAction = false;
  failed.operatorActivity.evidence = "Operator stopped typing; partial failure recorded.";
  failed.cleanup = { helperProcessesLingering: 1, reservationReleased: false, clean: false };
  const failedFile = validate("honest-failed-partial", failed);
  const failedRender = renderRecordFile(failedFile, fixture.bundle);
  assert.equal(failedRender.status, 0, failedRender.stderr);
  assert.match(failedRender.stdout, /- Verdict: failed/u);
  assert.doesNotMatch(failedRender.stdout, /- Verdict: passed/u);

  const blocked = clone(base);
  blocked.trialKind = "keystroke-specific";
  blocked.verdict = "blocked";
  blocked.verdictReason = "Temporary blocked fixture; physical keyboard facility was refused; no live trial occurred.";
  blocked.document.stateAfter = "empty";
  blocked.document.unsavedAfter = false;
  blocked.receipts = [evidenceReceipt("keyboard-refusal", "app_pilot_input", "refused type", {
    delivery: "none",
    verification: "failed",
    release: "not-required",
  })];
  blocked.claims = [];
  blocked.independentReadback = null;
  blocked.operatorActivity.activeDuringAction = false;
  blocked.operatorActivity.focusPreserved = null;
  blocked.operatorActivity.evidence = "";
  blocked.cleanup = { helperProcessesLingering: 0, reservationReleased: false, clean: false };
  const blockedFile = validate("honest-blocked-refusal", blocked);
  const blockedRender = renderRecordFile(blockedFile, fixture.bundle);
  assert.equal(blockedRender.status, 0, blockedRender.stderr);
  assert.match(blockedRender.stdout, /- Verdict: blocked/u);
  assert.doesNotMatch(blockedRender.stdout, /- Verdict: passed/u);
});

test("M2 packet refuses missing, unreadable, tampered, invalid, legacy, and migrated artifacts", (t) => {
  const missingRoot = tempRoot(t);
  const missingBundle = path.join(missingRoot, "native", "artifacts", "win-x64");
  assertRefusal(run("--dry-run", "--artifact", missingBundle), 4, "ARTIFACT_UNAVAILABLE");

  const unreadable = makeBundle(t);
  const unreadableManifest = path.join(unreadable.bundle, "app-pilot-native-assets.json");
  rmSync(unreadableManifest);
  mkdirSync(unreadableManifest);
  assertRefusal(run("--dry-run", "--artifact", unreadable.bundle), 4, "ARTIFACT_UNAVAILABLE");

  const tampered = makeBundle(t);
  writeFileSync(path.join(tampered.bundle, "AppPilot.Helper.exe"), Buffer.from("tampered temporary bytes"));
  assertRefusal(run("--dry-run", "--artifact", tampered.bundle), 4, "ARTIFACT_INVALID");

  const invalid = makeBundle(t);
  writeFileSync(path.join(invalid.bundle, "app-pilot-native-assets.json"), "{not json");
  assertRefusal(run("--dry-run", "--artifact", invalid.bundle), 4, "ARTIFACT_INVALID");

  const invalidMetadata = makeBundle(t);
  invalidMetadata.metadata.sdk = "0.0.0-fixture";
  writeFileSync(path.join(invalidMetadata.bundle, "app-pilot-build-metadata.json"), JSON.stringify(invalidMetadata.metadata));
  assertRefusal(run("--dry-run", "--artifact", invalidMetadata.bundle), 4, "ARTIFACT_INVALID");

  const legacy = makeBundle(t, 1);
  assertRefusal(run("--dry-run", "--artifact", legacy.bundle), 4, "ARTIFACT_MIGRATED");
  const migrated = makeBundle(t, 2);
  assertRefusal(run("--dry-run", "--artifact", migrated.bundle), 4, "ARTIFACT_MIGRATED");
});
