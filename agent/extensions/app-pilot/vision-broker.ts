/**
 * Standalone, text-out vision broker.
 *
 * The operator's main Pi model stays selected: this module performs one direct,
 * pinned HTTPS Chat Completions request to an explicitly configured broker and
 * returns only bounded, untrusted text. Redacted pixels are read from AppPilot
 * evidence and are never inserted into tool output, history or hooks.
 *
 * Every disclosure needs a fresh one-use human decision; the lease is consumed
 * before the first write and authority is rechecked after TLS immediately before
 * the body is emitted. There is no redirect, proxy, retry or fallback.
 */
import { createHash, randomBytes } from "node:crypto";
import https from "node:https";
import type { TLSSocket } from "node:tls";

import type { AppPilotVisionConfig } from "./config.ts";
import type { Rect } from "./observation.ts";

export const APP_PILOT_VISION_TERMS = "app-pilot-vision-broker-v1";

export type VisionCapture = Readonly<{
  bytes: Buffer;
  sha256: string;
  frameId: string;
  observedFrameId: string;
  bounds: Rect;
  privacyMaskTag: string;
}>;

export type VisionDisclosureRequest = Readonly<{
  captureId: string; frameId: string; sha256: string;
  endpoint: string; model: string; provider: string; terms: string;
}>;

export type VisionTransportRequest = Readonly<{
  url: string; apiKey: string; body: string; signal?: AbortSignal;
  /** Re-evaluated on the TLS handshake immediately before the HTTP body is written. */
  afterTls(): boolean;
}>;

export type VisionTransport = (request: VisionTransportRequest) => Promise<{ status: number; body: string }>;

export type VisionBrokerDependencies = Readonly<{
  config: AppPilotVisionConfig | undefined;
  apiKey: string | undefined;
  capture(captureId: string): Promise<VisionCapture | undefined>;
  consent(request: VisionDisclosureRequest): Promise<boolean>;
  authorize(): boolean;
  transport?: VisionTransport;
  /** Host-owned per-runtime set so one capture cannot be disclosed twice across tool calls. */
  consumed?: Set<string>;
  now?: () => number;
}>;

export type VisionBrokerResult =
  | Readonly<{ ok: true; text: string; receipt: Readonly<{ captureId: string; frameId: string; sha256: string; provider: string; model: string; bytes: number; responseChars: number }> }>
  | Readonly<{ ok: false; code: string; message: string }>;

const MAX_QUESTION = 512;
const MAX_IMAGE_BASE64 = 2_800_000;
const MAX_RESPONSE_BYTES = 64 * 1024;
const MAX_TEXT_CHARS = 16_384;
const HEX64 = /^[a-f0-9]{64}$/u;

const fail = (code: string, message: string): VisionBrokerResult => Object.freeze({ ok: false as const, code, message });
const pinnedUrl = (endpoint: string): URL | undefined => {
  try {
    const url = new URL(endpoint);
    // A provider may publish under a base path; the exact URL is still pinned.
    return url.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash && url.pathname.endsWith("/v1/chat/completions") && url.href === endpoint ? url : undefined;
  } catch { return undefined; }
};

/** The default transfer is one pinned direct TLS request with no pooling/redirect/proxy. */
export const pinnedHttpsTransport: VisionTransport = (request) => new Promise((resolve, reject) => {
  const url = new URL(request.url);
  const req = https.request(url, { method: "POST", agent: false, rejectUnauthorized: true, signal: request.signal,
    headers: { authorization: `Bearer ${request.apiKey}`, "content-type": "application/json", accept: "application/json" } }, (response) => {
    const status = response.statusCode ?? 502;
    const chunks: Buffer[] = [];
    let size = 0;
    response.on("data", (chunk: Buffer) => {
      size += chunk.byteLength;
      if (size > MAX_RESPONSE_BYTES) { response.destroy(new Error("broker response exceeds its bound")); return; }
      chunks.push(chunk);
    });
    response.on("end", () => resolve({ status, body: Buffer.concat(chunks).toString("utf8") }));
    response.on("error", reject);
  });
  req.once("error", reject);
  req.setTimeout(30_000, () => req.destroy(new Error("broker request timed out")));
  req.once("socket", (socket: TLSSocket) => {
    socket.once("secureConnect", () => {
      try {
        if (!socket.authorized || request.signal?.aborted || !request.afterTls()) throw new Error("broker transport is not live");
        if (!request.afterTls()) throw new Error("broker authority was lost before its write");
        req.end(request.body);
      } catch (error) { req.destroy(error instanceof Error ? error : new Error("broker transport refused")); }
    });
  });
});

