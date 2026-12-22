import test from "node:test";
import assert from "node:assert/strict";
import {
  createWindowsLaunchProcessPort,
  parseInspectProcessQuery,
  parseInspectQuery,
  parseRunningQuery,
} from "../windows-launch.ts";
import type { AppPilotLaunchCatalogEntry } from "../launch-catalog.ts";

const family = "Microsoft.WindowsNotepad_8wekyb3d8bbwe";
const aumid = `${family}!App`;
const publisher = "CN=Microsoft Corporation, O=Microsoft Corporation, L=Redmond, S=Washington, C=US";
const entry: AppPilotLaunchCatalogEntry = {
  id: "notepad",
  revision: 1,
  identityKind: "packaged",
  descriptor: { appId: "notepad", kind: "registered-app", packageFamily: family, applicationUserModelId: aumid, publisher, args: [] },
  packageIdentityDigest: "b".repeat(64),
  signature: { mode: "authenticode", publisher, signer: "0123456789ABCDEF" },
};

test("a fresh port cannot stop or claim cleanup of an unowned process lifetime", async () => {
  const port = createWindowsLaunchProcessPort();
  await assert.rejects(port.stop(2147483647, "1"), /LAUNCH_STOP_IDENTITY_MISMATCH/);
  assert.equal(await port.proveStopped(2147483647, "1"), false);
});

test("the packaged running/inspect parsers accept only bounded, corroborated facts", () => {
  assert.deepEqual(parseRunningQuery(JSON.stringify({ processId: 42, ticks: "638000000000000000" })), { processId: 42, processStartUtcTicks: "638000000000000000" });
  assert.equal(parseRunningQuery(""), undefined);
  assert.equal(parseRunningQuery(JSON.stringify({ processId: 0 })), undefined);

  const processText = JSON.stringify({ processId: 42, ticks: "638000000000000000", imagePath: "C:\\Program Files\\WindowsApps\\Notepad\\notepad.exe" });
  assert.deepEqual(parseInspectProcessQuery(processText, 42), { processId: 42, processStartUtcTicks: "638000000000000000", imagePath: "C:\\Program Files\\WindowsApps\\Notepad\\notepad.exe" });
  assert.equal(parseInspectProcessQuery(processText, 43), undefined);

  const inspectionText = JSON.stringify({
    processId: 42,
    ticks: "638000000000000000",
    packageFullName: "Microsoft.WindowsNotepad_11.0.0.0_x64__8wekyb3d8bbwe",
    packageFamily: family,
    packagePublisher: publisher,
    applicationUserModelId: aumid,
    session: "1",
    status: "Valid",
    publisher,
    signer: "0123456789ABCDEF",
  });
  const inspection = parseInspectQuery(inspectionText, 42, entry, true);
  assert.equal(inspection?.packageFamily, family);
  assert.equal(inspection?.packagePublisher, publisher);
  assert.equal(inspection?.contained, true);
  assert.equal(inspection?.aliasForwarder, undefined);
  assert.equal(parseInspectQuery(inspectionText.replace("Valid", "NotSigned"), 42, entry, true), undefined);
  assert.equal(parseInspectQuery(inspectionText.replace("0123456789ABCDEF", "other"), 42, entry, true), undefined);
  assert.equal(parseInspectQuery(inspectionText.replace(family, "Microsoft.Paint_8wekyb3d8bbwe"), 42, entry, true), undefined);
  assert.equal(parseInspectQuery(inspectionText.replace(publisher, "CN=Other"), 42, entry, true), undefined);
  assert.equal(parseInspectQuery(inspectionText.replace(aumid, `${family}!Other`), 42, entry, true), undefined);
});
