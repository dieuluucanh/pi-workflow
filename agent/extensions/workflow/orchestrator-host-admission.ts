/**
 * Workflow Extension — who may host a retained Orchestrator child.
 *
 * The one-shot print/JSON refusal exists because such a host exits after its
 * prompt and can never receive a child report or a later nudge. A Director's
 * nested Orchestrator child is also bound in print mode, but it IS retained by
 * its parent, so mode and `hasUI` cannot decide this alone.
 *
 * The capability is host-established: the in-process binding sets it, and the
 * child must be a validated Orchestrator lineage with a parent (depth > 0).
 * Nothing here invents UI, changes the bind mode, or exempts every child.
 */

export interface RetainedCoordinatorAdmissionInput {
  /** Whether the host reports a UI (never spoofed by this module). */
  hasUI: boolean | undefined;
  /** The host mode (`print`/`json` are one-shot when there is no UI). */
  mode: string | undefined;
  /** Set by the in-process child binding, not inferred from a label. */
  childBinding: "in-process" | "none";
  /** The validated lineage role, when this session is a child. */
  lineageRole: "planner" | "orchestrator" | "builder" | undefined;
  /** Lineage depth; the root is 0. */
  depth: number;
}

export type HostAdmission =
  | { ok: true }
  | { ok: false; code: string; text: string };

export function admitOrchestratorHost(
  input: RetainedCoordinatorAdmissionInput,
): HostAdmission {
  const oneShot =
    input.hasUI === false && (input.mode === "print" || input.mode === "json");
  if (!oneShot) return { ok: true };
  const retainedCoordinator =
    input.childBinding === "in-process" &&
    input.lineageRole === "orchestrator" &&
    input.depth > 0;
  if (retainedCoordinator) return { ok: true };
  if (input.childBinding !== "none" && input.lineageRole !== "orchestrator") {
    return {
      ok: false,
      code: "build_tools_unsupported_host",
      text: `A ${input.lineageRole ?? "non-orchestrator"} child cannot host an Orchestrator run in this one-shot host. No run was bound.`,
    };
  }
  return {
    ok: false,
    code: "build_tools_unsupported_host",
    text: "This host runs one prompt and exits (print/JSON), so it cannot receive an Orchestrator child report. No run was bound; use direct Build or a persistent TUI/RPC/SDK host.",
  };
}
