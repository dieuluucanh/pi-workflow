/**
 * Workflow's contribution mapping (step 10).
 *
 * The mapper is the only Workflow-aware part of the contract: Plan/Build appear
 * as a badge plus commands, Review owns the badge while active, and TODOs are
 * progress. A host renders these without parsing glyphs.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import { buildWorkflowContributions } from "./workflow-contributions.ts";
import { buildWorkflowStatusSegments } from "./workflow-status.ts";
import { MODE_PRESENTATION, modePresentation } from "./workflow-mode.ts";
import { parseContributionEnvelope } from "./host-contributions.ts";
import {
  CONTRIBUTION_EVENTS,
  createContributionPublisher,
} from "./host-contributions-publisher.ts";
import { makeFakeClock } from "./test-support-ports.ts";
import {
  ORCHESTRATOR_CHILD_ENTRY,
  ORCHESTRATOR_CHILD_VERSION,
} from "./orchestrator-child-contract.ts";
import { visibleWidth } from "@earendil-works/pi-tui";

const envelopeFor = (contributions: ReturnType<typeof buildWorkflowContributions>) =>
  parseContributionEnvelope({
    version: 1,
    owner: { id: "@dieulc/workflow", version: "0.15.0" },
    sessionId: "session-a",
    epoch: 0,
    revision: 1,
    removed: [],
    contributions,
  });

/** Every mode command registered in a normal session. */
const MODE_COMMANDS = {
  default: "default",
  plan: "plan",
  orchestrator: "orchestrator",
  build: "build",
} as const;

const actionsOf = (contributions: ReturnType<typeof buildWorkflowContributions>) =>
  contributions.filter((entry) => entry.kind === "action");

const choicesOf = (contributions: ReturnType<typeof buildWorkflowContributions>) =>
  contributions.filter((entry) => entry.kind === "mode-choice");

test("build: mode badge, progress and one cycle action are valid contributions", () => {
  const contributions = buildWorkflowContributions({
    mode: "build",
    done: 3,
    total: 8,
    commitMode: "never",
    writeMode: "allow",
    modeCommands: MODE_COMMANDS,
  });
  const parsed = envelopeFor(contributions);
  assert.equal(parsed.ok, true, parsed.ok ? "" : parsed.error);

  const mode = contributions.find((entry) => entry.id === "mode");
  assert.ok(mode && mode.kind === "mode");
  // The composer identity keeps its glyph; the menu uses the clean label.
  assert.equal(mode.label, "▶ build");
  assert.equal(mode.tone, "accent");
  // The label is the control: it references one same-owner action.
  assert.equal(mode.actionRef, "mode-cycle");

  const todos = contributions.find((entry) => entry.id === "todos");
  assert.ok(todos && todos.kind === "progress");
  assert.equal(todos.done, 3);
  assert.equal(todos.total, 8);

  const cycle = contributions.find((entry) => entry.id === "mode-cycle");
  assert.ok(cycle && cycle.kind === "action");
  assert.equal(cycle.enabled, true);
  assert.deepEqual(cycle.command, { name: "workflow-cycle" });

  // One stable action + one presentation choice per mode, in cycle order.
  assert.deepEqual(
    actionsOf(contributions).map((entry) => entry.id),
    [
      "mode-cycle",
      "mode-default",
      "mode-plan",
      "mode-orchestrator",
      "mode-build",
      "todos-auto",
      "todos-expand",
      "todos-collapse",
      "todos-hide",
    ],
  );
  assert.deepEqual(
    choicesOf(contributions).map((entry) => entry.id),
    ["mode-choice-default", "mode-choice-plan", "mode-choice-orchestrator", "mode-choice-build"],
  );
  assert.deepEqual(
    choicesOf(contributions).map((entry) => entry.label),
    ["Default", "Plan", "Orchestrator", "Build"],
  );
  assert.deepEqual(
    choicesOf(contributions).map((entry) =>
      entry.kind === "mode-choice" ? entry.actionRef : undefined,
    ),
    ["mode-default", "mode-plan", "mode-orchestrator", "mode-build"],
  );
  assert.deepEqual(
    choicesOf(contributions).map((entry) =>
      entry.kind === "mode-choice" ? entry.checked === true : false,
    ),
    [false, false, false, true],
    "only the live mode is checked",
  );
  for (const actionId of ["mode-default", "mode-plan", "mode-orchestrator", "mode-build"]) {
    const action = contributions.find((entry) => entry.id === actionId);
    assert.ok(action && action.kind === "action", actionId);
    assert.match(action.description ?? "", /^Switch to /);
  }
  const current = contributions.find((entry) => entry.id === "mode-build");
  assert.ok(current && current.kind === "action");
  assert.equal(current.enabled, false);
  assert.equal(current.disabledReason, "current mode");
});

test("build: every base mode exposes the same cycle binding, Default included", () => {
  for (const mode of [null, "plan", "orchestrator", "build"] as const) {
    const contributions = buildWorkflowContributions({
      mode,
      done: 0,
      total: 0,
      modeCommands: MODE_COMMANDS,
    });
    const badge = contributions.find((entry) => entry.id === "mode");
    assert.ok(badge && badge.kind === "mode", `mode ${String(mode)} has a badge`);
    assert.equal(badge.actionRef, "mode-cycle");
    assert.equal(badge.label, modePresentation(mode).composerLabel);
    const cycle = contributions.find((entry) => entry.id === "mode-cycle");
    assert.ok(cycle && cycle.kind === "action");
    assert.equal(cycle.enabled, true);
    assert.deepEqual(cycle.command, { name: "workflow-cycle" });
    // The current mode is checked in the menu and its action refuses with the
    // one canonical reason; the other three stay executable.
    const checked = choicesOf(contributions)
      .filter((entry) => entry.kind === "mode-choice" && entry.checked === true)
      .map((entry) => entry.id);
    assert.deepEqual(checked, [`mode-choice-${modePresentation(mode).key}`]);
    for (const presentation of MODE_PRESENTATION) {
      const action = contributions.find((entry) => entry.id === `mode-${presentation.key}`);
      assert.ok(action && action.kind === "action");
      if (presentation.mode === mode) {
        assert.equal(action.enabled, false);
        assert.equal(action.disabledReason, "current mode");
      } else {
        assert.equal(action.enabled, true, `${presentation.key} stays enabled`);
      }
    }
    assert.equal(envelopeFor(contributions).ok, true);
  }
});

test("build: an unavailable cycle command is disabled with a reason, not dangling", () => {
  const contributions = buildWorkflowContributions({
    mode: "plan",
    done: 0,
    total: 0,
    cycleAvailable: false,
  });
  const cycle = contributions.find((entry) => entry.id === "mode-cycle");
  assert.ok(cycle && cycle.kind === "action");
  assert.equal(cycle.enabled, false);
  assert.match(cycle.disabledReason ?? "", /unavailable/i);
  const badge = contributions.find((entry) => entry.id === "mode");
  assert.ok(badge && badge.kind === "mode");
  assert.equal(badge.actionRef, "mode-cycle");
  assert.equal(envelopeFor(contributions).ok, true);
});

test("mode choices: every actionRef names a same-owner action, never a dangling or foreign one", () => {
  const contributions = buildWorkflowContributions({
    mode: "orchestrator",
    done: 0,
    total: 0,
    modeCommands: MODE_COMMANDS,
  });
  const actionIds = new Set(
    contributions.filter((entry) => entry.kind === "action").map((entry) => entry.id),
  );
  const choices = choicesOf(contributions);
  assert.equal(choices.length, MODE_PRESENTATION.length);
  for (const choice of choices) {
    assert.ok(choice.kind === "mode-choice");
    assert.equal(choice.slot, "mode-choice");
    assert.ok(actionIds.has(choice.actionRef), `${choice.id} resolves ${choice.actionRef}`);
    assert.match(choice.actionRef, /^mode-(default|plan|orchestrator|build)$/);
    // The choice is presentation data only: the referenced action owns
    // execution and disabled state.
    assert.equal("command" in choice, false);
    assert.equal("enabled" in choice, false);
    assert.equal("disabledReason" in choice, false);
  }
});

test("mode choices: a missing command is disabled with a precise reason", () => {
  const contributions = buildWorkflowContributions({
    mode: "plan",
    done: 0,
    total: 0,
    modeCommands: { default: "default", orchestrator: "orchestrator" },
  });
  const build = contributions.find((entry) => entry.id === "mode-build");
  assert.ok(build && build.kind === "action");
  assert.equal(build.enabled, false);
  assert.equal(build.disabledReason, "/build is not registered in this session");
  // Plan's fallback is reported precisely when neither name is registered.
  const plan = contributions.find((entry) => entry.id === "mode-plan");
  assert.ok(plan && plan.kind === "action");
  assert.equal(plan.disabledReason, "current mode");
  const fallback = buildWorkflowContributions({
    mode: "build",
    done: 0,
    total: 0,
    modeCommands: { default: "default", build: "build", orchestrator: "orchestrator" },
  });
  const planFallback = fallback.find((entry) => entry.id === "mode-plan");
  assert.ok(planFallback && planFallback.kind === "action");
  assert.equal(
    planFallback.disabledReason,
    "neither /plan nor /workflow is registered in this session",
  );
});

test("mode choices: Plan resolves /workflow when /plan is owned elsewhere", () => {
  const contributions = buildWorkflowContributions({
    mode: null,
    done: 0,
    total: 0,
    modeCommands: {
      default: "default",
      plan: "workflow",
      orchestrator: "orchestrator",
      build: "build",
    },
  });
  const byId = new Map(contributions.map((entry) => [entry.id, entry]));
  assert.deepEqual((byId.get("mode-plan") as { command?: unknown }).command, {
    name: "workflow",
  });
  assert.deepEqual((byId.get("mode-default") as { command?: unknown }).command, {
    name: "default",
  });
  assert.deepEqual((byId.get("mode-orchestrator") as { command?: unknown }).command, {
    name: "orchestrator",
  });
  assert.deepEqual((byId.get("mode-build") as { command?: unknown }).command, {
    name: "build",
  });
  // The 0.14.0 verb grammar, never the retired hyphenated spellings.
  for (const entry of contributions) {
    if (entry.kind !== "action") continue;
    assert.doesNotMatch(entry.command.name, /^(?:plan|build|default|orchestrator)-/);
  }
});

test("mode choices: a handoff lock disables every non-current action with one reason", () => {
  const lockReason = "Review decision pending — mode switching is locked.";
  const contributions = buildWorkflowContributions({
    mode: "build",
    done: 0,
    total: 0,
    reviewPhase: "handoff",
    cycleDisabledReason: lockReason,
    modeCommands: MODE_COMMANDS,
  });
  for (const [id, expected] of [
    ["mode-default", lockReason],
    ["mode-plan", lockReason],
    ["mode-orchestrator", lockReason],
    ["mode-build", "current mode"],
  ] as const) {
    const action = contributions.find((entry) => entry.id === id);
    assert.ok(action && action.kind === "action", id);
    assert.equal(action.enabled, false, id);
    assert.equal(action.disabledReason, expected, id);
  }
});

