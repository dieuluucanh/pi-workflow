/**
 * Workflow Extension — role-based command permissions.
 *
 * One place decides what a role may execute. Its safe sed subset is parsed
 * without execution, and package runners/transparent launchers share the
 * wrapper resolver with path analysis. Arbitrary awk remains Builder-only.
 * Plan Mode (planner), Review Mode (reviewer) and explorer subagents
 * (explorer) share this policy; the Builder role — and a normal Pi session
 * with no workflow mode — is unrestricted.
 *
 * Command classes, weakest to strongest:
 *   read-only  inspection that never executes project code
 *   verify     read-only plus test/lint/typecheck runners (they execute code
 *              but do not modify tracked sources)
 *   full       unrestricted / unrecognised
 *
 * The module is deliberately dependency-free (no Pi / pi-tui imports) so it
 * stays loadable in plain Node tests, exactly like `utils.ts`.
 */

import {
  atCommandPosition,
  scanShell,
  splitSegments,
  tokenizeWords,
  wordsText,
  type ShellRedirect,
  type ShellWord,
} from "./shell-text.ts";
import type { ArgumentCompletion } from "./utils.ts";
import type { SessionRole } from "./session-lineage.ts";
import { parseSedInvocation } from "./shell-programs.ts";
import { resolveWrapper } from "./shell-wrappers.ts";

export type CommandClass = "read-only" | "verify" | "full";

export type WorkflowRole =
  | "planner"
  | "reviewer"
  | "explorer"
  | "orchestrator"
  | "builder"
  | "director";

export interface RolePolicy {
  role: WorkflowRole;
  /** Highest command class the role may run. */
  commandClass: CommandClass;
  /** May the role use edit/write? (Plan Mode keeps its .pi/plans/ exception.) */
  canWrite: boolean;
  /** Human-readable summary used in refusal messages. */
  description: string;
}

/** Env var that carries a workflow role into a spawned `pi` subagent process. */
export const WORKFLOW_ROLE_ENV = "PI_WORKFLOW_ROLE";

const WORKFLOW_ROLES: readonly WorkflowRole[] = [
  "planner",
  "reviewer",
  "explorer",
  "orchestrator",
  "builder",
  "director",
];

export const ROLE_POLICIES: Record<WorkflowRole, RolePolicy> = {
  planner: {
    role: "planner",
    commandClass: "verify",
    canWrite: false,
    description: "read-only plus test/lint/typecheck commands",
  },
  reviewer: {
    role: "reviewer",
    commandClass: "verify",
    canWrite: false,
    description: "read-only plus test/lint/typecheck commands",
  },
  explorer: {
    role: "explorer",
    commandClass: "read-only",
    canWrite: false,
    description: "read-only commands only",
  },
  /**
   * The Orchestrator parent has the same authority as the Builder. Delegation
   * to a managed Build child is a prompt convention, not a permission cage:
   * the parent may inspect, edit, verify and dispatch. Keeping a distinct
   * identity lets refusal copy name the orchestration mission instead of
   * claiming the session is in Plan mode.
   */
  orchestrator: {
    role: "orchestrator",
    commandClass: "full",
    canWrite: true,
    description: "unrestricted (Build-equivalent; delegation is a convention)",
  },
  director: {
    role: "director",
    commandClass: "read-only",
    canWrite: false,
    description: "bounded inspection and host-managed coordination only",
  },
  builder: {
    role: "builder",
    commandClass: "full",
    canWrite: true,
    description: "unrestricted",
  },
};

// ── Role helpers ─────────────────────────────────────────────────────

/** Case/space-tolerant role parser; undefined for anything unknown. */
export function normalizeRole(value: unknown): WorkflowRole | undefined {
  if (typeof value !== "string") return undefined;
  const v = value.trim().toLowerCase();
  return (WORKFLOW_ROLES as readonly string[]).includes(v)
    ? (v as WorkflowRole)
    : undefined;
}

export function isWorkflowRole(value: unknown): value is WorkflowRole {
  return normalizeRole(value) !== undefined;
}

export function policyForRole(role: WorkflowRole): RolePolicy {
  return ROLE_POLICIES[role] ?? ROLE_POLICIES.explorer;
}

/**
 * Resolve the role a session/tool call should be gated as.
 *
 * Env wins (a spawned subagent carries `PI_WORKFLOW_ROLE`), then the workflow
 * mode: plan → planner, build → builder. No mode and no env → undefined, i.e.
 * a normal Pi session with no extra gating.
 *
 * Call this lazily per tool call, not at extension load: `workflowMode` is
 * `null` while the extension body is evaluated and changes on Tab/mode switch.
 */
export function resolveSessionRole(input?: {
  envRole?: unknown;
  workflowMode?: string | null;
  /**
   * The validated in-process child role. The child's marker is authoritative:
   * an inherited `PI_WORKFLOW_ROLE` from a spawned subagent must never narrow
   * (or widen) the child the parent authorized.
   */
  childRole?: SessionRole;
}): WorkflowRole | undefined {
  if (input?.childRole !== undefined) return input.childRole;
  const fromEnv = normalizeRole(input?.envRole);
  if (fromEnv) return fromEnv;
  if (input?.workflowMode === "plan") return "planner";
  // Orchestrator is its own parent/verification identity. It has the same
  // read-only command class as Plan, but it must never be described as Plan:
  // its remedy is delegation, not `/build`.
  if (input?.workflowMode === "orchestrator") return "orchestrator";
  if (input?.workflowMode === "director") return "director";
  if (input?.workflowMode === "build") return "builder";
  return undefined;
}

/** Env for a spawned subagent: carries the role into the child `pi` process. */
export function subagentEnv(
  baseEnv: NodeJS.ProcessEnv,
  role: WorkflowRole | undefined,
): NodeJS.ProcessEnv {
  if (!role) return { ...baseEnv };
  return { ...baseEnv, [WORKFLOW_ROLE_ENV]: role };
}

// ── Command tables ───────────────────────────────────────────────────

/** Read-only executables (first word); anything needing context is special-cased. */
const READ_ONLY_EXECUTABLES = new Set<string>([
  "cat",
  "head",
  "tail",
  "less",
  "more",
  "bat",
  "tac",
  "nl",
  "rev",
  "fold",
  "fmt",
  "column",
  "cut",
  "tr",
  "wc",
  "uniq",
  "diff",
  "cmp",
  "comm",
  "join",
  "paste",
  "grep",
  "ag",
  "ack",
  "fd",
  "ls",
  "pwd",
  "tree",
  "eza",
  "du",
  "df",
  "stat",
  "file",
  "realpath",
  "basename",
  "dirname",
  "readlink",
  "which",
  "whereis",
  "type",
  "echo",
  "printf",
  "seq",
  "test",
  "[",
  "uname",
  "whoami",
  "id",
  "groups",
  "hostname",
  "date",
  "cal",
  "uptime",
  "ps",
  "top",
  "htop",
  "free",
  "md5sum",
  "sha1sum",
  "sha256sum",
  "sha512sum",
  "xxd",
  "hexdump",
  "strings",
  "cksum",
  "journalctl",
  "base64",
  "man",
  "ss",
  "netstat",
  "lsof",
]);

/** Bare interpreters are never allowed for restricted roles (fail closed). */
const INTERPRETER_EXECUTABLES = new Set<string>([
  "sh",
  "bash",
  "dash",
  "zsh",
  "fish",
  "ksh",
  "csh",
  "tcsh",
  "pwsh",
  "powershell",
  "cmd",
  "cscript",
  "wscript",
  "perl",
  "ruby",
]);

/** Test runners that may be told to rewrite snapshots with `-u`/`-w`. */
const TEST_RUNNERS = new Set<string>([
  "vitest",
  "jest",
  "mocha",
  "ava",
  "pytest",
]);

const NPM_READ_ONLY_SUBCOMMANDS = new Set<string>([
  "list",
  "ls",
  "view",
  "info",
  "show",
  "search",
  "outdated",
  "audit",
  "why",
  "explain",
  "doctor",
  "ping",
  "fund",
  "repo",
  "bugs",
  "root",
  "prefix",
]);

const YARN_READ_ONLY_SUBCOMMANDS = new Set<string>([
  "list",
  "info",
  "why",
  "audit",
  "versions",
  "outdated",
]);

