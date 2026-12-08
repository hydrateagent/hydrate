// @vitest-environment node
import type { ModelMessage } from "ai";
import { describe, expect, it } from "vitest";
import { CONTRACT } from "../contract";
import { buildToolResultMessages, capToolResultText, fillOrphanToolResults } from "./toolResults";

const CAP = 60_000;
const IMG = { type: "image" as const, mime_type: "image/png", data: "aGVsbG8=", source: "assets/form.png" };
const pending = (...ids: string[]) => ids.map((id) => ({ toolCallId: id, toolName: "readImage" }));
const render = (t: string, vars: Record<string, string | number>) =>
	t.replace(/\{(\w+)\}/g, (_m, k: string) => String(vars[k]));
const suffix = (length: number) => CONTRACT.notices.toolResultTruncatedSuffix.split("{length}").join(String(length)).split("{cap}").join(String(CAP));
const outputOf = (m: ModelMessage) => {
	if (m.role !== "tool") throw new Error("not tool");
	const part = m.content[0];
	if (part.type !== "tool-result") throw new Error("not result");
	return part.output;
};

describe("capToolResultText (test_tool_result_limits.py)", () => {
	it("small results pass through unchanged", () => {
		expect(capToolResultText("short body")).toBe("short body");
	});
	it("oversized string is truncated with the fixture suffix", () => {
		const big = "x".repeat(CAP + 5000);
		const out = capToolResultText(big);
		expect(out).toBe("x".repeat(CAP) + suffix(big.length));
		expect(out.length).toBeLessThan(big.length);
	});
	it("70 000-char result: 60 000 chars + suffix", () => {
		const out = capToolResultText("y".repeat(70_000));
		expect(out.length).toBe(CAP + suffix(70_000).length);
		expect(out.endsWith(suffix(70_000))).toBe(true);
	});
	it("non-strings are JSON-stringified; small ones pass through", () => {
		expect(capToolResultText({ some: "dict" })).toBe('{"some":"dict"}');
		const small = [{ type: "text", text: "hello" }];
		expect(capToolResultText(small)).toBe(JSON.stringify(small));
	});
	it("oversized non-string is stringified then truncated", () => {
		const out = capToolResultText([{ type: "text", text: "y".repeat(CAP) }]);
		expect(typeof out).toBe("string");
		expect(out).toContain("[Truncated server-side");
		expect(out.length).toBeLessThan(CAP + 200);
	});
	it("undefined/null do not throw", () => {
		expect(capToolResultText(null)).toBe("null");
		expect(typeof capToolResultText(undefined)).toBe("string");
	});
	it("suffix substitution is safe with $ patterns", () => {
		expect(suffix(70_000)).not.toContain("{");
	});
	it("never leaves a lone high surrogate at the cut", () => {
		const s = "a".repeat(CAP - 1) + "😀" + "b".repeat(100);
		const out = capToolResultText(s);
		const body = out.slice(0, out.length - suffix(s.length).length);
		expect(body).toBe("a".repeat(CAP - 1));
		expect(out.endsWith(suffix(s.length))).toBe(true);
	});
});