test("mode choices: composer glyphs are unchanged, menu labels are clean, and the surfaces agree", () => {
  for (const mode of [null, "plan", "orchestrator", "build"] as const) {
    const contributions = buildWorkflowContributions({
      mode,
      done: 0,
      total: 0,
      modeCommands: MODE_COMMANDS,
    });
    const presentation = modePresentation(mode);
    const badge = contributions.find((entry) => entry.id === "mode");
    assert.ok(badge && badge.kind === "mode");
    // The composer identity must not be replaced by the clean menu label.
    assert.equal(badge.label, presentation.composerLabel);
    assert.equal(badge.tone, presentation.tone);
    assert.deepEqual(
      choicesOf(contributions).map((entry) => entry.label),
      ["Default", "Plan", "Orchestrator", "Build"],
    );
    // Label/choice parity: the menu choice and its action cannot drift.
    for (const row of MODE_PRESENTATION) {
      const action = contributions.find((entry) => entry.id === `mode-${row.key}`);
      const choice = contributions.find((entry) => entry.id === `mode-choice-${row.key}`);
      assert.ok(action && action.kind === "action");
      assert.ok(choice && choice.kind === "mode-choice");
      assert.equal(choice.label, action.label);
      assert.equal(choice.label, row.menuLabel);
      assert.equal(choice.tone, action.tone);
      assert.equal(choice.actionRef, action.id);
    }
    // Exactly one primary mode row: choices have their own slot and id prefix.
    const primary = contributions.filter((entry) => entry.slot === "mode");
    assert.equal(primary.length, 1, "one mode row, never a promoted choice");
    assert.equal(
      contributions.filter((entry) => entry.slot === "mode-choice").length,
      4,
    );
  }
});

test("mode presentation: the footer keeps the same glyph identity", () => {
  for (const mode of ["plan", "orchestrator", "build"] as const) {
    const status = buildWorkflowStatusSegments({
      mode,
      done: 1,
      total: 2,
      commitMode: "ask",
    });
    assert.ok(
      status.mode.startsWith(modePresentation(mode).composerLabel),
      `${mode} footer keeps ${modePresentation(mode).composerLabel}`,
    );
  }
  const fallback = buildWorkflowStatusSegments({
    mode: null,
    done: 1,
    total: 2,
    commitMode: "ask",
  });
  assert.ok(fallback.mode.startsWith("◦"), "Default keeps the ring glyph");
});

test("mode choices: publishing the set never dispatches a command", () => {
  const emitted: Array<{ event: string }> = [];
  const publisher = createContributionPublisher({
    owner: { id: "@dieulc/workflow", version: "0.15.0" },
    sessionId: "session-a",
    clock: makeFakeClock(),
    emit: (event) => emitted.push({ event }),
  });
  publisher.hello({ contractVersion: 1, kinds: [], slots: [] });
  publisher.set(
    buildWorkflowContributions({
      mode: "build",
      done: 0,
      total: 0,
      modeCommands: MODE_COMMANDS,
    }),
  );
  // Review controls are the same kind of data: publishing them (running and
  // paused) must not dispatch `/review pause|resume|abort` either.
  for (const reviewPhase of ["running", "paused"] as const) {
    publisher.set(
      buildWorkflowContributions({
        mode: "plan",
        done: 0,
        total: 0,
        reviewPhase,
        modeCommands: MODE_COMMANDS,
      }),
    );
  }
  // Rendering data only: no command/action event may be emitted by a set.
  for (const entry of emitted) {
    assert.equal(entry.event, CONTRIBUTION_EVENTS.update);
  }
});

test("build: no todo row without a list, and clamping keeps it valid", () => {
  const none = buildWorkflowContributions({ mode: null, done: 0, total: 0 });
  assert.equal(none.some((entry) => entry.id === "todos"), false);
  assert.equal(envelopeFor(none).ok, true);

  const clamped = buildWorkflowContributions({ mode: "plan", done: 12, total: 8 });
  const todos = clamped.find((entry) => entry.id === "todos");
  assert.ok(todos && todos.kind === "progress");
  assert.equal(todos.done, 8);
  assert.equal(todos.total, 8);
});

test("build: a live review owns the badge and exposes its own controls", () => {
  const lockReason = "Review is running — mode switching is locked.";
  const running = buildWorkflowContributions({
    mode: "plan",
    done: 1,
    total: 4,
    reviewPhase: "running",
    cycleDisabledReason: lockReason,
    modeCommands: MODE_COMMANDS,
  });
  const badge = running.find((entry) => entry.id === "mode");
  assert.ok(badge && badge.kind === "mode");
  assert.match(badge.label, /review/);
  const actions = running.filter((entry) => entry.kind === "action").map((entry) => entry.id);
  assert.deepEqual(actions, [
    "mode-cycle",
    "review-pause",
    "review-abort",
    "mode-default",
    "mode-plan",
    "mode-orchestrator",
    "mode-build",
  ]);
  // The old `review`/`review-stop` pair is gone: the footer owns phase detail
  // and the inline group carries the verbs.
  assert.equal(running.some((entry) => entry.id === "review"), false);
  assert.equal(running.some((entry) => entry.id === "review-stop"), false);
  const reviewControls = {
    id: "review-controls",
    label: "Review controls",
    order: 30,
    placement: "inline",
  };
  for (const [id, label, description, args, tone] of [
    ["review-pause", "Pause review", "/review pause", "pause", "warning"],
    ["review-abort", "Abort review", "/review abort", "abort", "warning"],
  ] as const) {
    const action = running.find((entry) => entry.id === id);
    assert.ok(action && action.kind === "action", id);
    assert.equal(action.label, label);
    assert.equal(action.description, description);
    assert.equal(action.tone, tone);
    assert.deepEqual(action.command, { name: "review", args });
    assert.deepEqual(action.group, reviewControls);
    assert.equal(action.enabled, true);
  }
  // The mode control is still present, but it refuses instead of changing mode
  // under the reviewer; the runtime guard re-checks stale requests too.
  assert.equal(badge.actionRef, "mode-cycle");
  const cycle = running.find((entry) => entry.id === "mode-cycle");
  assert.ok(cycle && cycle.kind === "action");
  assert.equal(cycle.enabled, false);
  assert.equal(cycle.disabledReason, lockReason);
  // Current mode wins; every other mode action carries the SAME lock reason.
  const current = running.find((entry) => entry.id === "mode-plan");
  assert.ok(current && current.kind === "action");
  assert.equal(current.enabled, false);
  assert.equal(current.disabledReason, "current mode");
  for (const id of ["mode-default", "mode-orchestrator", "mode-build"]) {
    const action = running.find((entry) => entry.id === id);
    assert.ok(action && action.kind === "action", id);
    assert.equal(action.enabled, false, id);
    assert.equal(action.disabledReason, lockReason, id);
  }
  // Choices stay present and checked, but remain data only.
  assert.deepEqual(
    choicesOf(running).map((entry) =>
      entry.kind === "mode-choice" ? [entry.id, entry.checked === true] : undefined,
    ),
    [
      ["mode-choice-default", false],
      ["mode-choice-plan", true],
      ["mode-choice-orchestrator", false],
      ["mode-choice-build", false],
    ],
  );
  assert.equal(envelopeFor(running).ok, true);

  const paused = buildWorkflowContributions({
    mode: "plan",
    done: 0,
    total: 0,
    reviewPhase: "paused",
    cycleDisabledReason: lockReason,
    modeCommands: MODE_COMMANDS,
  });
  // The paused bar swaps Pause for Resume, keeping the same inline group and
  // the shared Abort; there is never a second working-control pair.
  assert.equal(paused.some((entry) => entry.id === "review-pause"), false);
  assert.equal(paused.some((entry) => entry.id === "review"), false);
  assert.equal(paused.some((entry) => entry.id === "review-stop"), false);
  const resume = paused.find((entry) => entry.id === "review-resume");
  assert.ok(resume && resume.kind === "action");
  assert.equal(resume.label, "Resume review");
  assert.equal(resume.description, "/review resume");
  assert.equal(resume.tone, "info");
  assert.deepEqual(resume.command, { name: "review", args: "resume" });
  assert.deepEqual(resume.group, {
    id: "review-controls",
    label: "Review controls",
    order: 30,
    placement: "inline",
  });
  const stop = paused.find((entry) => entry.id === "review-abort");
  assert.ok(stop && stop.kind === "action");
  assert.equal(stop.label, "Abort review");
  assert.equal(stop.description, "/review abort");
  assert.deepEqual(stop.command, { name: "review", args: "abort" });

  // A review turn never advertises an executable Plan/Build switch: the menu
  // actions exist so Desktop can render the list, but every one is locked.
  const pausedBuild = paused.find((entry) => entry.id === "mode-build");
  assert.ok(pausedBuild && pausedBuild.kind === "action");
  assert.equal(pausedBuild.enabled, false);
  assert.equal(pausedBuild.disabledReason, lockReason);
});

test("build: a handoff review publishes no pause/resume/abort controls", () => {
  const lockReason = "Review decision pending — mode switching is locked.";
  const handoff = buildWorkflowContributions({
    mode: "plan",
    done: 1,
    total: 2,
    reviewPhase: "handoff",
    cycleDisabledReason: lockReason,
    modeCommands: MODE_COMMANDS,
  });
  const ids = handoff.map((entry) => entry.id);
  for (const id of ["review", "review-stop", "review-pause", "review-resume", "review-abort"]) {
    assert.equal(ids.includes(id), false, id);
  }
  // The decision belongs to the host-provided review tab: the mode row names
  // it, and the input stays locked so a prompt cannot race the decision.
  const badge = handoff.find((entry) => entry.id === "mode");
  assert.ok(badge && badge.kind === "mode");
  assert.equal(badge.detail, "The plan is waiting for your decision in the review tab.");
  const input = handoff.find((entry) => entry.id === "input");
  assert.ok(input && input.kind === "input");
  assert.equal(input.availability, "locked");
  assert.equal(input.tone, "warning");
  assert.equal(
    input.reason,
    "A reviewer owns this turn; pause or stop it to prompt the plan agent.",
  );
  // The mode cycle stays a disabled action, never an enabled dead button.
  const cycle = handoff.find((entry) => entry.id === "mode-cycle");
  assert.ok(cycle && cycle.kind === "action");
  assert.equal(cycle.enabled, false);
  assert.equal(cycle.disabledReason, lockReason);
  assert.equal(envelopeFor(handoff).ok, true);
});

test("build: a plain handoff stays a Plan sub-state, never Review", () => {
  const contributions = buildWorkflowContributions({
    mode: "plan",
    done: 2,
    total: 5,
    handoffPending: true,
  });
  const badge = contributions.find((entry) => entry.id === "mode");
  assert.ok(badge && badge.kind === "mode");
  assert.doesNotMatch(badge.label, /review/);
  assert.equal(badge.detail, "handoff pending");
});

test("build: policy hints are display-only status", () => {
  const contributions = buildWorkflowContributions({
    mode: null,
    done: 0,
    total: 0,
    commitMode: "ask",
    writeMode: "never",
  });
  const policy = contributions.find((entry) => entry.id === "policy");
  assert.ok(policy && policy.kind === "status");
  assert.match(policy.text, /commits:ask/);
  assert.match(policy.text, /writes:never/);
});

test("build: todo display actions are the Auto todos menu, not a computed toggle", () => {
  const expanded = buildWorkflowContributions({
    mode: "plan",
    done: 2,
    total: 5,
    panelState: "expanded",
    modeCommands: MODE_COMMANDS,
  });
  const ids = expanded.filter((entry) => entry.kind === "action").map((entry) => entry.id);
  assert.deepEqual(ids, [
    "mode-cycle",
    "mode-default",
    "mode-plan",
    "mode-orchestrator",
    "mode-build",
    "todos-auto",
    "todos-expand",
    "todos-collapse",
    "todos-hide",
  ]);
  const progress = expanded.find((entry) => entry.id === "todos");
  assert.ok(progress && progress.kind === "progress");
  assert.equal(progress.detail, "Expanded");

  // The explicit verbs are the menu; the retired computed toggle must stay
  // withdrawn so the host never renders two ways to expand/collapse.
  assert.equal(expanded.some((entry) => entry.id === "todos-toggle"), false);

  const byId = new Map(expanded.map((entry) => [entry.id, entry]));
  const display = [
    ["todos-auto", "Auto todos", "auto"],
    ["todos-expand", "Show todos", "expand"],
    ["todos-collapse", "Collapse todos", "collapse"],
    ["todos-hide", "Hide todos", "hide"],
  ] as const;
  for (const [id, label, args] of display) {
    const action = byId.get(id);
    assert.ok(action && action.kind === "action", id);
    assert.equal(action.label, label);
    assert.deepEqual(action.command, { name: "todos", args });
    assert.equal(action.enabled, true);
    assert.deepEqual(action.group, {
      id: "todos",
      label: "Todos",
      order: 40,
      placement: "menu",
    });
  }
  assert.equal(envelopeFor(expanded).ok, true);
});