const PNPM_READ_ONLY_SUBCOMMANDS = new Set<string>([
  "list",
  "ls",
  "why",
  "outdated",
  "audit",
]);

const GIT_READ_ONLY_SUBCOMMANDS = new Set<string>([
  "status",
  "log",
  "diff",
  "show",
  "blame",
  "shortlog",
  "rev-parse",
  "rev-list",
  "describe",
  "for-each-ref",
  "reflog",
  "cat-file",
  "merge-base",
  "check-ignore",
  "check-attr",
  "count-objects",
  "name-rev",
  "whatchanged",
  "show-branch",
  "verify-commit",
  "verify-tag",
  "grep",
  "help",
  "version",
  "ls-files",
  "ls-tree",
  "ls-remote",
  "var",
  "show-ref",
  "check-ref-format",
  "diff-tree",
]);

const GIT_BRANCH_BLOCKED_FLAGS = new Set<string>([
  "-d",
  "-D",
  "-m",
  "-M",
  "-c",
  "-C",
  "-u",
  "--delete",
  "--move",
  "--copy",
  "--edit-description",
  "--set-upstream-to",
  "--unset-upstream",
]);

const GIT_REMOTE_MUTATIONS = new Set<string>([
  "add",
  "remove",
  "rm",
  "set-url",
  "set-branches",
  "set-head",
  "rename",
  "prune",
  "update",
]);

const GIT_CONFIG_READ_FLAGS = new Set<string>([
  "--get",
  "--get-all",
  "--get-regexp",
  "--get-urlmatch",
  "--list",
  "-l",
]);

const GIT_CONFIG_WRITE_FLAGS = new Set<string>([
  "--add",
  "--unset",
  "--unset-all",
  "--replace-all",
  "--edit",
  "-e",
  "--rename-section",
  "--remove-section",
]);

const DOCKER_READ_ONLY_SUBCOMMANDS = new Set<string>([
  "ps",
  "images",
  "inspect",
  "logs",
  "version",
  "info",
  "history",
  "port",
  "diff",
]);

const SYSTEMCTL_READ_ONLY_SUBCOMMANDS = new Set<string>([
  "status",
  "show",
  "list-units",
  "list-unit-files",
  "is-active",
  "is-enabled",
  "is-failed",
  "cat",
  "help",
]);

const ALLOWED_SCRIPT_RE =
  /^(test|test[:._-].*|lint|lint[:._-].*|typecheck|type-check|tsc|check|check[:._-].*|format:check|format-check)$/i;

const BLOCKED_SCRIPT_SUFFIX_RE = /[:._-](fix|write)([:._-]|$)/i;

// ── Dangerous syntax / patterns ──────────────────────────────────────

/**
 * Hard denylist, matched in COMMAND POSITION against a segment's argv (see
 * `destructiveHit`): a keyword inside an argument of a read-only command is
 * data, not a command. Every binary that executes its arguments is class
 * `full`, so the anywhere-pass still covers `env rm`, `bash -c`, `xargs`.
 *
 * The git entries are deliberately narrowed so the read-only forms the
 * allowlist exposes are actually reachable: `git tag -l` / `--list`,
 * `git stash list|show`, and `git config --get*|--list` must NOT match here.
 */
