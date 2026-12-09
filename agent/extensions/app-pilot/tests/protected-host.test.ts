import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  PROTECTED_HOST_COMPOSITION_VERSION,
  PROTECTED_HOST_CREDENTIALS_FILE,
  ProtectedHostCompositionError,
  createProtectedAppPilotHostComposition,
  createProtectedCredentialPort,
  type ProtectedHostSelection,
} from "../protected-host.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const DUMMY_KEY = "fixture-dummy-key-not-real";

type Fixture = Readonly<{ root: string; selection: ProtectedHostSelection; workspaceRoot: string }>;

function tempDeployment(): Fixture {
  const root = mkdtempSync(path.join(os.tmpdir(), "pi-protected-host-unit-"));
  const packageRoot = path.join(root, "app-pilot");
  mkdirSync(packageRoot, { recursive: true });
  mkdirSync(path.join(root, "resources-empty"), { recursive: true });
  writeFileSync(path.join(packageRoot, "package.json"), JSON.stringify({ name: "@dieulc/app-pilot", version: JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8")).version, type: "module" }));
  const selection: ProtectedHostSelection = Object.freeze({
    deploymentId: "deploy-unit",
    generation: 9,
    packageName: "@dieulc/app-pilot",
    packageRoot,
    entry: path.join(packageRoot, "protected-host.cjs"),
    resourceRoot: path.join(root, "resources-empty"),
    role: "product-user",
    model: Object.freeze({ provider: "fixture-provider", id: "fixture-model" }),
    auth: Object.freeze({ provider: "fixture-provider", ref: "fixture-route" }),
    policy: Object.freeze({ revision: 1, maxActions: 2 }),
  });
  return { root, selection, workspaceRoot: path.join(root, "workspace") };
}

function writeCredentials(root: string, overrides: Record<string, unknown> = {}): string {
  const file = path.join(root, PROTECTED_HOST_CREDENTIALS_FILE);
  writeFileSync(file, JSON.stringify({ version: 1, provider: "fixture-provider", authRef: "fixture-route", type: "api_key", key: DUMMY_KEY, ...overrides }));
  chmodSync(file, 0o444);
  return file;
}

function memoryStore(observed: { provider: string; value: unknown }[]) {
  return {
    async modify(providerId: string, fn: (current: unknown) => Promise<unknown>) {
      const value = await fn(undefined);
      observed.push({ provider: providerId, value });
      return value;
    },
  };
}

async function refusal(promise: Promise<unknown>): Promise<ProtectedHostCompositionError> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof ProtectedHostCompositionError, `expected a ProtectedHostCompositionError, got ${String(error)}`);
    return error;
  }
  assert.fail("expected the protected composition to refuse");
}