test("build: TODO display verbs and view switch target the active panel", () => {
  const group = (label: string) => ({ id: "todos", label, order: 40, placement: "menu" });
  const display = [
    ["todos-auto", "Auto todos", "auto"],
    ["todos-expand", "Show todos", "expand"],
    ["todos-collapse", "Collapse todos", "collapse"],
    ["todos-hide", "Hide todos", "hide"],
  ] as const;
  const parent = buildWorkflowContributions({
    mode: "orchestrator",
    done: 1,
    total: 3,
    orchestration: { phase: "running", child: { ref: "2", total: 7, phase: "running" }, view: "parent" },
    childPanelActive: false,
  });
  const showChild = parent.find((entry) => entry.id === "orchestrator-view");
  assert.ok(showChild && showChild.kind === "action");
  assert.equal(showChild.label, "Show child todos");
  assert.deepEqual(showChild.command, { name: "orchestrator", args: "view child" });
  assert.deepEqual(showChild.group, group("Todos"));
  for (const [id, label, args] of display) {
    const action = parent.find((entry) => entry.id === id);
    assert.ok(action && action.kind === "action", id);
    assert.equal(action.label, label);
    assert.deepEqual(action.command, { name: "todos", args });
    assert.equal(action.enabled, true);
    assert.deepEqual(action.group, group("Todos"));
  }
  const parentProgress = parent.find((entry) => entry.id === "todos");
  assert.ok(parentProgress && parentProgress.kind === "progress");
  assert.equal(parentProgress.label, "Todos");

  // childPanelActive is authoritative even when orchestration.view says auto.
  const child = buildWorkflowContributions({
    mode: "orchestrator",
    done: 2,
    total: 7,
    orchestration: { phase: "running", child: { ref: "2", total: 7, phase: "running" }, view: "auto" },
    childPanelActive: true,
  });
  const showParent = child.find((entry) => entry.id === "orchestrator-view");
  assert.ok(showParent && showParent.kind === "action");
  assert.equal(showParent.label, "Show parent todos");
  assert.deepEqual(showParent.command, { name: "orchestrator", args: "view parent" });
  assert.deepEqual(showParent.group, group("Child todos"));
  for (const [id, label, args] of display) {
    const action = child.find((entry) => entry.id === id);
    assert.ok(action && action.kind === "action", id);
    assert.equal(action.label, label);
    assert.deepEqual(action.command, { name: "todos", args });
    assert.equal(action.enabled, true);
    assert.deepEqual(action.group, group("Child todos"));
  }
  const childProgress = child.find((entry) => entry.id === "todos");
  assert.ok(childProgress && childProgress.kind === "progress");
  assert.equal(childProgress.label, "Child todos");

  const emptyParent = buildWorkflowContributions({ mode: "orchestrator", done: 0, total: 0, childPanelActive: false });
  assert.equal(emptyParent.some((entry) => entry.id === "todos"), false);
  for (const [id] of display) assert.equal(emptyParent.some((entry) => entry.id === id), false, id);

  // Every empty child presentation state retains the verbs, but never a 0/0 row.
  for (const state of ["expanded", "collapsed", "hidden", "headerless"] as const) {
    const zeroChild = buildWorkflowContributions({
      mode: "orchestrator",
      done: 0,
      total: 0,
      childPanelActive: true,
      ...(state === "headerless" ? {} : { panelState: state as "expanded" | "collapsed" | "hidden" }),
      ...(state === "headerless" ? {} : { orchestration: { phase: "running", view: "auto" as const } }),
    });
    assert.equal(zeroChild.some((entry) => entry.id === "todos"), false, `${state}: no fake progress`);
    for (const [id, label, args] of display) {
      const action = zeroChild.find((entry) => entry.id === id);
      assert.ok(action && action.kind === "action", `${state}: ${id}`);
      assert.equal(action.label, label);
      assert.deepEqual(action.command, { name: "todos", args });
      assert.equal(action.enabled, true);
      assert.deepEqual(action.group, group("Child todos"));
    }
    const parsed = envelopeFor(zeroChild);
    assert.equal(parsed.ok, true, parsed.ok ? "" : `${state}: ${parsed.error}`);
  }
});

test("extension: publishing the current mapper withdraws the retired switch buttons", () => {
  const emitted: Array<{ event: string; payload?: unknown }> = [];
  const publisher = createContributionPublisher({
    owner: { id: "@dieulc/workflow", version: "0.15.0" },
    sessionId: "session-a",
    clock: makeFakeClock(),
    emit: (event, payload) => emitted.push({ event, payload }),
  });
  publisher.hello({ contractVersion: 1, kinds: [], slots: [] });

  // The set a previous build published: a badge plus three fixed-target
  // buttons with ids this build no longer uses. They must be withdrawn
  // explicitly, not left clickable.
  publisher.set([
    {
      id: "mode",
      kind: "mode",
      slot: "mode",
      label: "⏸ plan",
      tone: "warning",
      order: 0,
      actions: [],
    },
    {
      id: "mode-switch-plan",
      kind: "action",
      slot: "action",
      label: "Plan",
      tone: "warning",
      order: 20,
      command: { name: "plan" },
      enabled: false,
      disabledReason: "already in Plan",
    },
    {
      id: "mode-switch-orchestrator",
      kind: "action",
      slot: "action",
      label: "Orchestrator",
      tone: "info",
      order: 21,
      command: { name: "orchestrator" },
      enabled: true,
    },
    {
      id: "mode-switch-build",
      kind: "action",
      slot: "action",
      label: "Build",
      tone: "accent",
      order: 22,
      command: { name: "build" },
      enabled: true,
    },
  ]);

  const result = publisher.set(
    buildWorkflowContributions({
      mode: "plan",
      done: 0,
      total: 0,
      cycleAvailable: true,
      modeCommands: MODE_COMMANDS,
    }),
  );
  assert.equal(result.ok, true, result.ok ? "" : result.reason);

  const updates = emitted
    .filter((entry) => entry.event === CONTRIBUTION_EVENTS.update)
    .map((entry) => entry.payload as { removed: string[]; contributions: Array<{ id: string }> });
  const last = updates.at(-1)!;
  assert.deepEqual([...last.removed].sort(), [
    "mode-switch-build",
    "mode-switch-orchestrator",
    "mode-switch-plan",
  ]);
  const liveIds = new Set(last.contributions.map((entry) => entry.id));
  for (const id of [
    "mode",
    "mode-cycle",
    "mode-default",
    "mode-plan",
    "mode-orchestrator",
    "mode-build",
    "mode-choice-default",
    "mode-choice-plan",
    "mode-choice-orchestrator",
    "mode-choice-build",
    "input",
  ]) {
    assert.ok(liveIds.has(id), `${id} stays published`);
  }
  // The publisher validated the envelope before emitting it (`result.ok`), so
  // the host never receives an unparsable set here.
});

// ── Extension-level publishing ───────────────────────────────────────

test("extension: a host hello makes Workflow publish its UI", async () => {
  const { default: workflowExtension } = await import("./index.ts");
  const { fakeSdk, makeFakeCtx, makeFakePi, submitThenFinish, tmpProject } = await import(
    "./test-support.ts"
  );
  const { cwd, agentDir } = tmpProject();
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const pi = makeFakePi();
  const envelopes: unknown[] = [];
  // The fake host answers the probe with a hello and records updates.
  pi.events.on("host-contributions:probe", () => {
    pi.events.emit("host-contributions:hello", {
      contractVersion: 1,
      kinds: [],
      slots: [],
    });
  });
  pi.events.on("host-contributions:update", (payload: unknown) => {
    envelopes.push(payload);
  });
  const { sdk } = fakeSdk({ pass1: submitThenFinish("# Plan: x") });
  await workflowExtension(pi as never, {
    loadSdk: async () => sdk as never,
    plannnotatorRequestTimeoutMs: 20,
    plannotatorRequestTimeoutMs: 20,
    plannotatorRecoveryTimeoutMs: 20,
    isTerminalHost: () => true,
  } as never);
  const made = makeFakeCtx({ cwd, hasUI: false, branch: [] });
  try {
    await pi.emit("session_start", { reason: "startup" }, made.ctx);
    await pi.commands.build.handler("", made.ctx);
    assert.ok(envelopes.length > 0, "a hello must lead to a published envelope");
    const envelope = envelopes.at(-1) as {
      version: number;
      owner: { id: string };
      contributions: Array<{ id: string; kind: string; actionRef?: string }>;
    };
    assert.equal(envelope.version, 1);
    assert.equal(envelope.owner.id, "@dieulc/workflow");
    const badge = envelope.contributions.find((entry) => entry.kind === "mode");
    assert.ok(badge, "the current mode is published");
    // The published badge is bound to the same action the composer button runs
    // and keeps its glyph identity; the menu uses the clean labels.
    assert.equal(badge?.actionRef, "mode-cycle");
    assert.ok(envelope.contributions.some((entry) => entry.id === "mode-cycle"));
    const byId = new Map(envelope.contributions.map((entry) => [entry.id, entry]));
    for (const id of ["mode-default", "mode-plan", "mode-orchestrator", "mode-build"]) {
      const action = byId.get(id) as { kind: string; command?: { name: string } } | undefined;
      assert.ok(action, `${id} is published`);
      assert.equal(action?.kind, "action");
      assert.ok(action?.command?.name);
    }
    const current = byId.get("mode-build") as { enabled?: boolean; disabledReason?: string };
    assert.equal(current.enabled, false);
    assert.equal(current.disabledReason, "current mode");
    for (const choice of envelope.contributions.filter((entry) => entry.kind === "mode-choice")) {
      const action = byId.get(String(choice.actionRef));
      assert.ok(action, `${choice.id} actionRef resolves in the same owner envelope`);
      assert.equal(action?.kind, "action");
    }
  } finally {
    await pi.emit("session_shutdown", { reason: "quit" }, made.ctx);
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
  }
});

test("build: an approved wait is resumable and is not a Review state", () => {
  const contributions = buildWorkflowContributions({
    mode: "plan",
    done: 0,
    total: 0,
    handoffStage: "approved",
  });
  const badge = contributions.find((entry) => entry.id === "mode");
  assert.ok(badge && badge.kind === "mode");
  assert.equal(badge.detail, "plan approved — execution choice pending");
  assert.doesNotMatch(badge.label, /review/);

  const resume = contributions.find((entry) => entry.id === "handoff-continue");
  assert.ok(resume && resume.kind === "action");
  assert.deepEqual(resume.command, { name: "handoff", args: "continue" });
  assert.equal(resume.enabled, true);
  // The action opens the chooser; it never claims to execute by itself.
  assert.doesNotMatch(String(resume.label), /execute/i);
});

test("build: no resume action without an approved wait", () => {
  const reviewing = buildWorkflowContributions({
    mode: "plan",
    done: 0,
    total: 0,
    handoffStage: "review-pending",
  });
  assert.equal(reviewing.some((entry) => entry.id === "handoff-continue"), false);
  const idle = buildWorkflowContributions({ mode: "plan", done: 0, total: 0 });
  assert.equal(idle.some((entry) => entry.id === "handoff-continue"), false);
});

