/**
 * Orchestrator attempt evidence (host-observed).
 *
 * These tests pin the facts the child report is allowed to claim:
 *
 *   - the attempt baseline is the pre-work snapshot, so a pre-existing dirty
 *     path is never attributed to this attempt;
 *   - a plain/unreadable root says "unavailable", never "nothing changed";
 *   - a command's status comes from the SDK's structured result, not from
 *     `isError:false`, a PASS string or the model's prose;
 *   - duplicates are deduplicated by real call identity;
 *   - a blocked call (absent `durationMs`) is `not_run` with its reason, and a
 *     policy refusal is labelled apart from a generic error.
 *
 * Small canned git outputs keep this dependency-light; no repository is read.
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import {
  MAX_BASELINE_PATHS,
  captureAttemptBaseline,
  collectBaselineDelta,
  commandFromEnd,
  commandFromStart,
  isCommandTool,
  HOST_REFUSAL_CODES,
  mutationFromEnd,
  normalizeObservedCommands,
  parsePorcelainPaths,
  retainObservedCommands,
  retainSkippedChecks,
  redactCommandText,
  skippedChecksFromCommands,
  unfinishedCommand,
  type EvidenceGit,
  type ObservedCommand,
} from "./orchestrator-evidence.ts";

const HEAD = "a".repeat(40);
const NEXT_HEAD = "b".repeat(40);

interface GitScript {
  status?: string;
  head?: string;
  diff?: string;
  failStatus?: boolean;
  failDiff?: boolean;
  failHead?: boolean;
  /** path → content hash, or a canned failure for that path. */
  hashes?: Record<string, string | { ok: boolean; stdout?: string; stderr?: string }>;
}

function defaultHash(path: string): string {
  return createHash("sha1").update(`content:${path}`).digest("hex");
}

function fakeGit(script: GitScript): EvidenceGit {
  const calls: string[][] = [];
  const run: EvidenceGit = (args, stdin) => {
    calls.push([...args]);
    const [command] = args;
    if (command === "status") {
      return script.failStatus
        ? { ok: false, stdout: "", stderr: "fatal: not a git repository" }
        : { ok: true, stdout: script.status ?? "", stderr: "" };
    }
    if (command === "rev-parse") {
      return script.failHead || !script.head
        ? { ok: false, stdout: "", stderr: "unknown revision" }
        : { ok: true, stdout: `${script.head}\n`, stderr: "" };
    }
    if (command === "diff") {
      return script.failDiff
        ? { ok: false, stdout: "", stderr: "diff failed" }
        : { ok: true, stdout: script.diff ?? "", stderr: "" };
    }
    if (command === "hash-object") {
      if (args.includes("--stdin-paths")) {
        const paths = String(stdin ?? "")
          .split(/\r?\n/)
          .filter(Boolean);
        const lines: string[] = [];
        for (const path of paths) {
          const spec = script.hashes?.[path];
          if (typeof spec === "string") {
            lines.push(spec);
            continue;
          }
          if (spec) {
            return {
              ok: spec.ok,
              stdout: spec.stdout ?? "",
              stderr: spec.stderr ?? "",
            };
          }
          lines.push(defaultHash(path));
        }
        return { ok: true, stdout: `${lines.join("\n")}\n`, stderr: "" };
      }
      const path = args[args.length - 1] ?? "";
      const spec = script.hashes?.[path];
      if (typeof spec === "string") {
        return { ok: true, stdout: `${spec}\n`, stderr: "" };
      }
      if (spec) {
        return {
          ok: spec.ok,
          stdout: spec.stdout ?? "",
          stderr: spec.stderr ?? "",
        };
      }
      return { ok: true, stdout: `${defaultHash(path)}\n`, stderr: "" };
    }
    return { ok: true, stdout: "", stderr: "" };
  };
  (run as unknown as { calls: string[][] }).calls = calls;
  return run;
}

/** `XY path\0`, the documented porcelain v1 -z shape. */
function porcelain(entries: Array<[string, string]>): string {
  return entries.map(([code, path]) => `${code} ${path}\0`).join("");
}

