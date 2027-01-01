import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";

import workflowExtension from "./index.ts";
import {
  collectPlannotatorPackageDeclarations,
  isPlannotatorPackageEntry,
  isPlannotatorPackageSource,
  plannotatorDeclarationsFromSettings,
} from "./plannotator-detection.ts";
import { getUtcDateTimePrefix } from "./utils.ts";
import {
  fakeSdk,
  makeFakeCtx,
  makeSdkContractFakePi,
  registerFakePlannotatorHost,
  tmpProject,
} from "./test-support.ts";

test("PLannotator package matching is exact and supports object/version forms", () => {
  for (const source of [
    "npm:@plannotator/pi-extension",
    "npm:@plannotator/pi-extension@0.29.29",
    "npm:@plannotator/pi-extension@^0.29.29",
  ]) {
    assert.equal(isPlannotatorPackageSource(source), true, source);
  }
  assert.equal(
    isPlannotatorPackageEntry({ source: "npm:@plannotator/pi-extension@^0.29.29" }),
    true,
  );
  for (const source of [
    "@plannotator/pi-extension",
    "npm:@plannotator/pi-extension-extra",
    "npm:@plannotator/pi-extension@",
    "local:./plannotator",
    "npm:other-package",
  ]) {
    assert.equal(isPlannotatorPackageSource(source), false, source);
  }
});

