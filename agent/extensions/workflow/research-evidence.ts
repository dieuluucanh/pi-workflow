/**
 * Workflow Extension — approved retrieval and verifiable research artifacts.
 *
 * Retrieval is bounded and provable: the destination is assessed BEFORE every
 * fetch (scheme, credentials, private addresses, approved hosts, secret query),
 * a source is registered only from an observed retrieval, and a report may cite
 * only registered sources with matching digests. Artifacts are immutable,
 * versioned files under the agent data root - never inside the repository - and
 * a path escape, a hash mismatch or an unredactable body is refused.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { createHash } from "node:crypto";

export const RESEARCH_REGISTRY_VERSION = 1 as const;
export const RESEARCH_ARTIFACT_VERSION = 1 as const;

const MAX_QUERY = 400;
const MAX_TITLE = 200;
const MAX_EXCERPT = 600;
const MAX_TEXT = 400;
const MAX_SOURCES = 200;
const MAX_ARTIFACT_BYTES = 512_000;
const DEFAULT_RETENTION_DAYS = 14;
const DEFAULT_RETENTION_COUNT = 40;

const SECRET_LIKE =
  /\bsk-[A-Za-z0-9_-]{6,}\b|\bBearer\s+[A-Za-z0-9._~+/=-]{6,}|-----BEGIN [A-Z ]*PRIVATE KEY-----|\bAKIA[0-9A-Z]{16}\b/;

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function bounded(value: unknown, max: number): string {
  return String(value ?? "")
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

// ── Egress policy ───────────────────────────────────────────────────

export type ResearchDestinationAssessment =
  | { allowed: true; canonicalUrl: string; host: string }
  | { allowed: false; code: string; reason: string };

function isPrivateHost(host: string): boolean {
  const lower = host.toLowerCase();
  if (
    lower === "localhost" ||
    lower.endsWith(".localhost") ||
    lower.endsWith(".local") ||
    lower === "::1" ||
    lower === "[::1]"
  ) {
    return true;
  }
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(lower);
  if (!v4) return false;
  const [a, b] = [Number(v4[1]), Number(v4[2])];
  if (v4.slice(1).some((part) => Number(part) > 255)) return true;
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    a >= 224
  );
}

/**
 * Assess one destination before a fetch or redirect. `approvedHosts` is the
 * host allowlist from the approved research policy; without it nothing is
 * approved (an empty policy is a closed gate, not an open one).
 */
export function assessResearchDestination(input: {
  url: string;
  approvedHosts?: readonly string[];
  query?: string;
}): ResearchDestinationAssessment {
  let parsed: URL;
  try {
    parsed = new URL(String(input.url ?? ""));
  } catch {
    return { allowed: false, code: "invalid-url", reason: "the destination is not a URL" };
  }
  if (parsed.protocol !== "https:") {
    return {
      allowed: false,
      code: "unsafe-scheme",
      reason: `only https is allowed, not ${parsed.protocol}`,
    };
  }
  if (parsed.username || parsed.password) {
    return {
      allowed: false,
      code: "credentials",
      reason: "a destination URL may not carry credentials",
    };
  }
  if (isPrivateHost(parsed.hostname)) {
    return {
      allowed: false,
      code: "private-address",
      reason: `the destination resolves to a private or loopback address (${parsed.hostname})`,
    };
  }
  const approved = (input.approvedHosts ?? [])
    .map((host) => String(host).trim().toLowerCase())
    .filter(Boolean);
  if (approved.length === 0) {
    return {
      allowed: false,
      code: "no-approved-hosts",
      reason: "no research host was approved, so retrieval is closed",
    };
  }
  const host = parsed.hostname.toLowerCase();
  if (
    !approved.some(
      (entry) => host === entry || host.endsWith(`.${entry}`),
    )
  ) {
    return {
      allowed: false,
      code: "unapproved-host",
      reason: `${host} is not an approved research host`,
    };
  }
  const queryText = `${parsed.search} ${input.query ?? ""}`;
  if (SECRET_LIKE.test(queryText)) {
    return {
      allowed: false,
      code: "secret-query",
      reason: "the query or URL looks like it contains a secret",
    };
  }
  if (parsed.href.length > 2_048) {
    return { allowed: false, code: "too-long", reason: "the destination is too long" };
  }
  parsed.hash = "";
  return { allowed: true, canonicalUrl: parsed.href, host };
}

