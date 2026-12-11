import type { AppPilotEffect } from "./contracts.ts";
import type { AppPilotConsentAuthority, AppPilotOperation } from "./consent.ts";
import type { AppPilotTaskIdentity } from "./contracts.ts";

export type AppPilotIdentityKind = "win32" | "packaged";
export type AppPilotLiveContext = { handle?: object; task: AppPilotTaskIdentity; effect: AppPilotEffect; operation: AppPilotOperation; appId: string; executable: string; identityKind?: AppPilotIdentityKind; packageFullName?: string; packageFamily?: string; applicationUserModelId?: string; packagePublisher?: string; processId: number; processStartTime: number | string; origin?: string; provider: string; model: string; data?: readonly string[] };
export type EffectCheck = (context: AppPilotLiveContext) => Promise<{ allowed: boolean; reason: string }>;

/** Build an executable-boundary checker from the private in-memory authority. */
export function createAppPilotProviderGate(authority: AppPilotConsentAuthority): EffectCheck {
  return (context) => authority.authorize(context.handle, context);
}

/** Rechecks after every asynchronous preparation and immediately before each effect. */
export async function runGuardedAppPilotEffect<T>(check: EffectCheck, context: AppPilotLiveContext, prepare: () => Promise<T>, act: (prepared: T, sequence: number) => Promise<void>, chunks = 1): Promise<{ allowed: boolean; reason: string }> {
  if (!Number.isInteger(chunks) || chunks < 1 || chunks > 1024) return { allowed: false, reason: "INVALID_ACTION_CHUNK_COUNT" };
  let decision = await check(context);
  if (!decision.allowed) return decision;
  const prepared = await prepare();
  decision = await check(context);
  if (!decision.allowed) return decision;
  for (let i = 0; i < chunks; i++) {
    decision = await check(context);
    if (!decision.allowed) return decision;
    await act(prepared, i);
    // Do not issue a next chunk if authority was revoked during this await.
    if (i + 1 < chunks) {
      decision = await check(context);
      if (!decision.allowed) return decision;
    }
  }
  return { allowed: true, reason: "EFFECT_COMPLETED" };
}

/** A safe role-callback integration contract for Workflow (or another host), versioned and standalone. */
export type { LiveRoleCeiling, RoleCeilingRequest } from "./consent.ts";
