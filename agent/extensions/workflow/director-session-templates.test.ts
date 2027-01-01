/**
 * M10 - Director session-scope templates shown with the roadmap approval.
 *
 * Facts are discovered, authorization is explicit, and a missing or
 * ungranted capability is reported honestly. Research egress is never implied
 * by the roadmap approval.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  DIRECTOR_SESSION_TEMPLATE_IDS,
  composeDirectorSessionTemplates,
  renderDirectorSessionTemplates,
} from "./director-session-templates.ts";

test("templates: all eight scopes are present in order", () => {
  const templates = composeDirectorSessionTemplates({});
  assert.deepEqual(
    templates.map((template) => template.id),
    [...DIRECTOR_SESSION_TEMPLATE_IDS],
  );
});

test("templates: missing facts are unknown, never guessed", () => {
  const templates = composeDirectorSessionTemplates({});
  assert.equal(templates.find((t) => t.id === "workspace")?.kind, "unknown");
  assert.equal(templates.find((t) => t.id === "provider-model")?.kind, "unknown");
  assert.match(
    templates.find((t) => t.id === "limits")?.value ?? "",
    /gate=unknown.*milestones=unknown/,
  );
  assert.equal(
    templates.find((t) => t.id === "research-egress")?.kind,
    "not-granted",
  );
});

test("templates: discovered facts and limits are shown", () => {
  const templates = composeDirectorSessionTemplates({
    cwd: "/workspace",
    agentDir: "/agent",
    model: { provider: "openai", id: "gpt-x" },
    limits: {
      gate: "roadmap",
      maxMilestones: 12,
      reviewRequired: true,
      stallTimeoutMs: 600_000,
    },
    roadmap: { milestoneCount: 3, machineChecks: true },
    exclusions: ["secrets/"],
  });
  const byId = (id: string) => templates.find((template) => template.id === id)!;
  assert.equal(byId("workspace").value, "/workspace");
  assert.equal(byId("environment").value, "isolated agent dir /agent");
  assert.equal(byId("provider-model").value, "openai/gpt-x");
  assert.match(byId("limits").value, /gate=roadmap · milestones≤12 · review=on · stall=10m/);
  assert.match(byId("verification").value, /roadmap=3 milestone\(s\) · machine checks present/);
  assert.match(byId("exclusions").value, /secrets\//);
});

test("templates: research egress is separate from the roadmap approval", () => {
  const notGranted = composeDirectorSessionTemplates({}).find(
    (template) => template.id === "research-egress",
  )!;
  assert.equal(notGranted.kind, "not-granted");
  assert.match(notGranted.value, /separate approval/);
  const granted = composeDirectorSessionTemplates({ researchEgress: true }).find(
    (template) => template.id === "research-egress",
  )!;
  assert.equal(granted.kind, "human-authorization");
});

test("templates: rendering is bounded and secret-free", () => {
  const templates = composeDirectorSessionTemplates({
    cwd: "/w",
    agentDir: "/a",
    model: { provider: "p", id: "m" },
    roadmap: { milestoneCount: 1 },
    exclusions: ["x".repeat(500)],
  });
  const lines = renderDirectorSessionTemplates(templates);
  assert.equal(lines.length, 8);
  for (const line of lines) {
    assert.ok(line.length <= 240, "each line is bounded");
    assert.doesNotMatch(line, /sk-[A-Za-z0-9]{6,}|Bearer\s/);
  }
});

