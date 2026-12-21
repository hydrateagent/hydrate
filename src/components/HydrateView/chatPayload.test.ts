import { describe, expect, it } from "vitest";
import { MAX_ATTACHED_FILE_CHARS } from "../../toolOutputLimits";
import {
	combineMessageContent,
	formatFileInjection,
	formatFileReference,
} from "./chatPayload";

describe("formatFileInjection", () => {
	it("wraps small content unchanged, matching handleSend's current template literal", () => {
		const out = formatFileInjection("a/b.md", "hello world");
		expect(out).toBe(
			"\n\n--- File Content: a/b.md ---\nhello world\n--- End File Content ---",
		);
	});

	it("clamps oversized content and keeps the paging notice inside the wrapper", () => {
		const big = "x".repeat(MAX_ATTACHED_FILE_CHARS + 5000);
		const out = formatFileInjection("notes/huge.md", big);

		expect(out.startsWith("\n\n--- File Content: notes/huge.md ---\n")).toBe(true);
		expect(out.endsWith("\n--- End File Content ---")).toBe(true);
		expect(out).toContain("[Attached file truncated");
		// The notice must land before the closing marker, not after.
		const noticeIndex = out.indexOf("[Attached file truncated");
		const closingIndex = out.indexOf("--- End File Content ---");
		expect(noticeIndex).toBeLessThan(closingIndex);
		// Wrapper overhead means the wrapped output is still bounded, not unbounded.
		expect(out.length).toBeLessThan(big.length);
	});
});

describe("combineMessageContent", () => {
	it("returns the original message unchanged when neither rules nor files are present", () => {
		expect(combineMessageContent("hi there", "", "")).toBe("hi there");
	});

	it("prepends rules context with no separator adjustment (pinned current behavior)", () => {
		const rules = "\n\n--- Begin Applied Rule: r1 ---\nDo the thing\n--- End Applied Rule: r1 ---\n";
		expect(combineMessageContent("hi there", rules, "")).toBe(rules + "hi there");
	});

	it("appends file contents with a blank-line separator when message doesn't already end in one", () => {
		const files = "\n\n--- File Content: a.md ---\nfoo\n--- End File Content ---";
		expect(combineMessageContent("hi there", "", files)).toBe(
			"hi there\n\n" + files,
		);
	});

	it("does not add an extra separator when the combined message already ends in a blank line", () => {
		const files = "\n\n--- File Content: a.md ---\nfoo\n--- End File Content ---";
		// Message already ends with "\n\n" so no extra separator is inserted.
		expect(combineMessageContent("hi there\n\n", "", files)).toBe(
			"hi there\n\n" + files,
		);
	});

	it("combines rules and file contents together, rules first then message then files", () => {
		const rules = "\n\n--- Begin Applied Rule: r1 ---\nDo the thing\n--- End Applied Rule: r1 ---\n";
		const files = "\n\n--- File Content: a.md ---\nfoo\n--- End File Content ---";
		expect(combineMessageContent("hi there", rules, files)).toBe(
			rules + "hi there" + "\n\n" + files,
		);
	});

	it("does not append anything when fileContents is present but blank/whitespace-only", () => {
		expect(combineMessageContent("hi there", "", "   \n  ")).toBe("hi there");
	});

	it("prepends rules even when the original message is empty", () => {
		const rules = "\n\n--- Begin Applied Rule: r1 ---\nDo the thing\n--- End Applied Rule: r1 ---\n";
		expect(combineMessageContent("", rules, "")).toBe(rules);
	});
});

describe("formatFileReference", () => {
	it("emits the exact block with a disk path", () => {
		expect(formatFileReference("hydrate-chats/files/r.pdf", "file:///v/r.pdf")).toBe(
			"\n\n--- Attached File: hydrate-chats/files/r.pdf ---\n" +
				"Disk path: file:///v/r.pdf\n" +
				"This file is not inlined. Read it with an installed tool (for example an MCP document converter) using the disk path.\n" +
				"--- End Attached File ---",
		);
	});

	it("omits the Disk path line and points at the vault path when no URI exists", () => {
		const out = formatFileReference("hydrate-chats/files/r.pdf", null);
		expect(out).not.toContain("Disk path:");
		expect(out).toContain("using the vault path.\n--- End Attached File ---");
		expect(out).not.toContain("using the disk path");
	});
});
