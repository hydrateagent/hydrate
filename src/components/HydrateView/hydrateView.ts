import {
	ItemView,
	WorkspaceLeaf,
	Notice,
	TFile,
	ViewStateResult,
	normalizePath,
	MarkdownRenderer,
	FileView,
	setIcon,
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
import { RegistryEntry, ChatHistory, ImageAttachment, isStoredImage } from "../../types"; // Corrected path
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
	renderImagePreviews,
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
import { ChatTask, type TaskState } from "./chatTask";
import { TaskRegistry } from "./taskRegistry";
import { TaskBar } from "./taskBar";
import { ReviewGate, acquireWhileShown } from "./reviewGate";
import { proposeEdit } from "./editProposal";
import { ReactViewHost } from "../../ReactViewHost";

export const HYDRATE_VIEW_TYPE = "hydrate-view";

// Interface for HydrateView state
interface HydrateViewState {
	sourceFilePath?: string;
	[key: string]: unknown;
}

export class HydrateView extends ItemView {
	plugin: HydratePlugin;
	textInput: HTMLTextAreaElement;
	filePillsContainer: HTMLDivElement;
	public attachedImages: ImageAttachment[] = [];
	/** Dropped or pasted non-image files, saved to the vault on send. Pane-wide, like attachedImages. */
	public attachedDocuments: File[] = [];
	sendButton: HTMLButtonElement;
	stopButton: HTMLButtonElement;
	initialFilePathFromState: string | null = null;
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

	// --- Chat tasks ---
	// Every per-chat field (turns, conversation, session, run, attached
	// files, sent-file and rule registries, loading text, context meter)
	// lives on a ChatTask. Code run from a user action reads `shownTask`;
	// a run closes over the task it started on.
	readonly tasks = new TaskRegistry();
	// Parent of every task's chat element, and the element they sit before.
	private chatHost: Element | null = null;
	private chatAnchor: HTMLElement | null = null;
	// The visible chat element and its task; every other one is hidden.
	private visibleTaskId: string | null = null;
	private visibleChatEl: HTMLElement | null = null;
	// The task whose edit is in the inline review (one review at a time).
	private reviewOwner: ChatTask | null = null;
	// The owner's review is active (cancel() settles it).
	private reviewOpened = false;
	// A cancel asked while the owner's review was still opening.
	private reviewCancelPending = false;
	// One inline review at a time; a task the user is not looking at waits
	// until goToTask admits it.
	private readonly gate = new ReviewGate((id) => this.isReviewShown(id));
	// Tasks being closed by the switcher's ✕ (guards re-entry).
	private readonly closing = new Set<string>();
	private reviewCancel: Promise<void> | null = null;
	private taskBar: TaskBar | null = null;
	private unsubscribeTasks: (() => void) | null = null;
	// --- End Chat tasks ---

	// --- Chat History State ---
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

	/** The task the pane shows. There is always one. */
	get shownTask(): ChatTask {
		const shown =
			this.tasks.shownId === null
				? undefined
				: this.tasks.get(this.tasks.shownId);
		if (shown) return shown;
		const task = this.createTask();
		this.tasks.show(task.id);
		return task;
	}

	/**
	 * A task may open its review: it is the shown task. Whether the pane
	 * itself is visible does not matter, so a single task reviews as before
	 * when the pane sits behind another sidebar tab or goToTask hides it.
	 */
	private isReviewShown(taskId: string): boolean {
		return taskId === this.tasks.shownId;
	}

	/**
	 * Makes a task with its own chat element (same classes as the pane's
	 * single chat container) and adds it to the registry without showing it.
	 * Its chat element stays hidden until the task is shown.
	 */
	createTask(): ChatTask {
		const chatEl = createDiv({ cls: "hydrate-chat-container" });
		chatEl.hide();
		if (this.chatHost) this.chatHost.insertBefore(chatEl, this.chatAnchor);
		const task = new ChatTask(chatEl);
		this.tasks.add(task);
		return task;
	}

	/**
	 * Re-renders the pane's shared controls (Send, Stop, input, loading
	 * line, context meter) from the shown task.
	 */
	renderShownTaskControls(): void {
		const task = this.shownTask;
		const loading = task.loadingMessage !== null;

		if (this.sendButton) {
			this.sendButton.disabled = loading;
			this.sendButton.textContent = loading ? "Sending..." : "Send";
		}

		if (this.textInput) {
			this.textInput.disabled = loading;
		}

		if (this.stopButton) {
			if (loading) {
				this.stopButton.removeClass("hydrate-stop-button-default");
				this.stopButton.removeClass("hydrate-stop-button-hidden");
				this.stopButton.addClass("hydrate-stop-button-visible");
			} else {
				this.stopButton.removeClass("hydrate-stop-button-visible");
				this.stopButton.addClass("hydrate-stop-button-hidden");
			}
			this.stopButton.disabled = !loading;
		}

		const indicator = this.loadingIndicator;
		if (indicator) {
			// The loading line sits at the top of the shown task's chat.
			if (indicator.parentElement !== task.chatEl) {
				task.chatEl.prepend(indicator);
			}
			if (task.loadingMessage !== null) {
				indicator.empty();
				indicator.addClass("hydrate-loading-indicator");
				indicator.removeClass("hydrate-loading-indicator-hidden");
				indicator.createSpan({ text: task.loadingMessage });
				indicator.createSpan({
					cls: "hydrate-loading-dots",
					text: "...",
				});
				const chatEl = task.chatEl;
				window.requestAnimationFrame(() => {
					chatEl.scrollTop = chatEl.scrollHeight;
				});
			} else {
				indicator.addClass("hydrate-loading-indicator-hidden");
				indicator.removeClass("hydrate-loading-indicator");
				indicator.empty();
			}
		}

		if (this.contextMeterEl) {
			const meter = task.contextMeter;
			if (meter) {
				this.contextMeterEl.setText(meter.text);
				this.contextMeterEl.toggleClass(
					"hydrate-context-meter--warning",
					meter.warning,
				);
				this.contextMeterEl.show();
			} else {
				this.contextMeterEl.hide();
				this.contextMeterEl.removeClass("hydrate-context-meter--warning");
			}
		}
	}

	/** Records `task`'s context meter; the pane's meter follows when it is shown. */
	private setContextMeter(
		task: ChatTask,
		meter: { text: string; warning: boolean },
	): void {
		task.contextMeter = meter;
		if (this.shownTask !== task || !this.contextMeterEl) return;
		this.contextMeterEl.setText(meter.text);
		this.contextMeterEl.toggleClass(
			"hydrate-context-meter--warning",
			meter.warning,
		);
		this.contextMeterEl.show();
	}

	/**
	 * Follows the registry's shown task: hides the chat element that was
	 * visible, shows the shown task's, and re-renders the pane's shared
	 * controls from it. Touches two chat elements, however many tasks there
	 * are. Always re-renders the task bar. Runs on every registry change.
	 */
	private syncShownTask(): void {
		const id = this.tasks.shownId;
		const shown = id === null ? undefined : this.tasks.get(id);
		if (shown && id !== this.visibleTaskId) {
			// The previous task may already be removed; hide its element anyway.
			this.visibleChatEl?.hide();
			shown.chatEl.show();
			this.visibleTaskId = shown.id;
			this.visibleChatEl = shown.chatEl;
			// Suggestions were for the task that was shown.
			this.suggestedNotes = [];
			this.renderSuggestionPills();
			this.renderShownTaskControls();
			renderFilePills(this);
		}
		this.renderTaskBar();
	}

	/** Renders the task bar from the shown task and the registry. */
	renderTaskBar(): void {
		const id = this.tasks.shownId;
		const shown = id === null ? undefined : this.tasks.get(id);
		if (!this.taskBar || !shown) return;
		this.taskBar.render(shown, this.tasks.list());
	}

	/**
	 * Shows `task` in the pane, then makes its note (its first attached
	 * file) the active note: the open tab showing that file (markdown or a
	 * Hydrate React view), else a new tab. A task without an attached file
	 * is only shown.
	 */
	async goToTask(task: ChatTask): Promise<void> {
		if (!this.tasks.get(task.id)) return;
		this.tasks.show(task.id);
		this.syncShownTask();

		const path = task.attachedFiles[0];
		const file = path ? this.app.vault.getAbstractFileByPath(path) : null;
		if (file instanceof TFile) {
			const leaves: WorkspaceLeaf[] = [];
			this.app.workspace.iterateAllLeaves((l) => {
				const view = l.view;
				if (
					(view instanceof FileView && view.file?.path === file.path) ||
					(view instanceof ReactViewHost && view.currentFilePath === file.path)
				) {
					leaves.push(l);
				}
			});
			const leaf = leaves[0];
			if (leaf) {
				await this.app.workspace.revealLeaf(leaf);
				// Only the shown task may move the workspace.
				if (this.tasks.shownId !== task.id) return;
				this.app.workspace.setActiveLeaf(leaf, { focus: true });
			} else {
				await this.app.workspace.getLeaf("tab").openFile(file);
			}
		}

		if (this.tasks.shownId !== task.id) return;
		// The task's note is active: its waiting review may start.
		this.gate.admit(task.id);
	}

	/**
	 * A new idle task with the active note attached (as on pane open). It is
	 * not shown.
	 */
	private createTaskWithActiveNote(): ChatTask {
		const task = this.createTask();
		const activeFile = this.app.workspace.getActiveFile();
		if (activeFile) {
			task.attachedFiles = [activeFile.path];
			task.wasInitiallyAttached = true;
		}
		return task;
	}

	/**
	 * Switcher ✕ on a live task: stops its run (cancelling its review), waits
	 * for the run to settle, saves it to chat history and removes it with its
	 * chat element. Closing the last task leaves a fresh idle one shown.
	 */
	async closeTask(task: ChatTask): Promise<void> {
		if (!this.tasks.get(task.id) || this.closing.has(task.id)) return;
		this.closing.add(task.id);
		try {
			task.abortController?.abort();
			await this.cancelReviewOf(task);
			const run = task.currentRun;
			if (run) await run;
			try {
				await this.saveTask(task);
			} catch (error) {
				devLog.error("Failed to save chat history:", error);
			}
			if (!this.tasks.get(task.id)) return;
			// Removing the shown task shows another (registry change), which
			// moves the loading line out of this chat element first.
			this.tasks.remove(task.id);
			task.chatEl.remove();
			task.session = null;
			// Checked after removal, so two closes at once still leave one.
			if (this.tasks.list().length === 0) {
				const fresh = this.createTaskWithActiveNote();
				this.tasks.show(fresh.id);
			}
		} finally {
			this.closing.delete(task.id);
		}
	}

	/**
	 * Cancels the inline review when `task` owns it. Call after aborting the
	 * task's run: the aborted run ignores the cancelled outcome, so nothing
	 * is applied. A review still opening is cancelled as soon as it is active.
	 */
	async cancelReviewOf(task: ChatTask): Promise<void> {
		if (this.reviewOwner !== task) return;
		if (!this.reviewOpened) {
			this.reviewCancelPending = true;
			return;
		}
		// The run's own abort handler and Stop/✕ may both ask; cancel once.
		if (!this.reviewCancel) {
			if (!this.inlineReviewController.isActive()) return;
			this.reviewCancel = this.inlineReviewController
				.cancel()
				.catch((error: unknown) => {
					devLog.error("Failed to cancel inline review", error);
				})
				.finally(() => {
					this.reviewCancel = null;
				});
		}
		await this.reviewCancel;
	}

	/**
	 * Deletes a saved chat. A live task holding its id forgets it, so the
	 * task's next save writes a new chat instead of bringing this one back.
	 */
	async deleteSavedChat(chatId: string): Promise<void> {
		for (const task of this.tasks.list()) {
			if (task.chatId === chatId) task.chatId = null;
		}
		await this.plugin.deleteChatHistory(chatId);
	}

	/**
	 * Puts `task` back to idle after Clear, New chat or a history load, once
	 * its aborted run has settled. A run started since then keeps its state.
	 */
	markIdle(task: ChatTask): void {
		if (!this.tasks.get(task.id)) return;
		if (task.abortController !== null || task.state === "idle") return;
		this.tasks.setState(task.id, "idle");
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

		const attachedCount = this.shownTask.attachedFiles.length;
		if (fileToAttachPath && attachedCount === 0) {
			this.attachInitialFile(fileToAttachPath);
		} else if (fileToAttachPath && attachedCount > 0) {
			devLog.warn(
				"Hydrate [setState]: Files already attached, skipping auto-attach from state.",
			);
		}
	}

	public attachInitialFile(filePath: string) {
		const task = this.shownTask;
		if (filePath && !task.attachedFiles.includes(filePath)) {
			const fileExists =
				this.app.vault.getAbstractFileByPath(filePath) instanceof TFile;
			if (fileExists) {
				task.attachedFiles = [filePath];
				this.initialFilePathFromState = filePath;
				task.wasInitiallyAttached = true;
				if (this.filePillsContainer) {
					// Call the aliased dom util function
					renderFilePills(this); // Pass the view instance
				}
			} else {
				devLog.warn(
					`Hydrate [attachInitialFile]: File path '${filePath}' does not exist or is not a TFile. Not attaching.`,
				);
			}
		} else if (filePath && task.attachedFiles.includes(filePath)) {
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
		let changed = false;
		for (const task of this.tasks.list()) {
			if (!task.attachedFiles.includes(path)) continue;
			changed = true;
			task.attachedFiles = task.attachedFiles.filter((p) => p !== path);
			if (task.attachedFiles.length === 0) {
				task.wasInitiallyAttached = false;
			}
		}
		if (!changed) return;
		if (this.initialFilePathFromState === path) {
			this.initialFilePathFromState = null;
		}
		renderFilePills(this);
	}

	/** Vault rename: keep pills pointing at the file's new path. */
	public handleFileRenamed(oldPath: string, newPath: string): void {
		let changed = false;
		for (const task of this.tasks.list()) {
			const index = task.attachedFiles.indexOf(oldPath);
			if (index === -1) continue;
			changed = true;
			task.attachedFiles[index] = newPath;
		}
		if (!changed) return;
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
		const task = this.shownTask;
		const shouldAutoAttach =
			task.attachedFiles.length === 0 ||
			(task.attachedFiles.length === 1 && task.wasInitiallyAttached);

		if (shouldAutoAttach && !task.attachedFiles.includes(newFilePath)) {
			task.attachedFiles = [newFilePath];
			task.wasInitiallyAttached = true;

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

		// Task bar: one line above the chat (hidden while there is one task)
		this.taskBar = new TaskBar(container.createDiv(), {
			onName: () => void this.goToTask(this.shownTask),
			onRight: () => this.openSwitcher(),
		});

		// Create input section. Each task's chat element (class
		// hydrate-chat-container) sits before it, where the single chat
		// container used to be.
		const inputSection = container.createDiv({
			cls: "hydrate-input-section",
		});
		this.chatHost = container;
		this.chatAnchor = inputSection;
		for (const task of this.tasks.list()) {
			task.chatEl.hide(); // syncShownTask shows the shown one
			container.insertBefore(task.chatEl, inputSection);
		}
		const firstTask = this.shownTask;

		// Create file pills container
		this.filePillsContainer = inputSection.createDiv({
			cls: "hydrate-file-pills",
		});

		// Create chat history controls container
		const chatHistoryContainer = inputSection.createDiv({
			cls: "hydrate-chat-history-controls",
		});

		// New task, task switcher and export buttons (Lucide icons)
		const iconButton = (icon: string, label: string): HTMLButtonElement => {
			const button = chatHistoryContainer.createEl("button", {
				cls: "hydrate-button hydrate-icon-button",
				attr: { title: label, "aria-label": label },
			});
			setIcon(button, icon);
			return button;
		};
		const newChatButton = iconButton("square-pen", "New task");
		const chatHistoryButton = iconButton("list", "Tasks and chats");
		const exportChatButton = iconButton("file-output", "Export chat as note");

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
		this.sendButton = sendButton;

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

		// Create loading indicator (moves to the shown task's chat)
		this.loadingIndicator = createDiv({
			cls: "hydrate-loading",
			text: "Processing...",
		});
		firstTask.chatEl.prepend(this.loadingIndicator);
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
		newChatButton.addEventListener("click", () => this.handleNewChat());
		chatHistoryButton.addEventListener("click", () => this.openSwitcher());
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

		// Show the shown task's chat; follow the registry from now on.
		this.visibleTaskId = null;
		this.unsubscribeTasks?.();
		this.unsubscribeTasks = this.tasks.onChange(() => {
			this.syncShownTask();
			this.plugin.setNeedsYouCount(this.tasks.needingYou().length);
		});
		this.syncShownTask();
		this.plugin.setNeedsYouCount(this.tasks.needingYou().length);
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
	 * Runs one user message through `task`'s agent session: model steps and
	 * tool batches until the model stops calling tools. Everything the run
	 * touches is `task`'s: bubbles go into its chat, turns into its turns,
	 * loading text and context meter onto it. Errors are reported in the
	 * task's chat; Stop (AbortError) is reported by handleStop. The task goes
	 * `working`, then `done`, `stopped` or `error`, and is saved to chat
	 * history when it has turns.
	 */
	async runAgent(
		task: ChatTask,
		input: {
			text: string;
			images?: { data: string; mimeType: string }[];
			vaultInstructions?: string;
			memoryIndex?: string;
		},
	): Promise<void> {
		task.abortController?.abort();
		const controller = new AbortController();
		task.abortController = controller;
		this.tasks.setState(task.id, "working");
		setLoadingState(this, task, true, "Agent is thinking");

		const legacyTurns = legacyTurnsBefore(task.turns);
		const previous = task.currentRun;
		let settle!: () => void;
		task.currentRun = new Promise<void>((resolve) => {
			settle = resolve;
		});

		const { hooks, discard } = buildSessionHooks(
			{
				createBubble: () => createStreamingAgentMessage(this, task),
				renderAgentMessage: (text, thinking) =>
					this.renderAgentMessage(task, text, thinking),
				addAgentMessage: (text) => {
					addMessageToChat(this, task, "agent", text);
					return Promise.resolve();
				},
				setLoading: (message) =>
					setLoadingState(this, task, true, message),
				runTools: (calls, signal) =>
					this.processToolCalls(task, calls, signal),
				updateContextMeter: (meter) => this.setContextMeter(task, meter),
			},
			{
				streaming: this.plugin.settings.enableStreaming,
				signal: controller.signal,
			},
		);

		let outcome: TaskState = "done";
		try {
			// The previous run was aborted above; it persists before settling.
			if (previous) await previous;
			// Stopped or superseded while queued: nothing to send.
			if (controller.signal.aborted) {
				outcome = "stopped";
				return;
			}

			if (!task.session) {
				const session = await AgentSession.open(
					this.sessionDeps(),
					task.conversationId,
					{
						vaultInstructions: input.vaultInstructions,
						memoryIndex: input.memoryIndex,
						legacyTurns,
					},
				);
				task.session = session;
				task.conversationId = session.id;
				if (session.wasCorrupt) {
					new Notice(
						"Hydrate could not read the saved conversation and started a new one.",
					);
				}
			}

			await task.session.send(
				{ text: input.text, images: input.images },
				hooks,
				controller.signal,
			);
			if (controller.signal.aborted) outcome = "stopped";
		} catch (error: unknown) {
			discard();
			if (isAbortError(error)) {
				outcome = "stopped";
			} else {
				outcome = "error";
				devLog.error("Agent run failed:", error);
				const errorMessage =
					error instanceof Error ? error.message : "Unknown error";
				new Notice(`Hydrate error: ${errorMessage}`);
				addMessageToChat(this, task, "agent", describeBackendError(error));
			}
		} finally {
			// A newer runAgent call on this task owns the controller, the
			// loading state, the task state and the save.
			const owned =
				task.abortController === controller ||
				task.abortController === null;
			if (owned) {
				task.abortController = null;
				setLoadingState(this, task, false);
				if (this.tasks.get(task.id)) {
					this.tasks.setState(task.id, outcome);
				}
			}
			settle();
			if (owned && task.turns.length > 0) {
				try {
					await this.saveTask(task);
				} catch (error) {
					devLog.error("Failed to save chat history:", error);
				}
			}
		}
	}

	/**
	 * Aborts `task`'s run, waits for it to settle (the session persists on
	 * abort), then drops the session so the next message opens a new one.
	 */
	async resetSession(task: ChatTask): Promise<void> {
		task.abortController?.abort();
		const run = task.currentRun;
		if (run) await run;
		task.session = null;
	}

	/** Renders a finished agent reply, with a collapsed thinking section when present. */
	private async renderAgentMessage(
		task: ChatTask,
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

			addMessageToChat(this, task, "agent", container, false, text);
		} else {
			addMessageToChat(this, task, "agent", text);
		}
	}

	/**
	 * Runs one tool batch. Once `signal` aborts, no further tool runs and a
	 * pending edit review is cancelled; only finished results are returned.
	 */
	private async processToolCalls(
		task: ChatTask,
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
				task,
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
				setLoadingState(this, task, true, "Waiting for your review");
				editResults = await this.reviewAndExecuteEdits(
					task,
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
		task: ChatTask,
		pendingEdits: BackendToolCall[],
		signal: AbortSignal,
	): Promise<ToolResult[]> {
		return runEditToolCalls(pendingEdits, {
			review: (toolCall) =>
				this.displayDiffModalForReview(task, toolCall, signal),
			apply: (toolCall, reviewResult) =>
				this.applyReviewedEdit(toolCall, reviewResult),
			cancelReview: () => {
				void this.cancelReviewOf(task);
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

	/**
	 * Reviews `task`'s edit inline. The review waits at the gate until the
	 * pane admits `task`: at once when it is the shown task and the pane is
	 * visible, else when the user goes to it; meanwhile the task is Needs
	 * you. After admission the note is read again and the proposal worked
	 * out from its fresh content. When `signal` aborts, the wait ends and
	 * nothing opens; a review still opening is cancelled once it is active.
	 */
	private async displayDiffModalForReview(
		task: ChatTask,
		toolCall: BackendToolCall,
		signal: AbortSignal,
	): Promise<DiffReviewResult> {
		const targetPath: string =
			typeof toolCall.params.path === "string"
				? toolCall.params.path
				: "unknown";
		let originalContent = "";
		const notApplied = (message: string): DiffReviewResult => ({
			applied: false,
			message,
			finalContent: originalContent,
			toolCallId: toolCall.id,
		});
		const preparationFailed = (error: unknown): DiffReviewResult => {
			devLog.error(
				`Error preparing data for inline review for ${String(targetPath)}:`,
				error,
			);
			return notApplied(
				`Error preparing diff review: ${error instanceof Error ? error.message : String(error)}`,
			);
		};
		// Reads the note (absent: a new file) and works out the proposal.
		const prepare = async (): Promise<
			{ ok: true; proposedContent: string } | { ok: false; result: DiffReviewResult }
		> => {
			try {
				const file = this.app.vault.getAbstractFileByPath(targetPath);
				originalContent =
					file instanceof TFile ? await this.app.vault.read(file) : "";
				const { proposedContent, errors } = proposeEdit(
					toolCall,
					originalContent,
				);
				if (errors.length === 0) return { ok: true, proposedContent };
				devLog.error(
					"Simulation failed, cannot show review reliably.",
					errors,
				);
				return {
					ok: false,
					result: notApplied(
						`Could not apply patches due to context errors: ${errors.join(", ")}`,
					),
				};
			} catch (error) {
				return { ok: false, result: preparationFailed(error) };
			}
		};
		const stopped = (): DiffReviewResult =>
			notApplied("The task was stopped before the review opened.");

		// A patch that does not apply now is reported without waiting.
		const early = await prepare();
		if (!early.ok) return early.result;

		// Each pass takes the gate, re-reads the note and opens the review
		// only if `task` is still shown when the review is about to open.
		for (;;) {
			let release: () => void;
			try {
				// Granted only while `task` is shown: a grant that comes after
				// the user moved on is handed back and the task waits again.
				release = await acquireWhileShown(
					this.gate,
					task.id,
					() => this.isReviewShown(task.id),
					signal,
					() => {
						if (this.tasks.get(task.id)) {
							this.tasks.setState(task.id, "needs-you");
						}
					},
				);
			} catch {
				// Aborted while waiting (Stop, ✕): nothing opens or is applied;
				// the run's end sets the task's state.
				return stopped();
			}

			// From here every path, `continue` included, reaches release()
			// exactly once for this grant.
			try {
				try {
					if (this.tasks.get(task.id)?.state === "needs-you") {
						this.tasks.setState(task.id, "working");
					}
				} catch (error) {
					devLog.error("Failed to update task state after review admission", error);
				}
				if (signal.aborted) return stopped();
				// The note may have changed while the edit waited.
				const fresh = await prepare();
				if (!fresh.ok) return fresh.result;
				if (signal.aborted) return stopped();
				// The user moved on during the re-read: hand the slot back
				// (finally) and wait to be admitted again.
				if (!this.isReviewShown(task.id)) continue;

				// Use inline review (track changes style) instead of modal
				this.reviewOwner = task;
				this.reviewOpened = false;
				this.reviewCancelPending = false;
				try {
					return await this.inlineReviewController.startReview(
						targetPath,
						originalContent,
						fresh.proposedContent,
						toolCall.id,
						() => {
							this.reviewOpened = true;
							// Stop/✕ asked while the review was opening.
							if (this.reviewCancelPending || signal.aborted) {
								void this.cancelReviewOf(task);
							}
						},
					);
				} finally {
					this.reviewOwner = null;
					this.reviewOpened = false;
					this.reviewCancelPending = false;
				}
			} catch (error) {
				return preparationFailed(error);
			} finally {
				release();
			}
		}
	}

	// --- Lifecycle Methods ---

	/** Aborts every task's run and cancels any open review; does not wait. */
	abortAllTasks(): void {
		for (const task of this.tasks.list()) {
			task.abortController?.abort();
			this.cancelReviewOf(task).catch((error: unknown) => {
				devLog.error("Failed to cancel inline review", error);
			});
		}
	}

	onClose(): Promise<void> {
		// Cancel any pending requests
		this.abortAllTasks();
		this.unsubscribeTasks?.();
		this.unsubscribeTasks = null;
		this.plugin.setNeedsYouCount(0);

		// Close any active popup
		this.closeActivePopup();

		// Any cleanup needed when the view is closed
		return Promise.resolve();
	}

	// --- Helper Methods (REMOVED) ---

	// --- Slash Command Methods (REMOVED) ---

	// --- Chat History Methods ---

	/**
	 * New chat: starts an idle task with the active note attached and shows
	 * it. Every other task keeps running. No note is opened: the user is
	 * already on it.
	 */
	private handleNewChat(): void {
		// Start clean: the input, captured selections, images and documents
		// are the previous chat's.
		this.textInput.value = "";
		this.capturedSelections = [];
		this.attachedImages = [];
		this.attachedDocuments = [];
		renderImagePreviews(this);

		const shown = this.shownTask;
		if (shown.state === "idle" && shown.turns.length === 0) {
			// Reuse the empty task; re-attach the active note as auto-attach does.
			const activeFile = this.app.workspace.getActiveFile();
			if (activeFile) {
				shown.attachedFiles = [activeFile.path];
				shown.wasInitiallyAttached = true;
			}
			renderFilePills(this);
			return;
		}
		const task = this.createTaskWithActiveNote();
		this.tasks.show(task.id);
		this.syncShownTask();
	}

	/** Opens the task switcher (task bar and history button). */
	openSwitcher(): void {
		new ChatHistoryModal(this.app, this).open();
	}

	/**
	 * Switcher choice of a saved chat: loads it into the shown task when that
	 * task is idle and empty, else into a new task, which is shown.
	 */
	async loadSavedChat(chatHistory: ChatHistory): Promise<void> {
		const shown = this.shownTask;
		let task = shown;
		if (shown.state !== "idle" || shown.turns.length > 0) {
			task = this.createTask();
			this.tasks.show(task.id);
			this.syncShownTask();
		}
		await this.loadChatHistory(task, chatHistory);
	}

	/**
	 * Handles the "Export Chat" button click
	 */
	private async handleExportChat(): Promise<void> {
		const task = this.shownTask;
		if (task.turns.length === 0) {
			new Notice("No chat content to export");
			return;
		}

		try {
			await this.exportChatAsNote(task);
			new Notice("Chat exported successfully");
		} catch (error) {
			devLog.error("Error exporting chat:", error);
			new Notice(`Failed to export chat: ${getErrorMessage(error)}`);
		}
	}

	/** Saves `task`'s chat to chat history (nothing when it has no turns). */
	async saveTask(task: ChatTask): Promise<void> {
		if (task.turns.length === 0) {
			return; // Nothing to save
		}

		// Generate title from first user message
		const firstUserTurn = task.turns.find((turn) => turn.role === "user");
		const title = firstUserTurn
			? firstUserTurn.content.length > 50
				? firstUserTurn.content.substring(0, 50) + "..."
				: firstUserTurn.content
			: "Untitled chat";

		const now = new Date().toISOString();

		const chatHistory: ChatHistory = {
			id: task.chatId || this.generateChatId(),
			title,
			turns: [...task.turns],
			conversationId: task.conversationId,
			attachedFiles: [...task.attachedFiles],
			created: task.chatId
				? this.plugin.getChatHistoryById(task.chatId)?.created || now
				: now,
			lastModified: now,
		};

		// Set before the write: a clear during the write resets it, and the
		// next chat must not inherit this id.
		task.chatId = chatHistory.id;
		await this.plugin.saveChatHistory(chatHistory);
	}

	/**
	 * Loads a chat history into `task` and restores the conversation
	 */
	private async loadChatHistory(
		task: ChatTask,
		chatHistory: ChatHistory,
	): Promise<void> {
		// Save current chat if it has content and is different from the one being loaded
		if (task.turns.length > 0 && task.chatId !== chatHistory.id) {
			await this.saveTask(task);
		}

		// Clear current chat (waits for an aborted run to settle)
		await this.clearTask(task);

		// Load the selected chat
		task.chatId = chatHistory.id;
		task.title = chatHistory.title;
		task.turns = [...chatHistory.turns];
		task.conversationId = chatHistory.conversationId;
		task.attachedFiles = [...chatHistory.attachedFiles];

		// Treat restored files as initially attached to allow auto-switching
		task.wasInitiallyAttached = task.attachedFiles.length === 1;

		// Restore the UI
		this.restoreChatUI(task);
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
	 * Drops `task`'s context meter; the pane's meter hides when `task` is
	 * shown. Called from every path that ends a conversation (new chat,
	 * history load, and the Clear button's handleClear in eventHandlers.ts).
	 */
	public resetContextMeter(task: ChatTask): void {
		task.contextMeter = null;
		if (this.shownTask !== task || !this.contextMeterEl) return;
		this.contextMeterEl.hide();
		this.contextMeterEl.removeClass("hydrate-context-meter--warning");
	}

	/** Clears `task`'s chat state, aborting its run. */
	private async clearTask(task: ChatTask): Promise<void> {
		// Abort any run now; the session is dropped once it has settled.
		const sessionReset = this.resetSession(task);
		const shown = this.shownTask === task;

		// Clear chat display
		task.chatEl.empty();

		// Clear input
		if (shown) this.textInput.value = "";

		// Clear state
		task.turns = [];
		task.chatId = null;
		task.title = null;
		task.conversationId = null;
		// attachedFiles (and the auto-attach flags) survive on purpose: the
		// file list always contains the selected note unless the user
		// explicitly removes a pill. loadChatHistory overwrites it anyway
		// when restoring a saved chat.
		task.sentFileContentRegistry.clear();
		task.appliedRuleIds.clear();

		// Reset context meter
		this.resetContextMeter(task);

		if (shown) {
			this.capturedSelections = [];

			// Update UI
			renderFilePills(this);

			// Clear suggestions
			this.suggestedNotes = [];
			this.renderSuggestionPills();
		}

		await sessionReset;
		this.markIdle(task);
	}

	/**
	 * Restores `task`'s chat UI from its turns
	 */
	private restoreChatUI(task: ChatTask): void {
		// Clear the chat element
		task.chatEl.empty();

		// Set flag to prevent duplicate tracking during restoration
		this.isRestoringFromHistory = true;

		// Restore all messages
		for (const turn of task.turns) {
			addMessageToChat(this, task, turn.role, turn.content);
		}

		// Reset flag
		this.isRestoringFromHistory = false;

		if (this.shownTask !== task) return;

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

		// Suggestions are for the task shown when the refresh starts.
		const task = this.shownTask;

		// Get recent chat content to generate search queries
		const searchQueries = this.generateSearchQueriesFromChat(task);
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
						if (task.attachedFiles.includes(result.filePath)) {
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

			// The pane moved to another task while searching.
			if (this.shownTask !== task) return;

			// Convert to array and sort by score
			this.suggestedNotes = Array.from(allSuggestions.values())
				.sort((a, b) => b.score - a.score)
				.slice(0, 5); // Limit to top 5 suggestions

			this.renderSuggestionPills();
		} catch (error) {
			devLog.error("Error refreshing context suggestions:", error);
			if (this.shownTask !== task) return;
			this.suggestedNotes = [];
			this.renderSuggestionPills();
		}
	}

	/**
	 * Generates search queries from recent chat turns
	 */
	private generateSearchQueriesFromChat(task: ChatTask): Array<{
		query: string;
		reason: string;
	}> {
		const queries: Array<{ query: string; reason: string }> = [];

		// Get the last few chat turns (recent context)
		const recentTurns = task.turns.slice(-6); // Last 6 turns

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
		const task = this.shownTask;
		// Check if already attached
		if (task.attachedFiles.includes(filePath)) {
			new Notice(`${filePath} is already attached`);
			return;
		}

		// Add to attached files
		task.attachedFiles.push(filePath);
		task.wasInitiallyAttached = false; // User manually added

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
	 * Exports `task`'s chat as a formatted note
	 */
	private async exportChatAsNote(task: ChatTask): Promise<void> {
		// Ensure the hydrate-chats folder exists
		const folderPath = "hydrate-chats";
		const folder = this.app.vault.getAbstractFileByPath(folderPath);

		if (!folder) {
			await this.app.vault.createFolder(folderPath);
		}

		// Generate filename from first user message or timestamp
		const firstUserTurn = task.turns.find((turn) => turn.role === "user");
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
			`conversation_id: ${task.conversationId || "unknown"}`,
			`attached_files: ${task.attachedFiles.length}`,
			"---",
			"",
		].join("\n");

		// Build dialogue content
		let dialogueContent = "";
		for (const turn of task.turns) {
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
		if (task.attachedFiles.length > 0) {
			referencesContent +=
				task.attachedFiles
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
