// @vitest-environment node
import { describe, it, expect } from "vitest";
import { generateViewText } from "./viewGeneration";
import { OutputLimitError } from "../../agent/oneShot";
import { ConfigError } from "../../agent/llm/providers";
import { classifyProviderError } from "../../agent/llm/errors";

const view = {
	plugin: {
		keys: () => ({ openai: "k", anthropic: "", google: "" }),
		getSelectedModel: () => "gpt-6-luna",
		settings: { openaiSource: "apiKey", chatgptPlanModels: [], modelTokenLimits: {} },
	},
} as never;

const failing = (e: unknown) => async () => {
	throw e;
};

describe("generateViewText error mapping", () => {
	it("keeps OutputLimitError message", async () => {
		await expect(generateViewText(view, "s", "p", failing(new OutputLimitError()))).rejects.toThrow(
			"Output limit reached before the view was complete.",
		);
	});
	it("keeps ConfigError message", async () => {
		await expect(generateViewText(view, "s", "p", failing(new ConfigError("add a key")))).rejects.toThrow(
			/^add a key$/,
		);
	});
	it("classifies other errors", async () => {
		const e = new Error("boom");
		await expect(generateViewText(view, "s", "p", failing(e))).rejects.toThrow(
			classifyProviderError(e).userMessage,
		);
	});
});

describe("generateViewText output limit", () => {
	const viewFor = (model: string, settings: Record<string, unknown>) =>
		({
			plugin: {
				keys: () => ({ openai: "k", anthropic: "", google: "" }),
				getSelectedModel: () => model,
				settings: { openaiSource: "apiKey", chatgptPlanModels: [], modelTokenLimits: {}, ...settings },
			},
		}) as never;
	const capture = () => {
		const seen: { maxOutputTokens?: number }[] = [];
		const generate = (async (o: { maxOutputTokens?: number }) => {
			seen.push(o);
			return "ok";
		}) as never;
		return { seen, generate };
	};

	it("asks a custom model for min(8192, window/4) output tokens", async () => {
		const { seen, generate } = capture();
		await generateViewText(viewFor("custom:m", { customContextWindow: 8192 }), "s", "p", generate);
		expect(seen[0].maxOutputTokens).toBe(2048);
	});
	it("honours a saved output override for a custom model", async () => {
		const { seen, generate } = capture();
		await generateViewText(
			viewFor("custom:m", { customContextWindow: 8192, modelTokenLimits: { "custom:m": { output: 1000 } } }),
			"s",
			"p",
			generate,
		);
		expect(seen[0].maxOutputTokens).toBe(1000);
	});
	it("uses the catalog's output size for a listed model", async () => {
		const { seen, generate } = capture();
		const providerModels = { anthropic: { fetchedAt: 1, models: [{ id: "claude-old", displayName: "Old", maxOutput: 4096 }] } };
		await generateViewText(viewFor("claude-old", { anthropicApiKey: "k", providerModels }), "s", "p", generate);
		expect(seen[0].maxOutputTokens).toBe(4096);
	});
	it("leaves a built-in model on its default", async () => {
		const { seen, generate } = capture();
		await generateViewText(viewFor("gpt-6-luna", {}), "s", "p", generate);
		expect(seen[0].maxOutputTokens).toBeUndefined();
	});
});
