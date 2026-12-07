// @vitest-environment node
import type { ModelMessage } from "ai";
import { describe, expect, it, vi } from "vitest";
import { CONTRACT } from "../contract";
import { CompactionError, compactMessages, renderTranscript } from "./compactor";

const call = (id: string, input: unknown = { path: "a" }, toolName = "readFile") => ({
	type: "tool-call" as const,
	toolCallId: id,
	toolName,
	input,
});
const result = (id: string, body = "x".repeat(500), toolName = "readFile"): ModelMessage => ({
	role: "tool",
	content: [{ type: "tool-result", toolCallId: id, toolName, output: { type: "text", value: body } }],
});
const round = (i: number): ModelMessage[] => [{ role: "assistant", content: [call(`c${i}`)] }, result(`c${i}`)];
const history = (n: number): ModelMessage[] => [
	{ role: "system", content: "sys" },
	{ role: "user", content: "do a thing" },
	...Array.from({ length: n }, (_, i) => round(i)).flat(),
];
const signal = () => new AbortController().signal;
const fake = (reply = "- explored a.md\n- decided X") => vi.fn(async (_p: string, _t: string, _s: AbortSignal) => reply);

describe("renderTranscript surrogate guard", () => {
	it("does not leave a lone high surrogate at the 8000 cut", () => {
		const text = "a".repeat(7_999) + "\u{1F600}tail";
		const out = renderTranscript([{ role: "user", content: text }]);
		expect(out).not.toMatch(/[\ud800-\udbff]$/);
		expect(out.endsWith("a")).toBe(true);
	});
});

describe("compactMessages", () => {
	it("produces system, summary, safe tail", async () => {
		const msgs = history(10);
		const before = structuredClone(msgs);
		const summarize = fake("S1");
		const out = await compactMessages(msgs, summarize, signal());
		expect(out[0]).toBe(msgs[0]);
		expect(out[1]).toEqual({ role: "user", content: CONTRACT.summaryCases[0].expected });
		expect(out[2].role).not.toBe("tool");
		expect(out.length).toBeLessThan(msgs.length);
		expect(out.slice(2)).toEqual(msgs.slice(msgs.length - (out.length - 2)));
		expect(summarize).toHaveBeenCalledTimes(1);
		expect(summarize.mock.calls[0][0]).toBe(CONTRACT.summarizationPrompt);
		expect(msgs).toEqual(before);
	});

	it("matches every fixture summary case", async () => {
		for (const c of CONTRACT.summaryCases) {
			const out = await compactMessages(history(10), fake(c.summary), signal());
			expect(out[1].content).toBe(c.expected);
		}
	});

	it("trims the summary", async () => {
		const out = await compactMessages(history(10), fake("  S1\n "), signal());
		expect(out[1].content).toBe(CONTRACT.summaryCases[0].expected);
	});

	it("throws when nothing to compact", async () => {
		const msgs: ModelMessage[] = [
			{ role: "system", content: "s" },
			{ role: "user", content: "h" },
		];
		await expect(compactMessages(msgs, fake(), signal())).rejects.toBeInstanceOf(CompactionError);
	});

	it("throws when history lacks a system prompt", async () => {
		const msgs: ModelMessage[] = [{ role: "user", content: "no system prompt here" }];
		await expect(compactMessages(msgs, fake(), signal())).rejects.toThrow(/system prompt/);
		await expect(compactMessages([], fake(), signal())).rejects.toBeInstanceOf(CompactionError);
	});

	it("wraps summarizer failure as CompactionError with cause", async () => {
		const boom = new Error("provider down");
		const err = await compactMessages(history(10), async () => { throw boom; }, signal()).catch((e: unknown) => e);
		expect(err).toBeInstanceOf(CompactionError);
		expect((err as { cause?: unknown }).cause).toBe(boom);
	});

	it("throws on empty or whitespace summary", async () => {
		await expect(compactMessages(history(10), fake("   "), signal())).rejects.toBeInstanceOf(CompactionError);
	});

	it("rethrows an abort from summarize as-is", async () => {
		const abort = new DOMException("Aborted", "AbortError");
		const err = await compactMessages(history(10), async () => { throw abort; }, signal()).catch((e: unknown) => e);
		expect(err).toBe(abort);
		expect(err).not.toBeInstanceOf(CompactionError);
	});

	it("throws AbortError without calling summarize when already aborted", async () => {
		const ac = new AbortController();
		ac.abort();
		const summarize = fake();
		const err = await compactMessages(history(10), summarize, ac.signal).catch((e: unknown) => e);
		expect((err as Error).name).toBe("AbortError");
		expect(err).not.toBeInstanceOf(CompactionError);
		expect(summarize).not.toHaveBeenCalled();
	});
});

describe("renderTranscript", () => {
	it("labels roles and renders tool calls", () => {
		const t = renderTranscript([
			{ role: "user", content: "hi" },
			{ role: "assistant", content: [{ type: "text", text: "looking" }, call("c1")] },
			{ role: "assistant", content: [call("c2", { q: 1 }, "search")] },
			result("c1", "body"),
		]);
		expect(t).toBe(
			[
				"User: hi",
				'Assistant: looking\n[tool calls: readFile({"path":"a"})]',
				'Assistant: [tool calls: search({"q":1})]',
				"Tool result: body",
			].join("\n\n"),
		);
	});

	it("extracts text parts, skipping reasoning and images", () => {
		const t = renderTranscript([
			{
				role: "user",
				content: [
					{ type: "text", text: "dict text block" },
					{ type: "image", image: "data:..." },
					{ type: "text", text: "more" },
				],
			},
			{ role: "assistant", content: [{ type: "reasoning", text: "secret" }, { type: "text", text: "answer" }] },
		]);
		expect(t).toBe("User: dict text block\nmore\n\nAssistant: answer");
		expect(t).not.toContain("secret");
	});

	it("renders tool-result output forms", () => {
		const mk = (output: unknown): ModelMessage =>
			({ role: "tool", content: [{ type: "tool-result", toolCallId: "c", toolName: "t", output }] }) as ModelMessage;
		expect(renderTranscript([mk({ type: "json", value: { a: 1 } })])).toBe('Tool result: {"a":1}');
		expect(renderTranscript([mk({ type: "error-text", value: "bad" })])).toBe("Tool result: bad");
		expect(
			renderTranscript([
				mk({ type: "content", value: [{ type: "text", text: "t1" }, { type: "image-data", data: "x", mediaType: "image/png" }] }),
			]),
		).toBe("Tool result: t1");
	});

	it("caps each message at 8000 chars", () => {
		const t = renderTranscript([{ role: "user", content: "x".repeat(20_000) }]);
		expect(t).toBe(`User: ${"x".repeat(8000)}`);
	});

	it("respects the total budget, keeping the earliest messages", () => {
		const msgs: ModelMessage[] = Array.from({ length: 80 }, () => ({ role: "user", content: "x".repeat(7000) }));
		const t = renderTranscript(msgs);
		expect(t.length).toBeLessThanOrEqual(400_000 + 200);
		expect(t.endsWith("[remaining messages omitted from summarizer input]")).toBe(true);
		expect(t.startsWith("User: x")).toBe(true);
	});
});
