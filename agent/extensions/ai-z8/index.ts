/**
 * ai-z8 provider extension — automatic model discovery and metadata detection.
 *
 * Private, local-only: fetches the model catalog from
 * `GET https://ai-gw.tail9927eb.ts.net/v1/models` through Pi's `refreshModels`
 * hook, so newly published models on the basalt ai-server appear without
 * editing `models.json`.
 *
 * Metadata is merged from four sources (in increasing precedence):
 *   1. the reviewed deployment catalog
 *      (`~/Projects/ai-server/deployment/configs/model-catalog.json`, or
 *      `AI_Z8_CATALOG_PATH`), only as an offline/local fallback;
 *   2. the curated table below for the original hand-verified models, only
 *      when the server exposes no reasoning metadata for an id;
 *   3. any metadata fields the server's `/v1/models` entries may expose
 *      (`context_window`, `supported_efforts`, `reasoning`, …);
 *   4. the gateway's authenticated `/model_group/info` response
 *      (`max_input_tokens`, `max_output_tokens`,
 *      `supported_reasoning_efforts`, `supports_reasoning`), which is the
 *      authoritative source for published models.
 * Newly published gateway models therefore reach clients with their context
 * window and thinking levels without editing this file. Ids absent from all
 * four sources get safe, non-reasoning defaults.
 *
 * Auth is resolved by Pi and handed to `refreshModels` via
 * `context.credential` — this extension never reads `auth.json` and never
 * logs credentials. Successful refreshes are persisted via
 * `context.publish({ persist })` for offline startup; on any failure the
 * cached snapshot (or the emergency catalog) is used instead.
 */

import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

import type { ExtensionAPI, ProviderModelConfig } from "@earendil-works/pi-coding-agent";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

export const PROVIDER_ID = "ai-z8";
export const BASE_URL = "https://ai-gw.tail9927eb.ts.net/v1";
export const MODELS_URL = `${BASE_URL}/models`;
/** LiteLLM's per-model-group metadata endpoint (gateway root, not under /v1). */
export const GROUP_INFO_URL = `${BASE_URL.replace(/\/v1$/, "")}/model_group/info`;
/** The unauthenticated probe took ~3.5s, so the timeout must be well above that. */
export const FETCH_TIMEOUT_MS = 10_000;
/** Source of truth written by the reviewed basalt deployment batches. */
export const DEFAULT_CATALOG_PATH = join(homedir(), "Projects/ai-server/deployment/configs/model-catalog.json");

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
// Curated metadata (for models whose exact maps were hand-verified)
// ---------------------------------------------------------------------------

type ChatModelConfig = Extract<ProviderModelConfig, { reasoning: boolean }>;
type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
type ThinkingLevelMap = Partial<Record<ThinkingLevel, string | null>>;

interface CuratedModel {
	name?: string;
	contextWindow?: number;
	/** Omitted => Pi default (16384), matching the previous hand-written entries. */
	maxTokens?: number;
	thinkingLevelMap?: ThinkingLevelMap;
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
// Metadata types, derivation and loading (pure, unit-testable)
// ---------------------------------------------------------------------------

const THINKING_LEVELS: readonly ThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
const EFFORT_ORDER: readonly string[] = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];
const EFFORT_RANK = new Map(EFFORT_ORDER.map((effort, index) => [effort, index]));

/** Normalizes gateway reasoning effort names to the OpenAI-compatible effort vocabulary. */
function normalizeEffort(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const effort = value.trim().toLowerCase();
	if (effort === "off" || effort === "disabled") return "none";
	if (EFFORT_RANK.has(effort)) return effort;
	return undefined;
}

function effortsList(value: unknown): string[] {
	if (!Array.isArray(value)) return [];
	const seen = new Set<string>();
	for (const entry of value) {
		const effort = normalizeEffort(entry);
		if (effort && effort !== "none") seen.add(effort);
	}
	return [...seen].sort((a, b) => (EFFORT_RANK.get(a) ?? 0) - (EFFORT_RANK.get(b) ?? 0));
}

function hasNoneEffort(value: unknown): boolean {
	return Array.isArray(value) && value.some((entry) => normalizeEffort(entry) === "none");
}

/**
 * Derives Pi's thinkingLevelMap from a model's supported reasoning efforts.
 * Unsupported levels fall back to the nearest supported effort rather than
 * `null`, so Pi thinking levels never fail on a narrower template (e.g.
 * hy41-flash supports only `high` and `none`).
 */
