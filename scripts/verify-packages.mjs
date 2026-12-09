#!/usr/bin/env node
/**
 * verify-packages.mjs — pre-publish gate for the four publishable Pi extensions.
 *
 * Checks, per package:
 *   a) manifest + files hygiene (name/version/private/keywords/pi/files/repo/README/LICENSE/publishConfig)
 *   b) import audit (peer vs dependencies, no relative imports escaping the package)
 *   c) `npm run typecheck` and `npm test` when those scripts exist
 *   d) `npm pack --dry-run --json` tarball contents (no tests, no node_modules, no lockfile)
 *      and the packed import closure: every relative import of every packed file must
 *      resolve to another packed file
 *   e) load smoke test of every `pi.extensions` entry from a materialized copy of
 *      the packed file set (Node type-stripped import)
 *
 * Usage:
 *   npm run verify                            # all packages
 *   npm run verify -- --packages workflow,autocompact
 *   npm run verify -- --pack-only             # packing checks only (prepublishOnly)
 *   node scripts/verify-packages.mjs --help
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { builtinModules } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const EXT_DIR = path.join(ROOT, "agent", "extensions");
// npm normalises a bare GitHub URL to this form on publish and warns otherwise.
const REPOSITORY_URL = "git+https://github.com/dieuluucanh/pi-workflow.git";
const NPM_SPEC =
  process.platform === "win32"
    ? // npm is a .cmd shim on Windows; spawn it through cmd.exe. shell:false keeps
      // argument escaping sane and avoids Node's DEP0190 shell-args warning.
      { cmd: process.env.ComSpec || "cmd.exe", args: ["/d", "/s", "/c", "npm"] }
    : { cmd: "npm", args: [] };
const BUILTINS = new Set([
  ...builtinModules,
  ...builtinModules.map((m) => `node:${m}`),
]);
const PEER_PACKAGES = new Set(["typebox"]);

const FROM_RE = /\bfrom\s+["']([^"']+)["']/g;
const BARE_IMPORT_RE = /\bimport\s+["']([^"']+)["']/g;
const DYNAMIC_IMPORT_RE = /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g;
const RELATIVE_IMPORT_RE = /^\.{1,2}(?:[/\\]|$)/;
const TEST_FILE_RE = /\.(?:test|spec)\.[cm]?[jt]sx?$/;

// ── helpers ────────────────────────────────────────────────────────────────

function run(cmd, args, cwd, { timeout = 180_000 } = {}) {
  return spawnSync(cmd, args, {
    cwd,
    encoding: "utf8",
    timeout,
  });
}

function runNpm(args, cwd, opts = {}) {
  return run(NPM_SPEC.cmd, [...NPM_SPEC.args, ...args], cwd, opts);
}

function tail(text, lines = 8) {
  const all = String(text ?? "")
    .trim()
    .split(/\r?\n/);
  return all.slice(-lines).join("\n");
}

function walkSourceFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === ".git") continue;
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) walkSourceFiles(abs, out);
    else if (/\.(?:ts|mts|cts)$/.test(entry.name)) out.push(abs);
  }
  return out;
}

function collectSpecifiers(source) {
  const specs = new Set();
  for (const re of [FROM_RE, BARE_IMPORT_RE, DYNAMIC_IMPORT_RE]) {
    re.lastIndex = 0;
    let match = re.exec(source);
    while (match !== null) {
      specs.add(match[1]);
      match = re.exec(source);
    }
  }
  return [...specs];
}

/**
 * Resolve one relative specifier against the packed file set. The set is the
 * exact `npm pack` list, so a target that is absent exists in the checkout but
 * not in the tarball.
 */
export function resolvePackedTarget(fromFile, spec, packed) {
  const base = path.posix.normalize(
    path.posix.join(
      path.posix.dirname(String(fromFile).replace(/\\/g, "/")),
      String(spec).replace(/\\/g, "/"),
    ),
  );
  const candidates = [base];
  if (!/\.(?:ts|mts|cts|js|mjs|cjs|json)$/.test(base)) candidates.push(`${base}.ts`);
  if (/\.js$/.test(base)) candidates.push(base.replace(/\.js$/, ".ts"));
  candidates.push(`${base}/index.ts`);
  return candidates.find((candidate) => packed.has(candidate)) ?? null;
}

