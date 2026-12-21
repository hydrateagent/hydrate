import { Notice, TFile } from "obsidian";
import type { HydrateView } from "./hydrateView";
import type { ChatTask } from "./chatTask";
import { RegistryEntry } from "../../types"; // Added import
import {
	addMessageToChat,
	renderDocumentPills,
	renderFilePills as renderDomFilePills,
	renderImagePreviews as renderDomImagePreviews,
	setLoadingState as setDomLoadingState,
	setSuggestions as setDomSuggestions,
	setTextContent as setDomTextContent,
} from "./domUtils";
import { NoteSearchModal } from "./NoteSearchModal";
import { SlashCommandModal } from "./SlashCommandModal";
import { devLog } from "../../utils/logger";
import { readVaultInstructions } from "../../vaultInstructions";
import { buildMemoryIndex } from "../../memoryTools";
import { isCreateViewCommand, handleCreateView, isEditViewCommand, handleEditViewCommand } from "./createViewHandler";
import {
	extractImagesFromDataTransfer,
	processImageFiles,
	saveImageToVault,
} from "./imageUtils";
import { StoredImageAttachment } from "../../types";
import { customImageRefusal } from "../../models";
import { combineMessageContent, formatFileReference } from "./chatPayload";
import {
	diskUriFor,
	hasSendableContent,
	saveDocumentToVault,
	splitDroppedFiles,
	tooLargeMessage,
	vaultPillPayload,
	withDocumentLines,
} from "./attachedDocuments";

// Define types for clarity if needed, e.g., for state or complex parameters

/**
 * Clears the shown task's chat and the chat input.
 * Also aborts the task's running request.
 */
export const handleClear = (view: HydrateView): void => {
	const task = view.shownTask;
	// Abort any running request; the session is dropped once the run
	// settles, and the task goes back to idle.
	void view.resetSession(task).then(() => view.markIdle(task));
	if (task.abortController) {
		task.abortController.abort();
		task.abortController = null;
	}

	// Reset loading state if active
	if (task.loadingMessage !== null) {
		setDomLoadingState(view, task, false);
	}

	setDomTextContent(view, "");
	// Attached FILES survive a chat clear on purpose: the file list always
	// contains the selected note unless the user explicitly removes a pill.
	// Images, dropped documents and captured selections are message-scoped,
	// so they do clear.
	view.attachedImages = [];
	view.attachedDocuments = [];
	view.capturedSelections = [];
	renderDomFilePills(view);
	renderDomImagePreviews(view);
	task.conversationId = null;
	task.sentFileContentRegistry.clear();
	task.appliedRuleIds.clear();
	view.resetContextMeter(task);

	// Clear chat history state
	task.turns = [];
	task.chatId = null;
	task.title = null;

	while (task.chatEl.firstChild) {
		task.chatEl.removeChild(task.chatEl.firstChild);
	}
	addMessageToChat(
		view,
		task,
		"system",
		"Chat cleared. New conversation started.",
	);
	view.textInput.addClass("hydrate-textarea-auto-height");
	view.textInput.dispatchEvent(new Event("input"));
	view.textInput.focus();
};

/** Shows the refusal and returns true when the selected custom model is set up without image support. */
function refuseImages(view: HydrateView, task: ChatTask): boolean {
	const refusal = customImageRefusal(view.plugin.settings, view.plugin.getSelectedModel());
	if (!refusal) return false;
	addMessageToChat(view, task, "system", refusal, true);
	return true;
}

/**
 * Handles image files dropped into the input area.
 */
async function handleImageDrop(
	view: HydrateView,
	task: ChatTask,
	files: File[],
): Promise<void> {
	if (refuseImages(view, task)) return;
	const { attachments, errors } = await processImageFiles(files);

	// Show errors if any
	if (errors.length > 0) {
		errors.forEach((error) => {
			addMessageToChat(view, task, "system", error, true);
		});
	}

	// Add valid images to state
	if (attachments.length > 0) {
		view.attachedImages.push(...attachments);
		renderImagePreviews(view);
		devLog.debug(`Added ${attachments.length} image(s) to attachedImages`);
	}
}

