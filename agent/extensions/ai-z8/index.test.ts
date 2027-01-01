import assert from "node:assert/strict";
import { test } from "node:test";

import type { ProviderModelConfig } from "@earendil-works/pi-coding-agent";

import {
	CURATED_MODELS,
	EMERGENCY_MODELS,
	MODELS_URL,
	cachedModels,
	parseCatalog,
	refreshModels,
	toModelConfig,
	toModelConfigs,
} from "./index.ts";

type ChatModel = Extract<ProviderModelConfig, { reasoning: boolean }>;

function asChat(model: ProviderModelConfig): ChatModel {
	return model as ChatModel;
}

function compatFlags(model: ChatModel): Record<string, unknown> {
	return (model.compat ?? {}) as unknown as Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// parseCatalog
// ---------------------------------------------------------------------------

test("parseCatalog accepts {data} and bare array, drops invalid ids, dedupes", () => {
	const fromData = parseCatalog({
		data: [
			{ id: "a" },
			{ name: "missing id" },
			null,
			42,
			{ id: "" },
			{ id: "a" },
			{ id: "b" },
		],
	});
	assert.deepEqual(
		fromData.map((m) => m.id),
		["a", "b"],
	);

	const bare = parseCatalog([{ id: "x" }, { id: "y" }]);
	assert.deepEqual(
		bare.map((m) => m.id),
		["x", "y"],
	);

	assert.deepEqual(parseCatalog({}), []);
	assert.deepEqual(parseCatalog({ data: "not-an-array" }), []);
	assert.deepEqual(parseCatalog(null), []);
	assert.deepEqual(parseCatalog("nope"), []);
	assert.deepEqual(parseCatalog(undefined), []);
});

test("parseCatalog ignores unknown fields and only keeps id", () => {
	const [entry] = parseCatalog({ data: [{ id: "m1", context_length: 999, weird: true }] });
	assert.deepEqual(entry, { id: "m1" });
});

// ---------------------------------------------------------------------------
// toModelConfig / curated metadata
// ---------------------------------------------------------------------------

test("every curated id is reasoning, text-only, zero-cost, with its decided window", () => {
	const expectedWindows: Record<string, number> = {
		auto: 524_288,
		qwen4: 524_288,
		"mistral-5-nano": 1_048_576,
		"muse-glimmer": 524_288,
		"qwen38-flash-next": 262_144,
		"hy4-flash": 262_144,
		"hy41-flash": 262_144,
	};

	for (const [id, window] of Object.entries(expectedWindows)) {
		const model = asChat(toModelConfig({ id }));
		assert.equal(model.id, id);
		assert.equal(model.reasoning, true, `${id} should be reasoning`);
		assert.deepEqual(model.input, ["text"], `${id} text-only`);
		assert.equal(model.contextWindow, window, `${id} context window`);
		assert.equal(model.cost.input, 0);
		assert.equal(model.cost.output, 0);
		assert.equal(model.cost.cacheRead, 0);
		assert.equal(model.cost.cacheWrite, 0);
		assert.ok(model.thinkingLevelMap, `${id} has a thinking level map`);
		const compat = compatFlags(model);
		assert.equal(compat.supportsReasoningEffort, true);
		assert.equal(compat.thinkingFormat, "openai");
	}

	assert.equal(EMERGENCY_MODELS.length, Object.keys(CURATED_MODELS).length);
	assert.deepEqual(
		EMERGENCY_MODELS.map((m) => m.id),
		Object.keys(CURATED_MODELS),
	);
});

test("the four pre-existing ids keep their verbatim thinkingLevelMap values", () => {
	const mapFor = (id: string) => asChat(toModelConfig({ id })).thinkingLevelMap;

	assert.deepEqual(mapFor("auto"), {
		off: "low", minimal: null, low: "low", medium: "medium",
		high: "high", xhigh: "xhigh", max: null,
	});
	assert.deepEqual(mapFor("qwen4"), {
		off: "none", minimal: null, low: "low", medium: null,
		high: "high", xhigh: "xhigh", max: null,
	});
	assert.deepEqual(mapFor("mistral-5-nano"), {
		off: "low", minimal: null, low: "low", medium: "high",
		high: "high", xhigh: null, max: "max",
	});
	assert.deepEqual(mapFor("muse-glimmer"), {
		off: "none", minimal: null, low: "low", medium: "medium",
		high: "high", xhigh: "xhigh", max: null,
	});
});

test("hy41-flash is curated reasoning with only off and high visible", () => {
	const model = asChat(toModelConfig({ id: "hy41-flash" }));
	assert.equal(model.reasoning, true);
	assert.equal(model.contextWindow, 262_144);
	assert.deepEqual(model.thinkingLevelMap, {
		off: "none",
		minimal: null,
		low: null,
		medium: null,
		high: "high",
		xhigh: null,
		max: null,
	});
	const compat = compatFlags(model);
	assert.equal(compat.supportsReasoningEffort, true);
	assert.equal(compat.thinkingFormat, "openai");
});

test("unknown ids get safe non-reasoning defaults", () => {
	const model = asChat(toModelConfig({ id: "some-future-model-2027" }));
	assert.equal(model.name, "some-future-model-2027");
	assert.equal(model.reasoning, false);
	assert.deepEqual(model.input, ["text"]);
	assert.equal(model.contextWindow, 262_144);
	assert.equal(model.maxTokens, 16_384);
	assert.equal(model.thinkingLevelMap, undefined);
	assert.equal(model.cost.input, 0);
	const compat = compatFlags(model);
	assert.equal(compat.supportsReasoningEffort, true);
});

test("toModelConfigs maps a list", () => {
	const models = toModelConfigs([{ id: "auto" }, { id: "brand-new" }]);
	assert.equal(models.length, 2);
	assert.equal(models[0]?.id, "auto");
	assert.equal(models[1]?.id, "brand-new");
});

// ---------------------------------------------------------------------------
// cachedModels
// ---------------------------------------------------------------------------

test("cachedModels round-trips a persisted snapshot", () => {
	const stored = { models: toModelConfigs([{ id: "auto" }, { id: "hy4-flash" }]) };
	const restored = cachedModels(stored);
	assert.deepEqual(
		restored.map((m) => m.id),
		["auto", "hy4-flash"],
	);
	const auto = asChat(restored[0]!);
	assert.equal(auto.reasoning, true);
	assert.equal(auto.contextWindow, 524_288);
	assert.ok(auto.thinkingLevelMap);
});

test("cachedModels ignores invalid entries and empty input", () => {
	const restored = cachedModels({
		models: [
			null,
			42,
			{ id: "no-context-window" },
			{ id: "bad-window", contextWindow: -1, maxTokens: 1000 },
			{ id: "bad-max-tokens", contextWindow: 1000, maxTokens: 0 },
			{ id: "good", contextWindow: 10_000, maxTokens: 1_000 },
		],
	});
	assert.deepEqual(
		restored.map((m) => m.id),
		["good"],
	);
	assert.deepEqual(cachedModels(undefined), []);
	assert.deepEqual(cachedModels({}), []);
	assert.deepEqual(cachedModels({ models: "nope" }), []);
});

// ---------------------------------------------------------------------------
// refreshModels
// ---------------------------------------------------------------------------

interface MockHeaders {
	authorization?: string;
	[key: string]: string | undefined;
}
interface MockInit {
	headers?: MockHeaders;
	signal?: AbortSignal;
}
interface MockResponse {
	ok: boolean;
	status?: number;
	json: () => Promise<unknown>;
}
type MockFetch = (url: string, init?: MockInit) => Promise<MockResponse>;

function asFetch(fn: MockFetch): typeof fetch {
	return fn as unknown as typeof fetch;
}

function makeContext(overrides: Record<string, unknown> = {}): any {
	return {
		allowNetwork: true,
		signal: new AbortController().signal,
		stored: undefined,
		credential: undefined,
		publish: async () => true,
		...overrides,
	};
}

test("refreshModels offline returns cached snapshot, then emergency, without fetching", async () => {
	let fetchCalled = false;
	const noFetch = asFetch(async () => {
		fetchCalled = true;
		throw new Error("must not fetch offline");
	});

	const emergency = await refreshModels(makeContext({ allowNetwork: false }), noFetch);
	assert.equal(fetchCalled, false);
	assert.equal(emergency.length, EMERGENCY_MODELS.length);
	assert.deepEqual(
		emergency.map((m) => m.id),
		EMERGENCY_MODELS.map((m) => m.id),
	);

	const cached = { models: toModelConfigs([{ id: "auto" }]) };
	const fromCache = await refreshModels(
		makeContext({ allowNetwork: false, stored: cached }),
		noFetch,
	);
	assert.equal(fetchCalled, false);
	assert.deepEqual(
		fromCache.map((m) => m.id),
		["auto"],
	);
});

test("refreshModels falls back to emergency on HTTP error and network throw, without publishing", async () => {
	const http401 = asFetch(async () => ({
		ok: false,
		status: 401,
		json: async () => ({}),
	}));

	let publishCalls = 0;
	const publish = async () => {
		publishCalls += 1;
		return true;
	};

	const onHttpError = await refreshModels(
		makeContext({ publish, credential: { type: "api_key", key: "k" } }),
		http401,
	);
	assert.equal(onHttpError.length, EMERGENCY_MODELS.length);
	assert.equal(publishCalls, 0);

	const networkDown = asFetch(async () => {
		throw new Error("network down");
	});
	const onThrow = await refreshModels(
		makeContext({ publish, credential: { type: "api_key", key: "k" } }),
		networkDown,
	);
	assert.equal(onThrow.length, EMERGENCY_MODELS.length);
	assert.equal(publishCalls, 0);
});

test("refreshModels returns cached snapshot on failure when one exists", async () => {
	const fail = asFetch(async () => ({ ok: false, status: 500, json: async () => ({}) }));
	const stored = { models: toModelConfigs([{ id: "muse-glimmer" }]) };

	const result = await refreshModels(
		makeContext({ stored, credential: { type: "api_key", key: "k" } }),
		fail,
	);
	assert.deepEqual(
		result.map((m) => m.id),
		["muse-glimmer"],
	);
});

test("refreshModels success maps server ids, sends auth, and persists the snapshot", async () => {
	let capturedUrl = "";
	let capturedHeaders: MockHeaders | undefined;
	const okFetch = asFetch(async (url, init) => {
		capturedUrl = url;
		capturedHeaders = init?.headers;
		return {
			ok: true,
			status: 200,
			json: async () => ({ data: [{ id: "auto" }, { id: "brand-new-2027" }] }),
		};
	});

	const publications: Array<{ persist?: { models?: unknown[]; checkedAt?: number } }> = [];
	const publish = async (pub: { persist?: { models?: unknown[]; checkedAt?: number } }) => {
		publications.push(pub);
		return true;
	};

	const result = await refreshModels(
		makeContext({ publish, credential: { type: "api_key", key: "secret-key" } }),
		okFetch,
	);

	assert.equal(capturedUrl, MODELS_URL);
	assert.equal(capturedHeaders?.authorization, "Bearer secret-key");

	assert.deepEqual(
		result.map((m) => m.id),
		["auto", "brand-new-2027"],
	);
	assert.equal(asChat(result[0]!).reasoning, true);
	assert.equal(asChat(result[0]!).contextWindow, 524_288);
	assert.equal(asChat(result[1]!).reasoning, false);
	assert.equal(asChat(result[1]!).contextWindow, 262_144);

	assert.equal(publications.length, 1);
	const persist = publications[0]?.persist;
	assert.ok(persist);
	assert.equal(persist?.models?.length, 2);
	assert.equal(typeof persist?.checkedAt, "number");
});

test("refreshModels sends no Authorization header when no api-key credential is present", async () => {
	let capturedHeaders: MockHeaders | undefined;
	const okFetch = asFetch(async (_url, init) => {
		capturedHeaders = init?.headers;
		return { ok: true, status: 200, json: async () => ({ data: [{ id: "auto" }] }) };
	});

	await refreshModels(makeContext({ credential: undefined }), okFetch);
	assert.ok(capturedHeaders);
	assert.equal("authorization" in capturedHeaders!, false);
});