test("porcelain parsing keeps XY codes and tolerates a bare rename token", () => {
  const parsed = parsePorcelainPaths(
    porcelain([
      [" M", "src/a.ts"],
      ["??", "src/new.ts"],
    ]) + "src/old.ts\0",
  );
  assert.deepEqual(parsed.entries, [
    { path: "src/a.ts", code: " M" },
    { path: "src/new.ts", code: "??" },
  ]);
  assert.equal(parsed.truncated, false);
  const bounded = parsePorcelainPaths(
    porcelain(
      Array.from({ length: 5 }, (_v, index) => [" M", `src/${index}.ts`] as [string, string]),
    ),
    2,
  );
  assert.equal(bounded.entries.length, 2);
  assert.equal(bounded.truncated, true);
});

test("the baseline snapshots HEAD and the pre-existing dirty paths", () => {
  const runGit = fakeGit({
    status: porcelain([
      [" M", "pre-existing.ts"],
      ["??", "notes.md"],
    ]),
    head: HEAD,
  });
  const baseline = captureAttemptBaseline({ root: "/repo", runGit, now: 7 });
  assert.equal(baseline.kind, "git");
  assert.equal(baseline.head, HEAD);
  assert.equal(baseline.capturedAt, 7);
  assert.deepEqual(
    baseline.dirty.map(({ path, code }) => ({ path, code })),
    [
      { path: "pre-existing.ts", code: " M" },
      { path: "notes.md", code: "??" },
    ],
  );
  assert.equal(baseline.dirty[0]?.fingerprint, `sha:${defaultHash("pre-existing.ts")}`);
  assert.equal(baseline.fingerprints?.hashed, 2);
  assert.equal(baseline.fingerprints?.unreadable, 0);
  assert.equal(baseline.dirtyTruncated, false);
});

test("a plain root is never probed and stays explicitly unavailable", () => {
  const runGit = fakeGit({ status: porcelain([]), head: HEAD });
  const baseline = captureAttemptBaseline({
    root: "/plain",
    kind: "plain",
    runGit,
  });
  assert.equal(baseline.kind, "plain");
  assert.match(baseline.reason ?? "", /plain \(non-git\) workspace/);
  const calls = (runGit as unknown as { calls: string[][] }).calls;
  assert.deepEqual(calls, [], "git is not run for a declared plain root");
  const delta = collectBaselineDelta({ baseline, runGit });
  assert.equal(delta.available, false);
  assert.match(delta.reason ?? "", /plain \(non-git\)/);
});

test("a failed baseline read is unavailable, never an empty success", () => {
  const baseline = captureAttemptBaseline({
    root: "/repo",
    runGit: fakeGit({ failStatus: true }),
  });
  assert.equal(baseline.kind, "unavailable");
  assert.match(baseline.reason ?? "", /not a git repository/);
  const delta = collectBaselineDelta({ baseline, runGit: fakeGit({ failStatus: true }) });
  assert.equal(delta.available, false);
});

test("the delta names only paths this attempt changed", () => {
  const baseline = captureAttemptBaseline({
    root: "/repo",
    runGit: fakeGit({
      status: porcelain([
        [" M", "pre-existing.ts"],
        ["??", "notes.md"],
      ]),
      head: HEAD,
    }),
  });
  // The pre-existing path stays dirty with the SAME code: not this attempt's
  // work. `notes.md` changed code and `src/a.ts` is new.
  const runGit = fakeGit({
    status: porcelain([
      [" M", "pre-existing.ts"],
      [" M", "notes.md"],
      [" M", "src/a.ts"],
    ]),
    head: HEAD,
  });
  const delta = collectBaselineDelta({ baseline, runGit });
  assert.equal(delta.available, true);
  assert.deepEqual(delta.changedPaths, ["notes.md", "src/a.ts"]);
  assert.equal(delta.preExistingDirtyCount, 1);
  assert.equal(delta.truncated, false);
});

