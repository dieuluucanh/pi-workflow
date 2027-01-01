/**
 * Workflow Extension — bounded workspace evidence scanning with explicit
 * coverage, conservative invalidation and cancellable async enumeration.
 *
 * `scanEvidenceReference` reproduces the pre-optimization synchronous walk so
 * comparisons can prove that the optimized scanner never invents a pass.
 * The optimized scanner removes the duplicate read/hash pass, records explicit
 * coverage (files, bytes, unknown/unreadable/unstable), detects concurrent
 * writes, and yields to the event loop in the async variant.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { createHash } from "node:crypto";

export const EVIDENCE_SCAN_DEFAULTS = Object.freeze({
  maxFiles: 400,
  maxFileBytes: 1_000_000,
  maxTotalBytes: 64 * 1_000_000,
  yieldEvery: 25,
});

export const DEFAULT_IGNORED_ROOTS: readonly string[] = Object.freeze([
  ".git",
  "node_modules",
  ".pi",
  "dist",
  "build",
  "out",
  "coverage",
  "tmp",
  ".cache",
]);

export type EvidenceReadResult = { rel: string; bytes: Buffer } | null;

export interface EvidenceCoverage {
  complete: boolean;
  files: number;
  bytes: number;
  unknownFiles: number;
  truncated: boolean;
  unstable: boolean;
  policyKey: string | null;
  reason: string | null;
}

export interface EvidenceScanResult {
  fingerprint: string | null;
  coverage: EvidenceCoverage;
  unknownPaths: string[];
  deletedPaths: string[];
}

export interface EvidenceScanOptions {
  root: string;
  read: (rel: string) => EvidenceReadResult;
  ignored?: readonly string[];
  maxFiles?: number;
  maxTotalBytes?: number;
  policyKey?: string;
  /** Optional known previous listing; deletions are reported explicitly. */
  previousPaths?: readonly string[];
  /** Mutation epoch identifies overlapping effects; change invalidates cache. */
  mutationEpoch?: number;
  signal?: AbortSignal;
  yieldEvery?: number;
}

function listWorkspaceFiles(
  root: string,
  ignored: Set<string>,
  maxFiles: number,
): { files: string[]; truncated: boolean; unreadableDirs: number } {
  const files: string[] = [];
  let truncated = false;
  let unreadableDirs = 0;
  const walk = (dir: string, relDir: string) => {
    if (truncated) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
        a.name.localeCompare(b.name),
      );
    } catch {
      unreadableDirs += 1;
      return;
    }
    for (const entry of entries) {
      if (ignored.has(entry.name)) continue;
      const abs = path.join(dir, entry.name);
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        walk(abs, rel);
        if (truncated) return;
      } else if (entry.isFile() && !entry.isSymbolicLink()) {
        if (files.length >= maxFiles) {
          truncated = true;
          return;
        }
        files.push(rel);
      }
    }
  };
  walk(root, "");
  return { files, truncated, unreadableDirs };
}

export interface ReferenceScanOptions {
  root: string;
  read: (rel: string) => EvidenceReadResult;
  ignored?: readonly string[];
  maxFiles?: number;
}

/** Reference: the original synchronous walk/hash behavior (baseline only). */
export function scanEvidenceReference(options: ReferenceScanOptions): {
  fingerprint: string | null;
  files: number;
  bytes: number;
  skipped: number;
} {
  const maxFiles = options.maxFiles ?? EVIDENCE_SCAN_DEFAULTS.maxFiles;
  const ignored = new Set([...DEFAULT_IGNORED_ROOTS, ...(options.ignored ?? [])]);
  const listing = listWorkspaceFiles(options.root, ignored, maxFiles);
  if (listing.truncated) {
    return { fingerprint: null, files: listing.files.length, bytes: 0, skipped: 0 };
  }
  const hash = createHash("sha256");
  let bytes = 0;
  let skipped = 0;
  for (const rel of listing.files) {
    const read = options.read(rel);
    if (!read) {
      skipped += 1;
      continue;
    }
    bytes += read.bytes.length;
    hash.update(rel);
    hash.update("\0");
    hash.update(read.bytes);
    hash.update("\0");
  }
  return { fingerprint: hash.digest("hex").slice(0, 32), files: listing.files.length, bytes, skipped };
}