test("the orchestrator-run status row never pairs a terminal phase with a next row", () => {
  const byId = (phase: string, nextTaskId?: string) =>
    new Map(
      buildWorkflowContributions({
        mode: "orchestrator",
        done: 2,
        total: 2,
        orchestration: {
          phase,
          ...(nextTaskId ? { nextTaskId } : {}),
          view: "parent",
        },
        childPanelActive: false,
      }).map((entry) => [entry.id, entry]),
    );

  const running = byId("running", "2").get("orchestrator-run");
  assert.ok(running && running.kind === "status");
  assert.equal(running.text, "run running · next 2");

  // `orchestrationStatus()` omits `nextTaskId` once the run is terminal, so the
  // footer can never render `run completed · next 2` / `run cancelled · next 2`.
  for (const phase of ["completed", "cancelled"]) {
    const row = byId(phase).get("orchestrator-run");
    assert.ok(row && row.kind === "status", phase);
    assert.equal(row.text, `run ${phase}`);
    assert.doesNotMatch(row.text, /next/);
  }
});

test("orchestrator child rows: the run controls are one inline group and no child status row duplicates the footer", () => {
  const contributions = buildWorkflowContributions({
    mode: "orchestrator",
    done: 1,
    total: 3,
    orchestration: {
      phase: "running",
      child: { ref: "2", total: 7, phase: "running", model: "builder/model", todoDone: 1, todoTotal: 2 },
      view: "child",
    },
    childPanelActive: true,
  });
  const byId = new Map(contributions.map((entry) => [entry.id, entry]));
  // The existing `workflow-orchestrator` setStatus line owns the telemetry; a
  // second status row would duplicate it in the Desktop footer.
  assert.equal(byId.has("orchestrator-child"), false);
  for (const id of ["orchestrator-view", "orchestrator-pause", "orchestrator-abort"]) {
    assert.ok(byId.has(id), id);
  }
  const runControls = {
    id: "run-controls",
    label: "Run controls",
    order: 30,
    placement: "inline",
  };
  for (const [id, label, description, args] of [
    [
      "orchestrator-pause",
      "Pause run",
      "Pause the run at the parent (/orchestrator pause)",
      "pause",
    ],
    ["orchestrator-abort", "Abort child", "/orchestrator abort", "abort"],
  ] as const) {
    const action = byId.get(id);
    assert.ok(action && action.kind === "action", id);
    assert.equal(action.label, label);
    assert.equal(action.description, description);
    assert.deepEqual(action.command, { name: "orchestrator", args });
    assert.deepEqual(action.group, runControls);
  }
  // The menu group is ordered after the inline run controls.
  const todosGroup = { id: "todos", label: "Child todos", order: 40, placement: "menu" };
  const view = byId.get("orchestrator-view");
  assert.ok(view && view.kind === "action");
  assert.deepEqual(view.group, todosGroup);
  assert.ok(view.group.order > runControls.order);
  // Every Orchestrator action routes through the one canonical command; the
  // verb rides in `args`, the action ids stay stable for hosts.
  assert.deepEqual(view.command, { name: "orchestrator", args: "view parent" });
  assert.equal(byId.has("orchestrator-direct-build"), false);
  assert.equal(byId.has("orchestrator-host"), false);
});

test("a paused child publishes the canonical resume command and hint", () => {
  const contributions = buildWorkflowContributions({
    mode: "orchestrator",
    done: 1,
    total: 3,
    orchestration: {
      phase: "running",
      child: { ref: "2", total: 7, phase: "paused" },
      view: "parent",
    },
    childPanelActive: false,
  });
  const byId = new Map(contributions.map((entry) => [entry.id, entry]));
  const resume = byId.get("orchestrator-resume");
  assert.ok(resume && resume.kind === "action");
  assert.equal(resume.label, "Resume run");
  assert.equal(
    resume.description,
    "Resume the paused run at the parent (/orchestrator resume)",
  );
  assert.deepEqual(resume.command, { name: "orchestrator", args: "resume" });
  assert.deepEqual(resume.group, {
    id: "run-controls",
    label: "Run controls",
    order: 30,
    placement: "inline",
  });
  // The parent panel is live, so the child list is still reachable.
  assert.deepEqual(
    (byId.get("orchestrator-view") as { command?: unknown }).command,
    { name: "orchestrator", args: "view child" },
  );
  assert.equal(
    String((byId.get("orchestrator-input-hint") as { text?: string })?.text),
    "Builder paused — prompts still reach the parent; Resume run (/orchestrator resume) continues the same invocation",
  );
});

test("child telemetry stays in the footer segment, not a duplicate contribution row", () => {
  const child = {
    ref: "2",
    total: 7,
    // A closed phase union: the projection never takes an arbitrary string.
    phase: "running" as const,
    model: "open/muse-spark",
    modelRef: { provider: "open", id: "muse-spark", thinking: "high" },
    stats: {
      tokens: {
        input: 12_000,
        output: 3_000,
        cacheRead: 0,
        cacheWrite: 0,
        total: 15_000,
      },
      context: { tokens: 86_000, contextWindow: 200_000, percent: 43 },
    },
    elapsedMs: 83_000,
    todoDone: 1,
    todoTotal: 2,
  };
  const contributions = buildWorkflowContributions({
    mode: "orchestrator",
    done: 1,
    total: 3,
    orchestration: { phase: "running", child, view: "child" },
    childPanelActive: true,
  });
  assert.equal(
    contributions.some(
      (entry) => entry.kind === "status" && /^child\s/.test(entry.text),
    ),
    false,
    "no status row duplicates the footer's child telemetry",
  );
  const segments = buildWorkflowStatusSegments({
    mode: "orchestrator",
    done: 1,
    total: 3,
    commitMode: "never",
    orchestration: { phase: "running", child, view: "child" },
  });
  assert.equal(
    segments.orchestrator,
    "child running · open/muse-spark · ctx 43% (86k/200k) · ↑12k ↓3.0k · 01:23",
    "workflow-status.ts keeps building the child telemetry",
  );
});

// ── Generic composer-transform publication ───────────────────────────

import {
  buildWorkflowComposerContributions,
  type WorkflowComposerInput,
} from "./workflow-contributions.ts";
import {
  parseComposerControlContribution,
  resolveComposerControlTargets,
  COMPOSER_TRANSFORM_CONTRACT,
} from "./composer-transform.ts";

function composerInput(overrides: Partial<WorkflowComposerInput> = {}): WorkflowComposerInput {
  return {
    controlId: "refine-prompt",
    transformActionId: "refine-prompt-transform",
    label: "Refine prompt",
    description: "Send refines this draft and returns it here; it will not run the task.",
    icon: "sparkles",
    enabled: true,
    publicCommand: "prompt",
    companionCommand: "prompt-refine-companion",
    transformCommand: "prompt",
    ...overrides,
  };
}

test("composer control publishes same-owner action refs and companion metadata", () => {
  const contributions = buildWorkflowContributions({
    mode: null,
    done: 0,
    total: 0,
    composer: composerInput(),
  });
  const parsed = envelopeFor(contributions);
  assert.equal(parsed.ok, true, parsed.ok ? "" : parsed.error);
  if (!parsed.ok) return;

  const control = contributions.find((entry) => entry.kind === "composer-control");
  assert.ok(control);
  const validated = parseComposerControlContribution(control);
  assert.equal(validated.ok, true, validated.ok ? "" : validated.error.message);
  if (!validated.ok) return;
  assert.equal(validated.value.checked, false);
  assert.equal(validated.value.enabled, true);
  assert.equal(validated.value.operation.contract, COMPOSER_TRANSFORM_CONTRACT);
  assert.equal(validated.value.operation.companionCommand, "prompt-refine-companion");

  // The host resolves both references from the same owner and checks that the
  // transform action invokes the declared public command with no args.
  const projected = contributions.map((entry) => ({
    ownerId: "@dieulc/workflow",
    id: entry.id,
    kind: entry.kind,
    ...(entry.kind === "action"
      ? { label: entry.label, command: entry.command }
      : {}),
  }));
  const resolved = resolveComposerControlTargets(
    "@dieulc/workflow",
    validated.value,
    projected,
  );
  assert.equal(resolved.ok, true, resolved.ok ? "" : resolved.error.message);
  if (resolved.ok) {
    assert.deepEqual(resolved.value.transform.command, { name: "prompt" });
    assert.equal(resolved.value.toggle, undefined);
  }
});

test("composer control reflects disabled and no-composer states", () => {
  const disabled = buildWorkflowContributions({
    mode: null,
    done: 0,
    total: 0,
    composer: composerInput({ enabled: false, disabledReason: "unsupported host" }),
  });
  const off = disabled.find((entry) => entry.kind === "composer-control");
  assert.ok(off && off.kind === "composer-control");
  assert.equal(off?.enabled, false);
  assert.equal(off?.disabledReason, "unsupported host");

  // No negotiated composer input means no composer rows at all (old hosts keep
  // the status/action fallback and `/prompt`).
  const none = buildWorkflowContributions({ mode: null, done: 0, total: 0 });
  assert.equal(none.some((entry) => entry.kind === "composer-control"), false);
});

test("review mode owns input and publishes no composer control", () => {
  const contributions = buildWorkflowContributions({
    mode: null,
    done: 0,
    total: 0,
    reviewPhase: "running",
    composer: composerInput(),
  });
  assert.equal(contributions.some((entry) => entry.kind === "composer-control"), false);
});

test("composer publication is generic: two publishers build the same shape", () => {
  const a = buildWorkflowComposerContributions(composerInput());
  const b = buildWorkflowComposerContributions(
    composerInput({
      controlId: "other-control",
      transformActionId: "other-transform",
      label: "Rewrite",
      transformCommand: "other-rewrite",
      publicCommand: "other-rewrite",
      companionCommand: "other-companion",
      icon: "wand",
    }),
  );
  for (const set of [a, b]) {
    const control = set.find((entry) => entry.kind === "composer-control");
    assert.ok(control);
    assert.equal(parseComposerControlContribution(control).ok, true);
  }
  assert.equal(a.length, 2);
  assert.equal(b.length, 2);
});

// ── Desktop working message + active-panel progress ──────────────────

interface ChildHostBoot {
  pi: ReturnType<typeof import("./test-support.ts").makeFakePi>;
  ctx: ReturnType<typeof import("./test-support.ts").makeFakeCtx>["ctx"];
  made: ReturnType<typeof import("./test-support.ts").makeFakeCtx>;
  fake: ReturnType<typeof import("./test-support.ts").makeFakeOrchestratorChildFactory>;
  envelopes: Array<{
    contributions: Array<{ id: string; kind: string; label?: string; done?: number; total?: number }>;
  }>;
  cleanup(): Promise<void>;
}

async function bootChildHost(
  options: {
    todos?: Array<{ text: string; completed?: boolean }>;
    terminal?: boolean;
    branch?: Array<{ type: string; customType?: string; data?: unknown }>;
    parentModel?: { provider: string; id: string };
    childModelLabel?: string;
  } = {},
): Promise<ChildHostBoot> {
  const { default: workflowExtension } = await import("./index.ts");
  const {
    fakeSdk,
    makeFakeCtx,
    makeFakeOrchestratorChildFactory,
    makeFakePi,
    submitThenFinish,
    supportedParentToolSurface,
    tmpProject,
  } = await import("./test-support.ts");
  const { cwd, agentDir } = tmpProject();
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const pi = makeFakePi({ activeTools: ["read", "write", "edit", "bash"] });
  const fake = makeFakeOrchestratorChildFactory({
    holdPrompt: true,
    ...(options.todos ? { todos: options.todos } : {}),
    ...(options.childModelLabel ? { modelLabel: options.childModelLabel } : {}),
  });
  const { sdk } = fakeSdk({ pass1: submitThenFinish("# Plan: x") });
  const envelopes: ChildHostBoot["envelopes"] = [];
  pi.events.on("host-contributions:probe", () => {
    pi.events.emit("host-contributions:hello", {
      contractVersion: 1,
      kinds: [],
      slots: [],
    });
  });
  pi.events.on("host-contributions:update", (payload: unknown) => {
    envelopes.push(payload as ChildHostBoot["envelopes"][number]);
  });
  await workflowExtension(pi as never, {
    parentToolSurface: supportedParentToolSurface(),
    loadSdk: async () => sdk as never,
    createOrchestratorChild: fake.factory as never,
    plannotatorRequestTimeoutMs: 20,
    plannotatorRecoveryTimeoutMs: 20,
    // The terminal-specific branch registers Ctrl+Alt+O; Desktop uses its
    // working-message surface and must not claim that chord.
    isTerminalHost: () => options.terminal === true,
  } as never);
  const made = makeFakeCtx({ cwd, hasUI: true, branch: options.branch ?? [] });
  if (options.parentModel) {
    (made.ctx as any).model = options.parentModel;
  }
  await pi.emit("session_start", { reason: "startup" }, made.ctx);
  return {
    pi,
    ctx: made.ctx,
    made,
    fake,
    envelopes,
    async cleanup() {
      try {
        await pi.emit("session_shutdown", { reason: "quit" }, made.ctx);
      } catch {
        /* shutdown is best-effort in the fake host */
      }
      if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previous;
    },
  };
}

