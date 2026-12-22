/**
 * M6 zero-setup human smoke script contract tests. The script is inert: these tests
 * only check argument/consent refusal and bounded checklist output; no desktop,
 * process launch, capture or input injection occurs.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const script = path.join(root, "scripts", "app-pilot-zero-setup-smoke.mjs");
const run = (...args: string[]) => spawnSync(process.execPath, [script, ...args], { cwd: root, encoding: "utf8", shell: false });

test("M6 zero-setup smoke script refuses missing target/consent and system targets without touching the desktop", () => {
  const missing = run();
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /ZERO_SETUP_SMOKE_BLOCKED/u);
  assert.match(missing.stderr, /No desktop action was performed/u);
  const targetOnly = run("--target", "notepad-fixture");
  assert.equal(targetOnly.status, 2);
  assert.match(targetOnly.stderr, /consent is required/u);
  const consentOnly = run("--consent-disposable");
  assert.equal(consentOnly.status, 2);
  assert.match(consentOnly.stderr, /disposable app/u);
  for (const target of ["explorer", "pi", "Windows-Terminal.exe", "powershell"]) {
    const refused = run("--target", target, "--consent-disposable");
    assert.equal(refused.status, 2, target);
    assert.match(refused.stderr, /ZERO_SETUP_SMOKE_BLOCKED/u);
  }
  const badFlag = run("--target", "notepad-fixture", "--consent-disposable", "--inject");
  assert.equal(badFlag.status, 2);
  assert.match(badFlag.stderr, /unknown argument/u);
  const help = run("--help");
  assert.equal(help.status, 0);
  assert.match(help.stdout, /NEVER touches the desktop/u);
});

test("M6 zero-setup smoke script prints a bounded human pass/fail checklist requiring explicit disposable target consent", () => {
  const valid = run("--target", "notepad-fixture", "--consent-disposable");
  assert.equal(valid.status, 0, valid.stderr);
  assert.match(valid.stdout, /Disposable target: notepad-fixture/u);
  assert.match(valid.stdout, /performed no desktop access/u);
  assert.match(valid.stdout, /\[ \] background-uia/u);
  assert.match(valid.stdout, /\[ \] foreground-takeover/u);
  assert.match(valid.stdout, /\[ \] vision-capture/u);
  assert.match(valid.stdout, /\[ \] stop-reload-recovery/u);
  assert.match(valid.stdout, /PASS MEANS:/u);
  const json = run("--target", "notepad-fixture", "--consent-disposable", "--json");
  assert.equal(json.status, 0, json.stderr);
  const payload = JSON.parse(json.stdout);
  assert.equal(payload.performedDesktopAccess, false);
  assert.equal(payload.injection, "none");
  assert.equal(payload.consent, true);
  assert.equal(payload.boundedItems, payload.items.length);
  assert.ok(payload.items.length > 0 && payload.items.length <= 8, "checklist stays bounded");
  for (const item of payload.items) {
    assert.ok(item.id && item.mode && item.title && item.steps.length > 0 && item.pass);
  }

  const source = readFileSync(script, "utf8");
  assert.doesNotMatch(source, /child_process|node:ffi|koffi|SendInput|robotjs|nut-js|spawn\(|execFile|execSync|native-wire|native-assets/u, "smoke script must remain inert and never inject into the real desktop");
});