test("a commit made during the attempt names its committed paths", () => {
  const baseline = captureAttemptBaseline({
    root: "/repo",
    runGit: fakeGit({ status: porcelain([]), head: HEAD }),
  });
  const runGit = fakeGit({
    status: porcelain([]),
    head: NEXT_HEAD,
    diff: "src/a.ts\nsrc/b.ts\n",
  });
  const delta = collectBaselineDelta({ baseline, runGit });
  assert.deepEqual(delta.changedPaths, ["src/a.ts", "src/b.ts"]);
  assert.deepEqual(delta.committedPaths, ["src/a.ts", "src/b.ts"]);
  assert.equal(delta.head, NEXT_HEAD);
  assert.equal(delta.baselineHead, HEAD);
});

test("the delta bounds its path list and reports truncation", () => {
  const baseline = captureAttemptBaseline({
    root: "/repo",
    runGit: fakeGit({ status: porcelain([]), head: HEAD }),
  });
  const delta = collectBaselineDelta({
    baseline,
    runGit: fakeGit({
      status: porcelain(
        Array.from({ length: 20 }, (_v, index) => [" M", `src/${index}.ts`] as [string, string]),
      ),
      head: HEAD,
    }),
    maxPaths: 5,
  });
  assert.equal(delta.changedPaths.length, 5);
  assert.equal(delta.truncated, true);
});

test("a delta whose status read fails is unavailable with the reason", () => {
  const baseline = captureAttemptBaseline({
    root: "/repo",
    runGit: fakeGit({ status: porcelain([]), head: HEAD }),
  });
  const delta = collectBaselineDelta({ baseline, runGit: fakeGit({ failStatus: true }) });
  assert.equal(delta.available, false);
  assert.match(delta.reason ?? "", /not a git repository/);
  // The same failure reason is a coverage gap (the final-status read failed),
  // never an omitted/empty reason and never a complete comparison.
  assert.equal(delta.coverage.complete, false);
  assert.match(delta.coverage.reasons[0] ?? "", /not a git repository/);
  assert.ok(delta.coverage.unreadable >= 0);
});

function startEvent(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: "tool_execution_start",
    toolCallId: "call-1",
    toolName: "bash",
    args: { command: "npm test" },
    ...overrides,
  };
}

function endEvent(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: "tool_execution_end",
    toolCallId: "call-1",
    toolName: "bash",
    isError: false,
    durationMs: 1_200,
    result: { structuredContent: { exit_code: 0 } },
    ...overrides,
  };
}

test("only shell tools are command evidence", () => {
  assert.equal(isCommandTool("bash"), true);
  assert.equal(isCommandTool("powershell"), true);
  assert.equal(isCommandTool("read"), false);
  assert.equal(commandFromStart(startEvent({ toolName: "read" })), undefined);
});

test("a structured exit code is the only exit-0 evidence", () => {
  const pending = commandFromStart(startEvent(), 1);
  assert.ok(pending);
  const outputOnly = commandFromEnd(pending, {
    ...endEvent({ toolName: "bash" }),
    result: { content: [{ type: "text", text: "PASS all tests" }] },
  });
  assert.equal(outputOnly.status, "unknown", "a PASS string is not proof");
  assert.equal(outputOnly.exitCode, undefined);

  const ok = commandFromEnd(pending, endEvent());
  assert.equal(ok.status, "exit");
  assert.equal(ok.exitCode, 0);
  assert.equal(ok.durationMs, 1_200);

  const failed = commandFromEnd(
    pending,
    endEvent({ isError: true, result: { structuredContent: { exit_code: 2 } } }),
  );
  assert.equal(failed.status, "exit");
  assert.equal(failed.exitCode, 2);
});