test("scoped declarations include trusted project settings and fail closed otherwise", () => {
  const { root, cwd, agentDir } = tmpProject();
  try {
    fs.writeFileSync(
      path.join(agentDir, "settings.json"),
      JSON.stringify({ packages: ["npm:@plannotator/pi-extension"] }),
    );
    fs.mkdirSync(path.join(cwd, ".pi"), { recursive: true });
    fs.writeFileSync(
      path.join(cwd, ".pi", "settings.json"),
      JSON.stringify({
        packages: [{ source: "npm:@plannotator/pi-extension@^0.29.29" }],
      }),
    );
    const trusted = collectPlannotatorPackageDeclarations(cwd, agentDir, {
      projectTrusted: true,
    });
    assert.deepEqual(
      trusted.map((entry) => entry.scope).sort(),
      ["global", "project"],
    );
    const untrusted = collectPlannotatorPackageDeclarations(cwd, agentDir, {
      projectTrusted: false,
    });
    assert.deepEqual(untrusted.map((entry) => entry.scope), ["global"]);
    assert.equal(
      plannotatorDeclarationsFromSettings({ packages: [{ source: "npm:@plannotator/pi-extension@1.2.3" }] }).length,
      1,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

interface BootOptions {
  globalSettings?: Record<string, unknown>;
  projectSettings?: Record<string, unknown>;
  projectTrusted?: boolean;
  settings?: Record<string, unknown>;
  host?: "handled" | "silent" | "error" | "malformed" | "manual" | "none";
  detectionTimeoutMs?: number;
  hasUI?: boolean;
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
  const { root, cwd, agentDir } = tmpProject();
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
  if (over.projectSettings) {
    fs.mkdirSync(path.join(cwd, ".pi"), { recursive: true });
    fs.writeFileSync(
      path.join(cwd, ".pi", "settings.json"),
      JSON.stringify(over.projectSettings),
    );
  }
  const pi = makeSdkContractFakePi({ settings: over.settings ?? {} });
  let host: { requests: any[] } = { requests: [] };
  if (over.host === "manual") {
    pi.events.on("plannotator:request", (raw) => host.requests.push(raw));
  } else if (over.host === "malformed") {
    pi.events.on("plannotator:request", (raw) => {
      const request = raw as any;
      host.requests.push(request);
      if (request?.action === "plan-mode") {
        request.respond?.({ status: "handled", result: {} });
      }
    });
  } else if (over.host && over.host !== "none") {
    host = registerFakePlannotatorHost(pi, {
      statusResponse: over.host,
    });
  }
  const { sdk } = fakeSdk({});
  await workflowExtension(pi as never, {
    loadSdk: async () => sdk as never,
    selfExtensionPath: "/fake/index.ts",
    plannotatorDetectionTimeoutMs: over.detectionTimeoutMs ?? 30,
    plannotatorRequestTimeoutMs: 20,
    plannotatorRecoveryTimeoutMs: 20,
    isTerminalHost: () => true,
  });
  const made = makeFakeCtx({
    cwd,
    hasUI: over.hasUI ?? false,
    idle: true,
    projectTrusted: over.projectTrusted ?? true,
  });
  await pi.emit("session_start", { reason: "startup" }, made.ctx);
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

async function status(booted: Booted): Promise<string> {
  const start = booted.made.notifies.length;
  await booted.pi.commands.handoff.handler("", booted.made.ctx);
  return booted.made.notifies
    .slice(start)
    .map((entry) => entry.message)
    .join("\n");
}

async function triggerPlainHandoff(booted: Booted): Promise<void> {
  await booted.pi.commands.workflow.handler("", booted.made.ctx);
  const planPath = path.join(
    booted.cwd,
    ".pi",
    "plans",
    `${getUtcDateTimePrefix()}-detection.md`,
  );
  fs.mkdirSync(path.dirname(planPath), { recursive: true });
  const planText = "# Plan: detection fixture";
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
}

test("auto status uses a responsive handshake without listenerCount", async () => {
  const booted = await boot({ host: "handled" });
  try {
    assert.equal((booted.pi.events as any).listenerCount, undefined);
    const output = await status(booted);
    assert.match(output, /responsive plannotator:request plan-mode status handshake/);
    assert.match(output, /browser review \(Plannotator\)/);
  } finally {
    booted.cleanup();
  }
});

test("package configuration is routing evidence and still verifies a loaded host", async () => {
  const booted = await boot({
    host: "handled",
    globalSettings: {
      packages: ["npm:@plannotator/pi-extension"],
      workflow: { reviewMode: { enabled: false }, handoff: { mode: "auto" } },
    },
  });
  try {
    const output = await status(booted);
    assert.match(output, /configured in settings.packages/);
    assert.match(output, /responsive plannotator:request plan-mode status handshake/);
    assert.match(output, /browser review \(Plannotator\)/);
    assert.ok(booted.host.requests.some((request) => request.action === "plan-mode"));
  } finally {
    booted.cleanup();
  }
});

test("untrusted project declarations cannot enable a host", async () => {
  const booted = await boot({
    host: "none",
    projectTrusted: false,
    projectSettings: { packages: ["npm:@plannotator/pi-extension"] },
  });
  try {
    const output = await status(booted);
    assert.match(output, /no Plannotator host detected/);
    assert.match(output, /native questionnaire/);
    assert.equal(booted.host.requests.length, 0);
  } finally {
    booted.cleanup();
  }
});

test("silent, malformed, and error probes settle as native without a false host", async () => {
  for (const host of ["silent", "malformed", "error"] as const) {
    const booted = await boot({ host, detectionTimeoutMs: 20 });
    try {
      const output = await status(booted);
      assert.match(output, /native questionnaire/);
      assert.doesNotMatch(output, /responsive plannotator:request/);
    } finally {
      booted.cleanup();
    }
  }
});

test("concurrent status callers share one handshake and a delayed response wins", async () => {
  const booted = await boot({ host: "manual", detectionTimeoutMs: 100 });
  try {
    const first = status(booted);
    const second = status(booted);
    assert.equal(booted.host.requests.length, 1);
    booted.host.requests[0].respond({
      status: "handled",
      result: { phase: "idle" },
    });
    const [a, b] = await Promise.all([first, second]);
    assert.match(a, /responsive plannotator:request/);
    assert.match(b, /responsive plannotator:request/);
  } finally {
    booted.cleanup();
  }
});

test("late responses after timeout or shutdown do not mark a host active", async () => {
  const booted = await boot({ host: "manual", detectionTimeoutMs: 20 });
  try {
    const first = await status(booted);
    assert.doesNotMatch(first, /responsive plannotator:request/);
    booted.host.requests[0].respond({
      status: "handled",
      result: { phase: "idle" },
    });
    const second = status(booted);
    await new Promise((resolve) => setTimeout(resolve, 0));
    await booted.pi.emit("session_shutdown", {}, booted.made.ctx);
    booted.host.requests[1].respond({
      status: "handled",
      result: { phase: "idle" },
    });
    const secondOutput = await second;
    assert.doesNotMatch(secondOutput, /responsive plannotator:request/);
  } finally {
    booted.cleanup();
  }
});

test("native mode issues no detection probe", async () => {
  const booted = await boot({
    host: "handled",
    globalSettings: {
      workflow: { reviewMode: { enabled: false }, handoff: { mode: "native" } },
    },
  });
  try {
    const output = await status(booted);
    assert.match(output, /native questionnaire/);
    assert.equal(booted.host.requests.length, 0);
  } finally {
    booted.cleanup();
  }
});

test("auto handoff uses PLannotator when the handshake succeeds", async () => {
  const booted = await boot({ host: "handled", hasUI: true });
  try {
    await triggerPlainHandoff(booted);
    assert.ok(booted.host.requests.some((request) => request.action === "plan-review"));
  } finally {
    booted.cleanup();
  }
});

test("forced plannotator mode still attempts plan-review and falls back on timeout", async () => {
  const booted = await boot({
    host: "manual",
    hasUI: true,
    globalSettings: {
      workflow: { reviewMode: { enabled: false }, handoff: { mode: "plannotator" } },
    },
  });
  try {
    await triggerPlainHandoff(booted);
    assert.ok(booted.host.requests.some((request) => request.action === "plan-review"));
    assert.ok(
      booted.pi.entries.some(
        (entry) => entry.type === "workflow-handoff-plannotator-failed",
      ),
    );
  } finally {
    booted.cleanup();
  }
});
