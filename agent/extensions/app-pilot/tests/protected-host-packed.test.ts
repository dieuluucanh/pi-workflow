import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, cpSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmdirSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const ARTIFACT = path.join(ROOT, "protected-host.cjs");
const MAX_COMPOSITION_BYTES = 256 * 1024;
const DUMMY_KEY = "fixture-dummy-key-not-real";

type Fixture = Readonly<{
  root: string;
  packageRoot: string;
  selection: Record<string, unknown>;
  workspaceRoot: string;
}>;

function closureFromArtifact(): string[] {
  const source = readFileSync(ARTIFACT, "utf8");
  const match = /const CLOSURE = Object\.freeze\((\[[\s\S]*?\])\);/u.exec(source);
  assert.ok(match, "the built composition must pin its closure");
  const closure = JSON.parse(match[1]) as unknown;
  assert.ok(Array.isArray(closure) && closure.every((entry) => typeof entry === "string"));
  return closure as string[];
}

function provision(options: Readonly<{ jiti?: "copy" | "absent" | "outside"; binding?: "missing" | "invalid" | Record<string, unknown>; }> = {}): Fixture {
  const root = mkdtempSync(path.join(os.tmpdir(), "pi-protected-host-packed-"));
  const packageRoot = path.join(root, "app-pilot");
  mkdirSync(packageRoot, { recursive: true });
  for (const module of closureFromArtifact()) {
    copyFileSync(path.join(ROOT, module), path.join(packageRoot, module));
  }
  copyFileSync(ARTIFACT, path.join(packageRoot, "protected-host.cjs"));
  writeFileSync(path.join(packageRoot, "package.json"), JSON.stringify({ name: "@dieulc/app-pilot", version: JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8")).version, type: "module" }));
  mkdirSync(path.join(root, "resources-empty"), { recursive: true });
  const selection = {
    deploymentId: "deploy-packed",
    generation: 3,
    packageName: "@dieulc/app-pilot",
    packageRoot,
    entry: path.join(packageRoot, "protected-host.cjs"),
    resourceRoot: path.join(root, "resources-empty"),
    role: "product-user",
    model: { provider: "fixture-provider", id: "fixture-model" },
    auth: { provider: "fixture-provider", ref: "fixture-route" },
    policy: { revision: 1, maxActions: 2 },
  };
  if (options.jiti !== "absent") {
    mkdirSync(path.join(packageRoot, "node_modules"), { recursive: true });
    if (options.jiti === "outside") {
      symlinkSync(path.join(ROOT, "node_modules", "jiti"), path.join(packageRoot, "node_modules", "jiti"), "junction");
    } else {
      cpSync(path.join(ROOT, "node_modules", "jiti"), path.join(packageRoot, "node_modules", "jiti"), { recursive: true });
    }
  }
  const binding = options.binding ?? "missing";
  if (binding === "invalid") {
    writeFileSync(path.join(root, "target-binding.json"), "{not-json");
  } else if (binding !== "missing") {
    writeFileSync(path.join(root, "target-binding.json"), JSON.stringify(binding));
  }
  writeFileSync(path.join(root, "credentials.json"), JSON.stringify({ version: 1, provider: "fixture-provider", authRef: "fixture-route", type: "api_key", key: DUMMY_KEY }));
  return { root, packageRoot, selection, workspaceRoot: path.join(root, "workspace") };
}

function loadPacked(fixture: Fixture): Record<string, unknown> {
  const require = createRequire(import.meta.url);
  return require(path.join(fixture.packageRoot, "protected-host.cjs")) as Record<string, unknown>;
}

function compositionInput(fixture: Fixture) {
  return {
    selection: fixture.selection,
    workspace: { id: "workspace-a", root: fixture.workspaceRoot },
    model: { provider: "fixture-provider", id: "fixture-model" },
    confirm: async () => false,
  };
}

function cleanup(root: string): void {
  // Remove a Windows junction link before the tree so a cleanup never follows
  // it into the real package install.
  const jitiLink = path.join(root, "app-pilot", "node_modules", "jiti");
  try { unlinkSync(jitiLink); } catch { try { rmdirSync(jitiLink); } catch { /* not a link */ } }
  try { rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch { /* best-effort temp cleanup */ }
}

test("the protected composition is a deterministic thin single-link CJS artifact", () => {
  const info = lstatSync(ARTIFACT);
  assert.equal(info.isFile(), true);
  assert.equal(info.isSymbolicLink(), false);
  assert.equal(info.nlink, 1);
  assert.ok(info.size <= MAX_COMPOSITION_BYTES, `${info.size} exceeds ${MAX_COMPOSITION_BYTES}`);
  assert.ok(info.size < 64 * 1024, "the composition must stay a thin loader, not a runtime bundle");
  const source = readFileSync(ARTIFACT, "utf8");
  assert.match(source, /createRequire\(path\.join\(packageRoot, "package\.json"\)\)/u);
  assert.match(source, /resolve\("jiti", \{ paths: \[packageRoot\] \}\)/u);
  assert.doesNotMatch(source, /function\s*\(exports,\s*require\)/u);
});

test("the build --check matches the registered protected closure", () => {
  const result = spawnSync(process.execPath, ["scripts/build-protected-host.mjs", "--check"], { cwd: ROOT, encoding: "utf8" });
  assert.equal(result.status, 0, `${result.stdout ?? ""}\n${result.stderr ?? ""}`);
  assert.match(result.stdout, /check ok/u);
  assert.match(result.stdout, /closure module/u);
});

test("the packed closure is complete for the protected composition and the package import scan", async () => {
  // The repo verifier is a plain .mjs script with no declaration file; load it
  // by URL so this check exercises the real exported closure scan.
  const verify = await import(new URL("../../../../scripts/verify-packages.mjs", import.meta.url).href) as {
    findMissingPackedImports: (
      packedFiles: readonly string[],
      readFile: (relative: string) => string,
    ) => readonly { from: string; spec: string }[];
  };
  const pkg = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8")) as { files: string[] };
  const packedTs = pkg.files.filter((entry) => entry.endsWith(".ts"));
  const missing = verify.findMissingPackedImports(packedTs, (relative: string) => readFileSync(path.join(ROOT, relative), "utf8"));
  assert.deepEqual(missing, []);
  for (const required of ["protected-host.ts", "target-identity.ts", "runtime.ts", "windows-backend.ts", "native-guardian-client.ts", "launch-catalog.ts"]) {
    assert.ok(pkg.files.includes(required), `files[] omits ${required}`);
  }
});

test("the built protected-host.cjs exposes the contract export to the Workflow dynamic import", async () => {
  const fixture = provision();
  try {
    const namespace = await import(pathToFileURL(path.join(fixture.packageRoot, "protected-host.cjs")).href) as Record<string, unknown>;
    assert.equal(typeof namespace.createProtectedAppPilotHostComposition, "function");
  } finally {
    cleanup(fixture.root);
  }
});

test("the built protected-host.cjs loads from a provisioned package root with jiti", () => {
  const fixture = provision();
  try {
    const namespace = loadPacked(fixture);
    assert.equal(typeof namespace.createProtectedAppPilotHostComposition, "function");
    assert.equal(typeof namespace.createProtectedCredentialPort, "function");
    for (const module of closureFromArtifact()) {
      assert.equal(statSync(path.join(fixture.packageRoot, module)).isFile(), true);
    }
  } finally {
    cleanup(fixture.root);
  }
});

test("the loader fails closed when jiti is absent from the protected root", () => {
  const fixture = provision({ jiti: "absent" });
  try {
    assert.throws(() => loadPacked(fixture), /PROTECTED_HOST_LOADER: jiti is absent/u);
  } finally {
    cleanup(fixture.root);
  }
});

test("the loader fails closed when jiti resolves outside the protected root", () => {
  const fixture = provision({ jiti: "outside" });
  try {
    assert.throws(() => loadPacked(fixture), /PROTECTED_HOST_LOADER: jiti resolves outside/u);
  } finally {
    cleanup(fixture.root);
  }
});

test("a missing or malformed target binding refuses before any helper or consent", async () => {
  const missing = provision({ binding: "missing" });
  try {
    const namespace = loadPacked(missing);
    await assert.rejects(
      (namespace.createProtectedAppPilotHostComposition as (input: unknown) => Promise<unknown>)(compositionInput(missing)),
      /PROTECTED_HOST_BINDING_MISSING/u,
    );
  } finally {
    cleanup(missing.root);
  }
  const invalid = provision({ binding: "invalid" });
  try {
    const namespace = loadPacked(invalid);
    await assert.rejects(
      (namespace.createProtectedAppPilotHostComposition as (input: unknown) => Promise<unknown>)(compositionInput(invalid)),
      /PROTECTED_HOST_BINDING_INVALID/u,
    );
  } finally {
    cleanup(invalid.root);
  }
});

test("a stale or mismatched live target binding is refused through target-identity.ts", { timeout: 60_000 }, async (t) => {
  if (process.platform !== "win32") { t.skip("the live target identity probe is Windows-only"); return; }
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore", windowsHide: true });
  const fixture = provision({
    binding: {
      version: 1,
      deploymentId: "deploy-packed",
      generation: 3,
      provisionedAt: Date.now() - 1_000,
      expiresAt: Date.now() + 10 * 60_000,
      target: {
        executable: process.execPath,
        processId: child.pid,
        // Deliberately stale: the live probe supplies the real ticks, so the
        // composition must refuse instead of trusting the descriptor.
        processStartTime: "1",
        executableSha256: "0".repeat(64),
        windowHandle: "1",
        bounds: { x: 0, y: 0, width: 100, height: 100, dpiX: 96, dpiY: 96 },
      },
      policy: { data: ["visible-window-text"], origins: [], operations: ["observe"], lifetimeMs: 60_000 },
    },
  });
  try {
    const namespace = loadPacked(fixture);
    await assert.rejects(
      (namespace.createProtectedAppPilotHostComposition as (input: unknown) => Promise<unknown>)(compositionInput(fixture)),
      /PROTECTED_HOST_TARGET_MISMATCH/u,
    );
  } finally {
    child.kill();
    cleanup(fixture.root);
  }
});
