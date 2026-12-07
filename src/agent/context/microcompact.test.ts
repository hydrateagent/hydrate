// @vitest-environment node
import type { ModelMessage } from "ai";
import { describe, expect, it } from "vitest";
import { CONTRACT } from "../contract";
import { CLEARABLE_TOOLS, findSafeBoundary, microcompact } from "./microcompact";
import { estimateMessagesTokens } from "./tokens";

const CLEARED = { type: "text", value: CONTRACT.notices.clearedToolResult };
const call = (id: string, toolName = "readFile") => ({ type: "tool-call" as const, toolCallId: id, toolName, input: {} });
const result = (id: string, body = "x".repeat(2000), toolName = "readFile"): ModelMessage => ({
	role: "tool",
	content: [{ type: "tool-result", toolCallId: id, toolName, output: { type: "text", value: body } }],
});
const round = (i: number, tool = "readFile", body?: string): ModelMessage[] => [
	{ role: "assistant", content: [call(`call_${i}`, tool)] },
	result(`call_${i}`, body, tool),
];
const history = (n: number, tool = "readFile"): ModelMessage[] => [
	{ role: "system", content: "sys" },
	{ role: "user", content: "do a thing" },
	...Array.from({ length: n }, (_, i) => round(i, tool)).flat(),
];
const outputs = (msgs: ModelMessage[]) =>
	msgs.filter((m) => m.role === "tool").map((m) => (m.content as unknown as { output: { value?: unknown } }[])[0].output);

describe("microcompact", () => {
	it("exposes the clearable tool set", () => {
		expect([...CLEARABLE_TOOLS].sort()).toEqual(
			["context_search", "fetchImage", "readFile", "readImage", "search_project"],
		);
	});

	it("clears old clearable results, keeps last 3, does not mutate input", () => {
		const msgs = history(6);
		const before = structuredClone(msgs);
		const { messages, clearedTokens } = microcompact(msgs);
		const outs = outputs(messages);
		expect(outs.slice(0, 3)).toEqual([CLEARED, CLEARED, CLEARED]);
		expect(outs.slice(3).every((o) => o.value !== CLEARED.value)).toBe(true);
		expect(clearedTokens).toBe(estimateMessagesTokens(before.filter((m) => m.role === "tool").slice(0, 3)));
		expect(msgs).toEqual(before);
	});

	it("never clears non-clearable tools", () => {
		const { messages, clearedTokens } = microcompact(history(6, "applyPatchesToFile"));
		expect(clearedTokens).toBe(0);
		expect(outputs(messages).every((o) => o.value !== CLEARED.value)).toBe(true);
	});

	it("protects every tool message after the last assistant message", () => {
		const msgs: ModelMessage[] = [
			{ role: "system", content: "sys" },
			{ role: "user", content: "go" },
			{ role: "assistant", content: [0, 1, 2, 3, 4].map((i) => call(`c${i}`)) },
			...[0, 1, 2, 3, 4].map((i) => result(`c${i}`, "y".repeat(2000))),
		];
		const { messages, clearedTokens } = microcompact(msgs);
		expect(clearedTokens).toBe(0);
		expect(messages).toEqual(msgs);
	});

	it("is idempotent", () => {
		const once = microcompact(history(6));
		const twice = microcompact(once.messages);
		expect(twice.clearedTokens).toBe(0);
		expect(twice.messages).toEqual(once.messages);
	});

	it("is a no-op with no tool messages", () => {
		const msgs: ModelMessage[] = [
			{ role: "system", content: "sys" },
			{ role: "user", content: "hi" },
			{ role: "assistant", content: "hello there" },
		];
		const out = microcompact(msgs);
		expect(out.clearedTokens).toBe(0);
		expect(out.messages).toEqual(msgs);
	});

	it("skips results no longer than the placeholder", () => {
		const msgs: ModelMessage[] = [{ role: "system", content: "sys" }, { role: "user", content: "go" }];
		for (let i = 0; i < 5; i++) msgs.push(...round(i, "readFile", "ok"));
		const out = microcompact(msgs);
		expect(out.clearedTokens).toBe(0);
		expect(outputs(out.messages).every((o) => o.value === "ok")).toBe(true);
	});

	it("clears image tool results, counting 1000 per image", () => {
		const msgs: ModelMessage[] = [
			{ role: "system", content: "sys" },
			{ role: "user", content: "look" },
			{ role: "assistant", content: [call("img1", "readImage")] },
			{
				role: "tool",
				content: [
					{
						type: "tool-result",
						toolCallId: "img1",
						toolName: "readImage",
						output: {
							type: "content",
							value: [
								{ type: "image-data", data: "x".repeat(4000), mediaType: "image/png" },
								{ type: "text", text: "Image a.png (image/png)." },
							],
						},
					},
				],
			},
		];
		for (let i = 0; i < 4; i++) msgs.push(...round(i));
		const { messages, clearedTokens } = microcompact(msgs);
		expect((messages[3].content as unknown as { output: unknown }[])[0].output).toEqual(CLEARED);
		expect(clearedTokens).toBeGreaterThanOrEqual(1000);
	});
});

describe("findSafeBoundary", () => {
	it("lands on a non-tool message with a tail of at least `tail`", () => {
		const msgs = history(5);
		const idx = findSafeBoundary(msgs, 3);
		expect(msgs[idx].role).not.toBe("tool");
		expect(idx).toBeGreaterThanOrEqual(1);
		expect(msgs.length - idx).toBeGreaterThanOrEqual(3);
	});

	it("returns 1 when nothing can be cut", () => {
		const msgs: ModelMessage[] = [
			{ role: "system", content: "s" },
			{ role: "user", content: "h" },
		];
		expect(findSafeBoundary(msgs, 6)).toBe(1);
	});
});
