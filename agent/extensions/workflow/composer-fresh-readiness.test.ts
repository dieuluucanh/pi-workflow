/**
 * Fresh-session composer readiness (Desktopp prompt-refinement follow-up).
 *
 * The reported failure: a brand-new session published every Workflow
 * contribution except the refine control, so `/prompt` was refused and the
 * draft stayed unchanged. The control only appeared after a manual
 * `/prompt-refine`, because the composer adapter was created lazily by that
 * command instead of during `session_start`.
 *
 * These tests boot the REAL extension entrypoint and assert the fresh-session
 * state directly. Nothing here invokes `/prompt-refine`, and nothing performs
 * provider work: publication must be passive.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import workflowExtension from "./index.ts";
import {
  COMPOSER_CONTROL_KIND,
  COMPOSER_TRANSFORM_EVENTS,
  COMPOSER_TRANSFORM_VERSION,
  type ComposerTransformBinding,
} from "./composer-transform.ts";
import { COMPOSER_PUBLIC_COMMAND } from "./composer-transform-adapter.ts";
import {
  HOST_CONTRIBUTION_VERSION,
  parseContributionEnvelope,
  type Contribution,
} from "./host-contributions.ts";
import { CONTRIBUTION_EVENTS } from "./host-contributions-publisher.ts";
import { makeFakeCtx, makeFakePi } from "./test-support.ts";

const HOST_BINDING: ComposerTransformBinding = {
  sessionId: "session-fresh",
  epoch: 3,
  bindingId: "host-00112233445566778899aabbccddeeff",
  hostGeneration: 3,
};

interface Booted {
  pi: ReturnType<typeof makeFakePi>;
  published(): Contribution[];
  cleanup(): void;
}

function tmpProject(): { root: string; cwd: string; agentDir: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wf-fresh-readiness-"));
  const cwd = path.join(root, "project");
  const agentDir = path.join(root, "agent");
  fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(agentDir, { recursive: true });
  return { root, cwd, agentDir };
}

/**
 * Boots the real factory, then emits the host hello the way Desktop does:
 * generic capabilities first (which is what the publisher listens for), then
 * the dedicated composer-transform hello. No session command is run.
 */
async function boot(options: { binding?: ComposerTransformBinding | null } = {}): Promise<Booted> {
  const { root, cwd, agentDir } = tmpProject();
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const pi = makeFakePi();

  const envelopes: Contribution[][] = [];
  pi.events.on(CONTRIBUTION_EVENTS.update, (payload) => {
    const parsed = parseContributionEnvelope(payload);
    if (parsed.ok) envelopes.push([...parsed.value.envelope.contributions]);
    return undefined;
  });

  await workflowExtension(pi as never, {
    selfExtensionPath: "/fake/workflow/index.ts",
    plannotatorRequestTimeoutMs: 20,
    plannotatorRecoveryTimeoutMs: 20,
    isTerminalHost: () => true,
  });
  const made = makeFakeCtx({ cwd, hasUI: false, idle: true });
  await pi.emit("session_start", { reason: "startup" }, made.ctx);

  const binding = options.binding === undefined ? HOST_BINDING : options.binding;
  pi.events.emit(CONTRIBUTION_EVENTS.hello, {
    contractVersion: HOST_CONTRIBUTION_VERSION,
    kinds: [COMPOSER_CONTROL_KIND],
    slots: ["composer-actions"],
    ...(binding === null
      ? {}
      : {
          composerTransform: {
            contractVersion: COMPOSER_TRANSFORM_VERSION,
            kinds: [COMPOSER_CONTROL_KIND],
            slots: ["composer-actions"],
            icons: ["sparkles"],
            togglelessControls: true,
            ...(binding ? { binding } : {}),
          },
        }),
  });

  return {
    pi,
    published: () => envelopes.at(-1) ?? [],
    cleanup() {
      try {
        fs.rmSync(root, { recursive: true, force: true });
      } catch {
        /* best effort */
      }
      if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previous;
    },
  };
}

const controls = (contributions: readonly Contribution[]) =>
  contributions.filter((entry) => entry.kind === COMPOSER_CONTROL_KIND);