test("exports the exact composition and credential seams without a test switch", () => {
  assert.equal(typeof createProtectedAppPilotHostComposition, "function");
  assert.equal(typeof createProtectedCredentialPort, "function");
  assert.equal(PROTECTED_HOST_COMPOSITION_VERSION, 1);
  const source = readFileSync(new URL("../protected-host.ts", import.meta.url), "utf8");
  assert.doesNotMatch(source, /process\.env/u);
  assert.doesNotMatch(source, /testDependencies|allowFake|fakeBackend|--test/iu);
  assert.doesNotMatch(source, /from\s+["'][^"']*index\.ts/iu);
  assert.doesNotMatch(source, /from\s+["'][^"']*workflow/iu);
  assert.match(source, /resolveTargetIdentity/u);
  assert.match(source, /ScreenshotProvenanceLedger/u);
  assert.match(source, /APP_PILOT_EVIDENCE_TERMS/u);
  assert.match(source, /parseConsentProposal/u);
});

test("the composition refuses a malformed input before any binding read", async () => {
  const input = {
    selection: undefined,
    workspace: { id: "workspace-a", root: process.cwd() },
    model: { provider: "fixture-provider", id: "fixture-model" },
    confirm: async () => false,
  };
  const error = await refusal(createProtectedAppPilotHostComposition(input as never));
  assert.equal(error.code, "PROTECTED_HOST_SELECTION_INVALID");
});

test("the credential port seeds only the pinned provider key and never returns it", async () => {
  const fixture = tempDeployment();
  try {
    writeCredentials(fixture.root);
    const port = createProtectedCredentialPort({ selection: fixture.selection, workspaceRoot: fixture.workspaceRoot });
    const observed: { provider: string; value: unknown }[] = [];
    await port.seed(memoryStore(observed), { provider: "fixture-provider", authRef: "fixture-route", generation: 9 });
    assert.equal(observed.length, 1);
    assert.equal(observed[0].provider, "fixture-provider");
    assert.deepEqual(observed[0].value, { type: "api_key", key: DUMMY_KEY });
    // No copied agent directory exists here, so no auth.json can be copied in.
    assert.equal(existsSync(path.join(fixture.root, "auth.json")), false);
  } finally {
    try { chmodSync(path.join(fixture.root, PROTECTED_HOST_CREDENTIALS_FILE), 0o666); } catch { /* absent */ }
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("the credential port refuses missing, wrong-provider, mismatched and writable input without leaking the key", async () => {
  const fixture = tempDeployment();
  try {
    const port = createProtectedCredentialPort({ selection: fixture.selection, workspaceRoot: fixture.workspaceRoot });
    const missing = await refusal(port.seed(memoryStore([]), { provider: "fixture-provider", authRef: "fixture-route", generation: 9 }));
    assert.equal(missing.code, "PROTECTED_HOST_CREDENTIAL_MISSING");

    writeCredentials(fixture.root);
    const wrongProvider = await refusal(port.seed(memoryStore([]), { provider: "other-provider", authRef: "fixture-route", generation: 9 }));
    assert.equal(wrongProvider.code, "PROTECTED_HOST_CREDENTIAL_PROVIDER_MISMATCH");
    assert.equal(wrongProvider.message.includes(DUMMY_KEY), false);

    const wrongRef = await refusal(port.seed(memoryStore([]), { provider: "fixture-provider", authRef: "other-route", generation: 9 }));
    assert.equal(wrongRef.code, "PROTECTED_HOST_CREDENTIAL_PROVIDER_MISMATCH");
    assert.equal(wrongRef.message.includes(DUMMY_KEY), false);

    chmodSync(path.join(fixture.root, PROTECTED_HOST_CREDENTIALS_FILE), 0o666);
    const writable = await refusal(port.seed(memoryStore([]), { provider: "fixture-provider", authRef: "fixture-route", generation: 9 }));
    assert.equal(writable.code, "PROTECTED_HOST_CREDENTIAL_ACL_UNVERIFIED");
    assert.equal(writable.message.includes(DUMMY_KEY), false);
  } finally {
    try { chmodSync(path.join(fixture.root, PROTECTED_HOST_CREDENTIALS_FILE), 0o666); } catch { /* absent */ }
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("the credential port refuses a file that indexes a different provider or is malformed", async () => {
  const fixture = tempDeployment();
  try {
    writeCredentials(fixture.root, { provider: "other-provider" });
    const port = createProtectedCredentialPort({ selection: fixture.selection, workspaceRoot: fixture.workspaceRoot });
    const mismatched = await refusal(port.seed(memoryStore([]), { provider: "fixture-provider", authRef: "fixture-route", generation: 9 }));
    assert.equal(mismatched.code, "PROTECTED_HOST_CREDENTIAL_PROVIDER_MISMATCH");
    assert.equal(mismatched.message.includes(DUMMY_KEY), false);

    chmodSync(path.join(fixture.root, PROTECTED_HOST_CREDENTIALS_FILE), 0o666);
    writeFileSync(path.join(fixture.root, PROTECTED_HOST_CREDENTIALS_FILE), "{not-json");
    chmodSync(path.join(fixture.root, PROTECTED_HOST_CREDENTIALS_FILE), 0o444);
    const malformed = await refusal(port.seed(memoryStore([]), { provider: "fixture-provider", authRef: "fixture-route", generation: 9 }));
    assert.equal(malformed.code, "PROTECTED_HOST_CREDENTIAL_INVALID");
  } finally {
    try { chmodSync(path.join(fixture.root, PROTECTED_HOST_CREDENTIALS_FILE), 0o666); } catch { /* absent */ }
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("package presence and closure name the protected composition and the exact jiti dependency", () => {
  const pkg = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8")) as {
    files: string[];
    dependencies?: Record<string, string>;
    scripts: Record<string, string>;
  };
  for (const required of ["protected-host.ts", "protected-host.cjs", "target-identity.ts", "runtime.ts", "native-guardian-client.ts", "launch-catalog.ts"]) {
    assert.ok(pkg.files.includes(required), `files[] omits ${required}`);
  }
  assert.equal(pkg.dependencies?.jiti, "2.7.0");
  assert.ok(!pkg.files.includes("scripts/build-protected-host.mjs"), "the developer build script must not be published");
  assert.match(pkg.scripts["build:protected-host"], /build-protected-host\.mjs/u);
  assert.match(pkg.scripts["pretest:unit"], /build-protected-host\.mjs --check/u);
  assert.match(pkg.scripts["test:protected-host"], /protected-host\.test\.ts/u);
  assert.ok(existsSync(path.join(ROOT, "protected-host.cjs")));
  assert.ok(existsSync(path.join(ROOT, "protected-host.ts")));
  assert.ok(existsSync(path.join(ROOT, "target-identity.ts")));
});
