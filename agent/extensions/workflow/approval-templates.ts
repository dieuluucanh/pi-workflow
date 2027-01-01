/**
 * Workflow Extension — reusable approval templates.
 *
 * ONE template family for ordinary Build and Director. A template only
 * COMPOSES a decision request: it discovers safe local facts, separates facts
 * from authorization and human participation, and lists what is still
 * missing. It never approves anything, never preselects an action and never
 * asks for a secret value.
 */
import { createHash } from "node:crypto";

import type {
  DecisionAction,
  DecisionField,
  DecisionRequest,
} from "./decision-runtime.ts";

export const APPROVAL_TEMPLATE_KINDS = [
  "live-acceptance",
  "provider-model",
  "isolated-environment",
  "candidate-identity",
  "rollback",
  "operator-identity",
  "exceptional-permission",
] as const;

export type ApprovalTemplateKind = (typeof APPROVAL_TEMPLATE_KINDS)[number];

const MAX_FACT_CHARS = 240;

function fact(value: string): string {
  return value.replace(/[\x00-\x1f\x7f]+/g, " ").trim().slice(0, MAX_FACT_CHARS);
}

/**
 * Safe local configuration the caller discovered. Every entry is a FACT; none
 * of it is authorization. Absent values are reported as missing, never guessed.
 */
export interface ApprovalDiscovery {
  cwd?: string;
  agentDir?: string;
  planPath?: string;
  planHash?: string;
  rollbackRef?: string;
  operator?: string;
  model?: { provider: string; id: string };
  modelChoices?: string[];
  /** A host-enforced spend limit, only when the host really enforces one. */
  costCapUsd?: number;
  /** Row/session the work affects. */
  workRef?: string;
}

export interface ComposedApproval {
  kind: ApprovalTemplateKind;
  request: DecisionRequest;
  /** Locally discovered facts (never authorization). */
  facts: string[];
  /** Items only a human can authorize. */
  authorization: string[];
  /** Human participation required (review/answer). */
  human: string[];
  /** Required fields the template could not discover safely. */
  missing: string[];
  /** Reasons approval cannot be enforced right now. */
  blockers: string[];
  /** Always false: no template preselects approval. */
  preselectedApproval: false;
}

const ALLOWED_ACTIONS: DecisionAction[] = [
  "review",
  "edit",
  "approve",
  "local-only",
  "defer",
  "decline",
];

interface Spec {
  fields: (d: ApprovalDiscovery) => DecisionField[];
  facts: (d: ApprovalDiscovery) => string[];
  authorization: (d: ApprovalDiscovery) => string[];
  human: string[];
  effect: (d: ApprovalDiscovery) => string;
  denial: string;
  blockers: (d: ApprovalDiscovery) => string[];
}

function textField(name: string, label: string): DecisionField {
  return { name, label, required: true, secret: false };
}

