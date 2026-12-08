import {
	ItemView,
	WorkspaceLeaf,
	Notice,
	TFile,
	ViewStateResult,
	normalizePath,
	MarkdownRenderer,
} from "obsidian";
import { createDebounce } from "../../utils/throttle";
import HydratePlugin from "../../main"; // Corrected path to be relative to current dir
// Only the result type is still used; the modal was superseded by the inline
// review system. See hydrateagent/hydrate#2.
import { DiffReviewResult } from "../DiffReviewModal";
import {
	getInlineReviewController,
	InlineReviewController,
} from "../InlineReview"; // New inline review system
import { RegistryEntry, Patch, ChatHistory, ChatTurn, ImageAttachment, isStoredImage } from "../../types"; // Corrected path
import { executeSingleTool } from "./toolDispatch";
import {
	partitionToolCalls,
	runEditToolCalls,
	runNonEditToolCalls,
} from "./toolCallRunner";
import { devLog } from "../../utils/logger";
import { getErrorMessage } from "../../utils/errors";
import { capToolResult } from "../../toolOutputLimits";
import {
	addMessageToChat,
	createStreamingAgentMessage,
	renderFilePills, // Alias dom utils
	setLoadingState, // Alias dom utils
} from "./domUtils"; // Corrected path
import {
	handleClear,
	handleDrop,
	handlePaste,
	handleSend,
	handleStop,
	handleInputChange,
	handleInputKeydown,
} from "./eventHandlers"; // Corrected path
import { ChatHistoryModal } from "./ChatHistoryModal";
import type { BackendToolCall, ToolResult } from "./backendTypes";
import {
	buildSessionHooks,
	describeBackendError,
	legacyTurnsBefore,
} from "./agentUi";
import { AgentSession, type SessionDeps } from "../../agent/session";
import { isAbortError } from "../../agent/llm/errors";
import { customImageRefusal, limitOverridesFor, modelDefaultsFor, modelOptions, selectedModelLabel } from "../../models";
import { ModelSuggestModal } from "./ModelSuggestModal";

export const HYDRATE_VIEW_TYPE = "hydrate-view";

// Interface for HydrateView state
interface HydrateViewState {
	sourceFilePath?: string;
	[key: string]: unknown;
}

export class HydrateView extends ItemView {
	plugin: HydratePlugin;
	textInput: HTMLTextAreaElement;
	chatContainer: HTMLDivElement;
	filePillsContainer: HTMLDivElement;
	public attachedFiles: string[] = [];
	public attachedImages: ImageAttachment[] = [];
	isLoading: boolean = false;
	conversationId: string | null = null;
	stopButton: HTMLButtonElement;
	initialFilePathFromState: string | null = null;
	wasInitiallyAttached: boolean = false;
	loadingIndicator: HTMLDivElement;
	contextMeterEl: HTMLElement;
	modelButtonEl: HTMLButtonElement;

	// --- Slash Command State (Made public for utils & handlers) ---
	suggestions: RegistryEntry[] = [];
	activeSuggestionIndex: number = -1;
	suggestionsContainer: HTMLDivElement | null = null;
	currentTrigger: string | null = null;
	triggerStartIndex: number = -1;
	// --- End Slash Command State ---

	// --- Note Search State (for [[ note linking) ---
	noteSearchActive: boolean = false;
	noteSearchResults: TFile[] = [];
	noteSearchQuery: string = "";
	noteSearchStartIndex: number = -1;
	// --- End Note Search State ---

	// --- Input State Tracking ---
	lastInputLength: number = 0;

	// --- Inline Review Controller ---
	inlineReviewController: InlineReviewController;
	isDeleting: boolean = false;
	// --- End Input State Tracking ---

	// --- Captured Selection State ---
	// capturedSelection: string | null = null; // <<< REMOVED
	capturedSelections: string[] = []; // <<< CHANGED to array
	// --- End Captured Selection State ---

	// --- State for Tracking Sent File Content ---
	sentFileContentRegistry: Set<string> = new Set(); // Stores "conversationId:filePath"
	// --- End State for Tracking Sent File Content ---

	// --- State for Tracking Applied Rules ---
	appliedRuleIds: Set<string> = new Set(); // Stores rule IDs applied in this conversation
	// --- End State for Tracking Applied Rules ---

	// --- Current API Request Controller ---
	abortController: AbortController | null = null; // For cancelling requests
	// --- End Current API Request Controller ---

	// --- Agent Session ---
	// One session per view. A conversation id is never opened while a send on
	// it is in flight: runAgent waits for the previous run to settle first.
	private session: AgentSession | null = null;
	// Settles (never rejects) when the latest runAgent call has finished.
	private currentRun: Promise<void> | null = null;
	// --- End Agent Session ---

	// --- Chat History State ---
	currentChatTurns: ChatTurn[] = []; // Track current conversation turns
	currentChatId: string | null = null; // ID of current saved chat if loaded from history
	isRestoringFromHistory: boolean = false; // Flag to prevent duplicate tracking during restoration

	// Chat Context Suggestions Properties
	suggestedNotes: Array<{ filePath: string; score: number; reason: string }> =
		[];
	suggestionPillsContainer: HTMLDivElement | null = null;
	lastSuggestionRefresh: number = 0; // Timestamp to avoid too frequent refreshes
	activePopup: HTMLDivElement | null = null; // Track active popup
	// --- End Chat History State ---

	constructor(leaf: WorkspaceLeaf, plugin: HydratePlugin) {
		super(leaf);
		this.plugin = plugin;
		this.inlineReviewController = getInlineReviewController(
			this.app,
			plugin,
		);
	}

	getViewType(): string {
		return HYDRATE_VIEW_TYPE;
	}

	getDisplayText(): string {
		return "Hydrate";
	}

	getIcon(): string {
		return "droplet";
	}

	async setState(
		state: HydrateViewState,
		result: ViewStateResult,
	): Promise<void> {
		let fileToAttachPath: string | null = null;

		if (state?.sourceFilePath) {
			fileToAttachPath = state.sourceFilePath;
		} else {
			devLog.warn(
				"HydrateView setState: No sourceFilePath found in state.",
			);
		}

		await super.setState(state, result);

		if (fileToAttachPath && this.attachedFiles.length === 0) {
			this.attachInitialFile(fileToAttachPath);
		} else if (fileToAttachPath && this.attachedFiles.length > 0) {
			devLog.warn(
				"Hydrate [setState]: Files already attached, skipping auto-attach from state.",
			);
		}
	}

