/**
 * `/director` grammar — verb table, parser, help, typo hints and prefix
 * completions. Pure: no Pi/TUI/SDK.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  DIRECTOR_DESCRIPTION,
  DIRECTOR_VERBS,
  directorCompletionItems,
  directorHelpLines,
  directorUnknownVerb,
  parseDirectorCommand,
  suggestDirectorVerb,
} from "./director-command.ts";

test("the registered description names every verb and the pause/resume contract", () => {
  for (const spec of DIRECTOR_VERBS) {
    assert.match(DIRECTOR_DESCRIPTION, new RegExp(`\\b${spec.name}\\b`));
  }
  assert.match(DIRECTOR_DESCRIPTION, /pause\|resume/);
});

test("the parser resolves every declared verb and rejects unknown tokens", () => {
  for (const spec of DIRECTOR_VERBS) {
    assert.deepEqual(parseDirectorCommand(spec.name), {
      kind: "verb",
      verb: spec.name,
    });
  }
  assert.deepEqual(parseDirectorCommand("  STATUS  "), {
    kind: "verb",
    verb: "status",
  });
  assert.deepEqual(parseDirectorCommand("resume node-7"), {
    kind: "verb",
    verb: "resume",
    arg: "node-7",
  });
  assert.deepEqual(parseDirectorCommand(""), { kind: "default" });
  assert.deepEqual(parseDirectorCommand("typo"), { kind: "default" });
});

test("an unknown verb is reported, never treated as the default action", () => {
  assert.equal(directorUnknownVerb("statsu"), "statsu");
  assert.equal(directorUnknownVerb("status"), undefined);
  assert.equal(suggestDirectorVerb("statsu"), "status");
  assert.equal(suggestDirectorVerb("paus"), "pause");
  assert.equal(suggestDirectorVerb("zzz"), undefined);
});

test("help lists every verb with a usage line", () => {
  const lines = directorHelpLines();
  for (const spec of DIRECTOR_VERBS) {
    assert.ok(lines.includes(`  ${spec.usage}`), `${spec.usage} in help`);
  }
  const one = directorHelpLines("pause");
  assert.ok(one.some((line) => line.includes("/director pause")));
  assert.ok(!one.some((line) => line.includes("/director abort")));
});

test("completions filter by prefix after the command name", () => {
  const items = directorCompletionItems("pa");
  assert.deepEqual(
    items.map((item) => item.value),
    ["pause"],
  );
  const all = directorCompletionItems("");
  assert.ok(all.some((item) => item.value === "resume"));
  assert.ok(all.some((item) => item.description?.includes("/director resume")));
});

test("an exact verb is not offered again, and steer stays free text", () => {
  assert.deepEqual(directorCompletionItems("pause"), []);
  assert.deepEqual(directorCompletionItems("steer hello"), []);
});

test("resume completes node anchors; review has no child target; delegate-review completes milestone refs", () => {
  const items = directorCompletionItems("resume node", {
    anchors: ["node-1", "other-2"],
  });
  assert.deepEqual(
    items.map((item) => item.value),
    ["resume node-1"],
  );
  // /director review is the roadmap review: no child/node selector.
  assert.deepEqual(directorCompletionItems("review ", { anchors: ["node-1"] }), []);
  assert.deepEqual(
    directorCompletionItems("delegate-review ", { milestones: ["1", "2"] }).map(
      (item) => item.value,
    ),
    ["delegate-review 1", "delegate-review 2"],
  );
});

test("help completes verb names", () => {
  const items = directorCompletionItems("help re");
  assert.deepEqual(
    items.map((item) => item.value),
    ["help resume", "help review", "help retry"],
  );
});