const SPECS: Record<ApprovalTemplateKind, Spec> = {
  "live-acceptance": {
    fields: (d) => [
      ...(d.costCapUsd === undefined
        ? [textField("costCapUsd", "Enforceable spend cap (USD)")]
        : []),
      ...(d.rollbackRef === undefined
        ? [textField("rollback", "Rollback reference")]
        : []),
      ...(d.model
        ? []
        : [textField("model", "Provider/model for the live run")]),
    ],
    facts: (d) => [
      ...(d.model ? [`Configured model: ${d.model.provider}/${d.model.id}`] : []),
      ...(d.costCapUsd !== undefined
        ? [`Host-enforced spend cap: ${d.costCapUsd} USD`]
        : []),
      ...(d.rollbackRef ? [`Current rollback reference: ${d.rollbackRef}`] : []),
      "No credential value is requested; the provider reads its own environment",
    ],
    authorization: (d) => [
      "A live provider run may spend real money and use the configured provider",
      ...(d.costCapUsd === undefined
        ? ["The spend cap is a human decision; the host reported no enforced limit"]
        : []),
      "The rollback reference is the state the run may return to",
    ],
    human: [
      "Confirm the exact model, cap and rollback",
      "Provide any cap that the host cannot enforce itself",
    ],
    effect: (d) =>
      `One live acceptance run with ${
        d.model ? `${d.model.provider}/${d.model.id}` : "the selected model"
      }, bounded by the approved cap and rollback reference.`,
    denial: "The run stays paused; local read-only checks remain available.",
    blockers: (d) => [
      ...(d.costCapUsd === undefined
        ? [
            "The host cannot enforce a spend cap by itself: a provider label never proves zero cost. Use local-only, or approve only with an explicit cap.",
          ]
        : []),
      ...(d.rollbackRef === undefined
        ? ["The rollback reference is unknown; a known-good reference must be supplied."]
        : []),
    ],
  },
  "provider-model": {
    fields: (d) => [
      {
        name: "model",
        label: "Provider/model",
        required: true,
        secret: false,
        ...(d.modelChoices && d.modelChoices.length > 0
          ? { choices: [...d.modelChoices] }
          : {}),
      },
    ],
    facts: (d) => [
      ...(d.model ? [`Currently configured: ${d.model.provider}/${d.model.id}`] : []),
      ...(d.modelChoices && d.modelChoices.length > 0
        ? [`Known choices: ${d.modelChoices.slice(0, 8).join(", ")}`]
        : ["No configured model list was discovered"]),
    ],
    authorization: () => ["Switch the active provider/model for the approved work"],
    human: ["Choose the exact provider/model"],
    effect: () => "The paused work resumes on the selected provider/model.",
    denial: "The current model stays active and the work stays paused.",
    blockers: () => [],
  },
  "isolated-environment": {
    fields: (d) => [
      {
        name: "environment",
        label: "Isolated environment root",
        required: true,
        secret: false,
      },
      ...(d.agentDir
        ? []
        : [textField("agentDir", "Agent directory")]),
    ],
    facts: (d) => [
      ...(d.cwd ? [`Workspace: ${d.cwd}`] : []),
      ...(d.agentDir ? [`Isolated agent directory: ${d.agentDir}`] : []),
      "The user's real profile is never modified",
    ],
    authorization: () => [
      "The isolated environment may run commands with the approved scope",
    ],
    human: ["Confirm the environment root"],
    effect: () => "The work runs only inside the confirmed isolated environment.",
    denial: "Nothing runs; the environment is not created.",
    blockers: () => [],
  },
  "candidate-identity": {
    fields: () => [textField("candidate", "Candidate identity (plan path#hash)")],
    facts: (d) => [
      ...(d.planPath ? [`Plan: ${d.planPath}`] : ["No plan is bound"]),
      ...(d.planHash ? [`Plan hash: ${d.planHash.slice(0, 16)}`] : []),
      ...(d.cwd ? [`Workspace: ${d.cwd}`] : []),
    ],
    authorization: () => ["Accept the exact candidate these facts identify"],
    human: ["Confirm the candidate identity"],
    effect: () => "Acceptance applies to the confirmed candidate only.",
    denial: "The candidate is not accepted.",
    blockers: (d) =>
      d.planPath && d.planHash
        ? []
        : ["The candidate identity is incomplete: a plan path and hash are required."],
  },
  rollback: {
    fields: (d) =>
      d.rollbackRef ? [] : [textField("rollback", "Rollback reference")],
    facts: (d) => [
      ...(d.rollbackRef
        ? [`Discovered rollback reference: ${d.rollbackRef}`]
        : ["No rollback reference was discovered"]),
    ],
    authorization: () => ["Reverting to the named reference discards later work"],
    human: ["Confirm the exact rollback reference"],
    effect: (d) =>
      `The workspace may return to ${d.rollbackRef ?? "the confirmed reference"}.`,
    denial: "Nothing is rolled back.",
    blockers: (d) =>
      d.rollbackRef ? [] : ["The rollback reference is unknown."],
  },
  "operator-identity": {
    fields: (d) =>
      d.operator ? [] : [textField("operator", "Operator identity")],
    facts: (d) => [
      ...(d.operator ? [`Host user: ${d.operator}`] : ["No host user was discovered"]),
    ],
    authorization: () => ["The named operator takes responsibility for the decision"],
    human: ["Confirm who is approving"],
    effect: () => "The decision is attributed to the confirmed operator.",
    denial: "The decision is not attributed.",
    blockers: () => [],
  },
  "exceptional-permission": {
    fields: () => [
      textField("permission", "Exact permission requested"),
      textField("justification", "Why the normal path cannot proceed"),
    ],
    facts: () => [
      "An exception never changes the approved plan or the policy itself",
    ],
    authorization: () => [
      "The exception applies once, to the named operation only",
    ],
    human: ["State the exact permission and the reason"],
    effect: () => "One bounded exception is recorded for the named operation.",
    denial: "The normal policy stays in force.",
    blockers: () => [],
  },
};

