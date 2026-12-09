/**
 * Live AppPilot role/mode ceiling tests.
 *
 * The workflow publishes a versioned, per-session entry; AppPilot re-reads it
 * on every effect. These tests pin the decision matrix, the emergency exit, the
 * reviewer-owned denial, and the registry lifecycle (publish, unpublish,
 * reload/rebind replacement, foreign-registry fail-closed).
 *
 * The consumer mirror below reproduces AppPilot's published read rule
 * (`host-role-ceiling.ts`): no registry at all → standalone allowed; malformed
 * registry → denied; `matches.length !== 1` → denied; otherwise the entry's
 * answer. It is a local mirror, not a cross-package import, so the workflow
 * package keeps no dependency on AppPilot.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  APPPILOT_OPERATION_CLASSES,
  LIVE_ROLE_CEILING_REGISTRY_KEY,
  classifyAppPilotRequest,
  countSessionCeilings,
  decideAppPilotCeiling,
  publishSessionLiveCeiling,
  type LiveRoleCeilingHost,
  type WorkflowAppPilotLiveState,
} from "./app-pilot-live-ceiling.ts";

const SESSION = "session-live";

function scratchHost(): LiveRoleCeilingHost {
  return {} as LiveRoleCeilingHost;
}

function request(effect: string, operation?: string) {
  return {
    contractVersion: 1,
    effect,
    ...(operation === undefined ? {} : { operation }),
    task: {
      rootId: "root",
      taskId: "task",
      attemptId: "attempt",
      sessionId: SESSION,
      environmentId: "env",
    },
  };
}

const CAPTURE = request("capture", "capture");
const OBSERVE = request("capture", "observe");
const INPUT = request("native-action", "click");
const STATUS = request("status", "status");
const STOP = request("safe-control", "detach");

function state(
  overrides: Partial<WorkflowAppPilotLiveState> = {},
): WorkflowAppPilotLiveState {
  return {
    mode: "build",
    role: "builder",
    forcedRole: null,
    reviewerOwned: false,
    sessionId: SESSION,
    ...overrides,
  };
}

/** Mirror of AppPilot's published reader rule. */
function appPilotReader(
  host: LiveRoleCeilingHost,
  sessionId: string,
  req: unknown,
): boolean {
  const registry = host[LIVE_ROLE_CEILING_REGISTRY_KEY];
  if (registry === undefined) return true; // standalone: its own gates still apply
  if (
    !registry ||
    typeof registry !== "object" ||
    (registry as { version?: unknown }).version !== 1 ||
    !Array.isArray((registry as { entries?: unknown }).entries)
  ) {
    return false; // malformed registry fails closed
  }
  const entries = (registry as {
    entries: Array<{ sessionId: () => string | undefined; ceiling: (r: unknown) => boolean }>;
  }).entries;
  const matches = entries.filter((entry) => {
    try {
      return entry.sessionId() === sessionId;
    } catch {
      return false;
    }
  });
  if (matches.length !== 1) return false; // absent or ambiguous authority
  try {
    return matches[0]!.ceiling(req);
  } catch {
    return false;
  }
}

// ── Classification ────────────────────────────────────────────────────

test("classification is by exact operation/eect, never by a safe effect alone", () => {
  assert.equal(classifyAppPilotRequest(OBSERVE), "capture-or-observe");
  assert.equal(classifyAppPilotRequest(CAPTURE), "capture-or-observe");
  assert.equal(classifyAppPilotRequest(INPUT), "native-action");
  assert.equal(classifyAppPilotRequest(STATUS), "safe-status");
  assert.equal(classifyAppPilotRequest(STOP), "safe-stop");
  // An observe operation cannot be smuggled through safe-control.
  assert.equal(
    classifyAppPilotRequest(request("safe-control", "observe")),
    "capture-or-observe",
  );
  // Unknown / malformed are never treated as safe.
  assert.equal(classifyAppPilotRequest(request("safe-control", "shell-that-is-not")), "unknown");
  assert.equal(classifyAppPilotRequest({ contractVersion: 1, effect: "nope" }), "unknown");
  assert.equal(classifyAppPilotRequest(null), "unknown");
  assert.equal(APPPILOT_OPERATION_CLASSES.observe, "capture-or-observe");
});

