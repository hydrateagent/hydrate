// The content an edit tool proposes for a note, worked out from the note's
// current content. No Obsidian/view imports: unit-testable without a DOM.

import type { BackendToolCall } from "./backendTypes";
import type { Patch } from "../../types";
import { devLog } from "../../utils/logger";

export interface EditProposal {
	proposedContent: string;
	/** Patches that do not apply to `originalContent`; empty when all apply. */
	errors: string[];
}

/**
 * Applies `toolCall` to `originalContent` without writing anything.
 * `editFile` proposes its full content; `replaceSelectionInFile` replaces the
 * first occurrence of its selection (unchanged content when the selection is
 * absent); `applyPatchesToFile` applies each patch whose context occurs
 * exactly once and records an error for every other patch. Throws when the
 * patches parameter is not an array.
 */
export function proposeEdit(
	toolCall: BackendToolCall,
	originalContent: string,
): EditProposal {
	const errors: string[] = [];

	if (toolCall.tool === "editFile") {
		return {
			proposedContent: (toolCall.params.code_edit as string) || "",
			errors,
		};
	}

	if (toolCall.tool === "replaceSelectionInFile") {
		const originalSelection = toolCall.params.original_selection as string;
		const newContent = toolCall.params.new_content as string;
		if (!originalContent.includes(originalSelection)) {
			devLog.warn(
				`Original selection for replaceSelectionInFile not found in ${String(toolCall.params.path)}. Diff may be inaccurate.`,
			);
		}
		return {
			proposedContent: originalContent.replace(originalSelection, newContent),
			errors,
		};
	}

	if (toolCall.tool === "applyPatchesToFile") {
		const patches = toolCall.params.patches as Patch[];
		if (!Array.isArray(patches)) {
			throw new Error("Invalid patches data for applyPatchesToFile.");
		}
		let simulated = originalContent;
		for (const patch of patches) {
			const before = patch.before ?? "";
			const after = patch.after ?? "";
			const contextString = before + patch.old + after;
			const contextIndex = simulated.indexOf(contextString);
			if (contextIndex === -1) {
				devLog.warn(
					`Context for patch not found during simulation: ${JSON.stringify(patch)}`,
				);
				errors.push("Context not found for patch.");
				continue;
			}
			// Ambiguity check - only if context is not empty
			if (
				contextString &&
				simulated.indexOf(contextString, contextIndex + 1) !== -1
			) {
				devLog.warn(
					`Ambiguous context for patch found during simulation: ${JSON.stringify(patch)}`,
				);
				errors.push("Ambiguous context for patch.");
				continue;
			}
			const startIndex = contextIndex + before.length;
			const endIndex = startIndex + patch.old.length;
			simulated =
				simulated.substring(0, startIndex) +
				patch.new +
				simulated.substring(endIndex);
		}
		return { proposedContent: simulated, errors };
	}

	return {
		proposedContent: `Error: Unexpected tool type '${toolCall.tool}' for diff review.`,
		errors,
	};
}