test("cancelled, timed-out and blocked calls never become passing", () => {
  const pending = commandFromStart(startEvent(), 1);
  assert.ok(pending);
  const cancelled = commandFromEnd(
    pending,
    endEvent({
      result: { structuredContent: { exit_code: null, cancelled: true } },
    }),
  );
  assert.equal(cancelled.status, "cancelled");

  const timedOut = commandFromEnd(
    pending,
    endEvent({
      isError: true,
      durationMs: 10,
      result: { content: [{ type: "text", text: "Command timed out after 20 seconds" }] },
    }),
  );
  assert.equal(timedOut.status, "timed_out");

  // Documented: `durationMs` is absent when the tool did not run. That is a
  // blocked/refused call, and its reason is the refusal text.
  const blocked = commandFromEnd(
    pending,
    {
      type: "tool_execution_end",
      toolCallId: "call-1",
      toolName: "bash",
      isError: true,
      result: {
        content: [
          {
            type: "text",
            text: "Commit policy is 'never' (workflow.commitPolicy): `git add` is blocked.",
          },
        ],
      },
    },
  );
  assert.equal(blocked.status, "not_run");
  assert.equal(blocked.durationMs, undefined);
  assert.match(blocked.detail ?? "", /Commit policy is 'never'/);
});

test("a started-but-unfinished command is unknown, never passing", () => {
  const pending = commandFromStart(startEvent(), 1);
  assert.ok(pending);
  assert.equal(unfinishedCommand(pending, 2).status, "unknown");
  assert.equal(unfinishedCommand(pending, 2, "cancelled").status, "cancelled");
});

test("duplicate command events are deduped by real call identity", () => {
  const pending = commandFromStart(startEvent(), 1);
  assert.ok(pending);
  const observed = commandFromEnd(pending, endEvent());
  const duplicate = { ...observed, observedAt: 9 };
  const normalized = normalizeObservedCommands([observed, duplicate]);
  assert.equal(normalized.length, 1);
});

test("blocked checks are split into policy and non-policy reasons", () => {
  const pending = commandFromStart(startEvent(), 1);
  assert.ok(pending);
  const policy = commandFromEnd(pending, {
    type: "tool_execution_end",
    toolCallId: "call-1",
    toolName: "bash",
    isError: true,
    result: {
      content: [
        { type: "text", text: "Commit policy is 'never' (workflow.commitPolicy): blocked." },
      ],
    },
  });
  const generic: ObservedCommand = {
    ...observedShape(policy),
    id: "call-2",
    command: "npm run missing",
    detail: "TypeError: boom",
  };
  const skipped = skippedChecksFromCommands([policy, generic]);
  assert.equal(skipped.length, 2);
  assert.equal(skipped[0]?.policy, true);
  assert.equal(skipped[1]?.policy, false);
});

function observedShape(base: ObservedCommand): ObservedCommand {
  return { ...base };
}

test("a successful write/edit is a mutation; a blocked one is not", () => {
  const success = mutationFromEnd(
    {
      type: "tool_execution_end",
      toolName: "edit",
      isError: false,
      durationMs: 12,
      args: { path: "src/a.ts" },
    },
    5,
  );
  assert.deepEqual(success, { path: "src/a.ts", tool: "edit", observedAt: 5 });
  const blocked = mutationFromEnd({
    type: "tool_execution_end",
    toolName: "write",
    isError: true,
    args: { path: "src/a.ts" },
  });
  assert.equal(blocked, undefined);
});

test("inline credentials are redacted and labelled", () => {
  const redacted = redactCommandText(
    "API_KEY=supersecretvalue curl --token abcdef123 https://example.test",
  );
  assert.equal(redacted.redacted, true);
  assert.doesNotMatch(redacted.text, /supersecretvalue/);
  assert.doesNotMatch(redacted.text, /abcdef123/);
  assert.match(redacted.text, /API_KEY=\[redacted\]/);
  const clean = redactCommandText("npm test");
  assert.equal(clean.redacted, false);
});

test("the baseline path cap is bounded", () => {
  assert.ok(MAX_BASELINE_PATHS > 0 && MAX_BASELINE_PATHS <= 1_000);
});

// ── Dirty-tree delta completeness (row 6 repair) ─────────────────────

function baselineWith(_status: string, hashes: GitScript["hashes"] = {}) {
  return captureAttemptBaseline({
    root: "/repo",
    runGit: fakeGit({ status: porcelain([]), head: HEAD, ...(hashes ? { hashes } : {}) }),
  });
}

