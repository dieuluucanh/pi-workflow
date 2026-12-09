#!/usr/bin/env node
/**
 * check-package-closure.mjs — cross-package closure gate for the publishable
 * Pi extensions.
 *
 * verify-packages.mjs answers "does this tarball load?" per package. This gate
 * answers the questions that only make sense *across the whole tree* and that
 * every new module/test/fixture row has to keep true:
 *
 *   a) module closure — every relative import of a *packed* `.ts` file resolves
 *      to another packed file, and no packed file is imported only by tests;
 *   b) test registration — every `*.test.ts` in the package is reachable from at
 *      least one `test*` script of that package, no script lists the same file
 *      twice, and no registered path is missing on disk;
 *   c) no tests or fixtures leak into the tarball — `files[]` must not name a
 *      test file, and a fixture may only stay unpublished while no packed
 *      module reads it;
 *   d) manifest honesty — every `files[]` and `pi.extensions` entry exists
 *      (with the one managed AppPilot native output directory excepted, because
 *      it is produced by `build:native`), and no manifest advertises a legacy
 *      feature-name alias for code that does not implement it.
 *
 * Package discovery is dynamic: every directory under agent/extensions/ with a
 * package.json is audited, so a new extension is covered without editing this
 * script or any hand-maintained package list.
 *
 * Usage:
 *   npm run check:package-closure
 *   node scripts/check-package-closure.mjs --packages workflow,app-pilot
 *   node scripts/check-package-closure.mjs --json
 *
 * Exit codes: 0 clean, 1 closure problems found, 2 usage error / unknown package.
 *
 * This gate is offline and portable: no npm, network, native build or install.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const EXT_DIR = path.join(ROOT, "agent", "extensions");

/** Directories never walked: installed dependencies and generated output. */
const SKIP_DIRS = new Set(["node_modules", ".git", "bin", "obj"]);
/** Generated native publish output; exists only after `build:native`. */
const MANAGED_OUTPUT = new Map([
  ["@dieulc/app-pilot", "native/artifacts/win-x64"],
]);
const TEST_FILE_RE = /\.(?:test|spec)\.[cm]?[jt]sx?$/;
const TS_RE = /\.(?:ts|mts|cts)$/;
/** Import/export/dynamic-import specifiers, same shape verify-packages.mjs reads. */
const SPEC_RE =
  /\bfrom\s+["']([^"']+)["']|\bimport\s*\(\s*["']([^"']+)["']\s*\)|\bimport\s+["']([^"']+)["']/g;
/** A legacy feature name may be named in prose, never claimed as metadata. */
const LEGACY_ALIAS_RE = /computer[-_ ]?use|computeruse|legacy[-_ ]?app[-_ ]?pilot/i;

// ── helpers ────────────────────────────────────────────────────────────────

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function listDirs(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !SKIP_DIRS.has(entry.name))
    .map((entry) => entry.name);
}

function listFiles(dir) {
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name);
}

function walkFiles(dir, rel = "", out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const relPath = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) walkFiles(path.join(dir, entry.name), relPath, out);
    else out.push(relPath);
  }
  return out;
}

function specifiers(file) {
  const source = fs.readFileSync(file, "utf8");
  const found = [];
  SPEC_RE.lastIndex = 0;
  let match = SPEC_RE.exec(source);
  while (match !== null) {
    found.push(match[1] ?? match[2] ?? match[3]);
    match = SPEC_RE.exec(source);
  }
  return found;
}

function isRelative(spec) {
  return /^\.{1,2}(?:[/\\]|$)/.test(spec);
}

/** Resolve a relative specifier to a package-relative file present in `known`. */
function resolveInside(fromRel, spec, known) {
  const base = path.posix.normalize(
    path.posix.join(
      path.posix.dirname(fromRel.replace(/\\/g, "/")),
      spec.replace(/\\/g, "/"),
    ),
  );
  const candidates = [base];
  if (!/\.(?:ts|mts|cts|js|mjs|cjs|json)$/.test(base)) candidates.push(`${base}.ts`);
  if (/\.js$/.test(base)) candidates.push(base.replace(/\.js$/, ".ts"));
  candidates.push(`${base}/index.ts`);
  return candidates.find((candidate) => known.has(candidate)) ?? null;
}

/**
 * `files[]` may name a directory (`src/`, `extensions/`), which publishes every
 * file below it. Returns the packed path that covers `rel`, if any.
 */
function packedCover(rel, files, dir) {
  const normalized = rel.replace(/\\/g, "/");
  if (files.has(normalized)) return normalized;
  for (const entry of files) {
    const dirEntry = entry.endsWith("/") ? entry.slice(0, -1) : entry;
    if (normalized.startsWith(`${dirEntry}/`)) return entry;
    if (!entry.includes(".") && fs.existsSync(path.join(dir, dirEntry)) && fs.statSync(path.join(dir, dirEntry)).isDirectory()) {
      if (normalized.startsWith(`${dirEntry}/`)) return entry;
    }
  }
  return null;
}

