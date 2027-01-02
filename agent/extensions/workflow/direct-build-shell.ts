/**
 * Workflow Extension — Direct Build shell-command matcher (pure, host-free).
 *
 * A verification obligation is recognized only through a deliberately narrow,
 * quote-aware command shape. This is NOT a full shell parser: an unsupported
 * shape is blocked/unmatched, never interpreted and never a pass.
 *
 * Accepted shape (bash/POSIX):
 *   [cd <same workspace root> &&]
 *   [allowed env assignments / env [-u VAR] / mktemp var &&]*
 *   <obligation argv, quotes preserved>
 *   [outside-workspace redirect]
 *
 * PowerShell is a separate command family and is only matched as a standalone
 * exact argv (no POSIX wrappers, redirects or environment prefixes).
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createHash } from "node:crypto";

export interface VerificationCommandLike {
  id: string;
  command: string;
  rowRefs?: string[];
}

export type ShellFamily = "bash" | "powershell";

export interface ShellMatchContext {
  cwd: string;
  /** Temp root override for tests; defaults to os.tmpdir(). */
  tmpdir?: string;
  /** Actual host shell family; defaults to bash/POSIX. */
  shell?: ShellFamily;
  /** Active row, when known, for resolving scoped duplicate obligations. */
  rowRef?: string;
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
  shell: ShellFamily;
}

export type ShellMatchFailureReason = "shape" | "wrong-cwd" | "ambiguous";

export interface ShellMatchFailure {
  matched: false;
  reason: ShellMatchFailureReason;
  detail: string;
  /** The obligation the command appeared to target, when identifiable. */
  obligation: VerificationCommandLike | null;
}

export type ShellMatchResult = ShellMatchSuccess | ShellMatchFailure;

const ALLOWED_ENV_KEYS = new Set([
  "PI_CODING_AGENT_DIR",
  "HOME",
  "USERPROFILE",
]);
const MKTEMP_SENTINEL = "__PI_MKTEMP_DIR__";
const MKTEMP_EXPR = "$(mktemp -d)";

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
  const resolved = canonicalPath(raw, cwd);
  if (raw === "/dev/null" || raw === "NUL" || raw === "nul") return true;
  // A workspace path is never disposable, even when the workspace itself
  // lives below the system temp directory (as CI fixtures do on POSIX).
  if (isInside(cwd, resolved)) return false;
  if (/^\/tmp(\/|$)/.test(raw)) return true;
  return isInside(tmpdir, resolved);
}

function isVariableRef(value: string, vars: Set<string>): boolean {
  const m = /^\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?$/.exec(value);
  return m ? vars.has(m[1]!) : false;
}

function envValueDisposable(
  value: string,
  vars: Set<string>,
  cwd: string,
  tmpdir: string,
): boolean {
  if (isVariableRef(value, vars)) return true;
  if (value === MKTEMP_SENTINEL) return true;
  return isTempPath(value, cwd, tmpdir);
}

interface Token {
  kind: "word" | "op" | "redirect";
  value: string;
  /** Quote kind used for the whole/leading word; useful to distinguish expansion. */
  quote?: "'" | '"' | null;
  /** True when the word came from an unquoted mktemp sentinel. */
  mktemp?: boolean;
  /** True when any part of the word was double-quoted (expansion-capable). */
  doubleQuoted?: boolean;
}

type TokenizeResult =
  | { ok: true; tokens: Token[] }
  | { ok: false; detail: string };

