/**
 * Workflow Extension — provider idle-timeout visibility.
 *
 * The Pi host already owns a provider request bound
 * (`httpIdleTimeoutMs`, and `retry.provider.timeoutMs` which defaults to it).
 * A disabled or very long value means a hung request can outlive the child's
 * activity window. The extension never writes settings: it reads the effective
 * value and warns once, so the stall watchdog is an explicit backstop rather
 * than a silent substitute.
 *
 * Free of Pi/TUI imports so the parse and the wording can be unit-tested.
 */

import * as fs from "node:fs";
import * as path from "node:path";

/** The Pi SDK default when neither key is set. */
export const DEFAULT_PROVIDER_IDLE_TIMEOUT_MS = 300_000;

export type ProviderIdleSource =
  | "retry.provider.timeoutMs"
  | "httpIdleTimeoutMs"
  | "disabled"
  | "default";

export interface ProviderIdleInfo {
  /** `undefined` = the host bound is disabled. */
  effectiveMs: number | undefined;
  source: ProviderIdleSource;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

type IdleRead = { disabled: true } | { disabled: false; value: number };

function readIdle(value: unknown): IdleRead | undefined {
  if (value === "disabled") return { disabled: true };
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  if (value <= 0) return { disabled: true };
  return { disabled: false, value: Math.floor(value) };
}

/**
 * Read the effective provider bound. A malformed file falls back to the SDK
 * default; a missing file is the default, never an error.
 */
export function readProviderIdleTimeout(
  agentDir: string,
  settingsFile = path.join(agentDir, "settings.json"),
): ProviderIdleInfo {
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(settingsFile, "utf8"));
  } catch {
    return { effectiveMs: DEFAULT_PROVIDER_IDLE_TIMEOUT_MS, source: "default" };
  }
  if (!isRecord(parsed)) {
    return { effectiveMs: DEFAULT_PROVIDER_IDLE_TIMEOUT_MS, source: "default" };
  }
  const retry = isRecord(parsed.retry) ? parsed.retry : undefined;
  const provider =
    retry !== undefined && isRecord(retry.provider) ? retry.provider : undefined;
  const providerRead = readIdle(provider?.timeoutMs);
  if (providerRead !== undefined) {
    return providerRead.disabled
      ? { effectiveMs: undefined, source: "disabled" }
      : { effectiveMs: providerRead.value, source: "retry.provider.timeoutMs" };
  }
  const httpRead = readIdle(parsed.httpIdleTimeoutMs);
  if (httpRead !== undefined) {
    return httpRead.disabled
      ? { effectiveMs: undefined, source: "disabled" }
      : { effectiveMs: httpRead.value, source: "httpIdleTimeoutMs" };
  }
  return { effectiveMs: DEFAULT_PROVIDER_IDLE_TIMEOUT_MS, source: "default" };
}

function minutes(ms: number): string {
  const value = Math.max(1, Math.round(ms / 60_000));
  return `${value}m`;
}

/**
 * One bounded warning, or undefined when the host bound is at least as strict
 * as the stall window. It names the setting; it never refuses the run.
 */
export function providerIdleWarning(
  info: ProviderIdleInfo,
  stallTimeoutMs: number,
): string | undefined {
  if (info.effectiveMs === undefined) {
    return `Provider idle timeout is disabled (${
      info.source === "disabled" ? "retry.provider.timeoutMs/httpIdleTimeoutMs" : "settings"
    }); the ${minutes(stallTimeoutMs)} stall watchdog is the only bound. Set retry.provider.timeoutMs to at most ${minutes(stallTimeoutMs)}.`;
  }
  if (info.effectiveMs > stallTimeoutMs) {
    return `Provider idle timeout is ${minutes(
      info.effectiveMs,
    )} (${info.source}), longer than the ${minutes(
      stallTimeoutMs,
    )} stall window; a hung request can look like a stall. Set retry.provider.timeoutMs to at most ${minutes(stallTimeoutMs)}.`;
  }
  return undefined;
}