// ── Decision matrix ───────────────────────────────────────────────────

test("Build and Orchestrator may act; safe controls stay available", () => {
  for (const live of [state(), state({ mode: "orchestrator", role: "orchestrator" })]) {
    assert.equal(decideAppPilotCeiling(live, CAPTURE).allowed, true);
    assert.equal(decideAppPilotCeiling(live, INPUT).allowed, true);
    assert.equal(decideAppPilotCeiling(live, STATUS).allowed, true);
    assert.equal(decideAppPilotCeiling(live, STOP).allowed, true);
  }
});

test("Plan denies capture and native action but keeps the emergency exit", () => {
  const plan = state({ mode: "plan", role: "planner" });
  assert.deepEqual(
    { allowed: decideAppPilotCeiling(plan, CAPTURE).allowed, reason: decideAppPilotCeiling(plan, CAPTURE).reason },
    { allowed: false, reason: "DENIED_MODE_PLAN" },
  );
  assert.equal(decideAppPilotCeiling(plan, INPUT).allowed, false);
  assert.equal(decideAppPilotCeiling(plan, STATUS).allowed, true);
  assert.equal(decideAppPilotCeiling(plan, STOP).allowed, true);
});

test("ordinary Default (no mode, no role) may act", () => {
  const def = state({ mode: null, role: null });
  assert.equal(decideAppPilotCeiling(def, CAPTURE).allowed, true);
  assert.equal(decideAppPilotCeiling(def, INPUT).allowed, true);
});

test("restricted roles deny even in Build", () => {
  assert.equal(
    decideAppPilotCeiling(state({ role: "planner" }), CAPTURE).reason,
    "DENIED_ROLE_PLANNER",
  );
  assert.equal(
    decideAppPilotCeiling(state({ role: "explorer" }), CAPTURE).reason,
    "DENIED_ROLE_EXPLORER",
  );
  assert.equal(
    decideAppPilotCeiling(state({ role: "reviewer" }), CAPTURE).reason,
    "DENIED_ROLE_REVIEWER",
  );
});

test("a reviewer-owned turn denies action even while the visible mode is Build or Orchestrator", () => {
  for (const mode of ["build", "orchestrator"] as const) {
    const live = state({ mode, reviewerOwned: true });
    const decision = decideAppPilotCeiling(live, CAPTURE);
    assert.equal(decision.allowed, false);
    assert.equal(decision.reason, "DENIED_REVIEW_OWNER");
    assert.equal(decideAppPilotCeiling(live, INPUT).allowed, false);
    // Safe controls are the emergency exit and stay open.
    assert.equal(decideAppPilotCeiling(live, STATUS).allowed, true);
    assert.equal(decideAppPilotCeiling(live, STOP).allowed, true);
  }
});

test("a forced role must be an execution role and never lifts Plan", () => {
  assert.equal(
    decideAppPilotCeiling(state({ forcedRole: "builder" }), CAPTURE).allowed,
    true,
  );
  assert.equal(
    decideAppPilotCeiling(state({ forcedRole: "planner" }), CAPTURE).reason,
    "DENIED_FORCED_ROLE",
  );
  assert.equal(
    decideAppPilotCeiling(state({ forcedRole: "explorer" }), CAPTURE).reason,
    "DENIED_FORCED_ROLE",
  );
  // `build` is a mode, not a role, so it is not a valid forced role.
  assert.equal(
    decideAppPilotCeiling(state({ forcedRole: "build" }), CAPTURE).reason,
    "DENIED_FORCED_ROLE",
  );
  const forcedInPlan = state({ mode: "plan", role: "planner", forcedRole: "builder" });
  assert.equal(decideAppPilotCeiling(forcedInPlan, CAPTURE).reason, "DENIED_MODE_PLAN");
});

test("no live session, unknown operations and unhandled combinations fail closed", () => {
  assert.equal(
    decideAppPilotCeiling(state({ sessionId: undefined }), CAPTURE).reason,
    "DENIED_NO_LIVE_SESSION",
  );
  assert.equal(
    decideAppPilotCeiling(state(), { contractVersion: 1, effect: "native-action", operation: "teleport" }).reason,
    "DENIED_UNKNOWN_OPERATION",
  );
  assert.equal(
    decideAppPilotCeiling(state(), { contractVersion: 99, effect: "capture", operation: "capture" }).reason,
    "DENIED_INVALID_CONTRACT",
  );
  assert.equal(
    decideAppPilotCeiling(state({ role: null }), CAPTURE).reason,
    "DENIED_MODE_RESTRICTED",
  );
});

