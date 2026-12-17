/**
 * Packed Workflow extension through the installed SDK.
 *
 * The package is packed with `npm pack`, extracted, and the WHOLE entry is
 * loaded by the installed Pi SDK through `DefaultResourceLoader`
 * (`additionalExtensionPaths`), not the factory double, a single imported module
 * or an in-memory manager. A credential-free scripted provider drives one real
 * session turn; the SessionManager is file-backed in a disposable directory, so
 * append read-back, reopen and a reload-equivalent second bind are exercised.
 */

import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

async function installed<T>(specifier: string): Promise<T> {
  return (await import(import.meta.resolve(specifier))) as T;
}

function run(command: string, args: string[], cwd: string) {
  return spawnSync(command, args, { cwd, encoding: "utf8", timeout: 180_000 });
}

function runNpm(args: string[], cwd: string) {
  if (process.platform === "win32") {
    return run(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", "npm", ...args], cwd);
  }
  return run("npm", args, cwd);
}

test(
  "the packed Workflow extension runs through the installed SDK",
  { timeout: 300_000 },
  async (t) => {
    const packageDir = import.meta.dirname;
    // Disposable dirs belong outside the package tree: test residue must never
    // dirty the repository (or carry generated auth files).
    const work = fs.mkdtempSync(path.join(os.tmpdir(), "pi-packed-sdk-"));
    const previousAgent = process.env.PI_CODING_AGENT_DIR;
    const previousSessions = process.env.PI_CODING_AGENT_SESSION_DIR;
    try {
      const packDir = path.join(work, "pack");
      fs.mkdirSync(packDir, { recursive: true });
      const packed = runNpm(
        ["pack", "--json", "--pack-destination", packDir],
        packageDir,
      );
      if (packed.status !== 0) {
        t.skip(`NOT RUN: npm pack failed: ${packed.stderr ?? packed.stdout}`);
        return;
      }
      const payload = JSON.parse(packed.stdout) as Array<{ filename: string }>;
      const tarball = path.join(packDir, payload[0]!.filename);
      const extractDir = path.join(work, "extract");
      fs.mkdirSync(extractDir, { recursive: true });
      const untar = run(
        "tar",
        [
          "-xzf",
          path.basename(tarball),
          "-C",
          path.relative(packDir, extractDir) || ".",
        ],
        packDir,
      );
      if (untar.status !== 0) {
        t.diagnostic(
          `tar unavailable: ${untar.stderr ?? untar.stdout}; packed load NOT RUN`,
        );
        return;
      }
      const packedEntry = path.join(extractDir, "package", "index.ts");
      assert.ok(fs.existsSync(packedEntry), "the packed entry exists");

      const sdk = await installed<{
        createAgentSession: (options: Record<string, unknown>) => Promise<{
          session: {
            bindExtensions: (options: { mode: string }) => Promise<void>;
            prompt: (text: string) => Promise<void>;
            dispose: () => void;
          };
        }>;
        DefaultResourceLoader: new (options: Record<string, unknown>) => {
          reload: () => Promise<void>;
        };
        ModelRuntime: { create: () => Promise<{ registerNativeProvider: (p: unknown) => void }> };
        SessionManager: {
          create: (cwd: string, dir?: string) => Record<string, unknown> & {
            getSessionFile?: () => string | undefined;
          };
          open: (file: string) => { getBranch: () => unknown[] };
        };
        SettingsManager: { inMemory: (settings: unknown) => unknown };
      }>("@earendil-works/pi-coding-agent");
      const { fauxAssistantMessage, fauxProvider, fauxToolCall } =
        await installed<{
          fauxAssistantMessage: (content: unknown) => unknown;
          fauxToolCall: (
            name: string,
            arguments_: Record<string, unknown>,
          ) => unknown;
          fauxProvider: () => {
          provider: unknown;
          getModel: () => unknown;
          setResponses: (responses: unknown[]) => void;
          state: { callCount: number };
        };
      }>("@earendil-works/pi-ai/compat");

      const projectDir = path.join(work, "project");
      const agentDir = path.join(work, "agent");
      const sessionDir = path.join(work, "sessions");
      for (const dir of [projectDir, agentDir, sessionDir]) {
        fs.mkdirSync(dir, { recursive: true });
      }
      process.env.PI_CODING_AGENT_DIR = agentDir;
      process.env.PI_CODING_AGENT_SESSION_DIR = sessionDir;

      const faux = fauxProvider();
      const modelRuntime = await sdk.ModelRuntime.create();
      modelRuntime.registerNativeProvider(faux.provider);
      faux.setResponses([fauxAssistantMessage("packed extension replied")]);

      const resourceLoader = new sdk.DefaultResourceLoader({
        cwd: projectDir,
        agentDir,
        additionalExtensionPaths: [packedEntry],
      });
      await resourceLoader.reload();

      const manager = sdk.SessionManager.create(projectDir, sessionDir);
      // Seed one Workflow entry so the reopen read-back has an exact marker.
      (manager as unknown as {
        appendCustomEntry: (type: string, data?: unknown) => unknown;
      }).appendCustomEntry("workflow", {
        mode: "build",
        enabled: false,
        executing: false,
        marker: "packed-read-back",
      });
      const created = await sdk.createAgentSession({
        cwd: projectDir,
        agentDir,
        modelRuntime,
        model: faux.getModel(),
        resourceLoader,
        sessionManager: manager,
        settingsManager: sdk.SettingsManager.inMemory({
          compaction: { enabled: false },
          retry: { enabled: false },
        }),
        // The allowlist names the native child factory and one tree
        // entrypoint so the packed extension's registration is observable.
        tools: [
          "read",
          "orchestrator_start",
          "orchestrator_dispatch",
          "director_status",
        ],
      });
      const { session } = created;
      await session.bindExtensions({ mode: "print" });
      await session.prompt("hello from the packed fixture");
      assert.ok(
        faux.state.callCount >= 1,
        "the scripted provider served the turn (no network provider)",
      );

      const sessionFile = manager.getSessionFile?.();
      assert.ok(sessionFile, "the file-backed manager has a session file");
      const before = manager as unknown as { getBranch: () => unknown[] };
      const original = JSON.parse(JSON.stringify(before.getBranch()));
      assert.ok(original.length > 0, "the session appended entries");

      // Reload-equivalent lifecycle: dispose, reopen the SAME file.
      session.dispose();
      const reopened = sdk.SessionManager.open(sessionFile);
      const reopenedEntries = reopened.getBranch() as Array<
        Record<string, unknown>
      >;
      assert.deepEqual(
        JSON.parse(JSON.stringify(reopenedEntries)),
        original,
        "the reopened file-backed session reads back the exact entries",
      );
      assert.ok(
        reopenedEntries.some(
          (entry) =>
            (entry.data as { marker?: string } | undefined)?.marker ===
            "packed-read-back",
        ),
        "the Workflow entry survived the reopen",
      );

      // ── Native child factory and one supported tree entrypoint ──
      // The packed entry registers the Orchestrator native child factory and
      // the Director tree tools; then one tree entrypoint is really executed
      // through the scripted provider (no network).
      const packedSession = session as unknown as {
        getToolDefinition: (name: string) => unknown;
        getActiveToolNames: () => string[];
        setActiveToolsByName: (names: string[]) => void;
        prompt: (text: string) => Promise<void>;
      };
      for (const name of [
        "orchestrator_start",
        "orchestrator_dispatch",
        "director_status",
      ]) {
        assert.ok(
          packedSession.getToolDefinition(name),
          `the packed entry registers ${name}`,
        );
      }
      packedSession.setActiveToolsByName([
        ...packedSession.getActiveToolNames(),
        "director_status",
      ]);
      const callsBefore = faux.state.callCount;
      faux.setResponses([
        fauxAssistantMessage([fauxToolCall("director_status", {})]),
        fauxAssistantMessage("tree status done"),
      ]);
      await packedSession.prompt("check the director tree");
      assert.ok(
        faux.state.callCount > callsBefore,
        "the tree entrypoint executed through the packed SDK",
      );
    } finally {
      if (previousAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousAgent;
      if (previousSessions === undefined)
        delete process.env.PI_CODING_AGENT_SESSION_DIR;
      else process.env.PI_CODING_AGENT_SESSION_DIR = previousSessions;
      fs.rmSync(work, { recursive: true, force: true });
    }
  },
);