async function callHostTool(
  b: ChildHostBoot,
  name: string,
  params: Record<string, unknown>,
): Promise<{ text: string; details: Record<string, unknown> }> {
  const tool = b.pi.tools[name];
  assert.ok(tool, `${name} must be registered`);
  const result = (await tool.execute(
    `call-${name}`,
    params,
    undefined,
    undefined,
    b.ctx,
  )) as {
    content: Array<{ type: string; text?: string }>;
    details?: Record<string, unknown>;
  };
  return {
    text: result.content.map((block) => block.text ?? "").join("\n"),
    details: result.details ?? {},
  };
}

async function lifecycleTicks(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 20));
}

test("desktop: the live child hint is published as the working message and cleared on settle", async () => {
  const b = await bootChildHost();
  try {
    await b.pi.commands.orchestrator.handler("", b.ctx);
    const started = await callHostTool(b, "orchestrator_start", {
      title: "Working message",
      steps: ["Row one"],
    });
    assert.match(started.text, /created with 1 row/);
    await callHostTool(b, "orchestrator_dispatch", {
      rowRef: "1",
      instructions: "Do row one.",
    });

    // The bar renders this line verbatim, so the live child must carry the
    // exact 0.14.0 pause/abort hints.
    const live = b.made.workingMessages.at(-1);
    assert.equal(typeof live, "string");
    assert.match(String(live), /^Builder working · /);
    assert.match(String(live), /\/orchestrator pause/);
    assert.match(String(live), /\/orchestrator abort/);
    assert.ok(
      b.made.workingVisible.includes(true),
      "the message is made visible when this composer owns it",
    );

    // Paused is a stable child state, not "no activity": the resume hint must
    // stay on the bar.
    await b.pi.commands.orchestrator.handler("pause", b.ctx);
    await lifecycleTicks();
    const paused = b.made.workingMessages.at(-1);
    assert.match(String(paused), /^Orchestrator ready · Builder paused · /);
    assert.match(String(paused), /\/orchestrator resume/);
    assert.match(String(paused), /\/orchestrator abort/);

    // Resume before settling: a paused child deliberately keeps the warm
    // session, so its settlement only completes once it runs again.
    await b.pi.commands.orchestrator.handler("resume", b.ctx);
    await lifecycleTicks();

    // A settling/settled child is RETAINED warm for a bounded continue window,
    // so the surface switches to the report-ready hint instead of vanishing.
    b.fake.created[0]?.settle("row one done");
    await lifecycleTicks();
    const reportReady = b.made.workingMessages.at(-1);
    assert.match(String(reportReady), /^Orchestrator ready · Report ready · warm child retained/);
    assert.match(String(reportReady), /\/orchestrator resume/);
    assert.match(String(reportReady), /\/orchestrator retry/);
    assert.ok(
      b.made.workingVisible.includes(true),
      "the retained report-ready child still owns the working line",
    );

    // Releasing the retained child clears the stale line.
    await b.pi.commands.orchestrator.handler("abort", b.ctx);
    await lifecycleTicks();
    assert.equal(
      b.made.workingMessages.at(-1),
      undefined,
      "the working message is cleared when the retained child is released",
    );
  } finally {
    await b.cleanup();
  }
});

// ── A busy parent over a retained report ─────────────────────────────

/** The latest `workflow-orchestrator-activity` widget text (Terminal only). */
function activityWidgetText(b: ChildHostBoot): string {
  const call = [...b.made.widgetCalls]
    .reverse()
    .find((entry) => entry.key === "workflow-orchestrator-activity");
  return Array.isArray(call?.value) ? (call!.value as string[]).join("\n") : "";
}

/** A branch carrying the in-process child identity marker. */
function childMarkerBranch(): Array<{
  type: string;
  customType?: string;
  data?: unknown;
}> {
  return [
    {
      type: "custom",
      customType: ORCHESTRATOR_CHILD_ENTRY,
      data: {
        version: ORCHESTRATOR_CHILD_VERSION,
        hardConstraints: [],
        forbiddenTools: [],
        shellQuarantine: false,
        runId: "run-1",
        taskId: "task-1",
        attemptId: "attempt-1",
        ref: "1",
        total: 1,
        parentSessionRef: "parent-session",
        mode: "build",
        mayOrchestrate: false,
        createdAt: Date.now(),
      },
    },
  ];
}

/** Start Orchestrator mode and leave one row's child settled (report ready). */
async function retainReport(b: ChildHostBoot): Promise<void> {
  await b.pi.commands.orchestrator.handler("", b.ctx);
  await callHostTool(b, "orchestrator_start", {
    title: "Parent working",
    steps: ["Row one"],
  });
  await callHostTool(b, "orchestrator_dispatch", {
    rowRef: "1",
    instructions: "Do row one.",
  });
  b.fake.created[0]?.settle("row one done");
  await lifecycleTicks();
}

test("desktop: a busy parent leaves the host busy row alone and restores guidance at settle", async () => {
  const b = await bootChildHost();
  try {
    await retainReport(b);
    const idle = b.made.workingMessages.at(-1);
    assert.match(String(idle), /^Orchestrator ready · Report ready · warm child retained/);
    assert.doesNotMatch(String(idle), /working/);

    // The parent starts a turn on the report: Pi's custom report wake. The host
    // owns its busy row now; Workflow must not overwrite it with guidance.
    b.made.setIdle(false);
    await b.pi.emit(
      "before_agent_start",
      {
        messageType: "custom",
        message: {
          customType: "workflow-orchestrator-report",
          content: "report",
        },
      },
      b.ctx,
    );
    assert.equal(
      b.made.workingMessages.at(-1),
      undefined,
      "the owned idle guidance is cleared and the host busy row stays authoritative",
    );

    // `agent_end` is NOT idle: Pi may still retry, compact or continue.
    await b.pi.emit("agent_end", {}, b.ctx);
    assert.equal(
      b.made.workingMessages.at(-1),
      undefined,
      "agent_end must not write a busy guidance message",
    );

    // Final settlement restores the idle report hint.
    b.made.setIdle(true);
    await b.pi.emit("agent_settled", { aborted: false }, b.ctx);
    const settled = b.made.workingMessages.at(-1);
    assert.match(String(settled), /^Orchestrator ready · Report ready · warm child retained/);
  } finally {
    await b.cleanup();
  }
});

test("desktop: a busy parent with no guidance leaves the host working row alone", async () => {
  const b = await bootChildHost();
  try {
    await b.pi.commands.orchestrator.handler("", b.ctx);
    const before = b.made.workingMessages.length;

    b.made.setIdle(false);
    await b.pi.emit(
      "before_agent_start",
      { messageType: "user", prompt: "just a prompt" },
      b.ctx,
    );
    assert.equal(
      b.made.workingMessages.length,
      before,
      "no Orchestrator working message without a run/child/report",
    );

    await b.pi.emit("agent_settled", { aborted: false }, b.ctx);
    assert.equal(
      b.made.workingMessages.length,
      before,
      "settling an unrelated turn must not write one either",
    );
  } finally {
    await b.cleanup();
  }
});

test("desktop: releasing the retained child while the parent works clears the stale line", async () => {
  const b = await bootChildHost();
  try {
    await retainReport(b);
    b.made.setIdle(false);
    await b.pi.emit(
      "before_agent_start",
      {
        messageType: "custom",
        message: {
          customType: "workflow-orchestrator-report",
          content: "report",
        },
      },
      b.ctx,
    );
    assert.equal(
      b.made.workingMessages.at(-1),
      undefined,
      "the host busy row is not replaced while the parent works",
    );

    // Release the warm child while the parent still owns a busy turn.
    await b.pi.commands.orchestrator.handler("abort", b.ctx);
    await lifecycleTicks();
    assert.equal(
      b.made.workingMessages.at(-1),
      undefined,
      "the released report hint does not write the host's busy row",
    );
  } finally {
    await b.cleanup();
  }
});

test("desktop: session shutdown clears an owned working message", async () => {
  const b = await bootChildHost();
  try {
    await retainReport(b);
    assert.match(
      String(b.made.workingMessages.at(-1)),
      /^Orchestrator ready · Report ready/,
    );

    await b.pi.emit("session_shutdown", { reason: "quit" }, b.ctx);
    assert.equal(
      b.made.workingMessages.at(-1),
      undefined,
      "a rebind/shutdown must not leave a dead guidance line behind",
    );
  } finally {
    await b.cleanup();
  }
});

test("a child-instance run never writes a parent Working line", async () => {
  const b = await bootChildHost({ branch: childMarkerBranch() });
  try {
    const before = b.made.workingMessages.length;
    b.made.setIdle(false);
    await b.pi.emit(
      "before_agent_start",
      { messageType: "user", prompt: "child work" },
      b.ctx,
    );
    await b.pi.emit("agent_settled", { aborted: false }, b.ctx);
    assert.equal(
      b.made.workingMessages.length,
      before,
      "the child loads the same extension but must not project parent chrome",
    );
  } finally {
    await b.cleanup();
  }
});

test("terminal: the editor border marks a busy parent's retained report at every width", async () => {
  const b = await bootChildHost({ terminal: true });
  try {
    await retainReport(b);
    const editor = b.made.createEditor();
    assert.ok(editor, "the terminal host installs the Workflow editor");

    b.made.setIdle(false);
    await b.pi.emit(
      "before_agent_start",
      {
        messageType: "custom",
        message: {
          customType: "workflow-orchestrator-report",
          content: "report",
        },
      },
      b.ctx,
    );

    const wide = String((editor as any).renderTopBorder(160, 0));
    assert.match(wide, /Orchestrator working · Report ready · warm child retained/);
    assert.match(wide, /\/orchestrator retry starts a fresh child/);

    const narrow = String((editor as any).renderTopBorder(40, 0));
    assert.match(narrow, /Orchestrator working · Report ready/);
    assert.doesNotMatch(narrow, /retry starts a fresh child/);
    assert.ok(visibleWidth(narrow) <= 40);

    const minimal = String((editor as any).renderTopBorder(24, 0));
    assert.match(minimal, /Orchestrator working/, "the actor survives the narrowest fit");
    assert.ok(visibleWidth(minimal) <= 24);
  } finally {
    await b.cleanup();
  }
});