/**
 * Attaches dropped or pasted non-image files as document pills. Files over
 * the size limit are refused with a message; none is dropped silently.
 */
function attachDocuments(
	view: HydrateView,
	task: ChatTask,
	documents: File[],
	tooLarge: File[],
): void {
	for (const file of tooLarge) {
		addMessageToChat(view, task, "system", tooLargeMessage(file.name), true);
	}
	if (documents.length > 0) {
		view.attachedDocuments.push(...documents);
		renderDocumentPills(view);
		devLog.debug(`Attached ${documents.length} document(s)`);
	}
}

/**
 * Handles paste events to capture images and other files from the clipboard.
 */
export const handlePaste = async (view: HydrateView, event: ClipboardEvent): Promise<void> => {
	if (!event.clipboardData) return;

	const imageFiles = extractImagesFromDataTransfer(event.clipboardData);
	const { documents, tooLarge } = splitDroppedFiles(
		Array.from(event.clipboardData.files ?? []),
	);
	if (imageFiles.length === 0 && documents.length === 0 && tooLarge.length === 0) {
		return;
	}

	// Prevent default paste behavior for files
	event.preventDefault();
	const task = view.shownTask;
	attachDocuments(view, task, documents, tooLarge);
	if (imageFiles.length === 0 || refuseImages(view, task)) return;

	const { attachments, errors } = await processImageFiles(imageFiles);

	// Show errors if any
	if (errors.length > 0) {
		errors.forEach((error) => {
			addMessageToChat(view, task, "system", error, true);
		});
	}

	// Add valid images to state
	if (attachments.length > 0) {
		view.attachedImages.push(...attachments);
		renderImagePreviews(view);
		devLog.debug(`Pasted ${attachments.length} image(s)`);
	}
};

/**
 * Renders image preview thumbnails in the input area.
 */
function renderImagePreviews(view: HydrateView): void {
	renderDomImagePreviews(view);
}

/**
 * Handles file drops into the input area.
 */
