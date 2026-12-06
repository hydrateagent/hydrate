// @vitest-environment node
import { describe, it, expect } from "vitest";
import { MockLanguageModelV4 } from "ai/test";
import { generateOnce } from "./oneShot";
import { ConfigError } from "./llm/providers";

const usage = {
	inputTokens: { total: 5, noCache: 5, cacheRead: undefined, cacheWrite: undefined },
	outputTokens: { total: 7, text: 7, reasoning: undefined },
};

function mockModel(content: unknown[], finish = "stop") {
	return new MockLanguageModelV4({
		doGenerate: async () =>
			({
				content,
				finishReason: { unified: finish, raw: finish },
				usage,
				warnings: [],
			}) as never,
	});
}

const keys = { openai: "k", anthropic: "k", google: "k" };

describe("generateOnce", () => {
	it("returns text parts only, dropping reasoning", async () => {
		const model = mockModel([
			{ type: "reasoning", text: "r" },
			{ type: "text", text: '{"a":1}' },
		]);
		const out = await generateOnce({
			modelId: "gpt-6-luna",
			keys,
			system: "sys",
			prompt: "p",
			getModel: () => model,
		});
		expect(out).toBe('{"a":1}');
		const call = model.doGenerateCalls[0];
		expect(call.maxOutputTokens).toBeGreaterThan(0);
		expect(call.temperature).toBeUndefined();
	});

	it("throws ConfigError when the provider key is missing", async () => {
		await expect(
			generateOnce({
				modelId: "gpt-6-luna",
				keys: { openai: "", anthropic: "", google: "" },
				system: "s",
				prompt: "p",
			}),
		).rejects.toBeInstanceOf(ConfigError);
	});

	it("rejects when the output limit truncated the response", async () => {
		const model = mockModel([{ type: "text", text: "import React" }], "length");
		await expect(
			generateOnce({ modelId: "gpt-6-luna", keys, system: "s", prompt: "p", getModel: () => model }),
		).rejects.toThrow("Output limit reached before the view was complete.");
	});
});