describe("buildToolResultMessages", () => {
	it("string result becomes one tool message with text output", () => {
		const msgs = buildToolResultMessages([{ id: "c1", result: "hello" }], pending("c1"), "claude-haiku-4-5");
		expect(msgs).toEqual([
			{
				role: "tool",
				content: [{ type: "tool-result", toolCallId: "c1", toolName: "readImage", output: { type: "text", value: "hello" } }],
			},
		]);
	});
	it("non-string, non-image result is JSON.stringify", () => {
		const msgs = buildToolResultMessages([{ id: "c1", result: { a: [1, 2] } }], pending("c1"), "gpt-5.4-mini");
		expect(outputOf(msgs[0])).toEqual({ type: "text", value: '{"a":[1,2]}' });
	});
	it("caps a 70 000-char result", () => {
		const msgs = buildToolResultMessages([{ id: "c1", result: "z".repeat(70_000) }], pending("c1"), "claude-x");
		const v = (outputOf(msgs[0]) as { value: string }).value;
		expect(v).toBe("z".repeat(CAP) + suffix(70_000));
	});
	it.each(["claude-haiku-4-5", "gemini-3.5-flash"])("image for %s goes inside the tool result", (model) => {
		const msgs = buildToolResultMessages([{ id: "c1", result: IMG }], pending("c1"), model);
		expect(msgs).toHaveLength(1);
		const out = outputOf(msgs[0]);
		expect(out.type).toBe("content");
		const value = (out as { type: "content"; value: unknown[] }).value;
		expect(value[0]).toEqual({ type: "file", mediaType: "image/png", data: { type: "data", data: "aGVsbG8=" } });
		expect(value[1]).toEqual({
			type: "text",
			text: render(CONTRACT.imageTexts.toolPointer, { source: "assets/form.png", mime: "image/png" }),
		});
	});
	it("image for gpt gets text pointer plus one companion user message", () => {
		const msgs = buildToolResultMessages([{ id: "c1", result: IMG }], pending("c1"), "gpt-5.4-mini");
		expect(msgs).toHaveLength(2);
		expect(outputOf(msgs[0])).toEqual({
			type: "text",
			value: render(CONTRACT.imageTexts.toolPointer, { source: "assets/form.png", mime: "image/png" }),
		});
		expect(msgs[1]).toEqual({
			role: "user",
			content: [
				{ type: "text", text: CONTRACT.imageTexts.companionHeader },
				{ type: "file", mediaType: "image/png", data: { type: "data", data: "aGVsbG8=" } },
			],
		});
	});
	it("a resize note follows the pointer text", () => {
		const note = "Resized from 4000×3000 to 2048×1536.";
		const msgs = buildToolResultMessages([{ id: "c1", result: { ...IMG, note } }], pending("c1"), "gpt-5.4-mini");
		expect(outputOf(msgs[0])).toEqual({
			type: "text",
			value: `${render(CONTRACT.imageTexts.toolPointer, { source: "assets/form.png", mime: "image/png" })} ${note}`,
		});
	});
	it("gpt: two results, second an image -> tool, tool, user; every image in the one companion", () => {
		const img2 = { ...IMG, source: "b.png" };
		const msgs = buildToolResultMessages(
			[{ id: "c1", result: "text" }, { id: "c2", result: IMG }, { id: "c3", result: img2 }],
			pending("c1", "c2", "c3"),
			"gpt-5.4-mini",
		);
		expect(msgs.map((m) => m.role)).toEqual(["tool", "tool", "tool", "user"]);
		const user = msgs[3].content as { type: string }[];
		expect(user.filter((p) => p.type === "file")).toHaveLength(2);
	});
	it("unknown model id with an image does not throw and uses the companion path", () => {
		const msgs = buildToolResultMessages([{ id: "c1", result: IMG }], pending("c1"), "someday-model-9");
		expect(msgs.map((m) => m.role)).toEqual(["tool", "user"]);
		expect(outputOf(msgs[0]).type).toBe("text");
	});
	it("no companion when gpt has no valid images", () => {
		const msgs = buildToolResultMessages([{ id: "c1", result: "t" }], pending("c1"), "gpt-5.4-mini");
		expect(msgs.map((m) => m.role)).toEqual(["tool"]);
	});
	it("missing source falls back to 'image'", () => {
		const msgs = buildToolResultMessages([{ id: "c1", result: { ...IMG, source: "" } }], pending("c1"), "gpt-5");
		expect((outputOf(msgs[0]) as { value: string }).value).toContain("Image image (image/png)");
	});
	it.each(["claude-haiku-4-5", "gpt-5.4-mini"])("unsupported mime is a text error for %s, no image", (model) => {
		const msgs = buildToolResultMessages([{ id: "c1", result: { ...IMG, mime_type: "image/svg+xml" } }], pending("c1"), model);
		expect(msgs).toHaveLength(1);
		const out = outputOf(msgs[0]) as { type: string; value: string };
		expect(out.type).toBe("text");
		expect(out.value).toBe(
			"[Image assets/form.png has unsupported media type image/svg+xml; supported: image/gif, image/jpeg, image/png, image/webp.]",
		);
	});
	it("oversized image data is a text error", () => {
		const big = { ...IMG, data: "x".repeat(2_000_001) };
		const msgs = buildToolResultMessages([{ id: "c1", result: big }], pending("c1"), "claude-haiku-4-5");
		const out = outputOf(msgs[0]) as { type: string; value: string };
		expect(out.type).toBe("text");
		expect(out.value).toBe(
			"[Image assets/form.png is too large to return (2000001 base64 chars > 2000000). Ask the user to attach a smaller version to the chat.]",
		);
	});
	it("image exempt from the stringify cap", () => {
		const big = { ...IMG, data: "x".repeat(CAP + 10_000) };
		const msgs = buildToolResultMessages([{ id: "c1", result: big }], pending("c1"), "claude-haiku-4-5");
		expect(outputOf(msgs[0]).type).toBe("content");
	});
	it("result whose id matches no pending call becomes an error user message", () => {
		const msgs = buildToolResultMessages([{ id: "zzz", result: "x" }], pending("c1"), "claude-haiku-4-5");
		expect(msgs).toHaveLength(1);
		expect(msgs[0].role).toBe("user");
		expect(msgs[0].content).toBe(`Error processing tool result: ${JSON.stringify({ id: "zzz", result: "x" })}`);
	});
	it("entry missing id or result becomes an error user message", () => {
		const bad = { id: "c1" } as unknown as { id: string; result: unknown };
		const msgs = buildToolResultMessages([bad], pending("c1"), "claude-haiku-4-5");
		expect(msgs[0]).toEqual({ role: "user", content: `Error processing tool result: ${JSON.stringify(bad)}` });
	});
	it("error user messages come after every tool message, keeping the tool block contiguous", () => {
		const bad = { id: "zzz", result: "x" };
		const msgs = buildToolResultMessages([bad, { id: "c1", result: "ok" }], pending("c1", "c2"), "claude-haiku-4-5");
		const history: ModelMessage[] = [
			{ role: "user", content: "go" },
			{
				role: "assistant",
				content: [
					{ type: "tool-call", toolCallId: "c1", toolName: "readImage", input: {} },
					{ type: "tool-call", toolCallId: "c2", toolName: "readImage", input: {} },
				],
			},
			...msgs,
		];
		const out = fillOrphanToolResults(history, new Set(["c1"]));
		expect(out.slice(2).map((m) => m.role)).toEqual(["tool", "tool", "user"]);
		expect(JSON.stringify(out[3])).toContain(CONTRACT.notices.cancelledTool);
		expect(out[4].content).toContain("Error processing tool result");
	});
	it("error user messages precede the GPT companion message", () => {
		const msgs = buildToolResultMessages([{ id: "zzz", result: "x" }, { id: "c1", result: IMG }], pending("c1"), "gpt-5.4");
		expect(msgs.map((m) => m.role)).toEqual(["tool", "user", "user"]);
		expect(msgs[1].content).toContain("Error processing tool result");
		expect(JSON.stringify(msgs[2].content)).toContain(CONTRACT.imageTexts.companionHeader.slice(0, 20));
	});
	it("uses the pending call's tool name", () => {
		const msgs = buildToolResultMessages([{ id: "c1", result: "x" }], [{ toolCallId: "c1", toolName: "searchVault" }], "claude-x");
		expect((msgs[0] as { content: { toolName: string }[] }).content[0].toolName).toBe("searchVault");
	});
});

