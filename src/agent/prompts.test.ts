// @vitest-environment node
import { describe, expect, it } from "vitest";
import { CONTRACT } from "./contract";
import { buildSystemPrompt } from "./prompts";

describe("buildSystemPrompt", () => {
	CONTRACT.systemPromptCases.forEach((c, i) => {
		it(`matches backend output byte-for-byte (case ${i})`, () => {
			expect(buildSystemPrompt(c.vaultInstructions, c.memoryIndex)).toBe(c.expected);
		});
	});

	it("base prompt equals fixture systemPrompt", () => {
		expect(buildSystemPrompt()).toBe(CONTRACT.systemPrompt);
	});

	const lone = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])/;
	for (const [label, cap, marker] of [
		["vault instructions", 16_000, "\n[vault instructions truncated]"],
		["memory index", 4_000, "\n[memory index truncated]"],
	] as const) {
		it(`clips ${label} by code points without splitting surrogates`, () => {
			const input = "x".repeat(cap - 1) + "😀😀";
			const out =
				label === "memory index" ? buildSystemPrompt(null, input) : buildSystemPrompt(input);
			expect(lone.test(out)).toBe(false);
			const kept = out.slice(out.indexOf("xxxxxxxxxx"), out.indexOf(marker));
			expect(Array.from(kept)).toHaveLength(cap);
		});
	}
});