/** Pure: every relative import/export of every packed `.ts` file must resolve inside the tarball. */
export function findMissingPackedImports(packedFiles, readFile) {
  const packed = new Set(packedFiles.map((file) => String(file).replace(/\\/g, "/")));
  const missing = [];
  for (const file of packed) {
    if (!/\.(?:ts|mts|cts)$/.test(file)) continue;
    for (const spec of collectSpecifiers(readFile(file))) {
      if (!RELATIVE_IMPORT_RE.test(spec)) continue;
      if (!resolvePackedTarget(file, spec, packed)) missing.push({ from: file, spec });
    }
  }
  return missing;
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (err) {
    throw new Error(
      `cannot read JSON from ${file}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

function parsePackJson(stdout) {
  const text = String(stdout ?? "");
  const start = text.indexOf("[");
  const end = text.lastIndexOf("]");
  if (start === -1 || end === -1) return null;
  try {
    return JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
}

// ── checks ─────────────────────────────────────────────────────────────────

function checkManifest(dir, pkg, errors) {
  const need = (cond, msg) => {
    if (!cond) errors.push(msg);
  };
  const shortName = path.basename(dir);

  need(
    /^@dieulc\//.test(pkg.name ?? ""),
    `name must be scoped @dieulc/* (got ${pkg.name})`,
  );
  need(
    /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(pkg.version ?? ""),
    `version must be semver (got ${pkg.version})`,
  );
  need(pkg.private !== true, "package must not be private");
  need(pkg.license === "MIT", `license must be MIT (got ${pkg.license})`);
  need(
    pkg.publishConfig?.access === "public",
    'publishConfig.access must be "public"',
  );
  need(
    Array.isArray(pkg.keywords) && pkg.keywords.includes("pi-package"),
    'keywords must include "pi-package"',
  );
  need(
    pkg.repository?.directory === `agent/extensions/${shortName}`,
    `repository.directory must be "agent/extensions/${shortName}" (got ${pkg.repository?.directory})`,
  );
  // npm normalises this form itself and warns on every publish otherwise.
  need(
    pkg.repository?.url === REPOSITORY_URL,
    `repository.url must be "${REPOSITORY_URL}" (got ${pkg.repository?.url})`,
  );
  need(fs.existsSync(path.join(dir, "README.md")), "README.md is missing");
  need(fs.existsSync(path.join(dir, "LICENSE")), "LICENSE is missing");

  need(pkg.pi && typeof pkg.pi === "object", "pi manifest is missing");
  const entries = Array.isArray(pkg.pi?.extensions) ? pkg.pi.extensions : [];
  need(entries.length > 0, "pi.extensions must list at least one entry");
  for (const entry of entries) {
    need(
      fs.existsSync(path.join(dir, entry)),
      `pi.extensions entry does not exist: ${entry}`,
    );
  }
  for (const skill of pkg.pi?.skills ?? []) {
    need(
      fs.existsSync(path.join(dir, skill)),
      `pi.skills entry does not exist: ${skill}`,
    );
  }

  need(
    Array.isArray(pkg.files) && pkg.files.length > 0,
    "files[] must be a non-empty array",
  );
  for (const f of pkg.files ?? []) {
    const managedNativeOutput = pkg.name === "@dieulc/app-pilot" && f === "native/artifacts/win-x64";
    need(
      managedNativeOutput || fs.existsSync(path.join(dir, f)),
      `files[] entry does not exist: ${f}`,
    );
  }

  return entries;
}

/**
 * True when `rel` is inside the published file set. `files[]` may name a
 * directory (`src/`), which publishes every file below it.
 */
function isPublishedPath(_dir, pkg, rel) {
  const normalized = String(rel).replace(/\\/g, "/");
  for (const entry of pkg.files ?? []) {
    const file = String(entry).replace(/\\/g, "/").replace(/\/$/, "");
    if (normalized === file) return true;
    if (normalized.startsWith(`${file}/`)) return true;
  }
  return false;
}

// npm manifests name the package, not an individual public export subpath.
export function packageNameForImport(spec) {
  const segments = spec.split("/");
  return segments.slice(0, spec.startsWith("@") ? 2 : 1).join("/");
}

function checkImports(dir, pkg, errors) {
  const peers = new Set(Object.keys(pkg.peerDependencies ?? {}));
  const deps = new Set(Object.keys(pkg.dependencies ?? {}));
  const relPrefix = dir.endsWith(path.sep) ? dir : dir + path.sep;

  for (const file of walkSourceFiles(dir)) {
    if (TEST_FILE_RE.test(file)) continue;
    // Dev-only modules (test support, recording fixtures, `scripts/` helpers)
    // are never packed, so reaching a sibling package from them cannot break a
    // tarball. That is how a Workflow test drives the real AppPilot public
    // module without declaring AppPilot as a dependency of Workflow. Published
    // files keep the strict rule, and the packed import closure in
    // checkPack() enforces it against the actual tarball file set.
    const published = isPublishedPath(dir, pkg, path.relative(dir, file));
    for (const spec of collectSpecifiers(fs.readFileSync(file, "utf8"))) {
      const rel = path.relative(dir, file);
      if (spec.startsWith("node:") || BUILTINS.has(spec)) continue;
      if (RELATIVE_IMPORT_RE.test(spec)) {
        const abs = path.resolve(path.dirname(file), spec);
        if (published && abs !== dir && !abs.startsWith(relPrefix)) {
          errors.push(`${rel}: relative import escapes the package: ${spec}`);
        }
        continue;
      }
      const packageName = packageNameForImport(spec);
      const isPeer =
        packageName.startsWith("@earendil-works/") || PEER_PACKAGES.has(packageName);
      const declared = isPeer ? peers.has(packageName) : deps.has(packageName);
      if (!declared) {
        errors.push(
          `${rel}: import "${spec}" is not declared in ${isPeer ? "peerDependencies" : "dependencies"}`,
        );
      }
    }
  }
}

function checkScripts(dir, pkg, errors) {
  for (const script of ["typecheck", "test"]) {
    if (!pkg.scripts?.[script]) continue;
    const res = runNpm(["run", script], dir);
    if (res.status !== 0) {
      errors.push(
        `\`npm run ${script}\` failed:\n${tail(`${res.stdout ?? ""}\n${res.stderr ?? ""}`, 80)}`,
      );
    }
  }
}

function checkPack(dir, pkg, errors) {
  const res = runNpm(["pack", "--dry-run", "--json"], dir);
  if (res.status !== 0) {
    errors.push(
      `\`npm pack --dry-run --json\` failed:\n${tail(`${res.stdout ?? ""}\n${res.stderr ?? ""}`)}`,
    );
    return { count: 0, files: [] };
  }
  const parsed = parsePackJson(res.stdout);
  if (!parsed?.[0]?.files) {
    errors.push("could not parse `npm pack --dry-run --json` output");
    return { count: 0, files: [] };
  }
  const files = parsed[0].files.map((f) => String(f.path).replace(/\\/g, "/"));
  const has = (re) => files.some((f) => re.test(f));

  for (const f of files) {
    if (f.includes("node_modules/"))
      errors.push(`tarball must not contain node_modules: ${f}`);
    if (TEST_FILE_RE.test(f))
      errors.push(`tarball must not contain test files: ${f}`);
    if (f === "package-lock.json")
      errors.push("tarball must not contain package-lock.json");
  }
  if (!has(/^README\.md$/i)) errors.push("tarball is missing README.md");
  if (!has(/^LICENSE/i)) errors.push("tarball is missing LICENSE");

  for (const entry of pkg.pi?.extensions ?? []) {
    const normalized = entry.replace(/^\.\//, "").replace(/\\/g, "/");
    if (!files.includes(normalized))
      errors.push(`tarball is missing the pi.extensions entry: ${normalized}`);
  }

  // The tarball is the release artifact. A module that is imported by a packed
  // file but omitted from `files[]` loads here and nowhere else.
  const missing = findMissingPackedImports(files, (rel) =>
    fs.readFileSync(path.join(dir, rel), "utf8"),
  );
  for (const { from, spec } of missing) {
    errors.push(`tarball is missing ${spec} (imported by ${from})`);
  }

  return { count: files.length, files };
}

export function checkNativeDistribution(packedFiles, readFile) {
  const errors = [];
  const prefix = "native/artifacts/win-x64/";
  const set = new Set(packedFiles.map((file) => String(file).replace(/\\/g, "/")));
  const required = ["NATIVE-NOTICES.md", `${prefix}AppPilot.Helper.exe`, `${prefix}AppPilot.JournalHost.exe`, `${prefix}app-pilot-native-assets.json`, `${prefix}app-pilot-build-metadata.json`];
  for (const file of required) if (!set.has(file)) errors.push(`native distribution is missing ${file}; source npm pack is not a native release`);
  const helperSources = ["AuthenticatedGrantVerifier.cs", "AuthenticatedInputAuthorization.cs", "AuthenticatedInputDispatcher.cs", "AuthenticatedObservationAuthorization.cs", "AuthenticatedObservationDispatcher.cs", "DesktopOwnership.cs", "GuardianDispatcher.cs", "GuardianLedger.cs", "GuardianWire.cs", "InputGuardianHost.cs", "NativeInput.cs", "NativeModels.cs", "NativeWire.cs", "ObservationWire.cs", "PrivateGuardianBinding.cs", "Program.cs", "WindowObservation.cs", "WorkerDispatcher.cs"].map(file => `native/AppPilot.Helper/${file}`);
  for (const source of ["native/AppPilot.Helper/AppPilot.Helper.csproj", ...helperSources, "global.json", "LICENSE"]) if (!set.has(source)) errors.push(`native distribution is missing source/license notice ${source}`);
  if ([...set].some(file => /(?:^|\/)Protocol\.Contract\.Tests(?:[./]|$)|(?:^|\/)(?:build-native-contract\.mjs|native-contract-host\.(?:mjs|d\.mts)|native-contract(?:\.test)?\.ts)$/i.test(file))) errors.push("native distribution contains the synthetic contract host or its build/test driver");
  if (errors.length) return errors;
  let manifest, metadata;
  try { manifest = JSON.parse(readFile(`${prefix}app-pilot-native-assets.json`)); metadata = JSON.parse(readFile(`${prefix}app-pilot-build-metadata.json`)); }
  catch { return ["native distribution manifest/metadata is malformed"]; }
  const nativeCapabilities = ["observe", "capture", "input", "cleanup"];
  const manifestCapabilities = Array.isArray(manifest.capabilities) ? manifest.capabilities : [];
  if (manifest.schema !== 3 || manifest.package !== "@dieulc/app-pilot" || manifest.platform !== "win-x64" || manifest.architecture !== "AMD64" || manifest.protocol !== 2 || manifest.sdk !== "10.0.404" || manifest.selfContained !== true || manifest.helper !== "AppPilot.Helper.exe" || manifest.journalHost !== "AppPilot.JournalHost.exe" || !Array.isArray(manifest.files) || manifestCapabilities.length !== nativeCapabilities.length || nativeCapabilities.some(capability => !manifestCapabilities.includes(capability))) errors.push("native distribution manifest contract is invalid");
  const expected = new Set([`${prefix}app-pilot-native-assets.json`, `${prefix}app-pilot-build-metadata.json`]);
  const assetNames = new Set();
  let helperCount = 0, journalHostCount = 0;
  for (const entry of manifest.files ?? []) {
    if (!entry || !/^[A-Za-z0-9._-]+$/.test(entry.path ?? "") || !Number.isSafeInteger(entry.size) || entry.size <= 0 || !/^[a-f0-9]{64}$/.test(entry.sha256 ?? "") || !["helper", "runtime", "journal-host"].includes(entry.kind)) { errors.push("native distribution has invalid file metadata"); continue; }
    if (assetNames.has(entry.path)) errors.push(`native distribution manifest duplicates ${entry.path}`);
    assetNames.add(entry.path);
    if (entry.kind === "helper") helperCount++;
    if (entry.kind === "journal-host") journalHostCount++;
    if (entry.path === manifest.helper && entry.kind !== "helper") errors.push("native helper manifest entry has the wrong asset kind");
    if (entry.path === manifest.journalHost && entry.kind !== "journal-host") errors.push("native journal host manifest entry has the wrong asset kind");
    const packaged = `${prefix}${entry.path}`; expected.add(packaged);
    if (!set.has(packaged)) { errors.push(`native distribution is missing runtime asset ${packaged}`); continue; }
    try {
      const bytes = readFile(packaged), hash = createHash("sha256").update(bytes).digest("hex");
      if (bytes.length !== entry.size || hash !== entry.sha256) errors.push(`native distribution asset size/hash mismatch: ${packaged}`);
      const pe = bytes.length >= 0x40 ? bytes.readUInt32LE(0x3c) : bytes.length;
      if (entry.path === manifest.helper && !(bytes.length >= 0x40 && bytes[0] === 0x4d && bytes[1] === 0x5a && pe >= 0x40 && pe <= bytes.length - 26 && bytes.toString("ascii", pe, pe + 4) === "PE\0\0" && bytes.readUInt16LE(pe + 4) === 0x8664 && bytes.readUInt16LE(pe + 24) === 0x20b)) errors.push("native helper is not a bounded PE32+ AMD64 executable");
    } catch { errors.push(`native distribution cannot read ${packaged}`); }
  }
  if (helperCount !== 1 || !assetNames.has(manifest.helper)) errors.push("native distribution manifest must contain exactly one helper executable");
  if (journalHostCount !== 1 || !assetNames.has(manifest.journalHost)) errors.push("native distribution manifest must contain exactly one journal host executable");
  const bundled = [...set].filter(file => file.startsWith(prefix));
  for (const file of expected) if (!set.has(file)) errors.push(`native distribution is missing expected closure file ${file}`);
  for (const file of bundled) if (!expected.has(file)) errors.push(`native distribution contains unexpected executable/runtime asset ${file}`);
  const metadataCapabilities = Array.isArray(metadata.capabilities) ? metadata.capabilities : [];
  if (metadata.schema !== 3 || metadata.package !== manifest.package || metadata.platform !== "win-x64" || metadata.architecture !== "AMD64" || metadata.protocol !== 2 || metadata.helper !== manifest.helper || metadata.journalHost !== manifest.journalHost || metadata.sdk !== "10.0.404" || metadata.configuration !== "Release" || metadata.runtime !== "win-x64" || metadata.selfContained !== true || metadata.integrity !== "SHA-256 over raw file bytes; package integrity only, not code-signing/remote attestation" || metadataCapabilities.length !== nativeCapabilities.length || nativeCapabilities.some(capability => !metadataCapabilities.includes(capability)) || !Array.isArray(metadata.files) || JSON.stringify(metadata.files) !== JSON.stringify((manifest.files ?? []).map(({ path, size, sha256 }) => ({ path, size, sha256 })))) errors.push("native distribution build metadata does not match its asset manifest");
  return errors;
}

function checkLoadPacked(dir, entries, packedFiles, errors) {
  // Materialize exactly the packed file set. Keep it outside node_modules:
  // Node refuses type stripping for files under a node_modules path. A
  // node_modules symlink inside the temp dir lets peer packages resolve from
  // the package's own install without copying them.
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pi-verify-pack-"));
  const tempModules = path.join(tempRoot, "node_modules");
  try {
    for (const rel of packedFiles) {
      const target = path.join(tempRoot, rel);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.copyFileSync(path.join(dir, rel), target);
    }
    // Node needs the package.json to treat .ts as ESM ("type": "module").
    fs.copyFileSync(path.join(dir, "package.json"), path.join(tempRoot, "package.json"));

    const packageModules = path.join(dir, "node_modules");
    if (fs.existsSync(packageModules)) {
      fs.symlinkSync(
        packageModules,
        tempModules,
        process.platform === "win32" ? "junction" : "dir",
      );
    }

    for (const entry of entries) {
      const url = pathToFileURL(path.join(tempRoot, entry)).href;
      const res = run(
        process.execPath,
        [
          // Node's default strip-only .ts loader rejects non-erasable syntax
          // (e.g. parameter properties); pi loads extensions via jiti, which
          // transforms them, so use the matching transform mode here.
          "--experimental-transform-types",
          "--no-warnings",
          "--input-type=module",
          "-e",
          `await import(${JSON.stringify(url)})`,
        ],
        dir,
        { timeout: 60_000 },
      );
      if (res.status !== 0) {
        errors.push(
          `packed load smoke test failed for ${entry}:\n${tail(`${res.stdout ?? ""}\n${res.stderr ?? ""}`)}`,
        );
      }
    }
  } finally {
    // Remove the link before the tree so a Windows junction is never followed.
    try {
      fs.unlinkSync(tempModules);
    } catch {
      // No link was created (e.g. a package without node_modules).
    }
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
}

// ── main ───────────────────────────────────────────────────────────────────

function main() {
  const argv = process.argv.slice(2);
  let filter = null;
  let packOnly = false;
  let nativeDistribution = false;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--packages")
      filter = String(argv[++i] ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    else if (argv[i] === "--pack-only") packOnly = true;
    else if (argv[i] === "--native-distribution") nativeDistribution = true;
    else if (argv[i] === "--source-only") nativeDistribution = false;
    else if (argv[i] === "--help" || argv[i] === "-h") {
      console.log(
        "Usage: node scripts/verify-packages.mjs [--packages a,b,c] [--pack-only] [--source-only|--native-distribution]",
      );
      return 0;
    } else {
      console.error(`unknown argument: ${argv[i]}`);
      return 2;
    }
  }

  const known = fs
    .readdirSync(EXT_DIR, { withFileTypes: true })
    .filter(
      (e) =>
        e.isDirectory() &&
        fs.existsSync(path.join(EXT_DIR, e.name, "package.json")),
    )
    .map((e) => e.name)
    .sort();
  if (filter) {
    const unknown = filter.filter((f) => !known.includes(f));
    if (unknown.length) {
      console.error(
        `unknown package(s): ${unknown.join(", ")} (known: ${known.join(", ")})`,
      );
      return 2;
    }
  }
  const names = filter ?? known;

  console.log(`Verifying ${names.length} package(s) under agent/extensions/\n`);
  const results = [];
  for (const name of names) {
    const dir = path.join(EXT_DIR, name);
    const pkg = readJson(path.join(dir, "package.json"));
    const errors = [];

    const entries = checkManifest(dir, pkg, errors);
    if (!packOnly) checkImports(dir, pkg, errors);
    if (!packOnly) checkScripts(dir, pkg, errors);
    const packed = checkPack(dir, pkg, errors);
    if (name === "app-pilot") {
      if (nativeDistribution) errors.push(...checkNativeDistribution(packed.files, (rel) => fs.readFileSync(path.join(dir, rel))));
      else console.log("     source-only package check; NOT a native distribution readiness result (use --native-distribution)");
    }
    checkLoadPacked(dir, entries, packed.files, errors);

    results.push({ name, version: pkg.version, packed: packed.count, errors });
    const status = errors.length ? "FAIL" : "ok";
    console.log(
      `── ${name} @ ${pkg.version} — ${status} (${packed.count} files packed)`,
    );
    for (const err of errors) console.log(`     ✗ ${err}`);
  }

  const failed = results.filter((r) => r.errors.length);
  console.log(
    `\n${results.length - failed.length}/${results.length} package(s) passed`,
  );
  if (failed.length) {
    console.error(`FAILED: ${failed.map((r) => r.name).join(", ")}`);
    return 1;
  }
  console.log("All publishable packages look good.");
  return 0;
}

const invokedDirectly =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (invokedDirectly) process.exitCode = main();

// Exported for scripts/verify-packages.test.mjs: the closure check is pure, so
// it is tested without npm, a tarball or a package install.
export { collectSpecifiers };