export function thinkingMapFromEfforts(supported: unknown, defaultEffort?: unknown): ThinkingLevelMap {
	const efforts = effortsList(supported);
	if (efforts.length === 0) {
		return { off: "none", minimal: "low", low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "xhigh" };
	}
	const maxRank = EFFORT_RANK.get(efforts[efforts.length - 1]!) ?? 4;
	const noneSupported = hasNoneEffort(supported);
	const anchor = Math.max(2, EFFORT_RANK.get(normalizeEffort(defaultEffort) ?? "") ?? maxRank);
	const map = {} as ThinkingLevelMap;
	for (const level of THINKING_LEVELS) {
		if (level === "off") {
			map.off = noneSupported ? "none" : (efforts[0] as ThinkingLevelMap["off"]);
			continue;
		}
		const rank = EFFORT_RANK.get(level) ?? anchor;
		let best = efforts[0]!;
		for (const effort of efforts) {
			const candidateRank = EFFORT_RANK.get(effort) ?? rank;
			if (Math.abs(candidateRank - rank) < Math.abs((EFFORT_RANK.get(best) ?? rank) - rank)) {
				best = effort;
			}
		}
		map[level] = best as ThinkingLevelMap[ThinkingLevel];
	}
	return map;
}

/** Optional metadata fields exposed by the server or the deployment catalog. */
export interface ModelMetadata {
	name?: string;
	contextWindow?: number;
	maxTokens?: number;
	reasoning?: boolean;
	supportedEfforts?: unknown;
	defaultEffort?: string;
	input?: ("text" | "image")[];
}

export type CatalogMetadata = Readonly<Record<string, ModelMetadata>>;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPositiveNumber(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function firstPositive(source: Record<string, unknown>, keys: readonly string[]): number | undefined {
	for (const key of keys) {
		if (isPositiveNumber(source[key])) return source[key] as number;
	}
	return undefined;
}

function firstString(source: Record<string, unknown>, keys: readonly string[]): string | undefined {
	for (const key of keys) {
		const value = source[key];
		if (typeof value === "string" && value.length > 0) return value;
	}
	return undefined;
}

function parseInput(value: unknown): ("text" | "image")[] | undefined {
	if (!Array.isArray(value)) return undefined;
	const input = value.filter((entry): entry is "text" | "image" => entry === "text" || entry === "image");
	return input.length > 0 ? input : undefined;
}

/** Reads metadata fields from a `/v1/models` entry; unknown fields are ignored. */
function metadataFromApiEntry(entry: Record<string, unknown>): ModelMetadata {
	const supportedEfforts =
		entry.supported_efforts ?? entry.reasoning_efforts ?? entry.thinking_levels ?? entry.efforts;
	return {
		name: firstString(entry, ["name", "display_name", "title"]),
		contextWindow: firstPositive(entry, ["context_window", "context_length", "max_model_len", "max_context"]),
		maxTokens: firstPositive(entry, ["max_tokens", "max_output_tokens", "max_completion_tokens"]),
		reasoning: typeof entry.reasoning === "boolean"
			? entry.reasoning
			: typeof entry.supports_reasoning === "boolean"
				? entry.supports_reasoning
				: undefined,
		supportedEfforts,
		defaultEffort: normalizeEffort(firstString(entry, ["default_effort", "reasoning_effort"])),
		input: parseInput(entry.input ?? entry.modalities),
	};
}

function hasMetadata(value: ModelMetadata): boolean {
	return value.name !== undefined ||
		value.contextWindow !== undefined ||
		value.maxTokens !== undefined ||
		value.reasoning !== undefined ||
		value.supportedEfforts !== undefined ||
		value.defaultEffort !== undefined ||
		value.input !== undefined;
}

/** Reads metadata from a LiteLLM `/model_group/info` row. */
function metadataFromGroupInfoEntry(entry: Record<string, unknown>): ModelMetadata {
	const supportedEfforts =
		entry.supported_reasoning_efforts ?? entry.supported_efforts ?? entry.reasoning_effort_levels;
	const hasEffortsArray = Array.isArray(supportedEfforts);
	const reasoning = typeof entry.supports_reasoning === "boolean" && (entry.supports_reasoning || hasEffortsArray)
		? entry.supports_reasoning
		: hasEffortsArray
			? effortsList(supportedEfforts).length > 0
			: undefined;
	return {
		name: firstString(entry, ["display_name", "name", "title"]),
		contextWindow: firstPositive(entry, ["max_input_tokens", "context_window", "context_length", "max_model_len"]),
		maxTokens: firstPositive(entry, ["max_output_tokens", "max_tokens"]),
		reasoning,
		supportedEfforts,
		input: parseInput(entry.input ?? entry.modalities),
	};
}

/**
 * Parses the gateway's authenticated `/model_group/info` response into
 * metadata keyed by model id (`model_group`). Undeclared fields stay absent so
 * local fallbacks can still apply for older gateways.
 */
export function parseModelGroupInfo(payload: unknown): CatalogMetadata {
	const entries = Array.isArray(payload)
		? payload
		: isRecord(payload) && Array.isArray(payload.data)
			? payload.data
			: [];
	const byId: Record<string, ModelMetadata> = {};
	for (const entry of entries) {
		if (!isRecord(entry)) continue;
		const id = entry.model_group ?? entry.id;
		if (typeof id !== "string" || id.length === 0) continue;
		const metadata = metadataFromGroupInfoEntry(entry);
		if (hasMetadata(metadata)) byId[id] = metadata;
	}
	return byId;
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
		const metadata = metadataFromApiEntry(entry);
		byId.set(id, hasMetadata(metadata) ? { id, metadata } : { id });
	}
	return [...byId.values()];
}

