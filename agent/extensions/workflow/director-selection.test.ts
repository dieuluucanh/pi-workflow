import assert from "node:assert/strict";
import test from "node:test";

import {
  buildDirectorSelection,
  describeSelectionOutcome,
  parseDirectorSelection,
  readDirectorSelectionFromBranch,
  roleModelForSelection,
  sameDirectorSelection,
  selectionModelLabel,
  writeDirectorSelectionEntry,
  WORKFLOW_DIRECTOR_SELECTION_ENTRY,
  type DirectorSelectionSnapshot,
} from "./director-selection.ts";
import { defaultRoleConfig } from "./roles.ts";

function rolesWith(provider: string, id: string, builderThinking = "high") {
  const cfg = defaultRoleConfig();
  return cfg.roles.map((role) => ({
    ...role,
    model: {
      provider,
      id: role.name === "builder" ? `${id}-b` : id,
      thinking: (role.name === "builder" ? builderThinking : role.model.thinking) as
        | "high"
        | "medium",
    },
  }));
}

function build(over?: {
  revision?: number;
  origin?: "profile" | "role-use" | "model-select" | "thinking-select";
  profile?: string | null;
  profileExplicit?: boolean;
  roles?: ReturnType<typeof rolesWith>;
  override?: Parameters<typeof buildDirectorSelection>[0]["override"];
  clamp?: Parameters<typeof buildDirectorSelection>[0]["clamp"];
}): DirectorSelectionSnapshot {
  const result = buildDirectorSelection({
    revision: over?.revision ?? 1,
    rootSessionId: "root-1",
    origin: over?.origin ?? "profile",
    profile: over && "profile" in over ? (over.profile ?? null) : "p1",
    profileExplicit: over?.profileExplicit ?? true,
    roles: over?.roles ?? rolesWith("p", "director"),
    ...(over?.override ? { override: over.override } : {}),
    ...(over?.clamp ? { clamp: over.clamp } : {}),
    at: 10,
  });
  assert.ok(result.ok, result.ok ? "" : result.error);
  return result.selection;
}

test("selection: resolves each role from the profile-overlaid roles", () => {
  const selection = build();
  assert.equal(selection.revision, 1);
  assert.equal(selection.profile, "p1");
  assert.equal(roleModelForSelection(selection, "director")?.id, "director");
  assert.equal(
    roleModelForSelection(selection, "builder")?.id,
    "director-b",
    "mixed-role profile keeps a distinct Builder model",
  );
  assert.equal(roleModelForSelection(selection, "ORCHESTRATOR")?.id, "director");
});

test("selection: role route applies X's model and thinking to every role", () => {
  const selection = build({
    origin: "role-use",
    override: { routing: { kind: "role", role: "builder" } },
  });
  for (const role of ["director", "planner", "reviewer", "orchestrator", "builder"]) {
    const model = roleModelForSelection(selection, role);
    assert.equal(model?.provider, "p");
    assert.equal(model?.id, "director-b");
    assert.equal(model?.thinking, "high");
  }
});

test("selection: model route preserves each role's thinking and clamps per model", () => {
  const selection = build({
    origin: "model-select",
    roles: rolesWith("p", "director", "medium"),
    override: { routing: { kind: "model", provider: "q", id: "qwen4" } },
    clamp: (_model, level) => (level === "xhigh" ? "high" : level),
  });
  assert.equal(roleModelForSelection(selection, "director")?.id, "qwen4");
  assert.equal(roleModelForSelection(selection, "builder")?.thinking, "medium");
  const clamped = build({
    origin: "thinking-select",
    override: { thinking: "xhigh" },
    clamp: (_model, level) => (level === "xhigh" ? "high" : level),
  });
  for (const role of ["director", "planner", "reviewer", "orchestrator", "builder"]) {
    assert.equal(
      roleModelForSelection(clamped, role)?.thinking,
      "high",
      "explicit thinking is clamped per model",
    );
  }
});