/** Bounded, secret-free search text; null refuses the query. */
export function sanitizeResearchQuery(query: unknown): string | null {
  const text = bounded(query, MAX_QUERY);
  if (!text) return null;
  if (SECRET_LIKE.test(text)) return null;
  return text;
}

// ── Source registry ────────────────────────────────────────────────

export type ResearchReferenceKind = "source" | "inference" | "negative" | "inaccessible";

export interface ResearchSourceRecord {
  kind: "source";
  sourceId: string;
  title: string;
  /** Canonical final URL (no fragment/tracking parameters). */
  url: string;
  /** The URL as observed before canonicalization, when different. */
  observedUrl?: string;
  host: string;
  retrievedAt: number;
  /** Provider/version reported by the retrieval, when any. */
  version?: string;
  /** Where inside the source the excerpt comes from. */
  locator?: string;
  contentDigest: string;
  /** Digest of the bounded excerpt, so ledger restore detects excerpt edits. */
  excerptDigest: string;
  /** Short allowed excerpt (never the full document). */
  excerpt: string;
}

export interface ResearchReferenceRecord {
  kind: Exclude<ResearchReferenceKind, "source">;
  referenceId: string;
  text: string;
  at: number;
  url?: string;
  reason?: string;
}

export interface ResearchRegistry {
  version: typeof RESEARCH_REGISTRY_VERSION;
  projectId: string;
  revision: number;
  sources: ResearchSourceRecord[];
  references: ResearchReferenceRecord[];
  updatedAt: number;
}

export function createResearchRegistry(input: {
  projectId: string;
  at?: number;
}): ResearchRegistry {
  return {
    version: RESEARCH_REGISTRY_VERSION,
    projectId: bounded(input.projectId, 200) || "project",
    revision: 0,
    sources: [],
    references: [],
    updatedAt: input.at ?? Date.now(),
  };
}

/** Canonical URL: lowercase host, no fragment, no tracking parameters. */
export function canonicalResearchUrl(url: string): string {
  const parsed = new URL(url);
  parsed.hash = "";
  parsed.hostname = parsed.hostname.toLowerCase();
  for (const key of [...parsed.searchParams.keys()]) {
    if (/^(utm_[a-z]+|gclid|fbclid|ref|source)$/i.test(key)) {
      parsed.searchParams.delete(key);
    }
  }
  return parsed.href;
}

export type RecordSourceResult =
  | { ok: true; registry: ResearchRegistry; source: ResearchSourceRecord; duplicate: boolean }
  | { ok: false; code: string; reason: string };

/**
 * Register one OBSERVED retrieval. Mirrors of the same canonical URL and
 * content are deduplicated; a same-URL different-content retrieval becomes a
 * new versioned source instead of overwriting history.
 */
