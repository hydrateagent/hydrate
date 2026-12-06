// @vitest-environment node
import type { ModelMessage } from "ai";
import { describe, expect, it } from "vitest";
import { CONTRACT } from "../contract";
import { truncateHead } from "./truncateHead";

const call = (id: string, toolName = "readFile") => ({ type: "tool-call" as const, toolCallId: id, toolName, input: {} });
const result = (id: string, body = "x".repeat(2000), toolName = "readFile"): ModelMessage => ({
	role: "tool",
	content: [{ type: "tool-result", toolCallId: id, toolName, output: { type: "text", value: body } }],
});
const round = (i: number): ModelMessage[] => [
	{ role: "assistant", content: [call(`c${i}`)] },
	result(`c${i}`),
];
const history = (n: number): ModelMessage[] => [
	{ role: "system", content: "sys" },
	{ role: "user", content: "do a thing" },
	...Array.from({ length: n }, (_, i) => round(i)).flat(),
];

describe("truncateHead", () => {
	it("drops oldest and inserts the notice after the system message", () => {
		const msgs = history(10);
		const before = structuredClone(msgs);
		const out = truncateHead(msgs, 1500);
		expect(out.dropped).toBeGreaterThan(0);
		expect(out.messages[0]).toEqual(msgs[0]);
		expect(out.messages[1]).toEqual({ role: "user", content: CONTRACT.notices.headTruncation });
		expect(out.messages[2].role).not.toBe("tool");
		expect(out.messages.length).toBeLessThan(msgs.length);
		expect(out.messages.slice(-2)).toEqual(msgs.slice(-2));
		expect(msgs).toEqual(before);
	});

	it("is a no-op on tiny history (<4 messages)", () => {
		const msgs: ModelMessage[] = [
			{ role: "system", content: "s" },
			{ role: "user", content: "h" },
		];
		const out = truncateHead(msgs, 10_000);
		expect(out.dropped).toBe(0);
		expect(out.messages).toEqual(msgs);
	});

	it("is a no-op when dropTokens is zero", () => {
		const msgs = history(5);
		const out = truncateHead(msgs, 0);
		expect(out.dropped).toBe(0);
		expect(out.messages).toEqual(msgs);
	});

	it("huge drop never leaves an orphan tool tail and keeps the last two", () => {
		const msgs = history(10);
		const out = truncateHead(msgs, 10_000_000);
		expect(out.dropped).toBeGreaterThan(0);
		expect(out.messages[0].role).toBe("system");
		expect(out.messages[2].role).not.toBe("tool");
		expect(out.messages.length).toBeGreaterThanOrEqual(4);
		expect(out.messages.slice(-2)).toEqual(msgs.slice(-2));
	});

	it("drops a parallel-call history as a unit (assistant re-included, never orphaned)", () => {
		const msgs: ModelMessage[] = [
			{ role: "system", content: "s" },
			{ role: "user", content: "h" },
			{ role: "assistant", content: [call("c0"), call("c1"), call("c2")] },
			result("c0"),
			result("c1"),
			result("c2"),
		];
		const out = truncateHead(msgs, 10_000_000);
		expect(out.dropped).toBe(1);
		expect(out.messages.map((m) => m.role)).toEqual(["system", "user", "assistant", "tool", "tool", "tool"]);
		expect(out.messages[1]).toEqual({ role: "user", content: CONTRACT.notices.headTruncation });
	});

	it("works without a system message", () => {
		const msgs = history(6).slice(1);
		const out = truncateHead(msgs, 1500);
		expect(out.dropped).toBeGreaterThan(0);
		expect(out.messages[0]).toEqual({ role: "user", content: CONTRACT.notices.headTruncation });
		expect(out.messages[1].role).not.toBe("tool");
	});
});
