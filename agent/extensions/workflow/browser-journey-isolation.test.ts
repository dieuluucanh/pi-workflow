import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import {
  DIRECTOR_TOOL_NAMES,
  type DirectorToolName,
} from "./director-tools.ts";
import {
  createDirectorToolRuntime,
  type DirectorToolPorts,
} from "./director-tool-runtime.ts";

test("a bound Director cannot directly invoke the host browser runner", async () => {
  assert.equal(DIRECTOR_TOOL_NAMES.some((name) => /browser|playwright|runner/i.test(name)), false);
  let invoked = 0;
  const ports: DirectorToolPorts = {
    eligibility: () => undefined,
    start: async () => { invoked += 1; return { ok: true, text: "unexpected" }; },
    dispatch: async () => { invoked += 1; return { ok: true, text: "unexpected" }; },
    answer: async () => { invoked += 1; return { ok: true, text: "unexpected" }; },
    feedback: async () => { invoked += 1; return { ok: true, text: "unexpected" }; },
    approve: async () => { invoked += 1; return { ok: true, text: "unexpected" }; },
    accept: async () => { invoked += 1; return { ok: true, text: "unexpected" }; },
    status: () => { invoked += 1; return { ok: true, text: "unexpected" }; },
    review: async () => { invoked += 1; return { ok: true, text: "unexpected" }; },
    delegateReview: async () => { invoked += 1; return { ok: true, text: "unexpected" }; },
    reviseRoadmap: async () => { invoked += 1; return { ok: true, text: "unexpected" }; },
    resume: async () => { invoked += 1; return { ok: true, text: "unexpected" }; },
    retry: async () => { invoked += 1; return { ok: true, text: "unexpected" }; },
    skip: async () => { invoked += 1; return { ok: true, text: "unexpected" }; },
    abort: async () => { invoked += 1; return { ok: true, text: "unexpected" }; },
    steer: async () => { invoked += 1; return { ok: true, text: "unexpected" }; },
  };
  const runtime = createDirectorToolRuntime(ports);
  const result = await runtime.call("browser_run" as DirectorToolName, {});
  assert.equal(result.ok, false);
  assert.equal(result.code, "invalid_input");
  assert.match(result.text, /unknown Director tool/);
  assert.equal(invoked, 0, "no Director port may perform the host effect");
});

test("Director wiring does not import or register the pinned runner transport", () => {
  const runtimeSource = readFileSync(new URL("./director-tool-runtime.ts", import.meta.url), "utf8");
  const toolsSource = readFileSync(new URL("./director-tools.ts", import.meta.url), "utf8");
  const indexSource = readFileSync(new URL("./index.ts", import.meta.url), "utf8");
  for (const source of [runtimeSource, toolsSource]) {
    assert.doesNotMatch(source, /browser-journey-subprocess|playwright/i);
  }
  assert.doesNotMatch(indexSource, /name:\s*["'](?:browser_|playwright)/i);
});