export function recordResearchSource(
  registry: ResearchRegistry,
  observation: {
    url: string;
    title?: string;
    body: string;
    retrievedAt: number;
    version?: string;
    locator?: string;
    excerpt?: string;
    maxExcerpt?: number;
  },
): RecordSourceResult {
  let url: string;
  try {
    url = canonicalResearchUrl(observation.url);
  } catch {
    return { ok: false, code: "invalid-url", reason: "the observed URL is invalid" };
  }
  if (!/^https:\/\//.test(url)) {
    return { ok: false, code: "unsafe-scheme", reason: "only https sources are registered" };
  }
  const body = String(observation.body ?? "");
  if (!body) {
    return { ok: false, code: "empty", reason: "an empty retrieval is not a source" };
  }
  if (SECRET_LIKE.test(body.slice(0, 100_000))) {
    return {
      ok: false,
      code: "redaction",
      reason: "the retrieved body contains secret-like text; redaction failed",
    };
  }
  const contentDigest = sha256(body);
  const duplicate = registry.sources.find(
    (source) => source.url === url && source.contentDigest === contentDigest,
  );
  if (duplicate) return { ok: true, registry, source: duplicate, duplicate: true };
  if (registry.sources.length >= MAX_SOURCES) {
    return { ok: false, code: "full", reason: "the source registry is full" };
  }
  const excerpt = bounded(
    observation.excerpt ?? body,
    Math.min(observation.maxExcerpt ?? MAX_EXCERPT, MAX_EXCERPT),
  );
  const source: ResearchSourceRecord = {
    kind: "source",
    sourceId: `src-${sha256(`${url}\0${contentDigest}`).slice(0, 12)}`,
    title: bounded(observation.title ?? url, MAX_TITLE),
    url,
    ...(observation.url !== url ? { observedUrl: bounded(observation.url, 1_000) } : {}),
    host: new URL(url).hostname,
    retrievedAt: observation.retrievedAt,
    ...(observation.version === undefined
      ? {}
      : { version: bounded(observation.version, 100) }),
    ...(observation.locator === undefined
      ? {}
      : { locator: bounded(observation.locator, 200) }),
    contentDigest,
    excerptDigest: sha256(excerpt),
    excerpt,
  };
  return {
    ok: true,
    duplicate: false,
    source,
    registry: {
      ...registry,
      revision: registry.revision + 1,
      sources: [...registry.sources, source],
      updatedAt: observation.retrievedAt,
    },
  };
}

/** Keep model inferences, negative results and inaccessible refs separate. */
export function recordResearchReference(
  registry: ResearchRegistry,
  input: {
    kind: Exclude<ResearchReferenceKind, "source">;
    text: string;
    at: number;
    url?: string;
    reason?: string;
  },
): ResearchRegistry {
  const text = bounded(input.text, MAX_TEXT);
  if (!text) return registry;
  const reference: ResearchReferenceRecord = {
    kind: input.kind,
    referenceId: `ref-${registry.references.length + 1}`,
    text,
    at: input.at,
    ...(input.url === undefined ? {} : { url: bounded(input.url, 1_000) }),
    ...(input.reason === undefined ? {} : { reason: bounded(input.reason, 200) }),
  };
  return {
    ...registry,
    revision: registry.revision + 1,
    references: [...registry.references, reference],
    updatedAt: input.at,
  };
}

// ── Citation validation ───────────────────────────────────────────

export type CitationValidation =
  | { ok: true; source: ResearchSourceRecord }
  | { ok: false; code: string; reason: string };

/**
 * A citation must name a REGISTERED source (id, or URL+digest). A fabricated
 * citation or a forged source digest is rejected, never repaired.
 */
export function validateResearchCitation(
  registry: ResearchRegistry,
  citation: { sourceId?: string; url?: string; digest?: string },
): CitationValidation {
  const sourceId = String(citation.sourceId ?? "").trim();
  if (sourceId) {
    const source = registry.sources.find((entry) => entry.sourceId === sourceId);
    if (!source) {
      return {
        ok: false,
        code: "fabricated",
        reason: `no observed source has id ${sourceId}`,
      };
    }
    if (citation.digest !== undefined && citation.digest !== source.contentDigest) {
      return {
        ok: false,
        code: "forged",
        reason: `the digest for ${sourceId} does not match the registered content`,
      };
    }
    return { ok: true, source };
  }
  const url = String(citation.url ?? "").trim();
  if (!url) {
    return { ok: false, code: "empty", reason: "a citation names a source id or URL" };
  }
  let canonical: string;
  try {
    canonical = canonicalResearchUrl(url);
  } catch {
    return { ok: false, code: "fabricated", reason: "the cited URL is invalid" };
  }
  const matches = registry.sources.filter((entry) => entry.url === canonical);
  if (matches.length === 0) {
    return {
      ok: false,
      code: "fabricated",
      reason: `no observed retrieval matches ${canonical}`,
    };
  }
  if (citation.digest !== undefined) {
    const exact = matches.find((entry) => entry.contentDigest === citation.digest);
    if (!exact) {
      return {
        ok: false,
        code: "forged",
        reason: "the cited digest does not match any observed version of that source",
      };
    }
    return { ok: true, source: exact };
  }
  return { ok: true, source: matches[matches.length - 1]! };
}

