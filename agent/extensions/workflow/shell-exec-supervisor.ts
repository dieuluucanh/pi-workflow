/**
 * Workflow Extension — shell execution supervisor (recovery plan step 6).
 *
 * A narrow, Workflow-owned supervisor of RECORD for local agent shell tools
 * the extension genuinely owns (review_bash today; any future owned backend
 * tomorrow). It binds ONE tool invocation to ONE execution handoff with an
 * execution-local closure — never a shared "last call" slot — and records
 * only what it can observe:
 *
 *   - a signal already aborted BEFORE handoff  -> "not-launched"
 *     (positive: nothing spawned through this path);
 *   - a settled exec                           -> the real exit code;
 *   - an aborted/timed-out exec                -> cancellation requested,
 *     tree termination UNPROVEN.
 *
 * Design rules (plan §Ownership and proof):
 *   - A shell's exit, a sent signal, a launched taskkill, quiet pipes, a
 *     timeout, elapsed time or a restart are ALL insufficient by themselves.
 *     This supervisor therefore NEVER attests process-tree termination.
 *   - Automatic hazard release from this supervisor is enabled only for a
 *     backend registered in `autoConfirmBackends()` after real OS process
 *     tests prove owned-descendant termination. None is enabled by default;
 *     Windows Job Object assignment (no breakaway, kill-on-close, observed
 *     zero active processes) and POSIX owned containment are NOT part of
 *     this module and remain reported as unimplemented host paths.
 *   - Foreign, remote or unsupported backends stay conservative: wrap only
 *     local `BashOperations` the SDK itself supports (`BashToolOptions
 *     .operations`); `node_modules` is never patched.
 */

import { createHash } from "node:crypto";

export interface ShellExecRecord {
  /** Unique per-invocation owner token (execution-local, not PID-derived). */
  token: string;
  toolCallId: string;
  workspaceId: string;
  /** Bounded digest of the command; never raw text. */
  commandDigest: string;
  startedAt: number;
  settledAt?: number;
  /** Positive only when the abort was observed strictly before handoff. */
  launched?: boolean | "unknown";
  settlement?: "exit" | "error" | "aborted";
  exitCode?: number | null;
  /** What this supervisor can attest; never more than observed. */
  attestation:
    | "pre-spawn-refusal"
    | "settled-exit"
    | "aborted-tree-unproven"
    | "error-tree-unproven"
    | "in-flight";
  /** True only on backends whose tree-kill proof is demonstrated. */
  autoConfirmCapable: boolean;
}

export interface SupervisorDeps {
  now?: () => number;
  maxRecords?: number;
  /** Backend ids proven by real OS process tests. Empty by default. */
  autoConfirmBackends?: readonly string[];
}

export interface SupervisedHandoff {
  token: string;
  /**
   * Wrap an SDK-supported base operations object for exactly this
   * invocation. The returned exec preserves the base behavior completely
   * (same messages, same rejections) and only observes around it.
   */
  operations: <T extends { exec: (command: string, cwd: string, options: unknown) => Promise<{ exitCode: number | null }> }>(
    base: T,
  ) => T;
}

export interface ShellExecSupervisor {
  /** Begin one invocation-bound handoff. */
  begin(input: {
    toolCallId: string;
    workspaceId: string;
    command: string;
  }): SupervisedHandoff;
  records(): ShellExecRecord[];
  record(token: string): ShellExecRecord | undefined;
  /** Backend ids for which automatic release is proven and therefore ON. */
  autoConfirmBackends(): readonly string[];
}

function digest(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex").slice(0, 24);
}

let tokenSeq = 0;

export function createShellExecSupervisor(
  deps: SupervisorDeps = {},
): ShellExecSupervisor {
  const now = () => deps.now?.() ?? Date.now();
  const maxRecords = deps.maxRecords ?? 256;
  const autoBackends = new Set(deps.autoConfirmBackends ?? []);
  const ledger = new Map<string, ShellExecRecord>();

  const put = (record: ShellExecRecord): void => {
    ledger.set(record.token, record);
    while (ledger.size > maxRecords) {
      const oldest = ledger.keys().next().value;
      if (oldest === undefined) break;
      ledger.delete(oldest);
    }
  };

  return {
    begin({ toolCallId, workspaceId, command }) {
      const token = `sx-${Date.now().toString(36)}-${++tokenSeq}`;
      const record: ShellExecRecord = {
        token,
        toolCallId,
        workspaceId,
        commandDigest: digest(command),
        startedAt: now(),
        launched: "unknown",
        attestation: "in-flight",
        autoConfirmCapable: autoBackends.size > 0,
      };
      put(record);
      const operations: SupervisedHandoff["operations"] = (base) => ({
        ...base,
        exec: async (command2: string, cwd: string, options: unknown) => {
          const opts = (options ?? {}) as { signal?: AbortSignal };
          // Positive pre-spawn observation: an already-aborted signal means
          // this path spawns NOTHING. Mirror the base rejection shape without
          // ever calling into the base.
          if (opts.signal?.aborted === true) {
            record.launched = false;
            record.settledAt = now();
            record.settlement = "aborted";
            record.attestation = "pre-spawn-refusal";
            throw new Error("aborted");
          }
          record.launched = true;
          try {
            const outcome = await base.exec(command2, cwd, options);
            record.settledAt = now();
            record.settlement = "exit";
            record.exitCode = outcome?.exitCode ?? null;
            record.attestation = "settled-exit";
            return outcome;
          } catch (error) {
            record.settledAt = now();
            const aborted =
              error instanceof Error && /aborted/i.test(error.message);
            record.settlement = aborted ? "aborted" : "error";
            record.attestation = aborted
              ? "aborted-tree-unproven"
              : "error-tree-unproven";
            throw error;
          }
        },
      }) as typeof base;
      return { token, operations };
    },
    records: () => [...ledger.values()].map((r) => ({ ...r })),
    record: (token) => {
      const r = ledger.get(token);
      return r ? { ...r } : undefined;
    },
    autoConfirmBackends: () => [...autoBackends],
  };
}

/** One process-wide supervisor for shell paths this extension owns. */
let shared: ShellExecSupervisor | undefined;
export function sharedShellExecSupervisor(): ShellExecSupervisor {
  if (!shared) shared = createShellExecSupervisor();
  return shared;
}
