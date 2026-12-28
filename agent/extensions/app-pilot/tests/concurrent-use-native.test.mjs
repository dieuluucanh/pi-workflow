// Opt-in native concurrent-use proof scaffold.
//
// This file is deliberately self-contained and never silently passes: off
// Windows x64, or when invoked directly without APP_PILOT_CONCURRENT_USE_NATIVE=1,
// it skips with an explicit reason. Row 4 builds the two-window topology: two
// disposable fixtures are spawned, laid out without overlap, focused and
// baselined. Row 5 drives the target through the real packaged helper and
// reservation watchdog: select_target, observe, setText, observe and invoke,
// bracketed by the 10 ms sampler. Row 6 asserts the main scenario (exact
// counters/deltas, exact final text, untouched operator pointer/clipboard and
// in-flight sampler evidence). Negative controls land in later rows.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createAppPilotExtensionForTest } from "../index.ts";
import { createReservationWatchdogDriver } from "../reservation-watchdog-driver.ts";
import { TargetReservation } from "../target-reservation.ts";
import { probeTargetIdentityOnWindows } from "../target-identity.ts";

const nativeRoot = path.resolve(import.meta.dirname, "../native");
const fixturePath = path.join(nativeRoot, "Fixture.App/bin/Debug/net10.0-windows/Fixture.App.exe");
// Repo root: tests -> app-pilot -> extensions -> agent -> repo.
const repoRoot = path.resolve(import.meta.dirname, "../../../..");

// Paths this milestone intentionally edits. They are removed from the preserved
// set so deltaFingerprintBefore only covers the pre-existing uncommitted delta.
const INTENDED_EDITS = [
  "agent/extensions/app-pilot/README.md",
  "agent/extensions/app-pilot/package.json",
  // Repo-relative form of the plan's native/Fixture.App/Program.cs.
  "agent/extensions/app-pilot/native/Fixture.App/Program.cs",
];
// This milestone's own new files. They are additions, never preserved paths.
const INTENDED_ADDITIONS = [
  "agent/extensions/app-pilot/tests/concurrent-use-native.test.mjs",
  "agent/extensions/app-pilot/scripts/test-concurrent-use-native.mjs",
  "docs/app-pilot/p4-concurrent-use-evidence-2026-12-23.md",
];
// Packaged helper, its identity manifest and the disposable fixture build.
const ARTIFACT_PATHS = {
  helperExe: "agent/extensions/app-pilot/native/artifacts/win-x64/AppPilot.Helper.exe",
  nativeAssetsJson: "agent/extensions/app-pilot/native/artifacts/win-x64/app-pilot-native-assets.json",
  fixtureExe: "agent/extensions/app-pilot/native/Fixture.App/bin/Debug/net10.0-windows/Fixture.App.exe",
};

// Greater than the fixture's 2 s form.Invoke marshal timeout, so a slow but
// live UI thread is never mistaken for a dead pipe.
const RESPONSE_TIMEOUT_MS = 3_000;
const SAMPLER_INTERVAL_MS = 10;
// Documented refusals for a reused observe view in app_pilot_input, both with
// delivery "none": REFRESH_REQUIRED when the view is missing or older than its
// 60 s authorization age (index.ts), LOCAL_SCENE_STALE when the target's scene
// revision changed since the view was taken (local-uia-backend.ts).
const STALE_VIEW_REFUSAL_CODES = Object.freeze(["REFRESH_REQUIRED", "LOCAL_SCENE_STALE"]);
// Bounded pre-run idle gate: the pointer assertions are only meaningful while
// no human is using the desktop, so wait for stillness instead of measuring a
// desktop that is known to be active.
const DESKTOP_IDLE_STABLE_MS = 3_000;
const DESKTOP_IDLE_DEADLINE_MS = 180_000;
// Gap between the target and operator windows and inset from the work area edge.
const TOPOLOGY_INSET = 20;
const TOPOLOGY_GAP = 24;
// Process name used by the lingering-helper check.
const HELPER_PROCESS_NAME = "AppPilot.Helper.exe";

const skipReason =
  process.platform !== "win32" || process.arch !== "x64"
    ? `concurrent-use native proof requires Windows x64 (this host is ${process.platform}/${process.arch})`
    : process.env.APP_PILOT_CONCURRENT_USE_NATIVE !== "1"
      ? "concurrent-use native proof is opt-in: set APP_PILOT_CONCURRENT_USE_NATIVE=1 (normally via scripts/test-concurrent-use-native.mjs)"
      : false;

/**
 * Serialized, line-delimited JSON client for one fixture control pipe.
 *
 * Exactly one request is in flight at a time. Every response is bounded; on a
 * timeout the connection is destroyed and dropped, so a late fixture reply can
 * never be read as the next request's response. The next request reconnects.
 */
class ControlPipeClient {
  #pipePath;
  #socket = null;
  #buffer = "";
  #pending = null;
  #queue = Promise.resolve();
  #closed = false;

  constructor(pipeName) {
    this.#pipePath = `\\\\.\\pipe\\${pipeName}`;
  }

  get pipePath() {
    return this.#pipePath;
  }

  async request(command, timeoutMs = RESPONSE_TIMEOUT_MS) {
    const run = () => this.#requestOnce(command, timeoutMs);
    const result = this.#queue.then(run, run);
    this.#queue = result.catch(() => {});
    return result;
  }