	public attachInitialFile(filePath: string) {
		if (filePath && !this.attachedFiles.includes(filePath)) {
			const fileExists =
				this.app.vault.getAbstractFileByPath(filePath) instanceof TFile;
			if (fileExists) {
				this.attachedFiles = [filePath];
				this.initialFilePathFromState = filePath;
				this.wasInitiallyAttached = true;
				if (this.filePillsContainer) {
					// Call the aliased dom util function
					renderFilePills(this); // Pass the view instance
				}
			} else {
				devLog.warn(
					`Hydrate [attachInitialFile]: File path '${filePath}' does not exist or is not a TFile. Not attaching.`,
				);
			}
		} else if (filePath && this.attachedFiles.includes(filePath)) {
			devLog.warn(
				`Hydrate [attachInitialFile]: File ${filePath} already attached.`,
			);
		} else {
			devLog.warn(
				"Hydrate [attachInitialFile]: File path variable was null/empty.",
			);
		}
	}

	// --- File Change Handling ---

	/** Vault deletion: a pill must never point at a file that no longer exists. */
	public handleFileDeleted(path: string): void {
		if (!this.attachedFiles.includes(path)) return;
		this.attachedFiles = this.attachedFiles.filter((p) => p !== path);
		if (this.initialFilePathFromState === path) {
			this.initialFilePathFromState = null;
		}
		if (this.attachedFiles.length === 0) {
			this.wasInitiallyAttached = false;
		}
		renderFilePills(this);
	}

	/** Vault rename: keep pills pointing at the file's new path. */
	public handleFileRenamed(oldPath: string, newPath: string): void {
		const index = this.attachedFiles.indexOf(oldPath);
		if (index === -1) return;
		this.attachedFiles[index] = newPath;
		if (this.initialFilePathFromState === oldPath) {
			this.initialFilePathFromState = newPath;
		}
		renderFilePills(this);
	}

	// Debounced: tab-manager plugins (observed live: Mononote's
	// one-tab-per-note enforcement) bounce leaf activation A->B->A->B within
	// ~300ms on every file switch. Reacting to each bounce made the pills
	// flicker; debouncing collapses the burst to its final state.
	private readonly applyActiveFileChange = createDebounce(
		(newFilePath: string | null) =>
			this.doHandleActiveFileChange(newFilePath),
		200,
	);

	public handleActiveFileChange(newFilePath: string | null) {
		this.applyActiveFileChange(newFilePath);
	}

	private doHandleActiveFileChange(newFilePath: string | null) {
		if (!newFilePath) {
			devLog.warn(
				"Hydrate [handleActiveFileChange]: No active file to auto-attach.",
			);
			return;
		}

		// Auto-attach the new active file if:
		// 1. There are no files currently attached, OR
		// 2. There's only one file attached and it was initially attached (not manually added)
		const shouldAutoAttach =
			this.attachedFiles.length === 0 ||
			(this.attachedFiles.length === 1 && this.wasInitiallyAttached);

		if (shouldAutoAttach && !this.attachedFiles.includes(newFilePath)) {
			this.attachedFiles = [newFilePath];
			this.wasInitiallyAttached = true;

			if (this.filePillsContainer) {
				// Call the aliased dom util function
				renderFilePills(this); // Pass the view instance
			}
		}
	}

	// --- UI Creation and Event Binding ---

