/**
 * Operator-installed journal qualification for the standalone terminal.
 *
 * This is deliberately NOT settings/config/model input: the record lives at a fixed
 * operator-owned path under the agent dir and is bound to the exact shipped artifacts.
 * A missing, malformed, stale or mismatched record returns `undefined`, which keeps the
 * production journal gate closed. It never invents a proof and never trusts cwd/env.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";

import { validateJournalQualification, type JournalQualification } from "./execution-journal.ts";
import { WINDOWS_X64_PLATFORM } from "./native-platforms.ts";

export const APP_PILOT_JOURNAL_PROOF_VERSION = 1 as const;
const PROOF_KEYS = ["version", "qualification", "bundle", "host", "provedAt", "evidenceRef"] as const;
const BUNDLE_KEYS = ["helperSha256", "journalHostSha256", "protocol", "sdk"] as const;
const HOST_KEYS = ["osBuild", "filesystem", "storage", "elevation", "volume"] as const;
const HEX64 = /^[a-f0-9]{64}$/u;

const exactKeys = (value: Record<string, unknown>, keys: readonly string[]): boolean => Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
const sha256File = (file: string): string | undefined => {
  try { return createHash("sha256").update(readFileSync(file)).digest("hex"); } catch { return undefined; }
};

/** Fixed operator path; never derived from a project override, model argument or environment. */
export function journalProofPath(agentDir: string): string {
  return path.join(path.resolve(agentDir), "runtime", "app-pilot", "journal-qualification.json");
}

/**
 * Read and verify the operator proof. The result is passed to the journal, which still
 * re-attests the live OS/filesystem/volume/root owner/DACL before any effect authority.
 */
export function readJournalQualification(input: Readonly<{ agentDir: string; artifactRoot?: string }>): JournalQualification | undefined {
  let raw: unknown;
  try { raw = JSON.parse(readFileSync(journalProofPath(input.agentDir), "utf8")); } catch { return undefined; }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  if (!exactKeys(record, PROOF_KEYS) || record.version !== APP_PILOT_JOURNAL_PROOF_VERSION) return undefined;
  const qualification = validateJournalQualification(record.qualification);
  if (!qualification) return undefined;
  const bundle = record.bundle, host = record.host;
  if (!bundle || typeof bundle !== "object" || Array.isArray(bundle) || !exactKeys(bundle as Record<string, unknown>, BUNDLE_KEYS)) return undefined;
  if (!host || typeof host !== "object" || Array.isArray(host) || !exactKeys(host as Record<string, unknown>, HOST_KEYS)) return undefined;
  const b = bundle as Record<string, unknown>, h = host as Record<string, unknown>;
  if (typeof b.helperSha256 !== "string" || !HEX64.test(b.helperSha256) || typeof b.journalHostSha256 !== "string" || !HEX64.test(b.journalHostSha256)
    || b.protocol !== WINDOWS_X64_PLATFORM.protocol || b.sdk !== WINDOWS_X64_PLATFORM.sdk) return undefined;
  if (h.osBuild !== qualification.osBuild || h.filesystem !== qualification.filesystem || h.storage !== qualification.storage
    || h.elevation !== qualification.elevation || h.volume !== qualification.volume) return undefined;
  if (record.provedAt !== qualification.provedAt || record.evidenceRef !== qualification.evidenceRef) return undefined;
  const artifactRoot = input.artifactRoot ?? path.resolve(path.dirname(new URL(import.meta.url).pathname.startsWith("/") ? new URL(import.meta.url).pathname.slice(1) : new URL(import.meta.url).pathname));
  const bundleRoot = path.join(artifactRoot, ...WINDOWS_X64_PLATFORM.bundle.split("/"));
  // The proof is bound to the exact bytes being shipped; a rebuilt or substituted artifact
  // keeps the gate closed instead of inheriting an older volume proof.
  if (sha256File(path.join(bundleRoot, WINDOWS_X64_PLATFORM.helper)) !== b.helperSha256) return undefined;
  if (sha256File(path.join(bundleRoot, WINDOWS_X64_PLATFORM.journalHost)) !== b.journalHostSha256) return undefined;
  return qualification;
}
