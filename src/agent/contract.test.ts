// @vitest-environment node
import { describe, expect, it } from "vitest";
import { CONTRACT } from "./contract";

describe("backend contract fixture", () => {
	it("has the 9 built-in tools in backend order", () => {
		expect(CONTRACT.tools.map((t) => t.name)).toEqual([
			"readFile",
			"readImage",
			"fetchImage",
			"save_memory",
			"editFile",
			"replaceSelectionInFile",
			"applyPatchesToFile",
			"search_project",
			"context_search",
		]);
	});

	it("carries the system prompt and the cancel notice", () => {
		expect(CONTRACT.systemPrompt.length).toBeGreaterThan(1000);
		expect(CONTRACT.notices.cancelledTool).toBe(
			"Tool execution cancelled by user."
		);
	});

	it("keeps the tool-result truncation suffix as a template", () => {
		const suffix = CONTRACT.notices.toolResultTruncatedSuffix;
		expect(suffix).toContain("{length}");
		expect(suffix).toContain("{cap}");
	});
});
