// @vitest-environment node
import type { ModelMessage } from "ai";
import { describe, expect, it } from "vitest";
import { annotateCacheBreakpoints } from "./cacheControl";

const EPHEMERAL = { type: "ephemeral" };
const call = (id: string, toolName = "readFile") => ({ type: "tool-call" as const, toolCallId: id, toolName, input: {} });
const toolResult = (id: string, value: string): ModelMessage => ({
	role: "tool",
	content: [{ type: "tool-result", toolCallId: id, toolName: "readFile", output: { type: "text", value } }],
});

const partsOf = (m: ModelMessage): { providerOptions?: unknown; [k: string]: unknown }[] =>
	m.content as unknown as { providerOptions?: unknown; [k: string]: unknown }[];

// Every anthropic.cacheControl / cache_control in the output: message-level and part-level.
function breakpoints(messages: ModelMessage[]): { index: number; part: number | null }[] {
	const found: { index: number; part: number | null }[] = [];
	const has = (po: unknown) => {
		const a = (po as { anthropic?: Record<string, unknown> } | undefined)?.anthropic;
		return a?.cacheControl !== undefined || a?.cache_control !== undefined;
	};
	messages.forEach((m, index) => {
		if (has(m.providerOptions)) found.push({ index, part: null });
		if (Array.isArray(m.content)) partsOf(m).forEach((p, part) => has(p.providerOptions) && found.push({ index, part }));
	});
	return found;
}