	async onOpen(): Promise<void> {
		const container = this.containerEl.children[1];
		container.empty();
		container.addClass("hydrate-view");

		// Await any async initialization if needed
		await Promise.resolve();

		// Styles are now loaded from hydrate-styles.css

		// Auto-adjust textarea height based on content
		const adjustTextareaHeight = () => {
			// Note: Dynamic height adjustment disabled to avoid direct style manipulation
			// The textarea will use fixed CSS height classes instead
			this.textInput.classList.add("hydrate-textarea-auto-height");
		};

		// Create suggestion pills container (above chat area)
		this.suggestionPillsContainer = container.createDiv({
			cls: "hydrate-suggestion-pills",
		});

		// Create chat container
		this.chatContainer = container.createDiv({
			cls: "hydrate-chat-container",
		});

		// Create input section
		const inputSection = container.createDiv({
			cls: "hydrate-input-section",
		});

		// Create file pills container
		this.filePillsContainer = inputSection.createDiv({
			cls: "hydrate-file-pills",
		});

		// Create chat history controls container
		const chatHistoryContainer = inputSection.createDiv({
			cls: "hydrate-chat-history-controls",
		});

		// Create new chat button (plus icon)
		const newChatButton = chatHistoryContainer.createEl("button", {
			cls: "hydrate-button hydrate-icon-button",
			attr: { title: "New chat" },
		});
		newChatButton.createSpan({ text: "+" });

		// Create chat history button (history icon)
		const chatHistoryButton = chatHistoryContainer.createEl("button", {
			cls: "hydrate-button hydrate-icon-button",
			attr: { title: "Chat history" },
		});
		chatHistoryButton.createSpan({ text: "↺" });

		// Create export chat button (download icon)
		const exportChatButton = chatHistoryContainer.createEl("button", {
			cls: "hydrate-button hydrate-icon-button",
			attr: { title: "Export chat as note" },
		});
		exportChatButton.createSpan({ text: "↓" });

		// Status row: the model button and the context meter
		const statusRow = inputSection.createDiv({
			cls: "hydrate-status-row",
		});

		this.modelButtonEl = statusRow.createEl("button", {
			cls: "hydrate-model-button",
			attr: { title: "Change model", "aria-label": "Change model" },
		});
		this.modelButtonEl.addEventListener("click", () => this.openModelPicker());
		this.updateModelButton();

		// Create context meter (hidden until first context_status arrives)
		this.contextMeterEl = statusRow.createDiv({
			cls: "hydrate-context-meter",
		});
		this.contextMeterEl.hide();

		// Create input container with relative positioning for button overlay
		const inputContainer = inputSection.createDiv({
			cls: "hydrate-input-container",
		});

		// Create textarea that fills the container
		this.textInput = inputContainer.createEl("textarea", {
			cls: "hydrate-textarea",
			attr: { placeholder: "Ask a question or request an action..." },
		});

		// Create suggestions container (dropdown for slash commands and note search)
		this.suggestionsContainer = inputContainer.createDiv({
			cls: "hydrate-suggestions-container",
		});
		this.suggestionsContainer.addClass("hydrate-suggestions-container");

		// Create button container positioned inside the textarea
		const buttonContainer = inputContainer.createDiv({
			cls: "hydrate-button-overlay",
		});

		// Create send button
		const sendButton = buttonContainer.createEl("button", {
			cls: "hydrate-button hydrate-overlay-button",
			text: "Send",
		});

		// Create stop button (initially hidden)
		this.stopButton = buttonContainer.createEl("button", {
			cls: "hydrate-button hydrate-overlay-button",
			text: "Stop",
		});
		this.stopButton.addClass("hydrate-stop-button-default");

		// Create clear button
		const clearButton = buttonContainer.createEl("button", {
			cls: "hydrate-button hydrate-overlay-button",
			text: "Clear",
		});

		// Create loading indicator
		this.loadingIndicator = this.chatContainer.createDiv({
			cls: "hydrate-loading",
			text: "Processing...",
		});
		this.loadingIndicator.addClass("hydrate-loading-indicator-default");

		// Bind event handlers using imported functions
		this.textInput.addEventListener("input", () => handleInputChange(this));
		this.textInput.addEventListener("keydown", (e) =>
			handleInputKeydown(this, e),
		);
		// Handle paste for images
		this.textInput.addEventListener("paste", (e: ClipboardEvent) => {
			handlePaste(this, e).catch((error: unknown) => {
				devLog.error("Paste handling failed", error);
			});
		});
		sendButton.addEventListener("click", () => void handleSend(this));
		clearButton.addEventListener("click", () => void handleClear(this));
		this.stopButton.addEventListener("click", () => void handleStop(this));
		newChatButton.addEventListener("click", () => {
			void this.handleNewChat();
		});
		chatHistoryButton.addEventListener("click", () =>
			this.handleChatHistory(),
		);
		exportChatButton.addEventListener("click", () => {
			void this.handleExportChat();
		});

		// Add drag and drop support
		container.addEventListener("dragover", (e) => e.preventDefault());
		container.addEventListener("dragenter", (e) => {
			e.preventDefault();
			const inputSection = container.querySelector(
				".hydrate-input-section",
			);
			if (inputSection) {
				inputSection.classList.add("hydrate-drag-over");
			}
		});
		container.addEventListener("dragleave", (e) => {
			e.preventDefault();
			const dragEvent = e as DragEvent;
			// Only remove the class if we're leaving the container entirely
			if (!container.contains(dragEvent.relatedTarget as Node)) {
				const inputSection = container.querySelector(
					".hydrate-input-section",
				);
				if (inputSection) {
					inputSection.classList.remove("hydrate-drag-over");
				}
			}
		});
		container.addEventListener("drop", (e) => {
			handleDrop(this, e as DragEvent).catch((error: unknown) => {
				devLog.error("Drop handling failed", error);
			});
		});

		// Auto-adjust textarea height on input
		this.textInput.addEventListener("input", adjustTextareaHeight);

		// Initialize with current active file if available
		const activeFile = this.app.workspace.getActiveFile();
		if (activeFile) {
			this.handleActiveFileChange(activeFile.path);
		}
	}

	// --- Agent Session ---

	private sessionDeps(): SessionDeps {
		const plugin = this.plugin;
		return {
			store: plugin.conversationStore,
			keys: () => plugin.keys(),
			modelId: () => plugin.getSelectedModel(),
			limitOverrides: (modelId) => limitOverridesFor(plugin.settings, modelId),
			modelDefaults: (modelId) => modelDefaultsFor(plugin.settings, modelId),
			supportsImages: (modelId) => customImageRefusal(plugin.settings, modelId) === null,
			mcpTools: () => {
				if (!plugin.mcpManager) return [];
				try {
					return plugin.mcpManager.getAllDiscoveredTools();
				} catch (error) {
					devLog.warn("[runAgent] Error collecting MCP tools:", error);
					return [];
				}
			},
		};
	}

	/**
	 * Runs one user message through the agent session: model steps and tool
	 * batches until the model stops calling tools. Errors are reported in the
	 * chat; Stop (AbortError) is reported by handleStop.
	 */
	async runAgent(input: {
		text: string;
		images?: { data: string; mimeType: string }[];
		vaultInstructions?: string;
		memoryIndex?: string;
	}): Promise<void> {
		this.abortController?.abort();
		const controller = new AbortController();
		this.abortController = controller;
		setLoadingState(this, true, "Agent is thinking");

		const legacyTurns = legacyTurnsBefore(this.currentChatTurns);
		const previous = this.currentRun;
		let settle!: () => void;
		this.currentRun = new Promise<void>((resolve) => {
			settle = resolve;
		});

		const { hooks, discard } = buildSessionHooks(
			{
				createBubble: () => createStreamingAgentMessage(this),
				renderAgentMessage: (text, thinking) =>
					this.renderAgentMessage(text, thinking),
				addAgentMessage: (text) => {
					addMessageToChat(this, "agent", text);
					return Promise.resolve();
				},
				setLoading: (message) => setLoadingState(this, true, message),
				runTools: (calls, signal) => this.processToolCalls(calls, signal),
				updateContextMeter: ({ text, warning }) => {
					this.contextMeterEl.setText(text);
					this.contextMeterEl.toggleClass(
						"hydrate-context-meter--warning",
						warning,
					);
					this.contextMeterEl.show();
				},
			},
			{
				streaming: this.plugin.settings.enableStreaming,
				signal: controller.signal,
			},
		);

		try {
			// The previous run was aborted above; it persists before settling.
			if (previous) await previous;
			// Stopped or superseded while queued: nothing to send.
			if (controller.signal.aborted) return;

			if (!this.session) {
				const session = await AgentSession.open(
					this.sessionDeps(),
					this.conversationId,
					{
						vaultInstructions: input.vaultInstructions,
						memoryIndex: input.memoryIndex,
						legacyTurns,
					},
				);
				this.session = session;
				this.conversationId = session.id;
				if (session.wasCorrupt) {
					new Notice(
						"Hydrate could not read the saved conversation and started a new one.",
					);
				}
			}

			await this.session.send(
				{ text: input.text, images: input.images },
				hooks,
				controller.signal,
			);
		} catch (error: unknown) {
			discard();
			if (!isAbortError(error)) {
				devLog.error("Agent run failed:", error);
				const errorMessage =
					error instanceof Error ? error.message : "Unknown error";
				new Notice(`Hydrate error: ${errorMessage}`);
				addMessageToChat(this, "agent", describeBackendError(error));
			}
		} finally {
			// A newer runAgent call owns the controller and loading state.
			if (
				this.abortController === controller ||
				this.abortController === null
			) {
				this.abortController = null;
				setLoadingState(this, false);
			}
			settle();
		}
	}