function tokenizeShell(input: string): TokenizeResult {
  const tokens: Token[] = [];
  let i = 0;
  const text = String(input ?? "");
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === " " || ch === "\t") {
      i += 1;
      continue;
    }
    if (ch === "\n" || ch === "\r") {
      return { ok: false, detail: "multi-line/heredoc shell syntax is unsupported" };
    }
    // Operators and redirects.
    const four = text.slice(i, i + 4);
    const two = text.slice(i, i + 2);
    if (four === "2>&1") {
      tokens.push({ kind: "redirect", value: "2>&1" });
      i += 4;
      continue;
    }
    if (two === "&&" || two === "||" || two === ">>" || two === "2>" || two === "&>" || two === "<<") {
      tokens.push({
        kind: two === "&&" || two === "||" ? "op" : "redirect",
        value: two,
      });
      i += 2;
      continue;
    }
    if (ch === ";" || ch === "|") {
      tokens.push({ kind: "op", value: ch });
      i += 1;
      continue;
    }
    if (ch === ">" || ch === "<") {
      tokens.push({ kind: "redirect", value: ch });
      i += 1;
      continue;
    }
    if (ch === "`") {
      return { ok: false, detail: "backtick command substitution is unsupported" };
    }

    // A word, possibly with quotes/escapes.
    let value = "";
    let quote: "'" | '"' | null = null;
    let doubleQuoted = false;
    let hadQuote = false;
    while (i < text.length) {
      const c = text[i]!;
      if (/[ \t\n\r]/.test(c)) break;
      if (c === ";" || c === "|" || c === ">" || c === "<" || c === "&") break;
      if (c === "'" || c === '"') {
        hadQuote = true;
        quote = c;
        if (c === '"') doubleQuoted = true;
        i += 1;
        let closed = false;
        while (i < text.length) {
          const q = text[i]!;
          if (q === c) {
            closed = true;
            i += 1;
            break;
          }
          if (c === '"' && q === "\\") {
            const next = text[i + 1];
            if (next === undefined) {
              return { ok: false, detail: "unterminated escape in quoted argument" };
            }
            value += next;
            i += 2;
            continue;
          }
          if (c === '"' && q === "`") {
            return { ok: false, detail: "backtick command substitution is unsupported" };
          }
          if (c === '"' && q === "$" && text[i + 1] === "(") {
            return { ok: false, detail: "command substitution is unsupported" };
          }
          value += q;
          i += 1;
        }
        if (!closed) {
          return { ok: false, detail: "unterminated quoted argument" };
        }
        continue;
      }
      if (c === "\\") {
        const next = text[i + 1];
        if (next === undefined) {
          return { ok: false, detail: "trailing escape is unsupported" };
        }
        value += next;
        i += 2;
        continue;
      }
      if (c === "`") {
        return { ok: false, detail: "backtick command substitution is unsupported" };
      }
      if (c === "$" && text[i + 1] === "(") {
        if (text.slice(i, i + MKTEMP_EXPR.length) === MKTEMP_EXPR) {
          value += MKTEMP_SENTINEL;
          i += MKTEMP_EXPR.length;
          continue;
        }
        return { ok: false, detail: "command substitution is unsupported" };
      }
      value += c;
      i += 1;
    }
    if (value.length === 0 && !hadQuote) {
      return { ok: false, detail: "empty shell token" };
    }
    tokens.push({
      kind: "word",
      value,
      ...(hadQuote ? { quote } : {}),
      ...(doubleQuoted ? { doubleQuoted: true } : {}),
      ...(value.includes(MKTEMP_SENTINEL) && !hadQuote ? { mktemp: true } : {}),
    });
  }
  return { ok: true, tokens };
}

function shapeFailure(
  obligation: VerificationCommandLike | null,
  detail: string,
): ShellMatchFailure {
  return { matched: false, reason: "shape", detail, obligation };
}

function expectedWords(
  command: string,
): { ok: true; words: string[] } | { ok: false; detail: string } {
  const tokenized = tokenizeShell(command);
  if (!tokenized.ok) return tokenized;
  if (tokenized.tokens.some((t) => t.kind !== "word")) {
    return { ok: false, detail: "obligation command is not a standalone command" };
  }
  return { ok: true, words: tokenized.tokens.map((t) => t.value) };
}

function wordsForTarget(tokens: Token[], start: number): string[] {
  const words: string[] = [];
  for (let i = start; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (token.kind !== "word") break;
    words.push(token.value);
  }
  return words;
}

function findTargetObligation(
  words: string[],
  obligations: VerificationCommandLike[],
): VerificationCommandLike | null {
  let best: { obligation: VerificationCommandLike; words: string[] } | null = null;
  for (const obligation of obligations) {
    const expected = expectedWords(obligation.command);
    if (!expected.ok) continue;
    if (words.length < expected.words.length) continue;
    let matches = true;
    for (let i = 0; i < expected.words.length; i += 1) {
      if (words[i] !== expected.words[i]) {
        matches = false;
        break;
      }
    }
    if (!matches) continue;
    if (!best || expected.words.length > best.words.length) {
      best = { obligation, words: expected.words };
    }
  }
  return best?.obligation ?? null;
}