test("terminal: the no-editor widget switches idle → Working → idle without the working channel", async () => {
  const b = await bootChildHost({ terminal: true });
  try {
    // Never create the editor: the extension's compatibility widget is the
    // only Terminal surface in this case.
    await retainReport(b);
    assert.match(activityWidgetText(b), /^Orchestrator ready · Report ready · warm child retained/);

    b.made.setIdle(false);
    await b.pi.emit(
      "before_agent_start",
      {
        messageType: "custom",
        message: {
          customType: "workflow-orchestrator-report",
          content: "report",
        },
      },
      b.ctx,
    );
    assert.match(activityWidgetText(b), /^Orchestrator working · Report ready/);

    b.made.setIdle(true);
    await b.pi.emit("agent_settled", { aborted: false }, b.ctx);
    assert.match(activityWidgetText(b), /^Orchestrator ready · Report ready · warm child retained/);

    assert.equal(
      b.made.workingMessages.length,
      0,
      "the Terminal widget path must not claim the native working-message channel",
    );
  } finally {
    await b.cleanup();
  }
});

test("terminal: A-abort and B-pause reveal root activity with a simulated host spinner", async () => {
  const b = await bootChildHost({ terminal: true });
  try {
    await b.pi.commands.orchestrator.handler("", b.ctx);
    await callHostTool(b, "orchestrator_start", { title: "Activity", steps: ["Row one"] });
    await callHostTool(b, "orchestrator_dispatch", { rowRef: "1", instructions: "Do row one." });
    const first = b.fake.created[0];
    assert.ok(first);
    await b.pi.commands.orchestrator.handler("abort", b.ctx);
    await lifecycleTicks();
    const editor = b.made.createEditor();
    assert.ok(editor);
    editor.setWorkingStatusIndicator({
      kind: "working",
      renderSpinnerInBorder: () => "⠋",
      renderInBorder: () => "⠋ working",
      dispose: () => {},
    } as never);
    const widths = [138, 80, 40, 24];
    const frames = () =>
      widths.map((width) => String((editor as any).renderTopBorder(width, 0)));
    const idle = frames();
    idle.forEach((frame, index) => {
      if (widths[index] === 24) assert.match(frame, /Orchestrator ready/);
      else assert.match(frame, /Orchestrator ready · Builder aborted/);
      assert.doesNotMatch(frame, /⠋/);
    });
    b.made.setIdle(false);
    await b.pi.emit("before_agent_start", { messageType: "user", prompt: "what happened?" }, b.ctx);
    const active = frames();
    active.forEach((frame, index) => {
      assert.match(frame, /⠋/);
      if (widths[index] !== 24) assert.match(frame, /Orchestrator working · Builder aborted/);
      assert.notEqual(frame, idle[index]);
      assert.ok(visibleWidth(frame) <= widths[index]);
    });
    b.made.setIdle(true);
    await b.pi.emit("agent_settled", { aborted: false }, b.ctx);
    assert.deepEqual(frames(), idle);

    // B warm pause after A's abort report remains on the row: exact identity
    // must show the paused Builder, never A's historical report.
    const retried = await callHostTool(b, "orchestrator_retry", {
      rowRef: "1",
      instructions: "Continue row one.",
    });
    assert.equal(retried.details.code, undefined, retried.text);
    const second = b.fake.created[1];
    assert.ok(second, "fresh retry created Builder B");
    await b.pi.commands.orchestrator.handler("pause", b.ctx);
    await lifecycleTicks();
    const pausedFrames = frames();
    pausedFrames.forEach((frame, index) => {
      if (widths[index] === 24) assert.match(frame, /Orchestrator ready/);
      else assert.match(frame, /Orchestrator ready · Builder paused/);
      assert.doesNotMatch(frame, /Report ready/);
    });
  } finally {
    await b.cleanup();
  }
});

test("Q outage: a shared failed route suppresses automatic parent wakes and fresh retries", async () => {
  const b = await bootChildHost({
    parentModel: { provider: "ai-z8", id: "mistral-5-nano" },
    childModelLabel: "ai-z8/mistral-5-nano",
  });
  try {
    await b.pi.commands.orchestrator.handler("", b.ctx);
    await callHostTool(b, "orchestrator_start", { title: "Q outage", steps: ["Row one"] });
    await callHostTool(b, "orchestrator_dispatch", { rowRef: "1", instructions: "Do row one." });
    const child = b.fake.created[0];
    assert.ok(child);
    const requestedRoute = b.fake.modelRefs[0];
    assert.ok(requestedRoute, "the Builder launch recorded its route");
    (b.ctx as any).model = {
      provider: requestedRoute.provider,
      id: requestedRoute.id,
    };
    const routeLabel = `${requestedRoute.provider}/${requestedRoute.id}`;
    const sentBefore = b.pi.sent.length;
    const noticesBefore = b.made.notifies.length;
    // Error-only assistant message + settlement (no auto_retry_end): must fail
    // once, persist the failure, and never become a settled report.
    child.emit({
      type: "message_end",
      message: {
        role: "assistant",
        stopReason: "error",
        errorMessage: "HTTP 503 service unavailable (unreconciled_job)",
      },
    });
    child.emit({
      type: "agent_end",
      messages: [
        {
          role: "assistant",
          stopReason: "error",
          errorMessage: "HTTP 503 service unavailable (unreconciled_job)",
        },
      ],
    });
    child.emit({ type: "agent_settled" });
    await lifecycleTicks();
    const run = b.envelopes.length >= 0 ? undefined : undefined;
    void run;
    const status = await callHostTool(b, "orchestrator_status", {});
    assert.match(status.text, /Provider unavailable \(503\)|503 service unavailable/);
    assert.ok(status.text.includes(`Parent provider/model: ${routeLabel}`));
    assert.ok(status.text.includes(`Builder provider/model: ${routeLabel}`));
    assert.match(status.text, /Automatic parent wake: parked/);
    assert.equal(
      b.pi.sent.length,
      sentBefore,
      "automatic model wake is suppressed on the shared failed route",
    );
    const notices = b.made.notifies.slice(noticesBefore).map((n) => n.message);
    assert.ok(notices.some((message) => /Builder provider failed/.test(message)));
    assert.ok(notices.some((message) => /3\/5 rounds used|1\/5 rounds used|5 rounds|rounds used/.test(message)));
    assert.ok(notices.every((message) => message.length < 500), "bounded notice");
    const retry = await callHostTool(b, "orchestrator_retry", {
      rowRef: "1",
      instructions: "Repeat the same failed request.",
    });
    assert.match(String(retry.details.code ?? ""), /^provider_/);
    assert.equal(b.fake.created.length, 1, "no repetitive fresh launch on the failed route");
    const afterTicks = b.made.notifies.length;
    await lifecycleTicks();
    assert.equal(b.made.notifies.length, afterTicks, "no repeated notice or wake on redraw/tick");
    assert.equal(b.pi.sent.length, sentBefore);
  } finally {
    await b.cleanup();
  }
});

test("child todo commands render the active panel and preserve independent preferences", async () => {
  const { renderTodoWidget } = await import("./test-support.ts");
  const b = await bootChildHost({ todos: [{ text: "child task", completed: true }] });
  try {
    await callHostTool(b, "workflow_todo", {
      action: "update",
      todos: [{ text: "parent only", status: "pending" }],
    });
    await b.pi.commands.orchestrator.handler("", b.ctx);
    await callHostTool(b, "orchestrator_start", { title: "Child panel", steps: ["Task"] });
    await callHostTool(b, "orchestrator_dispatch", { rowRef: "1", instructions: "Do task" });
    b.fake.created[0]?.settle("done");
    await lifecycleTicks();
    const listNotice = () => b.made.notifies.at(-1)?.message ?? "";

    await b.pi.commands.todos.handler("", b.ctx);
    assert.match(listNotice(), /Child todos \(1\)/);
    assert.match(listNotice(), /child task/);
    assert.doesNotMatch(listNotice(), /parent only/);

    await b.pi.commands.todos.handler("show", b.ctx);
    assert.doesNotMatch(listNotice(), /No todos\./);
    await b.pi.commands.todos.handler("expand", b.ctx);
    await b.pi.commands.todos.handler("auto", b.ctx);
    let autoSettled = renderTodoWidget(b.made.widgetCalls, 80);
    assert.equal(autoSettled.length, 2, `settled empty? child shows header plus collapsed summary: ${autoSettled.join(" | ")}`);
    assert.ok(autoSettled.some((line) => /CHILD/.test(line)));
    assert.ok(autoSettled.some((line) => /all done/.test(line)));
    await b.pi.commands.todos.handler("show", b.ctx);
    let lines = renderTodoWidget(b.made.widgetCalls, 80);
    assert.ok(lines.some((line) => /CHILD/.test(line)), `child header: ${lines.join(" | ")}`);
    assert.ok(lines.some((line) => /child task/.test(line)), `child row: ${lines.join(" | ")}`);

    await b.pi.commands.todos.handler("collapse", b.ctx);
    lines = renderTodoWidget(b.made.widgetCalls, 80);
    assert.ok(lines.length > 0, "collapsed child remains rendered");
    assert.ok(lines.some((line) => /No todos yet · \/todos expand/.test(line)) === false,
      "a populated child uses its ordinary collapsed summary");
    await b.pi.commands.todos.handler("hide", b.ctx);
    assert.deepEqual(renderTodoWidget(b.made.widgetCalls, 80), [], "Hide removes the captured widget");
    await b.pi.commands.todos.handler("show", b.ctx);
    assert.ok(renderTodoWidget(b.made.widgetCalls, 80).length > 0, "Show reverses Hide");

    await b.pi.commands.todos.handler("clear", b.ctx);
    assert.match(listNotice(), /Cannot clear child todos/);
    await b.pi.commands.todos.handler("", b.ctx);
    assert.match(listNotice(), /Child todos \(1\)/);
    await b.pi.commands.orchestrator.handler("view parent", b.ctx);
    await b.pi.commands.todos.handler("", b.ctx);
    assert.match(listNotice(), /Todos \(1\)/);
    assert.match(listNotice(), /Task/);
    assert.doesNotMatch(listNotice(), /child task/);
    await b.pi.commands.todos.handler("clear", b.ctx);
    assert.match(listNotice(), /cleared/i);

    await b.pi.commands.orchestrator.handler("view child", b.ctx);
    await b.pi.commands.todos.handler("", b.ctx);
    assert.match(listNotice(), /Child todos \(1\)/, "parent clear does not erase child list");
    assert.ok(renderTodoWidget(b.made.widgetCalls, 80).length > 0,
      "child preference survives switching and parent clear");
  } finally {
    await b.cleanup();
  }
});

test("terminal Ctrl+Alt+O toggles the child panel, including empty child, without registering on Desktop", async () => {
  const { renderTodoWidget } = await import("./test-support.ts");
  const terminal = await bootChildHost({ terminal: true });
  const desktop = await bootChildHost();
  try {
    assert.ok(terminal.pi.shortcuts["ctrl+alt+o"] ?? terminal.pi.shortcuts["Ctrl+Alt+O"],
      "terminal host registers the TODO chord");
    assert.equal(desktop.pi.shortcuts["ctrl+alt+o"] ?? desktop.pi.shortcuts["Ctrl+Alt+O"], undefined,
      "Desktop does not register the terminal chord");
    await terminal.pi.commands.orchestrator.handler("", terminal.ctx);
    await callHostTool(terminal, "orchestrator_start", { title: "Empty child", steps: ["Task"] });
    await callHostTool(terminal, "orchestrator_dispatch", { rowRef: "1", instructions: "Do task" });
    const shortcut = terminal.pi.shortcuts["ctrl+alt+o"] ?? terminal.pi.shortcuts["Ctrl+Alt+O"];
    assert.ok(shortcut);
    const headerOnly = renderTodoWidget(terminal.made.widgetCalls, 80);
    assert.ok(headerOnly.some((line) => /CHILD/.test(line)), `header-only child: ${headerOnly.join(" | ")}`);
    assert.equal(headerOnly.length, 1, "an expanded empty child renders its header without fake rows");
    await terminal.pi.commands.todos.handler("collapse", terminal.ctx);
    const emptyCollapsed = renderTodoWidget(terminal.made.widgetCalls, 80);
    assert.ok(emptyCollapsed.some((line) => /No todos yet · \/todos expand/.test(line)),
      `collapsed empty-child summary: ${emptyCollapsed.join(" | ")}`);
    await shortcut.handler(terminal.ctx);
    assert.ok(renderTodoWidget(terminal.made.widgetCalls, 80).length > 0,
      "shortcut expands a collapsed zero-row live child");
    await terminal.pi.commands.todos.handler("hide", terminal.ctx);
    assert.deepEqual(renderTodoWidget(terminal.made.widgetCalls, 80), [],
      "Hide removes the empty child's renderer");
    await shortcut.handler(terminal.ctx);
    assert.ok(renderTodoWidget(terminal.made.widgetCalls, 80).length > 0,
      "shortcut reverses Hide and expands the empty child");
  } finally {
    await terminal.cleanup();
    await desktop.cleanup();
  }
});