function dirtyBaseline(
  entries: Array<[string, string]>,
  hashes: GitScript["hashes"] = {},
) {
  return captureAttemptBaseline({
    root: "/repo",
    runGit: fakeGit({ status: porcelain(entries), head: HEAD, hashes }),
  });
}

test("a baseline-dirty tracked file edited under the same XY is detected", () => {
  const baseline = dirtyBaseline([[" M", "pre-existing.ts"]], {
    "pre-existing.ts": "a".repeat(40),
  });
  const delta = collectBaselineDelta({
    baseline,
    runGit: fakeGit({
      status: porcelain([[" M", "pre-existing.ts"]]),
      head: HEAD,
      hashes: { "pre-existing.ts": "b".repeat(40) },
    }),
  });
  assert.deepEqual(delta.changedPaths, ["pre-existing.ts"]);
  assert.equal(delta.preExistingDirtyCount, 0);
  assert.equal(delta.coverage.complete, true);
});

test("an already-untracked file changed while ?? persists is detected", () => {
  const baseline = dirtyBaseline([["??", "notes.md"]], {
    "notes.md": "a".repeat(40),
  });
  const delta = collectBaselineDelta({
    baseline,
    runGit: fakeGit({
      status: porcelain([["??", "notes.md"]]),
      head: HEAD,
      hashes: { "notes.md": "b".repeat(40) },
    }),
  });
  assert.deepEqual(delta.changedPaths, ["notes.md"]);
  assert.equal(delta.coverage.complete, true);
});

test("unchanged pre-existing dirty bytes are not attributed", () => {
  const baseline = dirtyBaseline([[" M", "pre-existing.ts"]], {
    "pre-existing.ts": "a".repeat(40),
  });
  const delta = collectBaselineDelta({
    baseline,
    runGit: fakeGit({
      status: porcelain([[" M", "pre-existing.ts"]]),
      head: HEAD,
      hashes: { "pre-existing.ts": "a".repeat(40) },
    }),
  });
  assert.deepEqual(delta.changedPaths, []);
  assert.equal(delta.preExistingDirtyCount, 1);
  assert.equal(delta.coverage.complete, true);
});

test("a baseline-dirty path restored to clean or removed is detected", () => {
  const baseline = dirtyBaseline([
    [" M", "restored.ts"],
    ["??", "removed.ts"],
  ]);
  const delta = collectBaselineDelta({
    baseline,
    runGit: fakeGit({ status: porcelain([]), head: HEAD }),
  });
  assert.deepEqual(delta.changedPaths.sort(), ["removed.ts", "restored.ts"]);
  assert.equal(delta.coverage.restoredOrRemoved, 2);
  assert.equal(delta.coverage.complete, true);
});

test("a deleted baseline path uses a comparable missing-state fingerprint", () => {
  const baseline = dirtyBaseline([[" D", "gone.ts"]]);
  assert.equal(baseline.dirty[0]?.fingerprint, "state:missing");
  const unchanged = collectBaselineDelta({
    baseline,
    runGit: fakeGit({ status: porcelain([[" D", "gone.ts"]]), head: HEAD }),
  });
  assert.deepEqual(unchanged.changedPaths, []);
  assert.equal(unchanged.coverage.complete, true);
});

