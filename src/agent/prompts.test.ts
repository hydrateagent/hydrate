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
});