describe("fillOrphanToolResults", () => {
	const call = (id: string) => ({ type: "tool-call" as const, toolCallId: id, toolName: "t", input: {} });
	const tool = (id: string): ModelMessage => ({
		role: "tool",
		content: [{ type: "tool-result", toolCallId: id, toolName: "t", output: { type: "text", value: "ok" } }],
	});
	const base = (): ModelMessage[] => [
		{ role: "user", content: "hi" },
		{ role: "assistant", content: [call("c1"), call("c2"), call("c3")] },
		tool("c1"),
	];

	it("appends a cancelled tool message for the one orphan, without mutating input", () => {
		const input = base();
		const snapshot = JSON.stringify(input);
		const out = fillOrphanToolResults(input, new Set(["c2"]));
		expect(JSON.stringify(input)).toBe(snapshot);
		expect(out).not.toBe(input);
		expect(out).toHaveLength(4);
		expect(out[3]).toEqual({
			role: "tool",
			content: [
				{ type: "tool-result", toolCallId: "c3", toolName: "t", output: { type: "text", value: CONTRACT.notices.cancelledTool } },
			],
		});
	});
	it("fills every orphan in call order", () => {
		const out = fillOrphanToolResults(base(), new Set());
		expect(out.slice(3).map((m) => (m as { content: { toolCallId: string }[] }).content[0].toolCallId)).toEqual(["c2", "c3"]);
	});
	it("inserts before a trailing companion user message", () => {
		const input: ModelMessage[] = [...base(), { role: "user", content: "companion" }];
		const out = fillOrphanToolResults(input, new Set());
		expect(out.map((m) => m.role)).toEqual(["user", "assistant", "tool", "tool", "tool", "user"]);
	});
	it("no-op when the last assistant has no tool calls", () => {
		const input: ModelMessage[] = [{ role: "assistant", content: "done" }, { role: "user", content: "next" }];
		expect(fillOrphanToolResults(input, new Set())).toEqual(input);
		expect(fillOrphanToolResults([], new Set())).toEqual([]);
	});
	it("no-op when all calls are satisfied", () => {
		expect(fillOrphanToolResults(base(), new Set(["c2", "c3"]))).toHaveLength(3);
	});
});