export const handleDrop = async (view: HydrateView, event: DragEvent): Promise<void> => {
	event.preventDefault();
	event.stopPropagation();
	const task = view.shownTask;
	const containerEl = view.containerEl;
	const inputSection = containerEl.querySelector(".hydrate-input-section");
	if (!inputSection) return;
	inputSection.classList.remove("hydrate-drag-over");

	if (!event.dataTransfer) {
		devLog.warn("Hydrate drop: No dataTransfer available.");
		return;
	}

	// OS files: images go to the image pipeline, anything else becomes a
	// document pill. A note dragged from the file explorer carries no File
	// objects and falls through to path handling.
	const imageFiles = extractImagesFromDataTransfer(event.dataTransfer);
	const files = Array.from(event.dataTransfer.files ?? []);
	// A Finder folder arrives as a File with no usable content; refuse it by name.
	const folderIndexes = new Set<number>();
	Array.from(event.dataTransfer.items ?? [])
		.filter((item) => item.kind === "file")
		.forEach((item, i) => {
			if (item.webkitGetAsEntry?.()?.isDirectory) folderIndexes.add(i);
		});
	const folders = files.filter((_, i) => folderIndexes.has(i));
	for (const folder of folders) {
		addMessageToChat(view, task, "system", `${folder.name} is a folder and was not attached.`, true);
	}
	const { documents, tooLarge } = splitDroppedFiles(
		files.filter((_, i) => !folderIndexes.has(i)),
	);
	if (folders.length > 0 && imageFiles.length === 0 && documents.length === 0 && tooLarge.length === 0) {
		return;
	}
	if (imageFiles.length > 0 || documents.length > 0 || tooLarge.length > 0) {
		attachDocuments(view, task, documents, tooLarge);
		if (imageFiles.length > 0) {
			await handleImageDrop(view, task, imageFiles);
		}
		return;
	}

	// Fall through to existing file path handling
	let pathData = "";
	if (event.dataTransfer.types.includes("text/uri-list")) {
		pathData = event.dataTransfer.getData("text/uri-list");
	} else if (event.dataTransfer.types.includes("text/plain")) {
		pathData = event.dataTransfer.getData("text/plain");
	}

	if (!pathData) {
		devLog.warn("Hydrate drop: Could not extract path data.");
		return;
	}

	const potentialPaths = pathData
		.split(/\r?\n/)
		.map((p) => p.trim())
		.filter((p) => p);
	const allVaultFiles = view.app.vault.getFiles();
	let filesAdded = 0;
	const failedPaths: string[] = [];

	potentialPaths.forEach((potentialPath) => {
		let vaultPath: string | null = null;
		let foundVaultFile: TFile | null = null;
		let normalizedPathForComparison: string | null = null;

		// ... (rest of path resolution logic from HydrateView.handleDrop) ...
		if (
			potentialPath.startsWith("obsidian://open?vault=") ||
			potentialPath.startsWith("obsidian://vault/")
		) {
			try {
				const url = new URL(potentialPath);
				const filePathParam = url.searchParams.get("file");
				if (filePathParam) {
					normalizedPathForComparison =
						decodeURIComponent(filePathParam);
				} else {
					devLog.warn(
						`Hydrate drop: No 'file' param in URI: ${potentialPath}`,
					);
				}
			} catch (e) {
				devLog.error(
					`Hydrate drop: Error parsing URI: ${potentialPath}`,
					e,
				);
			}
		} else if (potentialPath.startsWith("file://")) {
			try {
				let osPath = decodeURIComponent(potentialPath.substring(7));
				if (/^\/[a-zA-Z]:/.test(osPath)) {
					osPath = osPath.substring(1);
				}
				normalizedPathForComparison = osPath.replace(/\\/g, "/");
			} catch (e) {
				devLog.error(
					`Hydrate drop: Error decoding file URI: ${potentialPath}`,
					e,
				);
			}
		} else {
			normalizedPathForComparison = potentialPath.replace(/\\/g, "/");
		}

		if (normalizedPathForComparison) {
			const directMatch = view.app.vault.getAbstractFileByPath(
				normalizedPathForComparison,
			);
			if (directMatch instanceof TFile) {
				foundVaultFile = directMatch;
			}
			if (!foundVaultFile) {
				const lowerCaseNormalized =
					normalizedPathForComparison.toLowerCase();
				foundVaultFile =
					allVaultFiles.find(
						(vf: TFile) =>
							lowerCaseNormalized.endsWith(
								"/" + vf.path.toLowerCase(),
							) || lowerCaseNormalized === vf.path.toLowerCase(),
					) || null;
			}
			if (!foundVaultFile) {
				const possibleMatches = allVaultFiles.filter((vf: TFile) =>
					vf.path
						.toLowerCase()
						.startsWith(
							normalizedPathForComparison.toLowerCase() + ".",
						),
				);
				if (possibleMatches.length === 1) {
					foundVaultFile = possibleMatches[0];
				} else if (possibleMatches.length > 1) {
					devLog.warn(
						`Hydrate drop: Ambiguous match for ${normalizedPathForComparison}: Found ${possibleMatches
							.map((f: TFile) => f.path)
							.join(", ")}`,
					);
				}
			}
		}

		if (foundVaultFile) {
			vaultPath = foundVaultFile.path;
		}

		if (vaultPath) {
			if (!task.attachedFiles.includes(vaultPath)) {
				task.attachedFiles.push(vaultPath);
				task.wasInitiallyAttached = false;
				filesAdded++;
			} else {
				// Optional: Notice if file already attached
			}
		} else {
			failedPaths.push(potentialPath);
		}
	});

	if (filesAdded > 0) {
		renderDomFilePills(view);
		new Notice(`Added ${filesAdded} file(s).`);
	}

	if (failedPaths.length > 0) {
		new Notice(
			`Could not resolve ${failedPaths.length} dropped item(s) to vault files.`,
		);
	}
};

/**
 * Removes a specific file pill and the corresponding file from the attached list.
 */
