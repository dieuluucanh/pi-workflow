/**
 * CommandCode provider extension.
 *
 * Discovers the full model catalog from the public Provider API endpoint
 * `GET https://api.commandcode.ai/provider/v1/models`, which returns each
 * model's `id`, `name`, `context_length`, and `supported_endpoints`.
 *
 * The catalog is refreshed through Pi's `refreshModels` hook, persisted in the
 * provider-scoped models store, and restored on offline startup. New models
 * require no code change: every valid catalog entry is registered.
 */

import type { ExtensionAPI, ProviderModelConfig } from "@earendil-works/pi-coding-agent";

export const PROVIDER_ID = "command-code";
export const BASE_URL = "https://api.commandcode.ai/provider/v1";
export const MODELS_URL = `${BASE_URL}/models`;
/** Anthropic clients append `/v1/messages`, so this wire needs the bare host path. */
export const ANTHROPIC_BASE_URL = BASE_URL.replace(/\/v1\/?$/, "");

/** Conservative fallback when neither the catalog nor the cache reports a context window. */
export const DEFAULT_CONTEXT_WINDOW = 262_144;
export const DEFAULT_MAX_OUTPUT = 65_536;
export const FETCH_TIMEOUT_MS = 10_000;

export type CommandCodeApi = "openai-completions" | "openai-responses" | "anthropic-messages";

const COMMAND_CODE_APIS: readonly string[] = [
	"openai-completions",
	"openai-responses",
	"anthropic-messages",
];

export interface ApiModel {
	id: string;
	name?: string;
	context_length?: number;
	supported_endpoints?: string[];
}

type ChatModelConfig = Extract<ProviderModelConfig, { reasoning: boolean }>;

interface CuratedModel {
	name?: string;
	api?: CommandCodeApi;
	reasoning?: boolean;
	thinkingLevelMap?: ChatModelConfig["thinkingLevelMap"];
	input?: ChatModelConfig["input"];
	cost?: ChatModelConfig["cost"];
	contextWindow?: number;
	maxTokens?: number;
	compat?: ChatModelConfig["compat"];
}

/**
 * Metadata the catalog does not publish. Unknown models get conservative
 * defaults instead of a guess; entries here only refine known behaviour.
 */
export const CURATED_MODELS: Readonly<Record<string, CuratedModel>> = {
	"deepseek/deepseek-v4.1-flash": {
		name: "DeepSeek V4.1 Flash (CommandCode)",
		reasoning: true,
		thinkingLevelMap: {
			off: "off",
			minimal: null,
			low: "low",
			medium: null,
			high: "high",
			xhigh: null,
			max: "max",
		},
		input: ["text", "image"],
		cost: { input: 0.15, output: 0.6, cacheRead: 0.003, cacheWrite: 0 },
		maxTokens: 65_536,
		compat: {
			supportsStore: false,
			supportsDeveloperRole: false,
			supportsReasoningEffort: true,
			thinkingFormat: "openai",
			maxTokensField: "max_tokens",
		},
	},
};

// ---------------------------------------------------------------------------
// Parsing and mapping (pure, unit-testable)
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isPositiveNumber(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function parseApiModel(value: unknown): ApiModel | undefined {
	if (!isRecord(value)) return undefined;
	const id = value.id;
	if (typeof id !== "string" || id.length === 0) return undefined;
	const name = typeof value.name === "string" && value.name.length > 0 ? value.name : undefined;
	const contextLength = isPositiveNumber(value.context_length) ? value.context_length : undefined;
	const endpoints = Array.isArray(value.supported_endpoints)
		? value.supported_endpoints.filter((entry): entry is string => typeof entry === "string")
		: undefined;
	return {
		id,
		...(name ? { name } : {}),
		...(contextLength !== undefined ? { context_length: contextLength } : {}),
		...(endpoints && endpoints.length > 0 ? { supported_endpoints: endpoints } : {}),
	};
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
		const model = parseApiModel(entry);
		if (model) byId.set(model.id, model);
	}
	return [...byId.values()];
}

/** Picks the wire the catalog advertises for this model. */
export function apiForModel(entry: Pick<ApiModel, "supported_endpoints">): CommandCodeApi {
	const endpoints = entry.supported_endpoints ?? [];
	if (endpoints.includes("/chat/completions")) return "openai-completions";
	if (endpoints.includes("/responses")) return "openai-responses";
	if (endpoints.includes("/messages")) return "anthropic-messages";
	return "openai-completions";
}

export function baseUrlForApi(api: CommandCodeApi): string {
	return api === "anthropic-messages" ? ANTHROPIC_BASE_URL : BASE_URL;
}

/** Reported context wins; then the last cached value; then a curated value; then the 256K fallback. */
export function contextWindowFor(
	entry: Pick<ApiModel, "id" | "context_length">,
	cachedContextWindow?: number,
	curated: CuratedModel | undefined = CURATED_MODELS[entry.id],
): number {
	if (isPositiveNumber(entry.context_length)) return entry.context_length;
	if (isPositiveNumber(cachedContextWindow)) return cachedContextWindow;
	if (isPositiveNumber(curated?.contextWindow)) return curated.contextWindow;
	return DEFAULT_CONTEXT_WINDOW;
}

function compatFor(
	api: CommandCodeApi,
	reasoning: boolean,
	curated?: ChatModelConfig["compat"],
): ChatModelConfig["compat"] | undefined {
	if (curated) return curated;
	if (api === "anthropic-messages") return undefined;
	const base = {
		supportsStore: false,
		supportsDeveloperRole: false,
		maxTokensField: "max_tokens" as const,
	};
	return reasoning
		? { ...base, supportsReasoningEffort: true, thinkingFormat: "openai" }
		: base;
}