test("fresh session: the refine control is published with no prior command", async () => {
  const booted = await boot();
  try {
    const published = booted.published();
    assert.ok(published.length > 0, "a fresh session must publish its contributions");
    const refine = controls(published);
    assert.equal(refine.length, 1, "exactly one refine control");
    const control = refine[0];
    assert.ok(control && control.kind === COMPOSER_CONTROL_KIND);
    if (!control || control.kind !== COMPOSER_CONTROL_KIND) return;
    assert.equal(control.checked, false, "the one-shot arm starts off");
    assert.equal(control.enabled, true);
    assert.equal(control.behavior, "one-shot-return");
    assert.equal(control.operation.publicCommand, COMPOSER_PUBLIC_COMMAND);
    // The legacy toggle command is gone; the companion remains internal.
    assert.equal(booted.pi.commands["prompt-refine"], undefined);
  } finally {
    booted.cleanup();
  }
});

test("fresh session: publication starts no provider, session or editor write", async () => {
  const booted = await boot();
  try {
    assert.deepEqual(booted.pi.sent, [], "no parent turn");
    // Publication may record its own shell-guard reset (pre-existing lifecycle
    // bookkeeping); what must never appear is a prompt or a composer write.
    const kinds = booted.pi.entries.map((entry) => entry.type);
    assert.ok(
      kinds.every((kind) => !/prompt|composer|message/i.test(String(kind))),
      `no prompt/composer entry: ${kinds.join(",")}`,
    );
    assert.equal(booted.pi.timeline.filter((item) => item.kind === "send").length, 0);
  } finally {
    booted.cleanup();
  }
});

test("old host without the capability publishes no refine control", async () => {
  const booted = await boot({ binding: null });
  try {
    const published = booted.published();
    assert.equal(controls(published).length, 0, "an old host gets its status fallback only");
    assert.ok(published.length > 0, "the rest of the contribution set still publishes");
  } finally {
    booted.cleanup();
  }
});

test("a late capability hello still yields the control once", async () => {
  const booted = await boot({ binding: null });
  try {
    assert.equal(controls(booted.published()).length, 0);
    booted.pi.events.emit(CONTRIBUTION_EVENTS.hello, {
      contractVersion: HOST_CONTRIBUTION_VERSION,
      kinds: [COMPOSER_CONTROL_KIND],
      slots: ["composer-actions"],
      composerTransform: {
        contractVersion: COMPOSER_TRANSFORM_VERSION,
        kinds: [COMPOSER_CONTROL_KIND],
        slots: ["composer-actions"],
        icons: ["sparkles"],
            togglelessControls: true,
        binding: HOST_BINDING,
      },
    });
    assert.equal(controls(booted.published()).length, 1, "no duplicate control on re-hello");
    // A repeated hello with the same binding is idempotent.
    booted.pi.events.emit(CONTRIBUTION_EVENTS.hello, {
      contractVersion: HOST_CONTRIBUTION_VERSION,
      kinds: [COMPOSER_CONTROL_KIND],
      slots: ["composer-actions"],
      composerTransform: {
        contractVersion: COMPOSER_TRANSFORM_VERSION,
        kinds: [COMPOSER_CONTROL_KIND],
        slots: ["composer-actions"],
        icons: ["sparkles"],
            togglelessControls: true,
        binding: HOST_BINDING,
      },
    });
    assert.equal(controls(booted.published()).length, 1);
  } finally {
    booted.cleanup();
  }
});

test("the adapter rebinds to the session instead of keeping a stale context", async () => {
  const booted = await boot();
  try {
    const first = controls(booted.published());
    assert.equal(first.length, 1);
    // A second session_start (reload/fork) must not leak a second adapter or
    // duplicate the control; the fresh publication still carries exactly one.
    const made = makeFakeCtx({ cwd: os.tmpdir(), hasUI: false, idle: true });
    await booted.pi.emit("session_start", { reason: "reload" }, made.ctx);
    booted.pi.events.emit(CONTRIBUTION_EVENTS.hello, {
      contractVersion: HOST_CONTRIBUTION_VERSION,
      kinds: [COMPOSER_CONTROL_KIND],
      slots: ["composer-actions"],
      composerTransform: {
        contractVersion: COMPOSER_TRANSFORM_VERSION,
        kinds: [COMPOSER_CONTROL_KIND],
        slots: ["composer-actions"],
        icons: ["sparkles"],
            togglelessControls: true,
        binding: HOST_BINDING,
      },
    });
    assert.equal(controls(booted.published()).length, 1);
  } finally {
    booted.cleanup();
  }
});
