// @vitest-environment node
import { describe, it, expect } from "vitest";
import { APICallError, type ModelMessage } from "ai";
import { MockLanguageModelV4, convertArrayToReadableStream } from "ai/test";
import { CONTRACT } from "./contract";
import { providerOptionsFor } from "./llm/providers";
import { isAbortError } from "./llm/errors";
import { runStep, stripForeignReasoning, stripOpenaiState } from "./step";

type Chunk = Record<string, unknown>;
const usage = (o: { total?: number; cr?: number; cw?: number; out?: number } = {}) => ({
	inputTokens: { total: o.total ?? 5, noCache: o.total ?? 5, cacheRead: o.cr, cacheWrite: o.cw },
	outputTokens: { total: o.out ?? 7, text: o.out ?? 7, reasoning: undefined },
});
const finish = (unified = "stop", u: unknown = usage()): Chunk => ({
	type: "finish",
	finishReason: { unified, raw: unified },
	usage: u,
});

function mock(chunks: Chunk[]) {
	const model = new MockLanguageModelV4({
		doStream: async () => ({
			stream: convertArrayToReadableStream([{ type: "stream-start", warnings: [] }, ...chunks] as never[]),
		}),
	});
	return model;
}
const textChunks = (...ds: string[]): Chunk[] => [
	{ type: "text-start", id: "t1" },
	...ds.map((delta) => ({ type: "text-delta", id: "t1", delta })),
	{ type: "text-end", id: "t1" },
];
const base = (model: MockLanguageModelV4, extra: Record<string, unknown> = {}) => ({
	model,
	modelId: "gpt-5",
	messages: [{ role: "user", content: "hi" }] as ModelMessage[],
	tools: {},
	maxOutputTokens: 1000,
	signal: new AbortController().signal,
	...extra,
});

