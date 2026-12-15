/**
 * Workflow Extension — Direct Build shell-command matcher (pure, host-free).
 *
 * A verification obligation is only recognized through a deliberately narrow
 * set of wrapper shapes. This is NOT a shell parser: an unsupported shape is
 * blocked/unmatched, never interpreted and never a pass.
 *
 * Accepted shape, in order:
 *   [cd <same workspace root> &&]
 *   [VAR=value | env [-u VAR] [VAR=value] | VAR=$(mktemp -d) &&]*
 *   <exact normalized obligation command>
 *   [outside-workspace redirect such as `> /tmp/x 2>&1` or `> /dev/null`]
 *
 * Anything else — pipes, `;`, `||`, a trailing `&&`, heredocs, any other
 * `$()`/backtick, quotes, a second obligation, a pre-`&&` command that is not
 * one of the allowed prefixes — is rejected by shape.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createHash } from "node:crypto";

export interface VerificationCommandLike {
  id: string;
  command: string;
}

export interface ShellMatchContext {
  cwd: string;
  /** Temp root override for tests; defaults to os.tmpdir(). */
  tmpdir?: string;
}

export interface ShellEnvAssignment {
  /** null means the variable is unset (`env -u VAR`). */
  value: string | null;
}

export interface ShellMatchSuccess {
  matched: true;
  obligation: VerificationCommandLike;
  /** True when the prefix establishes a disposable agent/home environment. */
  disposableEnv: boolean;
  env: Record<string, ShellEnvAssignment>;
  /** Outside-workspace redirect target, when the obligation carried one. */
  redirect: string | null;
}

export interface ShellMatchFailure {
  matched: false;
  reason: "shape" | "wrong-cwd";
  detail: string;
  /** The obligation the command appeared to target, when identifiable. */
  obligation: VerificationCommandLike | null;
}

export type ShellMatchResult = ShellMatchSuccess | ShellMatchFailure;

function realOrResolved(p: string): string {
  try {
    return fs.realpathSync.native(p);
  } catch (_e) {
    void _e;
    return path.resolve(p);
  }
}

function samePath(a: string, b: string): boolean {
  const na = realOrResolved(a);
  const nb = realOrResolved(b);
  if (process.platform === "win32") {
    return na.toLowerCase() === nb.toLowerCase();
  }
  return na === nb;
}

/** Convert an MSYS `/c/...` path to a Windows drive path on win32. */
export function shellPathToNative(token: string): string {
  const msys = /^\/([A-Za-z])\/(.*)$/.exec(token);
  if (msys && process.platform === "win32") {
    return `${msys[1].toUpperCase()}:\\${msys[2].replace(/\//g, "\\")}`;
  }
  return token;
}

function canonicalPath(p: string, cwd: string): string {
  const native = shellPathToNative(p);
  return path.resolve(cwd, native);
}

function isInside(parent: string, child: string): boolean {
  const rel = path.relative(realOrResolved(parent), realOrResolved(child));
  if (!rel) return true;
  if (rel.startsWith("..") || path.isAbsolute(rel)) return false;
  return true;
}

function isTempPath(value: string, cwd: string, tmpdir: string): boolean {
  if (!value) return false;
  const raw = value;
  if (/^\$\{?[A-Za-z_][A-Za-z0-9_]*\}?$/.test(raw)) return false; // variable
  if (/^\/tmp(\/|$)/.test(raw)) return true;
  if (raw === "/dev/null" || raw === "NUL" || raw === "nul") return true;
  const resolved = canonicalPath(raw, cwd);
  return isInside(tmpdir, resolved);
}

function isVariableRef(value: string, vars: Set<string>): boolean {
  const m = /^\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?$/.exec(value);
  return m ? vars.has(m[1]) : false;
}

function envValueDisposable(
  value: string,
  vars: Set<string>,
  cwd: string,
  tmpdir: string,
): boolean {
  if (isVariableRef(value, vars)) return true;
  return isTempPath(value, cwd, tmpdir);
}