	/**
	 * Aborts the current run, waits for it to settle (the session persists on
	 * abort), then drops the session so the next message opens a new one.
	 */
	async resetSession(): Promise<void> {
		this.abortController?.abort();
		const run = this.currentRun;
		if (run) await run;
		this.session = null;
	}

	/** Renders a finished agent reply, with a collapsed thinking section when present. */
	private async renderAgentMessage(
		text: string,
		thinking: string,
	): Promise<void> {
		if (thinking) {
			const container = createDiv();

			// Collapsible thinking section
			const details = createEl("details");
			details.className = "hydrate-thinking-section";
			const summary = createEl("summary");
			summary.className = "hydrate-thinking-summary";
			summary.textContent = "Model thinking...";
			details.appendChild(summary);
			const thinkingContent = createDiv();
			thinkingContent.className = "hydrate-thinking-content";
			thinkingContent.textContent = thinking;
			details.appendChild(thinkingContent);
			container.appendChild(details);

			// Main text content - render as markdown
			const textDiv = createDiv();
			await MarkdownRenderer.render(
				this.plugin.app,
				text,
				textDiv,
				"",
				this,
			);
			container.appendChild(textDiv);

			addMessageToChat(this, "agent", container, false, text);
		} else {
			addMessageToChat(this, "agent", text);
		}
	}

	/**
	 * Runs one tool batch. Once `signal` aborts, no further tool runs and a
	 * pending edit review is cancelled; only finished results are returned.
	 */
	private async processToolCalls(
		toolCalls: BackendToolCall[],
		signal: AbortSignal,
	): Promise<ToolResult[]> {
		// Add tool call indication to chat for each tool being called
		for (const toolCall of toolCalls) {
			const toolDisplayName = toolCall.mcp_info?.server_name
				? `${toolCall.tool} (${toolCall.mcp_info.server_name})`
				: toolCall.tool;
			addMessageToChat(
				this,
				"system",
				`Calling tool: ${toolDisplayName}`,
			);
		}

		// Separate tool calls that need review from those that can execute directly
		const { editToolCalls, otherToolCalls } = partitionToolCalls(toolCalls);

		const results: ToolResult[] = [];

		// Process edit tools through review modal
		if (editToolCalls.length > 0 && !signal.aborted) {
			let editResults: ToolResult[];
			try {
				// Nothing is in flight while the user reviews - say so instead
				// of leaving the indicator on a stale "Sending"-era message.
				setLoadingState(this, true, "Waiting for your review");
				editResults = await this.reviewAndExecuteEdits(
					editToolCalls,
					signal,
				);
			} catch (error) {
				devLog.error("Error processing edit tools:", error);
				// Add error results for failed edit tools
				editResults = editToolCalls.map((call) => ({
					id: call.id,
					result: `Error: ${
						error instanceof Error ? error.message : String(error)
					}`,
				}));
			}
			// Edit-path results bypassed capToolResult before; route them
			// through it too so oversized edit output is bounded like every
			// other tool result.
			for (const editResult of editResults) {
				results.push({
					id: editResult.id,
					result: capToolResult(editResult.result),
				});
			}
		}

		// Process other tools directly
		const otherResults = await runNonEditToolCalls(
			otherToolCalls,
			(toolCall) =>
				executeSingleTool(toolCall, {
					app: this.app,
					settings: this.plugin.settings,
					mcpManager: this.plugin.mcpManager ?? null,
					saveSettings: () => this.plugin.saveSettings(),
				}),
			signal,
		);
		results.push(...otherResults);

		return results;
	}

	private reviewAndExecuteEdits(
		pendingEdits: BackendToolCall[],
		signal: AbortSignal,
	): Promise<ToolResult[]> {
		return runEditToolCalls(pendingEdits, {
			review: (toolCall) => this.displayDiffModalForReview(toolCall),
			apply: (toolCall, reviewResult) =>
				this.applyReviewedEdit(toolCall, reviewResult),
			cancelReview: () => {
				if (!this.inlineReviewController.isActive()) return;
				this.inlineReviewController.cancel().catch((error: unknown) => {
					devLog.error("Failed to cancel inline review on stop", error);
				});
			},
			signal,
		});
	}

	/** Writes an approved edit, or reports why nothing was applied. */
	private async applyReviewedEdit(
		toolCall: BackendToolCall,
		reviewResult: DiffReviewResult,
	): Promise<ToolResult> {
		if (reviewResult.applied) {
			// Actually apply the changes to the file
			try {
				const file = this.app.vault.getAbstractFileByPath(
					toolCall.params.path as string,
				);
				if (file instanceof TFile) {
					await this.app.vault.modify(
						file,
						reviewResult.finalContent || "",
					);
				} else {
					// File doesn't exist, create it
					await this.app.vault.create(
						toolCall.params.path as string,
						reviewResult.finalContent || "",
					);
				}

				return {
					id: toolCall.id,
					result: `Successfully applied changes to ${String(
						toolCall.params.path,
					)}. ${reviewResult.message || ""}`,
			};
			} catch (writeError) {
				devLog.error(
					`Failed to write changes to ${String(toolCall.params.path)}:`,
					writeError,
				);
				return {
					id: toolCall.id,
					result: `Error writing changes to ${String(
						toolCall.params.path,
					)}: ${
						writeError instanceof Error
							? writeError.message
							: String(writeError)
					}`,
			};
			}
		} else if (reviewResult.userDeclined) {
			// A human reviewed and declined. This is FINAL for the
			// agent loop - the wording must not read like a technical
			// failure, or the model retries the same edit (observed
			// live: unbounded re-edit rounds after every rejection).
			return {
				id: toolCall.id,
				result: `The user reviewed these proposed changes and declined them; nothing was applied. Do not retry or re-propose this edit. If the user still wants ${String(
					toolCall.params.path,
				)} changed, ask them how they'd like to proceed.`,
			};
		} else {
			// Technical failure (file not found, patch context
			// mismatch, editor unavailable) - retrying with a
			// correction is legitimate here.
			return {
				id: toolCall.id,
				result: `Edit could not be applied: ${
					reviewResult.message || "Unknown error"
				}`,
			};
		}
	}