// ── Registry lifecycle ────────────────────────────────────────────────

test("publish makes exactly one entry readable by the AppPilot rule; unpublish removes it", () => {
  const host = scratchHost();
  const live = state();
  const unpublish = publishSessionLiveCeiling({
    sessionId: SESSION,
    live: () => live,
    target: host,
  });

  assert.equal(countSessionCeilings(SESSION, host), 1);
  assert.equal(appPilotReader(host, SESSION, CAPTURE), true);
  assert.equal(appPilotReader(host, "another-session", CAPTURE), false);

  unpublish();
  unpublish(); // idempotent
  assert.equal(countSessionCeilings(SESSION, host), 0);
  assert.equal(host[LIVE_ROLE_CEILING_REGISTRY_KEY], undefined);
  // No registry at all is standalone AppPilot, which is allowed.
  assert.equal(appPilotReader(host, SESSION, CAPTURE), true);
});

test("the published closure reads live state on every call, never a snapshot", () => {
  const host = scratchHost();
  let live = state();
  publishSessionLiveCeiling({ sessionId: SESSION, live: () => live, target: host });

  assert.equal(appPilotReader(host, SESSION, CAPTURE), true);
  live = state({ mode: "plan", role: "planner" });
  assert.equal(appPilotReader(host, SESSION, CAPTURE), false);
  live = state({ reviewerOwned: true });
  assert.equal(appPilotReader(host, SESSION, CAPTURE), false);
  live = state();
  assert.equal(appPilotReader(host, SESSION, CAPTURE), true);
});

test("a reload/rebind replaces the stale entry for the same session instead of stacking or refusing", () => {
  const host = scratchHost();
  let firstLive = state({ mode: "plan", role: "planner" });
  publishSessionLiveCeiling({ sessionId: SESSION, live: () => firstLive, target: host });
  assert.equal(appPilotReader(host, SESSION, CAPTURE), false);

  // The reloaded instance never received the previous unpublish handle.
  let secondLive = state();
  publishSessionLiveCeiling({ sessionId: SESSION, live: () => secondLive, target: host });

  assert.equal(countSessionCeilings(SESSION, host), 1);
  assert.equal(appPilotReader(host, SESSION, CAPTURE), true);

  // The dead closure no longer decides anything.
  firstLive = state();
  assert.equal(appPilotReader(host, SESSION, CAPTURE), true);
  secondLive = state({ mode: "plan", role: "planner" });
  assert.equal(appPilotReader(host, SESSION, CAPTURE), false);
});

test("unpublishing a stale entry never removes the live entry of another session", () => {
  const host = scratchHost();
  const stale = publishSessionLiveCeiling({
    sessionId: SESSION,
    live: () => state(),
    target: host,
  });
  const replacement = publishSessionLiveCeiling({
    sessionId: SESSION,
    live: () => state(),
    target: host,
  });
  assert.equal(countSessionCeilings(SESSION, host), 1);
  stale(); // the previous lifetime's handle is inert for the new entry
  assert.equal(countSessionCeilings(SESSION, host), 1);
  replacement();
  assert.equal(countSessionCeilings(SESSION, host), 0);
});

test("a foreign or malformed registry is never overwritten and fails closed", () => {
  const host = scratchHost();
  host[LIVE_ROLE_CEILING_REGISTRY_KEY] = { version: 99, entries: [] };
  const unpublish = publishSessionLiveCeiling({
    sessionId: SESSION,
    live: () => state(),
    target: host,
  });
  // The publisher declined to repair it.
  assert.deepEqual(host[LIVE_ROLE_CEILING_REGISTRY_KEY], { version: 99, entries: [] });
  assert.equal(appPilotReader(host, SESSION, CAPTURE), false);
  unpublish();

  const broken = scratchHost();
  broken[LIVE_ROLE_CEILING_REGISTRY_KEY] = "not-a-registry";
  publishSessionLiveCeiling({ sessionId: SESSION, live: () => state(), target: broken });
  assert.equal(broken[LIVE_ROLE_CEILING_REGISTRY_KEY], "not-a-registry");
  assert.equal(appPilotReader(broken, SESSION, CAPTURE), false);
});