describe("annotateCacheBreakpoints", () => {
	it("returns a new array and leaves a system-less empty list alone", () => {
		const msgs: ModelMessage[] = [];
		const out = annotateCacheBreakpoints(msgs);
		expect(out).not.toBe(msgs);
		expect(out).toEqual([]);
	});

	it("puts breakpoint 1 on the system message (message-level) and 2 on the last user text part", () => {
		const msgs: ModelMessage[] = [
			{ role: "system", content: "sys" },
			{ role: "user", content: "hi" },
		];
		const out = annotateCacheBreakpoints(msgs);
		expect(out[0].providerOptions).toEqual({ anthropic: { cacheControl: EPHEMERAL } });
		expect(out[0].content).toBe("sys"); // system content stays a string
		// string content converted to a one-element array only on the annotated message
		expect(out[1].content).toEqual([{ type: "text", text: "hi", providerOptions: { anthropic: { cacheControl: EPHEMERAL } } }]);
		expect(breakpoints(out)).toHaveLength(2);
		// originals untouched
		expect(msgs[1].content).toBe("hi");
		expect(msgs[0].providerOptions).toBeUndefined();
	});

	it("only converts the annotated string message, not earlier ones", () => {
		const out = annotateCacheBreakpoints([
			{ role: "system", content: "sys" },
			{ role: "user", content: "a" },
			{ role: "assistant", content: "b" },
			{ role: "user", content: "c" },
		]);
		expect(out[1].content).toBe("a");
		expect(out[2].content).toBe("b");
		expect(Array.isArray(out[3].content)).toBe(true);
	});

	it("tool turn annotates the trailing tool-result part, not the assistant message", () => {
		const msgs: ModelMessage[] = [
			{ role: "system", content: "sys" },
			{ role: "user", content: "go" },
			{ role: "assistant", content: [{ type: "text", text: "reading" }, call("c1")] },
			toolResult("c1", "file body"),
		];
		const out = annotateCacheBreakpoints(msgs);
		expect(partsOf(out[3])[0].providerOptions).toEqual({ anthropic: { cacheControl: EPHEMERAL } });
		expect(out[3].providerOptions).toBeUndefined();
		expect(breakpoints(out)).toEqual([
			{ index: 0, part: null },
			{ index: 3, part: 0 },
		]);
		// idempotent
		expect(annotateCacheBreakpoints(out)).toEqual(out);
	});

	it("never annotates a pure tool-call assistant message; falls back to the user message", () => {
		const out = annotateCacheBreakpoints([
			{ role: "system", content: "sys" },
			{ role: "user", content: "go" },
			{ role: "assistant", content: [call("c1")] },
		]);
		expect(breakpoints(out)).toEqual([
			{ index: 0, part: null },
			{ index: 1, part: 0 },
		]);
	});

	it("empty assistant text falls through to the earlier message", () => {
		const out = annotateCacheBreakpoints([
			{ role: "system", content: "sys" },
			{ role: "user", content: "go" },
			{ role: "assistant", content: [{ type: "text", text: "" }, call("c1")] },
		]);
		expect(breakpoints(out)).toEqual([
			{ index: 0, part: null },
			{ index: 1, part: 0 },
		]);
		const emptyString = annotateCacheBreakpoints([
			{ role: "system", content: "sys" },
			{ role: "user", content: "go" },
			{ role: "assistant", content: "" },
		]);
		expect(emptyString[2].content).toBe("");
		expect(breakpoints(emptyString)).toEqual([
			{ index: 0, part: null },
			{ index: 1, part: 0 },
		]);
	});

	it("empty tool-result text is skipped", () => {
		const out = annotateCacheBreakpoints([
			{ role: "system", content: "sys" },
			{ role: "user", content: "go" },
			{ role: "assistant", content: [call("c1")] },
			toolResult("c1", ""),
		]);
		expect(breakpoints(out)).toEqual([
			{ index: 0, part: null },
			{ index: 1, part: 0 },
		]);
	});

	it("reasoning parts are never annotated; the text part is", () => {
		const out = annotateCacheBreakpoints([
			{ role: "system", content: "sys" },
			{ role: "user", content: "go" },
			{ role: "assistant", content: [{ type: "text", text: "answer" }, { type: "reasoning", text: "..." }] },
		]);
		expect(breakpoints(out)).toEqual([
			{ index: 0, part: null },
			{ index: 2, part: 0 },
		]);
	});

	it("is idempotent and holds at two breakpoints", () => {
		const msgs: ModelMessage[] = [
			{ role: "system", content: "sys" },
			{ role: "user", content: "a" },
			{ role: "assistant", content: "b" },
			{ role: "user", content: "c" },
		];
		const once = annotateCacheBreakpoints(msgs);
		const twice = annotateCacheBreakpoints(once);
		expect(breakpoints(once)).toHaveLength(2);
		expect(breakpoints(twice)).toHaveLength(2);
		expect(twice).toEqual(once);
	});

	it("moves the rolling breakpoint: stale annotations anywhere are removed first", () => {
		const first = annotateCacheBreakpoints([
			{ role: "system", content: "sys" },
			{ role: "user", content: "a" },
		]);
		const out = annotateCacheBreakpoints([...first, { role: "assistant", content: "b" }]);
		expect(breakpoints(out)).toEqual([
			{ index: 0, part: null },
			{ index: 2, part: 0 },
		]);
		// the user part keeps no leftover providerOptions
		expect(partsOf(out[1])[0].providerOptions).toBeUndefined();
	});

	it("also strips snake_case cache_control and message-level stale breakpoints", () => {
		const out = annotateCacheBreakpoints([
			{ role: "system", content: "sys", providerOptions: { anthropic: { cache_control: EPHEMERAL } } },
			{ role: "user", content: "a", providerOptions: { anthropic: { cacheControl: EPHEMERAL } } },
			{ role: "assistant", content: "b" },
		]);
		expect(out[1].providerOptions).toBeUndefined();
		expect(breakpoints(out)).toEqual([
			{ index: 0, part: null },
			{ index: 2, part: 0 },
		]);
		expect((out[0].providerOptions as { anthropic: Record<string, unknown> }).anthropic.cache_control).toBeUndefined();
	});

	it("preserves other providerOptions keys", () => {
		const out = annotateCacheBreakpoints([
			{ role: "system", content: "sys", providerOptions: { openai: { x: 1 }, anthropic: { other: true, cacheControl: { type: "ephemeral", ttl: "1h" } } } },
			{
				role: "user",
				content: [{ type: "text", text: "hi", providerOptions: { openai: { y: 2 }, anthropic: { z: 3 } } }],
			},
		]);
		expect(out[0].providerOptions).toEqual({ openai: { x: 1 }, anthropic: { other: true, cacheControl: EPHEMERAL } });
		expect(partsOf(out[1])[0].providerOptions).toEqual({
			openai: { y: 2 },
			anthropic: { z: 3, cacheControl: EPHEMERAL },
		});
	});

	it("does not mutate its input", () => {
		const msgs: ModelMessage[] = [
			{ role: "system", content: "sys", providerOptions: { anthropic: { cacheControl: EPHEMERAL, k: 1 } } },
			{ role: "user", content: [{ type: "text", text: "go", providerOptions: { anthropic: { cacheControl: EPHEMERAL } } }] },
			{ role: "assistant", content: [{ type: "text", text: "ok" }, call("c1")] },
			toolResult("c1", "body"),
		];
		const snapshot = structuredClone(msgs);
		annotateCacheBreakpoints(msgs);
		expect(msgs).toEqual(snapshot);
	});

	it("preserves non-text parts untouched", () => {
		const image = { type: "image" as const, image: "AAAA", mediaType: "image/png" };
		const out = annotateCacheBreakpoints([
			{ role: "system", content: "sys" },
			{ role: "user", content: [{ type: "text", text: "look" }, image] },
		]);
		expect(partsOf(out[1])[1]).toEqual(image);
		expect(partsOf(out[1])[0].providerOptions).toEqual({ anthropic: { cacheControl: EPHEMERAL } });
	});

	it("annotates the last non-empty text part when a message has several", () => {
		const out = annotateCacheBreakpoints([
			{ role: "system", content: "sys" },
			{ role: "user", content: [{ type: "text", text: "a" }, { type: "text", text: "b" }, { type: "text", text: "" }] },
		]);
		expect(breakpoints(out)).toEqual([
			{ index: 0, part: null },
			{ index: 1, part: 1 },
		]);
	});

	it("works without a system message (one breakpoint)", () => {
		const out = annotateCacheBreakpoints([{ role: "user", content: "hi" }]);
		expect(breakpoints(out)).toEqual([{ index: 0, part: 0 }]);
	});
});
