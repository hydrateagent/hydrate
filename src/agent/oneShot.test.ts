// @vitest-environment node
import { describe, it, expect } from "vitest";
import { MockLanguageModelV4, convertArrayToReadableStream } from "ai/test";
import { generateOnce } from "./oneShot";
import { ConfigError } from "./llm/providers";

const usage = {
	inputTokens: { total: 5, noCache: 5, cacheRead: undefined, cacheWrite: undefined },
	outputTokens: { total: 7, text: 7, reasoning: undefined },
};

function mockModel(content: { type: string; text: string }[], finish = "stop") {
	const chunks: unknown[] = [{ type: "stream-start", warnings: [] }];
	content.forEach((c, i) => {
		const kind = c.type === "reasoning" ? "reasoning" : "text";
		chunks.push(
			{ type: `${kind}-start`, id: `p${i}` },
			{ type: `${kind}-delta`, id: `p${i}`, delta: c.text },
			{ type: `${kind}-end`, id: `p${i}` },
		);
	});
	chunks.push({ type: "finish", finishReason: { unified: finish, raw: finish }, usage });
	return new MockLanguageModelV4({
		doStream: async () => ({ stream: convertArrayToReadableStream(chunks as never[]) }),
	});
}

const keys = { openai: "k", anthropic: "k", google: "k" };

describe("generateOnce", () => {
	it("requests the given maxOutputTokens instead of the model default", async () => {
		const model = mockModel([{ type: "text", text: "x" }]);
		await generateOnce({ modelId: "custom:m", keys, system: "s", prompt: "p", maxOutputTokens: 2048, getModel: () => model });
		expect(model.doStreamCalls[0].maxOutputTokens).toBe(2048);
	});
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
		const call = model.doStreamCalls[0];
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

	it("streams: uses doStream, never doGenerate", async () => {
		const model = mockModel([{ type: "text", text: "hi" }]);
		await generateOnce({ modelId: "gpt-6-luna", keys, system: "s", prompt: "p", getModel: () => model });
		expect(model.doStreamCalls.length).toBe(1);
		expect(model.doGenerateCalls.length).toBe(0);
	});

	it("rejects with the stream error instead of returning empty text", async () => {
		const boom = new Error("boom");
		const model = new MockLanguageModelV4({
			doStream: async () => ({
				stream: convertArrayToReadableStream([
					{ type: "stream-start", warnings: [] },
					{ type: "error", error: boom },
				] as never[]),
			}),
		});
		await expect(
			generateOnce({ modelId: "gpt-6-luna", keys, system: "s", prompt: "p", getModel: () => model }),
		).rejects.toBe(boom);
	});

	it("rejects with an AbortError when the signal aborts", async () => {
		const ac = new AbortController();
		ac.abort();
		const model = mockModel([{ type: "text", text: "x" }]);
		await expect(
			generateOnce({ modelId: "gpt-6-luna", keys, system: "s", prompt: "p", signal: ac.signal, getModel: () => model }),
		).rejects.toMatchObject({ name: "AbortError" });
	});
});