/**
 * Parses `deployment/configs/model-catalog.json` (the catalog published to the
 * gateway by the reviewed deploy batches) into metadata keyed by model id.
 */
export function parseDeploymentCatalog(payload: unknown): CatalogMetadata {
	const entries = Array.isArray(payload)
		? payload
		: isRecord(payload) && Array.isArray(payload.models)
			? payload.models
			: isRecord(payload) && Array.isArray(payload.data)
				? payload.data
				: [];
	const byId: Record<string, ModelMetadata> = {};
	for (const entry of entries) {
		if (!isRecord(entry) || typeof entry.id !== "string" || entry.id.length === 0) continue;
		const supportedEfforts = entry.supported_efforts ?? entry.reasoning_efforts;
		const reasoning = typeof entry.reasoning === "boolean"
			? entry.reasoning
			: effortsList(supportedEfforts).length > 0 ? true : undefined;
		byId[entry.id] = {
			name: firstString(entry, ["name", "display_name"]),
			contextWindow: firstPositive(entry, ["context_length", "context_window", "max_model_len"]),
			maxTokens: firstPositive(entry, ["max_tokens", "max_output_tokens"]),
			reasoning,
			supportedEfforts,
			defaultEffort: normalizeEffort(firstString(entry, ["default_effort"])),
			input: parseInput(entry.input ?? entry.modalities),
		};
	}
	return byId;
}

/** Reads the local deployment catalog; missing or malformed files yield `{}`. */
export async function readDeploymentCatalog(path = process.env.AI_Z8_CATALOG_PATH ?? DEFAULT_CATALOG_PATH): Promise<CatalogMetadata> {
	try {
		return parseDeploymentCatalog(JSON.parse(await readFile(path, "utf8")));
	} catch {
		return {};
	}
}

function readDeploymentCatalogSync(path = process.env.AI_Z8_CATALOG_PATH ?? DEFAULT_CATALOG_PATH): CatalogMetadata {
	try {
		return parseDeploymentCatalog(JSON.parse(readFileSync(path, "utf8")));
	} catch {
		return {};
	}
}

export interface ApiModel {
	id: string;
	metadata?: ModelMetadata;
}

function mergeMetadata(...layers: (ModelMetadata | undefined)[]): ModelMetadata {
	const merged: ModelMetadata = {};
	for (const layer of layers) {
		if (!layer) continue;
		if (layer.name !== undefined) merged.name = layer.name;
		if (layer.contextWindow !== undefined) merged.contextWindow = layer.contextWindow;
		if (layer.maxTokens !== undefined) merged.maxTokens = layer.maxTokens;
		if (layer.reasoning !== undefined) merged.reasoning = layer.reasoning;
		if (layer.supportedEfforts !== undefined) merged.supportedEfforts = layer.supportedEfforts;
		if (layer.defaultEffort !== undefined) merged.defaultEffort = layer.defaultEffort;
		if (layer.input !== undefined) merged.input = layer.input;
	}
	return merged;
}

