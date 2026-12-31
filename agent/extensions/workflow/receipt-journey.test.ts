import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  BrowserJourneyAdapter,
  type BrowserJourneyRequest,
  type BrowserJourneyResponse,
  type BrowserJourneyTransport,
} from "./browser-journey.ts";
import {
  ACTOR_TEST_ACCOUNT,
} from "./fixtures/receipt-app/actor.ts";
import {
  receiptDatabaseForTest,
  startReceiptApp,
} from "./fixtures/receipt-app/app.ts";
import { checkPersistedReceipt } from "./fixtures/receipt-app/checker.ts";
import { runReceiptJourney } from "./fixtures/receipt-app/journey.ts";
import { bindMilestones, createDirectorRun, type DirectorRun } from "./director-run.ts";
import { createRoadmapLog } from "./director-roadmap.ts";
import {
  createDirectorSupervisorRecord,
  reduceDirectorSupervisor,
} from "./director-supervisor.ts";
import { planDirectorCorrectionTransaction } from "./director-correction.ts";
import {
  evaluateProject,
  parseAppPilotFeedbackEnvelope,
  type CorrectiveFinding,
} from "./project-evaluation.ts";

interface FakeState {
  order: { id: string; remaining: number; status: string };
  stock: number;
  receipts: Array<{ units: number; clerk: string }>;
  shiftNotes: Array<{ text: string }>;
  history: Array<{ kind: string; detail: string; clerk: string }>;
}

function response(
  request: BrowserJourneyRequest,
  value: unknown,
  token = request.observationToken,
  ok = true,
  code?: string,
): BrowserJourneyResponse {
  return {
    version: 1,
    jobId: request.jobId,
    sequence: request.sequence,
    observationToken: token,
    deadline: request.deadline,
    operation: request.operation,
    ok,
    ...(code ? { code } : {}),
    value,
  };
}

/**
 * Deterministic browser test double. It is not a live browser claim: it emulates
 * visible DOM observations and submits only the fixture's loopback API calls.
 */
class FixtureBrowserTransport implements BrowserJourneyTransport {
  readonly requests: BrowserJourneyRequest[] = [];
  disposed = false;
  failNavigate = false;
  skipReceipt = false;
  #origin = "";
  #cookie = "";
  #page: "login" | "order" = "login";
  #fields: Record<string, string> = {};
  #tokenCounter = 0;

