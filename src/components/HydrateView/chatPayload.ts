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
