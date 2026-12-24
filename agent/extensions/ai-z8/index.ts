/**
 * ai-z8 provider extension — automatic model discovery.
 *
 * Private, local-only: fetches the model catalog from
 * `GET https://ai-gw.tail9927eb.ts.net/v1/models` (plain OpenAI shape,
 * `{ data: [{ id, … }] }`) through Pi's `refreshModels` hook, so newly
 * published models (e.g. `qwen38-flash-next`, `hy4-flash`) appear without
 * editing `models.json`. The server returns ids only; all metadata comes
 * from the curated table below (unknown ids get safe non-reasoning defaults).
 *
 * Auth is resolved by Pi and handed to `refreshModels` via
 * `context.credential` — this extension never reads `auth.json` and never
 * logs credentials. Successful refreshes are persisted via
 * `context.publish({ persist })` for offline startup; on any failure the
 * cached snapshot (or the curated emergency catalog) is used instead.
 */

import type { ExtensionAPI, ProviderModelConfig } from "@earendil-works/pi-coding-agent";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

export const PROVIDER_ID = "ai-z8";
export const BASE_URL = "https://ai-gw.tail9927eb.ts.net/v1";
export const MODELS_URL = `${BASE_URL}/models`;
/** The unauthenticated probe took ~3.5s, so the timeout must be well above that. */
export const FETCH_TIMEOUT_MS = 10_000;

export const DEFAULT_CONTEXT_WINDOW = 262_144;
export const DEFAULT_MAX_TOKENS = 16_384;

/**
 * Compatibility flags for the ai-z8 OpenAI-compatible endpoint.
 * The legacy registerProvider form has no provider-level compat field, so the
 * same object is attached to every model; models.json keeps a provider-level
 * copy as the composition override.
 */
export const MODEL_COMPAT = {
	supportsReasoningEffort: true,
	thinkingFormat: "openai",
} as const;

// ---------------------------------------------------------------------------
// Curated metadata (the server publishes ids only)
// ---------------------------------------------------------------------------

type ThinkingLevelMap = NonNullable<ProviderModelConfig["thinkingLevelMap"]>;

interface CuratedModel {
	name: string;
	contextWindow: number;
	/** Omitted => Pi default (16384), matching the previous hand-written entries. */
	maxTokens?: number;
	thinkingLevelMap: ThinkingLevelMap;
}

const MUSE_GLIMMER_MAP: ThinkingLevelMap = {
	off: "none",
	minimal: null,
	low: "low",
	medium: "medium",
	high: "high",
	xhigh: "xhigh",
	max: null,
};

/** Thinking maps for the four pre-existing models are copied verbatim from models.json. */
export const CURATED_MODELS: Readonly<Record<string, CuratedModel>> = {
	auto: {
		name: "Auto (current Z8 model)",
		contextWindow: 524_288,
		thinkingLevelMap: {
			off: "low",
			minimal: null,
			low: "low",
			medium: "medium",
			high: "high",
			xhigh: "xhigh",
			max: null,
		},
	},
	qwen4: {
		name: "Qwen4 35B A3B",
		contextWindow: 524_288,
		thinkingLevelMap: {
			off: "none",
			minimal: null,
			low: "low",
			medium: null,
			high: "high",
			xhigh: "xhigh",
			max: null,
		},
	},
	"mistral-5-nano": {
		name: "Mistral 5 Nano",
		contextWindow: 1_048_576,
		thinkingLevelMap: {
			off: "low",
			minimal: null,
			low: "low",
			medium: "high",
			high: "high",
			xhigh: null,
			max: "max",
		},
	},
	"muse-glimmer": {
		name: "Muse Glimmer 1.5",
		contextWindow: 524_288,
		thinkingLevelMap: MUSE_GLIMMER_MAP,
	},
	// New ids: no prior entry — start with the muse-glimmer map, verified live in Step 10.
	"qwen38-flash-next": {
		name: "Qwen3.8 Flash Next",
		contextWindow: 262_144,
		thinkingLevelMap: MUSE_GLIMMER_MAP,
	},
	"hy4-flash": {
		name: "Hy4 Flash",
		contextWindow: 262_144,
		thinkingLevelMap: MUSE_GLIMMER_MAP,
	},
};

