import https from "node:https";
import { Readable } from "node:stream";
import type { TLSSocket } from "node:tls";
import type { ProviderConfig } from "@earendil-works/pi-coding-agent";
import { getApiProvider } from "@earendil-works/pi-ai/compat";
import type { FetchFunction } from "@earendil-works/pi-ai";

export const APP_PILOT_VISION_PROVIDER = "app-pilot-guarded-vision";
const API = "openai-completions";
const REFERENCE = /^app-pilot-media:(ev_[a-f0-9]{32})$/;

export type VisionDestination = Readonly<{ requestUrl: string; model: string }>;
export type GuardedVisionRoute = Readonly<{
  baseUrl: string;
  model: string;
  /** Host-owned bearer identity of this direct route. Never a tool/model argument. */
  apiKey: string;
  /** Optional trusted hook gate: accept the exact per-request payload returned by the owner. */
  acceptOwnerPayload?: (payload: Record<string, unknown>) => boolean;
  /** Independent request authority for THIS exact request. Called before a socket is
   * opened and again synchronously after TLS, immediately before the HTTP write. It must
   * read the CURRENT host-owned route/account/session/role/branch/attempt/generations and
   * expiry, never captured labels. False destroys the setup socket without HTTP bytes and
   * forbids later retry sockets on that grant. */
  authorizeRequest?: (destination: VisionDestination) => boolean;
  /** Independent capture-disclosure decision at the already permitted write. It must not
   * imply or be implied by request authority; false leaves unrelated allowed content and
   * omits every owned pixel. */
  authorizeCapture?: (captureId: string, destination: VisionDestination) => boolean;
  /** Synchronous, fail-closed read of ONE exact capture under live custody. The owner must
   * revalidate session/branch/attempt, expiry, role/config, consent and destination here. */
  readAuthorizedPng: (captureId: string, destination: VisionDestination) => string | undefined;
}>;

type JsonRecord = Record<string, unknown>;
function record(value: unknown): JsonRecord | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as JsonRecord : undefined;
}

function mediaReference(payload: unknown) {
  const messages = record(payload)?.messages;
  if (!Array.isArray(messages)) return undefined;
  const last = record(messages.at(-1));
  if (last?.role !== "user" || !Array.isArray(last.content)) return undefined;
  const parts: unknown[] = last.content;
  const markers = parts.flatMap((item, index) => {
    const part = record(item);
    const match = part?.type === "text" && typeof part.text === "string" && REFERENCE.exec(part.text);
    return match ? [{ id: match[1], index, parts }] : [];
  });
  return markers.length === 1 ? markers[0] : undefined;
}

function project(payload: JsonRecord, original: ReturnType<typeof mediaReference>, destination: VisionDestination,
  read: GuardedVisionRoute["readAuthorizedPng"], captureAllowed: (captureId: string) => boolean): string {
  const marker = mediaReference(payload);
  if (marker && original?.id === marker.id && original.index === marker.index && captureAllowed(marker.id)) {
    let png: string | undefined;
    try { png = read(marker.id, destination); } catch { /* unavailable custody never grants */ }
    if (typeof png === "string" && png.length <= 2_800_000 && /^iVBORw0KGgo[A-Za-z0-9+/]*={0,2}$/.test(png)) {
      marker.parts[marker.index] = { type: "image_url", image_url: { url: `data:image/png;base64,${png}` } };
    }
  }
  return JSON.stringify(payload);
}

/** One physical HTTP attempt, with no redirect, pooling, proxy dispatch or internal retry. The TLS
 * handshake sends no HTTP bytes. Request authority is re-evaluated synchronously after TLS and
 * immediately before req.end; capture disclosure is a separate decision at that same permitted
 * write. A lost request authority destroys the setup socket with no headers or body, and every
 * later attempt must pass the same live check before it can open another socket. */
function send(url: URL, bearer: string, signal: AbortSignal | undefined,
  write: { requestAuthorized(): boolean; body(): string }): Promise<Response> {
  return new Promise((resolve, reject) => {
    const req = https.request(url, { method: "POST", agent: false, rejectUnauthorized: true, signal,
      headers: { authorization: bearer, "content-type": "application/json", accept: "text/event-stream" },
    }, (response) => {
      try {
        const status = response.statusCode ?? 502;
        const headers = new Headers();
        for (const [name, value] of Object.entries(response.headers)) {
          if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(", ") : value);
        }
        const noBody = status === 204 || status === 205 || status === 304;
        if (noBody) response.resume();
        resolve(new Response(noBody ? null : Readable.toWeb(response) as NonNullable<ConstructorParameters<typeof Response>[0]>, { status, headers }));
      } catch (error) {
        response.destroy();
        reject(error);
      }
    });
    req.once("error", reject);
    req.setTimeout(30_000, () => req.destroy(new Error("guarded vision transport timed out")));
    req.once("socket", (socket: TLSSocket) => {
      socket.once("secureConnect", () => {
        try {
          // No flushHeaders and no prewrite buffering: the only HTTP bytes are emitted by
          // req.end below, after this synchronous authority and disclosure decision.
          if (!socket.authorized || signal?.aborted || !write.requestAuthorized()) {
            throw new Error("guarded vision transport is not live");
          }
          const text = write.body();
          if (signal?.aborted || !write.requestAuthorized()) {
            throw new Error("guarded vision transport lost authority before its write");
          }
          req.end(text);
        } catch (error) { req.destroy(error instanceof Error ? error : new Error("guarded vision transport refused")); }
      });
    });
  });
}