function selectObligation(
  words: string[],
  obligations: VerificationCommandLike[],
  rowRef?: string,
): { ok: true; obligation: VerificationCommandLike } | { ok: false; ambiguous: boolean; detail: string; target: VerificationCommandLike | null } {
  const matching: { obligation: VerificationCommandLike; words: string[] }[] = [];
  for (const obligation of obligations) {
    const expected = expectedWords(obligation.command);
    if (!expected.ok) continue;
    if (expected.words.length !== words.length) continue;
    if (expected.words.every((word, index) => word === words[index])) {
      matching.push({ obligation, words: expected.words });
    }
  }
  const target = findTargetObligation(words, obligations);
  if (matching.length === 0) {
    return {
      ok: false,
      ambiguous: false,
      detail: "command is not an exact obligation argv",
      target,
    };
  }
  if (matching.length === 1) {
    return { ok: true, obligation: matching[0]!.obligation };
  }
  if (rowRef) {
    const rowSpecific = matching.filter(({ obligation }) =>
      Array.isArray(obligation.rowRefs) && obligation.rowRefs.includes(rowRef),
    );
    if (rowSpecific.length === 1) {
      return { ok: true, obligation: rowSpecific[0]!.obligation };
    }
    if (rowSpecific.length > 1) {
      return {
        ok: false,
        ambiguous: true,
        detail: "multiple row obligations share the same command argv",
        target,
      };
    }
    const planWide = matching.filter(
      ({ obligation }) => !obligation.rowRefs || obligation.rowRefs.length === 0,
    );
    if (planWide.length === 1) {
      return { ok: true, obligation: planWide[0]!.obligation };
    }
  }
  return {
    ok: false,
    ambiguous: true,
    detail: "multiple obligations share the same command argv; bind one with an active row or distinct commands",
    target,
  };
}