  async #requestOnce(command, timeoutMs) {
    if (this.#closed) throw new Error("control pipe client is closed");
    if (!this.#socket || this.#socket.destroyed) await this.connect(timeoutMs);
    const socket = this.#socket;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.#pending?.socket !== socket) return;
        // Drop the connection (and its unread bytes) before rejecting: the
        // late reply is discarded with the socket, never parsed as the next one.
        this.#pending = null;
        this.#socket = null;
        socket.destroy();
        reject(new Error(`control pipe response timed out after ${timeoutMs} ms for ${command}`));
      }, timeoutMs);
      this.#pending = { socket, resolve, reject, timer };
      socket.write(`${command}\n`);
    });
  }

  async connect(timeoutMs = RESPONSE_TIMEOUT_MS) {
    const deadline = Date.now() + timeoutMs;
    let lastError;
    while (Date.now() < deadline) {
      try {
        await this.#open(Math.max(1, deadline - Date.now()));
        return;
      } catch (error) {
        lastError = error;
        await delay(50);
      }
    }
    throw new Error(`control pipe ${this.#pipePath} did not accept a connection within ${timeoutMs} ms: ${lastError?.message ?? "timeout"}`);
  }

  #open(timeoutMs) {
    return new Promise((resolve, reject) => {
      const socket = net.connect(this.#pipePath);
      const timer = setTimeout(() => {
        socket.destroy();
        reject(new Error("connect timed out"));
      }, timeoutMs);
      socket.setEncoding("utf8");
      socket.once("connect", () => {
        clearTimeout(timer);
        this.#buffer = "";
        this.#socket = socket;
        socket.on("data", (chunk) => this.#onData(socket, chunk));
        socket.on("close", () => this.#onClose(socket));
        socket.on("error", () => {}); // close rejects any pending request
        resolve();
      });
      socket.once("error", (error) => {
        clearTimeout(timer);
        socket.destroy();
        reject(error);
      });
    });
  }

  #onData(socket, chunk) {
    if (socket !== this.#socket) return;
    this.#buffer += chunk;
    for (let index = this.#buffer.indexOf("\n"); index >= 0; index = this.#buffer.indexOf("\n")) {
      const line = this.#buffer.slice(0, index).trim();
      this.#buffer = this.#buffer.slice(index + 1);
      if (!line) continue;
      const pending = this.#pending;
      if (!pending || pending.socket !== socket) continue;
      this.#pending = null;
      clearTimeout(pending.timer);
      try {
        pending.resolve(JSON.parse(line));
      } catch (error) {
        pending.reject(new Error(`malformed control reply ${JSON.stringify(line)}: ${error.message}`));
      }
    }
  }

  #onClose(socket) {
    if (socket !== this.#socket) return;
    this.#socket = null;
    const pending = this.#pending;
    if (!pending || pending.socket !== socket) return;
    this.#pending = null;
    clearTimeout(pending.timer);
    pending.reject(new Error("control pipe closed before a response"));
  }

  async close() {
    this.#closed = true;
    await this.#queue.catch(() => {});
    this.#socket?.destroy();
    this.#socket = null;
  }
}

function git(repository, args) {
  // Buffer output (no encoding) so the diff digest is over git's exact bytes.
  return execFileSync("git", args, { cwd: repository, maxBuffer: 256 * 1024 * 1024 });
}

function gitText(repository, args) {
  return git(repository, args).toString("utf8");
}

function sha256Bytes(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

/** SHA-256 of a file's bytes, or the literal `absent` when it does not exist. */
export function sha256File(absolutePath) {
  return existsSync(absolutePath) ? sha256Bytes(readFileSync(absolutePath)) : "absent";
}

function porcelainPath(line) {
  let rest = line.slice(3);
  if (rest.startsWith('"') && rest.endsWith('"')) {
    rest = rest.slice(1, -1).replace(/\\(.)/g, "$1");
  }
  // Rename/copy entries are `old -> new`; the worktree path is the new one.
  const arrow = rest.indexOf(" -> ");
  return arrow >= 0 ? rest.slice(arrow + 4) : rest;
}

function readPorcelain(repository) {
  return gitText(repository, ["status", "--porcelain"])
    .split(/\r?\n/)
    .filter((line) => line.length > 0)
    .map((line) => ({ status: line.slice(0, 2), path: porcelainPath(line) }));
}

/** Build identity: HEAD, the exact `git diff HEAD --binary` digest and sorted untracked digests. */
export function captureBuildIdentity(repository = repoRoot) {
  const head = gitText(repository, ["rev-parse", "HEAD"]).trim();
  const diffHeadBinarySha256 = sha256Bytes(git(repository, ["diff", "HEAD", "--binary"]));
  const untracked = gitText(repository, ["ls-files", "--others", "--exclude-standard"])
    .split(/\r?\n/)
    .filter(Boolean)
    .sort()
    .map((relativePath) => ({ path: relativePath, sha256: sha256File(path.join(repository, relativePath)) }));
  return { head, diffHeadBinarySha256, untracked };
}

/**
 * The preserved delta: every start-of-build porcelain path except this
 * milestone's intended edits and additions, with status and worktree digest.
 * Intended edits/additions are recorded separately so a later recomputation can
 * prove the preserved entries are byte-identical.
 */
export function captureDeltaFingerprint(
  repository = repoRoot,
  { intendedEdits = INTENDED_EDITS, intendedAdditions = INTENDED_ADDITIONS } = {},
) {
  const editSet = new Set(intendedEdits);
  const additionSet = new Set(intendedAdditions);
  const preserved = readPorcelain(repository)
    .filter((entry) => !editSet.has(entry.path) && !additionSet.has(entry.path))
    .sort((left, right) => left.path.localeCompare(right.path))
    .map((entry) => ({
      path: entry.path,
      status: entry.status,
      sha256: sha256File(path.join(repository, entry.path)),
    }));
  const intendedEditFingerprints = intendedEdits.map((relativePath) => {
    const sha256 = sha256File(path.join(repository, relativePath));
    // `after` is refreshed once the milestone's edits are complete; until then
    // both digests describe the same start-of-build worktree.
    return { path: relativePath, sha256Before: sha256, sha256After: sha256 };
  });
  const intendedAdditionFingerprints = intendedAdditions.map((relativePath) => ({
    path: relativePath,
    sha256: sha256File(path.join(repository, relativePath)),
  }));
  return { preserved, intendedEdits: intendedEditFingerprints, intendedAdditions: intendedAdditionFingerprints };
}

/** Artifact digests; a missing artifact is an explicit skip, never a substitute. */
export function captureArtifactIdentity(repository = repoRoot) {
  return Object.fromEntries(
    Object.entries(ARTIFACT_PATHS).map(([name, relativePath]) => {
      const absolutePath = path.join(repository, relativePath);
      return [
        name,
        existsSync(absolutePath)
          ? { path: relativePath, sha256: sha256File(absolutePath) }
          : { path: relativePath, skipped: `missing artifact: ${absolutePath} does not exist` },
      ];
    }),
  );
}

function commandOutput(command, args) {
  try {
    return execFileSync(command, args, { encoding: "utf8" }).trim();
  } catch (error) {
    return `unavailable: ${error.message}`;
  }
}

/** Toolchain/OS versions recorded beside the digests. */
export function captureToolchainVersions() {
  return {
    dotnetVersion: commandOutput("dotnet", ["--version"]),
    dotnetSdks: commandOutput("dotnet", ["--list-sdks"])
      .split(/\r?\n/)
      .filter(Boolean),
    nodeVersion: process.version,
    os: {
      platform: process.platform,
      arch: process.arch,
      release: os.release(),
      version: os.version(),
    },
  };
}

/** One per-run evidence payload for step 3. Never prefills a count. */
export function captureBuildEvidence(repository = repoRoot, options = {}) {
  return {
    repository,
    capturedAt: new Date().toISOString(),
    buildIdentity: captureBuildIdentity(repository),
    deltaFingerprintBefore: captureDeltaFingerprint(repository, options),
    artifacts: captureArtifactIdentity(repository),
    toolchain: captureToolchainVersions(),
  };
}

const fixtures = [];
const samplers = [];
const tempDirectories = [];
// Filled by later rows when the extension and a direct watchdog driver exist.
const session = { extensionEvents: null, extensionContext: null, watchdogDriver: null, evidence: null };

/**
 * Snapshot of running AppPilot.Helper.exe PIDs through PowerShell (this test
 * only runs on Windows x64). An unavailable snapshot is recorded as such; it is
 * never reported as a clean result.
 */
export function captureHelperProcesses() {
  const script = [
    `$processes = @(Get-CimInstance Win32_Process -Filter "Name='${HELPER_PROCESS_NAME}'" -ErrorAction Stop)`,
    "Write-Output ('PIDS ' + ((@($processes | ForEach-Object { [int]$_.ProcessId })) -join ','))",
  ].join("\n");
  const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
    encoding: "utf8",
    timeout: 20_000,
    windowsHide: true,
  });
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}`.trim();
  const match = /^PIDS ?(.*)$/m.exec(output);
  const at = new Date().toISOString();
  if (result.error || result.status !== 0 || !match) {
    return {
      available: false,
      pids: [],
      at,
      error: result.error?.message ?? `powershell exited ${result.status}: ${output}`,
    };
  }
  const pids = match[1]
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean)
    .map(Number)
    .filter(Number.isInteger)
    .sort((left, right) => left - right);
  return { available: true, pids, at, source: "captured" };
}

/** Lingering-helper check: a PID present after the run but absent from the baseline. */
export function compareHelperProcesses(baseline, after) {
  if (!baseline?.available || !after?.available) {
    return {
      available: false,
      clean: null,
      lingering: [],
      baseline,
      after,
      reason: "helper process list unavailable; cleanliness is not claimed",
    };
  }
  const lingering = after.pids.filter((pid) => !baseline.pids.includes(pid));
  return { available: true, clean: lingering.length === 0, lingering, baseline, after };
}

/** The exact invocation plus the environment that gates this opt-in proof. */
function commandIdentity() {
  const argv = [process.execPath, ...process.argv.slice(1)];
  return {
    exact: argv.map((part) => (/\s/.test(part) ? JSON.stringify(part) : part)).join(" "),
    argv,
    cwd: process.cwd(),
    env: {
      APP_PILOT_CONCURRENT_USE_NATIVE: process.env.APP_PILOT_CONCURRENT_USE_NATIVE ?? null,
      APP_PILOT_LIVE_UI_CONSENT: process.env.APP_PILOT_LIVE_UI_CONSENT ?? null,
      SESSIONNAME: process.env.SESSIONNAME ?? null,
    },
  };
}

function spawnFixture() {
  const pipeName = `app-pilot-p4-${randomUUID()}`;
  const child = spawn(fixturePath, ["--no-sensitive", `--control-pipe=${pipeName}`], { stdio: "ignore" });
  const errors = [];
  child.on("error", (error) => errors.push(error));
  const fixture = { child, errors, pipeName, client: new ControlPipeClient(pipeName) };
  fixtures.push(fixture);
  return fixture;
}

/**
 * Bounded pre-run idle gate.
 *
 * Node has no built-in FFI and the fixtures do not exist yet, so the cursor is
 * read through PowerShell (this test only runs on Windows x64). It resolves
 * once the cursor has been still for stableMs, and throws
 * ENVIRONMENT_DESKTOP_ACTIVE after deadlineMs instead of letting the run take
 * a knowingly invalid pointer/foreground measurement.
 */
export function waitForIdleDesktop({ stableMs = DESKTOP_IDLE_STABLE_MS, deadlineMs = DESKTOP_IDLE_DEADLINE_MS } = {}) {
  const script = [
    "Add-Type -AssemblyName System.Windows.Forms",
    `$deadline=(Get-Date).AddMilliseconds(${deadlineMs})`,
    "$last=[System.Windows.Forms.Cursor]::Position",
    "$stable=(Get-Date)",
    "while((Get-Date) -lt $deadline){",
    "  Start-Sleep -Milliseconds 200",
    "  $p=[System.Windows.Forms.Cursor]::Position",
    "  if($p.X -ne $last.X -or $p.Y -ne $last.Y){ $last=$p; $stable=Get-Date }",
    `  elseif(((Get-Date)-$stable).TotalMilliseconds -ge ${stableMs}){ Write-Output ('IDLE {0},{1}' -f $p.X,$p.Y); exit 0 }`,
    "}",
    "Write-Output ('ACTIVE {0},{1}' -f $last.X,$last.Y)",
    "exit 1",
  ].join("\n");
  const startedAt = Date.now();
  const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
    encoding: "utf8",
    timeout: deadlineMs + 30_000,
    windowsHide: true,
  });
  const waitedMs = Date.now() - startedAt;
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}`.trim();
  const match = /^(IDLE|ACTIVE) (\d+),(\d+)$/m.exec(output);
  if (!result.error && result.status === 0 && match?.[1] === "IDLE") {
    return { idle: true, cursor: { x: Number(match[2]), y: Number(match[3]) }, stableMs, waitedMs };
  }
  if (!result.error && result.status === 1 && match?.[1] === "ACTIVE") {
    throw new Error(
      `ENVIRONMENT_DESKTOP_ACTIVE: the cursor was still moving at ${match[2]},${match[3]} after ${waitedMs} ms; refusing to run a knowingly invalid measurement (no assertion was relaxed)`,
    );
  }
  throw new Error(
    `IDLE_GATE_FAILED: could not establish desktop idleness (status ${result.status ?? "none"}, error ${result.error?.message ?? "none"}, output ${JSON.stringify(output)})`,
  );
}

/** Retries STATUS until the fixture's control pipe answers, bounded by deadlineMs. */
async function waitForPipeReady(client, { deadlineMs = 20_000, intervalMs = 100 } = {}) {
  const deadline = Date.now() + deadlineMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const status = await client.request("STATUS");
      if (status?.ok) return status;
      lastError = new Error(`STATUS reply was not ok: ${JSON.stringify(status)}`);
    } catch (error) {
      lastError = error;
    }
    await delay(intervalMs);
  }
  throw new Error(`control pipe did not become ready within ${deadlineMs} ms: ${lastError?.message ?? "unknown"}`);
}

/**
 * Records timestamped PROBE snapshots every intervalMs.
 *
 * Exactly one PROBE is ever in flight: the loop awaits each response (and the
 * control client additionally serializes requests). `markActionPending` lets the
 * scenario tag a snapshot with whether the awaited action promise was pending at
 * the moment the probe was sent, and `probeNow()` resolves with the next
 * snapshot sent at or after the call, so "in flight during the action" is
 * proven from a timestamp instead of assumed from the 10 ms cadence.
 */
class ProbeSampler {
  #client;
  #samples = [];
  #running = false;
  #loop = Promise.resolve();
  #actionPending = false;
  #waiters = [];

  constructor(client, { intervalMs = SAMPLER_INTERVAL_MS } = {}) {
    this.#client = client;
    this.intervalMs = intervalMs;
    this.startedAt = null;
    this.stoppedAt = null;
  }