export function toModelConfig(entry: ApiModel, cachedContextWindow?: number): ProviderModelConfig {
	const curated = CURATED_MODELS[entry.id];
	const api = curated?.api ?? apiForModel(entry);
	const contextWindow = contextWindowFor(entry, cachedContextWindow, curated);
	const maxTokens = Math.max(1, Math.min(contextWindow, curated?.maxTokens ?? DEFAULT_MAX_OUTPUT));
	const reasoning = curated?.reasoning === true;
	const compat = compatFor(api, reasoning, curated?.compat);
	const model: ChatModelConfig & { provider: string } = {
		type: "chat",
		provider: PROVIDER_ID,
		id: entry.id,
		name: curated?.name ?? entry.name ?? entry.id,
		api,
		baseUrl: baseUrlForApi(api),
		reasoning,
		input: curated?.input ?? ["text"],
		cost: curated?.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow,
		maxTokens,
		...(reasoning && curated?.thinkingLevelMap ? { thinkingLevelMap: curated.thinkingLevelMap } : {}),
		...(compat ? { compat } : {}),
	};
	return model;
}

export function toModelConfigs(
	entries: readonly ApiModel[],
	cachedContextWindows?: ReadonlyMap<string, number>,
): ProviderModelConfig[] {
	return entries.map((entry) => toModelConfig(entry, cachedContextWindows?.get(entry.id)));
}

// ---------------------------------------------------------------------------
// Network
// ---------------------------------------------------------------------------

/** Fetches the public catalog. Discovery needs no credentials. */
export async function fetchCommandCodeCatalog(signal?: AbortSignal): Promise<ApiModel[]> {
	const timeout = AbortSignal.timeout(FETCH_TIMEOUT_MS);
	const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
	const response = await fetch(MODELS_URL, {
		headers: { accept: "application/json" },
		signal: combined,
	});
	if (!response.ok) {
		throw new Error(`CommandCode models request failed with HTTP ${response.status}`);
	}
	return parseCatalog(await response.json());
}

// ---------------------------------------------------------------------------
// Persisted snapshot
// ---------------------------------------------------------------------------

interface StoredSnapshot {
	models?: readonly unknown[];
}

function isCommandCodeApi(value: unknown): value is CommandCodeApi {
	return typeof value === "string" && COMMAND_CODE_APIS.includes(value);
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
	const api = isCommandCodeApi(value.api) ? value.api : "openai-completions";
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
	const model: ChatModelConfig & { provider: string } = {
		type: "chat",
		provider: PROVIDER_ID,
		id,
		name: typeof value.name === "string" && value.name.length > 0 ? value.name : id,
		api,
		baseUrl:
			typeof value.baseUrl === "string" && value.baseUrl.length > 0
				? value.baseUrl
				: baseUrlForApi(api),
		reasoning,
		input: input.length > 0 ? input : ["text"],
		cost,
		contextWindow,
		maxTokens,
		...(reasoning && isRecord(value.thinkingLevelMap)
			? { thinkingLevelMap: value.thinkingLevelMap as ChatModelConfig["thinkingLevelMap"] }
			: {}),
		...(isRecord(value.compat) ? { compat: value.compat as ChatModelConfig["compat"] } : {}),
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

export function cachedContextWindows(stored: StoredSnapshot | undefined): Map<string, number> {
	const windows = new Map<string, number>();
	if (!stored || !Array.isArray(stored.models)) return windows;
	for (const entry of stored.models) {
		if (!isRecord(entry)) continue;
		if (typeof entry.id !== "string") continue;
		if (isPositiveNumber(entry.contextWindow)) windows.set(entry.id, entry.contextWindow);
	}
	return windows;
}

// ---------------------------------------------------------------------------
// Refresh hook and registration
// ---------------------------------------------------------------------------

type ProviderConfigInput = Parameters<ExtensionAPI["registerProvider"]>[1];
type RefreshContext = Parameters<NonNullable<ProviderConfigInput["refreshModels"]>>[0];

/** Last-resort entry when neither the catalog nor a cached snapshot is available. */
export const EMERGENCY_MODELS: ProviderModelConfig[] = [
	toModelConfig({
		id: "deepseek/deepseek-v4.1-flash",
		name: "DeepSeek V4.1 Flash",
		context_length: 1_000_000,
		supported_endpoints: ["/chat/completions"],
	}),
];

export async function refreshModels(context: RefreshContext): Promise<ProviderModelConfig[]> {
	const stored = context.stored as StoredSnapshot | undefined;
	const cached = cachedModels(stored);
	const fallback = cached.length > 0 ? cached : EMERGENCY_MODELS;

	if (!context.allowNetwork) return fallback;

	try {
		const entries = await fetchCommandCodeCatalog(context.signal);
		if (entries.length === 0) return fallback;
		const models = toModelConfigs(entries, cachedContextWindows(stored));
		await context.publish({
			persist: { models: models as never, checkedAt: Date.now() },
		});
		return models;
	} catch {
		// Network/parse failure keeps the cached catalog (or emergency fallback).
		return fallback;
	}
}

export default function commandCodeExtension(pi: ExtensionAPI): void {
	pi.registerProvider(PROVIDER_ID, {
		name: "Command-Code",
		baseUrl: BASE_URL,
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
}