/** Opt-in vision channel using only public Pi APIs. Configure per owner, with a dedicated model
 * runtime (or a vault that scopes every capture to its current owner). No raw AppPilot bytes in
 * SDK history, hooks or the OpenAI client request buffer. This is not installed by default. */
export function registerAppPilotGuardedVision(pi: { registerProvider(name: string, config: ProviderConfig): void }, route: GuardedVisionRoute): void {
  const { baseUrl, model: modelId, apiKey, acceptOwnerPayload, authorizeRequest, authorizeCapture, readAuthorizedPng } = route;
  const url = new URL(`${baseUrl}/chat/completions`);
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash
    || url.href !== `${baseUrl}/chat/completions` || url.pathname !== "/v1/chat/completions"
    || !/^[A-Za-z0-9._:-]{1,128}$/.test(modelId) || !/^[A-Za-z0-9._-]{1,2048}$/.test(apiKey)) {
    throw new Error("guarded vision requires a pinned direct HTTPS /v1 endpoint, model and bearer");
  }
  const destination: VisionDestination = Object.freeze({ requestUrl: url.href, model: modelId });
  const bearer = `Bearer ${apiKey}`;
  const config: ProviderConfig = {
    api: API, baseUrl, apiKey,
    models: [{ id: modelId, name: modelId, input: ["text", "image"], reasoning: false,
      contextWindow: 8192, maxTokens: 1024, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
    streamSimple(model, context, options) {
      if (model.api !== API || model.provider !== APP_PILOT_VISION_PROVIDER || model.baseUrl !== baseUrl || model.id !== modelId
        || options?.apiKey !== apiKey || !model.input.includes("image")) {
        throw new Error("guarded vision model, endpoint or bearer changed");
      }
      const adapter = getApiProvider(API);
      if (!adapter) throw new Error("guarded vision OpenAI Completions adapter is unavailable");
      let original: ReturnType<typeof mediaReference>;
      let ownerPayloadAllowed = false;
      const fetch: FetchFunction = async (input, init) => {
        const requestUrl = input instanceof URL ? input.href : input;
        if (requestUrl !== destination.requestUrl || init?.method !== "POST"
          || new Headers(init.headers).get("authorization") !== bearer
          || typeof init.body !== "string" || init.body.length > 16_777_216 || init.signal?.aborted) {
          throw new Error("guarded vision provider request changed or is unsupported");
        }
        const payload = record(JSON.parse(init.body));
        if (!payload || payload.model !== destination.model || payload.stream !== true || !Array.isArray(payload.messages)) {
          throw new Error("guarded vision wire model or shape changed");
        }
        // The owner-payload association is per streamSimple invocation, and the live host
        // authority is consulted again at the final write. A sibling or pre-admission
        // request never opens a guarded socket.
        if (!ownerPayloadAllowed) throw new Error("guarded vision request has no live owner payload binding");
        if (authorizeRequest && !authorizeRequest(destination)) {
          throw new Error("guarded vision request authority is absent before connection");
        }
        return send(url, bearer, init.signal ?? undefined, {
          requestAuthorized: () => ownerPayloadAllowed && !init.signal?.aborted && (!authorizeRequest || authorizeRequest(destination)),
          body: () => project(payload, original, destination, readAuthorizedPng,
            (captureId) => !authorizeCapture || authorizeCapture(captureId, destination)),
        });
      };
      return adapter.streamSimple(model, context, {
        ...options, cacheRetention: "none", fetch,
        onPayload: async (payload, target) => {
          ownerPayloadAllowed = false;
          original = mediaReference(payload);
          const transformed = await options?.onPayload?.(payload, target);
          const finalPayload = record(transformed ?? payload);
          ownerPayloadAllowed = !acceptOwnerPayload || (!!finalPayload && acceptOwnerPayload(finalPayload));
          return transformed;
        },
      });
    },
  };
  pi.registerProvider(APP_PILOT_VISION_PROVIDER, config);
}