	private displayDiffModalForReview(
		toolCall: BackendToolCall,
	): Promise<DiffReviewResult> {
		return new Promise((resolve) => {
			void (async () => {
				// Determine the target file path
				const targetPath: string =
					typeof toolCall.params.path === "string"
						? toolCall.params.path
						: "unknown";
				// Prepare content based on tool type
				let originalContent = "";
				let proposedContent = "";
				const simulationErrors: string[] = [];

				try {
					// Wrap file reading and content generation in try-catch
					const file =
						this.app.vault.getAbstractFileByPath(targetPath);
					if (file instanceof TFile) {
						originalContent = await this.app.vault.read(file);
					} else {
						originalContent = ""; // Treat as new file creation
					}

					// Determine proposed content based on the tool type
					if (toolCall.tool === "editFile") {
						proposedContent =
							(toolCall.params.code_edit as string) || ""; // Assuming code_edit holds the full proposed content
					} else if (toolCall.tool === "replaceSelectionInFile") {
						const original_selection = toolCall.params
							.original_selection as string;
						const new_content = toolCall.params
							.new_content as string;
						if (!originalContent.includes(original_selection)) {
							// If original selection isn't found, maybe show modal with error or just the new content?
							// For now, let's show the diff against the original, highlighting the intended change might fail.
							devLog.warn(
								`Original selection for replaceSelectionInFile not found in ${String(targetPath)}. Diff may be inaccurate.`,
							);
							// Fallback: show the new content as the proposed change for review, although tool execution might fail later.
							// Alternatively, we could reject here? Let's show the diff for now.
							proposedContent = originalContent.replace(
								original_selection,
								new_content,
							);
						} else {
							proposedContent = originalContent.replace(
								original_selection,
								new_content,
							);
						}
					} else if (toolCall.tool === "applyPatchesToFile") {
						const patches = toolCall.params.patches as Patch[];
						if (!Array.isArray(patches)) {
							throw new Error(
								"Invalid patches data for applyPatchesToFile.",
							);
						}
						// Simulate applying patches to get proposed content
						let simulatedContent = originalContent;
						for (const patch of patches) {
							const before = patch.before ?? "";
							const oldText = patch.old;
							const after = patch.after ?? "";
							const newText = patch.new;
							const contextString = before + oldText + after;
							const contextIndex =
								simulatedContent.indexOf(contextString);
							if (contextIndex === -1) {
								devLog.error(
									`Context not found during simulation. Searching for:\n${JSON.stringify(
										contextString,
									)}\nin content:\n${JSON.stringify(
										simulatedContent,
									)}`,
								);
								devLog.warn(
									`Context for patch not found during simulation: ${JSON.stringify(
										patch,
									)}`,
								);
								simulationErrors.push(
									"Context not found for patch.",
								); // Record error
								continue;
							}
							// Simple ambiguity check for simulation - only if context is not empty
							if (
								contextString &&
								simulatedContent.indexOf(
									contextString,
									contextIndex + 1,
								) !== -1
							) {
								devLog.warn(
									`Ambiguous context for patch found during simulation: ${JSON.stringify(
										patch,
									)}`,
								);
								simulationErrors.push(
									"Ambiguous context for patch.",
								); // Record error
								continue;
							}
							const startIndex = contextIndex + before.length;
							const endIndex = startIndex + oldText.length;
							simulatedContent =
								simulatedContent.substring(0, startIndex) +
								newText +
								simulatedContent.substring(endIndex);
						}
						proposedContent = simulatedContent;
					} else {
						// Handle unexpected tool types if necessary, though filtering should prevent this
						proposedContent = `Error: Unexpected tool type '${toolCall.tool}' for diff review.`;
					}

					// Check for simulation errors before opening review
					if (simulationErrors.length > 0) {
						devLog.error(
							"Simulation failed, cannot show review reliably.",
							simulationErrors,
						);
						resolve({
							applied: false,
							message: `Could not apply patches due to context errors: ${simulationErrors.join(
								", ",
							)}`,
							finalContent: originalContent, // Return original content
							toolCallId: toolCall.id,
						});
						return; // Stop before opening review
					}

					// Use inline review (track changes style) instead of modal
					const result =
						await this.inlineReviewController.startReview(
							targetPath,
							originalContent,
							proposedContent,
							toolCall.id,
						);
					resolve(result);
				} catch (error) {
					devLog.error(
						`Error preparing data for inline review for ${String(targetPath)}:`,
						error,
					);
					// Resolve the promise with a rejected state if we can't start review
					resolve({
						applied: false,
						message: `Error preparing diff review: ${error instanceof Error ? error.message : String(error)}`,
						finalContent: originalContent, // Return original content on error
						toolCallId: toolCall.id,
					});
				}
			})();
		});
	}

	// --- Lifecycle Methods ---

	onClose(): Promise<void> {
		// Cancel any pending requests
		if (this.abortController) {
			this.abortController.abort();
		}

		// Close any active popup
		this.closeActivePopup();

		// Any cleanup needed when the view is closed
		return Promise.resolve();
	}

	// --- Helper Methods (REMOVED) ---

	// --- Slash Command Methods (REMOVED) ---

	// --- Chat History Methods ---

	/**
	 * Handles the "New Chat" button click
	 */
	private async handleNewChat(): Promise<void> {
		// Save current chat if it has content
		if (this.currentChatTurns.length > 0) {
			await this.saveCurrentChat();
		}

		// Clear the current chat
		await this.clearCurrentChat();
	}

	/**
	 * Handles the "Chat History" button click
	 */
	private handleChatHistory(): void {
		const modal = new ChatHistoryModal(this.app, this, (chatHistory) => {
			void this.loadChatHistory(chatHistory);
		});
		modal.open();
	}