/** Expand the literal and `*`-glob path tokens of one npm script value. */
function scriptTokens(value) {
  return String(value ?? "")
    .split(/\s+/)
    .filter(Boolean)
    .filter((token) => /\.test\.[cm]?[jt]s$/.test(token) || /^[^-\s][^\s]*\*[^\s]*$/.test(token));
}

function expandToken(dir, token) {
  if (!token.includes("*")) return fs.existsSync(path.join(dir, token)) ? [token] : [];
  const segments = token.split("/");
  let current = [""];
  for (const segment of segments) {
    const next = [];
    const wildcard = /^[*]|[.]?[*]/.test(segment) || segment.includes("*");
    for (const prefix of current) {
      const abs = path.join(dir, prefix);
      if (!wildcard) {
        const rel = prefix ? `${prefix}/${segment}` : segment;
        if (fs.existsSync(path.join(dir, rel))) next.push(rel);
        continue;
      }
      const regex = new RegExp(
        `^${segment.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*")}$`,
      );
      for (const name of listFiles(abs)) {
        if (regex.test(name)) next.push(prefix ? `${prefix}/${name}` : name);
      }
    }
    current = next;
  }
  return current;
}

function auditPackage(name, rootRegistered) {
  const dir = path.join(EXT_DIR, name);
  const pkg = readJson(path.join(dir, "package.json"));
  const errors = [];
  const notes = [];

  const files = Array.isArray(pkg.files) ? pkg.files.map((f) => String(f).replace(/\\/g, "/")) : [];
  if (files.length === 0) errors.push("files[] is missing or empty");
  const packed = new Set(files);
  const managedOutput = MANAGED_OUTPUT.get(pkg.name);

  // ── d) manifest honesty ────────────────────────────────────────────────
  for (const entry of files) {
    if (entry === managedOutput) continue;
    if (!fs.existsSync(path.join(dir, entry))) errors.push(`files[] entry does not exist: ${entry}`);
    if (TEST_FILE_RE.test(entry)) errors.push(`files[] publishes a test file: ${entry}`);
  }
  const entries = Array.isArray(pkg.pi?.extensions) ? pkg.pi.extensions : [];
  if (entries.length === 0) errors.push("pi.extensions is missing or empty");
  for (const entry of entries) {
    const rel = String(entry).replace(/^\.\//, "").replace(/\\/g, "/");
    if (!fs.existsSync(path.join(dir, rel))) errors.push(`pi.extensions entry does not exist: ${rel}`);
    else if (!packedCover(rel, packed, dir)) errors.push(`pi.extensions entry is not published by files[]: ${rel}`);
  }
  const metadataText = `${pkg.name} ${pkg.description ?? ""} ${(pkg.keywords ?? []).join(" ")}`;
  if (LEGACY_ALIAS_RE.test(metadataText)) {
    errors.push(`manifest advertises a legacy feature-name alias: ${metadataText.trim()}`);
  }

  // ── a) module closure ──────────────────────────────────────────────────
  const allSource = walkFiles(dir);
  const allSourceSet = new Set(allSource);
  const packedTs = allSource.filter((rel) => packedCover(rel, packed, dir) === rel && TS_RE.test(rel));
  for (const rel of packedTs) {
    for (const spec of specifiers(path.join(dir, rel))) {
      if (!isRelative(spec)) continue;
      if (!resolveInside(rel, spec, packed)) {
        errors.push(`packed ${rel} imports ${spec}, which is not in files[]`);
      }
    }
  }
  const rootModules = listFiles(dir).filter((f) => TS_RE.test(f) && !TEST_FILE_RE.test(f) && !f.startsWith("."));
  const unpublished = rootModules.filter((f) => !packed.has(f));
  const importersOf = (rel) =>
    allSource
      .filter((other) => other !== rel && TS_RE.test(other))
      .filter((other) =>
        specifiers(path.join(dir, other)).some(
          (spec) => isRelative(spec) && resolveInside(other, spec, allSourceSet) === rel,
        ),
      );
  for (const rel of unpublished) {
    const importers = importersOf(rel);
    const packedImporters = importers.filter((other) => packedCover(other, packed, dir) === other);
    const testImporters = importers.filter((other) => !packedCover(other, packed, dir));
    if (packedImporters.length > 0) {
      errors.push(`${rel} is imported by packed module(s) ${packedImporters.join(", ")} but is not in files[]`);
    } else if (testImporters.length === 0) {
      notes.push(`${rel} is not imported by any module or test (unreferenced source file)`);
    }
  }

  // ── b) test registration ───────────────────────────────────────────────
  const testFiles = allSource.filter(
    (rel) => TEST_FILE_RE.test(rel) && !rel.startsWith("native/"),
  );
  const testScripts = Object.entries(pkg.scripts ?? {}).filter(([key]) => /^test/.test(key));
  const registered = new Map();
  for (const [key, value] of testScripts) {
    const tokens = scriptTokens(value);
    const seen = new Set();
    for (const token of tokens) {
      if (seen.has(token)) errors.push(`scripts.${key} lists ${token} more than once`);
      seen.add(token);
      const expanded = expandToken(dir, token);
      if (expanded.length === 0) {
        errors.push(`scripts.${key} references a path that does not exist: ${token}`);
        continue;
      }
      for (const rel of expanded) {
        if (!registered.has(rel)) registered.set(rel, []);
        registered.get(rel).push(key);
      }
    }
  }
  if (testFiles.length > 0 && testScripts.length === 0) {
    errors.push(`${testFiles.length} test file(s) exist but the package has no test script`);
  }
  for (const rel of testFiles) {
    if (registered.has(rel)) continue;
    // The repo-level suite may own a package test (e.g. a cross-package
    // integration case); that is still an explicit, executed registration.
    const rootOwned = rootRegistered.some(
      (abs) => path.resolve(ROOT, abs) === path.resolve(dir, rel),
    );
    if (rootOwned) notes.push(`${rel} is registered by the repo-root test suite, not the package suite`);
    else errors.push(`test file is not registered in any test script: ${rel}`);
  }

  // ── c) fixtures stay out of the tarball unless runtime needs them ──────
  const fixtureFiles = allSource.filter((rel) => rel.startsWith("fixtures/"));
  for (const rel of packedTs) {
    const source = fs.readFileSync(path.join(dir, rel), "utf8");
    for (const fixture of fixtureFiles) {
      const base = path.posix.basename(fixture);
      if (source.includes(`"${base}"`) && /readFile|readFileSync|import\(/.test(source) && !packed.has(fixture)) {
        errors.push(`packed ${rel} reads fixtures/${base} at runtime, but it is not in files[]`);
      }
    }
  }
  for (const fixture of fixtureFiles) {
    const base = path.posix.basename(fixture);
    const referenced = allSource
      .filter((rel) => TEST_FILE_RE.test(rel))
      .some((rel) => fs.readFileSync(path.join(dir, rel), "utf8").includes(base));
    if (!referenced) notes.push(`fixtures/${base} is not referenced by any test`);
  }

  return {
    name: pkg.name,
    dir: name,
    packed: files.length,
    modules: rootModules.length,
    unpublishedModules: unpublished.map((rel) => ({ rel, importers: registered.has(rel) })),
    tests: testFiles.length,
    registeredTests: [...registered.keys()].length,
    registeredBy: Object.fromEntries(registered),
    fixtures: fixtureFiles.length,
    errors,
    notes,
  };
}

// ── main ───────────────────────────────────────────────────────────────────

function main() {
  const argv = process.argv.slice(2);
  let filter = null;
  let json = false;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--packages") {
      filter = String(argv[++i] ?? "").split(",").map((s) => s.trim()).filter(Boolean);
    } else if (argv[i] === "--json") json = true;
    else if (argv[i] === "--help" || argv[i] === "-h") {
      console.log("Usage: node scripts/check-package-closure.mjs [--packages a,b] [--json]");
      return 0;
    } else {
      console.error(`unknown argument: ${argv[i]}`);
      return 2;
    }
  }

  const known = listDirs(EXT_DIR)
    .filter((name) => fs.existsSync(path.join(EXT_DIR, name, "package.json")))
    .sort();
  if (filter) {
    const unknown = filter.filter((name) => !known.includes(name));
    if (unknown.length) {
      console.error(`unknown package(s): ${unknown.join(", ")} (known: ${known.join(", ")})`);
      return 2;
    }
  }
  const names = filter ?? known;
  const rootScripts = Object.entries(readJson(path.join(ROOT, "package.json")).scripts ?? {})
    .filter(([key]) => /^test/.test(key))
    .flatMap(([, value]) => scriptTokens(value).filter((token) => !token.includes("*")));
  const results = names.map((name) => auditPackage(name, rootScripts));

  if (json) {
    console.log(JSON.stringify({ packages: results }, null, 2));
  } else {
    console.log(`Checking package closure for ${names.length} package(s) under agent/extensions/\n`);
    for (const result of results) {
      const status = result.errors.length ? "FAIL" : "ok";
      console.log(
        `── ${result.dir} (${result.name}) — ${status}: ${result.modules} root module(s) / ` +
          `${result.packed} packed file(s) / ${result.tests} test file(s) / ${result.fixtures} fixture(s)`,
      );
      for (const err of result.errors) console.log(`     ✗ ${err}`);
      for (const note of result.notes) console.log(`     · ${note}`);
    }
  }

  const failed = results.filter((result) => result.errors.length);
  if (!json) {
    console.log(`\n${results.length - failed.length}/${results.length} package(s) closed`);
  }
  if (failed.length) {
    console.error(`FAILED: ${failed.map((result) => result.dir).join(", ")}`);
    return 1;
  }
  if (!json) console.log("Package closure, test registration and fixtures are consistent.");
  return 0;
}

const invokedDirectly =
  Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) process.exitCode = main();