function parseOutsideRedirect(
  targets: string[],
  cwd: string,
  tmpdir: string,
): { ok: true; target: string } | { ok: false; detail: string } {
  if (targets.length === 0) return { ok: false, detail: "no redirect" };
  if (targets.length > 1) {
    return { ok: false, detail: "only one outside-workspace redirect target is supported" };
  }
  const target = targets[0]!;
  const resolved = canonicalPath(target, cwd);
  if (isInside(cwd, resolved)) {
    return { ok: false, detail: "a workspace redirect is not an accepted proof shape" };
  }
  if (!isTempPath(target, cwd, tmpdir)) {
    return { ok: false, detail: "only a temp/outside redirect is accepted" };
  }
  return { ok: true, target };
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
  const shell: ShellFamily = ctx.shell ?? "bash";
  const cwd = ctx.cwd;
  const tmpdir = ctx.tmpdir ?? os.tmpdir();
  const raw = String(command ?? "").trim();
  if (!raw) return shapeFailure(null, "empty command");

  const tokenized = tokenizeShell(raw);
  if (!tokenized.ok) {
    const rough = raw.split(/\s+/).slice(0, 8);
    return shapeFailure(findTargetObligation(rough, obligations), tokenized.detail);
  }
  const tokens = tokenized.tokens;
  if (tokens.length === 0) return shapeFailure(null, "empty command");

  if (shell === "powershell") {
    if (tokens.some((t) => t.kind !== "word")) {
      return shapeFailure(
        findTargetObligation(wordsForTarget(tokens, 0), obligations),
        "PowerShell wrappers/operators/redirects are not accepted as verification proof",
      );
    }
    const words = tokens.map((t) => t.value);
    if (words.some((word) => word.includes("$") || word.includes("`"))) {
      return shapeFailure(findTargetObligation(words, obligations), "PowerShell expansions are unsupported");
    }
    const selected = selectObligation(words, obligations, ctx.rowRef);
    if (!selected.ok) {
      return selected.ambiguous
        ? {
            matched: false,
            reason: "ambiguous",
            detail: selected.detail,
            obligation: selected.target,
          }
        : shapeFailure(selected.target, selected.detail);
    }
    return {
      matched: true,
      obligation: selected.obligation,
      disposableEnv: false,
      env: {},
      redirect: null,
      shell,
    };
  }

  let index = 0;
  // Optional `cd <dir> &&` prefix.
  if (tokens[index]?.kind === "word" && tokens[index]!.value === "cd") {
    const dirToken = tokens[index + 1];
    const andToken = tokens[index + 2];
    if (
      !dirToken ||
      dirToken.kind !== "word" ||
      !andToken ||
      andToken.kind !== "op" ||
      andToken.value !== "&&"
    ) {
      return shapeFailure(
        findTargetObligation(wordsForTarget(tokens, index), obligations),
        "cd prefix must be `cd <dir> &&`",
      );
    }
    const target = canonicalPath(dirToken.value, cwd);
    if (!samePath(target, cwd)) {
      return {
        matched: false,
        reason: "wrong-cwd",
        detail: `cd target ${dirToken.value} is not the workspace root`,
        obligation: findTargetObligation(wordsForTarget(tokens, index + 3), obligations),
      };
    }
    index += 3;
  }

  const env: Record<string, ShellEnvAssignment> = {};
  const mktempVars = new Set<string>();
  let envShapeError: string | null = null;
  for (let guard = 0; guard < 64; guard += 1) {
    const token = tokens[index];
    if (!token || token.kind !== "word") break;
    if (token.value === "env") {
      index += 1;
      let consumed = false;
      for (let envGuard = 0; envGuard < 32; envGuard += 1) {
        const next = tokens[index];
        if (!next || next.kind !== "word") break;
        if (next.value === "-u") {
          const nameToken = tokens[index + 1];
          if (!nameToken || nameToken.kind !== "word") {
            envShapeError = "env -u needs a variable name";
            break;
          }
          if (!ALLOWED_ENV_KEYS.has(nameToken.value)) {
            envShapeError = `environment override ${nameToken.value} is not allowed for verification`;
            break;
          }
          env[nameToken.value] = { value: null };
          index += 2;
          consumed = true;
          continue;
        }
        const eq = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(next.value);
        if (!eq) break;
        const key = eq[1]!;
        const value = eq[2]!;
        if (!ALLOWED_ENV_KEYS.has(key)) {
          envShapeError = `environment override ${key} is not allowed for verification`;
          break;
        }
        if (value === MKTEMP_SENTINEL && next.mktemp) {
          envShapeError = "mktemp assignment must be its own prefix ending with &&";
          break;
        }
        if (value.includes("$") && !isVariableRef(value, mktempVars)) {
          envShapeError = "only a prefix-declared mktemp variable may expand in env";
          break;
        }
        if (value === MKTEMP_SENTINEL) {
          // quoted/escaped sentinel is a literal value, not a temp directory
          env[key] = { value };
        } else {
          env[key] = { value };
        }
        index += 1;
        consumed = true;
      }
      if (envShapeError) break;
      if (!consumed) {
        envShapeError = "env wrapper without accepted assignments";
        break;
      }
      continue;
    }
    const assignment = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(token.value);
    if (assignment) {
      const key = assignment[1]!;
      const value = assignment[2]!;
      // A local mktemp variable is a shell setup variable, not an environment
      // override of the check; only the sentinel/assignment form is accepted.
      if (value === MKTEMP_SENTINEL && token.mktemp) {
        const andToken = tokens[index + 1];
        if (!andToken || andToken.kind !== "op" || andToken.value !== "&&") {
          envShapeError = "mktemp assignment must be followed by && and a command";
          break;
        }
        mktempVars.add(key);
        index += 2;
        continue;
      }
      if (!ALLOWED_ENV_KEYS.has(key)) {
        envShapeError = `environment override ${key} is not allowed for verification`;
        break;
      }
      if (value.includes("$") && !isVariableRef(value, mktempVars)) {
        envShapeError = "only a prefix-declared mktemp variable may expand in env";
        break;
      }
      env[key] = { value };
      index += 1;
      continue;
    }
    break;
  }
  if (envShapeError) {
    return shapeFailure(
      findTargetObligation(wordsForTarget(tokens, index), obligations),
      envShapeError,
    );
  }

  // Remaining tokens must be command words optionally followed by redirects.
  const commandWords: string[] = [];
  const redirectTargets: string[] = [];
  let sawRedirect = false;
  while (index < tokens.length) {
    const token = tokens[index]!;
    if (token.kind === "op") {
      return shapeFailure(
        findTargetObligation(commandWords, obligations),
        "compound, chained or piped commands mask the exit status",
      );
    }
    if (token.kind === "redirect") {
      if (token.value === "2>&1") {
        sawRedirect = true;
        index += 1;
        continue;
      }
      if (token.value === "<" || token.value === "<<") {
        return shapeFailure(
          findTargetObligation(commandWords, obligations),
          "input redirects/heredocs are unsupported",
        );
      }
      const target = tokens[index + 1];
      if (!target || target.kind !== "word") {
        return shapeFailure(
          findTargetObligation(commandWords, obligations),
          "redirect is missing its target",
        );
      }
      if (target.value.includes("$") || target.value.includes("`")) {
        return shapeFailure(
          findTargetObligation(commandWords, obligations),
          "redirect target expansion is unsupported",
        );
      }
      if (redirectTargets.length > 0) {
        return shapeFailure(
          findTargetObligation(commandWords, obligations),
          "multiple redirect targets are unsupported",
        );
      }
      redirectTargets.push(target.value);
      sawRedirect = true;
      index += 2;
      continue;
    }
    if (sawRedirect) {
      return shapeFailure(
        findTargetObligation(commandWords, obligations),
        "redirect must follow the complete obligation command",
      );
    }
    if (token.value.includes("$") || token.value.includes("`")) {
      return shapeFailure(
        findTargetObligation(commandWords, obligations),
        "shell expansions in the command are unsupported",
      );
    }
    commandWords.push(token.value);
    index += 1;
  }
  if (commandWords.length === 0) {
    return shapeFailure(null, "missing command after prefixes");
  }

  const selected = selectObligation(commandWords, obligations, ctx.rowRef);
  if (!selected.ok) {
    return selected.ambiguous
      ? {
          matched: false,
          reason: "ambiguous",
          detail: selected.detail,
          obligation: selected.target,
        }
      : shapeFailure(selected.target, selected.detail);
  }

  let redirect: string | null = null;
  if (redirectTargets.length > 0) {
    const parsedRedirect = parseOutsideRedirect(redirectTargets, cwd, tmpdir);
    if (!parsedRedirect.ok) {
      return shapeFailure(selected.obligation, parsedRedirect.detail);
    }
    redirect = parsedRedirect.target;
  }

  const agentDir = env.PI_CODING_AGENT_DIR;
  const home = env.HOME;
  const userProfile = env.USERPROFILE;
  let disposableEnv = false;
  if (agentDir !== undefined) {
    if (agentDir.value === null) {
      const homeAssigned = home !== undefined || userProfile !== undefined;
      const homeOk =
        home === undefined ||
        (home.value !== null && envValueDisposable(home.value, mktempVars, cwd, tmpdir));
      const profileOk =
        userProfile === undefined ||
        (userProfile.value !== null &&
          envValueDisposable(userProfile.value, mktempVars, cwd, tmpdir));
      disposableEnv = homeAssigned && homeOk && profileOk;
    } else {
      disposableEnv = envValueDisposable(agentDir.value, mktempVars, cwd, tmpdir);
    }
  }

  return {
    matched: true,
    obligation: selected.obligation,
    disposableEnv,
    env,
    redirect,
    shell,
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
  const re = /(?:^|\s)(?:\d?>|&>>?|>>?)\s*([^\s;&|]+)/g;
  let cleaned = command;
  let m: RegExpExecArray | null;
  while ((m = re.exec(command)) !== null) {
    const target = m[1];
    if (!target || target.startsWith("&")) continue;
    const resolved = canonicalPath(target, cwd);
    if (isInside(cwd, resolved)) workspaceWrites.push(path.relative(cwd, resolved));
  }
  cleaned = cleaned.replace(/\d?>&\d+/g, " ").replace(/&?>\s*\/dev\/null/g, " ");
  return { cleaned, workspaceWrites };
}

/**
 * Conservative mutation classification for shell-mediated changes.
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

  if (/[;|&`]|\$\(|<<|>>?/.test(cleaned)) {
    return { mayWriteWorkspace: true, workspaceWrites: [] };
  }

  const tokens = cleaned.split(/\s+/).filter(Boolean);
  let i = 0;
  while (i < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i]!)) i += 1;
  if (tokens[i] === "env") {
    i += 1;
    while (
      i < tokens.length &&
      (tokens[i]!.startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i]!))
    ) {
      i += 2;
    }
  }
  if (i >= tokens.length) return { mayWriteWorkspace: true, workspaceWrites: [] };
  const name = tokens[i]!;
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
  s = s.replace(/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?\b/g, "<time>");
  s = s.replace(/\b\d{2}:\d{2}:\d{2}(?:\.\d+)?\b/g, "<time>");
  s = s.replace(/\b\d+(?:\.\d+)?\s?(?:ms|s|seconds?|secs?)\b/gi, "<duration>");
  s = s.replace(/(?:[A-Za-z]:[\\/][^\s"'<>|]*?(?:Temp|tmp)[^\s"'<>|]*)/g, "<tmp>");
  s = s.replace(/(?:^|[\s"'(])(\/tmp\/[^\s"')]+)/g, (m, p1) => m.replace(p1, "<tmp>"));
  const bounded = s.length > 64_000 ? s.slice(0, 64_000) : s;
  return createHash("sha256").update(bounded).digest("hex");
}
