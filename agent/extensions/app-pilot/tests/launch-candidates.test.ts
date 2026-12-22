import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  buildLaunchCatalogEntry,
  discoverPackagedLaunchCandidates,
  parseAliasQuery,
  parsePackagedDiscoveryQuery,
  probeExecutionAlias,
  probeLaunchFile,
  probePackagedLaunchIdentity,
  replaceLaunchCatalogEntry,
  resolveLaunchCandidates,
  resolveInstalledAppLaunch,
  selectPackagedCandidateForApp,
  type LaunchCandidate,
} from "../launch-candidates.ts";

const family = "Microsoft.WindowsNotepad_8wekyb3d8bbwe";
const aumid = `${family}!App`;
const fullName = "Microsoft.WindowsNotepad_11.0.0.0_x64__8wekyb3d8bbwe";

test("the alias parser accepts one bounded registered alias and rejects malformed output", () => {
  assert.deepEqual(parseAliasQuery(JSON.stringify({ alias: "notepad.exe", packageFullName: fullName, packageFamily: family, applicationUserModelId: aumid })), {
    alias: "notepad.exe",
    packageFullName: fullName,
    packageFamily: family,
    applicationUserModelId: aumid,
  });
  assert.equal(parseAliasQuery(""), undefined);
  assert.equal(parseAliasQuery("{"), undefined);
  assert.equal(parseAliasQuery(JSON.stringify({ alias: "notepad.exe" })), undefined);
  assert.equal(parseAliasQuery(JSON.stringify({ alias: "notepad.exe", packageFullName: fullName, packageFamily: "x", applicationUserModelId: aumid })), undefined);
});

test("alias detection compares the actual WindowsApps path, not only the basename", async () => {
  const alias = { alias: "notepad.exe", packageFullName: fullName, packageFamily: family, applicationUserModelId: aumid };
  const runner = async () => JSON.stringify(alias);
  const env = { LOCALAPPDATA: "C:\\Users\\fixture\\AppData\\Local" };
  assert.equal(await probeExecutionAlias("C:\\Windows\\System32\\notepad.exe", runner, env), undefined);
  const detected = await probeExecutionAlias("C:\\Users\\fixture\\AppData\\Local\\Microsoft\\WindowsApps\\notepad.exe", runner, env);
  assert.deepEqual(detected, alias);
});

test("probeLaunchFile refuses a packaged image and still accepts a genuine classic image", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "app-pilot-launch-image-"));
  const packageRoot = path.join(root, "WindowsApps", "Microsoft.WindowsNotepad_8wekyb3d8bbwe");
  const classicRoot = path.join(root, "Classic");
  mkdirSync(packageRoot, { recursive: true });
  mkdirSync(classicRoot, { recursive: true });
  const packagedImage = path.join(packageRoot, "Notepad.exe");
  const classicImage = path.join(classicRoot, "notepad.exe");
  writeFileSync(packagedImage, "MZ");
  writeFileSync(classicImage, "MZ");
  const runPowerShell = async (script: string): Promise<string> => {
    if (script.includes("Get-AuthenticodeSignature -LiteralPath")) return JSON.stringify({ publisher: "CN=Fixture", signer: "ABCDEF" });
    if (script.startsWith("$name =")) return "";
    if (script.includes("Get-AppxPackage | ForEach-Object { $_.InstallLocation }")) return JSON.stringify([packageRoot]);
    throw new Error(`unexpected script: ${script.slice(0, 40)}`);
  };
  const env = { LOCALAPPDATA: path.join(root, "LocalAppData") };
  await assert.rejects(probeLaunchFile(packagedImage, { runPowerShell, env }), /LAUNCH_PACKAGE_IMAGE/u);
  const classic = await probeLaunchFile(classicImage, { runPowerShell, env });
  assert.equal(classic.aliasForwarder, undefined);
  assert.match(classic.fileDigest, /^[a-f0-9]{64}$/u);
  rmSync(root, { recursive: true, force: true });
});

test("candidate resolution offers packaged and classic variants without duplicates and resolves genuine aliases", () => {
  const env = { SystemRoot: "C:\\Windows", LOCALAPPDATA: "C:\\Users\\fixture\\AppData\\Local", ProgramFiles: "C:\\Program Files" };
  const exists = (file: string) => /(?:notepad|mspaint|Code)\.exe$/iu.test(file);
  const packaged: LaunchCandidate = { id: "notepad", entryId: "notepad", appId: "notepad", displayName: "Notepad (Windows Store)", identityKind: "packaged", packageFamily: family, applicationUserModelId: aumid };
  const resolved = resolveLaunchCandidates({ env, exists, packages: [packaged] });
  assert.deepEqual(resolved.map((candidate) => candidate.entryId), ["notepad", "mspaint-win32", "code"]);
  assert.equal(resolved.filter((candidate) => candidate.appId === "notepad").length, 1, "the packaged Notepad replaces the classic forwarder");
  assert.equal(resolved.some((candidate) => candidate.entryId === "notepad-win32"), false, "the classic forwarder is hidden when the packaged app is known");

  const alias = new Map([[path.win32.join(env.SystemRoot, "System32", "notepad.exe"), packaged]]);
  const aliased = resolveLaunchCandidates({ env, exists, aliases: alias });
  assert.equal(aliased.some((candidate) => candidate.entryId === "notepad-win32"), false, "a genuine alias is not offered as classic");
  assert.equal(aliased.filter((candidate) => candidate.appId === "notepad").length, 1);
  assert.equal(aliased.find((candidate) => candidate.appId === "notepad")?.entryId, "notepad");
});

