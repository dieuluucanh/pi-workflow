import assert from "node:assert/strict";
import { test } from "node:test";

import {
	ANTHROPIC_BASE_URL,
	BASE_URL,
	DEFAULT_CONTEXT_WINDOW,
	apiForModel,
	cachedContextWindows,
	cachedModels,
	contextWindowFor,
	parseCatalog,
	toModelConfig,
	toModelConfigs,
} from "./command-code.ts";

test("maps each advertised wire", () => {
	const chat = toModelConfig({
		id: "chat-model",
		name: "Chat",
		context_length: 1_000,
		supported_endpoints: ["/chat/completions", "/responses"],
	});
	assert.equal(chat.api, "openai-completions");
	assert.equal(chat.baseUrl, BASE_URL);

	const responses = toModelConfig({
		id: "responses-model",
		context_length: 200_000,
		supported_endpoints: ["/responses"],
	});
	assert.equal(responses.api, "openai-responses");
	assert.equal(responses.baseUrl, BASE_URL);

	const messages = toModelConfig({
		id: "claude-model",
		context_length: 1_000_000,
		supported_endpoints: ["/messages"],
	});
	assert.equal(messages.api, "anthropic-messages");
	assert.equal(messages.baseUrl, ANTHROPIC_BASE_URL);
	assert.equal(messages.compat, undefined);

	const noEndpoints = toModelConfig({ id: "plain-model" });
	assert.equal(noEndpoints.api, "openai-completions");
});

test("context window falls back in order: cached, curated, 256K", () => {
	assert.equal(contextWindowFor({ id: "new-model" }, 512_000), 512_000);
	assert.equal(contextWindowFor({ id: "new-model" }), DEFAULT_CONTEXT_WINDOW);
	assert.equal(DEFAULT_CONTEXT_WINDOW, 262_144);
	assert.equal(contextWindowFor({ id: "new-model" }, undefined, { contextWindow: 777 }), 777);
	// A reported value is authoritative even when it is below the fallback.
	assert.equal(contextWindowFor({ id: "small", context_length: 200_000 }), 200_000);
});

test("max output is capped by the context window", () => {
	assert.equal(toModelConfig({ id: "tiny", context_length: 1_000 }).maxTokens, 1_000);
	assert.equal(toModelConfig({ id: "large", context_length: 1_000_000 }).maxTokens, 65_536);
});

test("skips malformed entries and dedupes by id with the last entry winning", () => {
	const entries = parseCatalog({
		data: [
			{ id: "ok", context_length: 1 },
			{ name: "missing id" },
			null,
			{ id: "" },
			{ id: "ok", context_length: 2, supported_endpoints: ["/responses", 42] },
		],
	});
	assert.equal(entries.length, 1);
	assert.equal(entries[0]?.id, "ok");
	assert.equal(entries[0]?.context_length, 2);
	assert.deepEqual(entries[0]?.supported_endpoints, ["/responses"]);
});

test("accepts a bare array and ignores unknown fields", () => {
	const entries = parseCatalog([{ id: "a", brand_new_field: true }, { id: "b" }]);
	assert.deepEqual(
		entries.map((entry) => entry.id),
		["a", "b"],
	);
});

test("a newly added catalog model appears without a code change", () => {
	const entries = parseCatalog({
		data: [{ id: "future/new-model-9000", name: "Future", context_length: 333_000 }],
	});
	const models = toModelConfigs(entries);
	assert.equal(models.length, 1);
	assert.equal(models[0]?.id, "future/new-model-9000");
	assert.equal(models[0]?.contextWindow, 333_000);
});

test("curated DeepSeek metadata survives catalog mapping", () => {
	const model = toModelConfig({
		id: "deepseek/deepseek-v4.1-flash",
		name: "DeepSeek V4.1 Flash (latest)",
		context_length: 1_000_000,
		supported_endpoints: ["/chat/completions"],
	});
	assert.equal(model.name, "DeepSeek V4.1 Flash (CommandCode)");
	assert.equal(model.reasoning, true);
	assert.deepEqual(model.input, ["text", "image"]);
	assert.equal(model.cost.input, 0.15);
	assert.equal(model.maxTokens, 65_536);
	assert.equal("off" in (model.thinkingLevelMap ?? {}), true);
	assert.equal(model.thinkingLevelMap?.off, "off");
	assert.equal(model.thinkingLevelMap?.xhigh, null);
});

test("snapshot round-trip restores models and context windows", () => {
	const models = toModelConfigs([
		{ id: "a", context_length: 100_000 },
		{ id: "b", context_length: 200_000 },
	]);
	const stored = { models, checkedAt: Date.now() };
	assert.deepEqual(
		cachedModels(stored).map((model) => model.id),
		["a", "b"],
	);
	assert.deepEqual([...cachedContextWindows(stored).entries()], [
		["a", 100_000],
		["b", 200_000],
	]);
});

test("invalid snapshot entries are ignored", () => {
	const stored = {
		models: [
			null,
			{ id: "no-context" },
			{ id: "bad-context", contextWindow: -1, maxTokens: 1 },
			{ id: "good", contextWindow: 10_000, maxTokens: 1_000 },
		],
	};
	assert.deepEqual(
		cachedModels(stored).map((model) => model.id),
		["good"],
	);
	assert.deepEqual([...cachedContextWindows(stored).entries()], [["good", 10_000]]);
});

test("apiForModel prefers chat, then responses, then messages", () => {
	assert.equal(apiForModel({ supported_endpoints: ["/messages", "/responses", "/chat/completions"] }), "openai-completions");
	assert.equal(apiForModel({ supported_endpoints: ["/messages", "/responses"] }), "openai-responses");
	assert.equal(apiForModel({ supported_endpoints: ["/messages"] }), "anthropic-messages");
	assert.equal(apiForModel({}), "openai-completions");
});