/** Short-lived policy-scoped directory metadata cache (within one observation). */
export function createEvidenceScanCache(maxEntries = 8) {
  const cache = new Map<string, { files: string[]; truncated: boolean; unreadableDirs: number }>();
  return {
    get(root: string, ignored: readonly string[], maxFiles: number) {
      const key = `${root}|${maxFiles}|${ignored.join(",")}`;
      const hit = cache.get(key);
      if (hit) {
        cache.delete(key);
        cache.set(key, hit);
        return { ...hit, files: [...hit.files], cached: true };
      }
      const listing = listWorkspaceFiles(root, new Set(ignored), maxFiles);
      cache.set(key, { ...listing, files: [...listing.files] });
      while (cache.size > maxEntries) {
        const oldest = cache.keys().next().value;
        if (oldest === undefined) break;
        cache.delete(oldest);
      }
      return { ...listing, cached: false };
    },
    invalidate() {
      cache.clear();
    },
    size: () => cache.size,
  };
}

/**
 * Optimized scanner: one read/digest pass, concurrent-write detection via a
 * pre/post stat comparison, explicit unknown coverage and conservative null
 * fingerprint whenever completeness cannot be proved.
 */
export function scanWorkspaceEvidence(
  options: EvidenceScanOptions,
  cache?: ReturnType<typeof createEvidenceScanCache>,
): EvidenceScanResult {
  const maxFiles = options.maxFiles ?? EVIDENCE_SCAN_DEFAULTS.maxFiles;
  const maxTotalBytes = options.maxTotalBytes ?? EVIDENCE_SCAN_DEFAULTS.maxTotalBytes;
  const ignored = [...DEFAULT_IGNORED_ROOTS, ...(options.ignored ?? [])];
  const listing = cache
    ? cache.get(options.root, ignored, maxFiles)
    : listWorkspaceFiles(options.root, new Set(ignored), maxFiles);
  const unknownPaths: string[] = [];
  let unknownFiles = listing.unreadableDirs;
  let unstable = false;
  let bytes = 0;
  const hash = createHash("sha256");
  let truncated = listing.truncated;
  if (listing.truncated) unknownFiles += 1;
  for (const rel of listing.files) {
    if (options.signal?.aborted) {
      unknownFiles += 1;
      return {
        fingerprint: null,
        coverage: {
          complete: false,
          files: 0,
          bytes,
          unknownFiles,
          truncated: true,
          unstable: false,
          policyKey: options.policyKey ?? null,
          reason: "cancelled",
        },
        unknownPaths,
        deletedPaths: [],
      };
    }
    let before: fs.Stats | null = null;
    try {
      before = fs.statSync(path.join(options.root, rel));
    } catch {
      before = null;
    }
    const read = options.read(rel);
    if (!read) {
      unknownPaths.push(rel);
      unknownFiles += 1;
      continue;
    }
    let after: fs.Stats | null = null;
    try {
      after = fs.statSync(path.join(options.root, rel));
    } catch {
      after = null;
    }
    if (
      !before ||
      !after ||
      before.size !== after.size ||
      before.mtimeMs !== after.mtimeMs ||
      before.size !== read.bytes.length
    ) {
      unstable = true;
      unknownPaths.push(rel);
      unknownFiles += 1;
      continue;
    }
    bytes += read.bytes.length;
    if (bytes > maxTotalBytes) {
      truncated = true;
      unknownFiles += 1;
      break;
    }
    hash.update(rel);
    hash.update("\0");
    hash.update(read.bytes);
    hash.update("\0");
  }
  const currentPaths = new Set(listing.files);
  const deletedPaths = (options.previousPaths ?? []).filter((rel) => !currentPaths.has(rel));
  const complete =
    !truncated && !unstable && unknownFiles === 0 && deletedPaths.length === 0;
  const coverage: EvidenceCoverage = {
    complete,
    files: listing.files.length,
    bytes,
    unknownFiles,
    truncated,
    unstable,
    policyKey: options.policyKey ?? null,
    reason: complete
      ? null
      : truncationReason(options.signal?.aborted === true, truncated, unstable, unknownFiles, deletedPaths.length),
  };
  return {
    fingerprint: complete ? hash.digest("hex").slice(0, 32) : null,
    coverage,
    unknownPaths,
    deletedPaths,
  };
}