test("unreadable or truncated fingerprints make coverage explicitly incomplete", () => {
  const unreadable = dirtyBaseline([[" M", "secret.ts"]], {
    "secret.ts": { ok: false, stderr: "Permission denied" },
  });
  assert.equal(unreadable.fingerprints?.unreadable, 1);
  const unreadableDelta = collectBaselineDelta({
    baseline: unreadable,
    runGit: fakeGit({ status: porcelain([[" M", "secret.ts"]]), head: HEAD }),
  });
  assert.equal(unreadableDelta.coverage.complete, false);
  assert.match(unreadableDelta.coverage.reasons.join(" "), /could not be fingerprinted/);

  const readable = dirtyBaseline([[" M", "a.ts"]], { "a.ts": "a".repeat(40) });
  const finalUnreadable = collectBaselineDelta({
    baseline: readable,
    runGit: fakeGit({
      status: porcelain([[" M", "a.ts"]]),
      head: HEAD,
      hashes: { "a.ts": { ok: false, stderr: "vanished" } },
    }),
  });
  assert.equal(finalUnreadable.coverage.complete, false);
  assert.match(finalUnreadable.coverage.reasons.join(" "), /final fingerprint/);

  const truncated = captureAttemptBaseline({
    root: "/repo",
    runGit: fakeGit({
      status: porcelain([
        [" M", "a.ts"],
        [" M", "b.ts"],
      ]),
      head: HEAD,
    }),
    maxPaths: 1,
  });
  const truncatedDelta = collectBaselineDelta({
    baseline: truncated,
    runGit: fakeGit({
      status: porcelain([
        [" M", "a.ts"],
        [" M", "b.ts"],
      ]),
      head: HEAD,
    }),
  });
  assert.equal(truncatedDelta.coverage.complete, false);
  assert.equal(truncatedDelta.coverage.unattributed, 1);
});

test("a host-forbidden path is never read and is an explicit coverage gap", () => {
  const runGit = fakeGit({ status: porcelain([[" M", "secrets/key.pem"]]), head: HEAD });
  const baseline = captureAttemptBaseline({
    root: "/repo",
    runGit,
    isPathAllowed: (path) => path !== "secrets/key.pem",
  });
  const calls = (runGit as unknown as { calls: string[][] }).calls;
  assert.equal(calls.some((args) => args[0] === "hash-object"), false);
  assert.match(baseline.dirty[0]?.fingerprintError ?? "", /host policy/);
  const delta = collectBaselineDelta({ baseline, runGit });
  assert.equal(delta.coverage.complete, false);
});

test("an unavailable final status never labels the delta complete", () => {
  const baseline = baselineWith(porcelain([]));
  const delta = collectBaselineDelta({
    baseline,
    runGit: fakeGit({ failStatus: true }),
  });
  assert.equal(delta.available, false);
  assert.equal(delta.coverage.complete, false);
  assert.ok(delta.coverage.reasons.length > 0);
});

// ── Command retention and explicit tool failures ─────────────────────

test("the finite-budget record is not silently limited to the last 40", () => {
  const commands: ObservedCommand[] = Array.from({ length: 45 }, (_v, index) => ({
    id: `c${index}`,
    tool: "bash",
    command: `npm test -- ${index}`,
    commandTruncated: false,
    redacted: false,
    observedAt: index,
    status: "exit",
    exitCode: 0,
    durationMs: 1,
  }));
  const retained = retainObservedCommands(commands);
  assert.equal(retained.commands.length, 45);
  assert.equal(retained.omitted, 0);
  assert.equal(normalizeObservedCommands(commands).length, 45);
});

test("retention keeps an early failure and reports exact omission counts", () => {
  const commands: ObservedCommand[] = Array.from({ length: 42 }, (_v, index) => ({
    id: `c${index}`,
    tool: "bash",
    command: index === 0 ? "npm test" : `npm test -- ${index}`,
    commandTruncated: false,
    redacted: false,
    observedAt: index,
    status: "exit",
    exitCode: index === 0 ? 1 : 0,
    durationMs: 1,
  }));
  const retained = retainObservedCommands(commands, 5);
  assert.equal(retained.observed, 42);
  assert.equal(retained.retained, 5);
  assert.equal(retained.omitted, 37);
  assert.equal(retained.truncated, true);
  assert.ok(retained.commands.some((command) => command.id === "c0"));
});

