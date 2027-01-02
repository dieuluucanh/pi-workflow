/**
 * M12 - isolated read-only Researcher leaf.
 *
 * The role profile, identity binding, read policy and typed report are real
 * modules; the SDK boundary is the same controllable double the isolated
 * session suite uses. Disabled policy must load no SDK at all.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";

import {
  createResearcherIdentity,
  createResearcherLeaf,
  parseResearcherReport,
  researcherRead,
  researcherRoleProfile,
  researcherTreeNode,
  RESEARCHER_TOOL_ALLOWLIST,
} from "./researcher-leaf.ts";
import { tmpProject } from "./test-support.ts";
import {
  projectWorktreeTree,
  validateNodeRecord,
  WORKTREE_CHILD_ROLES,
} from "./worktree-model.ts";
import {
  createResearchRegistry,
  recordResearchSource,
  researchArtifactRoot,
  type ResearchRegistry,
} from "./research-evidence.ts";
import { RESEARCH_BUDGET_CEILINGS, type ResearchBudget } from "./research-quality.ts";

const MODEL = { provider: "p", id: "m", thinking: "high" };

function fakeSession(activeTools: string[] | undefined) {
  return {
    subscribe: () => () => {},
    prompt: async () => {},
    followUp: async () => {},
    abort: async () => {},
    isStreaming: false,
    dispose: () => {},
    ...(activeTools === undefined
      ? {}
      : { getActiveToolNames: () => [...activeTools] }),
  };
}

function makeSdk(over: { activeTools?: (opts: any) => string[]; runtime?: unknown } = {}) {
  const captured: { loaderOptions?: any; sessionOptions?: any; createCalls: number } = {
    createCalls: 0,
  };
  const settingsManager = {
    getRetrySettings: () => ({ enabled: true, maxRetries: 3, baseDelayMs: 2_000, maxAgentDelayMs: 60_000 }),
    applyOverrides: () => {},
  };
  const sdk = {
    ModelRuntime: { create: async () => over.runtime ?? {} },
    DefaultResourceLoader: class {
      constructor(opts: any) {
        captured.loaderOptions = opts;
      }
      async reload() {}
    },
    SessionManager: { inMemory: () => ({}) },
    SettingsManager: {
      create: () => {
        throw new Error("file settings must never be read");
      },
      inMemory: () => settingsManager,
    },
    createAgentSession: async (opts: any) => {
      captured.createCalls += 1;
      captured.sessionOptions = opts;
      const active = over.activeTools
        ? over.activeTools(opts)
        : [...((opts.tools as string[]) ?? [])];
      return { session: fakeSession(active), extensionsResult: { extensions: [] } };
    },
  };
  return { sdk, captured };
}

function leafInput(over: Record<string, unknown> = {}) {
  const identity = createResearcherIdentity({
    phase: "execution",
    rootSessionId: "root-1",
    runId: "run-1",
    goalRevision: 1,
    milestoneRef: "2",
    attemptId: "attempt-1",
  });
  assert.equal(identity.ok, true);
  return {
    identity: (identity as any).identity,
    question: "Which module owns the settle hook?",
    cwd: "/proj",
    agentDir: "/agent",
    modelRef: MODEL,
    findModel: () => ({ provider: "p", id: "m" }),
    ...over,
  } as Parameters<typeof createResearcherLeaf>[0];
}

test("researcher: disabled by default loads no SDK and starts nothing", async () => {
  let loads = 0;
  const result = await createResearcherLeaf(
    leafInput({
      loadSdk: async () => {
        loads += 1;
        return makeSdk().sdk;
      },
    }),
  );
  assert.equal(result.ok, false);
  assert.match(String(result.error), /disabled until retrieval is qualified/);
  assert.equal(loads, 0, "no SDK is loaded while the policy is off");
});

test("researcher: the real factory creates a leaf with the exact allowlist", async () => {
  const { sdk, captured } = makeSdk();
  const result = await createResearcherLeaf(
    leafInput({
      profile: researcherRoleProfile({ policyEnabled: true }),
      loadSdk: async () => sdk,
    }),
  );
  assert.equal(result.ok, true, result.error);
  assert.deepEqual(captured.sessionOptions?.tools, [...RESEARCHER_TOOL_ALLOWLIST]);
  assert.deepEqual(
    (captured.sessionOptions?.customTools as any[]).map((tool) => tool.name).sort(),
    ["research_read", "research_report"],
  );
  assert.equal(captured.loaderOptions?.noExtensions, true);
  const context = (captured.loaderOptions?.appendSystemPrompt as string[]).join("\n");
  assert.match(context, /## Question/);
  assert.match(context, /Which module owns the settle hook\?/);
  assert.match(context, /researcher \(milestone 2, attempt attempt-1\)/);
});

test("researcher: a tool added by an ambient extension is refused", async () => {
  const { sdk } = makeSdk({
    activeTools: (opts) => [...((opts.tools as string[]) ?? []), "bash"],
  });
  const result = await createResearcherLeaf(
    leafInput({
      profile: researcherRoleProfile({ policyEnabled: true }),
      loadSdk: async () => sdk,
    }),
  );
  assert.equal(result.ok, false);
  assert.match(String(result.error), /bash|unexpected/i);
});

test("researcher: an invalid model configuration is refused", async () => {
  const { sdk } = makeSdk();
  const result = await createResearcherLeaf(
    leafInput({
      profile: researcherRoleProfile({ policyEnabled: true }),
      findModel: () => undefined,
      loadSdk: async () => sdk,
    }),
  );
  assert.equal(result.ok, false);
  assert.match(String(result.error), /model/i);
});

test("researcher: stale lineage is refused before any session", async () => {
  const stale = createResearcherIdentity({
    phase: "pre-run",
    rootSessionId: "root-1",
    draftGeneration: 2,
    currentDraftGeneration: 3,
  });
  assert.equal(stale.ok, false);
  assert.equal((stale as any).code, "stale");
  const missingAttempt = createResearcherIdentity({
    phase: "execution",
    rootSessionId: "root-1",
    runId: "run-1",
    goalRevision: 1,
    milestoneRef: "2",
  });
  assert.equal(missingAttempt.ok, false);
});

test("researcher: the read policy filters sensitive, excluded and outside paths", () => {
  const { cwd, agentDir } = tmpProject();
  fs.writeFileSync(path.join(cwd, "src.ts"), "export const x = 1;\n");
  fs.writeFileSync(path.join(cwd, ".env"), "SECRET=1\n");
  fs.mkdirSync(path.join(cwd, "node_modules"), { recursive: true });
  fs.writeFileSync(path.join(cwd, "node_modules", "x.js"), "x\n");
  const outside = path.join(path.dirname(cwd), "outside.ts");
  fs.writeFileSync(outside, "x\n");
  const read = (filePath: string) =>
    researcherRead({ filePath, cwd, agentDir, trusted: true });
  assert.equal(read("src.ts").allowed, true);
  assert.equal(read(".env").allowed, false);
  assert.equal(read("node_modules/x.js").allowed, false);
  assert.equal(read("../outside.ts").allowed, false);
  assert.equal(read("missing.ts").allowed, false);
});

test("researcher: only evidenced typed reports are accepted", () => {
  const valid = parseResearcherReport(
    [
      "## Question",
      "Where is the settle hook?",
      "## Findings",
      "- index.ts owns it | index.ts:1234 | high",
      "## Uncertainties",
      "- nested paths are not covered",
    ].join("\n"),
  );
  assert.equal(valid.ok, true);
  if (valid.ok) {
    assert.equal(valid.report.findings.length, 1);
    assert.equal(valid.report.findings[0]!.confidence, "high");
    assert.deepEqual(valid.report.findings[0]!.evidence, ["index.ts:1234"]);
  }
  assert.equal(
    parseResearcherReport("## Question\nq\n## Findings\n- unsourced claim").ok,
    false,
  );
  assert.equal(parseResearcherReport("## Findings\n- a | b").ok, false);
  assert.equal(
    parseResearcherReport(
      "## Question\nq\n## Findings\n- a | b\n- key sk-live-abcdef",
    ).ok,
    false,
  );
});

test("researcher: the tree projection is a valid depth-one read-only node", () => {
  const identity = createResearcherIdentity({
    phase: "execution",
    rootSessionId: "root-1",
    runId: "run-1",
    goalRevision: 1,
    milestoneRef: "2",
    attemptId: "attempt-1",
  }) as any;
  const node = researcherTreeNode({
    identity: identity.identity,
    rootId: "root-1",
    parentNodeId: "root",
    cwd: "/proj",
    sessionId: "session-abc",
    at: 5,
  });
  const validated = validateNodeRecord(node);
  assert.equal(validated.ok, true, (validated as any).error);
  const value = (validated as any).value;
  assert.equal(value.role, "researcher");
  assert.match(value.nodeId, /^researcher-[0-9a-f]{6}$/);
  assert.equal(value.parentNodeId, "root");
  assert.equal(value.status, "running");
  assert.deepEqual(WORKTREE_CHILD_ROLES.researcher, [], "a researcher owns no children");

  const root = validateNodeRecord({
    ...node,
    nodeId: "root",
    parentNodeId: undefined,
    role: "root",
    title: "Director root",
    task: "root",
  });
  assert.equal(root.ok, true, (root as any).error);
  const tree = projectWorktreeTree([(root as any).value, value]);
  const researcherRow = tree.rows.find(
    (entry: any) => entry.node.role === "researcher",
  );
  assert.ok(researcherRow, "the leaf is visible in the tree");
  assert.equal((researcherRow as any).depth, 1, "depth one under the root");
});

function sourceRegistry(): { registry: ResearchRegistry; sourceId: string } {
  const recorded = recordResearchSource(createResearchRegistry({ projectId: "p" }), {
    url: "https://docs.example.com/page",
    title: "Docs",
    body: "the settle hook runs after the tool result",
    retrievedAt: 100,
  });
  assert.equal(recorded.ok, true);
  return { registry: (recorded as any).registry, sourceId: (recorded as any).source.sourceId };
}

test("research: without an approved transport nothing is enabled", async () => {
  const { sdk, captured } = makeSdk();
  const result = await createResearcherLeaf(
    leafInput({
      profile: researcherRoleProfile({ policyEnabled: true }),
      loadSdk: async () => sdk,
    }),
  );
  assert.equal(result.ok, true, result.error);
  assert.equal(
    (captured.sessionOptions?.tools as string[]).includes("research_fetch"),
    false,
  );
  assert.deepEqual(
    (captured.sessionOptions?.customTools as any[]).map((tool) => tool.name),
    ["research_read", "research_report"],
  );
});

test("research: an approved fetch registers a source; a disallowed host never reaches transport", async () => {
  const fetched: string[] = [];
  const { sdk, captured } = makeSdk();
  const result = await createResearcherLeaf(
    leafInput({
      profile: researcherRoleProfile({ policyEnabled: true }),
      loadSdk: async () => sdk,
      research: {
        approvedHosts: ["docs.example.com"],
        transport: {
          id: "fixture",
          tools: ["fetch"],
          async fetch(input: { url: string }) {
            fetched.push(input.url);
            if (input.url.includes("redirect")) {
              return { url: "https://evil.example.net/x", body: "redirected" };
            }
            return {
              url: input.url,
              title: "Docs",
              body: "the settle hook runs after the tool result",
            };
          },
        },
      },
    }),
  );
  assert.equal(result.ok, true, result.error);
  const tools = captured.sessionOptions?.customTools as any[];
  const fetchTool = tools.find((tool) => tool.name === "research_fetch");
  assert.ok(fetchTool, "the approved transport enables the fetch tool");

  const blocked = await fetchTool.execute("c1", { url: "https://evil.example.net/x" });
  assert.equal(blocked.isError, true);
  assert.match(blocked.content[0].text, /unapproved-host/);
  assert.equal(fetched.length, 0, "the transport was never called");

  const redirected = await fetchTool.execute("c2", {
    url: "https://docs.example.com/redirect",
  });
  assert.equal(redirected.isError, true);
  assert.match(redirected.content[0].text, /redirect/);

  const ok = await fetchTool.execute("c3", { url: "https://docs.example.com/page" });
  assert.equal(ok.isError, undefined);
  assert.match(ok.content[0].text, /^Registered src-[0-9a-f]{12}: Docs/);
  assert.match(String(ok.details.digest), /^[0-9a-f]{64}$/);
});

test("research: a fabricated citation refuses the report; a real one is stored", async () => {
  const { agentDir } = tmpProject();
  const { registry, sourceId } = sourceRegistry();
  const { sdk, captured } = makeSdk();
  const result = await createResearcherLeaf(
    leafInput({
      agentDir,
      profile: researcherRoleProfile({ policyEnabled: true }),
      loadSdk: async () => sdk,
      research: {
        registry,
        artifact: { projectId: "p", branchId: "b" },
      },
    }),
  );
  assert.equal(result.ok, true, result.error);
  const reportTool = (captured.sessionOptions?.customTools as any[]).find(
    (tool) => tool.name === "research_report",
  );
  const report = (citation: string) =>
    [
      "## Question",
      "Where is the settle hook?",
      "## Findings",
      "- index.ts owns it | index.ts:1234 | high",
      "## Citations",
      `- ${citation}`,
    ].join("\n");
  const fabricated = await reportTool.execute("r1", {
    report: report("src-000000000000"),
  });
  assert.equal(fabricated.isError, true);
  assert.match(fabricated.content[0].text, /fabricated/);
  const real = await reportTool.execute("r2", { report: report(sourceId) });
  assert.equal(real.isError, undefined, JSON.stringify(real));
  const root = researchArtifactRoot({ agentDir, projectId: "p" });
  const files = fs.readdirSync(path.join(root, "b"));
  assert.equal(files.length, 1, "the report artifact was stored outside the repository");
  assert.equal(path.join(root, "b").startsWith(agentDir), true);
});

test("research: retrieval budget is checked before every fetch", async () => {
  let fetches = 0;
  const usage: Array<Record<string, unknown>> = [];
  const { sdk, captured } = makeSdk();
  const result = await createResearcherLeaf(
    leafInput({
      profile: researcherRoleProfile({ policyEnabled: true }),
      loadSdk: async () => sdk,
      research: {
        approvedHosts: ["docs.example.com"],
        budget: { ...RESEARCH_BUDGET_CEILINGS.quick, calls: 1, retrievals: 1 },
        onUsage: (delta: Partial<ResearchBudget>) => usage.push(delta),
        transport: {
          id: "fixture",
          tools: ["fetch"],
          async fetch(input: { url: string }) {
            fetches += 1;
            return { url: input.url, body: "synthetic source" };
          },
        },
      },
    }),
  );
  assert.equal(result.ok, true, result.error);
  const fetchTool = (captured.sessionOptions?.customTools as any[]).find(
    (tool) => tool.name === "research_fetch",
  );
  const first = await fetchTool.execute("budget-1", { url: "https://docs.example.com/one" });
  assert.equal(first.isError, undefined);
  const second = await fetchTool.execute("budget-2", { url: "https://docs.example.com/two" });
  assert.equal(second.isError, true);
  assert.match(second.content[0].text, /budget is exhausted/);
  assert.equal(fetches, 1);
  assert.equal(usage.length, 1);
  assert.equal(usage[0]!.retrievals, 1);
});

