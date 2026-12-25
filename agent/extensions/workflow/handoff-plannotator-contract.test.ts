import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";

import workflowExtension from "./index.ts";
import { createHandoffDecision } from "./handoff-routing.ts";
import { getUtcDateTimePrefix, planHash } from "./utils.ts";
import {
  fakeSdk,
  makeFakeCtx,
  makeSdkContractFakePi,
  registerFakePlannotatorHost,
  tmpProject,
} from "./test-support.ts";

const REVIEW_ID = "review-1";
const DEFER_EXECUTION = {
  answers: [{ answer: "Decide later (stay in Plan)" }],
};

interface BootOptions {
  root?: string;
  cwd?: string;
  agentDir?: string;
  branch?: any[];
  reason?: "startup" | "reload";
  hasUI?: boolean;
  reviewStatus?: unknown;
  globalSettings?: Record<string, unknown>;
}

interface Booted {
  root: string;
  cwd: string;
  agentDir: string;
  pi: ReturnType<typeof makeSdkContractFakePi>;
  made: ReturnType<typeof makeFakeCtx>;
  host: { requests: any[] };
  cleanup(): void;
}

async function boot(over: BootOptions = {}): Promise<Booted> {
  const madePaths = over.root
    ? { root: over.root, cwd: over.cwd!, agentDir: over.agentDir! }
    : tmpProject();
  const { root, cwd, agentDir } = madePaths;
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  fs.writeFileSync(
    path.join(agentDir, "settings.json"),
    JSON.stringify(
      over.globalSettings ?? {
        workflow: {
          reviewMode: { enabled: false },
          handoff: { mode: "auto" },
        },
      },
    ),
  );
  const pi = makeSdkContractFakePi({ settings: {} });
  const host = registerFakePlannotatorHost(pi, {
    reviewId: REVIEW_ID,
    reviewStatus: over.reviewStatus,
  });
  const { sdk } = fakeSdk({});
  await workflowExtension(pi as never, {
    loadSdk: async () => sdk as never,
    selfExtensionPath: "/fake/index.ts",
    plannotatorDetectionTimeoutMs: 30,
    plannotatorRequestTimeoutMs: 20,
    plannotatorRecoveryTimeoutMs: 30,
    isTerminalHost: () => true,
  });
  const made = makeFakeCtx({
    cwd,
    hasUI: over.hasUI ?? true,
    idle: true,
    branch: over.branch ?? [],
    customAnswer: DEFER_EXECUTION,
  });
  await pi.emit(
    "session_start",
    { reason: over.reason ?? "startup" },
    made.ctx,
  );
  return {
    root,
    cwd,
    agentDir,
    pi,
    made,
    host,
    cleanup() {
      fs.rmSync(root, { recursive: true, force: true });
      if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previous;
    },
  };
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 1000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for condition");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function triggerPlainHandoff(
  booted: Booted,
): Promise<{ planPath: string; planText: string }> {
  await booted.pi.commands.workflow.handler("", booted.made.ctx);
  const planPath = path.join(
    booted.cwd,
    ".pi",
    "plans",
    `${getUtcDateTimePrefix()}-contract.md`,
  );
  fs.mkdirSync(path.dirname(planPath), { recursive: true });
  const planText = "# Plan: contract fixture";
  fs.writeFileSync(planPath, planText, "utf8");
  await booted.pi.emit(
    "tool_result",
    { toolName: "write", isError: false, input: { path: planPath } },
    booted.made.ctx,
  );
  await booted.pi.emit(
    "agent_end",
    {
      type: "agent_end",
      willRetry: false,
      messages: [
        { role: "assistant", content: [{ type: "text", text: planText }] },
      ],
    },
    booted.made.ctx,
  );
  return { planPath, planText };
}

function approvedEntries(booted: Booted): any[] {
  return booted.pi.entries.filter((entry) => entry.type === "workflow-handoff-approved");
}

function recoveryEntries(booted: Booted): any[] {
  return booted.pi.entries.filter((entry) => entry.type === "workflow-handoff-recovery");
}

function recoveryBranch(planPath: string, planText: string): any[] {
  const created = createHandoffDecision({
    planPath,
    planHash: planHash(planText),
    sessionRef: "fake-session",
    reviewCycleId: 1,
    source: "auto",
    presenter: "browser",
    reviewOwned: false,
    now: Date.now(),
  });
  if (!created.ok) throw new Error(created.error);
  return [
    {
      type: "custom",
      customType: "workflow",
      data: {
        enabled: true,
        awaitingDecision: true,
        awaitingDecisionAt: Date.now(),
        lastReviewId: REVIEW_ID,
        pendingHandoffPlanPath: planPath,
        pendingHandoffPlanHash: planHash(planText),
        pendingHandoffRequestId: "request-1",
        pendingHandoffSource: "auto",
        pendingHandoffCycleId: 1,
        pendingHandoffReviewUrl: null,
        pendingHandoffReviewOwned: false,
        pendingHandoffDecision: created.decision,
        planHandoffPhase: "pending",
        planFile: planPath,
        todos: [],
      },
    },
  ];
}

