/**
 * Derive one in-memory vision broker from the active image-capable model.
 *
 * The broker protocol is a pinned OpenAI-compatible Chat Completions endpoint. This is not a
 * setting write and never copies credentials; unsupported APIs or endpoints fall back to UIA-only.
 */
export type DerivedVision = Readonly<{ endpoint: string; provider: string; model: string }>;

export type VisionFailureCode = "VISION_MODEL_TEXT_ONLY" | "VISION_API_UNSUPPORTED" | "VISION_ENDPOINT_UNSUPPORTED" | "VISION_CREDENTIAL_UNAVAILABLE";

export type VisionDerivation =
  | { ok: true; vision: DerivedVision }
  | { ok: false; code: VisionFailureCode; detail: string };

/**
 * Zero-config vision capability resolved from explicit operator configuration (advanced),
 * a connected session's already-approved destination, or the active image-capable model.
 * Credentials are only checked for presence through the host provider registry; no key,
 * endpoint credential or tool argument is copied into the result.
 */
export type VisionCapability =
  | Readonly<{ ok: true; vision: DerivedVision; source: "configured" | "connected" | "active-model" }>
  | Readonly<{ ok: false; code: VisionFailureCode; detail: string }>;

const OPENAI_CHAT_APIS = new Set(["openai-completions"]);

export function deriveConnectedVision(model: { provider?: unknown; id?: unknown; api?: unknown; baseUrl?: unknown; input?: unknown } | undefined, hasCredential: boolean): VisionDerivation {
  if (!model || typeof model.provider !== "string" || !model.provider || typeof model.id !== "string" || !model.id) return { ok: false, code: "VISION_MODEL_TEXT_ONLY", detail: "no active model" };
  if (!Array.isArray(model.input) || !model.input.includes("image")) return { ok: false, code: "VISION_MODEL_TEXT_ONLY", detail: "the active model does not advertise image input" };
  if (typeof model.api !== "string" || !OPENAI_CHAT_APIS.has(model.api)) return { ok: false, code: "VISION_API_UNSUPPORTED", detail: `the active model API ${String(model.api ?? "unknown")} is not an OpenAI-compatible Chat Completions API` };
  if (!hasCredential) return { ok: false, code: "VISION_CREDENTIAL_UNAVAILABLE", detail: "the active provider credential is unavailable" };
  if (typeof model.baseUrl !== "string") return { ok: false, code: "VISION_ENDPOINT_UNSUPPORTED", detail: "the active model has no base URL" };
  let url: URL;
  try { url = new URL(model.baseUrl); } catch { return { ok: false, code: "VISION_ENDPOINT_UNSUPPORTED", detail: "the active model base URL is invalid" }; }
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) return { ok: false, code: "VISION_ENDPOINT_UNSUPPORTED", detail: "the active model base URL is not a clean HTTPS URL" };
  const base = url.href.replace(/\/+$/u, "");
  const endpoint = base.endsWith("/v1/chat/completions") ? base : base.endsWith("/v1") ? `${base}/chat/completions` : `${base}/v1/chat/completions`;
  try {
    const pinned = new URL(endpoint);
    if (pinned.protocol !== "https:" || pinned.username || pinned.password || pinned.search || pinned.hash || !pinned.pathname.endsWith("/v1/chat/completions")) throw new Error("unsupported");
  } catch { return { ok: false, code: "VISION_ENDPOINT_UNSUPPORTED", detail: "the endpoint cannot be pinned to /v1/chat/completions" }; }
  return { ok: true, vision: Object.freeze({ endpoint, provider: model.provider, model: model.id }) };
}

export async function resolveConnectedVision(model: any, getApiKeyForProvider: (provider: string) => Promise<string | undefined>): Promise<VisionDerivation> {
  let credential = false;
  if (model && typeof model.provider === "string") {
    try { credential = !!(await getApiKeyForProvider(model.provider)); } catch { credential = false; }
  }
  const derived = deriveConnectedVision(model, credential);
  return derived;
}

export async function resolveActiveVision(input: {
  configured?: { endpoint?: unknown; model?: unknown; provider?: unknown } | undefined;
  connected?: DerivedVision | undefined;
  model?: { provider?: unknown; id?: unknown; api?: unknown; baseUrl?: unknown; input?: unknown } | undefined;
  getApiKeyForProvider: (provider: string) => Promise<string | undefined>;
}): Promise<VisionCapability> {
  const hasCredential = async (provider: string): Promise<boolean> => {
    try { return !!(await input.getApiKeyForProvider(provider)); } catch { return false; }
  };
  if (input.configured !== undefined) {
    const c = input.configured;
    if (!c || typeof c.endpoint !== "string" || typeof c.model !== "string" || typeof c.provider !== "string" || !c.endpoint || !c.model || !c.provider) {
      return { ok: false, code: "VISION_ENDPOINT_UNSUPPORTED", detail: "the configured vision destination is incomplete" };
    }
    const derived = deriveConnectedVision({ provider: c.provider, id: c.model, api: "openai-completions", baseUrl: c.endpoint, input: ["image"] }, await hasCredential(c.provider));
    if (derived.ok) return Object.freeze({ ok: true as const, vision: derived.vision, source: "configured" as const });
    return derived;
  }
  if (input.connected) {
    if (!(await hasCredential(input.connected.provider))) {
      return { ok: false, code: "VISION_CREDENTIAL_UNAVAILABLE", detail: "the active provider credential is unavailable" };
    }
    return Object.freeze({ ok: true as const, vision: Object.freeze({ ...input.connected }), source: "connected" as const });
  }
  const derived = await resolveConnectedVision(input.model, input.getApiKeyForProvider);
  if (derived.ok) return Object.freeze({ ok: true as const, vision: derived.vision, source: "active-model" as const });
  return derived;
}