test("a throwing live provider denies instead of widening authority", () => {
  const host = scratchHost();
  publishSessionLiveCeiling({
    sessionId: SESSION,
    live: () => {
      throw new Error("state unavailable");
    },
    target: host,
  });
  assert.equal(appPilotReader(host, SESSION, CAPTURE), false);
});

test("the publisher requires a non-empty session id and a live provider", () => {
  assert.throws(() => publishSessionLiveCeiling({ sessionId: "  ", live: () => state() }), TypeError);
  assert.throws(
    () => publishSessionLiveCeiling({ sessionId: SESSION, live: undefined as never }),
    TypeError,
  );
});

// ── Session lifecycle (the index.ts publish/unpublish sequence) ───────

/**
 * Mirrors the `session_start` → `session_shutdown` sequence in `index.ts`: a
 * factory-scoped handle is unpublished before re-publishing on rebind and again
 * on shutdown. Two sessions must never remove each other's entry.
 */
function lifecycle(host: LiveRoleCeilingHost) {
  const handles = new Map<string, () => void>();
  return {
    start(sessionId: string, liveState: () => WorkflowAppPilotLiveState) {
      handles.get(sessionId)?.();
      handles.set(
        sessionId,
        publishSessionLiveCeiling({ sessionId, live: liveState, target: host }),
      );
    },
    shutdown(sessionId: string) {
      handles.get(sessionId)?.();
      handles.delete(sessionId);
    },
  };
}

test("a reload republishes exactly one entry and the new closure decides", () => {
  const host = scratchHost();
  const sessions = lifecycle(host);
  let live = state({ mode: "plan", role: "planner" });

  sessions.start(SESSION, () => live);
  assert.equal(countSessionCeilings(SESSION, host), 1);
  assert.equal(appPilotReader(host, SESSION, CAPTURE), false);

  // Reload: same session id, new lifetime and a fresh closure.
  live = state();
  sessions.start(SESSION, () => live);
  assert.equal(countSessionCeilings(SESSION, host), 1);
  assert.equal(appPilotReader(host, SESSION, CAPTURE), true);

  // Shutdown drops it; no registry means standalone (AppPilot's own gates).
  sessions.shutdown(SESSION);
  assert.equal(countSessionCeilings(SESSION, host), 0);
  assert.equal(host[LIVE_ROLE_CEILING_REGISTRY_KEY], undefined);
});

test("one session's shutdown never unpublishes another session's ceiling", () => {
  const host = scratchHost();
  const sessions = lifecycle(host);
  const OTHER = "session-other";

  sessions.start(SESSION, () => state());
  sessions.start(OTHER, () => state());
  assert.equal(countSessionCeilings(SESSION, host), 1);
  assert.equal(countSessionCeilings(OTHER, host), 1);

  sessions.shutdown(SESSION);
  assert.equal(countSessionCeilings(SESSION, host), 0);
  assert.equal(countSessionCeilings(OTHER, host), 1);
  assert.equal(appPilotReader(host, OTHER, CAPTURE), true);
  // A host is still present (the other session's entry), so this closed session
  // has no matching authority: AppPilot denies rather than inventing one. The
  // standalone fallback only applies when the whole registry is absent.
  assert.equal(appPilotReader(host, SESSION, CAPTURE), false);
});

test("a reviewer-owned turn in an Orchestrator session is denied end to end", () => {
  const host = scratchHost();
  const live: WorkflowAppPilotLiveState = state({
    mode: "orchestrator",
    role: "orchestrator",
    reviewerOwned: true,
  });
  publishSessionLiveCeiling({ sessionId: SESSION, live: () => live, target: host });

  assert.equal(appPilotReader(host, SESSION, CAPTURE), false);
  assert.equal(appPilotReader(host, SESSION, INPUT), false);
  assert.equal(appPilotReader(host, SESSION, STATUS), true);
  assert.equal(appPilotReader(host, SESSION, STOP), true);
});