const DESTRUCTIVE_PATTERNS: RegExp[] = [
  /\brm\b/i,
  /\brmdir\b/i,
  /\bmv\b/i,
  /\bcp\b/i,
  /\bmkdir\b/i,
  /\btouch\b/i,
  /\bchmod\b/i,
  /\bchown\b/i,
  /\bchgrp\b/i,
  /\bln\b/i,
  /\btee\b/i,
  /\btruncate\b/i,
  /\bdd\b/i,
  /\bshred\b/i,
  /\bnpm\s+(install|uninstall|update|ci|link|publish|init|create|dedupe|prune|rebuild|pack)\b/i,
  /\byarn\s+(add|remove|install|publish|init|create|upgrade|dedupe|prune)\b/i,
  /\bpnpm\s+(add|remove|install|publish|init|create|upgrade|dedupe|prune)\b/i,
  /\bbun\s+(add|remove|install|publish|init|create|upgrade|link)\b/i,
  /\bpip[23]?\s+(install|uninstall|download|wheel)\b/i,
  /\bapt(-get)?\s+(install|remove|purge|update|upgrade)\b/i,
  /\bbrew\s+(install|uninstall|upgrade|reinstall)\b/i,
  /\bgit\s+(add|commit|push|pull|fetch|merge|rebase|reset|checkout|switch|restore|clean|gc|prune|cherry-pick|revert|init|clone|apply|am|update-ref|update-index|symbolic-ref|filter-branch|replace)\b/i,
  /\bgit\s+branch\s+(-[dDmMcC]|--delete|--move|--copy)\b/i,
  /\bgit\s+stash(?!\s+(?:list|show)\b)(?:\s|$)/i,
  /\bgit\s+tag\s+(?!--list\b|-l\b)\S+/i,
  /\bgit\s+remote\s+(add|remove|rm|set-url|set-branches|set-head|rename|prune|update)\b/i,
  /\bgit\s+worktree\s+(add|remove|prune|move|lock|unlock|repair)\b/i,
  /\bgit\s+reflog\s+(expire|delete)\b/i,
  /\bgit\s+submodule\s+(add|update|deinit|set-url|sync|absorbgitdirs)\b/i,
  /\bgit\s+notes\s+(add|remove|copy|append|edit|prune)\b/i,
  /\bsudo\b/i,
  /\bsu\b/i,
  /\bkill\b/i,
  /\bpkill\b/i,
  /\bkillall\b/i,
  /\breboot\b/i,
  /\bshutdown\b/i,
  /\bsystemctl\s+(start|stop|restart|enable|disable|mask|unmask|reload)\b/i,
  /\bservice\s+\S+\s+(start|stop|restart)/i,
  /\b(vim?|nano|emacs|code|subl)\b/i,
  /\bfind\b[^|;&]*\s-(delete|exec|execdir|ok|okdir|fprint\w*|fls)\b/i,
  /\bawk\b[^|;&]*\bsystem\s*\(/i,
  /(^|\s)(sh|bash|dash|zsh|fish|ksh|csh|tcsh|pwsh|powershell|cmd|cscript|wscript|perl|ruby)(\.exe)?(\s|$)/i,
];

/**
 * Writing/formatting flags that must never reach a verify-class command.
 *
 * Exported for the write policy's command classification (edit-policy.ts):
 * a verify-class command that carries one of these still rewrites files
 * (`eslint --fix`), so the write gate must treat it as a write.
 */
export const DENIED_FLAG_RE =
  /(^|\s)(--fix|--fix-dry-run|--write|--update|--update-snapshots?|--updateSnapshot|--test-update-snapshots|--watch|--watchAll|--inspect|--inspect-brk|--in-place|--output)(\s|$|=)/i;

/**
 * Snapshot/update and watch flags. Applied to bare test runners and to
 * test-shaped package-manager invocations (`npm test -- -u`,
 * `node --test --test-update-snapshots`, `go test -update`), which is where a
 * verify-class command can still rewrite tracked files.
 */
const TEST_UPDATE_FLAG_RE =
  /(^|\s)(-u|-w|-update|--update|--test-update-snapshots)(\s|$)/;

/** Flags that take an arbitrary output path — never allowed for verify tools. */
const ARBITRARY_OUTPUT_FLAG_RE =
  /(^|\s)(--output-file|--outputFile|--output-dir)(\s|$|=)/;

/** pytest flags that write to a chosen path or clear caches. */
const PYTEST_OUTPUT_FLAG_RE =
  /(^|\s)(--junit-xml|--junitxml|--cache-clear)(\s|$|=)/;

/** `go test`/`go vet` flags that execute a program or write a chosen path. */
const GO_EXEC_FLAG_RE =
  /(^|\s)(-exec|--exec|-vettool|-o|-coverprofile|-cpuprofile|-memprofile|-blockprofile|-mutexprofile|-trace)(\s|$|=)/;

/** mypy/ruff flags that install packages or rewrite sources. */
const MYPY_DENY_FLAG_RE = /(^|\s)--install-types(\s|$|=)/;
const RUFF_NOQA_FLAG_RE = /(^|\s)--add-noqa(\s|$|=)/;

const SORT_OUTPUT_RE = /(^|\s)-o(\s|=|$)/;
const IN_PLACE_RE = /(^|\s)(-i|--in-place)(\s|$)/;
const RG_PRE_RE = /(^|\s)--pre(=|\s)/;
const FIND_DENIED_FLAG_RE =
  /(^|\s)-(delete|exec|execdir|ok|okdir|fprint\w*|fls)(\s|$)/;
const CURL_WRITE_RE =
  /(^|\s)(-o|-O|--output|--output-dir|--remote-name|--remote-header-name|-d|--data[^\s]*|-F|--form[^\s]*|--json|-T|--upload-file)(\s|=|$)/;
const CURL_METHOD_RE =
  /(^|\s)(-X\s*|--request[=\s]+)(POST|PUT|DELETE|PATCH|CONNECT)\b/i;

// ── Token helpers ────────────────────────────────────────────────────

function wordsOf(segment: string): string[] {
  return segment.match(/"[^"]*"|'[^']*'|\S+/g) ?? [];
}

function wordAt(segment: string, index: number): string | undefined {
  return wordsOf(segment)[index];
}

function unquote(token: string): string {
  return token.trim().replace(/^["']|["']$/g, "");
}

/** Normalise an executable token: drop dirs, quotes, and a trailing .exe/.cmd. */
function normalizeBinary(token: string): string {
  let t = unquote(token);
  const slash = Math.max(t.lastIndexOf("/"), t.lastIndexOf("\\"));
  if (slash >= 0) t = t.slice(slash + 1);
  t = t.toLowerCase();
  for (const ext of [".exe", ".cmd", ".bat", ".ps1"]) {
    if (t.endsWith(ext)) {
      t = t.slice(0, -ext.length);
      break;
    }
  }
  return t;
}

function firstWord(segment: string): string {
  return normalizeBinary(wordAt(segment, 0) ?? "");
}

/** Token-exact flag test (also matches `--flag=value`); no dynamic RegExp. */
function containsFlag(segment: string, flag: string): boolean {
  return wordsOf(segment).some(
    (w) => w === flag || w.startsWith(`${flag}=`),
  );
}

function isAllowedScript(rawScript: string | undefined): boolean {
  const script = unquote(String(rawScript ?? ""));
  if (!script) return false;
  if (!ALLOWED_SCRIPT_RE.test(script)) return false;
  if (BLOCKED_SCRIPT_SUFFIX_RE.test(script)) return false;
  return true;
}

/**
 * True when a tool is being told where to write (`eslint -o out`, jest's
 * `--outputFile=x`). Deliberately not global: `grep -o` / `rg -o` mean
 * "only matching" and are read-only flags.
 */
function hasArbitraryOutputFlag(segment: string): boolean {
  if (ARBITRARY_OUTPUT_FLAG_RE.test(segment)) return true;
  return wordsOf(segment).some(
    (w) => w === "-o" || (w.startsWith("-o") && w.length > 2 && !w.startsWith("--")),
  );
}

/**
 * The script argument of `npm run …` / `yarn run …` (index 2 onward), skipping
 * flags and stopping at a `--` separator. `undefined` means no script was
 * named, which is the read-only "list scripts" form.
 */
function packageScriptArg(segment: string): string | undefined {
  const words = wordsOf(segment).slice(2);
  const sep = words.indexOf("--");
  const candidates = sep >= 0 ? words.slice(0, sep) : words;
  return candidates.find((w) => !w.startsWith("-"));
}

// ── Shell syntax scanner ─────────────────────────────────────────────

/**
 * A redirection whose target is the null device: an optional fd or `&`,
 * followed by `>` / `>>` and exactly `/dev/null`. Discarding output is not a
 * file write, so these are subtracted before the file-redirect check. The
 * lookahead keeps the match to a complete token — `/dev/null.txt`,
 * `/dev/nullx` and `/dev/null/../f` are real files and must not be scrubbed.
 */
const NULL_DEVICE_REDIRECT_RE =
  /(^|[\s;&|()])(?:[12]|&)?>>?\s*\/dev\/null(?=$|[\s;&|)])/g;

/**
 * Strip harmless redirection tokens from a command: fd duplications
 * (`2>&1` / `1>&2`) and null-device targets (`> /dev/null`). Neither writes
 * a file the user can see, so both are removed before the command is
 * classified by its first word — otherwise `2>/dev/null ls` would look like
 * an unknown binary and be treated as a write.
 *
 * Exported for the write policy's command classification (edit-policy.ts).
 */
export function stripHarmlessRedirects(command: unknown): string {
  const raw = typeof command === "string" ? command : "";
  return raw
    .replace(/\d*>&\d+/g, " ")
    .replace(NULL_DEVICE_REDIRECT_RE, "$1");
}

/**
 * Why a command's syntax cannot be classified (`null` = the syntax is fine).
 * Mirrors the order the gate has always used, so a refusal can name the first
 * failing construct instead of only saying "blocked".
 *
 * Two views, because the shell treats the two classes of construct
 * differently (`shell-text.ts`):
 *  - OPERATORS (`&`, `>`, `>>`, `<<`, `<(`/`>(`) are operators only OUTSIDE
 *    quotes, so they are read from the `structural` view. `rg 'a > b' f`
 *    writes nothing and `rg '<<' f` reads nothing.
 *  - EXPANSIONS (`$(…)`, backticks, `${…}`) happen OUTSIDE single quotes but
 *    DO happen inside double quotes, so they are read from the `expandable`
 *    view. `rg '$(id)' f` is a literal search; `rg "$(id)" f` executes.
 *
 * The harmless-redirect exemptions (`2>&1`, `1>&2`, `> /dev/null`) are
 * applied to the structural view BEFORE the tests, exactly as before: they
 * are real redirects, they just write nothing the user can see.
 */
export function forbiddenSyntaxReason(command: unknown): string | null {
  const raw = typeof command === "string" ? command : "";
  if (!raw) return null;
  const scan = scanShell(raw);
  // `2>&1` / `1>&2` are fd duplications, not file writes; `/dev/null` targets
  // are a bit bucket, not a file. Masked (quoted) text is already non-
  // structural, so a quoted `2>&1` needs no exemption.
  const structural = stripHarmlessRedirects(scan.structural);
  if (structural.replace(/&&/g, " ").includes("&"))
    return "a background `&` (only `&&` chains are allowed)";
  if (scan.expandable.includes("$(")) return "command substitution `$(...)`";
  if (scan.expandable.includes("`")) return "backtick command substitution";
  if (scan.expandable.includes("${")) return "parameter expansion `${...}`";
  if (structural.includes("<(") || structural.includes(">("))
    return "process substitution `<(...)` / `>(...)`";
  if (structural.includes("<<")) return "a heredoc `<<`";
  if (/(^|[^<&])>(?!>|&)/.test(structural))
    return "a file redirect (`>` / `>>`); only `/dev/null` and `2>&1` are allowed";
  return null;
}

/**
 * Reject syntax a prefix allowlist cannot reason about: command substitution,
 * process substitution, heredocs, background `&` and file redirection.
 * Redirections to `/dev/null` and fd duplications (`2>&1` / `1>&2`) are
 * allowed: neither writes a file the user can see.
 */
export function hasForbiddenSyntax(command: string): boolean {
  return forbiddenSyntaxReason(command) !== null;
}

/**
 * Split a compound command on top-level `|`, `;`, `&&`, `||` and newlines.
 * Quote-aware: `grep -E 'a|b' f` stays one segment.
 *
 * Delegates to `shell-text.ts` so the policy layer has ONE definition of a
 * segment boundary. `splitSegments` reproduces this function's original
 * behaviour exactly (including its escape-before-quote ordering); only the
 * implementation moved.
 */
export function splitCommandSegments(command: string): string[] {
  return splitSegments(command);
}

// ── Classification ───────────────────────────────────────────────────

/** Classify one already-split segment. Unknown input → `full` (fail closed). */
export function commandClassOf(segment: string): CommandClass {
  return classifyWords(tokenizeWords(segment).words, segment, 0);
}

/**
 * Classify a segment whose argv words are already tokenised.
 *
 * The dispatch reads `words[0]` — the command name AFTER quote removal and
 * with redirects excluded, so `2>/dev/null ls` classifies as `ls` instead of
 * as an unknown binary. The branch helpers keep taking the segment text: they
 * inspect flags and script names, and rewriting all of them would mix this
 * change with an unrelated refactor. `commandClassOf(string)` stays the
 * public entry point (D6).
 */
function classifyWords(
  words: readonly ShellWord[],
  segment: string,
  depth: number,
): CommandClass {
  const s = String(segment ?? "").trim();
  if (!s) return "full";
  const first = normalizeBinary(words[0]?.value ?? "") || firstWord(s);
  if (!first) return "full";
  const wrapper = resolveWrapper(words, s, depth);
  if (wrapper?.kind === "refused") return "full";
  if (wrapper?.kind === "read-only") return "read-only";
  if (wrapper?.kind === "inner")
    return classifyWords(wrapper.words, wrapper.text, depth + 1);
  if (INTERPRETER_EXECUTABLES.has(first)) return "full";

  if (first === "cd") {
    const args = wordsOf(s).slice(1);
    return args.length <= 1 && !args.some((a) => a.startsWith("-"))
      ? "read-only"
      : "full";
  }
  if (first === "npm" || first === "yarn" || first === "pnpm" || first === "bun")
    return classifyPackageManager(first, s);
  if (first === "git") return classifyGit(s);
  if (first === "docker") return classifyDocker(s);
  if (first === "systemctl") return classifySystemctl(s);
  if (first === "journalctl") return "read-only";
  if (first === "find")
    return FIND_DENIED_FLAG_RE.test(s) ? "full" : "read-only";
  if (first === "env") return "full";
  if (first === "printenv") return "read-only";
  if (first === "node") return classifyNode(s);
  if (first === "python" || first === "python3" || first === "py")
    return classifyPython(s);
  if (first === "pip" || first === "pip3") return classifyPip(s);
  if (first === "go") return classifyGo(s);
  if (first === "cargo") return classifyCargo(s);
  if (first === "rustc")
    return containsFlag(s, "--version") || containsFlag(s, "-V")
      ? "read-only"
      : "full";
  if (first === "tsc") return containsFlag(s, "--noEmit") ? "verify" : "full";
  if (first === "prettier")
    return containsFlag(s, "--check") ? "verify" : "full";
  if (first === "black")
    return containsFlag(s, "--check") || containsFlag(s, "--diff")
      ? "verify"
      : "full";
  if (first === "gofmt")
    return containsFlag(s, "-l") || containsFlag(s, "-d") ? "verify" : "full";
  if (first === "ruff")
    return wordAt(s, 1)?.toLowerCase() === "check" &&
      !RUFF_NOQA_FLAG_RE.test(s)
      ? "verify"
      : "full";
  if (first === "eslint")
    return hasArbitraryOutputFlag(s) ? "full" : "verify";
  if (TEST_RUNNERS.has(first)) {
    if (TEST_UPDATE_FLAG_RE.test(s) || ARBITRARY_OUTPUT_FLAG_RE.test(s))
      return "full";
    if (first === "pytest" && PYTEST_OUTPUT_FLAG_RE.test(s)) return "full";
    return "verify";
  }
  if (first === "mypy") return MYPY_DENY_FLAG_RE.test(s) ? "full" : "verify";
  if (first === "flake8") return "verify";
  if (first === "sort") return SORT_OUTPUT_RE.test(s) ? "full" : "read-only";
  if (first === "jq" || first === "yq")
    return IN_PLACE_RE.test(s) ? "full" : "read-only";
  if (first === "rg") return RG_PRE_RE.test(s) ? "full" : "read-only";
  if (first === "wget")
    return wordAt(s, 1) === "-O" && wordAt(s, 2) === "-" ? "read-only" : "full";
  // `sed` is read-only only for the parsed print/select subset; arbitrary
  // programs, options, in-place edits and script files fail closed. `awk`
  // remains Builder-only because its program can execute commands or write.
  if (first === "sed")
    return parseSedInvocation(words.slice(1).map((word) => word.value)).readOnly
      ? "read-only"
      : "full";
  if (first === "awk") return "full";
  if (first === "curl")
    return CURL_WRITE_RE.test(s) || CURL_METHOD_RE.test(s)
      ? "full"
      : "read-only";
  if (READ_ONLY_EXECUTABLES.has(first)) return "read-only";
  return "full";
}

function classifyPackageManager(bin: string, s: string): CommandClass {
  const sub = wordAt(s, 1)?.toLowerCase();
  if (!sub) return "full";
  const script = packageScriptArg(s);
  // `npm test -- -u` and `npm run test -- -u` forward the snapshot-update flag
  // to the runner; the bare runner would be refused, so refuse the wrapper too.
  const testShaped =
    sub === "test" || (sub === "run" && isAllowedScript(script));
  if (testShaped && TEST_UPDATE_FLAG_RE.test(s)) return "full";
  if (sub === "test") return "verify";
  if (sub === "run") {
    if (isAllowedScript(script)) return "verify";
    // `npm run` with no script argument lists the scripts — a read.
    if (script === undefined) return "read-only";
  }
  if (
    sub === "config" &&
    ["get", "list"].includes(wordAt(s, 2)?.toLowerCase() ?? "")
  )
    return "read-only";
  if (bin === "npm") {
    if (sub === "pkg" && wordAt(s, 2)?.toLowerCase() === "get")
      return "read-only";
    return NPM_READ_ONLY_SUBCOMMANDS.has(sub) ? "read-only" : "full";
  }
  if (bin === "yarn")
    return YARN_READ_ONLY_SUBCOMMANDS.has(sub) ? "read-only" : "full";
  if (bin === "pnpm") {
    if (
      sub === "licenses" &&
      wordAt(s, 2)?.toLowerCase() === "list"
    )
      return "read-only";
    return PNPM_READ_ONLY_SUBCOMMANDS.has(sub) ? "read-only" : "full";
  }
  // bun
  if (sub === "pm" && wordAt(s, 2)?.toLowerCase() === "ls")
    return "read-only";
  return "full";
}

function classifyGit(s: string): CommandClass {
  const words = wordsOf(s);
  let i = 1;
  while (i < words.length) {
    const w = words[i];
    if (w === "-C") {
      i += 2;
      continue;
    }
    // `-c <key>=<value>` sets config for one invocation, and config values can
    // select programs git executes (core.fsmonitor, core.pager,
    // credential.helper, diff.external). Restricted roles must not reach it.
    if (w === "-c") return "full";
    if (
      w === "--no-pager" ||
      w === "--no-optional-locks" ||
      w === "--literal-pathspecs"
    ) {
      i += 1;
      continue;
    }
    break;
  }
  const sub = (words[i] ?? "").toLowerCase();
  if (!sub) return "full";
  const rest = words.slice(i + 1);

  if (sub === "branch") {
    const blocked = rest.some(
      (w) =>
        GIT_BRANCH_BLOCKED_FLAGS.has(w) ||
        w.startsWith("--set-upstream-to="),
    );
    return blocked ? "full" : "read-only";
  }
  if (sub === "remote")
    return rest.some((w) => GIT_REMOTE_MUTATIONS.has(w.toLowerCase()))
      ? "full"
      : "read-only";
  if (sub === "config") {
    const flags = rest.filter((w) => w.startsWith("-"));
    const hasRead = flags.some(
      (f) =>
        GIT_CONFIG_READ_FLAGS.has(f) ||
        f.startsWith("--get=") ||
        f.startsWith("--get-regexp="),
    );
    const hasWrite = flags.some((f) => GIT_CONFIG_WRITE_FLAGS.has(f));
    return hasRead && !hasWrite ? "read-only" : "full";
  }
  if (sub === "tag")
    return rest.length === 0 ||
      rest.some((w) => w === "-l" || w === "--list")
      ? "read-only"
      : "full";
  if (sub === "stash") {
    const a = (rest[0] ?? "").toLowerCase();
    return a === "list" || a === "show" ? "read-only" : "full";
  }
  if (sub === "worktree") {
    const a = (rest[0] ?? "").toLowerCase();
    return a === "list" ? "read-only" : "full";
  }
  return GIT_READ_ONLY_SUBCOMMANDS.has(sub) ? "read-only" : "full";
}

// ── Commit-policy classification ─────────────────────────────────

/** Git subcommands the commit policy gates (`workflow.commitPolicy`). */
export type CommitPolicyHit = "add" | "commit" | "push" | "merge";

const COMMIT_POLICY_SUBCOMMANDS: ReadonlySet<string> = new Set([
  "add",
  "commit",
  "push",
]);

/**
 * A `git merge` that provably does not commit: an explicit `--no-commit` plus
 * `--no-ff` (or `--squash`, which stages without committing). `--no-commit`
 * alone can fast-forward and is NOT preparation.
 */
function gitMergeIsPreparation(args: readonly string[]): boolean {
  if (args.includes("--continue")) return false;
  if (!args.includes("--no-commit") && !args.includes("--no-ff")) return false;
  if (args.includes("--no-commit") && args.includes("--no-ff")) return true;
  return args.includes("--squash");
}

/** A `git merge` that creates a commit (plain, fast-forward, or --continue). */
function gitMergeCommits(args: readonly string[]): boolean {
  if (args.includes("--abort") || args.includes("--quit")) return false;
  return !gitMergeIsPreparation(args);
}

/** Global `git` options that take a separate value (`git -C path status`). */
const GIT_GLOBAL_VALUE_OPTIONS: ReadonlySet<string> = new Set([
  "-C",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--super-prefix",
  "--exec-path",
]);

/** Global `git` flags that take no value (`git --no-pager log`). */
const GIT_GLOBAL_FLAG_OPTIONS: ReadonlySet<string> = new Set([
  "--no-pager",
  "--paginate",
  "--no-replace-objects",
  "--bare",
  "--no-optional-locks",
  "--literal-pathspecs",
  "--html-path",
  "--man-path",
  "--info-path",
  "--version",
]);

/**
 * Extract the subcommand a `git …` invocation resolves to, skipping global
 * options. `null` when no subcommand is found. Mirrors classifyGit's
 * option-skipping, but deliberately parses *through* `-c key=value` pairs:
 * a config pair cannot turn a read-only subcommand into a commit, and the
 * policy classifier must see the real subcommand (`git -c x=y commit`).
 */
function gitSubcommandAt(words: string[], gitIndex: number): string | null {
  let i = gitIndex + 1;
  while (i < words.length) {
    const w = unquote(words[i]);
    if (!w) {
      i += 1;
      continue;
    }
    if (w === "-c") {
      i += 2; // -c key=value pair
      continue;
    }
    if (w.startsWith("-c") && w.includes("=")) {
      i += 1; // fused -ckey=value (defensive; git wants a space)
      continue;
    }
    if (w.startsWith("--") && w.includes("=")) {
      i += 1; // --git-dir=/x fused form
      continue;
    }
    if (GIT_GLOBAL_VALUE_OPTIONS.has(w)) {
      i += 2;
      continue;
    }
    if (GIT_GLOBAL_FLAG_OPTIONS.has(w)) {
      i += 1;
      continue;
    }
    return w.toLowerCase();
  }
  return null;
}

/**
 * Commit-policy classifier: does this command invoke `git add`, `git commit`
 * or `git push` — in any segment of a compound command, including wrapper
 * forms (`env git commit`, `nice -n 5 git add`) and global-option forms
 * (`git -C path add`, `git.exe push`)? Returns the first matched subcommand,
 * or null. Fail-closed by design: false positives (an unquoted
 * `echo git commit`) are acceptable; false negatives are not.
 */
export function gitCommitPolicyHit(command: string): CommitPolicyHit | null {
  if (typeof command !== "string" || !command.trim()) return null;
  for (const segment of splitCommandSegments(command)) {
    const words = wordsOf(segment);
    for (let g = 0; g < words.length; g++) {
      if (normalizeBinary(words[g]) !== "git") continue;
      const sub = gitSubcommandAt(words, g);
      if (sub === "merge") {
        const args = words.slice(g + 1).map((word) => unquote(word));
        if (gitMergeCommits(args)) return "merge";
        continue;
      }
      if (sub && COMMIT_POLICY_SUBCOMMANDS.has(sub)) {
        return sub as CommitPolicyHit;
      }
    }
  }
  return null;
}

/**
 * Git subcommands an Orchestrator child may never run: the parent owns the
 * index and history. `unverified` is the fail-closed result when a wrapper
 * cannot be resolved but the segment still looks like a git invocation.
 */
export type ChildGitHistoryHit =
  | "add"
  | "commit"
  | "push"
  | "reset"
  | "restore"
  | "checkout"
  | "stash"
  | "clean"
  | "merge"
  | "rebase"
  | "cherry-pick"
  | "revert"
  | "am"
  | "apply"
  | "update-ref"
  | "update-index"
  | "symbolic-ref"
  | "filter-branch"
  | "replace"
  | "tag"
  | "branch"
  | "unverified";

const CHILD_GIT_HISTORY_SUBCOMMANDS: ReadonlySet<string> = new Set([
  "add",
  "commit",
  "push",
  "reset",
  "restore",
  "checkout",
  "clean",
  "merge",
  "rebase",
  "cherry-pick",
  "revert",
  "am",
  "update-ref",
  "update-index",
  "filter-branch",
  "replace",
]);

/** Tokens after the subcommand (not counting the `git` binary or globals). */
function gitSubcommandArgs(words: readonly string[], gitIndex: number): string[] {
  let i = gitIndex + 1;
  while (i < words.length) {
    const w = unquote(words[i] ?? "");
    if (!w) {
      i += 1;
      continue;
    }
    if (w === "-c") {
      i += 2;
      continue;
    }
    if (w.startsWith("-c") && w.includes("=")) {
      i += 1;
      continue;
    }
    if (w.startsWith("--") && w.includes("=")) {
      i += 1;
      continue;
    }
    if (GIT_GLOBAL_VALUE_OPTIONS.has(w)) {
      i += 2;
      continue;
    }
    if (GIT_GLOBAL_FLAG_OPTIONS.has(w)) {
      i += 1;
      continue;
    }
    return words.slice(i + 1).map((entry) => unquote(entry));
  }
  return [];
}

/**
 * `git tag` is read-only only when EVERY argument is a listing/verification
 * form. Deny by default: an unknown flag or a positional tag name creates,
 * moves or deletes a tag (`git tag -l -d v1` must not look read-only).
 */
function gitTagIsReadOnly(args: readonly string[]): boolean {
  const readOnly = new Set([
    "-l",
    "--list",
    "-v",
    "--verify",
    "--contains",
    "--points-at",
    "--merged",
    "--no-merged",
    "-i",
    "--ignore-case",
  ]);
  const valueFlags = new Set([
    "--contains",
    "--points-at",
    "--merged",
    "--no-merged",
  ]);
  let sawReadOnly = false;
  let sawVerify = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (readOnly.has(arg)) {
      sawReadOnly = true;
      if (arg === "-v" || arg === "--verify") sawVerify = true;
      continue;
    }
    if (arg.startsWith("--format=") || arg.startsWith("--sort=")) {
      sawReadOnly = true;
      continue;
    }
    if (valueFlags.has(arg)) {
      sawReadOnly = true;
      i += 1; // its value is a ref/object, not a tag name
      continue;
    }
    if (arg.startsWith("-")) return false;
    // A positional is only read-only as the tag verified by `git tag -v <tag>`.
    if (!sawVerify) return false;
    sawVerify = false;
  }
  return sawReadOnly || args.length === 0;
}

/**
 * `git branch` is read-only only when EVERY argument is a listing/showing
 * form. Deny by default: `git branch --format=… -D main` must not look
 * read-only, and a positional branch name creates/renames/deletes.
 */
function gitBranchIsReadOnly(args: readonly string[]): boolean {
  const readOnly = new Set([
    "-a",
    "--all",
    "-r",
    "--remotes",
    "-l",
    "--list",
    "-v",
    "-vv",
    "--verbose",
    "--show-current",
    "--omit-empty",
  ]);
  const valueFlags = new Set([
    "--contains",
    "--merged",
    "--no-merged",
    "--points-at",
    "--format",
    "--sort",
  ]);
  let sawReadOnly = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (readOnly.has(arg)) {
      sawReadOnly = true;
      continue;
    }
    if (arg.startsWith("--format=") || arg.startsWith("--sort=")) {
      sawReadOnly = true;
      continue;
    }
    if (valueFlags.has(arg)) {
      sawReadOnly = true;
      i += 1; // value is a commit/format string, not a branch name
      continue;
    }
    if (arg.startsWith("-")) return false;
    return false;
  }
  return sawReadOnly || args.length === 0;
}

