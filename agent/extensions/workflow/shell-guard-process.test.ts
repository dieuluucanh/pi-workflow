/**
 * Real native shell deadline tests.
 *
 * These call Pi's own `createBashToolDefinition` — the same backend the guard
 * relies on — and prove that the timeout (a) fires, (b) is not renewed by
 * continuous output, (c) keeps partial output, and (d) does not disturb a
 * legitimate non-empty heredoc script.
 *
 * Every child is a harmless owned fixture with a short explicit deadline. No
 * provider, network, Python, or repository process is involved. `node:test`'s
 * per-test timeout is the independent outer bound.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawn } from "node:child_process";
import {
  createBashToolDefinition,
  createPowerShellToolDefinition,
} from "@earendil-works/pi-coding-agent";

const node = JSON.stringify(process.execPath);
const tool = createBashToolDefinition(process.cwd());

const ctx = {
  cwd: process.cwd(),
  model: undefined,
  thinkingLevel: undefined,
  sessionManager: {
    getSessionId: () => "process-test",
    getSessionFile: () => undefined,
  },
};

function run(command: string, timeout: number) {
  return tool.execute(
    "process-test",
    { command, timeout },
    undefined as never,
    undefined,
    ctx as never,
  );
}

test(
  "native: a silent waiting child is cancelled at the deadline",
  { timeout: 10_000 },
  async () => {
    await assert.rejects(
      run(`${node} -e "setTimeout(() => {}, 60000)"`, 0.3),
      /Command timed out after 0\.3 seconds/,
    );
  },
);

test(
  "native: continuous output does not renew the deadline",
  { timeout: 10_000 },
  async () => {
    await assert.rejects(
      run(
        `${node} -e "setInterval(() => console.log('tick'), 25)"`,
        0.4,
      ),
      /Command timed out after 0\.4 seconds/,
    );
  },
);

test(
  "native: partial output is preserved in the timeout result",
  { timeout: 10_000 },
  async () => {
    await assert.rejects(
      run(
        `${node} -e "console.log('partial-before-wait'); setTimeout(() => {}, 60000)"`,
        0.4,
      ),
      (error: Error) => {
        assert.match(error.message, /partial-before-wait/);
        assert.match(error.message, /Command timed out after 0\.4 seconds/);
        return true;
      },
    );
  },
);

test(
  "native: deadline cancels nested owned descendants without late mutations; unrelated process stays alive",
  { timeout: 20_000 },
  async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "sg-process-"));
    const marker = path.join(root, "late-mutation.txt");
    const fatalMarker = path.join(root, "late-mutation-fatal.txt");
    // Embed POSIX-separated paths in the nested script: Windows backslashes
    // would be consumed as escapes by the shell wrapper, writing markers into
    // the repository working directory instead of the temp directory.
    const markerArg = marker.split(path.sep).join("/");
    const fatalMarkerArg = fatalMarker.split(path.sep).join("/");
    const unrelated = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], {
      stdio: "ignore",
      windowsHide: true,
    });
    try {
      const nestedScript = `setTimeout(() => { require('fs').writeFileSync(${JSON.stringify(markerArg)}, 'late'); try { require('fs').writeFileSync(${JSON.stringify(fatalMarkerArg)}, 'late'); } catch {} }, 1200); setTimeout(() => {}, 60000);`;
      const outer = `const { spawn } = require('node:child_process'); spawn(process.execPath, ['-e', ${JSON.stringify(nestedScript)}], { stdio: 'ignore', windowsHide: true }); setTimeout(() => {}, 60000);`;
      await assert.rejects(
        run(`${node} -e ${JSON.stringify(outer)}`, 0.5),
        /Command timed out after 0\.5 seconds/,
      );
      // Give a leaked descendant a chance to perform its late mutation.
      await new Promise((resolve) => setTimeout(resolve, 2200));
      assert.equal(fs.existsSync(marker), false, "nested descendant must not mutate after deadline");
      assert.equal(fs.existsSync(fatalMarker), false);
      assert.equal(unrelated.exitCode, null, "unrelated owned fixture must remain alive");
      assert.equal(unrelated.killed, false);

      const result = (await run(`${node} -e "console.log('after-ok')"`, 5)) as {
        content?: Array<{ text?: string }>;
      };
      const text = (result.content ?? []).map((p) => p.text ?? "").join("\n");
      assert.match(text, /after-ok/);
    } finally {
      try {
        unrelated.kill();
      } catch {
        /* best effort */
      }
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);

test(
  "native: PowerShell deadline cancels a waiting command (Windows only)",
  { timeout: 20_000, skip: process.platform !== "win32" },
  async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "sg-ps-"));
    try {
      const ps = createPowerShellToolDefinition(root);
      const psCtx = { ...ctx, cwd: root };
      await assert.rejects(
        ps.execute(
          "ps-timeout",
          { command: "Start-Sleep -Seconds 60", timeout: 0.8 },
          undefined as never,
          undefined,
          psCtx as never,
        ),
        /Command timed out after 0\.8 seconds/,
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);

test(
  "native: a legitimate non-empty heredoc script still runs",
  { timeout: 10_000 },
  async () => {
    const result = (await run(
      `${node} - <<'JS'\nconsole.log("heredoc-ok")\nJS\n`,
      5,
    )) as { content?: Array<{ text?: string }> };
    const text = (result.content ?? []).map((p) => p.text ?? "").join("\n");
    assert.match(text, /heredoc-ok/);
  },
);