export const removeFilePill = (view: HydrateView, filePath: string): void => {
	const task = view.shownTask;
	const initialLength = task.attachedFiles.length;
	task.attachedFiles = task.attachedFiles.filter(
		(path: string) => path !== filePath,
	);
	const removed = initialLength > task.attachedFiles.length;

	if (removed) {
		// If we're removing the last file, or if we had only one file and it was initially attached,
		// reset the flag so the next active file can be auto-attached
		if (task.attachedFiles.length === 0) {
			task.wasInitiallyAttached = false;
		}

		if (filePath === view.initialFilePathFromState) {
			view.initialFilePathFromState = null;
		}

		renderDomFilePills(view);
	}
};

/**
 * Sends the current input and attached files to the agent, on the task shown
 * when Send was pressed. Everything after the first await uses that task.
 */
export const handleSend = async (view: HydrateView): Promise<void> => {
	const task = view.shownTask;
	if (task.loadingMessage !== null) return;

	if (
		view.suggestions.length > 0 &&
		view.activeSuggestionIndex !== -1 &&
		view.suggestionsContainer?.hasClass("hydrate-suggestions-visible")
	) {
		handleSuggestionSelect(view, view.activeSuggestionIndex);
		return;
	}

	// Images attached before switching to a custom model without image support stay attached.
	if (view.attachedImages.length > 0 && refuseImages(view, task)) return;

	const originalMessageContent = view.textInput.value.trim();
	// The images this message sends, taken before the first await. The
	// input's image list is pane-wide; only these leave it when the run ends.
	const sentImages = [...view.attachedImages];
	// Same for dropped documents: only these leave the pane-wide list.
	const sentDocuments = [...view.attachedDocuments];

	// --- Handle /create-view command ---
	if (isCreateViewCommand(originalMessageContent)) {
		setDomTextContent(view, ""); // Clear input
		await handleCreateView(view, task, originalMessageContent);
		return;
	}

	// --- Handle /edit-view command ---
	if (isEditViewCommand(originalMessageContent)) {
		setDomTextContent(view, ""); // Clear input
		await handleEditViewCommand(view, task, originalMessageContent);
		return;
	}

	let payloadContent = originalMessageContent;

	// --- Step 1: Handle /selectNN commands ---
	const capturedSelections = [...view.capturedSelections]; // Copy array

	// Check for orphaned /selectXX tokens (tokens without corresponding captured selections)
	const selectTokenRegex = /\/select(\d{2})/g;
	const foundTokens = [...payloadContent.matchAll(selectTokenRegex)];
	const orphanedTokens: string[] = [];

	for (const match of foundTokens) {
		const tokenIndex = parseInt(match[1], 10); // Extract the number (e.g., "01" -> 1)
		if (tokenIndex > capturedSelections.length) {
			orphanedTokens.push(match[0]); // Full token like "/select01"
		}
	}

	if (orphanedTokens.length > 0) {
		const errorMsg = `Cannot send message: Found selection tokens (${orphanedTokens.join(
			", ",
		)}) but only ${
			capturedSelections.length
		} text selections were captured.\n\nTo use text selections:\n1. Select text in a note\n2. Right-click and choose "Capture Selection for Hydrate"\n3. Then use /select01, /select02, etc. in your message\n\nAlternatively, you can replace "${
			orphanedTokens[0]
		}" with the actual text you want to modify.`;
		addMessageToChat(view, task, "system", errorMsg, true);
		setDomLoadingState(view, task, false);
		return; // Exit early to prevent sending malformed message
	}

	if (capturedSelections.length > 0) {
		for (let i = 0; i < capturedSelections.length; i++) {
			const index = i + 1; // 1-based index for token
			const formattedIndex = index.toString().padStart(2, "0");
			const token = `/select${formattedIndex}`;
			const selectionText = capturedSelections[i];

			if (payloadContent.includes(token)) {
				const replacement = `\n\n--- Selected Text ${index} ---\n${selectionText}\n--- End Selected Text ${index} ---\n`;
				// Use replaceAll in case the same token was somehow added multiple times (though command logic prevents this)
				payloadContent = payloadContent.replaceAll(token, replacement);
			} else {
				devLog.warn(
					`[handleSend] Token ${token} not found in payloadContent, but selection ${index} was captured.`,
				);
				devLog.warn(
					`[handleSend] All tokens in payloadContent:`,
					payloadContent.match(/\/select\d+/g),
				);
			}
		}
		// Clear the selections array in the view state AFTER processing
		view.capturedSelections = [];
	}
	// --- End Step 1 ---

	// --- Step 2: Handle registered slash commands ---
	const registeredEntries = view.plugin.getRegistryEntries();
	if (registeredEntries.length > 0) {
		const triggerMap = new Map<string, string>();
		registeredEntries.forEach((entry: RegistryEntry) => {
			// Use RegistryEntry type
			if (entry.slashCommandTrigger) {
				triggerMap.set(entry.slashCommandTrigger, entry.content);
			}
		});

		if (triggerMap.size > 0) {
			const escapedTriggers = Array.from(triggerMap.keys()).map((cmd) =>
				cmd.replace(/[-/\\^$*+?.()|[\]{}]/g, "\\$&"),
			);
			// Regex to find registered commands *only*
			const commandRegex = new RegExp(
				`(?<!\\S)(${escapedTriggers.join("|")})(?=\\s|$)`, // Added negative lookbehind for start of word
				"g",
			);

			// Perform replacement directly on payloadContent
			payloadContent = payloadContent.replace(commandRegex, (match) => {
				// Replace the trigger entirely with its mapped content
				return triggerMap.get(match) ?? ""; // Return empty string if no content
			});
		}
	}
	// --- End Step 2 ---

	// --- Step 3: Read and Inject Attached File Contents ---
	let fileContentsToSend = "";
	const currentAttachedFiles = [...task.attachedFiles];
	const currentConvoId = task.conversationId; // Can be null on first turn

	// --- NEW: Step 3: Inject Rules Based on Frontmatter ---
	let rulesContextToSend = "";
	// const rulesToApplyThisTurn: RuleEntry[] = []; // Optional: For logging/debugging

	for (const filePath of currentAttachedFiles) {
		try {
			const file = view.app.vault.getAbstractFileByPath(filePath);
			if (file instanceof TFile) {
				const fileCache = view.app.metadataCache.getFileCache(file);
				// Frontmatter values are untyped; this key may be a string, a
				// list of strings, or absent entirely.
				const ruleTags: unknown =
					fileCache?.frontmatter?.["hydrate-rules"];

				let currentFileRuleIds: string[] = [];
				if (typeof ruleTags === "string") {
					currentFileRuleIds = [ruleTags.trim()];
				} else if (Array.isArray(ruleTags)) {
					currentFileRuleIds = ruleTags
						.filter((tag): tag is string => typeof tag === "string")
						.map((tag) => tag.trim());
				}

				for (const ruleId of currentFileRuleIds) {
					if (ruleId && !task.appliedRuleIds.has(ruleId)) {
						const rule = view.plugin.getRuleById(ruleId);
						if (rule) {
							task.appliedRuleIds.add(ruleId);
							// rulesToApplyThisTurn.push(rule); // Optional
							rulesContextToSend += `\n\n--- Begin Applied Rule: ${rule.id} ---\n${rule.ruleText}\n--- End Applied Rule: ${rule.id} ---\n`;
						}
					}
				}
			} else {
				devLog.warn(
					`[handleSend] Could not find TFile for rule check: ${filePath}`,
				);
			}
		} catch (error) {
			devLog.error(
				`[handleSend] Error processing rules for file ${filePath}:`,
				error,
			);
		}
	}
	// --- End NEW Step 3 ---

	// --- Step 4: Read and Inject Attached File Contents ---
	for (const filePath of currentAttachedFiles) {
		let shouldSendContent = false;
		const registryKey = currentConvoId
			? `${currentConvoId}:${filePath}`
			: null;

		if (!currentConvoId) {
			// First turn of a conversation
			shouldSendContent = true;
		} else if (
			registryKey &&
			!task.sentFileContentRegistry.has(registryKey)
		) {
			// Subsequent turn, not sent yet for this convo
			shouldSendContent = true;
		}

		if (shouldSendContent) {
			try {
				const file = view.app.vault.getAbstractFileByPath(filePath);
				if (file instanceof TFile) {
					// Binary files (by extension, or a NUL byte in the
					// text) go as a reference block, never as bytes.
					fileContentsToSend += await vaultPillPayload(
						filePath,
						() => view.app.vault.read(file),
						() => diskUriFor(view.app, filePath),
					);
					// Add to registry ONLY if we have a convo ID (won't have one on the very first send)
					if (registryKey) {
						task.sentFileContentRegistry.add(registryKey);
					}
				} else {
					devLog.warn(
						`[handleSend] Attached path is not a TFile: ${filePath}`,
					);
				}
			} catch (error) {
				devLog.error(
					`[handleSend] Error reading attached file ${filePath}:`,
					error,
				);
			}
		}
	}
	// --- End Step 4 ---

	// --- Step 4b: Save dropped documents and reference them ---
	const reserved = new Set<string>();
	const savedDocuments: File[] = [];
	const savedPaths: string[] = [];
	if (sentDocuments.length > 0) {
		// These documents belong to this send now: take them off the
		// pane-wide list before the first await so another send cannot
		// pick them up while they save.
		view.attachedDocuments = view.attachedDocuments.filter(
			(doc) => !sentDocuments.includes(doc),
		);
		renderDocumentPills(view);
	}
	for (const doc of sentDocuments) {
		try {
			const vaultPath = await saveDocumentToVault(
				view.app,
				doc,
				view.plugin.settings.attachmentsFolder,
				reserved,
			);
			fileContentsToSend += formatFileReference(
				vaultPath,
				diskUriFor(view.app, vaultPath),
			);
			savedDocuments.push(doc);
			savedPaths.push(vaultPath);
		} catch (error) {
			const msg = error instanceof Error ? error.message : "Unknown error";
			new Notice(`Failed to save ${doc.name}: ${msg}`);
		}
	}
	if (sentDocuments.length > 0) {
		// Failed saves go back on the list as pills.
		const failedDocuments = sentDocuments.filter(
			(doc) => !savedDocuments.includes(doc),
		);
		view.attachedDocuments = [...failedDocuments, ...view.attachedDocuments];
		renderDocumentPills(view);
		devLog.debug(
			`Saved ${savedDocuments.length} document(s); ${sentDocuments.length - savedDocuments.length} failed`,
		);
	}
	// --- End Step 4b ---

	// --- Step 5: Construct final payload ---
	const combinedPayload = combineMessageContent(
		payloadContent,
		rulesContextToSend,
		fileContentsToSend,
	);
	// --- END: Corrected Payload Construction ---

	// --- START: Apply diff for conditional send and user message ---
	if (
		!hasSendableContent(
			originalMessageContent,
			currentAttachedFiles.length,
			savedDocuments.length,
		)
	) {
		return;
	}

	// Save images to vault for persistent storage (chat history)
	let storedImages: StoredImageAttachment[] = [];
	if (sentImages.length > 0) {
		devLog.debug(`Attempting to save ${sentImages.length} images to vault`);
		try {
			storedImages = await Promise.all(
				sentImages.map((img, index) =>
					saveImageToVault(view.plugin.app, img, index)
				)
			);
			devLog.debug(`Successfully saved ${storedImages.length} images:`, storedImages.map(s => s.vaultPath));
		} catch (error) {
			devLog.error("Failed to save images to vault:", error);
			new Notice(`Failed to save image to vault: ${error instanceof Error ? error.message : "Unknown error"}`);
			// Fall back to base64 for display but won't persist
		}
	}

	addMessageToChat(
		view,
		task,
		"user",
		withDocumentLines(
			originalMessageContent ||
				`(Sent with ${currentAttachedFiles.length + savedDocuments.length} attached file(s))`,
			savedPaths,
		),
		false,
		undefined,
		storedImages.length > 0
			? storedImages
			: sentImages.map((img) => ({ data: img.data, mimeType: img.mimeType }))
	);
	// --- END: Apply diff for conditional send and user message ---

	let vaultInstructions: string | undefined;
	if (view.plugin.settings.enableVaultInstructions) {
		vaultInstructions = await readVaultInstructions(view.app);
	}

	let memoryIndex: string | undefined;
	if (view.plugin.settings.enableMemories) {
		const mem = await buildMemoryIndex(
			view.app,
			view.plugin.settings.memoryLastUsed,
		);
		if (mem && mem.prunedPaths.length > 0) {
			for (const prunedPath of mem.prunedPaths) {
				delete view.plugin.settings.memoryLastUsed[prunedPath];
			}
			await view.plugin.saveSettings();
		}
		// Cold-start: with memories enabled but none saved yet, send a
		// placeholder instead of omitting the field — the agent prompt's
		// ## Memories section (and with it the SAVE guidance that
		// bootstraps proactive capture) only rides when the field is
		// non-empty. Without this, the model is never told to save
		// until the first memory somehow exists.
		memoryIndex = mem?.index ?? "(no memories saved yet)";
	}

	const images =
		sentImages.length > 0
			? sentImages.map((img) => ({
					data: img.data,
					mimeType: img.mimeType,
				}))
			: undefined;

	const shown = view.shownTask === task;
	if (shown) {
		setDomTextContent(view, "");
		setDomSuggestions(view, []);
	}

	try {
		await view.runAgent(task, {
			text: combinedPayload,
			images,
			vaultInstructions,
			memoryIndex,
		});
	} catch (error: unknown) {
		devLog.error("Error sending message:", error);
		const errorMessage =
			error instanceof Error
				? error.message
				: "Failed to reach the model provider";
		addMessageToChat(view, task, "system", `Error: ${errorMessage}`, true);
		setDomLoadingState(view, task, false);
	} finally {
		if (view.shownTask === task) {
			view.textInput.focus();
			view.textInput.addClass("hydrate-textarea-auto-height");
			view.textInput.dispatchEvent(new Event("input"));
			// Ensure captured selection is cleared even on error
			view.capturedSelections = [];
		}
		view.attachedImages = view.attachedImages.filter(
			(img) => !sentImages.includes(img),
		);
		renderImagePreviews(view);
	}
};

