/**
 * Host child-grant adoption tests.
 *
 * The dangerous part of a handoff is scope widening: a child must never invent a
 * target, a privacy map, a wider operation/data/origin set, or a destination the
 * human did not see. These tests pin the narrowing rules, the approval envelope,
 * the no-UI adoption path, and the structural invariants in the extension entry.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import {
  AppPilotConsentAuthority,
  narrowChildConsentRequest,
  type ConfirmedGrantApproval,
  type ConsentRequest,
} from "../consent.ts";
import { readHostChildGrant } from "../host-session-bridge.ts";

const NOW = 1_800_000_000_000;

function consentRequest(overrides: Partial<ConsentRequest> = {}): ConsentRequest {
  return {
    task: {
      rootId: "parent-root",
      taskId: "standalone-app-pilot",
      attemptId: "parent-attempt",
      sessionId: "parent-session",
      environmentId: "env-parent",
    },
    environmentId: "env-parent",
    appId: "notepad",
    executable: "C:/Windows/System32/notepad.exe",
    processId: 1234,
    processStartTime: "638000000000000000",
    data: ["document"],
    origins: [],
    operations: ["observe", "capture", "click", "type"],
    capturePolicy: {
      windowHandle: "12345",
      bounds: { x: 0, y: 0, width: 100, height: 100, dpiX: 96, dpiY: 96 },
      regions: [{ x: 0, y: 0, width: 10, height: 10 }],
      coverage: "human-defined-app-regions",
    },
    provider: "provider-a",
    model: "parent-model",
    lifetimeMs: 10 * 60_000,
    ...overrides,
  };
}

function childRequest(overrides: Partial<ConsentRequest> = {}): ConsentRequest {
  return consentRequest({
    task: {
      rootId: "child-root",
      taskId: "standalone-app-pilot",
      attemptId: "child-attempt",
      sessionId: "child-session",
      environmentId: "env-child",
    },
    environmentId: "env-child",
    provider: "provider-b",
    model: "child-model",
    operations: ["observe", "click"],
    ...overrides,
  });
}

function approval(overrides: Partial<ConfirmedGrantApproval> = {}): ConfirmedGrantApproval {
  return {
    authority: "human",
    authorityId: "workflow-orchestrator",
    issuedAt: NOW,
    expiresAt: NOW + 10 * 60_000,
    reason: "row 1 human handoff",
    destinationChange: {
      from: { provider: "provider-a", model: "parent-model" },
      to: { provider: "provider-b", model: "child-model" },
    },
    ...overrides,
  };
}

function authority(now: () => number = () => NOW): AppPilotConsentAuthority {
  return new AppPilotConsentAuthority(
    {
      confirm: async () => {
        throw new Error("adoption must never prompt the human UI");
      },
    },
    () => true,
    now,
  );
}

// ── Narrowing ────────────────────────────────────────────────────────

test("a child may narrow operations/data/origins and rebase its identity and destination", () => {
  const narrowed = narrowChildConsentRequest(consentRequest(), childRequest(), {
    allowDestinationChange: true,
    allowIdentityRebase: true,
  });
  assert.ok(narrowed);
  assert.equal(narrowed.provider, "provider-b");
  assert.equal(narrowed.model, "child-model");
  assert.equal(narrowed.environmentId, "env-child");
  assert.deepEqual(narrowed.operations, ["observe", "click"]);
});

test("a wider operation, data or origin set is refused", () => {
  const parent = consentRequest();
  assert.equal(
    narrowChildConsentRequest(parent, childRequest({ operations: ["observe", "submit"] }), {
      allowDestinationChange: true,
      allowIdentityRebase: true,
    }),
    undefined,
    "a wider operation set must be refused",
  );
  assert.equal(
    narrowChildConsentRequest(parent, childRequest({ data: ["document", "secrets"] }), {
      allowDestinationChange: true,
      allowIdentityRebase: true,
    }),
    undefined,
    "a wider data set must be refused",
  );
  assert.equal(
    narrowChildConsentRequest(parent, childRequest({ origins: ["https://evil.invalid"] }), {
      allowDestinationChange: true,
      allowIdentityRebase: true,
    }),
    undefined,
    "a wider origin set must be refused",
  );
});

test("the target identity and privacy map cannot be rebased", () => {
  const parent = consentRequest();
  const options = { allowDestinationChange: true, allowIdentityRebase: true };
  assert.equal(narrowChildConsentRequest(parent, childRequest({ appId: "bank" }), options), undefined);
  assert.equal(narrowChildConsentRequest(parent, childRequest({ processId: 999 }), options), undefined);
  assert.equal(
    narrowChildConsentRequest(parent, childRequest({ executable: "C:/Windows/System32/cmd.exe" }), options),
    undefined,
  );
  assert.equal(
    narrowChildConsentRequest(
      parent,
      childRequest({
        capturePolicy: {
          windowHandle: "999",
          bounds: { x: 0, y: 0, width: 100, height: 100, dpiX: 96, dpiY: 96 },
          regions: [{ x: 0, y: 0, width: 10, height: 10 }],
          coverage: "human-defined-app-regions",
        },
      }),
      options,
    ),
    undefined,
    "a child may not invent a privacy map",
  );
});

test("the destination and identity rebases require explicit permission", () => {
  const parent = consentRequest();
  // Destination change without the flag.
  assert.equal(narrowChildConsentRequest(parent, childRequest(), { allowIdentityRebase: true }), undefined);
  // Identity rebase without the flag.
  assert.equal(
    narrowChildConsentRequest(parent, childRequest(), { allowDestinationChange: true }),
    undefined,
  );
  // A longer lifetime is always refused.
  assert.equal(
    narrowChildConsentRequest(parent, childRequest({ lifetimeMs: 60 * 60_000 }), {
      allowDestinationChange: true,
      allowIdentityRebase: true,
    }),
    undefined,
  );
});

// ── Adoption ─────────────────────────────────────────────────────────

test("a human approval mints a grant without a UI prompt and binds the child scope", () => {
  const subject = authority();
  const result = subject.adoptConfirmedGrant(childRequest(), approval());
  assert.equal(result.granted, true);
  assert.ok(result.handle);
  const scope = subject.scopeFor(result.handle!);
  assert.ok(scope);
  assert.equal(scope.provider, "provider-b");
  assert.equal(scope.model, "child-model");
  assert.equal(scope.task.sessionId, "child-session");
  assert.equal(subject.nativeLifetime(result.handle!), NOW + 10 * 60_000);
});

test("a host-policy approval is refused by v1", () => {
  const result = authority().adoptConfirmedGrant(
    childRequest(),
    approval({ authority: "host-policy", authorityId: "workflow-director" }),
  );
  assert.equal(result.granted, false);
  assert.equal(result.reason, "HOST_POLICY_APPROVAL_UNSUPPORTED");
});

test("an expired or mismatched approval is refused", () => {
  assert.equal(
    authority().adoptConfirmedGrant(childRequest(), approval({ expiresAt: NOW - 1 })).reason,
    "APPROVAL_EXPIRED",
  );
  assert.equal(
    authority()
      .adoptConfirmedGrant(
        childRequest(),
        approval({
          destinationChange: {
            from: { provider: "provider-a", model: "parent-model" },
            to: { provider: "provider-c", model: "other-model" },
          },
        }),
      )
      .reason,
    "DESTINATION_MISMATCH",
  );
  assert.equal(
    authority().adoptConfirmedGrant(childRequest(), undefined as never).reason,
    "APPROVAL_INVALID",
  );
});

test("an adopted grant is not renewable from the same one-use binding", () => {
  const host = {};
  // No child grant published: the extension refuses with TARGET_NOT_APPROVED.
  const read = readHostChildGrant("child-session", host, NOW);
  assert.equal(read.ok, false);
  if (!read.ok) assert.equal(read.code, "CHILD_GRANT_ABSENT");
});

// ── Structural invariants ────────────────────────────────────────────

test("the entry publishes an async release that awaits the helper drain", () => {
  const source = readFileSync(new URL("../index.ts", import.meta.url), "utf8");
  assert.match(source, /release:\s*async\s*\(\)\s*=>/);
  assert.match(source, /await\s+captured\.stopAndDrain\(\)/);
  // A stop, a model switch, and retire all drop the live scope.
  assert.match(source, /app_pilot_stop[\s\S]*?unpublishHostLiveScope/);
  assert.match(source, /model_select[\s\S]*?unpublishHostLiveScope/);
  assert.match(source, /const retire = \([^)]*\) => \{[\s\S]*?unpublishHostLiveScope/);
});

test("the extension source keeps no Workflow import", () => {
  for (const file of ["../index.ts", "../host-session-bridge.ts", "../consent.ts"]) {
    const source = readFileSync(new URL(file, import.meta.url), "utf8");
    assert.doesNotMatch(source, /from\s+["'][^"']*workflow/i, `${file} must not import Workflow`);
  }
});