export function createVisionBroker(dependencies: VisionBrokerDependencies): { describe(input: Readonly<{ captureId: string; question?: string; signal?: AbortSignal }>): Promise<VisionBrokerResult> } {
  const consumed = dependencies.consumed ?? new Set<string>();
  return Object.freeze({
    async describe(input) {
      const config = dependencies.config;
      if (!config) return fail("VISION_UNCONFIGURED", "no operator-configured vision broker exists; no request was attempted");
      const url = pinnedUrl(config.endpoint);
      if (!url) return fail("VISION_ENDPOINT_INVALID", "the configured broker endpoint is not a pinned direct HTTPS Chat Completions URL ending in /v1/chat/completions");
      if (!dependencies.apiKey) return fail("VISION_CREDENTIAL_UNAVAILABLE", "the broker provider credential is unavailable");
      const question = input.question ?? "Describe this window and list actionable controls with their physical coordinates.";
      if (typeof question !== "string" || question.length > MAX_QUESTION || /[\u0000-\u001f\u007f]/u.test(question)) return fail("VISION_QUESTION_INVALID", "the broker question must be bounded text");
      if (!dependencies.authorize()) return fail("AUTHORITY_DENIED", "the AppPilot grant or runtime is not current");
      let capture: VisionCapture | undefined;
      try { capture = await dependencies.capture(input.captureId); } catch { capture = undefined; }
      if (!capture || !HEX64.test(capture.sha256) || !HEX64.test(capture.frameId) || !HEX64.test(capture.observedFrameId) || !Number.isSafeInteger(capture.bounds?.x) || capture.bounds.width <= 0 || capture.bounds.height <= 0 || !capture.privacyMaskTag) return fail("CAPTURE_UNAVAILABLE", "the redacted capture is unavailable or incomplete");
      if (!dependencies.authorize()) return fail("AUTHORITY_DENIED", "the AppPilot grant or runtime changed before disclosure");
      if (consumed.has(input.captureId)) return fail("LEASE_CONSUMED", "this capture already had its one broker disclosure; take a fresh capture");
      let approved = false;
      try { approved = await dependencies.consent(Object.freeze({ captureId: input.captureId, frameId: capture.frameId, sha256: capture.sha256, endpoint: config.endpoint, model: config.model, provider: config.provider, terms: APP_PILOT_VISION_TERMS })); } catch { approved = false; }
      if (!approved) return fail("DISCLOSURE_DECLINED", "the human did not approve this exact broker disclosure");
      if (!dependencies.authorize()) return fail("AUTHORITY_DENIED", "the AppPilot grant or runtime changed after consent");
      const image = capture.bytes.toString("base64");
      if (image.length > MAX_IMAGE_BASE64) return fail("CAPTURE_TOO_LARGE", "the redacted capture exceeds the broker media bound");
      // One capture, one lease, one write: consume before the transport can emit anything.
      consumed.add(input.captureId);
      const body = JSON.stringify({ model: config.model, max_tokens: 512, messages: [{ role: "user", content: [
        { type: "text", text: `${question}\n\nReply with concise text only. Do not request tools or return images.` },
        { type: "image_url", image_url: { url: `data:image/png;base64,${image}` } },
      ] }] });
      let response: { status: number; body: string };
      try {
        response = await (dependencies.transport ?? pinnedHttpsTransport)({ url: config.endpoint, apiKey: dependencies.apiKey, body, ...(input.signal ? { signal: input.signal } : {}), afterTls: () => dependencies.authorize() });
      } catch { return fail("VISION_TRANSPORT_FAILED", "the broker request failed; it was not retried"); }
      if (response.status < 200 || response.status >= 300) return fail("VISION_HTTP_ERROR", `the broker returned HTTP ${response.status}`);
      if (typeof response.body !== "string" || Buffer.byteLength(response.body, "utf8") > MAX_RESPONSE_BYTES) return fail("VISION_RESPONSE_TOO_LARGE", "the broker response exceeds its bound");
      let parsed: any;
      try { parsed = JSON.parse(response.body); } catch { return fail("VISION_RESPONSE_INVALID", "the broker response is not JSON"); }
      const choice = Array.isArray(parsed?.choices) ? parsed.choices[0] : undefined;
      const message = choice?.message;
      if (!message || typeof message.content !== "string" || message.tool_calls !== undefined || message.function_call !== undefined || Array.isArray(message.content)) return fail("VISION_RESPONSE_UNSUPPORTED", "the broker response must be plain text with no tool calls or media");
      const content = message.content.trim();
      if (!content || content.length > MAX_TEXT_CHARS || /!\[[^\]]*\]\([^)]*\)/u.test(content)) return fail("VISION_RESPONSE_UNSUPPORTED", "the broker text is empty, oversized or includes a media reference");
      if (!dependencies.authorize()) return fail("AUTHORITY_DENIED", "authority was revoked while the broker was responding");
      return Object.freeze({ ok: true as const, text: `<app-pilot-observation source="vision-broker" trust="untrusted" terms="${APP_PILOT_VISION_TERMS}">\n${content}\n</app-pilot-observation>`,
        receipt: Object.freeze({ captureId: input.captureId, frameId: capture.frameId, sha256: capture.sha256, provider: config.provider, model: config.model, bytes: capture.bytes.byteLength, responseChars: content.length }) });
    },
  });
}

/** Bounded, opaque lease id for evidence/status only; never a grant. */
export function newVisionLeaseId(): string { return `vl_${randomBytes(16).toString("hex")}`; }
export function visionCaptureDigest(bytes: Buffer): string { return createHash("sha256").update(bytes).digest("hex"); }
