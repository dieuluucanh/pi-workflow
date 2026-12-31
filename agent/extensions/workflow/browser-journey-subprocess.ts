/**
 * Separately authorized host effect for a pinned browser runner.
 *
 * No Director tool imports or registers this module. The runner is started with
 * argv only (never a shell), its exact bytes are pinned by sha256, and stdout is
 * a length-prefixed JSON protocol while stderr remains bounded diagnostic logs.
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

import {
  BrowserJourneyFrameDecoder,
  encodeBrowserJourneyFrame,
  validateBrowserJourneyRequest,
  BROWSER_JOURNEY_LIMITS,
  type BrowserJourneyRequest,
  type BrowserJourneyTransport,
} from "./browser-journey.ts";

export interface BrowserJourneyCleanupIncident {
  readonly reason: "unexpected-exit" | "deadline" | "dispose-timeout" | "protocol-error";
  readonly pid: number;
  readonly at: number;
  readonly resolved: false;
}

export interface PinnedBrowserJourneyRunnerOptions {
  /** Host-supplied runner bundle; no package installation is performed here. */
  runnerPath: string;
  /** Host-supplied exact package/runner version, for example 1.52.0. */
  runnerVersion: string;
  /** sha256 of the complete runner bundle entry point. */
  runnerSha256: string;
  /** Node executable or another explicitly authorized runner binary. */
  executable?: string;
  /** Argv only. Defaults to [runnerPath]. */
  args?: readonly string[];
  cwd?: string;
  /** Safe environment is supplied by the host; credentials are not inherited. */
  env?: Readonly<Record<string, string>>;
  timeoutMs?: number;
  spawnProcess?: typeof spawn;
  now?: () => number;
  /** Durable host sink may persist this incident across a host restart. */
  onCleanupIncident?: (incident: BrowserJourneyCleanupIncident) => void | Promise<void>;
  /** Optional bounded atomic ledger; existing unresolved entries are reloaded. */
  incidentFilePath?: string;
}

/** Bounded, atomic, host-owned persistence for unresolved cleanup incidents. */
export class BrowserJourneyCleanupIncidentLedger {
  #filePath: string;
  #incidents: BrowserJourneyCleanupIncident[];

  constructor(filePath: string) {
    this.#filePath = path.resolve(filePath);
    this.#incidents = this.#read();
  }

  get incidents(): readonly BrowserJourneyCleanupIncident[] {
    return this.#incidents.map((entry) => ({ ...entry }));
  }