  start() {
    if (this.#running) throw new Error("probe sampler is already running");
    this.#running = true;
    this.startedAt = Date.now();
    this.#loop = this.#run();
    return this;
  }

  async #run() {
    while (this.#running) {
      const sentAt = Date.now();
      const actionPending = this.#actionPending;
      let sample;
      try {
        sample = { sentAt, actionPending, probe: await this.#client.request("PROBE") };
      } catch (error) {
        sample = { sentAt, actionPending, error: error.message };
      }
      sample.receivedAt = Date.now();
      this.#samples.push(sample);
      this.#settleWaiters(sample);
      if (this.#running) await delay(this.intervalMs);
    }
    for (const waiter of this.#waiters.splice(0)) waiter.reject(new Error("probe sampler stopped before a forced probe"));
  }

  #settleWaiters(sample) {
    const remaining = [];
    for (const waiter of this.#waiters) {
      if (sample.sentAt >= waiter.since) waiter.resolve(sample);
      else remaining.push(waiter);
    }
    this.#waiters = remaining;
  }

  /** Marks whether the awaited action promise is currently pending. */
  markActionPending(pending) {
    this.#actionPending = pending;
  }

  /** Resolves with the next snapshot sent at or after this call. */
  probeNow() {
    if (!this.#running) return Promise.reject(new Error("probe sampler is not running"));
    const since = Date.now();
    return new Promise((resolve, reject) => this.#waiters.push({ since, resolve, reject }));
  }

  async stop() {
    this.#running = false;
    await this.#loop;
    this.#loop = Promise.resolve();
    this.stoppedAt = Date.now();
    return this.#samples;
  }

  get samples() {
    return this.#samples;
  }
}

/**
 * Clipboard identity of one PROBE, keeping availability explicit.
 *
 * A 0 sequence number or a missing hash is normalized to unavailable: those
 * values carry no identity, so they must be recorded as CLIPBOARD_UNAVAILABLE
 * and can never compare as "unchanged".
 */
function clipboardState(probe) {
  const sequenceAvailable = probe.clipboardSequenceAvailable === true && probe.clipboardSequence !== 0;
  const hashAvailable =
    probe.clipboardHashAvailable === true && probe.clipboardHash !== null && probe.clipboardHash !== undefined;
  return {
    sequence: sequenceAvailable ? probe.clipboardSequence : null,
    sequenceAvailable,
    hash: hashAvailable ? probe.clipboardHash : null,
    hashAvailable,
  };
}

/** Pointer position of one PROBE. */
function pointerState(probe) {
  return { cursorX: probe.cursorX, cursorY: probe.cursorY };
}

/**
 * Runs one awaited action while the sampler proves a probe was sent in flight.
 * `actionStart`/`actionEnd` bracket the tool promise; the returned in-flight
 * sample carries the timestamp that proves the overlap.
 */
async function bracketAction(sampler, action) {
  const actionStart = Date.now();
  sampler.markActionPending(true);
  let pending;
  try {
    pending = action();
  } catch (error) {
    sampler.markActionPending(false);
    throw error;
  }
  // Clear the in-flight marker when the promise actually settles (not only in
  // the finally below), so a probe sent after settlement can never be recorded
  // as in flight: the proof is the real pending state, not the bracket window.
  const settled = () => sampler.markActionPending(false);
  pending.then(settled, settled);
  try {
    const inFlight = await sampler.probeNow();
    const reply = await pending;
    return { actionStart, actionEnd: Date.now(), inFlight, reply };
  } finally {
    sampler.markActionPending(false);
  }
}

function startSampler(client) {
  const sampler = new ProbeSampler(client).start();
  samplers.push(sampler);
  return sampler;
}

/** Area shared by two {left,top,right,bottom} rects; 0 when they are disjoint. */
export function intersectionArea(left, right) {
  const width = Math.min(left.right, right.right) - Math.max(left.left, right.left);
  const height = Math.min(left.bottom, right.bottom) - Math.max(left.top, right.top);
  return Math.max(0, width) * Math.max(0, height);
}

/**
 * Places the target at the work area's top-left inset and the operator to its
 * right when that fits, otherwise below it. Returns NO_NON_OVERLAPPING_LAYOUT
 * when neither placement fits inside the work area.
 */
export function computeTopologyLayout(probe, { inset = TOPOLOGY_INSET, gap = TOPOLOGY_GAP } = {}) {
  const { workArea, windowRect } = probe;
  const width = windowRect.right - windowRect.left;
  const height = windowRect.bottom - windowRect.top;
  const target = { x: workArea.left + inset, y: workArea.top + inset };
  const right = { x: target.x + width + gap, y: target.y };
  if (right.x + width <= workArea.right && right.y + height <= workArea.bottom) {
    return { layout: "right", target, operator: right, width, height, workArea };
  }
  const below = { x: target.x, y: target.y + height + gap };
  if (below.x + width <= workArea.right && below.y + height <= workArea.bottom) {
    return { layout: "below", target, operator: below, width, height, workArea };
  }
  return { layout: "NO_NON_OVERLAPPING_LAYOUT", target, operator: null, width, height, workArea };
}

/**
 * Row 4: build the two-window topology for one run and capture its baseline.
 *
 * Only the two spawned fixture windows are ever moved or focused. A focus
 * failure is reported as the bounded first cause FOREGROUND_UNAVAILABLE and
 * stops the run before any other window is touched.
 */
async function establishTopology(target, operator, record = {}) {
  // The first PROBE supplies the work area and this fixture's outer size.
  const initialProbe = await target.client.request("PROBE");
  assert.equal(initialProbe.ok, true, `target PROBE failed: ${JSON.stringify(initialProbe)}`);
  const layout = computeTopologyLayout(initialProbe);
  record.layout = layout.layout;
  record.workArea = layout.workArea;
  record.requestedPositions = { target: layout.target, operator: layout.operator };
  if (layout.layout === "NO_NON_OVERLAPPING_LAYOUT") {
    throw new Error(
      `NO_NON_OVERLAPPING_LAYOUT: work area ${JSON.stringify(layout.workArea)} cannot hold two ${layout.width}x${layout.height} fixture windows without overlap`,
    );
  }

  // MOVE only ever addresses each fixture's own window.
  const [targetMove, operatorMove] = await Promise.all([
    target.client.request(`MOVE ${layout.target.x},${layout.target.y}`),
    operator.client.request(`MOVE ${layout.operator.x},${layout.operator.y}`),
  ]);
  assert.equal(targetMove.ok, true, `target MOVE failed: ${JSON.stringify(targetMove)}`);
  assert.equal(operatorMove.ok, true, `operator MOVE failed: ${JSON.stringify(operatorMove)}`);

  const [targetProbe, operatorProbe] = await Promise.all([
    target.client.request("PROBE"),
    operator.client.request("PROBE"),
  ]);
  for (const [label, probe, fixture] of [
    ["target", targetProbe, target],
    ["operator", operatorProbe, operator],
  ]) {
    assert.equal(probe.ok, true, `${label} PROBE failed: ${JSON.stringify(probe)}`);
    assert.equal(probe.processId, fixture.child.pid, `${label} PROBE pid must be the spawned fixture`);
    assert.ok(
      Number.isInteger(probe.mainWindowHandle) && probe.mainWindowHandle !== 0,
      `${label} must report a top-level window handle`,
    );
  }
  if (targetProbe.ok && operatorProbe.ok) {
    record.target = {
      processId: targetProbe.processId,
      mainWindowHandle: targetProbe.mainWindowHandle,
      windowRect: targetProbe.windowRect,
      workArea: targetProbe.workArea,
    };
    record.operator = {
      processId: operatorProbe.processId,
      mainWindowHandle: operatorProbe.mainWindowHandle,
      windowRect: operatorProbe.windowRect,
      workArea: operatorProbe.workArea,
    };
    record.intersectionArea = intersectionArea(targetProbe.windowRect, operatorProbe.windowRect);
  }
  assert.notEqual(targetProbe.processId, operatorProbe.processId, "the two fixtures must be distinct processes");
  assert.notEqual(
    targetProbe.mainWindowHandle,
    operatorProbe.mainWindowHandle,
    "the two fixtures must be distinct top-level windows",
  );
  assert.deepEqual(targetProbe.windowRect, targetMove.windowRect, "target PROBE rect must match the MOVE reply");
  assert.deepEqual(operatorProbe.windowRect, operatorMove.windowRect, "operator PROBE rect must match the MOVE reply");
  assert.equal(
    intersectionArea(targetProbe.windowRect, operatorProbe.windowRect),
    0,
    `window rects must not intersect: target ${JSON.stringify(targetProbe.windowRect)} operator ${JSON.stringify(operatorProbe.windowRect)}`,
  );
  if (layout.layout === "right") {
    assert.ok(
      operatorProbe.windowRect.left >= targetProbe.windowRect.right,
      "a right layout must place the operator to the right of the target",
    );
  } else {
    assert.ok(
      operatorProbe.windowRect.top >= targetProbe.windowRect.bottom,
      "a below layout must place the operator below the target",
    );
  }

  // FOCUS is only ever sent to the operator fixture we spawned.
  const focus = await operator.client.request("FOCUS");
  assert.equal(
    focus?.ok,
    true,
    `FOREGROUND_UNAVAILABLE: operator fixture could not be foregrounded (${JSON.stringify(focus)}); stopping without touching any other window`,
  );
  assert.equal(
    focus.foregroundWindowHandle,
    operatorProbe.mainWindowHandle,
    `FOREGROUND_UNAVAILABLE: foreground ${focus.foregroundWindowHandle} is not the operator fixture ${operatorProbe.mainWindowHandle}; stopping without touching any other window`,
  );

  // Baseline immediately after focus: pointer, clipboard, operator text and counters.
  const [targetBaselineProbe, operatorBaselineProbe] = await Promise.all([
    target.client.request("PROBE"),
    operator.client.request("PROBE"),
  ]);
  assert.equal(targetBaselineProbe.ok, true, `target baseline PROBE failed: ${JSON.stringify(targetBaselineProbe)}`);
  assert.equal(operatorBaselineProbe.ok, true, `operator baseline PROBE failed: ${JSON.stringify(operatorBaselineProbe)}`);
  assert.equal(
    operatorBaselineProbe.foregroundWindowHandle,
    operatorProbe.mainWindowHandle,
    "the operator fixture must still be foreground at baseline",
  );

  const baseline = {
    at: Date.now(),
    foregroundWindowHandle: operatorBaselineProbe.foregroundWindowHandle,
    pointer: { cursorX: operatorBaselineProbe.cursorX, cursorY: operatorBaselineProbe.cursorY },
    clipboard: clipboardState(operatorBaselineProbe),
    operator: {
      inputText: operatorBaselineProbe.inputText,
      inputChangeCount: operatorBaselineProbe.inputChangeCount,
      buttonClickCount: operatorBaselineProbe.buttonClickCount,
      keyDownCount: operatorBaselineProbe.keyDownCount,
    },
    target: {
      inputText: targetBaselineProbe.inputText,
      inputChangeCount: targetBaselineProbe.inputChangeCount,
      buttonClickCount: targetBaselineProbe.buttonClickCount,
      keyDownCount: targetBaselineProbe.keyDownCount,
    },
  };
  assert.ok(
    Number.isInteger(baseline.pointer.cursorX) && Number.isInteger(baseline.pointer.cursorY),
    "baseline pointer must be integer coordinates",
  );
  assert.equal(typeof baseline.clipboard.sequenceAvailable, "boolean");
  assert.equal(typeof baseline.clipboard.hashAvailable, "boolean");
  assert.equal(
    baseline.clipboard.hashAvailable,
    baseline.clipboard.hash !== null,
    "clipboard hash availability must match the captured hash",
  );
  if (!baseline.clipboard.sequenceAvailable) {
    assert.equal(baseline.clipboard.hashAvailable, false, "an unavailable clipboard sequence cannot yield a clipboard hash");
  }
  assert.equal(typeof baseline.operator.inputText, "string");
  for (const [label, counters] of [
    ["operator", baseline.operator],
    ["target", baseline.target],
  ]) {
    for (const name of ["inputChangeCount", "buttonClickCount", "keyDownCount"]) {
      assert.ok(
        Number.isInteger(counters[name]) && counters[name] >= 0,
        `${label} ${name} must be a non-negative integer`,
      );
    }
  }

  return {
    layout: layout.layout,
    workArea: layout.workArea,
    targetMove,
    operatorMove,
    targetProbe,
    operatorProbe,
    focus,
    baseline,
  };
}

async function teardown() {
  try {
    if (session.extensionEvents?.session_shutdown) {
      await session.extensionEvents.session_shutdown({}, session.extensionContext);
    }
  } finally {
    try {
      if (session.watchdogDriver) {
        await session.watchdogDriver.close();
        session.watchdogDriver = null;
      }
    } finally {
      try {
        for (const sampler of samplers.splice(0)) {
          const samples = await sampler.stop().catch(() => sampler.samples);
          session.lastSampler = {
            intervalMs: sampler.intervalMs,
            startedAt: sampler.startedAt,
            stoppedAt: sampler.stoppedAt,
            samples,
          };
        }
      } finally {
        try {
          for (const fixture of fixtures.splice(0)) {
            await fixture.client.close().catch(() => {});
            if (fixture.child.exitCode === null && fixture.child.signalCode === null) {
              fixture.child.kill();
              await Promise.race([once(fixture.child, "exit"), delay(5_000)]).catch(() => {});
            }
          }
        } finally {
          for (const directory of tempDirectories.splice(0)) {
            // The evidence directory is kept: the run's JSON must survive the run.
            if (directory === session.evidenceDirectory) continue;
            rmSync(directory, { recursive: true, force: true });
          }
        }
      }
    }
  }
}

// Bounded first-cause classification: an environment precondition is
// `blocked`, a missing in-flight proof is `inconclusive`, everything else is a
// real `failed` assertion.
export function classifyRunFailure(error) {
  const message = String(error?.message ?? error ?? "");
  if (
    /^(ENVIRONMENT_DESKTOP_ACTIVE|FOREGROUND_UNAVAILABLE|NO_NON_OVERLAPPING_LAYOUT|IDLE_GATE_FAILED|EMERGENCY_CONTROL_UNAVAILABLE)\b/.test(
      message,
    )
  ) {
    return "blocked";
  }
  if (/^INCONCLUSIVE_/.test(message)) return "inconclusive";
  return "failed";
}

/** Action receipt fields recorded in the evidence, copied only when present. */
function actionEvidence(details) {
  return {
    status: details.status,
    action: details.action,
    delivery: details.delivery,
    verified: details.verified,
    released: details.released,
    releaseVerified: details.releaseVerified,
    targetUsable: details.targetUsable,
    reservationState: details.reservationState,
    ...(details.valueDigest ? { valueDigest: details.valueDigest } : {}),
    ...(details.length !== undefined ? { length: details.length } : {}),
    ...(details.nodeId ? { nodeId: details.nodeId } : {}),
    ...(details.sceneRevision !== undefined ? { sceneRevision: details.sceneRevision } : {}),
  };
}

function summarizeProbe(probe) {
  if (!probe) return null;
  return {
    processId: probe.processId,
    mainWindowHandle: probe.mainWindowHandle,
    windowRect: probe.windowRect,
    foregroundWindowHandle: probe.foregroundWindowHandle,
    cursorX: probe.cursorX,
    cursorY: probe.cursorY,
    clipboardSequence: probe.clipboardSequence,
    clipboardSequenceAvailable: probe.clipboardSequenceAvailable,
    clipboardHash: probe.clipboardHash,
    clipboardHashAvailable: probe.clipboardHashAvailable,
    inputText: probe.inputText,
    inputChangeCount: probe.inputChangeCount,
    buttonClickCount: probe.buttonClickCount,
    keyDownCount: probe.keyDownCount,
  };
}

function summarizeSample(sample) {
  return {
    sentAt: sample.sentAt,
    receivedAt: sample.receivedAt ?? null,
    actionPending: sample.actionPending,
    error: sample.error ?? null,
    foregroundWindowHandle: sample.probe?.foregroundWindowHandle ?? null,
    cursorX: sample.probe?.cursorX ?? null,
    cursorY: sample.probe?.cursorY ?? null,
    clipboardSequence: sample.probe?.clipboardSequence ?? null,
    clipboardSequenceAvailable: sample.probe?.clipboardSequenceAvailable ?? null,
    clipboardHash: sample.probe?.clipboardHash ?? null,
    clipboardHashAvailable: sample.probe?.clipboardHashAvailable ?? null,
  };
}

function negativeControlCodes(negativeControls) {
  if (!negativeControls) return null;
  const releaseCode = (release) =>
    !release ? null : release.ok ? "RELEASE_OK" : (release.code ?? "RELEASE_FAILED");
  return {
    emergencyControlAvailable: negativeControls.emergencyControlAvailable ?? null,
    firstAcquire: negativeControls.firstAcquire?.code ?? null,
    conflictingAcquire: negativeControls.conflictingAcquire?.code ?? null,
    sendKey: negativeControls.sendKey?.code ?? null,
    firstRelease: releaseCode(negativeControls.firstRelease),
    thirdAcquire: negativeControls.thirdAcquire?.code ?? null,
    thirdRelease: releaseCode(negativeControls.thirdRelease),
  };
}

/**
 * Assembles one run's evidence record. Every value is copied from data the run
 * actually produced (run state, probes, samples, driver replies); nothing is
 * prefilled, and a field the run never reached stays null with the first cause
 * explaining why.
 */
export function assembleRunEvidence({
  runIndex,
  startedAt,
  finishedAt,
  result,
  firstCause,
  command,
  buildEvidence,
  run,
  helperBaseline,
  helperAfter,
  evidencePath,
}) {
  const lingeringHelpers = compareHelperProcesses(helperBaseline, helperAfter);
  const samples = run.sampler?.samples ?? session.lastSampler?.samples ?? [];
  const brackets = run.brackets ?? {};
  const bracketList = Object.values(brackets).filter(Boolean);
  // The plan's interval runs from immediately before the first action to after
  // the second, so the between-action gap is part of the bracketed window.
  const bracketSpan = bracketList.length
    ? {
        start: Math.min(...bracketList.map((bracket) => bracket.actionStart)),
        end: Math.max(...bracketList.map((bracket) => bracket.actionEnd ?? bracket.actionStart)),
      }
    : null;
  const inBracketSamples = bracketSpan
    ? samples.filter((sample) => sample.sentAt >= bracketSpan.start && sample.sentAt <= bracketSpan.end)
    : [];
  const inFlightSamples = samples.filter((sample) => sample.actionPending);
  const baseline = run.baseline ?? null;
  const operatorHandle = run.fixtures?.operator?.mainWindowHandle ?? null;
  const foregroundMismatches =
    operatorHandle === null
      ? []
      : inBracketSamples
          .filter((sample) => sample.probe?.foregroundWindowHandle !== operatorHandle)
          .map((sample) => sample.sentAt);
  const pointerChanges = baseline
    ? inBracketSamples
        .filter(
          (sample) =>
            sample.probe &&
            (sample.probe.cursorX !== baseline.pointer.cursorX || sample.probe.cursorY !== baseline.pointer.cursorY),
        )
        .map((sample) => sample.sentAt)
    : [];
  const clipboardChanges = baseline
    ? inBracketSamples
        .filter((sample) => {
          if (!sample.probe) return false;
          const state = clipboardState(sample.probe);
          return state.sequence !== baseline.clipboard.sequence || state.hash !== baseline.clipboard.hash;
        })
        .map((sample) => sample.sentAt)
    : [];

  const lingeringCause =
    lingeringHelpers.available && lingeringHelpers.clean === false
      ? `LINGERING_HELPER_PID: ${lingeringHelpers.lingering.join(",")}`
      : null;
  const effectiveFirstCause = firstCause ?? lingeringCause;
  const effectiveResult = result === "passed" && effectiveFirstCause ? "failed" : result;

  return {
    schema: "app-pilot-p4-concurrent-use-native-run-evidence/v1",
    runIndex,
    result: effectiveResult,
    firstCause: effectiveFirstCause,
    productGap: effectiveFirstCause
      ? {
          recorded: true,
          entry: `P4 concurrent-use native proof, run ${runIndex}: ${effectiveFirstCause}`,
        }
      : null,
    startedAt: new Date(startedAt).toISOString(),
    finishedAt: new Date(finishedAt).toISOString(),
    durationMs: finishedAt - startedAt,
    command,
    buildIdentity: buildEvidence.buildIdentity,
    deltaFingerprint: buildEvidence.deltaFingerprintBefore,
    artifacts: buildEvidence.artifacts,
    toolchain: buildEvidence.toolchain,
    fixtures: run.fixtures ?? null,
    topology: run.topology ?? null,
    foreground: {
      operatorWindowHandle: operatorHandle,
      baselineHandle: baseline?.foregroundWindowHandle ?? null,
      finalHandle: run.operatorFinal?.foregroundWindowHandle ?? null,
      samples: samples.map(summarizeSample),
      inBracketCount: inBracketSamples.length,
      inFlightCount: inFlightSamples.length,
      mismatchedSampleTimestamps: foregroundMismatches,
    },
    cursor: {
      baseline: baseline?.pointer ?? null,
      final: run.operatorFinal
        ? { cursorX: run.operatorFinal.cursorX, cursorY: run.operatorFinal.cursorY }
        : null,
      changedSampleTimestamps: pointerChanges,
    },
    clipboard: {
      baseline: baseline?.clipboard ?? null,
      final: run.operatorFinal ? clipboardState(run.operatorFinal) : null,
      changedSampleTimestamps: clipboardChanges,
    },
    counters: {
      target: {
        setText: run.setText
          ? {
              baseline: run.setText.baseline,
              after: { inputChangeCount: run.setText.after.inputChangeCount },
              delta: run.setText.inputChangeDelta,
            }
          : null,
        invoke: run.invoke
          ? {
              baseline: run.invoke.baseline,
              after: run.invoke.after,
              delta: run.invoke.buttonClickDelta,
            }
          : null,
      },
      operator: baseline
        ? {
            baseline: baseline.operator,
            after: run.operatorFinal
              ? {
                  inputText: run.operatorFinal.inputText,
                  inputChangeCount: run.operatorFinal.inputChangeCount,
                  buttonClickCount: run.operatorFinal.buttonClickCount,
                  keyDownCount: run.operatorFinal.keyDownCount,
                }
              : null,
          }
        : null,
    },
    target: {
      before: baseline?.target ?? null,
      after: run.targetAfter ?? null,
      setText: run.setText ?? null,
      invoke: run.invoke ?? null,
    },
    operator: {
      before: baseline?.operator ?? null,
      after: run.operatorFinal
        ? {
            inputText: run.operatorFinal.inputText,
            inputChangeCount: run.operatorFinal.inputChangeCount,
            buttonClickCount: run.operatorFinal.buttonClickCount,
            keyDownCount: run.operatorFinal.keyDownCount,
          }
        : null,
    },
    negativeControls: run.negativeControls ?? null,
    negativeControlCodes: negativeControlCodes(run.negativeControls),
    release: {
      setText: run.setText?.reply
        ? { releaseVerified: run.setText.reply.releaseVerified, targetUsable: run.setText.reply.targetUsable }
        : null,
      invoke: run.invoke?.reply
        ? { releaseVerified: run.invoke.reply.releaseVerified, targetUsable: run.invoke.reply.targetUsable }
        : null,
      firstReservation: run.negativeControls?.firstRelease ?? null,
      thirdReservation: run.negativeControls?.thirdRelease ?? null,
    },
    sampler: {
      intervalMs: run.sampler?.intervalMs ?? session.lastSampler?.intervalMs ?? null,
      startedAt: run.sampler?.startedAt ?? session.lastSampler?.startedAt ?? null,
      stoppedAt: run.sampler?.stoppedAt ?? session.lastSampler?.stoppedAt ?? null,
      totalSamples: samples.length,
      inBracketCount: inBracketSamples.length,
      inFlightCount: inFlightSamples.length,
      bracketSpan,
      brackets,
    },
    staleView: run.staleView ?? null,
    lingeringHelpers,
    evidencePath,
    claimBoundary:
      "A fixture pass is not a Notepad or third-party-app qualification; this proves only the disposable two-window fixture scenario.",
  };
}

function formatCounter(entry, name) {
  if (!entry) return "not reached";
  const before = entry.baseline?.[name];
  const after = entry.after?.[name];
  return `${before} -> ${after} (delta ${entry.delta})`;
}

/** Human-readable summary printed beside the JSON path. */
export function evidenceMarkdown(record) {
  const fixture = (label) => {
    const value = record.fixtures?.[label];
    return value
      ? `${label} pid ${value.processId}, hwnd ${value.mainWindowHandle}, rect ${JSON.stringify(value.windowRect)}`
      : `${label} not established`;
  };
  const codes = record.negativeControlCodes;
  const lingering = record.lingeringHelpers;
  return [
    `## Concurrent-use native run ${record.runIndex}: ${record.result}`,
    "",
    `- First cause: ${record.firstCause ?? "none"}`,
    `- Product gap: ${record.productGap ? record.productGap.entry : "none"}`,
    `- Command: \`${record.command.exact}\``,
    `- Build identity: HEAD ${record.buildIdentity.head}, diff HEAD --binary sha256 ${record.buildIdentity.diffHeadBinarySha256}, untracked ${record.buildIdentity.untracked.length}`,
    `- Preserved-delta paths: ${record.deltaFingerprint.preserved.length}`,
    `- Fixtures: ${fixture("target")}; ${fixture("operator")}`,
    `- Foreground/cursor/clipboard samples: ${record.sampler.totalSamples} total, ${record.foreground.inBracketCount} in bracket, ${record.foreground.inFlightCount} in flight; foreground mismatches ${record.foreground.mismatchedSampleTimestamps.length}, pointer changes ${record.cursor.changedSampleTimestamps.length}, clipboard changes ${record.clipboard.changedSampleTimestamps.length}`,
    `- Counters: setText inputChangeCount ${formatCounter(record.counters.target.setText, "inputChangeCount")}; invoke buttonClickCount ${formatCounter(record.counters.target.invoke, "buttonClickCount")}`,
    `- Operator: text ${JSON.stringify(record.operator.before?.inputText)} -> ${JSON.stringify(record.operator.after?.inputText)}; inputChangeCount ${record.operator.before?.inputChangeCount} -> ${record.operator.after?.inputChangeCount}`,
    `- Negative-control codes: ${codes ? Object.entries(codes).map(([name, value]) => `${name}=${value ?? "not-reached"}`).join(", ") : "not reached"}`,
    `- Release: setText ${JSON.stringify(record.release.setText)}, invoke ${JSON.stringify(record.release.invoke)}, first reservation ${JSON.stringify(record.release.firstReservation)}, third reservation ${JSON.stringify(record.release.thirdReservation)}`,
    `- Stale-view control: ${record.staleView ? `code ${record.staleView.code}, delivery ${record.staleView.delivery}, firstCause ${record.staleView.firstCause ?? "none"}` : "not reached"}`,
    `- Lingering helpers: ${lingering.available ? (lingering.clean ? `none (baseline ${lingering.baseline.pids.length} pid(s), after ${lingering.after.pids.length} pid(s))` : `LINGERING ${lingering.lingering.join(",")}`) : "unavailable (cleanliness not claimed)"}`,
    `- Evidence JSON: ${record.evidencePath}`,
    `- Claim boundary: ${record.claimBoundary}`,
  ].join("\n");
}

// The helpers above are also runnable standalone for evidence capture. Run it
// from the repository root: captureBuildEvidence joins porcelain/git paths
// against the repository it is given, so a subdirectory cwd records every
// preserved path as `absent` instead of its worktree digest.
// APP_PILOT_BUILD_EVIDENCE_ONLY=1 node --experimental-strip-types -e "import('./agent/extensions/app-pilot/tests/concurrent-use-native.test.mjs').then(m => console.log(JSON.stringify(m.captureBuildEvidence(process.cwd()), null, 2)))"
if (process.env.APP_PILOT_BUILD_EVIDENCE_ONLY !== "1") {
  test("concurrent-use native topology and real-helper action drive on two fixture windows", { skip: skipReason, timeout: 300_000 }, async () => {
    const startedAt = Date.now();
    const configuredIndex = Number(process.env.APP_PILOT_RUN_INDEX);
    const runIndex = Number.isInteger(configuredIndex) ? configuredIndex : 1;
    const command = commandIdentity();
    const buildEvidence = captureBuildEvidence();
    // The runner captures one baseline before run 1 and forwards it, so every
    // run's lingering-helper check is against that same pre-run-1 list.
    let forwardedBaseline = null;
    try {
      forwardedBaseline = process.env.APP_PILOT_HELPER_PID_BASELINE
        ? JSON.parse(process.env.APP_PILOT_HELPER_PID_BASELINE)
        : null;
    } catch {
      forwardedBaseline = null;
    }
    const helperBaseline = forwardedBaseline?.available
      ? { ...forwardedBaseline, source: "pre-run-1" }
      : captureHelperProcesses();
    const run = {
      fixtures: null,
      topology: null,
      baseline: null,
      brackets: {},
      setText: null,
      invoke: null,
      negativeControls: null,
      sampler: null,
      targetAfter: null,
      operatorFinal: null,
      staleView: null,
    };
    let result = "inconclusive";
    let firstCause = null;
    // Hoisted so a topology failure (e.g. FOCUS) still retains the fixture
    // PIDs/handles/rects the run already observed in its evidence record.
    const topologyRecord = {};

    tempDirectories.push(mkdtempSync(path.join(os.tmpdir(), "app-pilot-concurrent-native-")));
    const evidenceDirectory = tempDirectories.at(-1);
    session.evidenceDirectory = evidenceDirectory;
    const evidencePath = path.join(evidenceDirectory, "p4-concurrent-use-run-evidence.json");
    try {
      // The pointer/foreground assertions require a desktop nobody is using; wait
      // (bounded) for stillness rather than measuring an active desktop.
      const idle = waitForIdleDesktop();
      console.log("[idle-gate]", JSON.stringify(idle));
      const target = spawnFixture();
      const operator = spawnFixture();
      await Promise.all([waitForPipeReady(target.client), waitForPipeReady(operator.client)]);
      const topology = await establishTopology(target, operator, topologyRecord);
      session.topology = topology;
      run.fixtures = topologyRecord;
      run.topology = {
        layout: topology.layout,
        workArea: topology.workArea,
        focus: topology.focus,
        intersectionArea: intersectionArea(topology.targetProbe.windowRect, topology.operatorProbe.windowRect),
      };
      run.baseline = topology.baseline;
      console.log("[topology]", JSON.stringify(topology, null, 2));

      // Row 5: the real packaged helper and reservation watchdog, filtered to
      // this run's target fixture only. No foreground helper may ever start.
      const helperPath = path.join(nativeRoot, "artifacts/win-x64/AppPilot.Helper.exe");
      const digest = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");
      const executableDigest = digest(helperPath);
      const nativeAssetManifestDigest = digest(path.join(path.dirname(helperPath), "app-pilot-native-assets.json"));
      const probe = async () => {
        assert.equal(target.child.exitCode, null);
        const records = await probeTargetIdentityOnWindows({ processId: target.child.pid });
        return records.filter((record) => record.processId === target.child.pid && record.executable.toLowerCase() === fixturePath.toLowerCase());
      };
      for (let i = 0; i < 5 && !(await probe()).some((record) => record.windows.length); i++) await delay(200);

      const root = tempDirectories.at(-1);
      const settingsPaths = { global: path.join(root, "agent/settings.json"), project: path.join(root, ".pi/settings.json") };
      for (const settingsPath of Object.values(settingsPaths)) mkdirSync(path.dirname(settingsPath), { recursive: true });
      writeFileSync(settingsPaths.global, JSON.stringify({ workflow: { appPilot: { version: 4, enabled: true, mode: "beta", approval: "session", beta: { sessionMinutes: 15, sessionActions: 40 } } } }));
      writeFileSync(settingsPaths.project, "{}");

      const watchdogDriver = createReservationWatchdogDriver({ executable: helperPath, root: path.join(root, "reservations") });
      const events = {}, tools = {}, sessionId = randomUUID();
      const ctx = {
        hasUI: true, cwd: root, model: { provider: "fixture", id: "text-only", input: ["text"] },
        sessionManager: { getSessionId: () => sessionId, getCwd: () => root, getBranchId: () => "a", getRuntimeEpoch: () => "1", getEntries: () => [] },
        ui: { confirm: async () => true, notify() {} },
      };
      const extension = createAppPilotExtensionForTest({
        settingsPaths, helperPath, executableDigest, nativeAssetManifestDigest,
        humanUI: { hasUI: true, confirm: async () => true },
        attachProbe: probe, targetProbe: probe,
        reservationDriver: watchdogDriver,
        spawnProcess() { assert.fail("No foreground helper should start"); },
      });
      extension({ registerTool(tool) { tools[tool.name] = tool; }, registerCommand() {}, on(name, callback) { events[name] = callback; }, appendEntry() {} });
      session.extensionEvents = events;
      session.extensionContext = ctx;
      session.watchdogDriver = watchdogDriver;

      const call = async (name, params) => {
        const result = await tools["app_pilot_" + name].execute(name, params, undefined, undefined, ctx);
        assert.equal(result.details.status, "ok", result.content[0].text);
        return result.details;
      };

      const selected = await call("select_target", { app: "fixture.app" });
      const observed = await call("observe", {});
      // The 10 ms sampler brackets both actions on the operator fixture: its UI
      // thread is idle (so a PROBE is never mistaken for a busy target) and PROBE
      // reports the desktop-wide foreground, cursor and clipboard state.
      const baseline = topology.baseline;
      const setTextBaseline = await target.client.request("PROBE");
      assert.equal(setTextBaseline.ok, true, `target setText baseline PROBE failed: ${JSON.stringify(setTextBaseline)}`);
      const sampler = startSampler(operator.client);
      assert.equal(sampler.intervalMs, 10, "SAMPLER_INTERVAL_NOT_10MS");

      const token = "AP-" + randomUUID();
      const setTextBracket = await bracketAction(sampler, () => call("input", { action: "setText", text: token, viewId: observed.viewId }));
      run.brackets.setText = {
        actionStart: setTextBracket.actionStart,
        actionEnd: setTextBracket.actionEnd,
        inFlightSentAt: setTextBracket.inFlight.sentAt,
      };
      const setText = setTextBracket.reply;
      const afterSetTextProbe = await target.client.request("PROBE");
      assert.equal(afterSetTextProbe.ok, true, `target PROBE after setText failed: ${JSON.stringify(afterSetTextProbe)}`);

      // setText: one verified receipt, exact final value, at least one TextChanged.
      assert.equal(setText.status, "ok", `SET_TEXT_NOT_OK: ${JSON.stringify(setText)}`);
      assert.equal(setText.verified, true, "SET_TEXT_NOT_VERIFIED: setText did not report a verified postcondition");
      assert.equal(setText.releaseVerified, true, "SET_TEXT_RELEASE_NOT_VERIFIED: the reservation release was not verified");
      assert.equal(setText.targetUsable, true, "SET_TEXT_TARGET_NOT_USABLE: the target was not usable after release");
      assert.equal(
        afterSetTextProbe.inputText,
        token,
        `SET_TEXT_FINAL_TEXT_MISMATCH: expected ${JSON.stringify(token)} but the target holds ${JSON.stringify(afterSetTextProbe.inputText)}`,
      );
      const setTextInputDelta = afterSetTextProbe.inputChangeCount - setTextBaseline.inputChangeCount;
      assert.ok(
        setTextInputDelta >= 1,
        `SET_TEXT_NO_INPUT_CHANGE: inputChangeCount ${setTextBaseline.inputChangeCount} -> ${afterSetTextProbe.inputChangeCount}`,
      );
      // A delta > 1 is recorded and investigated, never silently assumed to be 1:
      // WinForms raises TextChanged per text mutation, not per AppPilot action, so
      // exactly-once comes from one receipt plus the exact final value.
      const setTextDeltaInvestigation = setTextInputDelta > 1
        ? `inputChangeDelta ${setTextInputDelta} > 1: WinForms raises TextChanged per text mutation, not per action. Exactly once is evidenced by the single setText receipt (verified=${setText.verified}, length=${setText.length}, valueDigest=${setText.valueDigest}) plus the exact final value ${JSON.stringify(afterSetTextProbe.inputText)}; no second setText was issued.`
        : `inputChangeDelta ${setTextInputDelta}: one TextChanged observed.`;
      if (setTextInputDelta > 1) console.log("[investigation]", setTextDeltaInvestigation);
      run.setText = {
        token,
        viewId: observed.viewId,
        baseline: { inputChangeCount: setTextBaseline.inputChangeCount },
        after: { inputText: afterSetTextProbe.inputText, inputChangeCount: afterSetTextProbe.inputChangeCount },
        inputChangeDelta: setTextInputDelta,
        deltaInvestigation: setTextDeltaInvestigation,
        reply: actionEvidence(setText),
      };

      const afterSetText = await call("observe", {});
      const button = afterSetText.observation.nodes.find((node) => node.name === "Fixture button");
      assert.ok(button, "the fixture button must be present in the fresh observe");

      const invokeBaseline = await target.client.request("PROBE");
      assert.equal(invokeBaseline.ok, true, `target invoke baseline PROBE failed: ${JSON.stringify(invokeBaseline)}`);
      const invokeBracket = await bracketAction(sampler, () => call("input", { action: "invoke", nodeId: button.nodeRef, viewId: afterSetText.viewId }));
      run.brackets.invoke = {
        actionStart: invokeBracket.actionStart,
        actionEnd: invokeBracket.actionEnd,
        inFlightSentAt: invokeBracket.inFlight.sentAt,
      };
      const invoke = invokeBracket.reply;
      const afterInvokeProbe = await target.client.request("PROBE");
      assert.equal(afterInvokeProbe.ok, true, `target PROBE after invoke failed: ${JSON.stringify(afterInvokeProbe)}`);
      const samples = await sampler.stop();
      const operatorFinal = await operator.client.request("PROBE");
      assert.equal(operatorFinal.ok, true, `operator final PROBE failed: ${JSON.stringify(operatorFinal)}`);
      const inBracket = samples.filter(
        (sample) => sample.sentAt >= setTextBracket.actionStart && sample.sentAt <= invokeBracket.actionEnd,
      );
      const inFlight = inBracket.filter((sample) => sample.actionPending);
      run.sampler = {
        intervalMs: sampler.intervalMs,
        startedAt: sampler.startedAt,
        stoppedAt: sampler.stoppedAt,
        samples,
      };
      run.operatorFinal = summarizeProbe(operatorFinal);
      run.targetAfter = summarizeProbe(afterInvokeProbe);
      console.log("[sampler]", JSON.stringify({
        intervalMs: sampler.intervalMs,
        startedAt: sampler.startedAt,
        stoppedAt: sampler.stoppedAt,
        totalSamples: samples.length,
        inBracketCount: inBracket.length,
        inFlightCount: inFlight.length,
        actions: {
          setText: { actionStart: setTextBracket.actionStart, actionEnd: setTextBracket.actionEnd, inFlight: { sentAt: setTextBracket.inFlight.sentAt, receivedAt: setTextBracket.inFlight.receivedAt } },
          invoke: { actionStart: invokeBracket.actionStart, actionEnd: invokeBracket.actionEnd, inFlight: { sentAt: invokeBracket.inFlight.sentAt, receivedAt: invokeBracket.inFlight.receivedAt } },
        },
        inBracket: inBracket.map((sample) => ({ sentAt: sample.sentAt, receivedAt: sample.receivedAt, actionPending: sample.actionPending })),
      }, null, 2));

      // invoke: one verified receipt and exactly one Click on the target button.
      assert.equal(invoke.status, "ok", `INVOKE_NOT_OK: ${JSON.stringify(invoke)}`);
      assert.equal(invoke.verified, true, "INVOKE_NOT_VERIFIED: invoke did not report a verified postcondition");
      assert.equal(invoke.releaseVerified, true, "INVOKE_RELEASE_NOT_VERIFIED: the reservation release was not verified");
      assert.equal(invoke.targetUsable, true, "INVOKE_TARGET_NOT_USABLE: the target was not usable after release");
      const invokeClickDelta = afterInvokeProbe.buttonClickCount - invokeBaseline.buttonClickCount;
      assert.equal(
        invokeClickDelta,
        1,
        `INVOKE_CLICK_DELTA_NOT_ONE: buttonClickCount ${invokeBaseline.buttonClickCount} -> ${afterInvokeProbe.buttonClickCount}`,
      );
      run.invoke = {
        buttonNodeId: button.nodeRef,
        viewId: afterSetText.viewId,
        baseline: { buttonClickCount: invokeBaseline.buttonClickCount },
        after: { buttonClickCount: afterInvokeProbe.buttonClickCount },
        buttonClickDelta: invokeClickDelta,
        reply: actionEvidence(invoke),
      };

      // The operator window is untouched: same text, same change counter, same
      // pointer, and the clipboard is unchanged on an available signal.
      assert.equal(
        operatorFinal.inputText,
        baseline.operator.inputText,
        `OPERATOR_TEXT_CHANGED: ${JSON.stringify(baseline.operator.inputText)} -> ${JSON.stringify(operatorFinal.inputText)}`,
      );
      assert.equal(
        operatorFinal.inputChangeCount,
        baseline.operator.inputChangeCount,
        `OPERATOR_INPUT_CHANGE_COUNTER_CHANGED: ${baseline.operator.inputChangeCount} -> ${operatorFinal.inputChangeCount}`,
      );
      assert.deepEqual(
        pointerState(operatorFinal),
        baseline.pointer,
        `POINTER_CHANGED: ${JSON.stringify(baseline.pointer)} -> ${JSON.stringify(pointerState(operatorFinal))}`,
      );
      const clipboardAfter = clipboardState(operatorFinal);
      const sequenceComparable = baseline.clipboard.sequenceAvailable === true && clipboardAfter.sequenceAvailable === true;
      const hashComparable = baseline.clipboard.hashAvailable === true && clipboardAfter.hashAvailable === true;
      assert.ok(
        sequenceComparable || hashComparable,
        `CLIPBOARD_UNAVAILABLE: neither the clipboard sequence nor the clipboard hash was available before and after (before ${JSON.stringify(baseline.clipboard)}, after ${JSON.stringify(clipboardAfter)}); an unavailable signal is never recorded as unchanged`,
      );
      assert.ok(
        (sequenceComparable && clipboardAfter.sequence === baseline.clipboard.sequence)
          || (hashComparable && clipboardAfter.hash === baseline.clipboard.hash),
        `CLIPBOARD_CHANGED: no available signal is unchanged (before ${JSON.stringify(baseline.clipboard)}, after ${JSON.stringify(clipboardAfter)})`,
      );

      // Sampler: strictly one PROBE in flight, operators-only snapshots inside
      // the action bracket, and at least one snapshot SENT while pending.
      for (let index = 1; index < samples.length; index++) {
        assert.ok(
          samples[index].sentAt >= samples[index - 1].receivedAt,
          `SAMPLER_OVERLAPPED_PROBES: probe ${index} was sent at ${samples[index].sentAt} before probe ${index - 1} received its reply at ${samples[index - 1].receivedAt}`,
        );
      }
      const inBracketSamples = inBracket;
      assert.ok(
        inBracketSamples.length >= 1,
        `NO_SAMPLER_SNAPSHOTS: no PROBE was sent between ${setTextBracket.actionStart} and ${invokeBracket.actionEnd}`,
      );
      const inFlightSamples = inFlight;
      assert.ok(
        inFlightSamples.length >= 1,
        `INCONCLUSIVE_NO_IN_FLIGHT_SAMPLE: ${inBracket.length} in-bracket snapshot(s) but none was sent while an action promise was pending`,
      );
      for (const [label, bracket] of [["setText", setTextBracket], ["invoke", invokeBracket]]) {
        assert.equal(
          bracket.inFlight.actionPending,
          true,
          `INCONCLUSIVE_NO_IN_FLIGHT_SAMPLE: the forced ${label} probe was sent at ${bracket.inFlight.sentAt} with the action promise already settled`,
        );
      }
      for (const sample of inBracket) {
        assert.ok(!sample.error, `SAMPLER_PROBE_FAILED at ${sample.sentAt}: ${sample.error}`);
        assert.equal(sample.probe.ok, true, `SAMPLER_PROBE_NOT_OK at ${sample.sentAt}: ${JSON.stringify(sample.probe)}`);
        assert.equal(
          sample.probe.foregroundWindowHandle,
          topology.operatorProbe.mainWindowHandle,
          `OPERATOR_NOT_FOREGROUND at ${sample.sentAt}: foreground ${sample.probe.foregroundWindowHandle} is not the operator fixture ${topology.operatorProbe.mainWindowHandle} (actionPending=${sample.actionPending}; setText ${setTextBracket.actionStart}..${setTextBracket.actionEnd}; invoke ${invokeBracket.actionStart}..${invokeBracket.actionEnd})`,
        );
        assert.deepEqual(
          pointerState(sample.probe),
          baseline.pointer,
          `POINTER_CHANGED at ${sample.sentAt}: ${JSON.stringify(baseline.pointer)} -> ${JSON.stringify(pointerState(sample.probe))}`,
        );
        assert.deepEqual(
          clipboardState(sample.probe),
          baseline.clipboard,
          `CLIPBOARD_CHANGED at ${sample.sentAt}: ${JSON.stringify(baseline.clipboard)} -> ${JSON.stringify(clipboardState(sample.probe))}`,
        );
      }

      // Row 7: real-driver negative controls against a fresh, empty reservation
      // root. The driver is always closed and every returned code is recorded.
      const reservationsRoot = mkdtempSync(path.join(os.tmpdir(), "app-pilot-p4-reservations-"));
      tempDirectories.push(reservationsRoot);
      assert.deepEqual(readdirSync(reservationsRoot), [], "a fresh reservation root must start empty");
      const negativeDriver = createReservationWatchdogDriver({ executable: helperPath, root: reservationsRoot });
      const negativeControls = (run.negativeControls = {
        reservationRoot: {
          path: reservationsRoot,
          emptyBeforeUse: true,
          // Read, never prefilled: the root was just asserted empty above.
          lockFilesBeforeUse: readdirSync(reservationsRoot).filter((name) => name.endsWith(".lock")),
        },
      });
      try {
        assert.deepEqual(
          readdirSync(reservationsRoot).filter((name) => name.endsWith(".lock")),
          [],
          "a fresh reservation root must contain no owner lock file",
        );
        const targetForReservation = await target.client.request("PROBE");
        assert.equal(targetForReservation.ok, true, `target reservation PROBE failed: ${JSON.stringify(targetForReservation)}`);
        assert.equal(
          typeof targetForReservation.processStartUtcTicks,
          "string",
          "PROBE processStartUtcTicks must be the fixture's ticks string",
        );
        const pid = targetForReservation.processId;
        const ticks = targetForReservation.processStartUtcTicks;
        const hwnd = String(targetForReservation.mainWindowHandle);
        const targetRef = `fixture.app:${pid}:${ticks}:${hwnd}`;
        const environmentId = "env-p4-native";
        const TARGET = {
          targetRef, environmentId, appId: "fixture.app", processId: pid, processStartTime: ticks,
          windowHandle: hwnd, surfaces: ["window"],
        };
        const GRANT = {
          taskId: "task-p4", attemptId: "attempt-p4", generation: "gen-p4", routeRef: "route-p4-direct",
          method: "local-uia", routeMode: "background-uia", evidenceRevision: "rev-p4", environmentId, targetRef,
        };
        negativeControls.identity = { targetRef, environmentId, processId: pid, processStartTime: ticks, windowHandle: hwnd };

        const emergency = await negativeDriver.emergencyControlAvailable();
        negativeControls.emergencyControlAvailable = emergency;
        negativeControls.emergencyControlCode = emergency ? "EMERGENCY_CONTROL_AVAILABLE" : "EMERGENCY_CONTROL_UNAVAILABLE";
        assert.equal(
          emergency,
          true,
          "EMERGENCY_CONTROL_UNAVAILABLE: the fresh watchdog driver reports no emergency control; stopping",
        );

        const first = new TargetReservation({ driver: negativeDriver });
        const firstAcquire = await first.acquire(GRANT, TARGET);
        negativeControls.firstAcquire = { ok: firstAcquire.ok, code: firstAcquire.ok ? "RESERVATION_ACQUIRED" : firstAcquire.code };
        assert.equal(firstAcquire.ok, true, `FIRST_ACQUIRE_REFUSED: ${firstAcquire.ok ? "" : firstAcquire.code}`);

        // Same environmentId and targetRef, different task/attempt/generation:
        // the sha256(environmentId, targetRef) owner-key lock must refuse it.
        const conflicting = new TargetReservation({ driver: negativeDriver });
        const conflictingAcquire = await conflicting.acquire(
          { ...GRANT, taskId: "task-p4-conflict", attemptId: "attempt-p4-conflict", generation: "gen-p4-conflict" },
          TARGET,
        );
        negativeControls.conflictingAcquire = {
          ok: conflictingAcquire.ok,
          code: conflictingAcquire.ok ? "RESERVATION_ACQUIRED" : conflictingAcquire.code,
        };
        assert.equal(conflictingAcquire.ok, false, "a conflicting reservation on the same environmentId/targetRef must be refused");
        assert.equal(conflictingAcquire.code, "RESERVATION_BUSY", `RESERVATION_BUSY expected, got ${conflictingAcquire.code}`);

        // While held: the non-text F24 key is accepted by the operator fixture,
        // keyDownCount increases, its text is unchanged and it stays foreground.
        const keyBaseline = await operator.client.request("PROBE");
        assert.equal(keyBaseline.ok, true, `operator key baseline PROBE failed: ${JSON.stringify(keyBaseline)}`);
        assert.equal(
          keyBaseline.foregroundWindowHandle,
          topology.operatorProbe.mainWindowHandle,
          `OPERATOR_NOT_FOREGROUND before SEND-KEY: ${keyBaseline.foregroundWindowHandle}`,
        );
        const VK_F24 = 135; // 0x87
        const sendKey = await operator.client.request(`SEND-KEY ${VK_F24}`);
        const keyAfter = await operator.client.request("PROBE");
        assert.equal(keyAfter.ok, true, `operator key after PROBE failed: ${JSON.stringify(keyAfter)}`);
        negativeControls.sendKey = {
          vk: VK_F24,
          ok: sendKey.ok,
          // The fixture's own code wins when it sent one (e.g.
          // FOREGROUND_NOT_OPERATOR_FIXTURE); only a codeless reply is labelled.
          code: sendKey.code ?? (sendKey.ok ? "SEND_KEY_ACCEPTED" : "SEND_KEY_REFUSED"),
          keyDownCountBefore: keyBaseline.keyDownCount,
          keyDownCountAfter: keyAfter.keyDownCount,
          operatorInputTextBefore: keyBaseline.inputText,
          operatorInputTextAfter: keyAfter.inputText,
          foregroundWindowHandleAfter: keyAfter.foregroundWindowHandle,
          operatorWindowHandle: topology.operatorProbe.mainWindowHandle,
        };
        assert.equal(sendKey.ok, true, `SEND_KEY_FAILED: ${JSON.stringify(sendKey)}`);
        assert.ok(
          keyAfter.keyDownCount > keyBaseline.keyDownCount,
          `KEY_DOWN_COUNT_NOT_INCREASED: ${keyBaseline.keyDownCount} -> ${keyAfter.keyDownCount}`,
        );
        assert.equal(
          keyAfter.inputText,
          keyBaseline.inputText,
          `OPERATOR_TEXT_CHANGED: ${JSON.stringify(keyBaseline.inputText)} -> ${JSON.stringify(keyAfter.inputText)}`,
        );
        assert.equal(
          keyAfter.foregroundWindowHandle,
          topology.operatorProbe.mainWindowHandle,
          `OPERATOR_NOT_FOREGROUND after SEND-KEY: ${keyAfter.foregroundWindowHandle}`,
        );

        const firstRelease = await first.releaseAndVerify("release");
        negativeControls.firstRelease = firstRelease.ok
          ? { ok: true, targetUsable: firstRelease.value.targetUsable, heldInput: firstRelease.value.heldInput }
          : { ok: false, code: firstRelease.code, cleanup: firstRelease.cleanup ?? null };
        assert.equal(firstRelease.ok, true, `FIRST_RELEASE_FAILED: ${firstRelease.ok ? "" : `first cause ${firstRelease.code}`}`);
        assert.equal(firstRelease.value.targetUsable, true, "FIRST_RELEASE_TARGET_NOT_USABLE: a release without targetUsable:true is never a pass");

        const third = new TargetReservation({ driver: negativeDriver });
        const thirdAcquire = await third.acquire(GRANT, TARGET);
        negativeControls.thirdAcquire = { ok: thirdAcquire.ok, code: thirdAcquire.ok ? "RESERVATION_ACQUIRED" : thirdAcquire.code };
        assert.equal(thirdAcquire.ok, true, `THIRD_ACQUIRE_FAILED: ${thirdAcquire.ok ? "" : thirdAcquire.code}`);
        const thirdRelease = await third.releaseAndVerify("release");
        negativeControls.thirdRelease = thirdRelease.ok
          ? { ok: true, targetUsable: thirdRelease.value.targetUsable, heldInput: thirdRelease.value.heldInput }
          : { ok: false, code: thirdRelease.code, cleanup: thirdRelease.cleanup ?? null };
        assert.equal(thirdRelease.ok, true, `THIRD_RELEASE_FAILED: ${thirdRelease.ok ? "" : `first cause ${thirdRelease.code}`}`);
        assert.equal(thirdRelease.value.targetUsable, true, "THIRD_RELEASE_TARGET_NOT_USABLE");
      } finally {
        await negativeDriver.close();
      }
      console.log("[negative-controls]", JSON.stringify(negativeControls, null, 2));

      // Row 8: stale-view negative control. `afterSetText.viewId` was used by
      // the row-5 invoke; local semantic views are scene-bound rather than
      // deleted, and the helper's sceneRevision includes the button click count
      // (GuestWorker.cs), so reusing it must refuse before any dispatch. If more
      // than the 60 s view age passed, the same reuse refuses as expired. Both
      // documented refusals carry delivery "none". The baseline is taken here,
      // after row 7's non-mutating F24 key, so the counters cannot include that
      // key's (text-free) effect.
      const staleBaseline = {
        target: await target.client.request("PROBE"),
        operator: await operator.client.request("PROBE"),
      };
      assert.equal(staleBaseline.target.ok, true, `target stale-view baseline PROBE failed: ${JSON.stringify(staleBaseline.target)}`);
      assert.equal(staleBaseline.operator.ok, true, `operator stale-view baseline PROBE failed: ${JSON.stringify(staleBaseline.operator)}`);
      let staleReply = null;
      let staleCallError = null;
      try {
        staleReply = await tools["app_pilot_input"].execute(
          "input",
          { action: "invoke", nodeId: button.nodeRef, viewId: afterSetText.viewId },
          undefined,
          undefined,
          ctx,
        );
      } catch (error) {
        // A thrown call is still this control's bounded first cause, recorded on
        // the control itself instead of only in the outer run catch.
        staleCallError = String(error?.message ?? error);
      }
      const staleDetails = staleReply?.details ?? {};
      const staleAfter = {
        target: await target.client.request("PROBE"),
        operator: await operator.client.request("PROBE"),
      };
      assert.equal(staleAfter.target.ok, true, `target stale-view after PROBE failed: ${JSON.stringify(staleAfter.target)}`);
      assert.equal(staleAfter.operator.ok, true, `operator stale-view after PROBE failed: ${JSON.stringify(staleAfter.operator)}`);
      const staleView = {
        consumedViewId: afterSetText.viewId,
        baselineAfterF24Key: true,
        status: staleDetails.status ?? null,
        code: staleDetails.code ?? null,
        delivery: staleDetails.delivery ?? null,
        target: {
          inputTextBefore: staleBaseline.target.inputText,
          inputTextAfter: staleAfter.target.inputText,
          inputChangeCountBefore: staleBaseline.target.inputChangeCount,
          inputChangeCountAfter: staleAfter.target.inputChangeCount,
          buttonClickCountBefore: staleBaseline.target.buttonClickCount,
          buttonClickCountAfter: staleAfter.target.buttonClickCount,
        },
        operator: {
          inputTextBefore: staleBaseline.operator.inputText,
          inputTextAfter: staleAfter.operator.inputText,
        },
      };
      staleView.firstCause =
        staleCallError !== null
          ? `STALE_VIEW_CALL_THREW: ${staleCallError}`
          : staleView.delivery !== "none"
            ? `DELIVERY_NOT_NONE: ${JSON.stringify(staleView.delivery)}`
            : !STALE_VIEW_REFUSAL_CODES.includes(staleView.code)
              ? `STALE_CODE_UNEXPECTED: ${JSON.stringify(staleView.code)} (expected one of ${STALE_VIEW_REFUSAL_CODES.join(", ")})`
              : staleView.target.inputChangeCountAfter !== staleView.target.inputChangeCountBefore
                ? `TARGET_INPUT_CHANGE_COUNT_CHANGED: ${staleView.target.inputChangeCountBefore} -> ${staleView.target.inputChangeCountAfter}`
                : staleView.target.buttonClickCountAfter !== staleView.target.buttonClickCountBefore
                  ? `TARGET_BUTTON_CLICK_COUNT_CHANGED: ${staleView.target.buttonClickCountBefore} -> ${staleView.target.buttonClickCountAfter}`
                  : staleView.target.inputTextAfter !== staleView.target.inputTextBefore
                    ? `TARGET_TEXT_CHANGED: ${JSON.stringify(staleView.target.inputTextBefore)} -> ${JSON.stringify(staleView.target.inputTextAfter)}`
                    : staleView.operator.inputTextAfter !== staleView.operator.inputTextBefore
                      ? `OPERATOR_TEXT_CHANGED: ${JSON.stringify(staleView.operator.inputTextBefore)} -> ${JSON.stringify(staleView.operator.inputTextAfter)}`
                      : null;
      console.log("[stale-view]", JSON.stringify(staleView, null, 2));
      run.staleView = staleView;
      assert.equal(
        staleView.firstCause,
        null,
        `STALE_VIEW_NEGATIVE_CONTROL_FAILED: ${staleView.firstCause}`,
      );

      session.evidence = {
        status: { selectTarget: selected.status, observe: observed.status, setText: setText.status, invoke: invoke.status },
        viewIds: { firstObserve: observed.viewId, freshObserve: afterSetText.viewId },
        setText: {
          token,
          baseline: { inputChangeCount: setTextBaseline.inputChangeCount },
          after: { inputText: afterSetTextProbe.inputText, inputChangeCount: afterSetTextProbe.inputChangeCount },
          inputChangeDelta: setTextInputDelta,
          deltaInvestigation: setTextDeltaInvestigation,
          reply: actionEvidence(setText),
        },
        invoke: {
          buttonNodeId: button.nodeRef,
          baseline: { buttonClickCount: invokeBaseline.buttonClickCount },
          after: { buttonClickCount: afterInvokeProbe.buttonClickCount },
          buttonClickDelta: invokeClickDelta,
          reply: actionEvidence(invoke),
        },
        negativeControls,
        staleView,
        operator: {
          baseline: {
            inputText: baseline.operator.inputText,
            inputChangeCount: baseline.operator.inputChangeCount,
            pointer: baseline.pointer,
            clipboard: baseline.clipboard,
          },
          after: {
            inputText: operatorFinal.inputText,
            inputChangeCount: operatorFinal.inputChangeCount,
            pointer: pointerState(operatorFinal),
            clipboard: clipboardAfter,
          },
          clipboardSignals: {
            sequence: sequenceComparable ? "available" : "CLIPBOARD_UNAVAILABLE",
            hash: hashComparable ? "available" : "CLIPBOARD_UNAVAILABLE",
          },
        },
        sampler: {
          intervalMs: sampler.intervalMs,
          startedAt: sampler.startedAt,
          stoppedAt: sampler.stoppedAt,
          totalSamples: samples.length,
          inBracketCount: inBracket.length,
          inFlightCount: inFlight.length,
          actions: {
            setText: { actionStart: setTextBracket.actionStart, actionEnd: setTextBracket.actionEnd, inFlight: { sentAt: setTextBracket.inFlight.sentAt, receivedAt: setTextBracket.inFlight.receivedAt } },
            invoke: { actionStart: invokeBracket.actionStart, actionEnd: invokeBracket.actionEnd, inFlight: { sentAt: invokeBracket.inFlight.sentAt, receivedAt: invokeBracket.inFlight.receivedAt } },
          },
          inBracket: inBracket.map((sample) => ({ sentAt: sample.sentAt, receivedAt: sample.receivedAt, actionPending: sample.actionPending })),
        },
      };
      console.log("[scenario]", JSON.stringify(session.evidence, null, 2));
      result = "passed";
    } catch (error) {
      // The first thrown assertion is the bounded first cause; the record below
      // is still assembled and written from the run state collected so far.
      firstCause = String(error?.message ?? error);
      result = classifyRunFailure(error);
      throw error;
    } finally {
      try {
        await teardown();
      } finally {
        if (run.fixtures === null && Object.keys(topologyRecord).length > 0) run.fixtures = topologyRecord;
        const helperAfter = captureHelperProcesses();
        const record = assembleRunEvidence({
          runIndex,
          startedAt,
          finishedAt: Date.now(),
          result,
          firstCause,
          command,
          buildEvidence,
          run,
          helperBaseline,
          helperAfter,
          evidencePath,
        });
        writeFileSync(evidencePath, `${JSON.stringify(record, null, 2)}\n`);
        console.log(`[evidence-json] ${evidencePath}`);
        console.log(`[evidence-summary]\n${evidenceMarkdown(record)}`);
      }
    }
  });
}