test("host refusal facts merge ahead of derived command skips", () => {
  const commands: ObservedCommand[] = [
    {
      id: "s1",
      tool: "bash",
      command: "npm test",
      commandTruncated: false,
      redacted: false,
      observedAt: 1,
      status: "not_run",
      durationMs: undefined,
      detail: "the tool is not available",
    },
  ];
  const retained = retainSkippedChecks(commands, 10, [
    {
      check: "tool `bash` (execute tool)",
      reason: "forbidden by this row's contract",
      source: "declared_contract",
      code: HOST_REFUSAL_CODES.rowContractNoShell,
      tool: "bash",
      action: "execute tool",
      criterionId: "check-1",
      contractKey: '{"noShell":true}',
      remediation: "report the refusal",
    },
  ]);
  assert.equal(retained.observed, 2);
  assert.equal(retained.retained, 2);
  assert.equal(retained.checks[0]?.source, "declared_contract");
  assert.equal(
    retained.checks[0]?.code,
    HOST_REFUSAL_CODES.rowContractNoShell,
  );
  assert.equal(retained.checks[0]?.criterionId, "check-1");
  assert.equal(retained.checks[0]?.policy, true);
  assert.equal(retained.checks[1]?.source, "host_policy");
  assert.equal(
    retained.checks[1]?.code,
    HOST_REFUSAL_CODES.legacyUnknown,
  );
});

test("skipped-check retention reports exact omissions as well", () => {
  const commands: ObservedCommand[] = Array.from({ length: 7 }, (_v, index) => ({
    id: `s${index}`,
    tool: "bash",
    command: `blocked ${index}`,
    commandTruncated: false,
    redacted: false,
    observedAt: index,
    status: "not_run",
    durationMs: undefined,
    detail: "the tool is not available",
  }));
  const retained = retainSkippedChecks(commands, 3);
  assert.equal(retained.observed, 7);
  assert.equal(retained.retained, 3);
  assert.equal(retained.omitted, 4);
  assert.equal(retained.truncated, true);
});

test("an explicit tool failure with a zero structured exit never passes", () => {
  const pending = commandFromStart(startEvent(), 1);
  assert.ok(pending);
  const failed = commandFromEnd(
    pending,
    endEvent({
      isError: true,
      result: { structuredContent: { exit_code: 0 } },
    }),
  );
  assert.equal(failed.status, "error");
  assert.equal(failed.exitCode, 0);

  const malformed = commandFromEnd(
    pending,
    endEvent({
      isError: false,
      result: { structuredContent: { exit_code: 0.5 } },
    }),
  );
  assert.equal(malformed.status, "unknown");
  assert.equal(malformed.exitCode, undefined);

  const success = commandFromEnd(pending, endEvent());
  assert.deepEqual(
    { status: success.status, exitCode: success.exitCode },
    { status: "exit", exitCode: 0 },
  );
  const nonzero = commandFromEnd(
    pending,
    endEvent({ isError: true, result: { structuredContent: { exit_code: 2 } } }),
  );
  assert.deepEqual(
    { status: nonzero.status, exitCode: nonzero.exitCode },
    { status: "exit", exitCode: 2 },
  );
});

// ── Capture capacity vs presentation bounds ───────────────────────────────

test("a pre-existing dirty tree beyond the old 200-path window is still fully attributed", () => {
  const entries: Array<[string, string]> = Array.from(
    { length: 277 },
    (_value, index) => [" M", `src/pre-${String(index).padStart(3, "0")}.ts`] as [string, string],
  );
  const baseline = captureAttemptBaseline({
    root: "/repo",
    runGit: fakeGit({ status: porcelain(entries), head: HEAD }),
  });
  assert.equal(baseline.dirty.length, 277);
  assert.equal(baseline.dirtyTruncated, false);
  assert.equal(baseline.fingerprints?.hashed, 277);

  // Change only the LAST pre-existing path (entry 277, far beyond 200) plus
  // add one genuinely new path.
  const changed = new Set(["src/pre-276.ts"]);
  const finalEntries = entries.concat([["??", "src/new-after-window.ts"]]);
  const finalStatus = finalEntries
    .map(([code, path]) =>
      `${changed.has(path) ? " M" : code} ${path}\0`,
    )
    .join("");
  const delta = collectBaselineDelta({
    baseline,
    runGit: (args, stdin) => {
      if (args[0] === "status") return { ok: true, stdout: finalStatus, stderr: "" };
      if (args[0] === "rev-parse") return { ok: true, stdout: `${HEAD}\n`, stderr: "" };
      if (args[0] === "hash-object") {
        if (args.includes("--stdin-paths")) {
          const paths = String(stdin ?? "").split(/\r?\n/).filter(Boolean);
          return {
            ok: true,
            stdout: `${paths
              .map((path) => (changed.has(path) ? "c".repeat(40) : defaultHash(path)))
              .join("\n")}\n`,
            stderr: "",
          };
        }
        const path = args[args.length - 1] ?? "";
        return {
          ok: true,
          stdout: `${changed.has(path) ? "c".repeat(40) : defaultHash(path)}\n`,
          stderr: "",
        };
      }
      return { ok: true, stdout: "", stderr: "" };
    },
  });
  assert.deepEqual(delta.changedPaths.sort(), [
    "src/new-after-window.ts",
    "src/pre-276.ts",
  ]);
  assert.equal(delta.coverage.complete, true);
  assert.equal(delta.truncated, false);
});