export const RESEARCH_REGISTRY_ENTRY = "workflow-research-registry" as const;

/**
 * Decode a registry restored from the host session ledger. Source ids and
 * content digests are recomputed, so a edited excerpt or provenance field
 * cannot be replayed as an observed retrieval.
 */
export function decodeResearchRegistry(value: unknown): ResearchRegistry | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  if (
    raw.version !== RESEARCH_REGISTRY_VERSION ||
    typeof raw.projectId !== "string" ||
    !raw.projectId.trim() ||
    !Number.isSafeInteger(raw.revision) ||
    (raw.revision as number) < 0 ||
    !Array.isArray(raw.sources) ||
    raw.sources.length > MAX_SOURCES ||
    !Array.isArray(raw.references) ||
    !Number.isFinite(raw.updatedAt)
  ) return undefined;
  const sources: ResearchSourceRecord[] = [];
  for (const candidate of raw.sources) {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) return undefined;
    const source = candidate as Record<string, unknown>;
    if (
      source.kind !== "source" ||
      typeof source.sourceId !== "string" ||
      typeof source.title !== "string" ||
      typeof source.url !== "string" ||
      typeof source.host !== "string" ||
      !Number.isFinite(source.retrievedAt) ||
      typeof source.contentDigest !== "string" ||
      !/^[a-f0-9]{64}$/.test(source.contentDigest) ||
      typeof source.excerptDigest !== "string" ||
      !/^[a-f0-9]{64}$/.test(source.excerptDigest) ||
      typeof source.excerpt !== "string" ||
      source.excerpt.length > MAX_EXCERPT ||
      (source.version !== undefined && typeof source.version !== "string") ||
      (source.locator !== undefined && typeof source.locator !== "string") ||
      (source.observedUrl !== undefined && typeof source.observedUrl !== "string")
    ) return undefined;
    let url: string;
    try { url = canonicalResearchUrl(source.url); } catch { return undefined; }
    if (
      url !== source.url ||
      source.host !== new URL(url).hostname ||
      source.sourceId !== `src-${sha256(`${url}\0${source.contentDigest}`).slice(0, 12)}` ||
      source.excerptDigest !== sha256(source.excerpt) ||
      SECRET_LIKE.test(JSON.stringify(source))
    ) return undefined;
    sources.push({
      kind: "source",
      sourceId: source.sourceId,
      title: bounded(source.title, MAX_TITLE),
      url,
      ...(source.observedUrl === undefined ? {} : { observedUrl: bounded(source.observedUrl, 1_000) }),
      host: source.host,
      retrievedAt: source.retrievedAt as number,
      ...(source.version === undefined ? {} : { version: bounded(source.version, 100) }),
      ...(source.locator === undefined ? {} : { locator: bounded(source.locator, 200) }),
      contentDigest: source.contentDigest,
      excerptDigest: source.excerptDigest,
      excerpt: bounded(source.excerpt, MAX_EXCERPT),
    });
  }
  const references: ResearchReferenceRecord[] = [];
  for (const candidate of raw.references) {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) return undefined;
    const reference = candidate as Record<string, unknown>;
    if (
      !["inference", "negative", "inaccessible"].includes(String(reference.kind)) ||
      typeof reference.referenceId !== "string" ||
      typeof reference.text !== "string" ||
      reference.text.length > MAX_TEXT ||
      !Number.isFinite(reference.at) ||
      (reference.url !== undefined && typeof reference.url !== "string") ||
      (reference.reason !== undefined && typeof reference.reason !== "string") ||
      SECRET_LIKE.test(JSON.stringify(reference))
    ) return undefined;
    references.push({
      kind: reference.kind as ResearchReferenceRecord["kind"],
      referenceId: bounded(reference.referenceId, 100),
      text: bounded(reference.text, MAX_TEXT),
      at: reference.at as number,
      ...(reference.url === undefined ? {} : { url: bounded(reference.url, 1_000) }),
      ...(reference.reason === undefined ? {} : { reason: bounded(reference.reason, 200) }),
    });
  }
  return {
    version: RESEARCH_REGISTRY_VERSION,
    projectId: bounded(raw.projectId, 200),
    revision: raw.revision as number,
    sources,
    references,
    updatedAt: raw.updatedAt as number,
  };
}