/**
 * Stops the current agent run. The session persists what it has and the
 * run ends with an AbortError, which runAgent does not report again.
 */
export const handleStop = async (view: HydrateView): Promise<void> => {
	const task = view.shownTask;
	if (task.loadingMessage === null || !task.abortController) {
		devLog.warn("Hydrate: Stop clicked, but no request is active.");
		return;
	}

	devLog.debug("Hydrate: Stop requested. Aborting current request...");

	// Abort the frontend fetch request immediately
	task.abortController.abort();
	task.abortController = null; // Clear the controller

	// Stop the loading state visually
	setDomLoadingState(view, task, false);

	// Inform the user
	addMessageToChat(view, task, "system", "Request stopped by user.");

	// Ensure UI is fully reset (e.g., re-enable input if needed)
	view.textInput.disabled = false;
	view.textInput.focus();

	// Close this task's open inline review; the aborted run applies nothing.
	await view.cancelReviewOf(task);
};

/**
 * Handles selection of a suggestion.
 */
export const handleSuggestionSelect = (
	view: HydrateView,
	index: number,
): void => {
	if (
		index < 0 ||
		index >= view.suggestions.length ||
		!view.currentTrigger ||
		view.triggerStartIndex === -1
	) {
		setDomSuggestions(view, []);
		return;
	}

	const selectedEntry = view.suggestions[index];
	if (!selectedEntry?.slashCommandTrigger) return;

	const currentValue = view.textInput.value;
	const triggerEndIndex = view.triggerStartIndex + view.currentTrigger.length;

	const newValue =
		currentValue.substring(0, view.triggerStartIndex) +
		selectedEntry.slashCommandTrigger +
		" " +
		currentValue.substring(triggerEndIndex);

	setDomTextContent(view, newValue);
	setDomSuggestions(view, []);

	const newCursorPos =
		view.triggerStartIndex + selectedEntry.slashCommandTrigger.length + 1;
	view.textInput.focus();
	window.requestAnimationFrame(() => {
		view.textInput.setSelectionRange(newCursorPos, newCursorPos);
	});
};

