import { clampAttachedFile } from "../../toolOutputLimits";

/**
 * Wraps a single attached file's content for injection into the outgoing
 * message. Content is run through clampAttachedFile so oversized files are
 * head-clamped with a paging notice before hitting the wrapper.
 */
export function formatFileInjection(filePath: string, content: string): string {
	return `\n\n--- File Content: ${filePath} ---\n${clampAttachedFile(content)}\n--- End File Content ---`;
}

/**
 * Reference block for a binary attachment. The bytes are not inlined; the
 * agent is pointed at the file so it can hand the path to an installed tool.
 */
export function formatFileReference(
	vaultPath: string,
	fileUri: string | null,
): string {
	const diskLine = fileUri ? `Disk path: ${fileUri}\n` : "";
	const where = fileUri ? "disk path" : "vault path";
	return (
		`\n\n--- Attached File: ${vaultPath} ---\n` +
		diskLine +
		`This file is not inlined. Read it with an installed tool (for example an MCP document converter) using the ${where}.\n` +
		`--- End Attached File ---`
	);
}

/**
 * Reproduces handleSend's exact concatenation/separator behavior: rules
 * context is prepended, file contents are appended with a blank-line
 * separator only when the combined message doesn't already end in one.
 */
export function combineMessageContent(
	originalMessage: string,
	rulesContext: string,
	fileContents: string,
): string {
	let combined = originalMessage;

	if (rulesContext) {
		combined = rulesContext + combined;
	}

	if (fileContents && fileContents.trim() !== "") {
		if (combined.length > 0 && !combined.endsWith("\n\n")) {
			combined += "\n\n";
		}
		combined += fileContents;
	}

	return combined;
}
