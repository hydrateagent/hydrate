// @vitest-environment node
import type { ModelMessage, ToolResultPart } from "ai";
import { describe, expect, it } from "vitest";
import { resolveContextLimits } from "../limits";
import { calculateContextStatus, estimateMessagesTokens, estimateTokens } from "./tokens";

describe("estimateTokens", () => {
	it("floors utf8 bytes / 4 with a minimum of 1 for non-empty text", () => {
		expect(estimateTokens("")).toBe(0);
		expect(estimateTokens("abcd")).toBe(1);
		expect(estimateTokens("a")).toBe(1);
		expect(estimateTokens("é")).toBe(1);
		expect(estimateTokens("a".repeat(7))).toBe(1);
		expect(estimateTokens("a".repeat(400))).toBe(100);
	});
});

describe("estimateMessagesTokens", () => {
	it("counts string content", () => {
		expect(estimateMessagesTokens([{ role: "user", content: "a".repeat(400) }])).toBe(100);
	});

	it("counts text parts plus 1000 per image part", () => {
		const m: ModelMessage = {
			role: "user",
			content: [
				{ type: "text", text: "abcd" },
				{ type: "image", image: new Uint8Array([1, 2, 3]) },
			],
		};
		expect(estimateMessagesTokens([m])).toBe(1001);
	});

	it("counts image file parts as 1000 and other files as 0", () => {
		const m: ModelMessage = {
			role: "user",
			content: [
				{ type: "file", data: new Uint8Array([1]), mediaType: "image/png" },
				{ type: "file", data: new Uint8Array([1]), mediaType: "application/pdf" },
			],
		};
		expect(estimateMessagesTokens([m])).toBe(1000);
	});

	it("counts tool-call name plus JSON input, and reasoning text", () => {
		const m: ModelMessage = {
			role: "assistant",
			content: [
				{ type: "text", text: "a".repeat(400) },
				{ type: "reasoning", text: "b".repeat(40) },
				{ type: "tool-call", toolCallId: "t1", toolName: "readFile", input: { path: "x".repeat(396) } },
			],
		};
		const json = JSON.stringify({ path: "x".repeat(396) });
		const expected = 100 + 10 + Math.floor((Buffer.byteLength("readFile") + Buffer.byteLength(json)) / 4);
		expect(estimateMessagesTokens([m])).toBe(expected);
		expect(expected).toBeGreaterThan(210);
	});

	it("counts assistant string content", () => {
		expect(estimateMessagesTokens([{ role: "assistant", content: "a".repeat(40) }])).toBe(10);
	});

	it("counts tool-result text, json, error and content outputs", () => {
		const mk = (output: ToolResultPart["output"]): ModelMessage => ({
			role: "tool",
			content: [{ type: "tool-result", toolCallId: "t1", toolName: "x", output }],
		});
		expect(estimateMessagesTokens([mk({ type: "text", value: "b".repeat(400) })])).toBe(100);
		expect(estimateMessagesTokens([mk({ type: "error-text", value: "b".repeat(40) })])).toBe(10);
		const j = { a: "b".repeat(40) };
		expect(estimateMessagesTokens([mk({ type: "json", value: j })])).toBe(
			Math.floor(Buffer.byteLength(JSON.stringify(j)) / 4),
		);
		expect(estimateMessagesTokens([mk({ type: "execution-denied", reason: "b".repeat(40) })])).toBe(10);
		expect(estimateMessagesTokens([mk({ type: "execution-denied" })])).toBe(0);
		expect(
			estimateMessagesTokens([
				mk({
					type: "content",
					value: [
						{ type: "text", text: "abcd" },
						{ type: "image-data", data: "AAAA", mediaType: "image/png" },
						{ type: "file-data", data: "AAAA", mediaType: "image/png" },
						{ type: "file-data", data: "AAAA", mediaType: "application/pdf" },
					],
				}),
			]),
		).toBe(1 + 1000 + 1000);
	});

	it("sums across messages and ignores system overhead", () => {
		expect(
			estimateMessagesTokens([
				{ role: "system", content: "a".repeat(400) },
				{ role: "user", content: "b".repeat(400) },
			]),
		).toBe(200);
		expect(estimateMessagesTokens([])).toBe(0);
	});
});

describe("calculateContextStatus", () => {
	const limits = resolveContextLimits("claude-sonnet-5");

	it("is below thresholds for small usage and rounds percent_left to 1 decimal", () => {
		const s = calculateContextStatus(10_000, limits);
		expect(s.estimated_tokens).toBe(10_000);
		expect(s.above_warning).toBe(false);
		expect(s.above_autocompact).toBe(false);
		expect(s.percent_left).toBe(Math.round((100 * (limits.effective - 10_000)) / limits.effective * 10) / 10);
	});

	it("flips exactly at the thresholds (>=)", () => {
		expect(calculateContextStatus(limits.warning - 1, limits).above_warning).toBe(false);
		expect(calculateContextStatus(limits.warning, limits).above_warning).toBe(true);
		expect(calculateContextStatus(limits.autocompact - 1, limits).above_autocompact).toBe(false);
		expect(calculateContextStatus(limits.autocompact, limits).above_autocompact).toBe(true);
	});

	it("clamps percent_left at 0", () => {
		expect(calculateContextStatus(limits.effective * 2, limits).percent_left).toBe(0);
	});
});

describe("estimateMessagesTokens hardening", () => {
	it("treats a malformed content output (non-array value) as 0 instead of throwing", () => {
		const m = {
			role: "tool",
			content: [{ type: "tool-result", toolCallId: "c", toolName: "readFile", output: { type: "content", value: "oops" } }],
		} as unknown as ModelMessage;
		expect(estimateMessagesTokens([m])).toBe(0);
	});
});