function parseEnvPrefixes(
  input: string,
): {
  rest: string;
  env: Record<string, ShellEnvAssignment>;
  mktempVars: Set<string>;
  shapeError: string | null;
} {
  let rest = input;
  const env: Record<string, ShellEnvAssignment> = {};
  const mktempVars = new Set<string>();

  // A shell-quote or heredoc in the prefix is never part of the accepted shape.
  for (let guard = 0; guard < 64; guard += 1) {
    rest = rest.replace(/^\s+/, "");
    if (!rest) break;
    // `VAR=$(mktemp -d) && ...`
    const mktempMatch =
      /^([A-Za-z_][A-Za-z0-9_]*)=\$\(mktemp\s+-d\)\s+&&\s+([\s\S]+)$/.exec(rest);
    if (mktempMatch) {
      mktempVars.add(mktempMatch[1]);
      rest = mktempMatch[2];
      continue;
    }
    // `env [-u VAR] [VAR=value]... <command>`
    if (/^env(?:\s|$)/.test(rest)) {
      rest = rest.replace(/^env\s+/, "");
      let consumedAny = false;
      for (let envGuard = 0; envGuard < 32; envGuard += 1) {
        rest = rest.replace(/^\s+/, "");
        const unset = /^-u\s+([A-Za-z_][A-Za-z0-9_]*)(?:\s+|$)/.exec(rest);
        if (unset) {
          env[unset[1]] = { value: null };
          rest = rest.slice(unset[0].length);
          consumedAny = true;
          continue;
        }
        const assign = /^([A-Za-z_][A-Za-z0-9_]*)=(\S+)(?:\s+|$)/.exec(rest);
        if (assign) {
          env[assign[1]] = { value: assign[2] };
          rest = rest.slice(assign[0].length);
          consumedAny = true;
          continue;
        }
        break;
      }
      if (!consumedAny) {
        return {
          rest,
          env,
          mktempVars,
          shapeError: "env wrapper without assignments",
        };
      }
      continue;
    }
    // Plain `VAR=value <command>` prefix.
    const assign = /^([A-Za-z_][A-Za-z0-9_]*)=(\S+)\s+([\s\S]+)$/.exec(rest);
    if (assign) {
      env[assign[1]] = { value: assign[2] };
      rest = assign[3];
      continue;
    }
    break;
  }
  return { rest, env, mktempVars, shapeError: null };
}

function parseOutsideRedirect(
  suffix: string,
  cwd: string,
  tmpdir: string,
): { ok: true; target: string } | { ok: false } {
  const text = suffix.trim();
  if (!text) return { ok: false };
  // Accept a single redirect (optionally `2>&1`) to an outside-workspace path.
  const patterns = [
    /^>\s*(\S+)(?:\s+2>&1)?$/,
    /^(?:2>&1\s+)?>\s*(\S+)$/,
    /^2>\s*(\S+)$/,
    /^&>\s*(\S+)$/,
    /^>\s*(\S+)\s+2>&1$/,
  ];
  for (const re of patterns) {
    const m = re.exec(text);
    if (!m) continue;
    const target = m[1];
    if (/^&?\d*>/.test(target)) return { ok: false };
    const resolved = canonicalPath(target, cwd);
    if (isInside(cwd, resolved)) return { ok: false };
    if (!isTempPath(target, cwd, tmpdir)) return { ok: false };
    return { ok: true, target };
  }
  return { ok: false };
}

function shapeFailure(obligation: VerificationCommandLike | null, detail: string): ShellMatchFailure {
  return { matched: false, reason: "shape", detail, obligation };
}

function looksLikeObligation(rest: string, obligations: VerificationCommandLike[]): VerificationCommandLike | null {
  let best: VerificationCommandLike | null = null;
  for (const ob of obligations) {
    if (
      rest === ob.command ||
      rest.startsWith(`${ob.command} `)
    ) {
      if (!best || ob.command.length > best.command.length) best = ob;
    }
  }
  return best;
}

/**
 * Match a recorded shell command against the plan's normalized obligations.
 * Never evaluates shell syntax; unsupported shapes fail closed.
 */
