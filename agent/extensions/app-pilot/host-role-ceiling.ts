/**
 * AppPilot side of the versioned host live-role-ceiling handoff.
 *
 * AppPilot stays independent of Workflow: it never imports Workflow code and
 * works when no host ceiling is published. A host (Workflow) may publish a
 * *provider* under the public symbol below; AppPilot resolves it per
 * authorization, so either extension load order works and no mode/role value is
 * cached or spoofable from tool/model input.
 *
 * Failure policy:
 *   - no registry at all            → `true`  (standalone AppPilot; its own grant,
 *                                               native and human-consent gates
 *                                               still apply — nothing is bypassed)
 *   - malformed registry            → `false` (fail closed)
 *   - no provider for this session  → `false` (a host is present but this
 *                                               session has no live owner)
 *   - duplicate providers           → `false` (ambiguous authority)
 *   - provider throws               → `false`
 */
import type { LiveRoleCeiling, RoleCeilingRequest } from "./consent.ts";

export const HOST_LIVE_ROLE_CEILING_KEY = Symbol.for("@dieulc/pi/live-role-ceiling/v1");
export const HOST_LIVE_ROLE_CEILING_VERSION = 1 as const;

export interface HostLiveRoleCeilingRegistryEntry {
  readonly sessionId: () => string | undefined;
  readonly ceiling: (request: unknown) => boolean | Promise<boolean>;
}

export interface HostLiveRoleCeilingRegistry {
  readonly version: typeof HOST_LIVE_ROLE_CEILING_VERSION;
  readonly entries: readonly HostLiveRoleCeilingRegistryEntry[];
}

/** Reads the registry without trusting an extension-private module instance. */
export function readHostLiveRoleCeilingRegistry(target: object = globalThis): HostLiveRoleCeilingRegistry | undefined {
  const value = (target as Record<symbol, unknown>)[HOST_LIVE_ROLE_CEILING_KEY];
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object") return undefined;
  const registry = value as Partial<HostLiveRoleCeilingRegistry>;
  if (registry.version !== HOST_LIVE_ROLE_CEILING_VERSION || !Array.isArray(registry.entries)) return { version: HOST_LIVE_ROLE_CEILING_VERSION, entries: [] };
  return registry as HostLiveRoleCeilingRegistry;
}

/**
 * Builds the `roleCeiling` passed to `AppPilotSessionRuntime` for a direct
 * session. The provider is re-read on every call; a mode/role change between
 * two effects is observed immediately, and a provider that disappears denies
 * further GUI actions rather than widening authority.
 */
export function resolveHostLiveRoleCeiling(
  sessionId: () => string | undefined,
  target: object = globalThis,
): LiveRoleCeiling {
  return (request: RoleCeilingRequest): boolean | Promise<boolean> => {
    let registry: HostLiveRoleCeilingRegistry | undefined;
    try { registry = readHostLiveRoleCeilingRegistry(target); } catch { return false; }
    // No host ceiling published: standalone AppPilot keeps working under its own gates.
    if (registry === undefined) return true;
    let id: string | undefined;
    try { id = sessionId(); } catch { return false; }
    if (typeof id !== "string" || id.length === 0) return false;
    const matches = registry.entries.filter((entry) => {
      if (!entry || typeof entry.ceiling !== "function" || typeof entry.sessionId !== "function") return false;
      try { return entry.sessionId() === id; } catch { return false; }
    });
    if (matches.length !== 1) return false;
    try { return matches[0]!.ceiling(request); } catch { return false; }
  };
}