test("catalog entries keep the variant entryId separate from the logical appId", () => {
  const classic: LaunchCandidate = { id: "notepad-win32", entryId: "notepad-win32", appId: "notepad", displayName: "Notepad (classic)", executable: "C:\\Windows\\System32\\notepad.exe" };
  const entry = buildLaunchCatalogEntry(classic, { fileDigest: "a".repeat(64), publisher: "CN=Fixture", signer: "ABCDEF" }, 1);
  assert.equal(entry.id, "notepad-win32");
  assert.equal(entry.descriptor.appId, "notepad");

  const packaged: LaunchCandidate = { id: "notepad", entryId: "notepad", appId: "notepad", displayName: "Notepad (Windows Store)", identityKind: "packaged", packageFamily: family, applicationUserModelId: aumid };
  const packagedEntry = buildLaunchCatalogEntry(packaged, { packageFullName: fullName, packageFamily: family, applicationUserModelId: aumid, packagePublisher: "CN=Microsoft", packageIdentityDigest: "b".repeat(64), publisher: "CN=Microsoft", signer: "ABCDEF" }, 2);
  assert.equal(packagedEntry.id, "notepad");
  assert.equal(packagedEntry.descriptor.appId, "notepad");
  assert.equal(packagedEntry.displayName, "Notepad (Windows Store)");
  assert.doesNotMatch(`${packagedEntry.id} ${packagedEntry.descriptor.appId} ${packagedEntry.displayName}`, /Microsoft\.|_8wekyb3d8bbwe|!App/u);
});

test("a genuine alias resolves to a verified packaged candidate and refuses unverifiable facts", async () => {
  const alias = { alias: "notepad.exe", packageFullName: fullName, packageFamily: family, applicationUserModelId: aumid };
  const valid = { packageFullName: fullName, packageFamily: family, applicationUserModelId: aumid, packagePublisher: "CN=Microsoft Corporation", publisher: "CN=Microsoft Corporation", signer: "ABCDEF", status: "Valid" };
  const resolved = await probePackagedLaunchIdentity(alias, { runPowerShell: async () => JSON.stringify(valid) });
  assert.equal(resolved?.entryId, "notepad");
  assert.equal(resolved?.appId, "notepad");
  assert.equal(resolved?.identityKind, "packaged");
  assert.equal(resolved?.executable, undefined);
  assert.match(resolved?.packageIdentityDigest ?? "", /^[a-f0-9]{64}$/u);
  assert.equal(await probePackagedLaunchIdentity(alias, { runPowerShell: async () => JSON.stringify({ ...valid, status: "NotSigned" }) }), undefined);
  assert.equal(await probePackagedLaunchIdentity(alias, { runPowerShell: async () => JSON.stringify({ ...valid, publisher: "CN=Someone Else" }) }), undefined);
});

test("catalog repair replaces the logical app and removes duplicate appId variants", () => {
  const classic = buildLaunchCatalogEntry({ id: "notepad", entryId: "notepad", appId: "notepad", displayName: "Notepad (classic)", executable: "C:\\Windows\\System32\\notepad.exe" }, { fileDigest: "a".repeat(64), publisher: "CN=Fixture", signer: "ABCDEF" }, 1);
  const duplicate = buildLaunchCatalogEntry({ id: "notepad-win32", entryId: "notepad-win32", appId: "notepad", displayName: "Notepad (classic duplicate)", executable: "C:\\Windows\\System32\\notepad.exe" }, { fileDigest: "a".repeat(64), publisher: "CN=Fixture", signer: "ABCDEF" }, 2);
  const repaired = buildLaunchCatalogEntry({ id: "notepad", entryId: "notepad", appId: "notepad", displayName: "Notepad (Windows Store)", identityKind: "packaged", packageFamily: family, applicationUserModelId: aumid }, { packageFullName: fullName, packageFamily: family, applicationUserModelId: aumid, packagePublisher: "CN=Microsoft", packageIdentityDigest: "b".repeat(64), publisher: "CN=Microsoft", signer: "ABCDEF" }, 3);
  const entries = replaceLaunchCatalogEntry({ version: 2, revision: 2, entries: [classic, duplicate], digest: "a".repeat(64) }, repaired);
  assert.equal(entries.length, 1);
  assert.equal(entries[0]!.id, "notepad");
  assert.equal(entries[0]!.descriptor.appId, "notepad");
  assert.equal(entries[0]!.identityKind, "packaged");
});

