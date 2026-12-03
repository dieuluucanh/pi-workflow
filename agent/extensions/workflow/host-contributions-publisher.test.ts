/**
 * Contribution publisher tests (step 7).
 *
 * The publisher is the only extension-side writer of the generic contract. It
 * must negotiate before speaking, publish valid bounded envelopes, withdraw
 * removed ids, and stay silent (with a fallback) on an older host.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  CONTRIBUTION_EVENTS,
  createContributionPublisher,
} from "./host-contributions-publisher.ts";
import {
  HOST_CONTRIBUTION_VERSION,
  type Contribution,
  type ContributionEnvelope,
} from "./host-contributions.ts";
import { makeFakeClock } from "./test-support-ports.ts";

const status = (id: string, text: string): Contribution => ({
  id,
  kind: "status",
  slot: "status",
  text,
  tone: "neutral",
  order: 0,
});

const mode = (label: string): Contribution => ({
  id: "mode",
  kind: "mode",
  slot: "mode",
  label,
  tone: "accent",
  order: -10,
  actions: [],
});

function harness() {
  const clock = makeFakeClock();
  const emitted: Array<{ event: string; payload?: unknown }> = [];
  const fallbacks: Contribution[][] = [];
  const supportChanges: Array<{ supported: boolean; reason?: string }> = [];
  const listeners = new Map<string, (payload: unknown) => void>();
  const publisher = createContributionPublisher({
    owner: { id: "dieulc.example", version: "1.0.0" },
    sessionId: "session-a",
    clock,
    emit: (event, payload) => emitted.push({ event, payload }),
    listen: (event, handler) => {
      listeners.set(event, handler);
      return () => listeners.delete(event);
    },
    onFallback: (contributions) => fallbacks.push([...contributions]),
    onSupportChange: (supported, reason) => supportChanges.push({ supported, ...(reason ? { reason } : {}) }),
  });
  const updates = (): ContributionEnvelope[] =>
    emitted
      .filter((entry) => entry.event === CONTRIBUTION_EVENTS.update)
      .map((entry) => entry.payload as ContributionEnvelope);
  return { publisher, emitted, fallbacks, supportChanges, updates, listeners };
}

test("publisher: an unknown host gets a fallback and no envelope", () => {
  const h = harness();
  assert.equal(h.publisher.supported(), false);
  const result = h.publisher.set([status("s", "hello")]);
  assert.equal(result.ok, true);
  assert.equal(result.published, false);
  assert.equal(h.updates().length, 0);
  assert.deepEqual(h.fallbacks.at(-1)?.map((entry) => entry.id), ["s"]);
  assert.match(h.publisher.unsupportedReason() ?? "", /not announced/);
});

test("publisher: a hello enables publishing; the set is validated and emitted", () => {
  const h = harness();
  h.publisher.hello({ contractVersion: HOST_CONTRIBUTION_VERSION, kinds: [], slots: [] });
  assert.equal(h.publisher.supported(), true);
  assert.equal(h.publisher.supportedVersion(), HOST_CONTRIBUTION_VERSION);
  assert.deepEqual(h.supportChanges, [{ supported: true }]);

  const result = h.publisher.set([status("s", "hello"), mode("Plan")]);
  assert.equal(result.published, true);
  const envelope = h.updates().at(-1);
  assert.ok(envelope);
  assert.equal(envelope.version, HOST_CONTRIBUTION_VERSION);
  assert.equal(envelope.owner.id, "dieulc.example");
  assert.equal(envelope.sessionId, "session-a");
  assert.equal(envelope.epoch, 0);
  assert.equal(envelope.revision, 1);
  assert.deepEqual(envelope.removed, []);
  // Deterministic presentation order: owner order first.
  assert.deepEqual(envelope.contributions.map((entry) => entry.id), ["mode", "s"]);
  assert.equal(h.fallbacks.length, 0);
});

test("publisher: an unchanged set is not re-emitted", () => {
  const h = harness();
  h.publisher.hello({ contractVersion: 1, kinds: [], slots: [] });
  h.publisher.set([status("s", "hello")]);
  const before = h.updates().length;
  const again = h.publisher.set([status("s", "hello")]);
  assert.equal(again.ok, true);
  assert.equal(h.updates().length, before);
  assert.equal(h.publisher.revision(), 1);
});

test("publisher: a content change republishes even when the ids are unchanged", () => {
  // Progress counts, labels, enabled flags and panel-state details all travel
  // in the same ids, so an id-only comparison would freeze the host's view.
  const h = harness();
  h.publisher.hello({ contractVersion: 1, kinds: [], slots: [] });
  h.publisher.set([
    {
      id: "todos",
      kind: "progress",
      slot: "progress",
      label: "Todos",
      tone: "neutral",
      order: 0,
      done: 1,
      total: 3,
      actions: [],
    },
  ]);
  assert.equal(h.publisher.revision(), 1);

  const changed = h.publisher.set([
    {
      id: "todos",
      kind: "progress",
      slot: "progress",
      label: "Todos",
      tone: "neutral",
      order: 0,
      done: 2,
      total: 3,
      detail: "Expanded",
      actions: [],
    },
  ]);
  assert.equal(changed.published, true);
  assert.equal(h.publisher.revision(), 2);
  const envelope = h.updates().at(-1);
  const progress = envelope?.contributions.find((entry) => entry.id === "todos");
  assert.ok(progress && progress.kind === "progress");
  assert.equal(progress.done, 2);
  assert.equal(progress.detail, "Expanded");
});

test("publisher: removals are explicit, and clear withdraws everything", () => {
  const h = harness();
  h.publisher.hello({ contractVersion: 1, kinds: [], slots: [] });
  h.publisher.set([status("s", "hello"), mode("Plan")]);

  h.publisher.remove(["mode"]);
  assert.deepEqual(h.updates().at(-1)?.removed, ["mode"]);
  assert.deepEqual(h.publisher.current().map((entry) => entry.id), ["s"]);

  h.publisher.clear();
  assert.deepEqual(h.updates().at(-1)?.removed, ["s"]);
  assert.deepEqual(h.publisher.current(), []);
});

test("publisher: an invalid contribution is refused without advancing the revision", () => {
  const h = harness();
  h.publisher.hello({ contractVersion: 1, kinds: [], slots: [] });
  h.publisher.set([status("s", "hello")]);
  const revision = h.publisher.revision();

  const invalid = h.publisher.set([
    { id: "bad", kind: "mode", slot: "mode", label: "two\nlines", tone: "accent", order: 0, actions: [] },
  ]);
  assert.equal(invalid.ok, false);
  assert.match(invalid.reason ?? "", /invalid|label/);
  assert.equal(h.publisher.revision(), revision);
  assert.deepEqual(h.publisher.current().map((entry) => entry.id), ["s"]);
});

test("publisher: an older host stays unsupported and keeps the fallback", () => {
  const h = harness();
  h.publisher.hello({ contractVersion: 0, kinds: [], slots: [] });
  assert.equal(h.publisher.supported(), false);
  assert.match(h.publisher.unsupportedReason() ?? "", /older/);
  h.publisher.set([status("s", "hello")]);
  assert.equal(h.updates().length, 0);
  assert.deepEqual(h.fallbacks.at(-1)?.map((entry) => entry.id), ["s"]);
});

test("publisher: a later hello announces the current set", () => {
  const h = harness();
  h.publisher.set([status("s", "hello")]);
  assert.equal(h.updates().length, 0);
  h.publisher.hello({ contractVersion: 1, kinds: [], slots: [] });
  const envelope = h.updates().at(-1);
  assert.ok(envelope);
  assert.deepEqual(envelope.contributions.map((entry) => entry.id), ["s"]);
  assert.equal(envelope.removed.length, 0);
});

test("publisher: the bus hello listener negotiates, and probe asks", () => {
  const h = harness();
  const handler = h.listeners.get(CONTRIBUTION_EVENTS.hello);
  assert.ok(handler);
  handler({ contractVersion: 1, kinds: [], slots: [] });
  assert.equal(h.publisher.supported(), true);

  h.publisher.probe();
  const probe = h.emitted.find((entry) => entry.event === CONTRIBUTION_EVENTS.probe);
  assert.ok(probe);
  assert.equal((probe.payload as { contractVersion: number }).contractVersion, 1);
});

test("publisher: a new epoch starts a clean registry", () => {
  const h = harness();
  h.publisher.hello({ contractVersion: 1, kinds: [], slots: [] });
  h.publisher.set([status("s", "hello")]);
  h.publisher.setEpoch(2);
  const envelope = h.updates().at(-1);
  assert.ok(envelope);
  assert.equal(envelope.epoch, 2);
  assert.equal(envelope.revision, 1);
  assert.deepEqual(envelope.contributions.map((entry) => entry.id), ["s"]);
});

test("publisher: dispose stops publishing and unsubscribes", () => {
  const h = harness();
  h.publisher.hello({ contractVersion: 1, kinds: [], slots: [] });
  h.publisher.dispose();
  const result = h.publisher.set([status("s", "hello")]);
  assert.equal(result.ok, false);
  assert.match(result.reason ?? "", /disposed/);
  assert.equal(h.listeners.size, 0);
});

// ── Additive v1 typed handoff (ported with the staged 0.17.6 work) ────
// A handoff may only be published to a host that negotiated all three
// promises; anything else keeps the prose fallback and never auto-opens.

const handoffContribution: Contribution = {
  id: "handoff-review",
  kind: "handoff",
  slot: "handoff",
  tone: "accent",
  order: 39,
  url: "http://127.0.0.1:4173/review",
  title: "Plan review",
  state: "ready",
  ref: "handoff.abc.c1",
  interaction: "auto-open",
  ownerActionRef: "src",
};

test("handoff publisher: an old host never receives a handoff contribution", () => {
  const h = harness();
  h.publisher.hello({ contractVersion: HOST_CONTRIBUTION_VERSION, kinds: [], slots: [] });
  assert.equal(h.publisher.canPublishHandoff(), false);
  const result = h.publisher.set([handoffContribution]);
  assert.equal(result.ok, true);
  // The publisher is the last gate: whatever it emits, an unnegotiated host
  // never receives a handoff contribution.
  assert.deepEqual(
    (h.updates().at(-1)?.contributions ?? []).filter((entry) => entry.kind === "handoff"),
    [],
    "an unnegotiated host must not receive a handoff",
  );
});

test("handoff publisher: a partial capability block is treated as unsupported", () => {
  const h = harness();
  h.publisher.hello({
    contractVersion: HOST_CONTRIBUTION_VERSION,
    kinds: [],
    slots: [],
    handoff: { supported: true, loopbackOnly: false, autoOpen: true },
  } as never);
  assert.equal(h.publisher.canPublishHandoff(), false);
  h.publisher.set([handoffContribution]);
  assert.deepEqual(
    (h.updates().at(-1)?.contributions ?? []).filter((entry) => entry.kind === "handoff"),
    [],
  );
});

test("handoff publisher: a fully negotiated host receives the handoff", () => {
  const h = harness();
  h.publisher.hello({
    contractVersion: HOST_CONTRIBUTION_VERSION,
    kinds: [],
    slots: [],
    handoff: { supported: true, loopbackOnly: true, autoOpen: true },
  } as never);
  assert.equal(h.publisher.canPublishHandoff(), true);
  assert.deepEqual(h.publisher.handoffCapability(), {
    supported: true,
    loopbackOnly: true,
    autoOpen: true,
  });
  h.publisher.set([status("s", "hello"), handoffContribution]);
  assert.deepEqual(
    h.updates().at(-1)?.contributions.map((entry) => entry.id),
    ["s", "handoff-review"],
  );
});

test("handoff publisher: a support change that only adds handoff republishes", () => {
  const h = harness();
  h.publisher.hello({ contractVersion: HOST_CONTRIBUTION_VERSION, kinds: [], slots: [] });
  h.publisher.set([handoffContribution]);
  const before = h.supportChanges.length;
  // Late capability: generic support does not change, handoff support does.
  h.publisher.hello({
    contractVersion: HOST_CONTRIBUTION_VERSION,
    kinds: [],
    slots: [],
    handoff: { supported: true, loopbackOnly: true, autoOpen: true },
  } as never);
  assert.ok(h.supportChanges.length > before, "handoff capability must trigger onSupportChange");
  assert.equal(h.publisher.canPublishHandoff(), true);
});

test("publisher: a repeated identical hello does not bump the revision", () => {
  const h = harness();
  const caps = { contractVersion: 1, kinds: [], slots: [], maxContributions: 32 };
  h.publisher.hello(caps);
  h.publisher.set([status("s", "hello")]);
  const revision = h.publisher.revision();
  const updates = h.updates().length;

  // The host re-announces the same contract (a repeated hello, or a late
  // duplicate). It is not a new generation: re-emitting bumped the owner
  // revision and made a renderer cancel a live operation as stale.
  h.publisher.hello({ ...caps });
  h.publisher.hello({ ...caps });

  assert.equal(h.publisher.revision(), revision);
  assert.equal(h.updates().length, updates);
});

test("publisher: a hello with a new capability or binding still announces", () => {
  const h = harness();
  h.publisher.hello({ contractVersion: 1, kinds: [], slots: [] });
  h.publisher.set([status("s", "hello")]);
  const before = h.publisher.revision();

  h.publisher.hello({
    contractVersion: 1,
    kinds: [],
    slots: [],
    composerTransform: {
      contractVersion: 1,
      kinds: ["composer-control"],
      slots: ["composer-actions"],
      maxFrameBytes: 1024,
      icons: ["sparkles"],
      binding: {
        sessionId: "session-a",
        epoch: 1,
        bindingId: "binding-a",
        hostGeneration: 1,
      },
    },
  });

  assert.equal(h.publisher.revision(), before + 1);
});