test("reload and rewind never resurrect a released child panel", async () => {
  const { renderTodoWidget } = await import("./test-support.ts");
  const run = {
    schemaVersion: 1, runId: "run-restore-10", title: "Restored run",
    rows: [{ ref: "1", text: "Restored task" }], currentRef: "1",
    phase: "interrupted", createdAt: 1, updatedAt: 2,
  };
  const entry = {
    mode: "build",
    orchestratorView: "child",
    orchestratorRun: run,
    todos: [{ text: "Ordinary row", status: "pending", step: 1 }],
    todoPanel: {
      preference: "collapsed", preferenceScope: "/parent/plan.md",
      childPreference: "hidden", childPreferenceScope: "child-run:run-restore-10",
      promptAfterSettle: true, completedSignature: "parent-completion-sentinel",
    },
  };
  const branch = [{ type: "custom", customType: "workflow", data: entry }];
  const b = await bootChildHost({ branch, terminal: true });
  try {
    await b.pi.emit("session_start", { reason: "reload" }, b.ctx);
    b.pi.events.emit("host-contributions:hello", { contractVersion: 1, kinds: [], slots: [] });
    assert.equal(b.fake.created.length, 0, "restore creates no child controller or provider turn");
    assert.doesNotMatch(
      renderTodoWidget(b.made.widgetCalls, 80).join(" "),
      /CHILD/,
      "a saved Child view never manufactures a child header",
    );

    // Explicit Child has no eligible launch: it falls back to the parent list.
    await b.pi.commands.orchestrator.handler("view child", b.ctx);
    await b.pi.commands.todos.handler("", b.ctx);
    assert.doesNotMatch(b.made.notifies.at(-1)?.message ?? "", /Child todos/);
    assert.match(b.made.notifies.at(-1)?.message ?? "", /Todos \(1\)/);

    // The authored child preference stays stored, unused, for a future child.
    const panel = () => {
      const last = [...b.pi.entries].reverse().find((item) => item.type === "workflow");
      return (last?.data as { todoPanel?: Record<string, unknown> } | undefined)?.todoPanel;
    };
    await b.pi.commands.todos.handler("expand", b.ctx);
    assert.equal(panel()?.childPreference, "hidden");
    assert.equal(panel()?.childPreferenceScope, "child-run:run-restore-10");

    // A rewind replays the same branch and still shows no phantom child.
    const rewound = (await import("./test-support.ts")).makeFakeCtx({
      cwd: b.ctx.cwd,
      hasUI: true,
      branch: [{ type: "custom", customType: "workflow", data: entry }],
    });
    await b.pi.emit("session_tree", {}, rewound.ctx);
    assert.equal(b.fake.created.length, 0);
    assert.doesNotMatch(renderTodoWidget(rewound.widgetCalls, 80).join(" "), /CHILD/);
  } finally {
    await b.cleanup();
  }
});

test("child display refreshes preserve non-default parent bookkeeping and stale state", async () => {
  const { renderTodoWidget } = await import("./test-support.ts");
  const run = {
    schemaVersion: 1, runId: "row10-bookkeeping-run", title: "Bookkeeping run",
    rows: [{ ref: "1", text: "Child work" }], currentRef: "1", phase: "completed", createdAt: 1, updatedAt: 2,
  };
  const branch = [{ type: "custom", customType: "workflow", data: {
    mode: "orchestrator", orchestratorView: "child", orchestratorRun: run,
    todos: [{ text: "Parent pending", status: "pending", step: 1 }],
    todoPanel: { preference: "expanded", preferenceScope: "/parent/plan.md", promptAfterSettle: true,
      completedSignature: "parent-sentinel", childPreference: "expanded", childPreferenceScope: "child-run:row10-bookkeeping-run" },
  } }];
  const b = await bootChildHost({ branch, todos: [{ text: "Child pending" }] });
  try {
    const persistedPanel = () => {
      const entry = [...b.pi.entries].reverse().find((item) => item.type === "workflow");
      return (entry?.data as { todoPanel?: Record<string, unknown> } | undefined)?.todoPanel;
    };
    await b.pi.emit("session_start", { reason: "reload" }, b.ctx);
    // Entering Orchestrator persists the restored delegation panel without
    // letting ordinary Direct Build rendering consume the sentinels.
    await b.pi.commands.orchestrator.handler("", b.ctx);
    await callHostTool(b, "orchestrator_start", { title: "Child", steps: ["work"] });
    await callHostTool(b, "orchestrator_dispatch", { rowRef: "1", instructions: "Do child work" });
    await b.pi.commands.todos.handler("show", b.ctx);
    await b.pi.commands.todos.handler("collapse", b.ctx);
    const whileOpen = persistedPanel();
    assert.equal(whileOpen?.promptAfterSettle, true);
    assert.equal(whileOpen?.completedSignature, "parent-sentinel");
    b.fake.created[0]?.settle("done");
    await lifecycleTicks();
    await b.pi.commands.todos.handler("auto", b.ctx);
    const afterSettle = persistedPanel();
    assert.equal(afterSettle?.promptAfterSettle, true);
    assert.equal(afterSettle?.completedSignature, "parent-sentinel");

    // Release back to the delegated parent: it never inherits or clears the
    // ordinary list's stale/bookkeeping sentinels.
    await releaseRow(b);
    const delegatedRows = renderTodoWidget(b.made.widgetCalls, 80);
    assert.ok(delegatedRows.some((line) => /work/.test(line)), `delegated roadmap: ${delegatedRows.join(" | ")}`);
    assert.doesNotMatch(
      delegatedRows.join(" "),
      /⚠/,
      "delegated parent never shows the ordinary stale marker",
    );
    assert.equal(persistedPanel()?.promptAfterSettle, true);
    assert.equal(persistedPanel()?.completedSignature, "parent-sentinel");
  } finally { await b.cleanup(); }
});

test("child widget renders Build-accent styling on the actual active row body", async () => {
  const { renderTodoWidget } = await import("./test-support.ts");
  const b = await bootChildHost({ todos: [{ text: "Build accent body" }] });
  try {
    await b.pi.commands.orchestrator.handler("", b.ctx);
    await callHostTool(b, "orchestrator_start", { title: "Accent", steps: ["task"] });
    await callHostTool(b, "orchestrator_dispatch", { rowRef: "1", instructions: "Work" });
    b.fake.created[0]?.settle("done");
    await lifecycleTicks();
    await b.pi.commands.todos.handler("show", b.ctx);
    const colors: string[] = [];
    const rows = renderTodoWidget(b.made.widgetCalls, 100, {
      fg: (color, text) => { colors.push(color); return `<${color}>${text}</${color}>`; },
      bold: (text) => text,
      strikethrough: (text) => text,
    });
    assert.ok(rows.some((line) => line.includes("Build accent body")), rows.join(" | "));
    assert.ok(colors.includes("accent"), `Build accent must be requested: ${colors.join(",")}`);
    assert.ok(rows.some((line) => /<accent>.*Build accent body/.test(line)),
      `active row BODY uses Build accent: ${rows.join(" | ")}`);
  } finally { await b.cleanup(); }
});

test("desktop: progress counts follow the active child panel", async () => {
  const b = await bootChildHost({
    todos: [
      { text: "child a", completed: true },
      { text: "child b", completed: false },
    ],
  });
  try {
    // The parent list has three rows; the child's own list has two.
    await callHostTool(b, "workflow_todo", {
      action: "update",
      todos: [
        { text: "parent a", status: "completed" },
        { text: "parent b", status: "pending" },
        { text: "parent c", status: "pending" },
      ],
    });
    const progressOf = () => {
      const envelope = b.envelopes.at(-1);
      assert.ok(envelope, "an envelope was published");
      const row = envelope!.contributions.find((entry) => entry.id === "todos");
      assert.ok(row && row.kind === "progress", "the progress row is published");
      return row!;
    };
    // The parent panel is active before dispatch: its three rows drive the
    // footer count.
    const parentProgress = progressOf();
    assert.equal(parentProgress.label, "Todos");
    assert.equal(parentProgress.total, 3);
    assert.equal(parentProgress.done, 1);

    await b.pi.commands.orchestrator.handler("", b.ctx);
    await callHostTool(b, "orchestrator_start", {
      title: "Active panel",
      steps: ["Row one"],
    });
    await callHostTool(b, "orchestrator_dispatch", {
      rowRef: "1",
      instructions: "Do row one.",
    });

    // A live child makes its (still empty) list the active panel: no stale
    // parent progress row may survive.
    const liveEnvelope = b.envelopes.at(-1);
    assert.ok(liveEnvelope, "an envelope was published");
    assert.equal(
      liveEnvelope!.contributions.some((entry) => entry.id === "todos"),
      false,
      "an empty child list does not publish the parent's three rows",
    );

    b.fake.created[0]?.settle("row one done");
    await lifecycleTicks();
    const after = progressOf();
    assert.equal(after.label, "Child todos");
    assert.equal(after.total, 2, "the child panel's two rows drive the count");
    assert.equal(after.done, 1);
  } finally {
    await b.cleanup();
  }
});

test("released child returns TODOs to the delegated parent and Direct Build keeps its own list", async () => {
  const { renderTodoWidget } = await import("./test-support.ts");
  const b = await bootChildHost({ todos: [{ text: "child local row" }] });
  try {
    await callHostTool(b, "workflow_todo", {
      action: "update",
      todos: [{ text: "ordinary parent row", status: "pending" }],
    });
    await b.pi.commands.orchestrator.handler("", b.ctx);
    await callHostTool(b, "orchestrator_start", {
      title: "Delegation",
      steps: ["Delegated row one", "Delegated row two"],
    });
    await callHostTool(b, "orchestrator_dispatch", {
      rowRef: "1",
      instructions: "Do row one",
    });
    b.fake.created[0]?.settle("row one reported");
    await lifecycleTicks();

    // The retained warm report keeps the child's own list in Auto.
    let lines = renderTodoWidget(b.made.widgetCalls, 80);
    assert.ok(lines.some((line) => /CHILD/.test(line)), `warm child header: ${lines.join(" | ")}`);
    assert.ok(lines.some((line) => /child local row/.test(line)), `warm child rows: ${lines.join(" | ")}`);

    const detail = await callHostTool(b, "orchestrator_status", { rowRef: "1" });
    const runId = /Run (run-\S+)/.exec(detail.text)?.[1] ?? "";
    const attemptId = /attempt (row-\S+)/.exec(detail.text)?.[1] ?? "";
    const revision = Number(/row revision (\d+)/.exec(detail.text)?.[1]);
    assert.ok(runId && attemptId && Number.isInteger(revision), `status identity: ${detail.text.slice(0, 300)}`);
    const released = await callHostTool(b, "orchestrator_release", {
      rowRef: "1",
      expectedRunId: runId,
      expectedAttemptId: attemptId,
      expectedRevision: revision,
    });
    assert.match(released.text, /Released the report-ready Build child/);

    // The FIRST release repaint is the delegated parent's roadmap.
    lines = renderTodoWidget(b.made.widgetCalls, 80);
    assert.ok(
      lines.some((line) => /Delegated row one/.test(line)),
      `delegated parent rows after release: ${lines.join(" | ")}`,
    );
    assert.doesNotMatch(lines.join(" "), /CHILD/, "no released child header");
    assert.doesNotMatch(lines.join(" "), /child local row/, "no released child rows");
    const envelope = b.envelopes.at(-1)!;
    const byId = (id: string) =>
      envelope.contributions.find((entry) => entry.id === id) as
        | { id: string; label?: string; total?: number; command?: unknown }
        | undefined;
    assert.equal(byId("todos")?.label, "Todos", "Desktop progress follows the delegated parent");
    assert.equal(byId("todos")?.total, 2);
    assert.equal(byId("orchestrator-view"), undefined, "no Show child todos no-op after release");

    // A later Direct Build gets its ordinary parent list, not the released child.
    await b.pi.commands.build.handler("", b.ctx);
    await callHostTool(b, "workflow_todo", {
      action: "update",
      todos: [{ text: "direct build row", status: "pending" }],
    });
    lines = renderTodoWidget(b.made.widgetCalls, 80);
    assert.ok(lines.some((line) => /direct build row/.test(line)), `Direct Build rows: ${lines.join(" | ")}`);
    assert.doesNotMatch(lines.join(" "), /CHILD/, "no released child header in Direct Build");
    assert.doesNotMatch(lines.join(" "), /child local row/, "no released child rows in Direct Build");
  } finally {
    await b.cleanup();
  }
});