test("200/201 dirty paths stay complete; the presentation window is separate", () => {
  const make = (count: number) =>
    captureAttemptBaseline({
      root: "/repo",
      runGit: fakeGit({
        status: porcelain(
          Array.from({ length: count }, (_value, index) => [" M", `p/${index}.ts`] as [string, string]),
        ),
        head: HEAD,
      }),
    });
  assert.equal(make(200).dirty.length, 200);
  assert.equal(make(201).dirty.length, 201);
  assert.equal(make(201).dirtyTruncated, false);
});

test("a rename entry's origin token is not invented as a second changed file", () => {
  const parsed = parsePorcelainPaths(
    `R  src/new.ts\0src/old.ts\0?? src/added.ts\0`,
  );
  assert.deepEqual(parsed.entries, [
    { path: "src/new.ts", code: "R " },
    { path: "src/added.ts", code: "??" },
  ]);
  assert.equal(parsed.truncated, false);
});

test("a capture-budget overflow reports incomplete coverage, never complete", () => {
  const huge = porcelain(
    Array.from({ length: 50 }, (_value, index) => [" M", `big/${index}.ts`] as [string, string]),
  );
  const oversized = `${huge}${"x".repeat(9 * 1024 * 1024)}`;
  const baseline = captureAttemptBaseline({
    root: "/repo",
    runGit: fakeGit({ status: oversized, head: HEAD }),
  });
  assert.equal(baseline.dirtyTruncated, true);
  const delta = collectBaselineDelta({
    baseline,
    runGit: fakeGit({ status: oversized, head: HEAD }),
  });
  assert.equal(delta.coverage.complete, false);
  assert.match(delta.coverage.reasons.join(" "), /capture budget/);
});

test("a failed batched fingerprint falls back to per-path and keeps real errors", () => {
  const baseline = captureAttemptBaseline({
    root: "/repo",
    runGit: (args, _stdin) => {
      if (args[0] === "status") {
        return {
          ok: true,
          stdout: porcelain([
            [" M", "good.ts"],
            [" M", "bad.ts"],
          ]),
          stderr: "",
        };
      }
      if (args[0] === "rev-parse") return { ok: true, stdout: `${HEAD}\n`, stderr: "" };
      if (args[0] === "hash-object") {
        if (args.includes("--stdin-paths")) {
          return { ok: false, stdout: "", stderr: "batch unsupported" };
        }
        const path = args[args.length - 1] ?? "";
        return path === "bad.ts"
          ? { ok: false, stdout: "", stderr: "Permission denied" }
          : { ok: true, stdout: `${defaultHash(path)}\n`, stderr: "" };
      }
      return { ok: true, stdout: "", stderr: "" };
    },
  });
  assert.equal(baseline.fingerprints?.hashed, 1);
  assert.equal(baseline.fingerprints?.unreadable, 1);
  assert.equal(
    baseline.dirty.find((entry) => entry.path === "bad.ts")?.fingerprintError,
    "Permission denied",
  );
});