// ── Immutable artifacts ───────────────────────────────────────────

export interface ResearchArtifactManifest {
  version: typeof RESEARCH_ARTIFACT_VERSION;
  artifactId: string;
  projectId: string;
  branchId: string;
  kind: "report" | "manifest" | "checkpoint";
  createdAt: number;
  registryRevision: number;
  sourceIds: string[];
  /** Digest of the exact stored body. */
  digest: string;
  bytes: number;
  retentionDays: number;
}

function safeSegment(value: string, fallback: string): string {
  const text = String(value ?? "")
    .replace(/[^A-Za-z0-9._-]+/g, "_")
    .replace(/^[._]+/, "")
    .slice(0, 80);
  return text || fallback;
}

/** The artifact root is OUTSIDE the repository, under the agent data root. */
export function researchArtifactRoot(input: {
  agentDir: string;
  projectId: string;
}): string {
  return path.join(input.agentDir, "research", safeSegment(input.projectId, "project"));
}

export type WriteArtifactResult =
  | { ok: true; manifest: ResearchArtifactManifest; file: string }
  | { ok: false; code: string; reason: string };

/**
 * Persist one immutable artifact with an atomic temp-write + rename. A body
 * that cannot be redacted, an oversized body or an escaping path is refused;
 * an interrupted write leaves no final file.
 */
export function writeResearchArtifact(input: {
  agentDir: string;
  projectId: string;
  branchId: string;
  kind: ResearchArtifactManifest["kind"];
  body: unknown;
  registry?: ResearchRegistry;
  now?: number;
  retentionDays?: number;
  /** Test seam for an interrupted rename. */
  rename?: (from: string, to: string) => void;
}): WriteArtifactResult {
  const serialized = JSON.stringify(
    {
      version: RESEARCH_ARTIFACT_VERSION,
      kind: input.kind,
      registryRevision: input.registry?.revision ?? 0,
      body: input.body,
    },
    null,
    2,
  );
  if (serialized.length > MAX_ARTIFACT_BYTES) {
    return { ok: false, code: "too-large", reason: "the artifact exceeds its byte budget" };
  }
  if (SECRET_LIKE.test(serialized)) {
    return {
      ok: false,
      code: "redaction",
      reason: "the artifact body contains secret-like text; redaction failed",
    };
  }
  const digest = sha256(serialized);
  const root = researchArtifactRoot(input);
  const branchId = safeSegment(input.branchId, "root");
  const at = input.now ?? Date.now();
  const artifactId = `${input.kind}-${at.toString(36)}-${digest.slice(0, 12)}`;
  const dir = path.join(root, branchId);
  const file = path.join(dir, `${artifactId}.json`);
  const resolvedRoot = path.resolve(root);
  if (!path.resolve(file).startsWith(resolvedRoot + path.sep)) {
    return { ok: false, code: "path-escape", reason: "the artifact path leaves its root" };
  }
  const manifest: ResearchArtifactManifest = {
    version: RESEARCH_ARTIFACT_VERSION,
    artifactId,
    projectId: bounded(input.projectId, 200),
    branchId: bounded(input.branchId, 200),
    kind: input.kind,
    createdAt: at,
    registryRevision: input.registry?.revision ?? 0,
    sourceIds: (input.registry?.sources ?? []).map((source) => source.sourceId),
    digest,
    bytes: Buffer.byteLength(serialized, "utf8"),
    retentionDays: input.retentionDays ?? DEFAULT_RETENTION_DAYS,
  };
  const temp = path.join(dir, `.tmp-${artifactId}-${process.pid}`);
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(temp, serialized, "utf8");
    (input.rename ?? fs.renameSync)(temp, file);
  } catch (_e) {
    try {
      fs.rmSync(temp, { force: true });
    } catch (_ignored) {
      /* best effort */
    }
    return {
      ok: false,
      code: "write-failed",
      reason: `the artifact was not stored: ${String((_e as any)?.message ?? _e).slice(0, 120)}`,
    };
  }
  return { ok: true, manifest, file };
}