function scopeDigestOf(
  kind: ApprovalTemplateKind,
  id: string,
  material: Record<string, string | number | boolean | null>,
): string {
  const canonical = JSON.stringify(
    Object.keys(material)
      .sort()
      .map((key) => [key, material[key]]),
  );
  return (
    "sha256:" +
    createHash("sha256")
      .update(`${kind}\0${id}\0${canonical}`)
      .digest("hex")
  );
}

/**
 * Compose one approval template. Pure: the caller supplies discovered facts
 * and reviewed material; nothing here approves, mutates or asks for a secret.
 */
export function composeApprovalTemplate(input: {
  kind: ApprovalTemplateKind;
  id: string;
  affectedWork: string;
  discovery?: ApprovalDiscovery;
  material?: Record<string, string | number | boolean | null>;
}): ComposedApproval {
  const discovery = input.discovery ?? {};
  const spec = SPECS[input.kind];
  if (!spec) throw new Error(`unknown approval template ${String(input.kind)}`);
  const fields = spec.fields(discovery).filter((field) => field.secret !== true);
  const facts = spec.facts(discovery).map(fact).filter(Boolean);
  const authorization = spec.authorization(discovery).map(fact).filter(Boolean);
  const missing = fields
    .filter((field) => field.required)
    .map((field) => field.name);
  const blockers = spec.blockers(discovery).map(fact).filter(Boolean);
  const material = input.material ?? {};
  const request: DecisionRequest = {
    schemaVersion: 1,
    id: input.id,
    scopeDigest: scopeDigestOf(input.kind, input.id, material),
    affectedWork: fact(input.affectedWork),
    verifiedFacts: facts,
    outstandingFields: fields,
    allowedActions: [...ALLOWED_ACTIONS],
    // Never approve: the recommendation always asks for review first.
    recommendation: {
      action: "review",
      reason: "review the exact scope before any approval",
    },
    effectOfApproval: spec.effect(discovery),
    denialPath: spec.denial,
    expiry: { kind: "until-material-change", at: null },
    material,
  };
  return {
    kind: input.kind,
    request,
    facts,
    authorization,
    human: spec.human,
    missing,
    blockers,
    preselectedApproval: false,
  };
}

/**
 * The pre-composed package a human reads: facts, what approval authorizes,
 * what participation is needed, what is missing, exact blockers and the reply
 * format. It never starts with an approval and never contains a secret.
 */
export function approvalPackageText(composed: ComposedApproval): string {
  const request = composed.request;
  return [
    `Approval package ${request.id} (${composed.kind})`,
    `Affected work: ${request.affectedWork}`,
    composed.facts.length > 0
      ? `Verified facts:\n${composed.facts.map((item) => `- ${item}`).join("\n")}`
      : "Verified facts: none",
    composed.authorization.length > 0
      ? `Approval authorizes:\n${composed.authorization.map((item) => `- ${item}`).join("\n")}`
      : "Approval authorizes: nothing beyond the named operation",
    composed.human.length > 0
      ? `Needs you:\n${composed.human.map((item) => `- ${item}`).join("\n")}`
      : "Needs you: nothing",
    composed.missing.length > 0
      ? `Still missing: ${composed.missing.join(", ")}`
      : "Still missing: nothing",
    composed.blockers.length > 0
      ? `Blockers:\n${composed.blockers.map((item) => `- ${item}`).join("\n")}`
      : "",
    `Approval effect: ${request.effectOfApproval}`,
    `If declined: ${request.denialPath}`,
    `Reply with one exact action for request ${request.id}: review, edit, approve, local-only, defer or decline${composed.missing.length > 0 ? `, plus ${composed.missing.join("=")}, …` : ""}. Approval is never preselected.`,
  ]
    .filter(Boolean)
    .join("\n");
}

/** True only for a template kind this build understands. */
export function isApprovalTemplateKind(
  value: unknown,
): value is ApprovalTemplateKind {
  return (
    typeof value === "string" &&
    (APPROVAL_TEMPLATE_KINDS as readonly string[]).includes(value)
  );
}