describe("runStep", () => {
	it("streams text and reasoning to callbacks in order", async () => {
		const model = mock([
			{ type: "reasoning-start", id: "r1" },
			{ type: "reasoning-delta", id: "r1", delta: "think " },
			{ type: "reasoning-delta", id: "r1", delta: "more" },
			{ type: "reasoning-end", id: "r1" },
			...textChunks("Hel", "lo"),
			finish(),
		]);
		const events: string[] = [];
		const r = await runStep(
			base(model, {
				onTextDelta: (d: string) => events.push(`t:${d}`),
				onThinkingDelta: (d: string) => events.push(`r:${d}`),
			}) as never,
		);
		expect(events).toEqual(["r:think ", "r:more", "t:Hel", "t:lo"]);
		expect(r.text).toBe("Hello");
		expect(r.thinking).toBe("think more");
		expect(r.truncated).toBe(false);
	});

	it("collects tool calls with one model call and no stopWhen loop", async () => {
		const model = mock([
			{ type: "tool-call", toolCallId: "c1", toolName: "lookup", input: JSON.stringify({ q: "x" }) },
			finish("tool-calls"),
		]);
		const tools = { lookup: { description: "d", inputSchema: { type: "object", properties: { q: { type: "string" } } } } };
		const { jsonSchema } = await import("ai");
		const r = await runStep(
			base(model, { tools: { lookup: { description: "d", inputSchema: jsonSchema(tools.lookup.inputSchema as never) } } }) as never,
		);
		expect(r.toolCalls).toEqual([{ toolCallId: "c1", toolName: "lookup", input: { q: "x" } }]);
		expect(model.doStreamCalls.length).toBe(1);
	});

	it("drops the SDK's own tool-error message for an invalid tool call", async () => {
		const { jsonSchema } = await import("ai");
		const model = mock([
			{ type: "tool-call", toolCallId: "bad", toolName: "lookup", input: "{not json" },
			finish("tool-calls"),
		]);
		const r = await runStep(
			base(model, { tools: { lookup: { description: "d", inputSchema: jsonSchema({ type: "object", properties: {} }) } } }) as never,
		);
		expect(r.toolCalls.map((c) => c.toolCallId)).toEqual(["bad"]);
		expect(r.responseMessages.map((m) => m.role)).toEqual(["assistant"]);
		expect(JSON.stringify(r.responseMessages)).not.toContain("InvalidToolInput");
	});

	it("marks truncation and appends the notice", async () => {
		const model = mock([...textChunks("partial"), finish("length")]);
		const r = await runStep(base(model) as never);
		expect(r.truncated).toBe(true);
		expect(r.text).toBe("partial" + CONTRACT.notices.outputTruncation);
		const last = r.responseMessages[r.responseMessages.length - 1];
		const parts = last.content as { type: string; text?: string }[];
		const lastText = [...parts].reverse().find((p) => p.type === "text");
		expect(lastText?.text).toBe("partial" + CONTRACT.notices.outputTruncation);
	});

	it("appends a text part when truncated with no text part", async () => {
		const model = mock([finish("length")]);
		const r = await runStep(base(model) as never);
		expect(r.truncated).toBe(true);
		expect(r.text).toBe(CONTRACT.notices.outputTruncation);
		const last = r.responseMessages[r.responseMessages.length - 1];
		expect(last.role).toBe("assistant");
		expect(JSON.stringify(last.content)).toContain("Response truncated");
	});

	it("maps usage including cache fields; missing -> 0", async () => {
		const m1 = mock([...textChunks("a"), finish("stop", usage({ total: 100, cr: 40, cw: 10, out: 9 }))]);
		expect((await runStep(base(m1) as never)).usage).toEqual({
			inputTokens: 100,
			outputTokens: 9,
			cacheReadTokens: 40,
			cacheWriteTokens: 10,
		});
		const m2 = mock([...textChunks("a"), finish("stop", usage({ total: 3, out: 2 }))]);
		expect((await runStep(base(m2) as never)).usage).toEqual({
			inputTokens: 3,
			outputTokens: 2,
			cacheReadTokens: 0,
			cacheWriteTokens: 0,
		});
	});

	it("returns null usage when none reported", async () => {
		const u = {
			inputTokens: { total: undefined, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
			outputTokens: { total: undefined, text: undefined, reasoning: undefined },
		};
		const m = mock([...textChunks("a"), finish("stop", u)]);
		expect((await runStep(base(m) as never)).usage).toBeNull();
	});

	it("adds cache breakpoints for anthropic ids only", async () => {
		const count = (m: MockLanguageModelV4) =>
			JSON.stringify(m.doStreamCalls[0].prompt).split("ephemeral").length - 1;
		const system: ModelMessage[] = [
			{ role: "system", content: "sys" },
			{ role: "user", content: "hi" },
		];
		const a = mock([...textChunks("a"), finish()]);
		await runStep(base(a, { modelId: "claude-sonnet-4-5", messages: system }) as never);
		expect(count(a)).toBe(2);
		const g = mock([...textChunks("a"), finish()]);
		await runStep(base(g, { modelId: "gpt-5", messages: system }) as never);
		expect(count(g)).toBe(0);
	});

	it("passes provider options to the model", async () => {
		const m = mock([...textChunks("a"), finish()]);
		await runStep(base(m) as never);
		const expected = providerOptionsFor("gpt-5");
		expect(m.doStreamCalls[0].providerOptions).toEqual(expected);
		expect(m.doStreamCalls[0].maxOutputTokens).toBe(1000);
	});

	it("rejects with the original error on a stream error part", async () => {
		const boom = new Error("boom");
		const m = mock([{ type: "error", error: boom }]);
		await expect(runStep(base(m) as never)).rejects.toBe(boom);
	});

	it("rejects with an AbortError on abort", async () => {
		const ac = new AbortController();
		const model = new MockLanguageModelV4({
			doStream: async () => {
				ac.abort();
				throw Object.assign(new Error("aborted"), { name: "AbortError" });
			},
		});
		const err = await runStep(base(model, { signal: ac.signal }) as never).catch((e: unknown) => e);
		expect(isAbortError(err)).toBe(true);
	});

	it("retries a retryable API error once, then succeeds", async () => {
		let n = 0;
		const model = new MockLanguageModelV4({
			doStream: async () => {
				if (n++ === 0) {
					throw new APICallError({
						message: "overloaded",
						url: "http://x",
						requestBodyValues: {},
						statusCode: 529,
						isRetryable: true,
					});
				}
				return {
					stream: convertArrayToReadableStream([
						{ type: "stream-start", warnings: [] },
						...textChunks("ok"),
						finish(),
					] as never[]),
				};
			},
		});
		const r = await runStep(base(model) as never);
		expect(r.text).toBe("ok");
		expect(model.doStreamCalls.length).toBe(2);
	});

	it("aborts mid-stream without hanging", async () => {
		const ac = new AbortController();
		const model = new MockLanguageModelV4({
			doStream: async () => ({
				stream: new ReadableStream({
					start(c) {
						c.enqueue({ type: "stream-start", warnings: [] });
						c.enqueue({ type: "text-start", id: "t1" });
						c.enqueue({ type: "text-delta", id: "t1", delta: "hi" });
					},
					pull() {
						return new Promise(() => {});
					},
				}) as never,
			}),
		});
		const err = await runStep(
			base(model, { signal: ac.signal, onTextDelta: () => ac.abort() }) as never,
		).catch((e: unknown) => e);
		expect(isAbortError(err)).toBe(true);
	}, 5000);

	it("strips foreign reasoning before sending", async () => {
		const m = mock([...textChunks("a"), finish()]);
		const messages: ModelMessage[] = [
			{ role: "user", content: "hi" },
			{
				role: "assistant",
				content: [
					{ type: "reasoning", text: "old", providerOptions: { anthropic: { signature: "s" } } },
					{ type: "text", text: "answer" },
				],
			},
			{ role: "user", content: "again" },
		];
		await runStep(base(m, { messages, modelId: "gpt-5" }) as never);
		expect(JSON.stringify(m.doStreamCalls[0].prompt)).not.toContain("old");
	});
});

describe("stripForeignReasoning", () => {
	const asst = (content: unknown[]): ModelMessage => ({ role: "assistant", content } as ModelMessage);
	it("drops other-provider reasoning, keeps same-provider, plain, text and tool-calls", () => {
		const msgs: ModelMessage[] = [
			asst([
				{ type: "reasoning", text: "A", providerOptions: { anthropic: { signature: "s" } } },
				{ type: "reasoning", text: "O", providerOptions: { openai: { itemId: "i" } } },
				{ type: "reasoning", text: "plain" },
				{ type: "text", text: "t" },
				{ type: "tool-call", toolCallId: "c", toolName: "n", input: {} },
			]),
		];
		const out = stripForeignReasoning(msgs, "openai");
		const types = (out[0].content as { type: string; text?: string }[]).map((p) => p.text ?? p.type);
		expect(types).toEqual(["O", "plain", "t", "tool-call"]);
		expect(msgs[0].content).toHaveLength(5);
	});
	it("honors providerMetadata too", () => {
		const out = stripForeignReasoning(
			[asst([{ type: "reasoning", text: "G", providerMetadata: { google: {} } }, { type: "text", text: "t" }])],
			"anthropic",
		);
		expect(out[0].content).toEqual([{ type: "text", text: "t" }]);
	});
	it("removes emptied assistant messages without tool calls, keeps tool-call ones", () => {
		const foreign = { type: "reasoning", text: "x", providerOptions: { openai: {} } };
		const out = stripForeignReasoning(
			[
				{ role: "user", content: "u" },
				asst([foreign]),
				asst([foreign, { type: "tool-call", toolCallId: "c", toolName: "n", input: {} }]),
			],
			"anthropic",
		);
		expect(out).toHaveLength(2);
		expect((out[1].content as unknown[]).length).toBe(1);
	});
});

describe("stripOpenaiState", () => {
	const asst = (content: unknown[]): ModelMessage => ({ role: "assistant", content } as ModelMessage);
	it("drops OpenAI reasoning and OpenAI ids from other parts; keeps other providers' data", () => {
		const msgs: ModelMessage[] = [
			{ role: "user", content: "u" },
			asst([
				{ type: "reasoning", text: "O", providerOptions: { openai: { itemId: "rs_1", reasoningEncryptedContent: "enc" } } },
				{ type: "reasoning", text: "M", providerMetadata: { openai: { itemId: "rs_2" } } },
				{ type: "reasoning", text: "A", providerOptions: { anthropic: { signature: "s" } } },
				{ type: "text", text: "t", providerOptions: { openai: { itemId: "msg_1" }, google: { x: 1 } } },
				{ type: "tool-call", toolCallId: "c", toolName: "n", input: {}, providerOptions: { openai: { itemId: "fc_1" } } },
			]),
			asst([{ type: "reasoning", text: "only", providerOptions: { openai: { itemId: "rs_3" } } }]),
		];
		const out = stripOpenaiState(msgs);
		expect(out).toHaveLength(2);
		expect(out[1].content).toEqual([
			{ type: "reasoning", text: "A", providerOptions: { anthropic: { signature: "s" } } },
			{ type: "text", text: "t", providerOptions: { google: { x: 1 } } },
			{ type: "tool-call", toolCallId: "c", toolName: "n", input: {} },
		]);
		expect(JSON.stringify(out)).not.toContain("openai");
		expect(msgs[1].content).toHaveLength(5);
	});
});
