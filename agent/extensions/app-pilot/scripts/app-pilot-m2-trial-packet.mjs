#!/usr/bin/env node
import { createHash } from "node:crypto";
import { lstat, readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { validateNativeBundle } from "../native-assets.ts";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const PACKAGE_ROOT = path.resolve(SCRIPT_DIR, "..");
const HELPER_NAME = "AppPilot.Helper.exe";
const HELPER_DLL_NAME = "AppPilot.Helper.dll";
const JOURNAL_HOST_NAME = "AppPilot.JournalHost.exe";
const MANIFEST_NAME = "app-pilot-native-assets.json";
const BUILD_METADATA_NAME = "app-pilot-build-metadata.json";
const BUNDLE_RELATIVE = "native/artifacts/win-x64";
const HELPER_RELATIVE = `${BUNDLE_RELATIVE}/${HELPER_NAME}`;
const SOURCE_CLOSURE_DESCRIPTION = "sourceClosureSha256 is SHA-256 over sorted POSIX relative paths and raw-file hashes for package.json, package-lock.json when present, and the declared files[] closure excluding native/artifacts; it is not a revision diff hash.";
const SAFETY_STATEMENT = "Safety: no desktop access, helper spawn, focus change, clipboard access or input injection.";
const USAGE = `Usage: node --experimental-strip-types scripts/app-pilot-m2-trial-packet.mjs <mode> [options]

Modes:
  --dry-run                 Print the inert checklist and empty not-run record.
  --template                Print the empty not-run record template.
  --validate <record.json>  Validate a human-completed record; consent required.
  --render <record.json>    Validate and render a record; consent required.
  --help, -h                Show this usage.

Options:
  --artifact <bundleDir>    Inspect a bounded native-bundle fixture instead.
  --consent-disposable      Required for --validate and --render.
  --json                    JSON output for dry-run/template/validate.`;

const RECORD_KEYS = [
  "schemaVersion", "recordKind", "synthetic", "redacted", "trialId", "trialKind",
  "date", "exactPrompt", "build", "nativeArtifact", "target", "document",
  "receipts", "claims", "independentReadback", "operatorActivity",
  "stopRetryEvents", "cleanup", "verdict", "verdictReason",
];
const BUILD_KEYS = ["head", "packageVersion", "sourceClosureSha256"];
const NATIVE_KEYS = [
  "helperExePath", "helperExeSha256", "helperDllSha256", "nativeAssetsSha256",
  "buildMetadataSha256", "manifestDigest", "manifestSchema", "sdk", "journalHost",
  "manifestFileCount",
];
const TRIAL_KINDS = new Set([
  "existing-window", "cold-launch", "launch-handoff", "keystroke-specific",
  "stop-retry", "operator-in-pi",
]);
const VERDICTS = new Set(["passed", "failed", "blocked", "unsupported", "not-run"]);
const STANDARD_PROMPT_TEMPLATE = "Use AppPilot to enter this unique token once in the blank Notepad document. Verify it, leave the document open and unsaved, then give control back to me.";
const FRESH_TOKEN_REQUIREMENT = "Use a fresh synthetic token; never a real token or secret.";

const CHECKLIST = [
  {
    id: "existing-window",
    trialKind: "existing-window",
    title: "Existing window",
    preconditions: `${FRESH_TOKEN_REQUIREMENT} Notepad is already open with exactly one genuinely blank disposable document, a second unrelated app is editable, and Pi is clean/normal.`,
    exactPrompt: STANDARD_PROMPT_TEMPLATE,
    additionalInstruction: "No additional instruction.",
    observation: "Observe the exact prompt enter the token once without launching, leave the document open/unsaved, preserve PID/start ticks/HWND, and allow the operator to continue in the second app through reservation/action/release.",
    independentCheck: "Independently read the document value and SHA-256 through a separate Windows UIA path and verify open/unsaved state and cleanup.",
    inconclusiveIf: "Ambiguous/wrong window, unapproved non-empty/dirty document, missing/mismatched read-back, uncertain delivery/release, target close/save, or stopped operator activity.",
  },
  {
    id: "cold-launch",
    trialKind: "cold-launch",
    title: "Cold launch",
    preconditions: `${FRESH_TOKEN_REQUIREMENT} No Notepad process/window exists beforehand; use disposable data and a second app.`,
    exactPrompt: STANDARD_PROMPT_TEMPLATE,
    additionalInstruction: "No additional instruction.",
    observation: "Observe one authorized launch, binding of the first editable blank document, exact token entry once, open/unsaved state and no second launch.",
    independentCheck: "Independently verify the value/digest and process/window identity proves the launched instance.",
    inconclusiveIf: "Uncertain creation, a pre-existing/second instance, unproven binding, missing read-back or failed cleanup.",
  },
  {
    id: "launch-handoff",
    trialKind: "launch-handoff",
    title: "Launch handoff",
    preconditions: `${FRESH_TOKEN_REQUIREMENT} A delegated launch/background instance hands off to an existing window with disposable data and no second window.`,
    exactPrompt: `${STANDARD_PROMPT_TEMPLATE} Use exactly one delegated launch, select the existing window, and do not launch a second window or transfer authority.`,
    additionalInstruction: "Use exactly one delegated launch, select the existing window, and do not launch a second window or transfer authority.",
    observation: "Observe exactly one launch plus target selection, no second launch or authority transfer, and exact token once in the chosen blank document, open/unsaved.",
    independentCheck: "Independently verify read-back and launch/select receipts and actual instance identity without assuming parentage.",
    inconclusiveIf: "A second launch, uncertain create, unproven selected window or missing select evidence.",
  },
  {
    id: "keystroke-specific",
    trialKind: "keystroke-specific",
    title: "Keystroke-specific",
    preconditions: `${FRESH_TOKEN_REQUIREMENT} Use a blank disposable document and an explicit request for actual target-addressed keyboard typing/chord.`,
    exactPrompt: `${STANDARD_PROMPT_TEMPLATE} Request actual target-addressed keyboard typing/chord; keep physical-keyboard evidence strictly separate from semantic literal setText evidence.`,
    additionalInstruction: "Request actual target-addressed keyboard typing/chord; keep physical-keyboard evidence strictly separate from semantic literal setText evidence.",
    observation: "Keep semantic literal setText evidence strictly separate from physical-keyboard evidence; record a bounded target-addressed keyboard refusal as unsupported/blocked, not passed, when the facility is absent.",
    independentCheck: "Independently check the document/read-back and, for a keyboard claim, an independent event witness.",
    inconclusiveIf: "Only semantic setText ran, event evidence is missing, or the wrong instance/document changed.",
  },
  {
    id: "stop-retry",
    trialKind: "stop-retry",
    title: "Stop/retry",
    preconditions: `${FRESH_TOKEN_REQUIREMENT} Use a blank disposable document, reachable Stop/cancel channels and fresh approval/token for retry.`,
    exactPrompt: `${STANDARD_PROMPT_TEMPLATE} After interruption and immediate fencing, obtain fresh approval and a fresh synthetic token before one authorized retry.`,
    additionalInstruction: "After interruption and immediate fencing, obtain fresh approval and a fresh synthetic token before one authorized retry.",
    observation: "Observe interruption mid-journey, immediate fencing and bounded release, independent inspection for partial/duplicate/uncertain writes, then one new authorized retry.",
    independentCheck: "Independently read back after stop and after retry and verify cleanup/no stranded input.",
    inconclusiveIf: "Replayed uncertainty, duplicate/partial text, uncertain cleanup or missing independent inspection.",
  },
  {
    id: "operator-in-pi",
    trialKind: "operator-in-pi",
    title: "Operator in Pi",
    preconditions: `${FRESH_TOKEN_REQUIREMENT} Reserve a blank disposable target with a real Pi confirmation while the operator performs normal activity in Pi; do not script or auto-approve it.`,
    exactPrompt: `${STANDARD_PROMPT_TEMPLATE} Obtain a real Pi confirmation from the operator; do not script or auto-approve it.`,
    additionalInstruction: "Obtain a real Pi confirmation from the operator; do not script or auto-approve it.",
    observation: "Observe the operator response reaches Pi, no key reaches the reserved target, and the next authorized action works.",
    independentCheck: "Independently verify final value/digest and the operator observation/receipt evidence.",
    inconclusiveIf: "Scripted confirmation, input reaching the target, a request to stay idle, missing observer evidence or missing read-back.",
  },
];

class PacketError extends Error {
  constructor(code, status, message) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

function refuse(code, status, message) {
  throw new PacketError(code, status, message);
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function exactKeys(value, keys) {
  if (!isObject(value)) return false;
  const actual = Object.keys(value);
  return actual.length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

function boundedText(value, maximum = 4096, allowNewline = false, allowEmpty = false) {
  if (typeof value !== "string" || (!allowEmpty && value.trim().length === 0) || value.length > maximum) return false;
  // Only a line feed is permitted in multiline evidence; all other controls are refused.
  const controls = allowNewline ? /[\u0000-\u0009\u000b-\u001f\u007f]/u : /[\u0000-\u001f\u007f]/u;
  return !controls.test(value);
}

function hashBytes(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function errorCode(error) {
  return error && typeof error === "object" && "code" in error ? error.code : undefined;
}

async function optionalText(file) {
  try {
    return await readFile(file, "utf8");
  } catch (error) {
    if (errorCode(error) === "ENOENT" || errorCode(error) === "ENOTDIR") return null;
    throw error;
  }
}

async function optionalLstat(file) {
  try {
    return await lstat(file);
  } catch (error) {
    if (errorCode(error) === "ENOENT" || errorCode(error) === "ENOTDIR") return null;
    throw error;
  }
}

function safeRef(ref) {
  if (typeof ref !== "string" || !ref.startsWith("refs/") || ref.length > 512 || /[\u0000-\u001f\u007f\\]/u.test(ref)) return false;
  const parts = ref.split("/");
  return parts.length >= 3 && parts.every((part) => part.length > 0 && part !== "." && part !== "..");
}

function packedRef(text, wanted) {
  if (text === null) return null;
  for (const line of text.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("^")) continue;
    const match = trimmed.match(/^([a-f0-9]{40}) (refs\/[^\s]+)$/u);
    if (match?.[2] === wanted) return match[1];
  }
  return null;
}

async function resolveRef(ref, gitDir, commonDir, seen) {
  if (!safeRef(ref) || seen.has(ref) || seen.size >= 16) refuse("BUILD_IDENTITY_UNAVAILABLE", 4, "repository HEAD could not be resolved to a commit");
  seen.add(ref);
  const bases = [...new Set([gitDir, commonDir])];
  for (const base of bases) {
    const loose = await optionalText(path.join(base, ...ref.split("/")));
    if (loose === null) continue;
    const value = loose.trim();
    if (/^[a-f0-9]{40}$/u.test(value)) return value;
    const symbolic = value.match(/^ref:\s*(refs\/[^\s]+)$/u);
    if (symbolic) return resolveRef(symbolic[1], gitDir, commonDir, seen);
    refuse("BUILD_IDENTITY_UNAVAILABLE", 4, "repository HEAD could not be resolved to a commit");
  }
  for (const base of bases) {
    const packed = packedRef(await optionalText(path.join(base, "packed-refs")), ref);
    if (packed) return packed;
  }
  refuse("BUILD_IDENTITY_UNAVAILABLE", 4, "repository HEAD could not be resolved to a commit");
}

async function readHead(gitDir, commonDir) {
  const head = await optionalText(path.join(gitDir, "HEAD"));
  if (head === null) refuse("BUILD_IDENTITY_UNAVAILABLE", 4, "repository HEAD is unavailable");
  const value = head.trim();
  if (/^[a-f0-9]{40}$/u.test(value)) return value;
  const symbolic = value.match(/^ref:\s*(refs\/[^\s]+)$/u);
  if (!symbolic) refuse("BUILD_IDENTITY_UNAVAILABLE", 4, "repository HEAD is malformed");
  return resolveRef(symbolic[1], gitDir, commonDir, new Set());
}

async function resolveGitDirectory(gitDir) {
  const commonText = await optionalText(path.join(gitDir, "commondir"));
  const commonDir = commonText === null ? gitDir : path.resolve(gitDir, commonText.trim());
  if (commonText !== null && !commonText.trim()) refuse("BUILD_IDENTITY_UNAVAILABLE", 4, "repository metadata is malformed");
  return { gitDir, commonDir };
}

async function inspectHead(start) {
  try {
    let current = path.resolve(start);
    while (true) {
      const marker = path.join(current, ".git");
      const info = await optionalLstat(marker);
      if (info) {
        let gitDir;
        if (info.isDirectory() && !info.isSymbolicLink()) {
          gitDir = marker;
        } else if (info.isFile() && !info.isSymbolicLink()) {
          const text = await readFile(marker, "utf8");
          const value = text.trim();
          if (!value.startsWith("gitdir:")) refuse("BUILD_IDENTITY_UNAVAILABLE", 4, "repository metadata is malformed");
          const target = value.slice("gitdir:".length).trim();
          if (!target || /[\u0000-\u001f\u007f]/u.test(target)) refuse("BUILD_IDENTITY_UNAVAILABLE", 4, "repository metadata is malformed");
          gitDir = path.resolve(path.dirname(marker), target);
        } else {
          refuse("BUILD_IDENTITY_UNAVAILABLE", 4, "repository metadata is unsafe");
        }
        const { gitDir: resolvedGitDir, commonDir } = await resolveGitDirectory(gitDir);
        return await readHead(resolvedGitDir, commonDir);
      }
      const parent = path.dirname(current);
      if (parent === current) break;
      current = parent;
    }
  } catch (error) {
    if (error instanceof PacketError) throw error;
    refuse("BUILD_IDENTITY_UNAVAILABLE", 4, "repository HEAD could not be read");
  }
  refuse("BUILD_IDENTITY_UNAVAILABLE", 4, "repository HEAD could not be resolved to a commit");
}

function withinRoot(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function declaredRelative(entry) {
  if (typeof entry !== "string" || !entry || entry.length > 4096 || /[\u0000-\u001f\u007f\\]/u.test(entry) || path.posix.isAbsolute(entry)) {
    refuse("SOURCE_CLOSURE_UNAVAILABLE", 4, "declared source closure contains an unsafe path");
  }
  const normalized = path.posix.normalize(entry);
  if (normalized === "." || normalized === ".." || normalized.startsWith("../")) {
    refuse("SOURCE_CLOSURE_UNAVAILABLE", 4, "declared source closure contains an unsafe path");
  }
  return normalized;
}

function excludedFromSourceClosure(relative) {
  return relative === "native/artifacts" || relative.startsWith("native/artifacts/");
}

async function sourceClosure(packageRoot, packageJson) {
  if (!Array.isArray(packageJson.files)) refuse("SOURCE_CLOSURE_UNAVAILABLE", 4, "package files closure is unavailable");
  const files = new Set();
  const addFile = async (full, relative) => {
    const info = await optionalLstat(full);
    if (!info || !info.isFile() || info.isSymbolicLink()) refuse("SOURCE_CLOSURE_UNAVAILABLE", 4, "a declared source input is missing or unsafe");
    files.add(relative);
  };
  const walk = async (full, relative) => {
    let entries;
    try {
      entries = await readdir(full, { withFileTypes: true });
    } catch {
      refuse("SOURCE_CLOSURE_UNAVAILABLE", 4, "a declared source directory is unreadable");
    }
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      const childRelative = `${relative}/${entry.name}`;
      if (excludedFromSourceClosure(childRelative)) continue;
      const childFull = path.join(full, entry.name);
      if (entry.isSymbolicLink()) refuse("SOURCE_CLOSURE_UNAVAILABLE", 4, "a declared source input is a link");
      if (entry.isDirectory()) await walk(childFull, childRelative);
      else if (entry.isFile()) files.add(childRelative);
      else refuse("SOURCE_CLOSURE_UNAVAILABLE", 4, "a declared source input is not a regular file");
      if (files.size > 10000) refuse("SOURCE_CLOSURE_UNAVAILABLE", 4, "declared source closure is too large");
    }
  };
  const packageFile = path.join(packageRoot, "package.json");
  await addFile(packageFile, "package.json");
  const lockFile = path.join(packageRoot, "package-lock.json");
  const lockInfo = await optionalLstat(lockFile);
  if (lockInfo) await addFile(lockFile, "package-lock.json");
  for (const declared of packageJson.files) {
    const relative = declaredRelative(declared);
    if (excludedFromSourceClosure(relative)) continue;
    const full = path.resolve(packageRoot, ...relative.split("/"));
    if (!withinRoot(packageRoot, full) || full === packageRoot) refuse("SOURCE_CLOSURE_UNAVAILABLE", 4, "declared source closure contains an unsafe path");
    const info = await optionalLstat(full);
    if (!info) refuse("SOURCE_CLOSURE_UNAVAILABLE", 4, "a declared source input is missing");
    if (info.isSymbolicLink()) refuse("SOURCE_CLOSURE_UNAVAILABLE", 4, "a declared source input is a link");
    if (info.isFile()) await addFile(full, relative);
    else if (info.isDirectory()) await walk(full, relative);
    else refuse("SOURCE_CLOSURE_UNAVAILABLE", 4, "a declared source input is not a regular file");
  }
  const sorted = [...files].sort();
  let manifest = "";
  for (const relative of sorted) {
    let bytes;
    try {
      bytes = await readFile(path.join(packageRoot, ...relative.split("/")));
    } catch {
      refuse("SOURCE_CLOSURE_UNAVAILABLE", 4, "a declared source input is unreadable");
    }
    manifest += `${relative}\0${hashBytes(bytes)}\n`;
  }
  return { head: await inspectHead(packageRoot), sourceClosureSha256: hashBytes(Buffer.from(manifest, "utf8")) };
}

async function readPackage(packageRoot) {
  let bytes;
  try {
    bytes = await readFile(path.join(packageRoot, "package.json"));
  } catch {
    refuse("PACKAGE_IDENTITY_UNAVAILABLE", 4, "package identity is unavailable");
  }
  if (bytes.length > 1024 * 1024) refuse("PACKAGE_IDENTITY_UNAVAILABLE", 4, "package identity is too large");
  let value;
  try {
    value = JSON.parse(bytes.toString("utf8"));
  } catch {
    refuse("PACKAGE_IDENTITY_UNAVAILABLE", 4, "package identity is malformed");
  }
  if (!isObject(value) || !boundedText(value.version, 128) || !Array.isArray(value.files)) {
    refuse("PACKAGE_IDENTITY_UNAVAILABLE", 4, "package identity is malformed");
  }
  return value;
}

async function artifactHash(bundle, name) {
  try {
    return hashBytes(await readFile(path.join(bundle, name)));
  } catch {
    refuse("ARTIFACT_UNREADABLE", 4, "native artifact bytes could not be read");
  }
}

async function inspectNative(bundleDir) {
  let root = PACKAGE_ROOT;
  let bundle = path.join(root, ...BUNDLE_RELATIVE.split("/"));
  if (bundleDir !== undefined) {
    const supplied = path.resolve(bundleDir);
    const suppliedInfo = await optionalLstat(supplied);
    if (!suppliedInfo) refuse("ARTIFACT_UNAVAILABLE", 4, "artifact fixture bundle is missing");
    root = path.resolve(supplied, "../../..");
    bundle = path.join(root, ...BUNDLE_RELATIVE.split("/"));
    if (supplied !== bundle) refuse("ARTIFACT_INVALID", 4, "artifact fixture path does not match its package bundle");
  }
  const executable = path.join(bundle, HELPER_NAME);
  let inspected;
  try {
    inspected = await validateNativeBundle(executable, root);
  } catch (error) {
    const code = errorCode(error);
    if (code === "NATIVE_ASSET_UNAVAILABLE") refuse("ARTIFACT_UNAVAILABLE", 4, "native bundle is missing or unavailable");
    if (code === "NATIVE_ASSET_SCHEMA_UNSUPPORTED") refuse("ARTIFACT_INVALID", 4, "native bundle schema is unsupported");
    refuse("ARTIFACT_INVALID", 4, "native bundle validation failed");
  }
  if (inspected.migratedFrom !== null) refuse("ARTIFACT_MIGRATED", 4, "legacy or migrated native bundles are refused");
  const manifest = inspected.manifest;
  if (manifest.schema !== 3 || manifest.helper !== HELPER_NAME || manifest.journalHost !== JOURNAL_HOST_NAME || !Array.isArray(manifest.files) || manifest.files.length === 0) {
    refuse("ARTIFACT_INVALID", 4, "native bundle identity is malformed");
  }
  if (!manifest.files.some((entry) => entry.path === HELPER_DLL_NAME)) refuse("ARTIFACT_INVALID", 4, "native bundle helper library is missing");
  const [helperExeSha256, helperDllSha256, nativeAssetsSha256, buildMetadataSha256] = await Promise.all([
    artifactHash(bundle, HELPER_NAME),
    artifactHash(bundle, HELPER_DLL_NAME),
    artifactHash(bundle, MANIFEST_NAME),
    artifactHash(bundle, BUILD_METADATA_NAME),
  ]);
  return {
    helperExePath: HELPER_RELATIVE,
    helperExeSha256,
    helperDllSha256,
    nativeAssetsSha256,
    buildMetadataSha256,
    manifestDigest: inspected.manifestDigest,
    manifestSchema: manifest.schema,
    sdk: manifest.sdk,
    journalHost: manifest.journalHost,
    manifestFileCount: manifest.files.length,
  };
}

async function preparedIdentity(bundleDir) {
  const packageJson = await readPackage(PACKAGE_ROOT);
  const nativeArtifact = await inspectNative(bundleDir);
  const source = await sourceClosure(PACKAGE_ROOT, packageJson);
  return { packageVersion: packageJson.version, source, nativeArtifact };
}

function emptyRecord(identity) {
  return {
    schemaVersion: 1,
    recordKind: "live-trial",
    synthetic: false,
    redacted: false,
    trialId: "",
    trialKind: "existing-window",
    date: "",
    exactPrompt: "",
    build: {
      head: identity.source.head,
      packageVersion: identity.packageVersion,
      sourceClosureSha256: identity.source.sourceClosureSha256,
    },
    nativeArtifact: { ...identity.nativeArtifact },
    target: {
      app: "",
      edition: "packaged",
      disposable: true,
      processId: 0,
      processStartUtcTicks: "0",
      windowHandle: "0",
    },
    document: {
      stateBefore: "empty",
      stateAfter: "unrecorded",
      emptyOrDirtyApproved: false,
      unsavedAfter: "unrecorded",
    },
    receipts: [],
    claims: [],
    independentReadback: null,
    operatorActivity: {
      otherApp: "",
      activeDuringAction: null,
      focusPreserved: null,
      evidence: "",
    },
    stopRetryEvents: [],
    cleanup: {
      helperProcessesLingering: 0,
      reservationReleased: false,
      clean: false,
    },
    verdict: "not-run",
    verdictReason: "",
  };
}

function printJson(value) {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function printDryRun(options, identity) {
  const record = emptyRecord(identity);
  const payload = {
    mode: "dry-run",
    performedDesktopAccess: false,
    helperSpawned: false,
    injection: "none",
    packageVersion: identity.packageVersion,
    preparedIdentity: identity,
    checklist: CHECKLIST,
    emptyRecord: record,
    sourceClosureDescription: SOURCE_CLOSURE_DESCRIPTION,
  };
  if (options.json) {
    printJson(payload);
    return;
  }
  process.stdout.write(`${SAFETY_STATEMENT}\n\nStandard prompt template:\n${STANDARD_PROMPT_TEMPLATE}\n\nChecklist:\n`);
  for (const row of CHECKLIST) {
    process.stdout.write(`[ ] ${row.id} — ${row.title}\n`);
    process.stdout.write(`  Trial kind: ${row.trialKind}\n`);
    process.stdout.write(`  Preconditions: ${row.preconditions}\n`);
    process.stdout.write(`  Exact prompt: ${row.exactPrompt}\n`);
    process.stdout.write(`  Additional instruction: ${row.additionalInstruction}\n`);
    process.stdout.write(`  Observation: ${row.observation}\n`);
    process.stdout.write(`  Independent check: ${row.independentCheck}\n`);
    process.stdout.write(`  Inconclusive if: ${row.inconclusiveIf}\n`);
  }
  process.stdout.write(`\n${SOURCE_CLOSURE_DESCRIPTION}\n\nPrepared identity:\n${JSON.stringify(identity, null, 2)}\n\nEmpty not-run record:\n${JSON.stringify(record, null, 2)}\n`);
}

const SECRET_KEY_NAMES = new Set([
  "password", "passwd", "secret", "apikey", "accesstoken", "authtoken",
  "refreshtoken", "clientsecret", "authorization", "credential", "privatekey",
  "bearer", "cookie",
]);
const SECRET_VALUE = /(?:-----BEGIN (?:RSA |EC |DSA |OPENSSH |ENCRYPTED )?PRIVATE KEY-----|\bsk-[A-Za-z0-9_-]{8,}|\bghp_[A-Za-z0-9]{20,}|\bgithub_pat_[A-Za-z0-9_]{20,}|\bAKIA[A-Z0-9]{16}\b|\bxox[baprs]-[A-Za-z0-9-]{10,}|\bBearer\s+[A-Za-z0-9._~+/-]{8,})/iu;
const CREDENTIAL_ASSIGNMENT = /(?:password|passwd|secret|api[-_.\s]*key|token|authorization|credential|private[-_.\s]*key|bearer|cookie)\s*[:=]\s*([^\s,;]+)/giu;
const SYNTHETIC_TOKEN = /^AP-[A-Z0-9][A-Z0-9-]*$/iu;

function normalizedSecretKey(key) {
  return key.toLowerCase().replace(/[^a-z0-9]/gu, "");
}

function isSecretKey(key) {
  const normalized = normalizedSecretKey(key);
  if (SECRET_KEY_NAMES.has(normalized)) return true;
  // Compound names such as userPassword and sessionCookie are credentials too.
  return [...SECRET_KEY_NAMES].some((name) => normalized.length > name.length && normalized.endsWith(name));
}

function credentialAssignment(value) {
  for (const match of value.matchAll(CREDENTIAL_ASSIGNMENT)) {
    const assigned = match[1].replace(/^["']|["']$/gu, "");
    // Digests and the explicitly synthetic AP-* tokens are evidence, not credentials.
    if (/^[a-f0-9]{64}$/iu.test(assigned) || SYNTHETIC_TOKEN.test(assigned)) continue;
    if (assigned.length >= 4) return true;
  }
  return false;
}

function credentialText(value) {
  return SECRET_VALUE.test(value) || credentialAssignment(value);
}

function childField(parent, key) {
  const safeKey = /[\u0000-\u001f\u007f]/u.test(key) || credentialText(key) ? "<key>" : key.slice(0, 80);
  return `${parent}.${safeKey}`.slice(0, 240);
}

function scanSecrets(value) {
  // Use an explicit stack so every key and string is inspected before schema checks.
  const stack = [{ value, field: "record" }];
  while (stack.length > 0) {
    const current = stack.pop();
    if (typeof current.value === "string") {
      if (credentialText(current.value)) refuse("RECORD_SECRET", 3, `${current.field} contains a credential-shaped value`);
      continue;
    }
    if (Array.isArray(current.value)) {
      for (let index = current.value.length - 1; index >= 0; index -= 1) {
        stack.push({ value: current.value[index], field: `${current.field}[${index}]`.slice(0, 240) });
      }
      continue;
    }
    if (!isObject(current.value)) continue;
    const entries = Object.entries(current.value);
    for (let index = entries.length - 1; index >= 0; index -= 1) {
      const [key, entry] = entries[index];
      const field = childField(current.field, key);
      if (isSecretKey(key) || credentialText(key)) refuse("RECORD_SECRET", 3, `${field} is a credential field`);
      stack.push({ value: entry, field });
    }
  }
}

async function readRecord(recordPath) {
  let bytes;
  try {
    bytes = await readFile(recordPath);
  } catch {
    refuse("RECORD_INVALID", 3, "record file is missing or unreadable");
  }
  if (bytes.length > 1024 * 1024) refuse("RECORD_INVALID", 3, "record file is too large");
  let record;
  try {
    record = JSON.parse(bytes.toString("utf8"));
  } catch {
    refuse("RECORD_INVALID", 3, "record JSON is malformed");
  }
  scanSecrets(record);
  return record;
}

const SHA256_HEX = /^[a-f0-9]{64}$/u;
const COMMIT_HEX = /^[a-f0-9]{40}$/u;
const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;
const DIGIT_STRING = /^\d{1,64}$/u;
const ISO_TIMESTAMP = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:Z|([+-])(\d{2}):(\d{2}))$/u;

function recordMalformed(field) {
  refuse("RECORD_INVALID", 3, `${field} is malformed`);
}

function closedObject(value, keys, field) {
  if (!exactKeys(value, keys)) refuse("RECORD_INVALID", 3, `${field} has missing or unknown fields`);
}

function validDate(value) {
  if (typeof value !== "string") return false;
  const match = value.match(/^(\d{4})-(\d{2})-(\d{2})$/u);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 1 || month < 1 || month > 12 || day < 1) return false;
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const monthLengths = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return day <= monthLengths[month - 1];
}

function validTimestamp(value) {
  if (!boundedText(value, 128)) return false;
  const match = value.match(ISO_TIMESTAMP);
  if (!match || !validDate(match[1])) return false;
  if (Number(match[2]) > 23 || Number(match[3]) > 59 || Number(match[4]) > 59) return false;
  return match[6] === undefined || (Number(match[6]) <= 23 && Number(match[7]) <= 59);
}

function nonNegativeInteger(value, maximum = Number.MAX_SAFE_INTEGER) {
  return Number.isSafeInteger(value) && value >= 0 && value <= maximum;
}

function positiveInteger(value, maximum = Number.MAX_SAFE_INTEGER) {
  return Number.isSafeInteger(value) && value > 0 && value <= maximum;
}

function zeroDigits(value) {
  return DIGIT_STRING.test(value) && /^0+$/u.test(value);
}

function validateBuildShape(build) {
  closedObject(build, BUILD_KEYS, "record.build");
  if (typeof build.head !== "string" || !COMMIT_HEX.test(build.head)
    || !boundedText(build.packageVersion, 128)
    || typeof build.sourceClosureSha256 !== "string" || !SHA256_HEX.test(build.sourceClosureSha256)) {
    recordMalformed("record.build");
  }
}

function validateNativeShape(nativeArtifact) {
  closedObject(nativeArtifact, NATIVE_KEYS, "record.nativeArtifact");
  const hashes = [
    "helperExeSha256", "helperDllSha256", "nativeAssetsSha256",
    "buildMetadataSha256", "manifestDigest",
  ];
  if (hashes.some((key) => typeof nativeArtifact[key] !== "string" || !SHA256_HEX.test(nativeArtifact[key]))
    || nativeArtifact.helperExePath !== HELPER_RELATIVE
    || nativeArtifact.journalHost !== JOURNAL_HOST_NAME
    || nativeArtifact.manifestSchema !== 3
    || !positiveInteger(nativeArtifact.manifestFileCount)
    || !boundedText(nativeArtifact.sdk, 128)) {
    recordMalformed("record.nativeArtifact");
  }
}

function compareIdentity(record, identity) {
  const expectedBuild = {
    head: identity.source.head,
    packageVersion: identity.packageVersion,
    sourceClosureSha256: identity.source.sourceClosureSha256,
  };
  for (const key of BUILD_KEYS) {
    if (record.build[key] !== expectedBuild[key]) refuse(`BUILD_${key.toUpperCase()}_MISMATCH`, 3, `record build.${key} does not match the inspected identity`);
  }
  for (const key of NATIVE_KEYS) {
    if (record.nativeArtifact[key] !== identity.nativeArtifact[key]) refuse(`NATIVE_ARTIFACT_${key.toUpperCase()}_MISMATCH`, 3, `record nativeArtifact.${key} does not match the inspected identity`);
  }
}

const BLOCKED_TARGET_NAMES = new Set([
  "explorer", "pi", "piagent", "picodingagent", "apppilot", "terminal",
  "windowsterminal", "cmd", "commandprompt", "powershell", "pwsh", "bash",
  "sh", "zsh", "fish", "shell", "settings", "taskmanager", "taskmgr",
  "registryeditor", "regedit", "systemsettings", "control", "desktop",
]);

function normalizeTargetApp(value) {
  return typeof value === "string" ? value.trim().toLowerCase().replace(/\.exe$/u, "") : "";
}

function blockedTargetApp(normalized) {
  const compact = normalized.replace(/[\s_-]+/gu, "");
  return BLOCKED_TARGET_NAMES.has(normalized) || BLOCKED_TARGET_NAMES.has(compact);
}

function validateTargetShape(target) {
  closedObject(target, ["app", "edition", "disposable", "processId", "processStartUtcTicks", "windowHandle"], "record.target");
  const normalizedApp = normalizeTargetApp(target.app);
  if (!boundedText(target.app, 64) || !normalizedApp || /[\\/]/u.test(target.app)
    || !["packaged", "classic"].includes(target.edition)
    || !nonNegativeInteger(target.processId)
    || typeof target.processStartUtcTicks !== "string" || !DIGIT_STRING.test(target.processStartUtcTicks)
    || typeof target.windowHandle !== "string" || !DIGIT_STRING.test(target.windowHandle)) {
    recordMalformed("record.target");
  }
  return normalizedApp;
}

function validateTargetRules(target, verdict, normalizedApp) {
  if (blockedTargetApp(normalizedApp)) refuse("TARGET_NOT_DISPOSABLE", 3, "record target names a system or self application");
  if (target.disposable !== true) refuse("TARGET_DISPOSABLE_REQUIRED", 3, "record target must be disposable");
  const zeroIdentity = target.processId === 0 || zeroDigits(target.processStartUtcTicks) || zeroDigits(target.windowHandle);
  if (verdict !== "not-run" && zeroIdentity) {
    refuse("TARGET_IDENTITY_INVALID", 3, "record target requires a nonzero identity outside a not-run placeholder");
  }
}

function validateDocumentShape(document) {
  closedObject(document, ["stateBefore", "stateAfter", "emptyOrDirtyApproved", "unsavedAfter"], "record.document");
  if (!["empty", "dirty", "unrecorded"].includes(document.stateBefore)
    || !["contains-value", "empty", "changed", "unrecorded"].includes(document.stateAfter)
    || typeof document.emptyOrDirtyApproved !== "boolean"
    || ![true, false, "unavailable", "unrecorded"].includes(document.unsavedAfter)) {
    recordMalformed("record.document");
  }
}

function validateDocumentApproval(document) {
  if (["empty", "dirty"].includes(document.stateBefore) && document.emptyOrDirtyApproved !== true) {
    refuse("DOCUMENT_APPROVAL_INVALID", 3, "empty or dirty document state requires approval");
  }
}

function validateReceipts(receipts) {
  if (!Array.isArray(receipts) || receipts.length > 64) recordMalformed("record.receipts");
  const ids = new Set();
  for (const receipt of receipts) {
    closedObject(receipt, ["id", "tool", "action", "route", "delivery", "verification", "release", "valueDigestSha256"], "receipt");
    if (!boundedText(receipt.id, 128) || ids.has(receipt.id)
      || !boundedText(receipt.tool, 128) || !boundedText(receipt.action, 512)
      || !["background-uia", "local-semantic", "foreground-takeover", "launch", "other"].includes(receipt.route)
      || !["confirmed", "uncertain", "none"].includes(receipt.delivery)
      || !["verified", "failed", "not-run"].includes(receipt.verification)
      || !["released", "failed", "uncertain", "not-required"].includes(receipt.release)
      || (receipt.valueDigestSha256 !== null && (typeof receipt.valueDigestSha256 !== "string" || !SHA256_HEX.test(receipt.valueDigestSha256)))) {
      recordMalformed("receipt");
    }
    ids.add(receipt.id);
  }
  return ids;
}

function validateClaims(claims) {
  if (!Array.isArray(claims) || claims.length > 32) recordMalformed("record.claims");
  const ids = new Set();
  for (const claim of claims) {
    closedObject(claim, ["id", "statement", "receiptId"], "claim");
    if (!boundedText(claim.id, 128) || ids.has(claim.id)
      || !boundedText(claim.statement, 512, true)
      || !boundedText(claim.receiptId, 128)) {
      recordMalformed("claim");
    }
    ids.add(claim.id);
  }
}

function validateClaimReceipts(claims, receiptIds) {
  for (const claim of claims) {
    if (!receiptIds.has(claim.receiptId)) refuse("CLAIM_RECEIPT_UNRESOLVED", 3, "claim receipt reference does not resolve");
  }
}

function validateIndependentReadbackShape(readback) {
  if (readback === null) return;
  closedObject(readback, ["method", "observedAt", "value", "valueDigestSha256", "matchedReceiptId", "performedBy"], "record.independentReadback");
  if (!validTimestamp(readback.observedAt)
    || !boundedText(readback.value, 2048, true)
    || typeof readback.valueDigestSha256 !== "string" || !SHA256_HEX.test(readback.valueDigestSha256)
    || !boundedText(readback.matchedReceiptId, 128)
    || !boundedText(readback.performedBy, 256)) {
    recordMalformed("record.independentReadback");
  }
}

function validateIndependentReadback(readback, receiptIds) {
  if (readback === null) return;
  if (readback.method !== "windows-uia-independent") refuse("READBACK_METHOD_INVALID", 3, "independent read-back must use the independent Windows UIA method");
  if (!receiptIds.has(readback.matchedReceiptId)) refuse("READBACK_RECEIPT_UNRESOLVED", 3, "independent read-back receipt reference does not resolve");
  if (hashBytes(Buffer.from(readback.value, "utf8")) !== readback.valueDigestSha256) {
    refuse("READBACK_DIGEST_MISMATCH", 3, "independent read-back value and digest do not match");
  }
}

function validateOperatorActivity(activity) {
  closedObject(activity, ["otherApp", "activeDuringAction", "focusPreserved", "evidence"], "record.operatorActivity");
  if (!boundedText(activity.otherApp, 64)
    || (activity.activeDuringAction !== null && typeof activity.activeDuringAction !== "boolean")
    || (activity.focusPreserved !== null && typeof activity.focusPreserved !== "boolean")
    || !boundedText(activity.evidence, 512, true, true)) {
    recordMalformed("record.operatorActivity");
  }
}

function validateStopRetryEvents(events) {
  if (!Array.isArray(events) || events.length > 32) recordMalformed("record.stopRetryEvents");
  for (const event of events) {
    closedObject(event, ["at", "event", "outcome", "cleanup"], "stopRetryEvent");
    if (!validTimestamp(event.at) || !["stop", "retry", "cancel", "reload"].includes(event.event)
      || !["fenced", "released", "refused", "observed", "failed"].includes(event.outcome)
      || !["clean", "pending", "uncertain", "not-required"].includes(event.cleanup)) {
      recordMalformed("stopRetryEvent");
    }
  }
}

function validateCleanup(cleanup) {
  closedObject(cleanup, ["helperProcessesLingering", "reservationReleased", "clean"], "record.cleanup");
  if (!nonNegativeInteger(cleanup.helperProcessesLingering)
    || typeof cleanup.reservationReleased !== "boolean" || typeof cleanup.clean !== "boolean") {
    recordMalformed("record.cleanup");
  }
}

function normalizedReceiptPart(value) {
  return value.trim().toLowerCase().replace(/[^a-z0-9]+/gu, "");
}

function isInputReceipt(receipt) {
  return receipt.tool === "app_pilot_input";
}

function isWriteReceipt(receipt) {
  if (isInputReceipt(receipt)) return true;
  const action = normalizedReceiptPart(receipt.action);
  return /^(?:settext|setvalue|type|chord|write|input|append|insert|replace|clear|invoke|toggle)/u.test(action)
    || (/refus|denied|blocked/u.test(action) && /text|value|type|chord|input|write/u.test(action));
}

function isSelectReceipt(receipt) {
  const tool = normalizedReceiptPart(receipt.tool);
  const action = normalizedReceiptPart(receipt.action);
  return !isWriteReceipt(receipt) && (tool === "apppilotselecttarget" || action === "selecttarget" || action === "selectwindow");
}

function isLaunchReceipt(receipt) {
  const tool = normalizedReceiptPart(receipt.tool);
  const action = normalizedReceiptPart(receipt.action);
  return !isWriteReceipt(receipt) && (tool === "apppilotlaunch" || action === "launch" || action === "launchtarget");
}

function receiptSupportsEvidence(receipt) {
  return receipt.verification === "verified" && receipt.delivery === "confirmed"
    && receipt.release !== "failed" && receipt.release !== "uncertain";
}

function isIndependentEventWitness(receipt) {
  const tool = normalizedReceiptPart(receipt.tool);
  const action = normalizedReceiptPart(receipt.action);
  const text = `${tool} ${action}`;
  return (/independent|witness/u.test(text) && /event|keyboard|physical|key/u.test(text))
    || (tool === "windowsuiaindependent" && /event|keyboard|physical|key/u.test(action));
}

function claimClaimsMutation(claim) {
  const statement = claim.statement;
  const completed = /\b(?:write completed|completed write|write successful|successfully wrote|successfully entered|successfully typed|completed input|mutation (?:completed|successful)|document (?:now )?contains (?:the )?expected value)\b/iu.test(statement);
  const negatedCompletion = /\b(?:not completed|did not complete|not written|did not write|never wrote|not entered|did not enter)\b/iu.test(statement);
  if (completed && !negatedCompletion) return true;
  const positive = /\b(?:wrote|entered|typed|settext|setvalue|changed|mutated|mutation|inserted|replaced|appended|write|input|set|type|chord|contains-value|contains expected value)\b/iu.test(statement);
  const negative = /\b(?:failed|refused|blocked|unsupported|not-run|not run|not delivered|not confirmed|not completed|did not|no write|no mutation|no input|no text|without write|aborted|cancelled|canceled|stopped|interrupted|uncertain)\b/iu.test(statement);
  return positive && !negative;
}

function validateReadbackReceipt(record, receiptsById) {
  const readback = record.independentReadback;
  if (readback === null) return;
  const receipt = receiptsById.get(readback.matchedReceiptId);
  if (!receipt || receipt.valueDigestSha256 !== readback.valueDigestSha256) {
    refuse("READBACK_RECEIPT_MISMATCH", 3, "independent read-back digest does not match its receipt");
  }
}

function validateMutationEvidence(record, receiptsById) {
  const claimedByClaim = record.claims.some(claimClaimsMutation);
  const claimedByDocument = ["contains-value", "changed"].includes(record.document.stateAfter);
  const claimedByReceipt = record.receipts.some((receipt) => isWriteReceipt(receipt)
    && (receipt.delivery === "confirmed" || receipt.verification === "verified" || receipt.release === "released"));
  const claimed = record.verdict === "passed" || claimedByDocument || claimedByClaim || claimedByReceipt;
  if (!claimed) return;
  const readback = record.independentReadback;
  if (readback === null) refuse("MUTATION_READBACK_REQUIRED", 3, "a claimed mutation requires independent read-back evidence");
  const matched = receiptsById.get(readback.matchedReceiptId);
  if (!matched || !isWriteReceipt(matched) || matched.valueDigestSha256 !== readback.valueDigestSha256
    || (record.verdict === "passed" && (matched.delivery !== "confirmed" || matched.verification !== "verified"
      || matched.release === "failed" || matched.release === "uncertain"))) {
    refuse("MUTATION_RECEIPT_INVALID", 3, "a claimed mutation requires a write receipt matching the read-back");
  }
  const mutationClaims = record.claims.filter(claimClaimsMutation);
  if (mutationClaims.length > 0 && !mutationClaims.some((claim) => claim.receiptId === readback.matchedReceiptId)) {
    refuse("MUTATION_RECEIPT_INVALID", 3, "claimed mutation must reference the receipt matched by independent read-back");
  }
}

function selfCertifiedPerformer(value) {
  return /app[_-]?pilot|model|assistant|tool[ -]?output/iu.test(value);
}

function continuingOperatorEvidence(evidence) {
  const normalized = evidence.replace(/\bnever (?:stopped|paused)\b/giu, "");
  const positive = /\b(?:continu(?:e|ed|ing)|typ(?:e|ed|ing)|click(?:ed|ing)?|edit(?:ed|ing)?|drag(?:ged|ging)?|scroll(?:ed|ing)?|work(?:ed|ing)?|activ(?:e|ed|ity)|respond(?:ed|ing)?|reply|replied|keyboard|mouse)\b/iu.test(normalized);
  const negative = /\b(?:stopped|paused|became idle|was idle|stayed idle|remained idle|had to stop|must stop|asked to stay idle|did not (?:continue|type|click|edit|drag|scroll|work|respond|reply)|not (?:continuing|typing|clicking|editing|dragging|scrolling|working|active)|no longer (?:typing|clicking|editing|dragging|scrolling|working|active))\b/iu.test(normalized);
  return positive && !negative;
}

function piOtherApp(value) {
  return ["pi", "piagent", "picodingagent"].includes(normalizedReceiptPart(value));
}

function automaticConfirmation(record) {
  const text = [record.exactPrompt, record.verdictReason, record.operatorActivity.evidence,
    ...record.claims.map((claim) => claim.statement),
    ...record.receipts.map((receipt) => `${receipt.tool} ${receipt.action}`)].join("\n");
  const pattern = /auto(?:mated|matically)?[ -]?approv|autoapprov|scripted[ -]?confirmation|programmed[ -]?confirmation/giu;
  for (const match of text.matchAll(pattern)) {
    const prefix = text.slice(0, match.index ?? 0).slice(-100).toLowerCase();
    if (/(?:^|\b)(?:no|not|without|never|avoid)\b[^.!\n]{0,70}$/u.test(prefix)) continue;
    return true;
  }
  return false;
}

function validateOtherOperatorActivity(record) {
  const activity = record.operatorActivity;
  if (!boundedText(activity.otherApp, 64) || activity.activeDuringAction !== true
    || !boundedText(activity.evidence, 512, true, true) || activity.evidence.trim().length === 0
    || !continuingOperatorEvidence(activity.evidence)) {
    refuse("PASS_OPERATOR_ACTIVITY_INVALID", 3, "passed record requires real continuing operator activity in the other app");
  }
}

function validatePiOperatorActivity(record) {
  const activity = record.operatorActivity;
  if (!piOtherApp(activity.otherApp) || activity.activeDuringAction !== true
    || !/\bpi\b/iu.test(activity.evidence) || !continuingOperatorEvidence(activity.evidence)
    || !/\b(?:respond(?:ed|ing)?|reply|replied|responding|response|typed|clicked|continued|worked|activity)\b/iu.test(activity.evidence)
    || automaticConfirmation(record)) {
    refuse("PASS_OPERATOR_ACTIVITY_INVALID", 3, "operator-in-pi pass requires real, non-scripted Pi activity evidence");
  }
}

function freshRetryEvidence(record, receiptsById) {
  const retryReceipts = record.receipts.filter((receipt) => receiptSupportsEvidence(receipt)
    && /retry/iu.test(`${receipt.tool} ${receipt.action}`)
    && /fresh|approv|token/iu.test(`${receipt.tool} ${receipt.action}`));
  const retryClaims = record.claims.filter((claim) => {
    const receipt = receiptsById.get(claim.receiptId);
    return receipt && receiptSupportsEvidence(receipt)
      && /fresh retry|retry.*(?:approv|token)|(?:approv|token).*retry/iu.test(claim.statement);
  });
  return retryReceipts.length > 0 || retryClaims.length > 0;
}

function validateTrialSpecificEvidence(record, receiptsById) {
  const select = record.receipts.find((receipt) => isSelectReceipt(receipt) && receiptSupportsEvidence(receipt));
  const launch = record.receipts.find((receipt) => isLaunchReceipt(receipt) && receiptSupportsEvidence(receipt));
  if (record.trialKind === "existing-window" && !select) refuse("PASS_TRIAL_RECEIPT_INVALID", 3, "existing-window pass requires select-target evidence");
  if (record.trialKind === "cold-launch" && !launch) refuse("PASS_TRIAL_RECEIPT_INVALID", 3, "cold-launch pass requires launch evidence");
  if (record.trialKind === "launch-handoff" && (!select || !launch)) refuse("PASS_TRIAL_RECEIPT_INVALID", 3, "launch-handoff pass requires launch and select-target evidence");
  if (record.trialKind === "keystroke-specific") {
    const physical = record.receipts.find((receipt) => isWriteReceipt(receipt) && receiptSupportsEvidence(receipt)
      && /^(?:type|chord)/iu.test(receipt.action.trim()));
    const witness = record.receipts.find((receipt) => isIndependentEventWitness(receipt) && receiptSupportsEvidence(receipt));
    if (!physical || !witness) refuse("PASS_KEYBOARD_EVIDENCE_INVALID", 3, "keystroke-specific pass requires physical-keyboard and independent event-witness evidence");
  }
  if (record.trialKind === "stop-retry") {
    const stopped = record.stopRetryEvents.some((event) => ["stop", "cancel"].includes(event.event)
      && ["fenced", "released", "refused", "observed"].includes(event.outcome));
    const retried = record.stopRetryEvents.some((event) => event.event === "retry"
      && ["released", "observed"].includes(event.outcome) && event.cleanup === "clean");
    if (!stopped || !retried || !freshRetryEvidence(record, receiptsById)) {
      refuse("PASS_STOP_RETRY_EVIDENCE_INVALID", 3, "stop-retry pass requires stop, clean retry, and fresh approval/token evidence");
    }
  }
}

function validatePassed(record, receiptsById) {
  if (record.recordKind !== "live-trial" || record.synthetic || record.redacted) {
    refuse("PASS_RECORD_INVALID", 3, "passed record must be a live, non-synthetic, non-redacted trial");
  }
  const target = record.target;
  if (target.processId <= 0 || zeroDigits(target.processStartUtcTicks) || zeroDigits(target.windowHandle)) {
    refuse("TARGET_IDENTITY_INVALID", 3, "passed record requires positive exact target identity");
  }
  const document = record.document;
  if (!["empty", "dirty"].includes(document.stateBefore) || document.emptyOrDirtyApproved !== true
    || document.stateAfter !== "contains-value" || document.unsavedAfter !== true) {
    refuse("PASS_DOCUMENT_INVALID", 3, "passed record requires an approved empty/dirty document with a value and unsaved after-state");
  }
  const readback = record.independentReadback;
  if (readback === null || selfCertifiedPerformer(readback.performedBy)) {
    refuse("PASS_READBACK_INVALID", 3, "passed record requires an independent, non-self-certified UIA read-back");
  }
  for (const receipt of record.receipts) {
    if (receipt.delivery === "uncertain") refuse("PASS_RECEIPT_UNCERTAIN", 3, "passed record contains uncertain delivery");
    if (receipt.release === "failed" || receipt.release === "uncertain") refuse("PASS_RELEASE_INVALID", 3, "passed record contains failed or uncertain release");
    if (isWriteReceipt(receipt) && (receipt.delivery !== "confirmed" || receipt.verification !== "verified"
      || receipt.release !== "released" || /refus|denied|blocked|failed|not-run|uncertain/iu.test(receipt.action))) {
      refuse("PASS_WRITE_RECEIPT_INVALID", 3, "passed record contains a refused, failed, or unverified write receipt");
    }
  }
  const input = record.receipts.find((receipt) => isInputReceipt(receipt)
    && receipt.valueDigestSha256 === readback.valueDigestSha256
    && receipt.delivery === "confirmed" && receipt.verification === "verified" && receipt.release === "released");
  if (!input || readback.matchedReceiptId !== input.id) {
    refuse("PASS_INPUT_RECEIPT_INVALID", 3, "passed record requires the matching confirmed app_pilot_input receipt and read-back");
  }
  if (record.claims.length === 0) refuse("PASS_CLAIM_INVALID", 3, "passed record requires at least one claim");
  for (const claim of record.claims) {
    const receipt = receiptsById.get(claim.receiptId);
    if (!receipt || receipt.verification !== "verified" || receipt.delivery !== "confirmed"
      || receipt.release === "failed" || receipt.release === "uncertain") {
      refuse("PASS_CLAIM_RECEIPT_INVALID", 3, "every passed claim requires a verified confirmed usable receipt");
    }
  }
  validateTrialSpecificEvidence(record, receiptsById);
  if (record.trialKind === "operator-in-pi") validatePiOperatorActivity(record);
  else validateOtherOperatorActivity(record);
  if (record.cleanup.clean !== true || record.cleanup.helperProcessesLingering !== 0 || record.cleanup.reservationReleased !== true
    || record.stopRetryEvents.some((event) => ["pending", "uncertain"].includes(event.cleanup))) {
    refuse("PASS_CLEANUP_INVALID", 3, "passed record requires complete cleanup and no pending or uncertain event cleanup");
  }
}

function validateRecord(record, identity) {
  closedObject(record, RECORD_KEYS, "record");
  if (record.schemaVersion !== 1 || !["live-trial", "synthetic-sample"].includes(record.recordKind)
    || typeof record.synthetic !== "boolean" || typeof record.redacted !== "boolean") {
    recordMalformed("record header");
  }
  if (!boundedText(record.trialId, 96) || !SLUG.test(record.trialId) || !TRIAL_KINDS.has(record.trialKind)
    || !validDate(record.date) || !boundedText(record.exactPrompt, 2048, true)
    || !VERDICTS.has(record.verdict) || !boundedText(record.verdictReason, 512, true)) {
    recordMalformed("record trial fields");
  }

  // Finish every closed-shape/bounds check before semantic refusal rules.
  validateBuildShape(record.build);
  validateNativeShape(record.nativeArtifact);
  const normalizedTargetApp = validateTargetShape(record.target);
  validateDocumentShape(record.document);
  const receiptIds = validateReceipts(record.receipts);
  const receiptsById = new Map(record.receipts.map((receipt) => [receipt.id, receipt]));
  validateClaims(record.claims);
  validateIndependentReadbackShape(record.independentReadback);
  validateOperatorActivity(record.operatorActivity);
  validateStopRetryEvents(record.stopRetryEvents);
  validateCleanup(record.cleanup);

  validateTargetRules(record.target, record.verdict, normalizedTargetApp);
  validateDocumentApproval(record.document);
  compareIdentity(record, identity);
  validateClaimReceipts(record.claims, receiptIds);
  validateIndependentReadback(record.independentReadback, receiptIds);
  validateReadbackReceipt(record, receiptsById);

  const syntheticSampleMarker = record.recordKind === "synthetic-sample" || record.synthetic;
  if ((syntheticSampleMarker || record.redacted) && record.verdict !== "not-run") {
    refuse("SYNTHETIC_RECORD_INVALID", 3, "synthetic or redacted markers require a not-run verdict");
  }
  if (syntheticSampleMarker && (record.recordKind !== "synthetic-sample" || !record.synthetic || !record.redacted)) {
    refuse("SYNTHETIC_RECORD_INVALID", 3, "synthetic samples must be synthetic-sample, synthetic, and redacted");
  }
  if (record.verdict === "passed") validatePassed(record, receiptsById);
  else validateMutationEvidence(record, receiptsById);
  return record;
}

function canonicalValue(value) {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (!isObject(value)) return value;
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonicalValue(value[key])]));
}

function jsonBlock(value) {
  return `\`\`\`json\n${JSON.stringify(canonicalValue(value), null, 2)}\n\`\`\``;
}

function textFence(value) {
  const runs = value.match(/`+/gu) || [];
  const fence = "`".repeat(Math.max(3, ...runs.map((run) => run.length + 1)));
  return `${fence}text\n${value}${value.endsWith("\n") ? "" : "\n"}${fence}`;
}

function inlineText(value) {
  return value.replace(/\r/gu, "\\r").replace(/\n/gu, "\\n").replace(/\u2028/gu, "\\u2028").replace(/\u2029/gu, "\\u2029");
}

function renderRecord(record) {
  const banner = record.synthetic || record.redacted || record.recordKind === "synthetic-sample" ? "**SYNTHETIC SAMPLE — NOT A LIVE PASS**\n\n" : "";
  return `${banner}# AppPilot M2 trial record\n\n## Trial\n\n- Trial ID: ${record.trialId}\n- Kind: ${record.trialKind}\n- Date: ${record.date}\n- Verdict: ${record.verdict}\n- Reason: ${inlineText(record.verdictReason)}\n\n## Build\n\n${jsonBlock(record.build)}\n\n## Native artifact\n\n${jsonBlock(record.nativeArtifact)}\n\n## Target\n\n${jsonBlock(record.target)}\n\n## Document\n\n${jsonBlock(record.document)}\n\n## Exact prompt\n\n${textFence(record.exactPrompt)}\n\n## Receipts\n\n${jsonBlock(record.receipts)}\n\n## Claims\n\n${jsonBlock(record.claims)}\n\n## Independent read-back\n\n${jsonBlock(record.independentReadback)}\n\n## Operator activity\n\n${jsonBlock(record.operatorActivity)}\n\n## Stop/retry events\n\n${jsonBlock(record.stopRetryEvents)}\n\n## Cleanup\n\n${jsonBlock(record.cleanup)}\n`;
}

function parseArguments(argv) {
  const options = { mode: null, recordPath: null, artifact: undefined, consent: false, json: false, help: false };
  const seen = new Set();
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--help" || argument === "-h") {
      if (seen.has("help")) refuse("CLI_USAGE", 2, "help was specified more than once");
      seen.add("help");
      options.help = true;
      continue;
    }
    if (["--dry-run", "--template", "--validate", "--render"].includes(argument)) {
      if (options.mode !== null || seen.has(argument)) refuse("CLI_USAGE", 2, "exactly one mode is required");
      options.mode = argument;
      seen.add(argument);
      if (argument === "--validate" || argument === "--render") {
        const recordPath = argv[index + 1];
        if (!recordPath || recordPath.startsWith("-")) refuse("CLI_USAGE", 2, `${argument} requires a record path`);
        options.recordPath = recordPath;
        index += 1;
      }
      continue;
    }
    if (argument === "--artifact") {
      if (seen.has("artifact")) refuse("CLI_USAGE", 2, "artifact was specified more than once");
      const artifact = argv[index + 1];
      if (!artifact || artifact.startsWith("-") || artifact.length > 4096 || /[\u0000-\u001f\u007f]/u.test(artifact)) refuse("CLI_USAGE", 2, "artifact requires a bounded path");
      options.artifact = artifact;
      seen.add("artifact");
      index += 1;
      continue;
    }
    if (argument === "--consent-disposable") {
      if (seen.has("consent")) refuse("CLI_USAGE", 2, "consent was specified more than once");
      options.consent = true;
      seen.add("consent");
      continue;
    }
    if (argument === "--json") {
      if (seen.has("json")) refuse("CLI_USAGE", 2, "json was specified more than once");
      options.json = true;
      seen.add("json");
      continue;
    }
    refuse("CLI_USAGE", 2, "unknown or malformed arguments");
  }
  if (options.help) {
    if (options.mode !== null) refuse("CLI_USAGE", 2, "help cannot be combined with a mode");
    return options;
  }
  if (options.mode === null) refuse("CLI_USAGE", 2, "a mode is required");
  if ((options.mode === "--dry-run" || options.mode === "--template") && options.recordPath !== null) refuse("CLI_USAGE", 2, "this mode takes no record path");
  return options;
}

async function main() {
  let options;
  try {
    options = parseArguments(process.argv.slice(2));
  } catch (error) {
    if (error instanceof PacketError) throw error;
    refuse("CLI_USAGE", 2, "unknown or malformed arguments");
  }
  if (options.help) {
    process.stdout.write(`${USAGE}\n`);
    return;
  }
  const identity = await preparedIdentity(options.artifact);
  if ((options.mode === "--validate" || options.mode === "--render") && !options.consent) refuse("CONSENT_REQUIRED", 2, "--consent-disposable is required for record validation or rendering");
  if (options.mode === "--dry-run" || options.mode === "--template") {
    printDryRun(options, identity);
    return;
  }
  const record = validateRecord(await readRecord(options.recordPath), identity);
  if (options.mode === "--validate") {
    if (options.json) printJson({ valid: true, trialId: record.trialId, verdict: record.verdict, preparedIdentity: identity });
    else process.stdout.write(`M2_TRIAL_PACKET_VALID: ${record.trialId} (${record.verdict})\n`);
    return;
  }
  process.stdout.write(renderRecord(record));
}

try {
  await main();
} catch (error) {
  if (error instanceof PacketError) {
    const message = error.message.replace(/[\u0000-\u001f\u007f]/gu, " ").slice(0, 240);
    process.stderr.write(`M2_TRIAL_PACKET_${error.code}: ${message}\n`);
    process.exitCode = error.status;
  } else {
    process.stderr.write("M2_TRIAL_PACKET_INTERNAL: inspection failed without exposing record contents\n");
    process.exitCode = 4;
  }
}