test("live approval uses the pending path and verifies an annotated saved snapshot", async () => {
  const booted = await boot();
  try {
    const { planPath, planText } = await triggerPlainHandoff(booted);
    const otherPath = path.join(booted.cwd, ".pi", "plans", `${getUtcDateTimePrefix()}-other.md`);
    fs.writeFileSync(otherPath, "# Plan: unrelated current file", "utf8");
    await booted.pi.emit(
      "tool_result",
      { toolName: "write", isError: false, input: { path: otherPath } },
      booted.made.ctx,
    );
    const feedback = "Approved with feedback";
    const savedPath = path.join(booted.root, "saved-approved.md");
    fs.writeFileSync(savedPath, `${planText}\n\n---\n\n${feedback}`, "utf8");
    booted.pi.events.emit("plannotator:review-result", {
      reviewId: REVIEW_ID,
      approved: true,
      feedback,
      savedPath,
    });
    await waitFor(() => approvedEntries(booted).length === 1);
    assert.equal(approvedEntries(booted)[0].data.planPath, planPath);
    assert.notEqual(approvedEntries(booted)[0].data.planPath, otherPath);
  } finally {
    booted.cleanup();
  }
});

test("conflicting or missing snapshots cannot approve or execute", async () => {
  for (const mode of ["conflict", "missing"] as const) {
    const booted = await boot();
    try {
      const { planPath, planText } = await triggerPlainHandoff(booted);
      let savedPath: string | undefined;
      if (mode === "conflict") {
        savedPath = path.join(booted.root, "conflict.md");
        fs.writeFileSync(savedPath, "# Plan: different reviewed content", "utf8");
      } else {
        fs.rmSync(planPath, { force: true });
      }
      booted.pi.events.emit("plannotator:review-result", {
        reviewId: REVIEW_ID,
        approved: true,
        savedPath,
      });
      await new Promise((resolve) => setTimeout(resolve, 60));
      assert.equal(approvedEntries(booted).length, 0, mode);
      assert.equal(
        booted.pi.sent.some((entry) =>
          String(entry.content).includes("Execute the plan"),
        ),
        false,
        mode,
      );
      assert.ok(planText.length > 0);
    } finally {
      booted.cleanup();
    }
  }
});

test("stale review IDs and duplicate decisions cannot approve twice", async () => {
  const booted = await boot();
  try {
    const { planPath, planText } = await triggerPlainHandoff(booted);
    booted.pi.events.emit("plannotator:review-result", {
      reviewId: "stale-review",
      approved: true,
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(approvedEntries(booted).length, 0);
    const savedPath = path.join(booted.root, "valid.md");
    fs.writeFileSync(savedPath, planText, "utf8");
    const event = { reviewId: REVIEW_ID, approved: true, savedPath };
    booted.pi.events.emit("plannotator:review-result", event);
    booted.pi.events.emit("plannotator:review-result", event);
    await waitFor(() => approvedEntries(booted).length === 1);
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(approvedEntries(booted).length, 1);
    assert.equal(approvedEntries(booted)[0].data.planPath, planPath);
  } finally {
    booted.cleanup();
  }
});

test("reload recovery applies a completed saved snapshot passively", async () => {
  const paths = tmpProject();
  const planPath = path.join(paths.cwd, ".pi", "plans", `${getUtcDateTimePrefix()}-recovery.md`);
  fs.mkdirSync(path.dirname(planPath), { recursive: true });
  const planText = "# Plan: recovery fixture";
  fs.writeFileSync(planPath, planText, "utf8");
  const feedback = "Recovered approval";
  const savedPath = path.join(paths.root, "recovered.md");
  fs.writeFileSync(savedPath, `${planText}\n\n---\n\n${feedback}`, "utf8");
  const booted = await boot({
    ...paths,
    reason: "reload",
    hasUI: false,
    branch: recoveryBranch(planPath, planText),
    reviewStatus: {
      status: "completed",
      approved: true,
      feedback,
      savedPath,
    },
  });
  try {
    await waitFor(() => approvedEntries(booted).length === 1);
    assert.equal(approvedEntries(booted)[0].data.planPath, planPath);
    assert.equal(approvedEntries(booted)[0].data.via, "recovery");
    assert.equal(booted.made.customs.length, 0);
    assert.equal(
      booted.pi.sent.some((entry) => String(entry.content).includes("Execute the plan")),
      false,
    );
  } finally {
    booted.cleanup();
  }
});

test("reload recovery clears a conflicting snapshot without approval", async () => {
  const paths = tmpProject();
  const planPath = path.join(paths.cwd, ".pi", "plans", `${getUtcDateTimePrefix()}-bad-recovery.md`);
  fs.mkdirSync(path.dirname(planPath), { recursive: true });
  const planText = "# Plan: recovery fixture";
  fs.writeFileSync(planPath, planText, "utf8");
  const savedPath = path.join(paths.root, "bad-recovery.md");
  fs.writeFileSync(savedPath, "# Plan: changed after review", "utf8");
  const booted = await boot({
    ...paths,
    reason: "reload",
    hasUI: false,
    branch: recoveryBranch(planPath, planText),
    reviewStatus: {
      status: "completed",
      approved: true,
      savedPath,
    },
  });
  try {
    await waitFor(() => recoveryEntries(booted).some((entry) => entry.data.action === "clear"));
    assert.equal(approvedEntries(booted).length, 0);
    assert.equal(booted.made.customs.length, 0);
  } finally {
    booted.cleanup();
  }
});
