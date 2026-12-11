import test from "node:test";
import assert from "node:assert/strict";
import {
  discoverPackagedLaunchCandidates,
  parseAliasQuery,
  parsePackagedDiscoveryQuery,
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

test("packaged discovery accepts only named, signed, publisher-matched packages", async () => {
  const valid = {
    packageName: "Microsoft.WindowsNotepad",
    packageFullName: fullName,
    packageFamily: family,
    applicationUserModelId: aumid,
    packagePublisher: "CN=Microsoft Corporation, O=Microsoft Corporation, L=Redmond, S=Washington, C=US",
    publisher: "CN=Microsoft Corporation, O=Microsoft Corporation, L=Redmond, S=Washington, C=US",
    signer: "0123456789ABCDEF",
    status: "Valid",
  };
  assert.deepEqual(parsePackagedDiscoveryQuery(JSON.stringify([valid])).length, 1);
  const candidates = await discoverPackagedLaunchCandidates({ runPowerShell: async () => JSON.stringify([valid]) });
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0]!.id, "notepad");
  assert.equal(candidates[0]!.identityKind, "packaged");
  assert.equal(candidates[0]!.executable, undefined);
  assert.match(candidates[0]!.packageIdentityDigest!, /^[a-f0-9]{64}$/u);

  const unsigned = await discoverPackagedLaunchCandidates({ runPowerShell: async () => JSON.stringify([{ ...valid, status: "NotSigned" }]) });
  assert.equal(unsigned.length, 0);
  const publisherMismatch = await discoverPackagedLaunchCandidates({ runPowerShell: async () => JSON.stringify([{ ...valid, publisher: "CN=Someone Else" }]) });
  assert.equal(publisherMismatch.length, 0);
  const unknown = await discoverPackagedLaunchCandidates({ runPowerShell: async () => JSON.stringify([{ ...valid, packageName: "Microsoft.Other" }]) });
  assert.equal(unknown.length, 0);
});