test("selection: unknown role route and empty roles are refused", () => {
  const unknown = buildDirectorSelection({
    revision: 1,
    rootSessionId: "root-1",
    origin: "role-use",
    profile: null,
    profileExplicit: true,
    roles: rolesWith("p", "m"),
    override: { routing: { kind: "role", role: "missing" } },
  });
  assert.equal(unknown.ok, false);
  const empty = buildDirectorSelection({
    revision: 1,
    rootSessionId: "root-1",
    origin: "profile-none",
    profile: null,
    profileExplicit: true,
    roles: [],
  });
  assert.equal(empty.ok, false);
});

test("selection: explicit none is a real profile choice and survives equality", () => {
  const none = build({
    origin: "profile",
    profile: null,
    profileExplicit: true,
  });
  assert.equal(none.profile, null);
  assert.equal(none.profileExplicit, true);
  assert.equal(
    sameDirectorSelection(none, { ...none, revision: 9, origin: "restore" }),
    true,
    "identical effective choice ignores revision/origin",
  );
  assert.equal(
    sameDirectorSelection(none, { ...none, profileExplicit: false }),
    false,
  );
});

test("selection: effective thinking is part of equality", () => {
  const base = build();
  const changed = build({
    origin: "thinking-select",
    override: { thinking: "low" },
  });
  assert.equal(
    sameDirectorSelection(base, changed),
    false,
    "same model with different thinking is a real change",
  );
  const copy = build({ revision: 4 });
  assert.equal(sameDirectorSelection(base, copy), true);
});

test("selection: parse validates bounded snapshot and rejects foreign data", () => {
  const selection = build();
  const parsed = parseDirectorSelection(selection);
  assert.equal(parsed.ok, true);
  assert.equal(parseDirectorSelection({ ...selection, version: 2 }).ok, false);
  assert.equal(parseDirectorSelection({ ...selection, roles: {} }).ok, false);
  assert.equal(
    parseDirectorSelection({
      ...selection,
      roles: { builder: { provider: "", id: "x" } },
    }).ok,
    false,
  );
  assert.equal(
    parseDirectorSelection({ ...selection, revision: -1 }).ok,
    false,
  );
});

test("selection: branch reader returns the newest valid entry", () => {
  const entries: Array<Record<string, unknown>> = [];
  const writer = {
    appendCustomEntry(customType: string, data?: unknown) {
      entries.push({ type: "custom", customType, data });
      return `e${entries.length}`;
    },
  };
  const first = build({ revision: 1 });
  const second = build({ revision: 2 });
  writeDirectorSelectionEntry(writer, first);
  writeDirectorSelectionEntry(writer, second);
  entries.push({
    type: "custom",
    customType: WORKFLOW_DIRECTOR_SELECTION_ENTRY,
    data: { version: 999 },
  });
  assert.equal(readDirectorSelectionFromBranch(entries)?.revision, 2);
  assert.equal(readDirectorSelectionFromBranch([]), undefined);
});

test("selection: outcome wording distinguishes applied/pending/refused", () => {
  const requested = { provider: "p", id: "m", thinking: "high" };
  assert.match(
    describeSelectionOutcome("builder", {
      ok: true,
      changed: true,
      outcome: "applied",
      from: "a/b",
      requested,
      applied: requested,
    }),
    /builder: p\/m \(high\).*from a\/b/,
  );
  assert.match(
    describeSelectionOutcome("builder", {
      ok: true,
      changed: false,
      outcome: "pending",
      from: "a/b",
      requested,
    }),
    /pending for its next eligible request/,
  );
  assert.match(
    describeSelectionOutcome("builder", {
      ok: false,
      changed: false,
      outcome: "refused",
      from: "a/b",
      requested,
      error: "registry miss",
    }),
    /refused .* kept a\/b \(registry miss\)/,
  );
  assert.equal(selectionModelLabel(undefined), "unknown");
});