	/**
	 * Handles the "Export Chat" button click
	 */
	private async handleExportChat(): Promise<void> {
		if (this.currentChatTurns.length === 0) {
			new Notice("No chat content to export");
			return;
		}

		try {
			await this.exportChatAsNote();
			new Notice("Chat exported successfully");
		} catch (error) {
			devLog.error("Error exporting chat:", error);
			new Notice(`Failed to export chat: ${getErrorMessage(error)}`);
		}
	}

	/**
	 * Saves the current chat to the plugin settings
	 */
	private async saveCurrentChat(): Promise<void> {
		if (this.currentChatTurns.length === 0) {
			return; // Nothing to save
		}

		// Generate title from first user message
		const firstUserTurn = this.currentChatTurns.find(
			(turn) => turn.role === "user",
		);
		const title = firstUserTurn
			? firstUserTurn.content.length > 50
				? firstUserTurn.content.substring(0, 50) + "..."
				: firstUserTurn.content
			: "Untitled chat";

		const now = new Date().toISOString();

		const chatHistory: ChatHistory = {
			id: this.currentChatId || this.generateChatId(),
			title,
			turns: [...this.currentChatTurns],
			conversationId: this.conversationId,
			attachedFiles: [...this.attachedFiles],
			created: this.currentChatId
				? this.plugin.getChatHistoryById(this.currentChatId)?.created ||
					now
				: now,
			lastModified: now,
		};

		await this.plugin.saveChatHistory(chatHistory);
		this.currentChatId = chatHistory.id;
	}

	/**
	 * Loads a chat history and restores the conversation
	 */
	private async loadChatHistory(chatHistory: ChatHistory): Promise<void> {
		// Save current chat if it has content and is different from the one being loaded
		if (
			this.currentChatTurns.length > 0 &&
			this.currentChatId !== chatHistory.id
		) {
			await this.saveCurrentChat();
		}

		// Clear current chat (waits for an aborted run to settle)
		await this.clearCurrentChat();

		// Load the selected chat
		this.currentChatId = chatHistory.id;
		this.currentChatTurns = [...chatHistory.turns];
		this.conversationId = chatHistory.conversationId;
		this.attachedFiles = [...chatHistory.attachedFiles];

		// Treat restored files as initially attached to allow auto-switching
		this.wasInitiallyAttached = this.attachedFiles.length === 1;

		// Restore the UI
		this.restoreChatUI();
	}

	/** Shows the current model's picker label on the pane's model button. */
	public updateModelButton(): void {
		if (!this.modelButtonEl) return;
		this.modelButtonEl.empty();
		this.modelButtonEl.createSpan({ cls: "hydrate-model-button-label", text: selectedModelLabel(this.plugin.settings) });
		this.modelButtonEl.createSpan({ cls: "hydrate-model-button-caret", text: "▾" });
	}

	private openModelPicker(): void {
		const settings = this.plugin.settings;
		new ModelSuggestModal(this.app, modelOptions(settings), this.plugin.getSelectedModel(), (id) => {
			void this.plugin.setSelectedModel(id);
		}).open();
	}

	/**
	 * Hides the context meter and clears its warning state. Called from
	 * every path that ends the current conversation (new chat, history
	 * load, and the Clear button's handleClear in eventHandlers.ts).
	 */
	public resetContextMeter(): void {
		this.contextMeterEl.hide();
		this.contextMeterEl.removeClass("hydrate-context-meter--warning");
	}

	/** Clears the current chat state. */
	private async clearCurrentChat(): Promise<void> {
		// Abort any run now; the session is dropped once it has settled.
		const sessionReset = this.resetSession();

		// Clear chat display
		this.chatContainer.empty();

		// Clear input
		this.textInput.value = "";

		// Clear state
		this.currentChatTurns = [];
		this.currentChatId = null;
		this.conversationId = null;
		// attachedFiles (and the auto-attach flags) survive on purpose: the
		// file list always contains the selected note unless the user
		// explicitly removes a pill. loadChatHistory overwrites it anyway
		// when restoring a saved chat.
		this.sentFileContentRegistry.clear();
		this.appliedRuleIds.clear();
		this.capturedSelections = [];

		// Reset context meter
		this.resetContextMeter();

		// Update UI
		renderFilePills(this);

		// Clear suggestions
		this.suggestedNotes = [];
		this.renderSuggestionPills();

		await sessionReset;
	}

	/**
	 * Restores the chat UI from saved chat turns
	 */
	private restoreChatUI(): void {
		// Clear the chat container
		this.chatContainer.empty();

		// Set flag to prevent duplicate tracking during restoration
		this.isRestoringFromHistory = true;

		// Restore all messages
		for (const turn of this.currentChatTurns) {
			addMessageToChat(this, turn.role, turn.content);
		}

		// Reset flag
		this.isRestoringFromHistory = false;

		// Update file pills
		renderFilePills(this);

		// Refresh suggestions based on loaded conversation
		window.setTimeout(() => {
			void this.refreshContextSuggestions();
		}, 2000);
	}

	/**
	 * Generates a unique chat ID
	 */
	private generateChatId(): string {
		return `chat_${Date.now()}_${Math.random().toString(36).substring(2, 11)}`;
	}

	// --- Chat Context Suggestions Methods ---

