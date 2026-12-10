import { describe, expect, it } from "vitest";
import type { BackendToolCall } from "./backendTypes";
import { proposeEdit } from "./editProposal";

function call(tool: string, params: Record<string, unknown>): BackendToolCall {
	return { action: "tool_call", tool, params: { path: "a.md", ...params }, id: "t1" };
}

describe("proposeEdit", () => {
	it("editFile proposes its full content whatever the note holds", () => {
		const c = call("editFile", { code_edit: "new body" });
		expect(proposeEdit(c, "old")).toEqual({ proposedContent: "new body", errors: [] });
		expect(proposeEdit(c, "changed meanwhile")).toEqual({
			proposedContent: "new body",
			errors: [],
		});
	});

	it("replaceSelectionInFile replaces the selection in the given content", () => {
		const c = call("replaceSelectionInFile", {
			original_selection: "cat",
			new_content: "dog",
		});
		expect(proposeEdit(c, "a cat sat").proposedContent).toBe("a dog sat");
		// The selection is gone from fresh content: nothing changes.
		expect(proposeEdit(c, "a bird sat")).toEqual({
			proposedContent: "a bird sat",
			errors: [],
		});
	});

	it("applyPatchesToFile applies patches against the given content", () => {
		const c = call("applyPatchesToFile", {
			patches: [{ before: "x ", old: "one", after: " y", new: "two" }],
		});
		expect(proposeEdit(c, "x one y")).toEqual({
			proposedContent: "x two y",
			errors: [],
		});
	});

	it("recomputing from changed content reports a patch that no longer applies", () => {
		const c = call("applyPatchesToFile", {
			patches: [{ before: "x ", old: "one", after: " y", new: "two" }],
		});
		expect(proposeEdit(c, "x one y").errors).toEqual([]);
		const fresh = proposeEdit(c, "x ONE y");
		expect(fresh.errors).toEqual(["Context not found for patch."]);
		expect(fresh.proposedContent).toBe("x ONE y");
	});

	it("reports an ambiguous patch and applies the rest", () => {
		const c = call("applyPatchesToFile", {
			patches: [
				{ old: "a", new: "b" },
				{ before: "[", old: "k", after: "]", new: "K" },
			],
		});
		const r = proposeEdit(c, "a a [k]");
		expect(r.errors).toEqual(["Ambiguous context for patch."]);
		expect(r.proposedContent).toBe("a a [K]");
	});

	it("throws when patches is not an array", () => {
		expect(() =>
			proposeEdit(call("applyPatchesToFile", { patches: "nope" }), ""),
		).toThrow("Invalid patches data");
	});
});