/**
 * Handles input changes in the text area to show suggestions.
 */
export const handleInputChange = (view: HydrateView): void => {
	const value = view.textInput.value;
	const cursorPos = view.textInput.selectionStart;

	// Track if user is deleting (shorter input than before)
	const currentLength = value.length;
	const isDeleting = currentLength < view.lastInputLength;
	view.lastInputLength = currentLength;
	view.isDeleting = isDeleting;

	if (cursorPos === null) {
		return;
	}
	const textBeforeCursor = value.substring(0, cursorPos);

	// Check for note search pattern [[ first (but not if deleting)
	const noteSearchMatch = textBeforeCursor.match(/\[\[([^\]]*?)$/);
	if (noteSearchMatch && !isDeleting) {
		const triggerStart =
			noteSearchMatch.index !== undefined ? noteSearchMatch.index : -1;

		if (triggerStart !== -1) {
			// Open note search modal
			const modal = new NoteSearchModal(
				view.app,
				view,
				(selectedFile: TFile) => {
					// Add the file to attached files if not already present
					const task = view.shownTask;
					if (!task.attachedFiles.includes(selectedFile.path)) {
						task.attachedFiles.push(selectedFile.path);
						task.wasInitiallyAttached = false; // User manually added a file
						renderDomFilePills(view);
					}

					// Remove the [[ from the input
					const currentValue = view.textInput.value;
					const beforeTrigger = currentValue.substring(
						0,
						triggerStart,
					);
					const afterCursor = currentValue.substring(cursorPos);

					const newValue = beforeTrigger + afterCursor;
					setDomTextContent(view, newValue);

					// Position cursor
					const newCursorPos = beforeTrigger.length;
					view.textInput.focus();
					window.requestAnimationFrame(() => {
						view.textInput.setSelectionRange(
							newCursorPos,
							newCursorPos,
						);
					});
				},
			);

			modal.open();
			return;
		}
	}

	// Check for slash command pattern (but not if deleting)
	const slashMatch = textBeforeCursor.match(/(?:\s|^)(\/([a-zA-Z0-9_-]*))$/);
	if (slashMatch && !isDeleting) {
		const trigger = slashMatch[1];
		const partialCommand = slashMatch[2];
		const triggerStart =
			slashMatch.index !== undefined
				? slashMatch.index + (slashMatch[0].startsWith("/") ? 0 : 1)
				: -1;

		if (triggerStart !== -1) {
			const allEntries = view.plugin.getRegistryEntries();
			const matchingEntries = allEntries.filter(
				(entry: RegistryEntry) =>
					entry.slashCommandTrigger?.startsWith(trigger) &&
					entry.slashCommandTrigger !== "/",
			);

			if (matchingEntries.length > 0) {
				// Open slash command modal
				const modal = new SlashCommandModal(
					view.app,
					view,
					matchingEntries,
					partialCommand,
					(selectedEntry: RegistryEntry) => {
						const currentValue = view.textInput.value;
						const triggerEndIndex = triggerStart + trigger.length;

						const newValue =
							currentValue.substring(0, triggerStart) +
							selectedEntry.slashCommandTrigger +
							" " +
							currentValue.substring(triggerEndIndex);

						setDomTextContent(view, newValue);

						const newCursorPos =
							triggerStart +
							(selectedEntry.slashCommandTrigger?.length || 0) +
							1;
						view.textInput.focus();
						window.requestAnimationFrame(() => {
							view.textInput.setSelectionRange(
								newCursorPos,
								newCursorPos,
							);
						});
					},
				);

				modal.open();
				return;
			}
		}
	}
};

/**
 * Handles keydown events in the input area (e.g., Enter to send).
 */
export const handleInputKeydown = (
	view: HydrateView,
	event: KeyboardEvent,
): void => {
	// Since we're using modals for suggestions, we only need to handle Enter for sending
	if (event.key === "Enter" && !event.shiftKey) {
		event.preventDefault();
		void handleSend(view);
	}
};