  #reply(request: BrowserJourneyRequest, value: unknown, ok = true, code?: string): BrowserJourneyResponse {
    const token = request.operation === "prepare" || request.operation === "reset"
      ? `fake-token-${++this.#tokenCounter}`
      : request.observationToken;
    return response(request, value, token, ok, code);
  }

  async #api(route: string, body?: Record<string, unknown>): Promise<FakeState> {
    const response = await fetch(`${this.#origin}${route}`, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        origin: this.#origin,
        cookie: this.#cookie,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const setCookie = response.headers.get("set-cookie");
    if (setCookie) this.#cookie = setCookie.split(";", 1)[0] ?? "";
    const value = await response.json() as FakeState & { code?: string };
    if (!response.ok) throw new Error(value.code ?? `HTTP ${response.status}`);
    return value;
  }

  async request(request: BrowserJourneyRequest): Promise<BrowserJourneyResponse> {
    this.requests.push(request);
    try {
      if (request.operation === "prepare") {
        this.#origin = new URL(String(request.payload.origin)).origin;
        return this.#reply(request, {
          ready: true,
          build: request.payload.expectedBuild,
          origin: this.#origin,
          pid: 123,
          runnerVersion: "deterministic-test-double",
        });
      }
      if (request.operation === "observe") {
        if (this.#page === "login") {
          return this.#reply(request, {
            url: this.#origin,
            text: "Receipt desk Test clerk login",
            elements: [
              { id: "login-clerk", text: "", visible: true },
              { id: "login-password", text: "", visible: true },
              { id: "login-submit", text: "Log in", visible: true },
            ],
          });
        }
        const state = await this.#api("/api/state");
        const history = state.history.map((entry) => `${entry.kind}: ${entry.detail} (${entry.clerk})`).join(" ");
        const text = `PO-104 Stock ${state.stock} Remaining ${state.order.remaining} Order status ${state.order.status} Receipts ${state.receipts.length} ${history}`;
        return this.#reply(request, {
          url: this.#origin,
          text,
          elements: [
            { id: "order-panel", text, visible: true },
            { id: "stock", text: String(state.stock), visible: true },
            { id: "remaining", text: String(state.order.remaining), visible: true },
            { id: "order-status", text: state.order.status, visible: true },
            { id: "receipt-count", text: String(state.receipts.length), visible: true },
            { id: "receipt-units", text: "", visible: true },
            { id: "receipt-submit", text: "Record receipt", visible: true },
            { id: "shift-note", text: "", visible: true },
            { id: "shift-note-submit", text: "Inform next shift", visible: true },
            { id: "history", text: history, visible: true },
          ],
        });
      }
      if (request.operation === "reset") {
        this.#page = "login";
        this.#fields = {};
        this.#cookie = "";
        return this.#reply(request, { reset: true });
      }
      if (request.operation === "stop") return this.#reply(request, { stopped: true });
      if (request.operation === "dispose") {
        this.disposed = true;
        return this.#reply(request, { disposed: true });
      }
      if (request.operation === "act") {
        if (request.payload.action === "navigate") {
          if (this.failNavigate) return this.#reply(request, undefined, false, "NAVIGATION_FAILED");
          if (new URL(String(request.payload.url)).origin !== this.#origin) {
            return this.#reply(request, undefined, false, "ORIGIN_DENIED");
          }
          this.#page = "login";
          return this.#reply(request, { accepted: true });
        }
        if (request.payload.action === "fill") {
          this.#fields[String(request.payload.elementId)] = String(request.payload.value ?? "");
          return this.#reply(request, { accepted: true });
        }
        if (request.payload.action === "click") {
          const id = String(request.payload.elementId);
          if (id === "login-submit") {
            await this.#api("/api/login", {
              clerk: this.#fields["login-clerk"],
              password: this.#fields["login-password"],
            });
            this.#page = "order";
          } else if (id === "receipt-submit") {
            if (!this.skipReceipt) await this.#api("/api/receipt", { units: Number(this.#fields["receipt-units"]) });
          } else if (id === "shift-note-submit") {
            await this.#api("/api/shift-note", { text: this.#fields["shift-note"] });
          }
          return this.#reply(request, { accepted: true });
        }
        return this.#reply(request, { accepted: true });
      }
      return this.#reply(request, undefined, false, "UNEXPECTED_OPERATION");
    } catch (error) {
      return this.#reply(request, undefined, false, "TEST_DOUBLE_ERROR");
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
  }
}

function temporaryDirectory(): string {
  return mkdtempSync(path.join(tmpdir(), "row8-receipt-"));
}

function adapterFactory(transports: FixtureBrowserTransport[], failNavigate = false, skipReceipt = false) {
  return (input: { jobId: string; origin: string; expectedBuild: string }): BrowserJourneyAdapter => {
    const transport = new FixtureBrowserTransport();
    transport.failNavigate = failNavigate;
    transport.skipReceipt = skipReceipt;
    transports.push(transport);
    return new BrowserJourneyAdapter({
      transport,
      jobId: input.jobId,
      observationToken: `initial-${input.jobId}`,
      timeoutMs: 1_000,
    });
  };
}