test("repair fallback never pins the first unrelated packaged app", () => {
  const notepad: LaunchCandidate = { id: "notepad", appId: "notepad", displayName: "Notepad", identityKind: "packaged", packageFamily: family, applicationUserModelId: aumid };
  const paint: LaunchCandidate = { id: "mspaint", appId: "mspaint", displayName: "Paint", identityKind: "packaged", packageFamily: "Microsoft.Paint_8wekyb3d8bbwe", applicationUserModelId: "Microsoft.Paint_8wekyb3d8bbwe!App" };
  assert.equal(selectPackagedCandidateForApp([notepad, paint], "mspaint")?.appId, "mspaint");
  assert.equal(selectPackagedCandidateForApp([notepad], "mspaint"), undefined);
});

test("generic packaged discovery returns a structured bounded result for Notepad and Paint", async () => {
  const app = (name: string, familyName: string, aumidValue: string, exe: string) => ({ packageFullName: `${familyName.split("_")[0]}_11.0.0.0_x64__8wekyb3d8bbwe`, packageFamily: familyName, applicationUserModelId: aumidValue, packagePublisher: "CN=Microsoft Corporation", executable: exe, displayName: name });
  const notepad = app("Notepad", family, aumid, "C:\\Apps\\Notepad.exe");
  const paint = app("Paint", "Microsoft.Paint_8wekyb3d8bbwe", "Microsoft.Paint_8wekyb3d8bbwe!App", "C:\\Apps\\mspaint.exe");
  const envelope = JSON.stringify({ truncated: false, inspected: 5, apps: [notepad, paint] });
  const signatures = JSON.stringify([
    { executable: notepad.executable, status: "Valid", publisher: notepad.packagePublisher, signer: "ABC" },
    { executable: paint.executable, status: "Valid", publisher: paint.packagePublisher, signer: "DEF" },
  ]);
  const run = async (script: string) => script.includes("truncated = $truncated") ? envelope : signatures;
  const complete = await discoverPackagedLaunchCandidates({ runPowerShell: run });
  assert.equal(complete.status, "complete");
  assert.deepEqual(complete.candidates.map((candidate) => candidate.id), ["notepad", "mspaint"], "Notepad and Paint are discovered generically");
  assert.equal(complete.candidates[0]!.identityKind, "packaged");
  assert.equal(complete.candidates[0]!.executable, undefined);
  assert.match(complete.candidates[0]!.packageIdentityDigest!, /^[a-f0-9]{64}$/u);

  const longName = "a".repeat(64);
  const duplicates = ["First", "Second"].map(suffix => ({ ...notepad, executable: path.resolve(longName + ".exe"), applicationUserModelId: family + "!" + suffix }));
  const duplicateScan = await discoverPackagedLaunchCandidates({ runPowerShell: async script => script.includes("truncated = $truncated")
    ? JSON.stringify({ truncated: false, inspected: 2, apps: duplicates })
    : JSON.stringify([{ executable: duplicates[0]!.executable, status: "Valid", publisher: notepad.packagePublisher, signer: "ABC" }]) });
  assert.equal(new Set(duplicateScan.candidates.map(c => c.id)).size, 2);
  const ambiguous = await resolveInstalledAppLaunch({ app: longName, packagedCandidates: duplicateScan.candidates });
  assert.equal(ambiguous.ok ? "unexpected" : ambiguous.code, "LAUNCH_APP_AMBIGUOUS");

  const truncated = await discoverPackagedLaunchCandidates({ runPowerShell: async (script) => script.includes("truncated = $truncated") ? JSON.stringify({ truncated: true, inspected: 200, apps: [notepad] }) : JSON.stringify([{ executable: notepad.executable, status: "Valid", publisher: notepad.packagePublisher, signer: "ABC" }]) });
  assert.equal(truncated.status, "truncated");
  assert.equal(truncated.truncated, true);
  assert.equal(truncated.candidates.length, 1);

  const rejected = await discoverPackagedLaunchCandidates({ runPowerShell: async (script) => script.includes("truncated = $truncated") ? envelope : JSON.stringify([{ executable: notepad.executable, status: "NotSigned", publisher: "", signer: "" }, { executable: paint.executable, status: "Valid", publisher: "CN=Someone Else", signer: "DEF" }]) });
  assert.equal(rejected.candidates.length, 0);
  assert.equal(rejected.rejected, 2);

  const timedOut = await discoverPackagedLaunchCandidates({ runPowerShell: async () => { throw Object.assign(new Error("Command failed: timeout"), { killed: true, signal: "SIGTERM" }); } });
  assert.equal(timedOut.status, "timeout");
  assert.equal(timedOut.timedOut, true);
  assert.equal(timedOut.candidates.length, 0);

  assert.equal(parsePackagedDiscoveryQuery(JSON.stringify({ truncated: false, inspected: 1, apps: [notepad] }))?.apps.length, 1);
  assert.equal(parsePackagedDiscoveryQuery(JSON.stringify([notepad])), undefined, "a bare array is no longer a valid envelope");
});
