/**
 * Workflow Extension — bounded `git` runner.
 *
 * `spawnSync` without a timeout blocked the diff/baseline path forever on a
 * hung git. Every invocation is now bounded by a caller-supplied timeout and
 * its output is capped. A timeout is an `environment` problem (configuration),
 * never a repairable test failure.
 *
 * This module is standalone: it does not import the check executor, so the
 * multi-repo resolver can keep working after the check engine is removed.
 */

import { spawnSync } from "node:child_process";

export const DEFAULT_GIT_TIMEOUT_MS = 60_000;
export const MAX_GIT_OUTPUT_CHARS = 64_000;

export type GitFailureClass = "none" | "environment";

export interface BoundedGitResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  failureClass: GitFailureClass;
  truncated: boolean;
}

export interface BoundedGitOptions {
  timeoutMs?: number;
  maxOutputChars?: number;
  /** Optional stdin for batched read-only queries (e.g. `hash-object --stdin-paths`). */
  input?: string;
  /** Injected in tests; production uses `node:child_process.spawnSync`. */
  spawnSync?: typeof spawnSync;
  killSignal?: NodeJS.Signals;
  /**
   * Extra environment for this invocation only. It never mutates
   * `process.env`; the caller decides exactly which variables are added.
   * Recovery previews use it for `GIT_OPTIONAL_LOCKS=0`, and the scratch
   * candidate builder uses it for a temp `GIT_DIR`/`GIT_INDEX_FILE`.
   */
  env?: Readonly<Record<string, string | undefined>>;
}

/**
 * Environment variables that retarget a Git invocation. A recovery read must
 * refuse them instead of silently inspecting a different repository, index or
 * config, so the refusal happens before any `git` process starts.
 */
export const GIT_REDIRECT_ENV_KEYS: readonly string[] = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_COMMON_DIR",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_NAMESPACE",
  "GIT_PREFIX",
];

/**
 * Returns the first inherited variable that would redirect a recovery Git
 * read, or `undefined` when the environment is safe. `GIT_CONFIG_*` parameters
 * (`GIT_CONFIG_COUNT`, `GIT_CONFIG_KEY_*`, `GIT_CONFIG_VALUE_*`, and
 * `GIT_CONFIG_PARAMETERS`) inject configuration, which can also redirect
 * behavior, so they are refused for recovery reads.
 */
export function redirectingGitEnvKey(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string | undefined {
  for (const key of GIT_REDIRECT_ENV_KEYS) {
    if (env[key] !== undefined && env[key] !== "") return key;
  }
  if (env.GIT_CONFIG_PARAMETERS !== undefined && env.GIT_CONFIG_PARAMETERS !== "") {
    return "GIT_CONFIG_PARAMETERS";
  }
  if (env.GIT_CONFIG_COUNT !== undefined && env.GIT_CONFIG_COUNT !== "") {
    return "GIT_CONFIG_COUNT";
  }
  return undefined;
}

function boundOutput(
  output: unknown,
  max: number,
): { output: string; truncated: boolean } {
  const text = typeof output === "string" ? output : String(output ?? "");
  if (text.length <= max) return { output: text, truncated: false };
  return { output: text.slice(0, max), truncated: true };
}

export function runBoundedGitSync(
  args: readonly string[],
  cwd: string,
  options: BoundedGitOptions = {},
): BoundedGitResult {
  const timeoutMs = Math.max(1, options.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS);
  const max = options.maxOutputChars ?? MAX_GIT_OUTPUT_CHARS;
  const run = options.spawnSync ?? spawnSync;
  try {
    const result = run("git", args as string[], {
      cwd,
      encoding: "utf8",
      windowsHide: true,
      timeout: timeoutMs,
      killSignal: options.killSignal ?? "SIGKILL",
      ...(options.input === undefined ? {} : { input: options.input }),
      env: { ...process.env, ...(options.env ?? {}) },
    });
    const stdout = boundOutput(result.stdout, max);
    const stderr = boundOutput(result.stderr, max);
    const failureText = String(
      (result as { error?: { message?: string } }).error?.message ?? "",
    );
    const timedOut =
      (result as { error?: { code?: string } }).error?.code === "ETIMEDOUT" ||
      Boolean((result as { signal?: unknown }).signal) ||
      /timed? ?out/i.test(failureText);
    const truncated = stdout.truncated || stderr.truncated;
    if (timedOut) {
      return {
        ok: false,
        stdout: stdout.output,
        stderr: `${stderr.output}${stderr.output ? "\n" : ""}git ${args.join(" ")} timed out after ${timeoutMs}ms`,
        timedOut: true,
        failureClass: "environment",
        truncated,
      };
    }
    return {
      ok: result.status === 0,
      stdout: stdout.output,
      stderr: stderr.output || failureText,
      timedOut: false,
      failureClass: result.status === 0 ? "none" : "environment",
      truncated,
    };
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      stdout: "",
      stderr: boundOutput(message, max).output,
      timedOut: false,
      failureClass: "environment",
      truncated: message.length > max,
    };
  }
}