// ---------------------------------------------------------------------------
// Parsing and mapping (pure, unit-testable)
// ---------------------------------------------------------------------------

export interface ApiModel {
	id: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPositiveNumber(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value > 0;
}

/** Accepts `{ data: [...] }` or a bare array; dedupes by id with the last entry winning. */
export function parseCatalog(payload: unknown): ApiModel[] {
	const entries = Array.isArray(payload)
		? payload
		: isRecord(payload) && Array.isArray(payload.data)
			? payload.data
			: [];
	const byId = new Map<string, ApiModel>();
	for (const entry of entries) {
		if (!isRecord(entry)) continue;
		const id = entry.id;
		if (typeof id !== "string" || id.length === 0) continue;
		byId.set(id, { id });
	}
	return [...byId.values()];
}

export function toModelConfig(entry: ApiModel): ProviderModelConfig {
	const curated = CURATED_MODELS[entry.id];
	if (curated) {
		return {
			id: entry.id,
			name: curated.name,
			reasoning: true,
			thinkingLevelMap: curated.thinkingLevelMap,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: curated.contextWindow,
			maxTokens: curated.maxTokens ?? DEFAULT_MAX_TOKENS,
			compat: MODEL_COMPAT,
		};
	}
	// Unknown models: deliberately non-reasoning so a model that rejects
	// `reasoning_effort` degrades safely instead of failing requests.
	return {
		id: entry.id,
		name: entry.id,
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: DEFAULT_CONTEXT_WINDOW,
		maxTokens: DEFAULT_MAX_TOKENS,
		compat: MODEL_COMPAT,
	};
}

export function toModelConfigs(entries: readonly ApiModel[]): ProviderModelConfig[] {
	return entries.map(toModelConfig);
}

// ---------------------------------------------------------------------------
// Network
// ---------------------------------------------------------------------------

/** Structural view of the credential Pi hands to `refreshModels`. */
export interface AiZ8Credential {
	type?: string;
	key?: string;
}

export async function fetchAiZ8Catalog(
	credential: AiZ8Credential | undefined,
	signal?: AbortSignal,
	fetchImpl: typeof fetch = fetch,
): Promise<ApiModel[]> {
	const timeout = AbortSignal.timeout(FETCH_TIMEOUT_MS);
	const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
	const headers: Record<string, string> = { accept: "application/json" };
	if (credential?.type === "api_key" && typeof credential.key === "string" && credential.key.length > 0) {
		headers.authorization = `Bearer ${credential.key}`;
	}
	const response = await fetchImpl(MODELS_URL, { headers, signal: combined });
	if (!response.ok) {
		throw new Error(`ai-z8 models request failed with HTTP ${response.status}`);
	}
	return parseCatalog(await response.json());
}

// ---------------------------------------------------------------------------
// Persisted snapshot
// ---------------------------------------------------------------------------

interface StoredSnapshot {
	/** Persisted JSON is untrusted; validated with Array.isArray/parseCachedModel. */
	models?: unknown;
}

function numberOrZero(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function parseCachedModel(value: unknown): ProviderModelConfig | undefined {
	if (!isRecord(value)) return undefined;
	const id = value.id;
	const contextWindow = value.contextWindow;
	const maxTokens = value.maxTokens;
	if (typeof id !== "string" || id.length === 0) return undefined;
	if (!isPositiveNumber(contextWindow) || !isPositiveNumber(maxTokens)) return undefined;
	const reasoning = value.reasoning === true;
	const input = Array.isArray(value.input)
		? value.input.filter((entry): entry is "text" | "image" => entry === "text" || entry === "image")
		: [];
	const cost = isRecord(value.cost)
		? {
				input: numberOrZero(value.cost.input),
				output: numberOrZero(value.cost.output),
				cacheRead: numberOrZero(value.cost.cacheRead),
				cacheWrite: numberOrZero(value.cost.cacheWrite),
			}
		: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
	const model: ProviderModelConfig = {
		id,
		name: typeof value.name === "string" && value.name.length > 0 ? value.name : id,
		reasoning,
		input: input.length > 0 ? input : ["text"],
		cost,
		contextWindow,
		maxTokens,
		...(reasoning && isRecord(value.thinkingLevelMap)
			? { thinkingLevelMap: value.thinkingLevelMap as ThinkingLevelMap }
			: {}),
		...(isRecord(value.compat) ? { compat: value.compat as ProviderModelConfig["compat"] } : {}),
	};
	return model;
}

/** Restores the last persisted catalog, ignoring invalid or older entries. */
export function cachedModels(stored: StoredSnapshot | undefined): ProviderModelConfig[] {
	if (!stored || !Array.isArray(stored.models)) return [];
	const models: ProviderModelConfig[] = [];
	for (const entry of stored.models) {
		const model = parseCachedModel(entry);
		if (model) models.push(model);
	}
	return models;
}

// ---------------------------------------------------------------------------
// Refresh hook and registration
// ---------------------------------------------------------------------------

type ProviderConfigInput = Parameters<ExtensionAPI["registerProvider"]>[1];
type RefreshContext = Parameters<NonNullable<ProviderConfigInput["refreshModels"]>>[0];

/** Last-resort catalog: the six curated models, used before any refresh succeeds. */
export const EMERGENCY_MODELS: ProviderModelConfig[] = Object.keys(CURATED_MODELS).map((id) =>
	toModelConfig({ id }),
);

export async function refreshModels(
	context: RefreshContext,
	fetchImpl: typeof fetch = fetch,
): Promise<ProviderModelConfig[]> {
	const stored = context.stored as StoredSnapshot | undefined;
	const cached = cachedModels(stored);
	const fallback = cached.length > 0 ? cached : EMERGENCY_MODELS;

	if (!context.allowNetwork) return fallback;

	try {
		const entries = await fetchAiZ8Catalog(
			context.credential as AiZ8Credential | undefined,
			context.signal,
			fetchImpl,
		);
		if (entries.length === 0) return fallback;
		const models = toModelConfigs(entries);
		await context.publish({
			persist: { models: models as never, checkedAt: Date.now() },
		});
		return models;
	} catch {
		// Network/parse/auth failure keeps the cached catalog (or emergency fallback).
		return fallback;
	}
}

export default function aiZ8Extension(pi: ExtensionAPI): void {
	pi.registerProvider(PROVIDER_ID, {
		name: PROVIDER_ID,
		baseUrl: BASE_URL,
		apiKey: "$AI_Z8_API_KEY",
		api: "openai-completions",
		models: EMERGENCY_MODELS,
		refreshModels,
	});

	pi.on("session_start", (_event, ctx) => {
		void ctx.modelRegistry
			.refresh({
				allowNetwork: true,
				providers: [PROVIDER_ID],
				signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
			})
			.catch(() => {});
	});

	pi.registerCommand("ai-z8-refresh", {
		description: "Refresh the ai-z8 model catalog from the server",
		handler: async (_args, ctx) => {
			try {
				const result = await ctx.modelRegistry.refresh({
					allowNetwork: true,
					providers: [PROVIDER_ID],
					force: true,
					signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
				});
				const models = ctx.modelRegistry.getAvailable().filter((model) => model.provider === PROVIDER_ID);
				if (result.errors.has(PROVIDER_ID)) {
					ctx.ui.notify(`ai-z8 refresh failed; keeping the current catalog (${models.length} models)`, "error");
				} else {
					ctx.ui.notify(`ai-z8 catalog refreshed: ${models.length} models available`, "info");
				}
			} catch {
				ctx.ui.notify("ai-z8 refresh failed; keeping the current catalog", "error");
			}
		},
	});
}
