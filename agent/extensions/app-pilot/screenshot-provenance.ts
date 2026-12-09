import { createHash, randomUUID } from "node:crypto";

export const APP_PILOT_SCREENSHOT_PROVENANCE = "app-pilot-screenshot-v1" as const;
export type ScreenshotProvenance = Readonly<{
  version: 1;
  captureId: string;
  sha256: string;
  owner: string;
  sessionId: string;
  provider: string;
  model: string;
  termsRef: string;
  createdAt: number;
}>;
type ImageBlock = { type: "image"; data: string; mimeType: string; [key: string]: unknown };
type Message = { role?: string; content?: unknown; [key: string]: unknown };

/** Hash-only provenance. It never persists image bytes, grant handles, or keys. */
export class ScreenshotProvenanceLedger {
  readonly #records = new Map<string, ScreenshotProvenance>();
  readonly #byHash = new Map<string, ScreenshotProvenance[]>();
  readonly #authorized = new Set<string>();

  restore(entries: readonly unknown[]): void {
    this.#records.clear();
    this.#byHash.clear();
    this.#authorized.clear(); // persisted captures never restore disclosure authority
    for (const entry of entries) {
      if (!entry || typeof entry !== "object") continue;
      const row = entry as { type?: string; customType?: string; data?: unknown };
      if (row.type !== "custom" || row.customType !== APP_PILOT_SCREENSHOT_PROVENANCE || !validRecord(row.data)) continue;
      const record = Object.freeze({ ...row.data }); if (this.#records.has(record.captureId)) continue; this.#records.set(record.captureId, record);
      const bucket = this.#byHash.get(record.sha256) ?? []; bucket.push(record); this.#byHash.set(record.sha256, bucket);
    }
  }

  record(data: string, owner: string, sessionId: string, provider: string, model: string, termsRef: string, persist?: (customType: string, data: ScreenshotProvenance) => void, captureId?: string): ScreenshotProvenance {
    if (!validText(owner, 128) || !validText(sessionId, 128) || !validText(provider, 128) || !validText(model, 128) || !validText(termsRef, 256)) throw new TypeError("invalid screenshot provenance context");
    const bytes = decodeBoundedPng(data);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    if (captureId !== undefined && !/^ev_[a-f0-9]{32}$/.test(captureId)) throw new TypeError("invalid opaque evidence capture ID");
    const row = Object.freeze({ version: 1 as const, captureId: captureId ?? randomUUID(), sha256, owner, sessionId, provider, model, termsRef, createdAt: Date.now() });
    const result = row;
    // Equal pixel bytes can belong to distinct captures/tasks (notably the safe all-black redaction); IDs stay unique and immutable.
    if (this.#records.has(result.captureId)) throw new Error("duplicate immutable screenshot capture ID");
    // If durable metadata append fails, do not create even an in-memory disclosure grant.
    persist?.(APP_PILOT_SCREENSHOT_PROVENANCE, result);
    this.#records.set(result.captureId, result);
    const bucket = this.#byHash.get(sha256) ?? []; bucket.push(result); this.#byHash.set(sha256, bucket);
    this.#authorized.add(result.captureId);
    return result;
  }

  authorize(hash: string, owner: string, sessionId: string, provider: string, model: string, isLive: () => boolean): boolean {
    const candidates = this.#byHash.get(hash) ?? [];
    return candidates.some((row) => this.#authorized.has(row.captureId) && row.owner === owner && row.sessionId === sessionId && row.provider === provider && row.model === model) && isLive();
  }

  revoke(owner?: string): void {
    for (const row of this.#records.values()) if (!owner || row.owner === owner) this.#authorized.delete(row.captureId);
  }

  guard(messages: readonly Message[], owner: string, sessionId: string, provider: string, model: string, isLive: () => boolean): Message[] {
    return messages.map((message) => {
      if (!Array.isArray(message.content)) return message;
      let withheld = 0;
      const content = message.content.flatMap((part) => {
        if (!isImage(part)) return [part];
        const hash = imageHash(part);
        const row = hash ? (this.#byHash.get(hash) ?? []).find((candidate) => candidate.owner === owner) : undefined;
        const appPilotToolImage = message.role === "toolResult" && typeof message.toolName === "string" && message.toolName.startsWith("app_pilot_");
        if ((!row || row.owner !== owner) && !appPilotToolImage) return [part];
        if (hash && row?.owner === owner && this.authorize(hash, owner, sessionId, provider, model, isLive)) return [part];
        withheld++;
        return [];
      });
      if (!withheld) return message;
      const text = `[AppPilot withheld ${withheld} screenshot image(s): disclosure authority is absent or no longer matches this request. Screenshot/tool text retained; use a fresh authorized visual run.]`;
      return { ...message, content: [...content, { type: "text", text }] };
    });
  }

  /** Provider-neutral final defense for serialized data-URI/base64 representations. */
  guardPayload<T>(payload: T, owner: string, sessionId: string, provider: string, model: string, isLive: () => boolean): T {
    const visit = (value: unknown): unknown => {
      if (typeof value === "string") {
        const match = /^data:image\/(?:png|jpeg|webp);base64,([A-Za-z0-9+/=]+)$/i.exec(value);
        if (!match) return value;
        const hash = safeHash(match[1]);
        const row = hash ? (this.#byHash.get(hash) ?? []).find((candidate) => candidate.owner === owner) : undefined;
        if (!row || row.owner !== owner) return value;
        return hash && this.authorize(hash, owner, sessionId, provider, model, isLive) ? value : "[AppPilot screenshot withheld: disclosure authority no longer matches this request]";
      }
      if (Array.isArray(value)) return value.map(visit);
      if (!value || typeof value !== "object") return value;
      const result: Record<string, unknown> = {};
      for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
        if (typeof item === "string" && ["data", "image", "imageData"].includes(key)) {
          const hash = safeHash(item), row = hash ? (this.#byHash.get(hash) ?? []).find((candidate) => candidate.owner === owner) : undefined;
          result[key] = row?.owner === owner && !(hash && this.authorize(hash, owner, sessionId, provider, model, isLive))
            ? "[AppPilot screenshot withheld: disclosure authority no longer matches this request]" : item;
        } else result[key] = visit(item);
      }
      return result;
    };
    return visit(payload) as T;
  }

  provenanceFor(hash: string): ScreenshotProvenance | undefined { return this.#byHash.get(hash)?.at(-1); }
  provenanceForCapture(captureId: string): ScreenshotProvenance | undefined { return this.#records.get(captureId); }
  recordsFor(sessionId: string): ScreenshotProvenance[] { return [...this.#records.values()].filter((row) => row.sessionId === sessionId).map((row) => Object.freeze({ ...row })); }
}

export function imageHash(block: ImageBlock): string | undefined {
  try { return createHash("sha256").update(decodeBoundedPng(block.data)).digest("hex"); } catch { return undefined; }
}
function safeHash(value: string): string | undefined { try { return createHash("sha256").update(decodeBoundedPng(value)).digest("hex"); } catch { return undefined; } }
function isImage(value: unknown): value is ImageBlock { return !!value && typeof value === "object" && (value as { type?: unknown }).type === "image"; }
function decodeBoundedPng(value: unknown): Buffer {
  if (typeof value !== "string" || value.length > 6 * 1024 * 1024 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) throw new TypeError("malformed or oversized screenshot image");
  const bytes = Buffer.from(value, "base64");
  if (!bytes.length || bytes.length > 4 * 1024 * 1024 || bytes.toString("base64") !== value || bytes.length < 24 || bytes.subarray(0, 8).toString("hex") !== "89504e470d0a1a0a") throw new TypeError("invalid bounded PNG screenshot");
  const width = bytes.readUInt32BE(16), height = bytes.readUInt32BE(20);
  if (width < 1 || height < 1 || width > 10000 || height > 10000 || width * height > 40_000_000) throw new TypeError("screenshot dimensions exceed bounds");
  return bytes;
}
function validRecord(value: unknown): value is ScreenshotProvenance {
  if (!value || typeof value !== "object") return false;
  const row = value as ScreenshotProvenance;
  return row.version === 1 && validText(row.captureId, 64) && /^[a-f0-9]{64}$/.test(row.sha256) && validText(row.owner, 128) && validText(row.sessionId, 128) && validText(row.provider, 128) && validText(row.model, 128) && validText(row.termsRef, 256) && Number.isSafeInteger(row.createdAt);
}
function validText(value: unknown, max: number): value is string { return typeof value === "string" && value.length > 0 && value.length <= max && !/[\u0000-\u001f\u007f]/u.test(value); }