export function matchVerificationCommand(
  command: string,
  obligations: VerificationCommandLike[],
  ctx: ShellMatchContext,
): ShellMatchResult {
  const cwd = ctx.cwd;
  const tmpdir = ctx.tmpdir ?? os.tmpdir();
  let rest = String(command ?? "").trim();
  if (!rest) return shapeFailure(null, "empty command");

  // Reject obvious shape violations early (quotes, heredocs, other $()).
  // `$(mktemp -d)` is handled explicitly below; every other `$(` is rejected.
  const withoutMktemp = rest.replace(/\$\(mktemp\s+-d\)/g, " __MKTEMP__ ");
  if (/[`"']/.test(withoutMktemp) || withoutMktemp.includes("$(") || withoutMktemp.includes("<<")) {
    return shapeFailure(looksLikeObligation(rest, obligations), "unsupported shell syntax");
  }

  // Optional `cd <dir> &&` prefix.
  const cdMatch = /^cd\s+(\S+)\s+&&\s+([\s\S]+)$/.exec(rest);
  if (cdMatch) {
    const target = canonicalPath(cdMatch[1], cwd);
    if (!samePath(target, cwd)) {
      return {
        matched: false,
        reason: "wrong-cwd",
        detail: `cd target ${cdMatch[1]} is not the workspace root`,
        obligation: looksLikeObligation(cdMatch[2], obligations),
      };
    }
    rest = cdMatch[2];
  } else if (/^cd(?:\s|$)/.test(rest)) {
    return shapeFailure(looksLikeObligation(rest, obligations), "cd prefix must be `cd <dir> &&`");
  }

  // Optional env assignments / env wrappers / mktemp setup.
  const parsed = parseEnvPrefixes(rest);
  if (parsed.shapeError) return shapeFailure(looksLikeObligation(rest, obligations), parsed.shapeError);
  rest = parsed.rest.trim();

  // A pipe, `;`, `||`, or a trailing `&&` anywhere is rejected by shape.
  if (/(?:^|[^&])\|(?:[^&]|$)|;|\|\||&&/.test(rest)) {
    return shapeFailure(looksLikeObligation(rest, obligations), "compound/piped command masks the exit status");
  }

  // The exact normalized obligation, optionally followed by an outside redirect.
  let obligation: VerificationCommandLike | null = null;
  let suffix = "";
  for (const candidate of obligations) {
    if (rest === candidate.command) {
      obligation = candidate;
      suffix = "";
      break;
    }
    if (rest.startsWith(candidate.command)) {
      const after = rest.slice(candidate.command.length);
      if (after.startsWith(" ")) {
        if (!obligation || candidate.command.length > obligation.command.length) {
          obligation = candidate;
          suffix = after;
        }
      }
    }
  }
  if (!obligation) {
    return shapeFailure(looksLikeObligation(rest, obligations), "command is not an exact obligation command");
  }

  let redirect: string | null = null;
  if (suffix.trim()) {
    const parsedRedirect = parseOutsideRedirect(suffix, cwd, tmpdir);
    if (!parsedRedirect.ok) {
      return shapeFailure(obligation, "only an outside-workspace redirect may follow the obligation");
    }
    redirect = parsedRedirect.target;
  }

  // Disposable environment assessment.
  const env = parsed.env;
  const vars = parsed.mktempVars;
  let disposableEnv = false;
  const agentDir = env.PI_CODING_AGENT_DIR;
  const home = env.HOME;
  const userProfile = env.USERPROFILE;
  if (agentDir !== undefined) {
    if (agentDir.value === null) {
      // `env -u PI_CODING_AGENT_DIR`: the home directories must be disposable.
      const homeAssigned = home !== undefined || userProfile !== undefined;
      const homeOk =
        home === undefined ||
        (home.value !== null && envValueDisposable(home.value, vars, cwd, tmpdir));
      const profileOk =
        userProfile === undefined ||
        (userProfile.value !== null &&
          envValueDisposable(userProfile.value, vars, cwd, tmpdir));
      disposableEnv = homeAssigned && homeOk && profileOk;
    } else {
      disposableEnv = envValueDisposable(agentDir.value, vars, cwd, tmpdir);
    }
  }

  return {
    matched: true,
    obligation,
    disposableEnv,
    env,
    redirect,
  };
}

export interface ShellMutationResult {
  /** Conservative: true when the command may mutate the workspace. */
  mayWriteWorkspace: boolean;
  /** Redirect targets inside the workspace, when identifiable. */
  workspaceWrites: string[];
}

const READ_ONLY_COMMANDS = new Set([
  "ls",
  "cat",
  "rg",
  "grep",
  "head",
  "tail",
  "pwd",
  "stat",
  "wc",
]);

const READ_ONLY_GIT_SUBCOMMANDS = new Set([
  "status",
  "diff",
  "log",
  "show",
  "rev-parse",
  "ls-files",
]);

function stripRedirectionTargets(
  command: string,
  cwd: string,
): { cleaned: string; workspaceWrites: string[] } {
  const workspaceWrites: string[] = [];
  // Find `>` / `>>` redirect targets (words after the operator).
  const re = /(?:^|\s)(?:\d?>|&>>?|>>?)\s*([^\s;&|]+)/g;
  let cleaned = command;
  let m: RegExpExecArray | null;
  while ((m = re.exec(command)) !== null) {
    const target = m[1];
    if (!target || target.startsWith("&")) continue;
    const resolved = canonicalPath(target, cwd);
    if (isInside(cwd, resolved)) workspaceWrites.push(path.relative(cwd, resolved));
  }
  // 2>&1 and &>/dev/null style duplicates don't target a path.
  cleaned = cleaned.replace(/\d?>&\d+/g, " ").replace(/&?>\s*\/dev\/null/g, " ");
  return { cleaned, workspaceWrites };
}

/**
 * Conservative mutation classification for shell-mediated workspace changes.
 * Anything not on the read-only allowlist is treated as potentially writing.
 */
export function classifyShellMutation(
  command: string,
  cwd: string,
): ShellMutationResult {
  const text = String(command ?? "").trim();
  if (!text) return { mayWriteWorkspace: false, workspaceWrites: [] };

  const { cleaned, workspaceWrites } = stripRedirectionTargets(text, cwd);
  if (workspaceWrites.length > 0) {
    return { mayWriteWorkspace: true, workspaceWrites };
  }

  // Shell metacharacters not covered above: conservative may-write.
  if (/[;|&`]|\$\(|<<|>>?/.test(cleaned)) {
    // `2>&1` was already normalized; remaining `>` is a redirect to a path.
    return { mayWriteWorkspace: true, workspaceWrites: [] };
  }

  const tokens = cleaned.split(/\s+/).filter(Boolean);
  // Skip leading VAR=value / env prefixes for the command name.
  let i = 0;
  while (i < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i])) i += 1;
  if (tokens[i] === "env") {
    i += 1;
    while (
      i < tokens.length &&
      (tokens[i].startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i]))
    ) {
      i += 2;
    }
  }
  if (i >= tokens.length) return { mayWriteWorkspace: true, workspaceWrites: [] };
  const name = tokens[i];
  const args = tokens.slice(i + 1);

  if (name === "echo" || name === "printf") {
    return { mayWriteWorkspace: false, workspaceWrites: [] };
  }
  if (name === "find") {
    if (args.some((a) => /^-delete$|^-exec(dir)?$|^-ok(dir)?$/.test(a))) {
      return { mayWriteWorkspace: true, workspaceWrites: [] };
    }
    return { mayWriteWorkspace: false, workspaceWrites: [] };
  }
  if (name === "sed") {
    const inPlace = args.some((a) => a === "-i" || a.startsWith("-i") || a.startsWith("-ni"));
    const quiet = args.some((a) => a === "-n" || /^-n/.test(a));
    if (inPlace || !quiet) return { mayWriteWorkspace: true, workspaceWrites: [] };
    return { mayWriteWorkspace: false, workspaceWrites: [] };
  }
  if (name === "git") {
    const sub = args.find((a) => !a.startsWith("-"));
    if (!sub) return { mayWriteWorkspace: true, workspaceWrites: [] };
    if (sub === "branch") {
      return args.includes("--show-current")
        ? { mayWriteWorkspace: false, workspaceWrites: [] }
        : { mayWriteWorkspace: true, workspaceWrites: [] };
    }
    return READ_ONLY_GIT_SUBCOMMANDS.has(sub)
      ? { mayWriteWorkspace: false, workspaceWrites: [] }
      : { mayWriteWorkspace: true, workspaceWrites: [] };
  }
  if (READ_ONLY_COMMANDS.has(name)) {
    return { mayWriteWorkspace: false, workspaceWrites: [] };
  }
  return { mayWriteWorkspace: true, workspaceWrites: [] };
}

/** Normalize volatile output tokens and return a bounded sha256 digest. */
export function normalizeCommandOutput(text: string): string {
  let s = String(text ?? "");
  s = s.replace(/\u001b\[[0-9;]*m/g, "");
  s = s.replace(/\r\n?/g, "\n");
  // Timestamps, durations, and temp-directory paths are volatile.
  s = s.replace(/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?\b/g, "<time>");
  s = s.replace(/\b\d{2}:\d{2}:\d{2}(?:\.\d+)?\b/g, "<time>");
  s = s.replace(/\b\d+(?:\.\d+)?\s?(?:ms|s|seconds?|secs?)\b/gi, "<duration>");
  s = s.replace(/(?:[A-Za-z]:[\\/][^\s"'<>|]*?(?:Temp|tmp)[^\s"'<>|]*)/g, "<tmp>");
  s = s.replace(/(?:^|[\s"'(])(\/tmp\/[^\s"')]+)/g, (m, p1) => m.replace(p1, "<tmp>"));
  const bounded = s.length > 64_000 ? s.slice(0, 64_000) : s;
  return createHash("sha256").update(bounded).digest("hex");
}
