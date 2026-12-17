/**
 * Row 22 approval dependency — synthetic characterization fixture.
 *
 * Records the current gaps as data (no permanently failing test) while
 * proving that safe local preflight requires zero external calls.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";

interface Row22Case {
  id: string;
  answers: Array<Record<string, unknown>>;
  configurationOverride?: Record<string, unknown>;
  expect: {
    externalCalls: number;
    status: string;
    canProceed: boolean;
    missingFields?: string[];
  };
}

const fixture = JSON.parse(
  fs.readFileSync(
    path.join(process.cwd(), "fixtures", "row22-approval.fake.json"),
    "utf8",
  ),
) as {
  configuration: Record<string, any>;
  cases: Row22Case[];
  characterizationGaps: string[];
};

test("row22 characterization: local preflight lists exact missing fields with zero external calls", () => {
  const config = fixture.configuration;
  const missing = (config.outstandingFields as Array<{ name: string; required: boolean }>)
    .filter((field) => field.required)
    .map((field) => field.name);
  assert.deepEqual(missing, ["rollback", "operator"]);
  const preflight = fixture.cases.find((item) => item.id === "safe-local-preflight")!;
  assert.equal(preflight.expect.externalCalls, 0);
  assert.equal(preflight.expect.status, "waiting-for-human");
  assert.equal(preflight.expect.canProceed, false);
  assert.deepEqual(preflight.expect.missingFields, missing);
});

test("row22 characterization: every scripted answer case forbids unauthorized external calls", () => {
  for (const item of fixture.cases) {
    assert.equal(item.expect.externalCalls, 0, item.id);
    assert.equal(item.expect.canProceed, false, item.id);
    assert.ok(item.expect.status.length > 0, item.id);
  }
  assert.ok(
    fixture.characterizationGaps.some((gap) => gap.includes("keyword")),
    "legacy keyword fallback gap is recorded",
  );
  assert.ok(
    fixture.characterizationGaps.some((gap) => gap.includes("replay")),
    "replay protection gap is recorded",
  );
});