/**
 * `git symbolic-ref HEAD` reads; anything that could write (two positionals,
 * or `-d/--delete`) is a write. Deny by default.
 */
function gitSymbolicRefWrites(args: readonly string[]): boolean {
  if (args.some((arg) => arg === "-d" || arg === "--delete" || arg === "-m")) {
    return true;
  }
  const positionals = args.filter((arg) => !arg.startsWith("-"));
  return positionals.length !== 1;
}

/** Any form that can write the index (including 3-way) counts as index work. */
function gitApplyTouchesIndex(args: readonly string[]): boolean {
  return args.some(
    (arg) =>
      arg === "--index" ||
      arg === "--cached" ||
      arg === "--3way" ||
      arg === "-3" ||
      arg === "--intent-to-add" ||
      arg === "-N",
  );
}

function gitStashIsReadOnly(words: readonly string[], gitIndex: number): boolean {
  const sub = gitSubcommandAt([...words], gitIndex);
  if (sub !== "stash") return false;
  // Find the first non-global token after `stash`.
  let i = gitIndex + 1;
  while (i < words.length) {
    const w = unquote(words[i] ?? "");
    if (!w) {
      i += 1;
      continue;
    }
    if (w === "-c") {
      i += 2;
      continue;
    }
    if (w.startsWith("-c") && w.includes("=")) {
      i += 1;
      continue;
    }
    if (w.startsWith("--") && w.includes("=")) {
      i += 1;
      continue;
    }
    if (GIT_GLOBAL_VALUE_OPTIONS.has(w)) {
      i += 2;
      continue;
    }
    if (GIT_GLOBAL_FLAG_OPTIONS.has(w)) {
      i += 1;
      continue;
    }
    if (w.toLowerCase() !== "stash") return false;
    const action = unquote(words[i + 1] ?? "").toLowerCase();
    return action === "list" || action === "show";
  }
  return false;
}