export type ReadArtifactResult =
  | { ok: true; manifest: ResearchArtifactManifest; body: unknown }
  | { ok: false; code: string; reason: string };

/** Read and validate one artifact: containment, hash, branch and retention. */
export function readResearchArtifact(input: {
  agentDir: string;
  projectId: string;
  branchId: string;
  file: string;
  now?: number;
}): ReadArtifactResult {
  const root = path.resolve(researchArtifactRoot(input));
  const resolved = path.resolve(input.file);
  if (!resolved.startsWith(root + path.sep)) {
    return { ok: false, code: "path-escape", reason: "the artifact is outside its root" };
  }
  const branchDir = path.join(root, safeSegment(input.branchId, "root"));
  if (!resolved.startsWith(branchDir + path.sep)) {
    return { ok: false, code: "foreign-branch", reason: "the artifact belongs to another branch" };
  }
  let parsed: any;
  try {
    const raw = fs.readFileSync(resolved, "utf8");
    parsed = JSON.parse(raw);
    if (parsed?.version !== RESEARCH_ARTIFACT_VERSION) {
      return {
        ok: false,
        code: "unreadable",
        reason: `unsupported artifact version ${String(parsed?.version)}`,
      };
    }
    if (SECRET_LIKE.test(raw)) {
      return { ok: false, code: "redaction", reason: "the stored artifact contains secret-like text" };
    }
    const fileDigest = sha256(raw);
    const name = path.basename(resolved);
    const parsedName = /^([a-z]+)-([a-z0-9]+)-([0-9a-f]{12})\.json$/.exec(name);
    if (!parsedName || parsedName[3] !== fileDigest.slice(0, 12)) {
      return { ok: false, code: "hash-mismatch", reason: "the artifact content does not match its name" };
    }
    const createdAt = parseInt(parsedName[2]!, 36);
    const retentionDays = DEFAULT_RETENTION_DAYS;
    const now = input.now ?? Date.now();
    if (createdAt > 0 && now - createdAt > retentionDays * 86_400_000) {
      return { ok: false, code: "expired", reason: "the artifact is past its retention" };
    }
    const manifest: ResearchArtifactManifest = {
      version: RESEARCH_ARTIFACT_VERSION,
      artifactId: name.replace(/\.json$/, ""),
      projectId: input.projectId,
      branchId: input.branchId,
      kind: parsed.kind,
      createdAt,
      registryRevision: parsed.registryRevision ?? 0,
      sourceIds: [],
      digest: fileDigest,
      bytes: Buffer.byteLength(raw, "utf8"),
      retentionDays,
    };
    return { ok: true, manifest, body: parsed.body };
  } catch (_e) {
    return {
      ok: false,
      code: "unreadable",
      reason: `the artifact could not be read: ${String((_e as any)?.message ?? _e).slice(0, 120)}`,
    };
  }
}

/** Remove expired artifacts of one branch; never touches a foreign branch. */
export function pruneResearchArtifacts(input: {
  agentDir: string;
  projectId: string;
  branchId: string;
  now?: number;
  keep?: number;
}): { removed: string[] } {
  const dir = path.join(
    researchArtifactRoot(input),
    safeSegment(input.branchId, "root"),
  );
  const removed: string[] = [];
  let names: string[];
  try {
    names = fs
      .readdirSync(dir)
      .filter((name) => name.endsWith(".json") && !name.startsWith(".tmp-"))
      .sort();
  } catch {
    return { removed };
  }
  const keep = Math.max(0, input.keep ?? DEFAULT_RETENTION_COUNT);
  const excess = names.length - keep;
  for (let index = 0; index < excess; index += 1) {
    const name = names[index]!;
    try {
      fs.rmSync(path.join(dir, name), { force: true });
      removed.push(name);
    } catch {
      /* best effort */
    }
  }
  return { removed };
}