  record(incident: BrowserJourneyCleanupIncident): void {
    if (this.#incidents.some((entry) => entry.pid === incident.pid && entry.reason === incident.reason)) return;
    this.#incidents.push({ ...incident });
    if (this.#incidents.length > 20) this.#incidents.shift();
    this.#write();
  }

  #read(): BrowserJourneyCleanupIncident[] {
    let raw: unknown;
    try {
      if (statSync(this.#filePath).size > 64 * 1024) throw new Error("ledger too large");
      raw = JSON.parse(readFileSync(this.#filePath, "utf8"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw new Error("cleanup incident ledger is unreadable");
    }
    if (!raw || typeof raw !== "object" || Array.isArray(raw) ||
        (raw as { version?: unknown }).version !== 1 || !Array.isArray((raw as { incidents?: unknown }).incidents)) {
      throw new Error("cleanup incident ledger is invalid");
    }
    const reasons = new Set(["unexpected-exit", "deadline", "dispose-timeout", "protocol-error"]);
    const incidents = (raw as { incidents: unknown[] }).incidents.map((entry) => {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw new Error("invalid cleanup incident");
      const value = entry as Record<string, unknown>;
      if (typeof value.reason !== "string" || !reasons.has(value.reason) ||
          !Number.isSafeInteger(value.pid) || (value.pid as number) < 1 ||
          !Number.isFinite(value.at) || value.resolved !== false) {
        throw new Error("invalid cleanup incident");
      }
      return {
        reason: value.reason as BrowserJourneyCleanupIncident["reason"],
        pid: value.pid as number,
        at: value.at as number,
        resolved: false as const,
      };
    });
    return incidents.slice(-20);
  }

  #write(): void {
    mkdirSync(path.dirname(this.#filePath), { recursive: true });
    const temporary = `${this.#filePath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
    try {
      writeFileSync(temporary, JSON.stringify({ version: 1, incidents: this.#incidents }, null, 2), { mode: 0o600 });
      renameSync(temporary, this.#filePath);
    } finally {
      rmSync(temporary, { force: true });
    }
  }
}

interface ActiveRequest {
  request: BrowserJourneyRequest;
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer: NodeJS.Timeout;
  settled: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function sha256(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

/** A single owned child process. It never attaches to an existing browser. */
export class PinnedBrowserJourneyRunner implements BrowserJourneyTransport {
  readonly runnerVersion: string;
  readonly runnerSha256: string;
  readonly cleanupIncidents: BrowserJourneyCleanupIncident[] = [];
  #proc: ChildProcessWithoutNullStreams;
  #decoder = new BrowserJourneyFrameDecoder();
  #active: ActiveRequest | undefined;
  #disposed = false;
  #exited = false;
  #stderr = "";
  #now: () => number;
  #timeoutMs: number;
  #onCleanupIncident: PinnedBrowserJourneyRunnerOptions["onCleanupIncident"];
  #ledger: BrowserJourneyCleanupIncidentLedger | undefined;

  private constructor(
    options: PinnedBrowserJourneyRunnerOptions,
    proc: ChildProcessWithoutNullStreams,
    ledger?: BrowserJourneyCleanupIncidentLedger,
  ) {
    this.runnerVersion = options.runnerVersion;
    this.runnerSha256 = options.runnerSha256;
    this.#proc = proc;
    this.#now = options.now ?? Date.now;
    this.#timeoutMs = options.timeoutMs ?? 5_000;
    this.#onCleanupIncident = options.onCleanupIncident;
    this.#ledger = ledger;
    if (ledger) this.cleanupIncidents.push(...ledger.incidents);
    proc.stdout.on("data", (chunk: Buffer) => this.#onStdout(chunk));
    proc.stderr.on("data", (chunk: Buffer) => {
      // Logs are never parsed as protocol and cannot grow without bound.
      this.#stderr = (this.#stderr + chunk.toString("utf8")).slice(-4_096);
    });
    proc.once("error", (error) => this.#failActive(error));
    proc.once("exit", () => {
      this.#exited = true;
      if (this.#active) this.#failActive(new Error("browser runner exited"));
      if (!this.#disposed) this.#recordIncident("unexpected-exit");
    });
  }

  static async start(options: PinnedBrowserJourneyRunnerOptions): Promise<PinnedBrowserJourneyRunner> {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(options.runnerVersion)) {
      throw new TypeError("runnerVersion must be a bounded pinned version");
    }
    if (!/^[a-f0-9]{64}$/i.test(options.runnerSha256)) {
      throw new TypeError("runnerSha256 must be a sha256 digest");
    }
    const runnerPath = path.resolve(options.runnerPath);
    let actualDigest: string;
    try {
      actualDigest = sha256(readFileSync(runnerPath));
    } catch {
      throw new Error("pinned browser runner is unreadable");
    }
    if (actualDigest.toLowerCase() !== options.runnerSha256.toLowerCase()) {
      throw new Error("pinned browser runner digest mismatch");
    }
    if (!Number.isSafeInteger(options.timeoutMs ?? 5_000) || (options.timeoutMs ?? 5_000) < 1 ||
        (options.timeoutMs ?? 5_000) > 60_000) {
      throw new TypeError("timeoutMs must be 1..60000");
    }
    const executable = options.executable ?? process.execPath;
    const args = options.args ?? [runnerPath];
    if (args.length === 0 || args.length > 32 || args.some((arg) => typeof arg !== "string" || arg.length > 4_096)) {
      throw new TypeError("runner argv is invalid");
    }
    // Validate/load the ledger before creating the owned child.
    const ledger = options.incidentFilePath
      ? new BrowserJourneyCleanupIncidentLedger(options.incidentFilePath)
      : undefined;
    const spawnProcess = options.spawnProcess ?? spawn;
    const proc = spawnProcess(executable, [...args], {
      cwd: options.cwd ?? path.dirname(runnerPath),
      env: {
        ...(options.env ?? { PATH: process.env.PATH ?? "", NODE_ENV: "test" }),
        BROWSER_RUNNER_VERSION: options.runnerVersion,
      },
      stdio: ["pipe", "pipe", "pipe"],
      shell: false,
      windowsHide: true,
    }) as ChildProcessWithoutNullStreams;
    return new PinnedBrowserJourneyRunner(options, proc, ledger);
  }

  get identity(): Readonly<{ pid: number | undefined; runnerVersion: string; runnerSha256: string }> {
    return { pid: this.#proc.pid, runnerVersion: this.runnerVersion, runnerSha256: this.runnerSha256 };
  }

  get diagnostics(): string { return this.#stderr; }

  #recordIncident(reason: BrowserJourneyCleanupIncident["reason"]): void {
    const pid = this.#proc.pid;
    if (pid === undefined || this.cleanupIncidents.some((entry) => entry.pid === pid && entry.reason === reason)) return;
    const incident: BrowserJourneyCleanupIncident = { reason, pid, at: this.#now(), resolved: false };
    this.cleanupIncidents.push(incident);
    if (this.cleanupIncidents.length > 20) this.cleanupIncidents.shift();
    try {
      this.#ledger?.record(incident);
    } catch {
      // The in-memory unresolved incident remains available to the host.
    }
    void Promise.resolve(this.#onCleanupIncident?.(incident)).catch(() => undefined);
  }

  #failActive(error: Error): void {
    const active = this.#active;
    if (!active || active.settled) return;
    active.settled = true;
    clearTimeout(active.timer);
    this.#active = undefined;
    active.reject(error);
  }

  #onStdout(chunk: Buffer): void {
    let frames: Buffer[];
    try {
      frames = this.#decoder.push(chunk);
    } catch (error) {
      this.#recordIncident("protocol-error");
      this.#failActive(error instanceof Error ? error : new Error("protocol error"));
      this.#proc.kill();
      return;
    }
    for (const frame of frames) {
      const active = this.#active;
      if (!active || active.settled) {
        this.#recordIncident("protocol-error");
        this.#proc.kill();
        return;
      }
      let raw: unknown;
      try {
        raw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(frame));
      } catch {
        this.#recordIncident("protocol-error");
        this.#failActive(new Error("invalid JSON response frame"));
        this.#proc.kill();
        return;
      }
      // Bind the actual child identity as well as the adapter's job envelope.
      if (active.request.operation === "prepare" && isRecord(raw) && raw.ok === true) {
        if (!isRecord(raw.value) || raw.value.pid !== this.#proc.pid ||
            raw.value.runnerVersion !== this.runnerVersion) {
          this.#recordIncident("protocol-error");
          this.#failActive(new Error("browser runner identity mismatch"));
          this.#proc.kill();
          return;
        }
      }
      active.settled = true;
      clearTimeout(active.timer);
      this.#active = undefined;
      active.resolve(raw);
    }
  }

  async request(request: BrowserJourneyRequest): Promise<unknown> {
    if (this.#disposed || this.#exited) throw new Error("browser runner is not running");
    if (this.#active) throw new Error("another browser runner request is active");
    const checked = validateBrowserJourneyRequest(request);
    if (!checked.ok) throw new Error(checked.error);
    let frame: Buffer;
    try {
      frame = encodeBrowserJourneyFrame(request);
    } catch (error) {
      throw error instanceof Error ? error : new Error("cannot encode browser request");
    }
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        const active = this.#active;
        if (!active || active.settled) return;
        active.settled = true;
        this.#active = undefined;
        this.#recordIncident("deadline");
        this.#proc.kill();
        reject(new Error("deadline_exceeded"));
      }, Math.max(1, Math.min(this.#timeoutMs, request.deadline - this.#now())));
      this.#active = { request, resolve, reject, timer, settled: false };
      try {
        this.#proc.stdin.write(frame, (error) => {
          if (error) this.#failActive(error);
        });
      } catch (error) {
        this.#failActive(error instanceof Error ? error : new Error("runner write failed"));
      }
    });
  }

  async dispose(): Promise<void> {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#failActive(new Error("browser runner disposed"));
    if (this.#exited || this.#proc.pid === undefined) return;
    const exited = new Promise<void>((resolve) => this.#proc.once("exit", () => resolve()));
    this.#proc.kill();
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), 2_000);
    });
    const result = await Promise.race([exited.then(() => "exited" as const), timeout]);
    if (timer) clearTimeout(timer);
    if (result === "timeout") {
      this.#recordIncident("dispose-timeout");
      this.#proc.kill("SIGKILL");
    }
  }
}

export async function startPinnedBrowserJourneyRunner(
  options: PinnedBrowserJourneyRunnerOptions,
): Promise<PinnedBrowserJourneyRunner> {
  return PinnedBrowserJourneyRunner.start(options);
}

export const BROWSER_RUNNER_LIMITS = BROWSER_JOURNEY_LIMITS;