async function statusIdentity(b: ChildHostBoot, rowRef = "1") {
  const detail = await callHostTool(b, "orchestrator_status", { rowRef });
  const runId = /Run (run-\S+)/.exec(detail.text)?.[1] ?? "";
  const attemptId = /attempt (row-\S+)/.exec(detail.text)?.[1] ?? "";
  const revision = Number(/row revision (\d+)/.exec(detail.text)?.[1]);
  assert.ok(runId && attemptId && Number.isInteger(revision), `status identity: ${detail.text.slice(0, 300)}`);
  return { runId, attemptId, revision };
}

async function releaseRow(b: ChildHostBoot, rowRef = "1") {
  const identity = await statusIdentity(b, rowRef);
  return callHostTool(b, "orchestrator_release", {
    rowRef,
    expectedRunId: identity.runId,
    expectedAttemptId: identity.attemptId,
    expectedRevision: identity.revision,
  });
}

test("a warm Continue keeps the child panel; release and the next dispatch follow in Auto", async () => {
  const { renderTodoWidget } = await import("./test-support.ts");
  const b = await bootChildHost({ todos: [{ text: "child local row" }] });
  try {
    await b.pi.commands.orchestrator.handler("", b.ctx);
    await callHostTool(b, "orchestrator_start", {
      title: "Continue",
      steps: ["Delegated one", "Delegated two"],
    });
    await callHostTool(b, "orchestrator_dispatch", { rowRef: "1", instructions: "Do row one" });
    b.fake.created[0]?.settle("first report");
    await lifecycleTicks();
    assert.ok(renderTodoWidget(b.made.widgetCalls, 80).some((line) => /CHILD/.test(line)));

    const continued = await callHostTool(b, "orchestrator_continue", {
      rowRef: "1",
      repair: "tighten the check",
    });
    assert.doesNotMatch(continued.text, /refus|not bound|unavailable/i);
    await lifecycleTicks();
    const warm = renderTodoWidget(b.made.widgetCalls, 80);
    assert.ok(warm.some((line) => /CHILD/.test(line)), `warm continue keeps the child: ${warm.join(" | ")}`);
    assert.doesNotMatch(warm.join(" "), /Delegated one/, "no Parent flash between retained rounds");

    // Release the retained round, then a fresh dispatch must follow in Auto.
    b.fake.created[0]?.settle("second report");
    await lifecycleTicks();
    const released = await releaseRow(b);
    assert.match(released.text, /Released/);
    const parent = renderTodoWidget(b.made.widgetCalls, 80);
    assert.ok(parent.some((line) => /Delegated one/.test(line)), `release shows Parent: ${parent.join(" | ")}`);
    await callHostTool(b, "orchestrator_dispatch", { rowRef: "1", instructions: "Fresh row one" });
    assert.equal(b.fake.created.length, 2, "the next dispatch starts exactly one fresh child");
    const fresh = renderTodoWidget(b.made.widgetCalls, 80);
    assert.ok(fresh.some((line) => /CHILD/.test(line)), `fresh dispatch follows in Auto: ${fresh.join(" | ")}`);
  } finally {
    await b.cleanup();
  }
});

test("session_tree detaches owned child TODO presentation until a fresh launch", async () => {
  const { renderTodoWidget } = await import("./test-support.ts");
  for (const settle of [false, true]) {
    const branch: Array<{ type: string; customType?: string; data?: unknown }> = [];
    const b = await bootChildHost({ branch, todos: [{ text: "child local row" }] });
    try {
      await b.pi.commands.orchestrator.handler("", b.ctx);
      await callHostTool(b, "orchestrator_start", {
        title: `Tree ${settle ? "reported" : "running"}`,
        steps: ["Delegated one", "Delegated two"],
      });
      await callHostTool(b, "orchestrator_dispatch", { rowRef: "1", instructions: "Do row one" });
      if (settle) {
        b.fake.created[0]?.settle("report");
        await lifecycleTicks();
      }
      assert.ok(renderTodoWidget(b.made.widgetCalls, 80).some((line) => /CHILD/.test(line)));

      // The branch replays the current persisted workflow entries.
      branch.push(...b.pi.entries.filter((entry) => entry.type === "workflow"));
      await b.pi.emit("session_tree", {}, b.ctx);
      await lifecycleTicks();

      const parent = renderTodoWidget(b.made.widgetCalls, 80);
      assert.ok(parent.some((line) => /Delegated one/.test(line)), `rewind shows Parent: ${parent.join(" | ")}`);
      assert.doesNotMatch(parent.join(" "), /CHILD/, "rewind detaches the child header");
      const envelope = b.envelopes.at(-1)!;
      assert.equal(
        envelope.contributions.find((entry) => entry.id === "orchestrator-view"),
        undefined,
        "no Show child todos no-op while the panel is detached",
      );

      await b.pi.commands.orchestrator.handler("view child", b.ctx);
      const explicit = renderTodoWidget(b.made.widgetCalls, 80);
      assert.ok(
        explicit.some((line) => /Delegated one/.test(line)),
        `explicit Child falls back after rewind: ${explicit.join(" | ")}`,
      );
      assert.equal(b.fake.created[0]?.promptCalls, 1, "the attached child keeps running untouched");

      // End its custody, then a fresh dispatch re-arms the toggle in Auto.
      await b.pi.commands.orchestrator.handler("abort", b.ctx);
      await lifecycleTicks();
      await callHostTool(b, "orchestrator_dispatch", { rowRef: "1", instructions: "Fresh row" });
      const freshView = b.envelopes
        .at(-1)!
        .contributions.find((entry) => entry.id === "orchestrator-view") as
        | { label?: string }
        | undefined;
      assert.ok(freshView, "a fresh launch advertises the TODO toggle again");
      assert.equal(freshView.label, "Show parent todos");
      await b.pi.commands.orchestrator.handler("view parent", b.ctx);
      assert.ok(renderTodoWidget(b.made.widgetCalls, 80).some((line) => /Delegated one/.test(line)));
      const toggle = b.envelopes
        .at(-1)!
        .contributions.find((entry) => entry.id === "orchestrator-view") as
        | { label?: string; command?: unknown }
        | undefined;
      assert.equal(toggle?.label, "Show child todos");
    } finally {
      await b.cleanup();
    }
  }
});

test("delegated repaint leaves ordinary Direct Build bookkeeping untouched", async () => {
  const { renderTodoWidget } = await import("./test-support.ts");
  const branch = [{
    type: "custom",
    customType: "workflow",
    data: {
      mode: "build",
      todos: [{ text: "ordinary row", status: "completed", step: 1 }],
      todoPanel: {
        preference: "expanded",
        preferenceScope: "/parent/plan.md",
        promptAfterSettle: true,
        completedSignature: "ordinary-sentinel",
      },
    },
  }];
  const b = await bootChildHost({ branch, todos: [{ text: "child local row" }] });
  try {
    const persistedPanel = () => {
      const entry = [...b.pi.entries].reverse().find((item) => item.type === "workflow");
      return (entry?.data as { todoPanel?: Record<string, unknown> } | undefined)?.todoPanel;
    };
    await b.pi.emit("session_start", { reason: "reload" }, b.ctx);
    await b.pi.commands.orchestrator.handler("", b.ctx);
    await callHostTool(b, "orchestrator_start", {
      title: "Delegated",
      steps: ["Delegated one", "Delegated two"],
    });
    assert.equal(persistedPanel()?.promptAfterSettle, true, "restored ordinary prompt flag");
    assert.equal(persistedPanel()?.completedSignature, "ordinary-sentinel", "restored ordinary signature");
    await callHostTool(b, "orchestrator_dispatch", { rowRef: "1", instructions: "Do row one" });
    b.fake.created[0]?.settle("report");
    await lifecycleTicks();

    // Release repaints the DELEGATED parent list, which must not consume the
    // ordinary list's prompt/completion bookkeeping.
    await releaseRow(b);
    assert.equal(persistedPanel()?.promptAfterSettle, true, "delegated repaint keeps the ordinary prompt flag");
    assert.equal(
      persistedPanel()?.completedSignature,
      "ordinary-sentinel",
      "delegated repaint keeps the ordinary completion signature",
    );
    assert.ok(renderTodoWidget(b.made.widgetCalls, 80).some((line) => /Delegated one/.test(line)), "delegated roadmap stays visible");
  } finally {
    await b.cleanup();
  }
});

test("skip and stop release the child panel and the next row still follows in Auto", async () => {
  const { renderTodoWidget } = await import("./test-support.ts");
  const b = await bootChildHost({ todos: [{ text: "child local row" }] });
  try {
    await b.pi.commands.orchestrator.handler("", b.ctx);
    await callHostTool(b, "orchestrator_start", {
      title: "Skip",
      steps: ["Delegated one", "Delegated two"],
    });
    await callHostTool(b, "orchestrator_dispatch", { rowRef: "1", instructions: "Do row one" });
    b.fake.created[0]?.settle("done");
    await lifecycleTicks();
    assert.ok(renderTodoWidget(b.made.widgetCalls, 80).some((line) => /CHILD/.test(line)));

    const identity = await statusIdentity(b);
    const skipped = await callHostTool(b, "orchestrator_skip", {
      rowRef: "1",
      expectedRunId: identity.runId,
      expectedAttemptId: identity.attemptId,
      expectedRevision: identity.revision,
      kind: "unresolved",
      reason: "test unwind of the reported row",
    });
    assert.doesNotMatch(skipped.text, /refus/i);
    const parent = renderTodoWidget(b.made.widgetCalls, 80);
    assert.ok(parent.some((line) => /Delegated two/.test(line)), `skip shows Parent: ${parent.join(" | ")}`);
    assert.doesNotMatch(parent.join(" "), /CHILD/, "skip detaches the released child header");

    // The next row still starts its own child in Auto, then stop returns Parent.
    await callHostTool(b, "orchestrator_dispatch", { rowRef: "2", instructions: "Do row two" });
    assert.ok(renderTodoWidget(b.made.widgetCalls, 80).some((line) => /CHILD/.test(line)));
    await b.pi.commands.orchestrator.handler("stop", b.ctx);
    await lifecycleTicks();
    assert.doesNotMatch(
      renderTodoWidget(b.made.widgetCalls, 80).join(" "),
      /CHILD/,
      "stop disposes the child and shows the parent scope",
    );
  } finally {
    await b.cleanup();
  }
});
