import { randomUUID } from "node:crypto";
import type { ProviderConfig } from "@earendil-works/pi-coding-agent";
import { HOSTED_RUNTIME_BACKEND, type AppPilotBackendDescriptor } from "./backend.ts";
import { APP_PILOT_VISION_PROVIDER, registerAppPilotGuardedVision, type GuardedVisionRoute } from "./guarded-vision-route.ts";
import { APP_PILOT_PRIVACY_MAP_MAX_LIFETIME_MS } from "./privacy-map.ts";
import { AppPilotTaskLifecycle } from "./task-lifecycle.ts";

export const HOSTED_PAYLOAD_FORMAT = "app-pilot-hosted/v1";
/** The hosted slice owns no native capability; this descriptor is the shared-core proof. */
export const HOSTED_RUNTIME_BACKEND_DESCRIPTOR: AppPilotBackendDescriptor = HOSTED_RUNTIME_BACKEND;
type Destination = Parameters<GuardedVisionRoute["readAuthorizedPng"]>[1];
type Ports = Readonly<{
  isCurrent(): boolean;
  ownsSession(candidate: unknown): boolean;
  canDisclose(): boolean;
  acceptOwnerPayload(payload: Record<string, unknown>): boolean;
  /** Independent request authority for this exact destination, read live at every
   * connection and again at the final write. It must not imply media disclosure. */
  requestAuthority(destination: Destination): boolean;
  /** Independent recheck of the exact human-approved, view-bound privacy map (geometry,
   * native protected regions and mask) immediately before provider use. It must read live
   * host facts and must never derive coverage from captured text, labels or pixels. */
  recheckPrivacyMap(captureId: string, destination: Destination): boolean;
  captureRedactedPng(signal: AbortSignal): Promise<string>;
  registerProvider(name: string, config: ProviderConfig): void;
}>;
type Admission = Readonly<{ signal: AbortSignal; expiresAt: number }>;
type Receipt = Readonly<{ kind: "captured"; captureId: string }>;

/** Bounded hosted slice: one owned observation and one volatile, guarded evidence slot.
 * No standalone registration, native process or legacy image projection in this closure. */
export function createHostedRuntime(ports: Ports, route: Omit<GuardedVisionRoute, "readAuthorizedPng">, admission: Admission) {
  const { signal, expiresAt } = admission;
  const { baseUrl, model, apiKey } = route;
  const expectedUrl = `${baseUrl}/chat/completions`;
  // The volatile hosted evidence slot is never admitted for longer than the privacy map
  // approval it is bound to: an approval boundary reached mid-admission still refuses at
  // the guarded write, and a longer admission can never extend it.
  if (!Number.isSafeInteger(expiresAt) || expiresAt <= Date.now()
    || expiresAt - Date.now() > APP_PILOT_PRIVACY_MAP_MAX_LIFETIME_MS || signal.aborted) {
    throw new Error("AppPilot hosted observation requires a live bounded admission");
  }
  let used = false;
  let retired = false;
  let evidence: { receipt: Receipt; png: string } | undefined;
  const cancellation = new AbortController();
  const current = () => !retired && !signal.aborted && Date.now() < expiresAt && ports.isCurrent();
  // The privacy map is rechecked at the already permitted write and again at the exact
  // capture read. A false/absent live map withholds owned pixels while the independently
  // authorized request keeps its unrelated content. A throwing reader never grants.
  const privacyAllows = (captureId: string, destination: Destination): boolean => {
    try { return ports.recheckPrivacyMap(captureId, destination) === true; } catch { return false; }
  };
  const lifecycle = new AppPilotTaskLifecycle({ deadlineMs: 1000, host: {
    isLive: current, preflight() { throw new Error("hosted runtime has no helper startup"); },
    async start(): Promise<never> { throw new Error("hosted runtime has no helper startup"); },
    async initialize() {}, fence() {
      retired = true;
      evidence = undefined;
      signal.removeEventListener("abort", invalidate);
      clearTimeout(expiry);
      cancellation.abort();
    },
  } });
  const invalidate = () => { void lifecycle.stopAndDrain(); };
  const expiry = setTimeout(invalidate, Math.max(1, expiresAt - Date.now()));
  expiry.unref?.();
  signal.addEventListener("abort", invalidate, { once: true });
  try {
    registerAppPilotGuardedVision({ registerProvider: (name, config) => ports.registerProvider(name, config) }, { baseUrl, model, apiKey,
      acceptOwnerPayload: ports.acceptOwnerPayload,
      authorizeRequest: (destination) => current() && ports.requestAuthority(destination),
      authorizeCapture: (captureId, destination) => current() && ports.canDisclose()
        && destination.requestUrl === expectedUrl && destination.model === model
        && evidence?.receipt.captureId === captureId && privacyAllows(captureId, destination),
      readAuthorizedPng(captureId: string, destination: Destination) {
        if (!current() || !ports.canDisclose() || destination.requestUrl !== expectedUrl || destination.model !== model) return undefined;
        if (evidence?.receipt.captureId !== captureId) return undefined;
        if (!privacyAllows(captureId, destination)) return undefined;
        // Owned pixels are disclosed at most once per capture. A provider retry without a
        // new approved payload is therefore a media-only loss: the independently
        // authorized request may continue with unrelated content and no owned pixels.
        const png = evidence.png;
        evidence = undefined;
        return png;
      },
    });
  } catch (error) {
    invalidate();
    throw error;
  }
  return Object.freeze({
    /** Shared-core platform descriptor: hosted has provider egress authority only and
     * cannot expose observation, capture, input or launch to the hosted closure. */
    backend: HOSTED_RUNTIME_BACKEND_DESCRIPTOR,
    async capture(session: unknown): Promise<Receipt> {
      if (!ports.ownsSession(session) || !current() || used) throw new Error("AppPilot hosted observation is stale or already used");
      used = true;
      return lifecycle.runOwned(async () => {
        const png = await ports.captureRedactedPng(cancellation.signal);
        if (!current() || typeof png !== "string" || png.length > 2_800_000 || !/^iVBORw0KGgo[A-Za-z0-9+/]*={0,2}$/.test(png)) {
          throw new Error("AppPilot hosted observation lost authority or returned invalid evidence");
        }
        const receipt: Receipt = Object.freeze({ kind: "captured", captureId: `ev_${randomUUID().replaceAll("-", "")}` });
        evidence = { receipt, png };
        return receipt;
      });
    },
    invalidate,
  });
}

export { APP_PILOT_VISION_PROVIDER };
