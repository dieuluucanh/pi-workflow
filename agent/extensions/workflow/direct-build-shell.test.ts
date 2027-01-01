/**
 * Direct Build shell command matcher / mutation classifier — pure unit tests.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";

import {
  classifyShellMutation,
  matchVerificationCommand,
  normalizeCommandOutput,
} from "./direct-build-shell.ts";
import { tmpProject } from "./test-support.ts";

const obligations = [
  { id: "v1", command: "npm test" },
  { id: "v2", command: "node check.mjs" },
  { id: "v3", command: "npm --prefix agent/extensions/workflow run check:policy" },
];

function setup() {
  const { root, cwd } = tmpProject();
  const tmpdir = path.join(root, "tmp");
  fs.mkdirSync(tmpdir, { recursive: true });
  const other = path.join(root, "other");
  fs.mkdirSync(other, { recursive: true });
  return { root, cwd, tmpdir, other };
}

test("shell: exact and cd-to-same-root shapes match", () => {
  const { cwd, tmpdir } = setup();
  const exact = matchVerificationCommand("npm test", obligations, { cwd, tmpdir });
  assert.equal(exact.matched, true);
  if (exact.matched) {
    assert.equal(exact.obligation.id, "v1");
    assert.equal(exact.disposableEnv, false);
  }
  const cdSame = matchVerificationCommand(
    `cd ${cwd.replace(/\\/g, "/")} && npm test`,
    obligations,
    { cwd, tmpdir },
  );
  assert.equal(cdSame.matched, true);
  if (cdSame.matched) assert.equal(cdSame.obligation.id, "v1");
});

test("shell: cd to another checkout is wrong-cwd", () => {
  const { cwd, tmpdir, other } = setup();
  const result = matchVerificationCommand(
    `cd ${other.replace(/\\/g, "/")} && npm test`,
    obligations,
    { cwd, tmpdir },
  );
  assert.equal(result.matched, false);
  if (!result.matched) assert.equal(result.reason, "wrong-cwd");
});

test("shell: disposable env prefixes are parsed and classified", () => {
  const { cwd, tmpdir } = setup();
  const envForm = matchVerificationCommand(
    `env -u PI_CODING_AGENT_DIR HOME=${tmpdir.replace(/\\/g, "/")} USERPROFILE=${tmpdir.replace(/\\/g, "/")} npm test`,
    obligations,
    { cwd, tmpdir },
  );
  assert.equal(envForm.matched, true);
  if (envForm.matched) assert.equal(envForm.disposableEnv, true);

  const mktempForm = matchVerificationCommand(
    "TMPD=$(mktemp -d) && PI_CODING_AGENT_DIR=$TMPD node check.mjs",
    obligations,
    { cwd, tmpdir },
  );
  assert.equal(mktempForm.matched, true);
  if (mktempForm.matched) {
    assert.equal(mktempForm.obligation.id, "v2");
    assert.equal(mktempForm.disposableEnv, true);
  }

  const nonDisposable = matchVerificationCommand(
    `PI_CODING_AGENT_DIR=${cwd.replace(/\\/g, "/")}/agent node check.mjs`,
    obligations,
    { cwd, tmpdir },
  );
  assert.equal(nonDisposable.matched, true);
  if (nonDisposable.matched) assert.equal(nonDisposable.disposableEnv, false);
});

test("shell: an outside-workspace redirect is accepted; a workspace redirect is not", () => {
  const { cwd, tmpdir } = setup();
  const outside = matchVerificationCommand(
    `PI_CODING_AGENT_DIR=${tmpdir.replace(/\\/g, "/")} node check.mjs > /tmp/out.log 2>&1`,
    obligations,
    { cwd, tmpdir },
  );
  assert.equal(outside.matched, true);
  if (outside.matched) assert.match(String(outside.redirect), /out\.log/);

  const inside = matchVerificationCommand("npm test > out.log", obligations, {
    cwd,
    tmpdir,
  });
  assert.equal(inside.matched, false);
  if (!inside.matched) assert.equal(inside.reason, "shape");
});

test("shell: pipes, chains, heredocs, quotes and second obligations are rejected by shape", () => {
  const { cwd, tmpdir } = setup();
  const rejected = [
    "npm test 2>&1 | tail -1",
    "npm test; echo done",
    "npm test && echo done",
    "npm test || true",
    "mkdir -p .pi/tmp && npm test",
    "cat >> docs/x.md <<'EOF'\nhello\nEOF",
    '"npm test"',
    "`npm test`",
    "$(npm test)",
    "npm test && npm run other",
  ];
  for (const command of rejected) {
    const result = matchVerificationCommand(command, obligations, { cwd, tmpdir });
    assert.equal(result.matched, false, command);
    if (!result.matched) assert.equal(result.reason, "shape", command);
  }
  const prefix = matchVerificationCommand(
    `cd ${cwd.replace(/\\/g, "/")} && npm --prefix agent/extensions/workflow run check:policy 2>&1 | tail -6`,
    obligations,
    { cwd, tmpdir },
  );
  assert.equal(prefix.matched, false);
});

test("shell: mutation classifier is conservative and allows read-only commands", () => {
  const { cwd } = setup();
  const readOnly = [
    "rg foo src",
    "cat file.txt",
    "git status",
    "git diff --stat",
    "git log -1",
    "git branch --show-current",
    "sed -n '1,5p' file.txt",
    "find . -name '*.ts'",
    "ls -la",
    "echo hello",
  ];
  for (const command of readOnly) {
    assert.equal(classifyShellMutation(command, cwd).mayWriteWorkspace, false, command);
  }
  const writes = [
    "echo hi >> docs/x.md",
    "cat >> docs/x.md <<'EOF'\nhi\nEOF",
    "sed -i 's/a/b/' file.txt",
    "rm file.txt",
    "node check.mjs",
    "git checkout -- file.txt",
    "find . -delete",
    "cp a b",
    "npm run build",
    "unknown-tool --x",
  ];
  for (const command of writes) {
    assert.equal(classifyShellMutation(command, cwd).mayWriteWorkspace, true, command);
  }
  const outside = classifyShellMutation("echo hi > /tmp/x.log", cwd);
  assert.equal(outside.mayWriteWorkspace, true);
  assert.deepEqual(outside.workspaceWrites, []);
});

test("shell: output digest ignores volatile noise and separates real changes", () => {
  const a = normalizeCommandOutput("error at 2026-12-15T01:02:03Z in 12ms\n");
  const b = normalizeCommandOutput("error at 2027-01-01T04:05:06Z in 99ms\n");
  assert.equal(a, b);
  const c = normalizeCommandOutput("a different failure\n");
  assert.notEqual(a, c);
  const long = "x".repeat(200_000);
  assert.equal(normalizeCommandOutput(long), normalizeCommandOutput("x".repeat(64_000)));
});