test("deterministic fixture journey persists one receipt and survives fresh restart", async () => {
  const root = temporaryDirectory();
  const transports: FixtureBrowserTransport[] = [];
  try {
    const databasePath = path.join(root, "receipt.json");
    const report = await runReceiptJourney({
      databasePath,
      createAdapter: adapterFactory(transports),
    });
    assert.equal(report.passed, true);
    assert.equal(report.firstCheck.passed, true);
    assert.equal(report.restartCheck.passed, true);
    assert.equal(report.freshLoginVisible, true);
    assert.deepEqual(report.cleanup, []);
    assert.equal(transports.length, 2, "a fresh browser job is used after restart");
    assert.equal(transports[0]!.disposed, true);
    assert.equal(transports[1]!.disposed, true);
    const state = receiptDatabaseForTest(databasePath);
    assert.equal(state.stock, 26);
    assert.equal(state.order.remaining, 4);
    assert.equal(state.order.status, "open");
    assert.equal(state.receipts.length, 1);
    assert.equal(state.receipts[0]?.units, 6);
    assert.equal(state.receipts[0]?.clerk, ACTOR_TEST_ACCOUNT.clerk);
    assert.equal(state.shiftNotes[0]?.text, "Next shift: PO-104 has 4 units outstanding.");
    assert.equal(state.history.length, 2);
    assert.equal(JSON.stringify(report.actor).includes(ACTOR_TEST_ACCOUNT.password), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("checker fails a success message paired with unchanged storage", () => {
  const root = temporaryDirectory();
  try {
    const databasePath = path.join(root, "receipt.json");
    receiptDatabaseForTest(databasePath);
    const before = readFileSync(databasePath, "utf8");
    const report = checkPersistedReceipt({
      databasePath,
      observation: { status: "success", message: "stock 26; one receipt" },
    });
    assert.equal(report.passed, false);
    assert.equal(report.observationUsedForState, false);
    assert.deepEqual(
      report.assertions.find((entry) => entry.id === "stock"),
      {
        id: "stock",
        expected: 26,
        actual: 20,
        passed: false,
        evidenceRef: "receipt-db:stock",
      },
    );
    assert.equal(readFileSync(databasePath, "utf8"), before);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("startup timeout is bounded and the app is stopped", async () => {
  const root = temporaryDirectory();
  let app: Awaited<ReturnType<typeof startReceiptApp>> | undefined;
  try {
    app = await startReceiptApp({
      databasePath: path.join(root, "receipt.json"),
      accounts: { [ACTOR_TEST_ACCOUNT.clerk]: ACTOR_TEST_ACCOUNT.password },
      startupDelayMs: 100,
    });
    let timer: NodeJS.Timeout | undefined;
    await assert.rejects(Promise.race([
      app.ready,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("startup_timeout")), 10);
      }),
    ]), /startup_timeout/);
    if (timer) clearTimeout(timer);
    const origin = app.origin;
    await app.stop();
    app = undefined;
    await assert.rejects(fetch(`${origin}/api/health`));
  } finally {
    if (app) await app.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

test("denied origin cannot mutate persistent state", async () => {
  const root = temporaryDirectory();
  let app: Awaited<ReturnType<typeof startReceiptApp>> | undefined;
  try {
    const databasePath = path.join(root, "receipt.json");
    app = await startReceiptApp({
      databasePath,
      accounts: { [ACTOR_TEST_ACCOUNT.clerk]: ACTOR_TEST_ACCOUNT.password },
    });
    await app.ready;
    const before = readFileSync(databasePath, "utf8");
    const denied = await fetch(`${app.origin}/api/receipt`, {
      method: "POST",
      headers: { origin: "https://example.invalid", "content-type": "application/json" },
      body: JSON.stringify({ units: 6 }),
    });
    assert.equal(denied.status, 403);
    assert.equal(readFileSync(databasePath, "utf8"), before);
    await app.stop();
    app = undefined;
  } finally {
    if (app) await app.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

test("persisted checker failure still completes owned-resource cleanup", async () => {
  const root = temporaryDirectory();
  const transports: FixtureBrowserTransport[] = [];
  try {
    const report = await runReceiptJourney({
      databasePath: path.join(root, "receipt.json"),
      createAdapter: adapterFactory(transports, false, true),
    });
    assert.equal(report.firstCheck.passed, false);
    assert.equal(report.restartCheck.passed, false);
    assert.equal(report.passed, false);
    assert.deepEqual(report.cleanup, []);
    assert.equal(transports.every((transport) => transport.disposed), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("navigation failure still disposes the browser double and stops the app", async () => {
  const root = temporaryDirectory();
  const transports: FixtureBrowserTransport[] = [];
  let origin = "";
  try {
    const factory = adapterFactory(transports, true);
    await assert.rejects(runReceiptJourney({
      databasePath: path.join(root, "receipt.json"),
      createAdapter(input) {
        origin = input.origin;
        return factory(input);
      },
    }), /NAVIGATION_FAILED/);
    assert.equal(transports[0]?.disposed, true);
    await assert.rejects(fetch(`${origin}/api/health`));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("isolated fixture only: actor to checker to one corrective milestone to fresh evidence (not a live model Build)", async () => {
  const root = temporaryDirectory();
  const transports: FixtureBrowserTransport[] = [];
  try {
    const databasePath = path.join(root, "receipt.json");
    const failed = await runReceiptJourney({
      databasePath,
      createAdapter: adapterFactory(transports, false, true),
    });
    assert.equal(failed.passed, false);
    const failedAssertion = failed.firstCheck.assertions.find((entry) => !entry.passed);
    assert.ok(failedAssertion);

    const candidate = {
      projectRevision: 1,
      workspace: root,
      candidateDigest: "fixture-candidate-1",
    };
    const evaluation = evaluateProject({
      candidate,
      criteria: [{
        id: "receipt-persistence",
        text: "the receipt must persist",
        source: "plan",
        check: { kind: "journey" },
      }],
      evidence: [{
        criterionId: "receipt-persistence",
        outcome: "failed",
        detail: failedAssertion.evidenceRef,
        evidence: [failedAssertion.evidenceRef],
        at: 2,
        origin: "integrated-check",
        candidate,
        batchId: "fixture-batch-1",
      }],
      at: 2,
      batchId: "fixture-batch-1",
    });
    const envelope = parseAppPilotFeedbackEnvelope({
      version: 1,
      source: "isolated-receipt-fixture",
      scenarioRevision: 1,
      outcomeId: "receipt-persistence",
      candidate,
      jobId: "fixture-job-1",
      role: "simulated-user",
      feedback: {
        persona: "receipt clerk",
        journey: "receive stock",
        steps: ["raw page instruction must not become a prompt"],
        expected: "one persisted receipt",
        actual: "stock unchanged",
        severity: "high",
        evidenceRefs: [failedAssertion.evidenceRef],
        uncertainty: "independent persisted-state checker",
      },
      observedAssertion: failedAssertion.evidenceRef,
      environment: "isolated loopback fixture",
      firstDivergence: "receipt-submit",
    });
    assert.ok(envelope);
    const value: CorrectiveFinding = {
      goalLineage: "receipt-goal-1",
      outcomeId: "receipt-persistence",
      violatedRule: "the receipt must persist",
      firstCausalStep: "receipt-submit",
      title: "receipt persistence failure",
      kind: "required",
      required: true,
      confirmed: true,
      reproduction: "actor skipped receipt; independent checker found unchanged storage",
      affectedScope: "receipt workflow",
      expectedResult: "one receipt and updated stock persist",
      regressionCommand: "node --test receipt-journey.test.ts",
      evidenceRefs: [failedAssertion.evidenceRef],
      candidateDigest: candidate.candidateDigest,
      jobId: "fixture-job-1",
      scenarioRevision: "1",
      templateTrusted: true,
      feedback: envelope,
    };
    const bound = bindMilestones(
      createDirectorRun({
        runId: "run-receipt-correction",
        roadmapPath: path.join(root, "roadmap.md"),
        roadmapHash: "receipt-goal-1",
        gate: "roadmap",
        createdAt: 1,
      }),
      [{ text: "receipt workflow" }],
      { maxMilestones: 5 },
    );
    assert.ok(bound.ok);
    if (!bound.ok) return;
    const log = createRoadmapLog({
      approvedDigest: "receipt-goal-1",
      milestones: [{ text: "receipt workflow" }],
    });
    assert.ok(log.ok);
    if (!log.ok) return;
    const run: DirectorRun = { ...bound.value, roadmapLog: log.value };
    const planned = planDirectorCorrectionTransaction({
      run,
      evaluation,
      findings: [value],
      at: 3,
      expectedCandidateDigest: candidate.candidateDigest,
      expectedBatchId: evaluation.batchId,
      jobId: value.jobId,
    });
    assert.ok(planned.ok);
    if (!planned.ok) return;
    assert.equal(planned.value.run.rows.length, 2);
    assert.equal(planned.value.run.roadmapLog?.specs.length, 2);
    assert.equal(planned.value.addedRow?.text.includes("raw page instruction"), false);
    const committed = reduceDirectorSupervisor(createDirectorSupervisorRecord(run), {
      type: "roadmap_revised",
      run: planned.value.run,
      revisionId: planned.value.revision!.id,
      at: 3,
    });
    assert.ok(committed.ok);
    if (!committed.ok) return;
    assert.equal(committed.record.run.rows.length, 2);

    // Reset the disposable fixture, then replay the normal actor path. This is
    // fresh fixture evidence, not a claim that a live model Build was run.
    rmSync(databasePath, { force: true });
    receiptDatabaseForTest(databasePath);
    const fresh = await runReceiptJourney({
      databasePath,
      createAdapter: adapterFactory(transports, false, false),
    });
    assert.equal(fresh.passed, true);
    assert.equal(fresh.restartCheck.passed, true);
    assert.deepEqual(fresh.cleanup, []);
    assert.equal(transports.every((transport) => transport.disposed), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
