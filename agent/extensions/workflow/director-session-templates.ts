/**
 * Workflow Extension — Director session scope templates.
 *
 * The bounded summary shown with the roadmap approval: what the session will
 * run with (environment, workspace, provider/model, limits, verification,
 * research egress, corrective work, exclusions). Each entry is a discovered
 * FACT, an explicit HUMAN AUTHORIZATION, or an honest UNKNOWN/NOT-GRANTED
 * value. Nothing here grants authority by itself and no secret is rendered.
 */

export const DIRECTOR_SESSION_TEMPLATE_IDS = [
  "environment",
  "workspace",
  "provider-model",
  "limits",
  "verification",
  "research-egress",
  "corrective-work",
  "exclusions",
] as const;

export type DirectorSessionTemplateId =
  (typeof DIRECTOR_SESSION_TEMPLATE_IDS)[number];

export type DirectorSessionTemplateKind =
  | "host-fact"
  | "human-authorization"
  | "not-granted"
  | "unknown";

export interface DirectorSessionTemplate {
  id: DirectorSessionTemplateId;
  label: string;
  value: string;
  kind: DirectorSessionTemplateKind;
}

const MAX_VALUE_CHARS = 200;

function bounded(value: string, fallback = "unknown"): string {
  const text = value.replace(/[\x00-\x1f\x7f]+/g, " ").trim();
  if (!text) return fallback;
  return text.length > MAX_VALUE_CHARS
    ? `${text.slice(0, MAX_VALUE_CHARS - 1)}…`
    : text;
}

/**
 * Compose the eight templates from facts the caller already discovered. A
 * missing fact is reported as unknown, never guessed; research egress is
 * listed separately because it is never implied by the roadmap approval.
 */
export function composeDirectorSessionTemplates(input: {
  cwd?: string;
  agentDir?: string;
  model?: { provider: string; id: string };
  limits?: {
    gate?: string;
    maxMilestones?: number;
    reviewRequired?: boolean;
    stallTimeoutMs?: number;
  };
  roadmap?: {
    milestoneCount?: number;
    machineChecks?: boolean;
    reviewOnly?: boolean;
  };
  /** A separately granted research permission, never derived from the roadmap. */
  researchEgress?: boolean;
  exclusions?: readonly string[];
}): DirectorSessionTemplate[] {
  const limits = input.limits ?? {};
  const roadmap = input.roadmap ?? {};
  const limitParts = [
    limits.gate === undefined ? "gate=unknown" : `gate=${limits.gate}`,
    limits.maxMilestones === undefined
      ? "milestones=unknown"
      : `milestones≤${limits.maxMilestones}`,
    `review=${limits.reviewRequired === true ? "on" : limits.reviewRequired === false ? "off" : "unknown"}`,
    limits.stallTimeoutMs === undefined
      ? "stall=unknown"
      : `stall=${Math.round(limits.stallTimeoutMs / 60_000)}m`,
  ];
  const verificationParts = [
    roadmap.milestoneCount === undefined
      ? "roadmap=unknown"
      : `roadmap=${roadmap.milestoneCount} milestone(s)`,
    roadmap.machineChecks === true
      ? "machine checks present"
      : roadmap.machineChecks === false
        ? "no machine checks"
        : "checks=unknown",
    ...(roadmap.reviewOnly === true ? ["review-only items present"] : []),
  ];
  return [
    {
      id: "environment",
      label: "Environment",
      value: bounded(
        input.agentDir ? `isolated agent dir ${input.agentDir}` : "",
      ),
      kind: input.agentDir ? "host-fact" : "unknown",
    },
    {
      id: "workspace",
      label: "Workspace",
      value: bounded(input.cwd ? input.cwd : ""),
      kind: input.cwd ? "host-fact" : "unknown",
    },
    {
      id: "provider-model",
      label: "Provider/model",
      value: bounded(
        input.model ? `${input.model.provider}/${input.model.id}` : "",
      ),
      kind: input.model ? "host-fact" : "unknown",
    },
    {
      id: "limits",
      label: "Aggregate limits",
      value: bounded(limitParts.join(" · ")),
      kind: "human-authorization",
    },
    {
      id: "verification",
      label: "Verification",
      value: bounded(verificationParts.join(" · ")),
      kind: roadmap.milestoneCount === undefined ? "unknown" : "host-fact",
    },
    {
      id: "research-egress",
      label: "Research egress",
      value:
        input.researchEgress === true
          ? "granted separately by a bounded research approval"
          : "not granted; retrieval stays off until qualified (separate approval)",
      kind: input.researchEgress === true ? "human-authorization" : "not-granted",
    },
    {
      id: "corrective-work",
      label: "Corrective work",
      value: "within the approved goal; roadmap revisions are logged, not re-approved",
      kind: "human-authorization",
    },
    {
      id: "exclusions",
      label: "Exclusions",
      value: bounded(
        (input.exclusions ?? []).length > 0
          ? (input.exclusions ?? []).slice(0, 6).join(", ")
          : "none declared",
      ),
      kind: "host-fact",
    },
  ];
}

/** Bounded display lines for the approval review (never a secret). */
export function renderDirectorSessionTemplates(
  templates: readonly DirectorSessionTemplate[],
): string[] {
  return templates
    .slice(0, DIRECTOR_SESSION_TEMPLATE_IDS.length)
    .map((template) => `• ${template.label}: ${template.value} [${template.kind}]`);
}