function childGitHistoryInWords(
  words: readonly { value: string }[],
  text: string,
  depth: number,
): ChildGitHistoryHit | null {
  if (depth > 3 || words.length === 0) return null;
  const first = normalizeBinary(words[0]?.value ?? "");
  if (first === "git") {
    const plain = words.map((word) => word.value);
    const sub = gitSubcommandAt(plain, 0);
    if (!sub) return null;
    if (sub === "stash") {
      return gitStashIsReadOnly(plain, 0) ? null : "stash";
    }
    const args = gitSubcommandArgs(plain, 0);
    if (sub === "tag") return gitTagIsReadOnly(args) ? null : "tag";
    if (sub === "branch") return gitBranchIsReadOnly(args) ? null : "branch";
    if (sub === "symbolic-ref") {
      return gitSymbolicRefWrites(args) ? "symbolic-ref" : null;
    }
    if (sub === "apply") return gitApplyTouchesIndex(args) ? "apply" : null;
    return CHILD_GIT_HISTORY_SUBCOMMANDS.has(sub)
      ? (sub as ChildGitHistoryHit)
      : null;
  }
  const wrapper = resolveWrapper(words as never, text, depth);
  if (wrapper?.kind === "inner") {
    return childGitHistoryInWords(wrapper.words, wrapper.text, depth + 1);
  }
  if (wrapper?.kind === "refused") {
    const mentionsGit =
      words.some((word) => normalizeBinary(word.value) === "git") ||
      /(^|[\s"'`/\\])git(?:\.exe)?(?=[\s"'`]|$)/i.test(text);
    return mentionsGit ? "unverified" : null;
  }
  return null;
}

/**
 * Parent-only guard: any recognized `git merge` (including `--no-commit`,
 * `--continue` and `--abort`) mutates the index/history, so an Orchestrator
 * parent must use the typed Git handoff instead. Direct Build is unaffected.
 * `git merge-base` is a different subcommand and stays allowed.
 */
export function orchestratorParentMergeHit(command: string): "merge" | null {
  if (typeof command !== "string" || !command.trim()) return null;
  for (const segment of splitCommandSegments(command)) {
    const words = wordsOf(segment);
    for (let g = 0; g < words.length; g++) {
      if (normalizeBinary(words[g]) !== "git") continue;
      if (gitSubcommandAt(words, g) === "merge") return "merge";
    }
  }
  return null;
}

/**
 * Classify an index/history-mutating git command for an in-process child.
 * Reuses `resolveWrapper` so `env`, `nice`, `timeout`, `command` and package
 * runners expose the same inner invocation the regular policy sees. Unknown
 * wrapper forms that still mention git fail closed as `unverified`.
 */
export function childGitHistoryHit(command: string): ChildGitHistoryHit | null {
  if (typeof command !== "string" || !command.trim()) return null;
  for (const segment of splitCommandSegments(command)) {
    const hit = childGitHistoryInWords(tokenizeWords(segment).words, segment, 0);
    if (hit) return hit;
  }
  return null;
}

function classifyDocker(s: string): CommandClass {
  const sub = wordAt(s, 1)?.toLowerCase();
  if (!sub) return "full";
  if (sub === "compose") {
    const a = wordAt(s, 2)?.toLowerCase();
    return ["ps", "logs", "config", "images", "version"].includes(a ?? "")
      ? "read-only"
      : "full";
  }
  return DOCKER_READ_ONLY_SUBCOMMANDS.has(sub) ? "read-only" : "full";
}

function classifySystemctl(s: string): CommandClass {
  const sub = wordAt(s, 1)?.toLowerCase();
  return SYSTEMCTL_READ_ONLY_SUBCOMMANDS.has(sub ?? "")
    ? "read-only"
    : "full";
}

function classifyNode(s: string): CommandClass {
  const a = wordAt(s, 1)?.toLowerCase();
  if (!a) return "full";
  if (a === "--version" || a === "-v") return "read-only";
  if (a === "--test" || a.startsWith("--test-"))
    return TEST_UPDATE_FLAG_RE.test(s) ? "full" : "verify";
  if (a === "--check") return "verify";
  // `node --run <script>` executes a package script: same gate as `npm run`.
  if (a === "--run") {
    if (TEST_UPDATE_FLAG_RE.test(s)) return "full";
    return isAllowedScript(wordAt(s, 2)) ? "verify" : "full";
  }
  return "full";
}

function classifyPython(s: string): CommandClass {
  const a = wordAt(s, 1)?.toLowerCase();
  if (!a) return "full";
  if (a === "--version" || a === "-v" || a === "-V") return "read-only";
  if (a === "-m") {
    const mod = wordAt(s, 2)?.toLowerCase();
    if (mod === "pytest" || mod === "unittest")
      return PYTEST_OUTPUT_FLAG_RE.test(s) ? "full" : "verify";
    if (mod === "mypy") return MYPY_DENY_FLAG_RE.test(s) ? "full" : "verify";
    if (mod === "flake8") return "verify";
    if (
      mod === "black" &&
      (containsFlag(s, "--check") || containsFlag(s, "--diff"))
    )
      return "verify";
    if (mod === "ruff" && wordAt(s, 3)?.toLowerCase() === "check")
      return "verify";
    if (
      mod === "pip" &&
      ["list", "show", "freeze", "check"].includes(
        wordAt(s, 3)?.toLowerCase() ?? "",
      )
    )
      return "read-only";
  }
  return "full";
}

function classifyPip(s: string): CommandClass {
  const sub = wordAt(s, 1)?.toLowerCase();
  if (sub === "--version" || sub === "-V") return "read-only";
  if (sub && ["list", "show", "freeze", "check"].includes(sub))
    return "read-only";
  return "full";
}

function classifyGo(s: string): CommandClass {
  const sub = wordAt(s, 1)?.toLowerCase();
  if (sub === "version") return "read-only";
  if (sub === "env")
    return /(^|\s)-[wu](\s|$)/.test(s) ? "full" : "read-only";
  if (sub === "test" || sub === "vet")
    return GO_EXEC_FLAG_RE.test(s) ? "full" : "verify";
  return "full";
}

function classifyCargo(s: string): CommandClass {
  const sub = wordAt(s, 1)?.toLowerCase();
  if (sub === "--version" || sub === "-V") return "read-only";
  if (sub === "test" || sub === "check" || sub === "clippy") return "verify";
  if (sub === "fmt") return containsFlag(s, "--check") ? "verify" : "full";
  if (sub === "metadata" || sub === "tree" || sub === "locate-project")
    return "read-only";
  return "full";
}

// ── Public gate ──────────────────────────────────────────────────────

/**
 * The two ways a segment can be denied outright (see `destructiveHit`).
 */
type DestructiveKind = "destructive-pattern" | "blocked-flag";

/** One segment as the destructive denylist needs to see it. */
interface DestructiveInput {
  words: readonly ShellWord[];
  commandClass: CommandClass;
}

/**
 * Position/class-aware destructive match.
 *
 * The denylist is defence-in-depth: a command that can EXECUTE its
 * arguments is already class `full` and `full` is refused for every
 * restricted role, so the keyword layer only has to catch what the
 * classifier could have got wrong. Matching it against raw text — the old
 * behaviour — made the canonical exploration queries impossible:
 * `rg -n "rm -rf" src` was refused because the PATTERN contained a keyword.
 *
 * The rule (`shell-text.ts` gives the argv words):
 *  1. A pattern counts when it matches at the START of a segment's argv —
 *     the command position. `rm -rf x`, `npm install`, `git commit` hit;
 *     `rg -n rm -rf src` does not.
 *  2. It also counts ANYWHERE in a segment already classified `full`: that
 *     segment is refused regardless, and the more specific label makes the
 *     refusal explain itself (`env rm -rf /`, `bash -c "rm -rf /"`).
 *  3. Patterns are checked across every segment BEFORE any flag, preserving
 *     the original precedence (`npm install` reports a pattern, not a flag).
 *
 * Flags are matched against word VALUES, not raw text, because quote removal
 * makes `find . "-delete"` a real flag.
 */
function destructiveHit(
  segments: readonly DestructiveInput[],
): { kind: DestructiveKind; label: string; index: number } | undefined {
  // 1. Patterns in command position.
  for (let i = 0; i < segments.length; i++) {
    const text = wordsText(segments[i].words);
    if (!text) continue;
    for (const pattern of DESTRUCTIVE_PATTERNS) {
      const m = pattern.exec(text);
      if (m && atCommandPosition(text, m.index)) {
        return {
          kind: "destructive-pattern",
          label: `\`${m[0].trim()}\``,
          index: i,
        };
      }
    }
  }
  // 2. Patterns anywhere in a segment that is already unrestricted.
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (seg.commandClass !== "full") continue;
    const text = wordsText(seg.words);
    if (!text) continue;
    for (const pattern of DESTRUCTIVE_PATTERNS) {
      const m = pattern.exec(text);
      if (m) {
        return {
          kind: "destructive-pattern",
          label: `\`${m[0].trim()}\``,
          index: i,
        };
      }
    }
  }
  // 3. A write flag on an otherwise-safe command (`eslint --fix`).
  for (let i = 0; i < segments.length; i++) {
    const m = DENIED_FLAG_RE.exec(wordsText(segments[i].words));
    if (m) {
      return {
        kind: "blocked-flag",
        label: `the flag \`${m[2] ?? m[0].trim()}\``,
        index: i,
      };
    }
  }
  return undefined;
}

/** Classify a command's segments the way the destructive denylist needs. */
function destructiveInputsOf(command: unknown): DestructiveInput[] {
  const scan = scanShell(command);
  return scan.segments.map((seg) => ({
    words: seg.words,
    commandClass: commandClassOf(seg.raw),
  }));
}

/** True when a segment is denied outright (destructive syntax or writing flags). */
export function isDestructiveCommand(command: string): boolean {
  return destructiveHit(destructiveInputsOf(command)) !== undefined;
}

// ── One analysis, two gates ──────────────────────────────────────────

/** One segment, with both the role verdict and the write verdict. */
export interface SegmentAnalysis {
  /** Trimmed segment text (what `splitCommandSegments` returns). */
  raw: string;
  /** ARGV words after quote removal; operators and redirects excluded. */
  words: ShellWord[];
  /** Redirections of this segment (not argv). */
  redirects: ShellRedirect[];
  /** The command name, normalized (`git`, `npm`, `ls`). */
  command: string;
  /** Highest capability this segment needs. */
  commandClass: CommandClass;
  /** The write flag found on this segment, e.g. `--fix`. */
  writeFlag?: string;
  /** The git subcommand when this is a commit-policy operation. */
  gitCommit: CommitPolicyHit | null;
  /** The destructive pattern/flag that names this segment, when it is one. */
  destructive?: { kind: DestructiveKind; label: string };
  /** True when this segment may modify the filesystem. */
  mutating: boolean;
  /** Human cause, present when `mutating`. */
  writeReason?: string;
}

/** The single analysis both gates consume (see `analyzeCommand`). */
export interface CommandAnalysis {
  raw: string;
  /** The shell construct that cannot be classified, when there is one. */
  forbiddenSyntax?: string;
  segments: SegmentAnalysis[];
  /** The first destructive hit across all segments, for the refusal message. */
  destructive?: { kind: DestructiveKind; label: string };
  /** True when ANY segment may modify the filesystem. */
  mutating: boolean;
  writeReason?: string;
  writeSegment?: string;
}

/**
 * Analyse a command ONCE for both gates.
 *
 * This is the single pipeline the role gate (`explainCommandRefusal`) and the
 * write gate (`commandMayWrite` in edit-policy.ts) share, so their answers can
 * no longer disagree about the same text.
 *
 * Per segment the write verdict follows the order the write policy has always
 * documented (`edit-policy.ts`, "commandMayWrite"):
 *   1. forbidden shell syntax → may write (a redirect is a write whatever else
 *      runs; checked first so `git commit -m x > log` is still a write)
 *   2. `git add|commit|push` → NOT a file write: the commit policy owns them
 *   3. an unrestricted command class (`full`) → may write. Fail-closed default:
 *      anything not provably read-only (interpreters, unknown binaries) may
 *      write.
 *   4. a write flag on a verify-class command (`eslint --fix`) → may write
 *   5. otherwise → read-only (`ls`, `rg`, `git status`, `npm test`,
 *      `tsc --noEmit`, and harmless redirects to `/dev/null` / `2>&1`).
 *
 * Classification runs on `stripHarmlessRedirects(segment)`, exactly as before:
 * the `/dev/null` and `2>&1` exemptions are load-bearing (they keep
 * `2>/dev/null ls` and `npm test 2> /dev/null | tail -5` read-only).
 *
 * Total and never throws: non-strings analyse as empty.
 */
export function analyzeCommand(command: unknown): CommandAnalysis {
  const raw = typeof command === "string" ? command : "";
  const trimmed = raw.trim();
  if (!trimmed) return { raw, segments: [], mutating: false };

  const scan = scanShell(trimmed);
  const forbiddenSyntax = forbiddenSyntaxReason(trimmed) ?? undefined;
  const segments: SegmentAnalysis[] = [];
  let mutating = false;
  let writeReason: string | undefined;
  let writeSegment: string | undefined;

  for (const seg of scan.segments) {
    const scrubbed = stripHarmlessRedirects(seg.raw).trim();
    const gitCommit = scrubbed ? gitCommitPolicyHit(scrubbed) : null;
    const commandClass = commandClassOf(scrubbed || seg.raw);
    const flag = DENIED_FLAG_RE.exec(wordsText(seg.words));
    const segment: SegmentAnalysis = {
      raw: seg.raw,
      words: seg.words,
      redirects: seg.redirects,
      command: normalizeBinary(seg.words[0]?.value ?? ""),
      commandClass,
      gitCommit,
      mutating: false,
    };
    if (flag) segment.writeFlag = flag[2] ?? flag[0].trim();

    const syntax = forbiddenSyntaxReason(seg.raw);
    if (syntax) {
      segment.mutating = true;
      segment.writeReason = syntax;
    } else if (!scrubbed) {
      // Nothing but harmless redirections: writes no file.
    } else if (gitCommit) {
      // The commit policy governs git add/commit/push; not a file write.
    } else if (commandClass === "full") {
      segment.mutating = true;
      segment.writeReason = "runs a command that may modify files";
    } else if (flag) {
      segment.mutating = true;
      segment.writeReason = `uses the write flag ${flag[2] ?? flag[0].trim()}`;
    }

    if (!mutating && segment.mutating) {
      mutating = true;
      writeReason = segment.writeReason;
      writeSegment = seg.raw;
    }
    segments.push(segment);
  }

  const hit = destructiveHit(segments);
  if (hit) {
    segments[hit.index].destructive = { kind: hit.kind, label: hit.label };
  }

  const analysis: CommandAnalysis = { raw, segments, mutating };
  if (forbiddenSyntax) analysis.forbiddenSyntax = forbiddenSyntax;
  if (hit) analysis.destructive = { kind: hit.kind, label: hit.label };
  if (writeReason) analysis.writeReason = writeReason;
  if (writeSegment) analysis.writeSegment = writeSegment;
  return analysis;
}

function classAllows(policyClass: CommandClass, needed: CommandClass): boolean {
  if (policyClass === "full") return true;
  if (policyClass === "verify") return needed === "read-only" || needed === "verify";
  return needed === "read-only";
}

/** Structured explanation of the first policy violation. */
export interface CommandRefusal {
  kind:
    | "empty"
    | "forbidden-syntax"
    | "destructive-pattern"
    | "blocked-flag"
    | "segment-class";
  /** One-line, user-facing cause. */
  detail: string;
  /** The offending segment, when the failure is segment-scoped. */
  segment?: string;
  /** What to do instead. */
  suggestion?: string;
}

/**
 * The single source of truth for the gate: `null` means allowed. Keeping the
 * decision and the explanation in one function stops a refusal message from
 * describing a policy the gate no longer enforces.
 *
 * Reads ONE `analyzeCommand` result, so this gate and the write policy cannot
 * disagree about quoting, redirects or command position.
 */
export function explainCommandRefusal(
  role: WorkflowRole,
  command: unknown,
): CommandRefusal | null {
  const policy = policyForRole(role);
  const raw = typeof command === "string" ? command.trim() : "";
  if (!raw)
    return policy.commandClass === "full"
      ? null
      : { kind: "empty", detail: "the command is empty" };
  if (policy.commandClass === "full") return null;

  const analysis = analyzeCommand(raw);

  const orchestratorParent = role === "orchestrator";

  if (analysis.forbiddenSyntax) {
    let suggestion: string;
    if (analysis.forbiddenSyntax.includes("redirect")) {
      suggestion =
        "drop the redirect — `cmd` already captures stdout and `cmd 2>&1` also captures stderr; only `2>/dev/null` and `2>&1` are exempt";
    } else if (orchestratorParent) {
      suggestion =
        "use an allowlisted read-only/verify command; project changes are delegated to a managed Build child";
    } else {
      suggestion = "use an allowlisted read-only/verify command, or /build for full shell access";
    }
    return {
      kind: "forbidden-syntax",
      detail: `forbidden shell syntax: ${analysis.forbiddenSyntax}`,
      suggestion,
    };
  }

  if (analysis.destructive) {
    const { kind, label } = analysis.destructive;
    return {
      kind,
      detail:
        kind === "blocked-flag"
          ? `${label} can rewrite files`
          : `${label} matched the destructive denylist`,
      suggestion: orchestratorParent
        ? "remove or rename the argument; the Orchestrator parent must not mutate the workspace itself"
        : "remove or rename the argument, or use /build for unrestricted access",
    };
  }

  if (analysis.segments.length === 0)
    return { kind: "empty", detail: "no command segments found" };
  for (const segment of analysis.segments) {
    if (classAllows(policy.commandClass, segment.commandClass)) continue;
    const needed = segment.commandClass;
    const head = segment.command || segment.raw.slice(0, 40);
    return {
      kind: "segment-class",
      detail: `\`${head}\` needs ${needed === "full" ? "unrestricted" : needed} access, above the ${policy.commandClass} limit`,
      segment: segment.raw,
      suggestion: orchestratorParent
        ? `${policy.role} may run ${policy.description}; see README "Permissions" for allowlisted alternatives. Orchestrator delegates project changes to a Build child instead of switching mode.`
        : `${policy.role} may run ${policy.description}; see README "Permissions" for allowlisted alternatives, or use /build`,
    };
  }
  return null;
}

/**
 * The single gate. `builder` (and callers with no role) is unrestricted; every
 * other role must pass the destructive denylist and have every top-level
 * segment classified inside its allowed classes. Fails closed.
 */
export function isCommandAllowedForRole(
  role: WorkflowRole,
  command: unknown,
): boolean {
  return explainCommandRefusal(role, command) === null;
}

/** One-line policy summary for refusal messages. */
export function describeRolePolicy(role: WorkflowRole): string {
  const policy = policyForRole(role);
  return `${policy.role} may run ${policy.description}`;
}

// ── Diagnostics: "/permissions explain" ─────────────────────────────

/**
 * Explain a command's verdict under every policy, for `/permissions explain`.
 *
 * Pure and side-effect free: it reads the same `analyzeCommand` result and
 * the same `explainCommandRefusal` the gates use, so the answer cannot
 * describe a policy the gate no longer enforces. Returns lines ready for
 * `ctx.ui.notify`; the first line is always the command (or the usage).
 */
export function describeCommandPolicy(command: unknown): string[] {
  const raw = typeof command === "string" ? command.trim() : "";
  if (!raw) {
    return [
      "Usage: /permissions explain <command>",
      "  Shows each segment's command class, the Plan/Review/Explorer verdict,",
      "  and whether the write policy would treat it as a write.",
      "  Example: /permissions explain rg -n 'a > b' docs",
    ];
  }

  const analysis = analyzeCommand(raw);
  const lines: string[] = [`Command: ${raw}`];
  for (const reason of [
    analysis.forbiddenSyntax
      ? `forbidden shell syntax: ${analysis.forbiddenSyntax}`
      : undefined,
    analysis.destructive
      ? `destructive denylist: ${analysis.destructive.label}`
      : undefined,
  ]) {
    if (reason) lines.push(`  ✖ ${reason}`);
  }

  lines.push(`Segments (${analysis.segments.length}):`);
  analysis.segments.forEach((seg, index) => {
    const flags = [seg.commandClass, seg.mutating ? "write" : "no write"];
    if (seg.writeFlag) flags.push(`flag ${seg.writeFlag}`);
    if (seg.gitCommit) flags.push(`git ${seg.gitCommit} (commit policy)`);
    lines.push(`  ${index + 1}. ${seg.raw}`, `     ${flags.join(" · ")}`);
  });

  lines.push("Role verdicts:");
  for (const role of ["planner", "reviewer", "explorer", "orchestrator"] as const) {
    const refusal = explainCommandRefusal(role, raw);
    lines.push(
      refusal
        ? `  ${role.padEnd(9)} ✖ ${refusal.kind} — ${refusal.detail}`
        : `  ${role.padEnd(9)} ✔ allowed`,
    );
  }

  lines.push(
    analysis.mutating
      ? `Default write policy: write — ${analysis.writeReason ?? "may modify files"}`
      : "Default write policy: read-only — no prompt",
  );
  return lines;
}

/**
 * Argument completions for `/permissions`.
 *
 * Follows the pi-tui full-argument contract used by the other policy
 * commands: the first token completes the subcommand and the returned value
 * replaces the whole typed argument. The command text itself is free-form, so
 * nothing is offered past the subcommand.
 *
 * The exact-match rule is `suppressExactArgumentMatch` (utils.ts) inlined: a
 * `utils.ts` import would add a runtime cycle (utils imports this module for
 * `isSafeCommand`). Same behaviour — typing the whole word closes the list, so
 * the first Enter submits.
 */
export function permissionsArgumentCompletions(
  argumentPrefix: string,
): ArgumentCompletion[] | null {
  const raw = String(argumentPrefix ?? "");
  if (/\s/.test(raw.trim())) return null;
  const lower = raw.trim().toLowerCase();
  if (!"explain".startsWith(lower)) return null;
  if (lower === "explain") return null;
  return [
    {
      value: "explain ",
      label: "explain",
      description: "show why a command would be allowed or refused",
    },
  ];
}