export function toModelConfig(entry: ApiModel, catalog: CatalogMetadata = {}): ChatModelConfig {
	const curated = CURATED_MODELS[entry.id];
	const metadata = mergeMetadata(catalog[entry.id], {
		name: curated?.name,
		contextWindow: curated?.contextWindow,
		maxTokens: curated?.maxTokens,
		supportedEfforts: curated?.thinkingLevelMap ? EFFORT_ORDER : undefined,
		reasoning: curated ? true : undefined,
	}, entry.metadata);

	const explicitEfforts = metadata.supportedEfforts !== undefined;
	const reasoning = metadata.reasoning ?? (explicitEfforts ? effortsList(metadata.supportedEfforts).length > 0 : false);
	const serverDeclaredReasoning =
		entry.metadata?.reasoning !== undefined || entry.metadata?.supportedEfforts !== undefined;
	const thinkingLevelMap = serverDeclaredReasoning
		? (reasoning ? thinkingMapFromEfforts(metadata.supportedEfforts, metadata.defaultEffort) : undefined)
		: curated?.thinkingLevelMap
			?? (reasoning ? thinkingMapFromEfforts(metadata.supportedEfforts, metadata.defaultEffort) : undefined);

	return {
		id: entry.id,
		name: metadata.name ?? entry.id,
		reasoning,
		...(thinkingLevelMap ? { thinkingLevelMap } : {}),
		input: metadata.input ?? ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: metadata.contextWindow ?? DEFAULT_CONTEXT_WINDOW,
		maxTokens: metadata.maxTokens ?? DEFAULT_MAX_TOKENS,
		compat: MODEL_COMPAT,
	};
}

export function toModelConfigs(entries: readonly ApiModel[], catalog: CatalogMetadata = {}): ChatModelConfig[] {
	return entries.map((entry) => toModelConfig(entry, catalog));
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

export async function fetchAiZ8ModelGroups(
	credential: AiZ8Credential | undefined,
	signal?: AbortSignal,
	fetchImpl: typeof fetch = fetch,
): Promise<CatalogMetadata> {
	const timeout = AbortSignal.timeout(FETCH_TIMEOUT_MS);
	const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
	const headers: Record<string, string> = { accept: "application/json" };
	if (credential?.type === "api_key" && typeof credential.key === "string" && credential.key.length > 0) {
		headers.authorization = `Bearer ${credential.key}`;
	}
	const response = await fetchImpl(GROUP_INFO_URL, { headers, signal: combined });
	if (!response.ok) {
		throw new Error(`ai-z8 model_group info request failed with HTTP ${response.status}`);
	}
	return parseModelGroupInfo(await response.json());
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

function parseCachedModel(value: unknown): ChatModelConfig | undefined {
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
	const model: ChatModelConfig = {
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
		...(isRecord(value.compat) ? { compat: value.compat as ChatModelConfig["compat"] } : {}),
	};
	return model;
}

/** Restores the last persisted catalog, ignoring invalid or older entries. */
export function cachedModels(stored: StoredSnapshot | undefined): ChatModelConfig[] {
	if (!stored || !Array.isArray(stored.models)) return [];
	const models: ChatModelConfig[] = [];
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

/** Last-resort catalog: curated models plus any model in the deployment catalog. */
export function emergencyModels(catalog: CatalogMetadata = readDeploymentCatalogSync()): ChatModelConfig[] {
	const ids = [...Object.keys(CURATED_MODELS)];
	for (const id of Object.keys(catalog)) {
		if (!ids.includes(id)) ids.push(id);
	}
	return toModelConfigs(ids.map((id) => ({ id })), catalog);
}

export const EMERGENCY_MODELS: ChatModelConfig[] = emergencyModels();

export async function refreshModels(
	context: RefreshContext,
	fetchImpl: typeof fetch = fetch,
	catalogReader: () => Promise<CatalogMetadata> = readDeploymentCatalog,
): Promise<ProviderModelConfig[]> {
	const stored = context.stored as StoredSnapshot | undefined;
	const cached = cachedModels(stored);
	const fallback = cached.length > 0 ? cached : EMERGENCY_MODELS;

	if (!context.allowNetwork) return fallback;

	try {
		const [entries, catalog, groupMetadata] = await Promise.all([
			fetchAiZ8Catalog(
				context.credential as AiZ8Credential | undefined,
				context.signal,
				fetchImpl,
			),
			catalogReader(),
			// Model-group discovery is best effort: older gateways return 404 or
			// ids-only catalogues, and the local fallbacks still cover those.
			fetchAiZ8ModelGroups(
				context.credential as AiZ8Credential | undefined,
				context.signal,
				fetchImpl,
			).catch(() => ({}) as CatalogMetadata),
		]);
		if (entries.length === 0) return fallback;
		const enriched = entries.map((entry) => {
			const metadata = mergeMetadata(entry.metadata, groupMetadata[entry.id]);
			return hasMetadata(metadata) ? { id: entry.id, metadata } : { id: entry.id };
		});
		const models = toModelConfigs(enriched, catalog);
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
	// Auth comes from models.json (or a stored credential via /login). Leaving
	// `apiKey` unset here avoids shadowing the configured key with an env var
	// that may not exist.
	pi.registerProvider(PROVIDER_ID, {
		name: PROVIDER_ID,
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