	/**
	 * Generates search queries from recent chat content and finds relevant notes
	 */
	public async refreshContextSuggestions(): Promise<void> {
		// Throttle calls to avoid excessive API usage
		const now = Date.now();
		const timeSinceLastRefresh = now - this.lastSuggestionRefresh;
		if (timeSinceLastRefresh < 5000) {
			// Wait at least 5 seconds between refreshes
			return;
		}
		this.lastSuggestionRefresh = now;

		// Check if remote embeddings are enabled and configured
		if (!this.plugin.settings.enableRemoteEmbeddings) {
			this.suggestedNotes = [];
			this.renderSuggestionPills();
			return;
		}

		if (
			!this.plugin.settings.remoteEmbeddingUrl ||
			!this.plugin.settings.remoteEmbeddingApiKey ||
			!this.plugin.settings.remoteEmbeddingModelName
		) {
			this.suggestedNotes = [];
			this.renderSuggestionPills();
			return;
		}

		// Get recent chat content to generate search queries
		const searchQueries = this.generateSearchQueriesFromChat();
		if (searchQueries.length === 0) {
			this.suggestedNotes = [];
			this.renderSuggestionPills();
			return;
		}

		try {
			// Search for relevant content using each query
			const allSuggestions = new Map<
				string,
				{ filePath: string; score: number; reason: string }
			>();

			for (const queryInfo of searchQueries) {
				try {
					const { searchIndexRemote } = await import(
						"../../vectorIndex"
					);
					const searchResults = await searchIndexRemote(
						queryInfo.query,
						this.plugin.settings, // VectorIndexSettings compatible
						3, // Limit results per query
					);

					for (const result of searchResults) {
						// Skip files that are already attached
						if (this.attachedFiles.includes(result.filePath)) {
							continue;
						}

						// Use the highest score if file appears in multiple queries
						const existingSuggestion = allSuggestions.get(
							result.filePath,
						);
						if (
							!existingSuggestion ||
							result.score! > existingSuggestion.score
						) {
							allSuggestions.set(result.filePath, {
								filePath: result.filePath,
								score: result.score || 0,
								reason: queryInfo.reason,
							});
						}
					}
				} catch (error) {
					devLog.warn(
						`Search failed for query "${queryInfo.query}":`,
						error,
					);
				}
			}

			// Convert to array and sort by score
			this.suggestedNotes = Array.from(allSuggestions.values())
				.sort((a, b) => b.score - a.score)
				.slice(0, 5); // Limit to top 5 suggestions

			this.renderSuggestionPills();
		} catch (error) {
			devLog.error("Error refreshing context suggestions:", error);
			this.suggestedNotes = [];
			this.renderSuggestionPills();
		}
	}

	/**
	 * Generates search queries from recent chat turns
	 */
	private generateSearchQueriesFromChat(): Array<{
		query: string;
		reason: string;
	}> {
		const queries: Array<{ query: string; reason: string }> = [];

		// Get the last few chat turns (recent context)
		const recentTurns = this.currentChatTurns.slice(-6); // Last 6 turns

		if (recentTurns.length === 0) {
			return queries;
		}

		// Extract text from recent user messages
		const userMessages = recentTurns
			.filter((turn) => turn.role === "user")
			.map((turn) => turn.content)
			.slice(-3); // Last 3 user messages

		// Extract text from recent agent messages
		const agentMessages = recentTurns
			.filter((turn) => turn.role === "agent")
			.map((turn) => turn.content)
			.slice(-2); // Last 2 agent messages

		// Generate queries from user messages
		userMessages.forEach((message) => {
			if (message.length > 10) {
				// Skip very short messages
				queries.push({
					query: message.substring(0, 200), // Limit query length
					reason: `Related to recent question`,
				});
			}
		});

		// Generate queries from agent messages (extract key topics)
		agentMessages.forEach((message) => {
			// Extract key phrases/topics from agent responses
			const topics = this.extractTopicsFromText(message);
			topics.forEach((topic) => {
				if (topic.length > 5) {
					queries.push({
						query: topic,
						reason: `Related to discussed topic`,
					});
				}
			});
		});

		return queries.slice(0, 4); // Limit total queries to avoid too many API calls
	}

	/**
	 * Simple topic extraction from text (could be improved with NLP)
	 */
	private extractTopicsFromText(text: string): string[] {
		// Simple approach: extract phrases with important words
		const importantWords =
			/\b(implement|create|build|design|analyze|explain|configure|setup|install|debug|fix|optimize|improve|manage|handle|process|generate|develop|code|function|method|class|component|feature|system|application|service|tool|library|framework|api|database|file|project|workflow|automation|integration|testing|deployment|performance|security|authentication|authorization|validation|error|exception|logging|monitoring|documentation|tutorial|guide|example|pattern|best|practice|solution|approach|strategy|architecture|structure|organization|planning|requirement|specification|design|interface|user|experience|frontend|backend|server|client|browser|mobile|web|app|software|hardware|network|cloud|infrastructure|devops|ci|cd|git|repository|version|control|branch|merge|commit|pull|request|issue|bug|task|ticket|milestone|release|deploy|environment|staging|production|development|test|unit|integration|end|to|end|manual|automated|script|command|terminal|shell|bash|powershell|linux|windows|macos|docker|kubernetes|aws|azure|gcp|terraform|ansible|jenkins|github|gitlab|bitbucket|jira|confluence|slack|teams|email|notification|alert|dashboard|metrics|analytics|report|chart|graph|visualization|data|analysis|machine|learning|ai|artificial|intelligence|natural|language|processing|computer|vision|deep|learning|neural|network|algorithm|model|training|inference|prediction|classification|regression|clustering|recommendation|search|query|filter|sort|pagination|cache|session|cookie|token|jwt|oauth|saml|ldap|active|directory|role|permission|access|control|audit|compliance|gdpr|hipaa|sox|iso|pci|dss)\b/gi;

		const matches: string[] = text.match(importantWords) || [];
		const topics = new Set<string>();

		// Add individual important words
		matches.forEach((match) => {
			if (match.length > 3) {
				topics.add(match.toLowerCase());
			}
		});

		// Extract noun phrases (simple pattern matching)
		const nounPhrases: string[] =
			text.match(/\b[A-Z][a-z]+(?:\s+[A-Z][a-z]+)*\b/g) || [];
		nounPhrases.forEach((phrase) => {
			if (phrase.length > 5 && phrase.length < 50) {
				topics.add(phrase);
			}
		});

		return Array.from(topics).slice(0, 8); // Return top 8 topics
	}

	/**
	 * Creates a reusable popup with custom buttons
	 */
	private createPopup(
		anchorElement: HTMLElement,
		buttons: Array<{ text: string; action: () => void }>,
	): HTMLDivElement {
		// Close any existing popup
		this.closeActivePopup();

		const popup = createDiv();
		popup.className = "hydrate-popup";

		// Add buttons first
		buttons.forEach((button) => {
			const btn = popup.createEl("button", {
				cls: "hydrate-popup-button",
				text: button.text,
			});
			btn.addEventListener("click", () => {
				button.action();
				this.closeActivePopup();
			});
		});

		// Add to document body for proper positioning
		document.body.appendChild(popup);
		this.activePopup = popup;

		// Position popup near the anchor element after adding to DOM
		popup.addClass("hydrate-popup-positioned");
		// Note: Dynamic positioning disabled to avoid direct style manipulation
		// Popup will appear in a fixed position relative to the viewport

		// Close on outside click
		const closeOnOutsideClick = (e: MouseEvent) => {
			if (!popup.contains(e.target as Node)) {
				this.closeActivePopup();
				document.removeEventListener("click", closeOnOutsideClick);
			}
		};
		window.setTimeout(() => {
			document.addEventListener("click", closeOnOutsideClick);
		}, 0);

		return popup;
	}