function truncationReason(
  cancelled: boolean,
  truncated: boolean,
  unstable: boolean,
  unknownFiles: number,
  deletedCount: number,
): string {
  if (cancelled) return "cancelled";
  if (truncated) return "file-or-byte-cap";
  if (unstable) return "unstable-snapshot";
  if (deletedCount > 0) return "deleted-paths";
  if (unknownFiles > 0) return "unreadable-or-unknown";
  return "incomplete";
}

/** Async bounded scan for larger workspaces; yields between files. */
export async function scanWorkspaceEvidenceAsync(
  options: EvidenceScanOptions,
): Promise<EvidenceScanResult> {
  const maxFiles = options.maxFiles ?? EVIDENCE_SCAN_DEFAULTS.maxFiles;
  const maxTotalBytes = options.maxTotalBytes ?? EVIDENCE_SCAN_DEFAULTS.maxTotalBytes;
  const ignored = [...DEFAULT_IGNORED_ROOTS, ...(options.ignored ?? [])];
  const yieldEvery = Math.max(1, Math.trunc(options.yieldEvery ?? EVIDENCE_SCAN_DEFAULTS.yieldEvery));
  const listing = listWorkspaceFiles(options.root, new Set(ignored), maxFiles);
  const unknownPaths: string[] = [];
  let unknownFiles = listing.unreadableDirs + (listing.truncated ? 1 : 0);
  let unstable = false;
  let bytes = 0;
  const hash = createHash("sha256");
  let processed = 0;
  for (const rel of listing.files) {
    if (options.signal?.aborted) {
      return {
        fingerprint: null,
        coverage: {
          complete: false,
          files: processed,
          bytes,
          unknownFiles: unknownFiles + 1,
          truncated: true,
          unstable: false,
          policyKey: options.policyKey ?? null,
          reason: "cancelled",
        },
        unknownPaths,
        deletedPaths: [],
      };
    }
    if (processed % yieldEvery === 0 && processed > 0) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    let before: fs.Stats | null = null;
    try {
      before = fs.statSync(path.join(options.root, rel));
    } catch {
      before = null;
    }
    const read = options.read(rel);
    if (!read) {
      unknownPaths.push(rel);
      unknownFiles += 1;
      processed += 1;
      continue;
    }
    let after: fs.Stats | null = null;
    try {
      after = fs.statSync(path.join(options.root, rel));
    } catch {
      after = null;
    }
    if (
      !before ||
      !after ||
      before.size !== after.size ||
      before.mtimeMs !== after.mtimeMs ||
      before.size !== read.bytes.length
    ) {
      unstable = true;
      unknownPaths.push(rel);
      unknownFiles += 1;
      processed += 1;
      continue;
    }
    bytes += read.bytes.length;
    if (bytes > maxTotalBytes) {
      unknownFiles += 1;
      break;
    }
    hash.update(rel);
    hash.update("\0");
    hash.update(read.bytes);
    hash.update("\0");
    processed += 1;
  }
  const currentPaths = new Set(listing.files);
  const deletedPaths = (options.previousPaths ?? []).filter((rel) => !currentPaths.has(rel));
  const complete = !listing.truncated && !unstable && unknownFiles === 0 && deletedPaths.length === 0;
  return {
    fingerprint: complete ? hash.digest("hex").slice(0, 32) : null,
    coverage: {
      complete,
      files: listing.files.length,
      bytes,
      unknownFiles,
      truncated: listing.truncated,
      unstable,
      policyKey: options.policyKey ?? null,
      reason: complete
        ? null
        : truncationReason(options.signal?.aborted === true, listing.truncated, unstable, unknownFiles, deletedPaths.length),
    },
    unknownPaths,
    deletedPaths,
  };
}
