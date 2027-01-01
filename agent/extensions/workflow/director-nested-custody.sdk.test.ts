/**
 * Director nested custody — real installed loader regression.
 *
 * The incident: the same Workflow extension file evaluated twice (a Windows
 * junction plus its real path) produced TWO module-local registries. The root
 * reserved a nested-run reader in one and the retained Orchestrator attached in
 * the other, so a healthy nested Build turn looked like a missing report and a
 * missing drain claim looked like a successful release.
 *
 * This test loads the REAL `director-nested-run-port.ts` through the installed
 * Pi extension loader twice — once by the junction path, once by its real path
 * — and proves the lease carried on the SDK session manager is visible to both
 * evaluations. A same-path load is the control.
 *
 * It is deterministic and credential-free: a temp fixture extension imports the
 * port module and exposes commands; no provider, network or user profile.
 */

import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

interface LoaderModule {
  loadExtensionsCached(
    entries: string[],
    root: string,
  ): Promise<{
    errors: unknown[];
    extensions: Array<{ commands: Map<string, { handler: unknown }> }>;
  }>;
}

/**
 * Resolve the installed loader through the package entry instead of a static
 * deep import, so the test exercises the real host without a type-level
 * dependency on an internal path.
 */
async function installedLoader(): Promise<LoaderModule> {
  const packageDir = findInstalledPackage("@earendil-works/pi-coding-agent");
  assert.ok(packageDir, "the installed Pi SDK is resolvable from this package");
  const loaderPath = path.join(
    packageDir,
    "dist",
    "core",
    "extensions",
    "loader.js",
  );
  return (await import(pathToFileURL(loaderPath).href)) as LoaderModule;
}

/** Locate an installed package without relying on its `exports` map. */
function findInstalledPackage(name: string): string | undefined {
  let dir = import.meta.dirname;
  for (;;) {
    const candidate = path.join(dir, "node_modules", ...name.split("/"));
    if (fs.existsSync(path.join(candidate, "package.json"))) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

const PORT_SOURCE = pathToFileURL(
  path.resolve(import.meta.dirname, "director-nested-run-port.ts"),
).href;

interface ProbeHandler {
  (action: string, ctx: { manager: Record<string, unknown> }): unknown;
}

function writeProbe(root: string, dirName: string): string {
  const dir = path.join(root, dirName);
  fs.mkdirSync(dir, { recursive: true });
  const entry = path.join(dir, "probe.ts");
  fs.writeFileSync(
    entry,
    `import {
  reserveNestedRunPort,
  stampNestedRunLease,
  readNestedRunLease,
  attachNestedRunReader,
  readNestedRunState,
  publishNestedRunCleanup,
  claimNestedRunCleanup,
  revokeNestedRunPort,
} from ${JSON.stringify(PORT_SOURCE)};

export default function(pi) {
  pi.registerCommand("probe", {
    description: "loader-only nested custody probe",
    handler: (action, ctx) => {
      const manager = ctx.manager;
      if (action === "reserve") {
        const lease = reserveNestedRunPort("fixture-child");
        return { stamped: stampNestedRunLease(manager, lease), token: lease.token };
      }
      const lease = readNestedRunLease(manager);
      if (action === "attach") {
        return attachNestedRunReader(lease, () => ({
          sampledAt: 1,
          pendingWork: true,
          pendingWake: false,
          identity: { attemptId: "a1", turnToken: "t1" },
        }));
      }
      if (action === "read") {
        return readNestedRunState(lease)?.pendingWork === true;
      }
      if (action === "publish") {
        return publishNestedRunCleanup(lease, {
          drain: async () => {},
          teardown: () => {},
        });
      }
      if (action === "claim") {
        return typeof claimNestedRunCleanup(lease)?.drain === "function";
      }
      if (action === "revoke") return revokeNestedRunPort(lease);
      return false;
    },
  });
}
`,
  );
  return entry;
}

function makeRoot(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "wf-loader-custody-"));
}

async function load(handlerPath: string, root: string): Promise<ProbeHandler> {
  const { loadExtensionsCached } = await installedLoader();
  const result = await loadExtensionsCached([handlerPath], root);
  assert.deepEqual(result.errors, [], "the real loader reported no errors");
  const extension = result.extensions[0];
  assert.ok(extension, "the real loader returned the fixture extension");
  const command = extension.commands.get("probe");
  assert.ok(command && typeof command.handler === "function");
  return command.handler as ProbeHandler;
}

test("a junction and its real path share the lease carried by the session manager", async (t) => {
  const root = makeRoot();
  try {
    const real = writeProbe(root, "real");
    const aliasDir = path.join(root, "junction");
    let aliased: string;
    try {
      fs.symlinkSync(
        path.dirname(real),
        aliasDir,
        process.platform === "win32" ? "junction" : "dir",
      );
      aliased = path.join(aliasDir, "probe.ts");
    } catch (error: unknown) {
      // A platform that refuses the alias cannot prove the real-path case.
      t.diagnostic(
        `alias not available (${error instanceof Error ? error.message : String(error)}); real-loader alias case NOT RUN`,
      );
      return;
    }
    assert.equal(fs.realpathSync(aliased), fs.realpathSync(real));
    assert.notEqual(aliased, real);

    const parent = await load(aliased, root);
    const coordinator = await load(real, root);
    const control = await load(aliased, root);

    const context = { manager: {} as Record<string, unknown> };
    const reserved = parent("reserve", context) as { stamped: boolean; token: string };
    assert.equal(reserved.stamped, true, "the lease is stamped on the live manager");

    // The coordinator evaluates the module separately; it must still see the
    // lease through the manager and attach its reader for the parent.
    assert.equal(coordinator("attach", context), true, "cross-path attach");
    assert.equal(parent("read", context), true, "cross-path read");
    assert.equal(coordinator("publish", context), true, "cross-path publish");
    assert.equal(parent("claim", context), true, "cross-path claim");

    // Same-path control: one evaluation sees its own attach/read/claim.
    const controlContext = { manager: {} as Record<string, unknown> };
    control("reserve", controlContext);
    assert.equal(control("attach", controlContext), true);
    assert.equal(control("read", controlContext), true);
    assert.equal(control("publish", controlContext), true);
    assert.equal(control("claim", controlContext), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a revoked lease cannot attach, read or release a successor", async () => {
  const root = makeRoot();
  try {
    const entry = writeProbe(root, "real");
    const probe = await load(entry, root);
    const context = { manager: {} as Record<string, unknown> };
    probe("reserve", context);
    assert.equal(probe("attach", context), true);
    assert.equal(probe("revoke", context), true);
    assert.equal(probe("attach", context), false);
    assert.equal(probe("read", context), false);
    assert.equal(probe("claim", context), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