	/**
	 * Closes the active popup if it exists
	 */
	private closeActivePopup(): void {
		if (this.activePopup) {
			this.activePopup.remove();
			this.activePopup = null;
		}
	}

	/**
	 * Renders the suggestion pills in the UI
	 */
	private renderSuggestionPills(): void {
		if (!this.suggestionPillsContainer) return;

		// Clear existing pills and close any popup
		this.suggestionPillsContainer.empty();
		this.closeActivePopup();

		if (this.suggestedNotes.length === 0) {
			return; // Container will be hidden by CSS when empty
		}

		this.suggestedNotes.forEach((suggestion) => {
			const pill = this.suggestionPillsContainer!.createEl("button", {
				cls: "hydrate-suggestion-pill",
				attr: {
					title: `${
						suggestion.reason
					} (score: ${suggestion.score.toFixed(3)})`,
				},
			});

			// Get just the filename for display
			const filename =
				suggestion.filePath.split("/").pop()?.replace(/\.md$/, "") ||
				suggestion.filePath;
			pill.createSpan({ text: filename });

			// Add click handler to show popup with options
			pill.addEventListener("click", (e) => {
				e.stopPropagation();
				this.createPopup(pill, [
					{
						text: "Add to chat",
						action: () =>
							this.addSuggestionToContext(suggestion.filePath),
					},
					{
						text: "Navigate to Note",
						action: () => {
							void this.navigateToNote(suggestion.filePath);
						},
					},
				]);
			});
		});
	}

	/**
	 * Adds a suggested note to the attached files context
	 */
	private addSuggestionToContext(filePath: string): void {
		// Check if already attached
		if (this.attachedFiles.includes(filePath)) {
			new Notice(`${filePath} is already attached`);
			return;
		}

		// Add to attached files
		this.attachedFiles.push(filePath);
		this.wasInitiallyAttached = false; // User manually added

		// Update file pills display
		renderFilePills(this);

		// Remove from suggestions since it's now attached
		this.suggestedNotes = this.suggestedNotes.filter(
			(s) => s.filePath !== filePath,
		);
		this.renderSuggestionPills();

		new Notice(`Added ${filePath.split("/").pop()} to context`);
	}

	/**
	 * Navigates to a note in the main Obsidian view
	 */
	private async navigateToNote(filePath: string): Promise<void> {
		const file = this.app.vault.getAbstractFileByPath(filePath);
		if (!file || !(file instanceof TFile)) {
			new Notice(`Could not find file: ${filePath}`);
			return;
		}

		// Open the file in the main workspace
		await this.app.workspace.getLeaf(false).openFile(file);
		new Notice(`Opened ${file.name}`);
	}

	/**
	 * Exports the current chat as a formatted note
	 */
	private async exportChatAsNote(): Promise<void> {
		// Ensure the hydrate-chats folder exists
		const folderPath = "hydrate-chats";
		const folder = this.app.vault.getAbstractFileByPath(folderPath);

		if (!folder) {
			await this.app.vault.createFolder(folderPath);
		}

		// Generate filename from first user message or timestamp
		const firstUserTurn = this.currentChatTurns.find(
			(turn) => turn.role === "user",
		);
		let baseTitle = firstUserTurn
			? firstUserTurn.content
					.substring(0, 50)
					.replace(/[^\w\s-]/g, "")
					.replace(/\s+/g, " ")
					.trim()
			: "Chat export";

		// Ensure baseTitle is not empty
		if (!baseTitle) {
			baseTitle = "Chat export";
		}

		const timestamp = new Date()
			.toISOString()
			.slice(0, 19)
			.replace(/:/g, "-");
		const filename = `${baseTitle} ${timestamp}.md`;
		const filepath = normalizePath(`${folderPath}/${filename}`);

		// Check if file already exists and append number if needed
		let finalFilepath = filepath;
		let counter = 1;
		while (this.app.vault.getAbstractFileByPath(finalFilepath)) {
			const nameWithoutExt = filename.replace(".md", "");
			finalFilepath = normalizePath(
				`${folderPath}/${nameWithoutExt} (${counter}).md`,
			);
			counter++;
		}

		// Build frontmatter
		const selectedModel = this.plugin.getSelectedModel();
		const frontmatter = [
			"---",
			`model: "${selectedModel}"`,
			`timestamp: ${new Date().toISOString()}`,
			`conversation_id: ${this.conversationId || "unknown"}`,
			`attached_files: ${this.attachedFiles.length}`,
			"---",
			"",
		].join("\n");

		// Build dialogue content
		let dialogueContent = "";
		for (const turn of this.currentChatTurns) {
			if (turn.role === "user") {
				dialogueContent += `## User:\n\n${turn.content}\n\n`;
				// Include images if present
				if (turn.images && turn.images.length > 0) {
					for (const img of turn.images) {
						if (isStoredImage(img)) {
							// Vault-stored image - use Obsidian embed syntax
							dialogueContent += `![[${img.vaultPath}]]\n\n`;
						}
					}
				}
			} else if (turn.role === "agent") {
				dialogueContent += `## Agent:\n\n${turn.content}\n\n`;
			}
		}

		// Build references section
		let referencesContent = "### References:\n\n";
		if (this.attachedFiles.length > 0) {
			referencesContent +=
				this.attachedFiles
					.map((filepath) => `- [[${filepath}]]`)
					.join("\n") + "\n";
		} else {
			referencesContent +=
				"- No reference files were used in this conversation\n";
		}

		// Combine all content
		const noteContent = frontmatter + dialogueContent + referencesContent;

		// Create the note
		await this.app.vault.create(finalFilepath, noteContent);
	}

	// --- End Chat History Methods ---
}
