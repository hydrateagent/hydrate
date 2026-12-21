import {
	MarkdownView,
	Notice,
	Plugin,
	TFile, // Added
	WorkspaceLeaf,
} from "obsidian";

import {
	HydrateView,
	HYDRATE_VIEW_TYPE,
} from "./components/HydrateView/hydrateView";
import * as React from "react"; // Added
import {
	ReactViewProps,
	RegistryEntry,
	RuleEntry, // <<< ADDED IMPORT
	ChatHistory, // Added for chat history feature
} from "./types"; // Corrected path
import { ReactViewHost } from "./ReactViewHost"; // Corrected path
import { createSerialQueue } from "./utils/serialQueue";
import { ConversationStore } from "./agent/store";
import { vaultConversationFiles } from "./agent/obsidian/vaultConversationFiles";
import IssueBoardView from "./components/IssueBoardView"; // Corrected path
import { HydrateSettingTab } from "./settings/HydrateSettingTab"; // Corrected path
// Styles are now compiled into styles.css via hydrate-styles.css

import {
	initializeVectorSystem, // Only loads local index now
	addOrUpdateDocumentsBatch, // Use this for bulk indexing
	deleteDocumentFromIndex, // Use this for delete (no remote call needed)
	shouldSkipPath, // Import shouldSkipPath from vectorIndex
} from "./vectorIndex"; // Updated imports

import { needsInitialSave, normalizeSettings } from "./settingsDefaults";
import { validSelectedModel, type OpenaiSource } from "./models";
import { providerKeys } from "./providerKeys";
import { refreshNotices, refreshProviderLists, type CatalogProvider, type ProviderModels } from "./modelCatalog";
import { TokenKeeper, type ChatgptSession } from "./agent/llm/chatgptAuth";
import { createNodeFetch, nodeFetch } from "./agent/llm/nodeFetch";
import { fetchCustomModelList, fetchModelList } from "./agent/llm/modelLists";
import type { PlanModel } from "./agent/llm/planModels";
import type { ApiKeys } from "./agent/llm/providers";

// MCP imports
import { MCPServerManager, MCPConfigStorage } from "./mcp/MCPServerManager";
import { parseCustomPaths } from "./mcp/MCPServer";
import { ViewLoader } from "./ViewLoader";
import { MCPServerConfig, MCPServerStatus } from "./mcp/MCPServerConfig";
import { devLog } from "./utils/logger";
import { getErrorMessage } from "./utils/errors";
import { createInlineReviewExtension } from "./components/InlineReview";
import { ViewPickerModal } from "./components/ViewPickerModal";

// Remember to rename these classes and interfaces!

// --- React View Registry ---
const reactViewRegistry = new Map<
	string,
	React.ComponentType<ReactViewProps>
>();

export function registerReactView(
	key: string,
	component: React.ComponentType<ReactViewProps>,
): void {
	if (reactViewRegistry.has(key)) {
		devLog.warn(`Hydrate: Overwriting React view for key "${key}"`);
	}
	reactViewRegistry.set(key, component);
}

export function getReactViewComponent(
	key: string,
): React.ComponentType<ReactViewProps> | undefined {
	return reactViewRegistry.get(key);
}
// --- End React View Registry ---

export { ALLOWED_MODELS } from "./models";
export type { ModelName } from "./models";

export interface HydratePluginSettings {
	developmentPath: string;
	registryEntries: RegistryEntry[]; // Existing registry
	rulesRegistryEntries: RuleEntry[]; // <<< ADDED rules registry
	chatHistories: ChatHistory[]; // Chat history storage
	selectedModel: string; // A picker entry: see modelOptions in ./models

	// --- Provider API keys ---
	openaiApiKey: string; // User's OpenAI API key
	anthropicApiKey: string; // User's Anthropic API key
	googleApiKey: string; // User's Google API key

	// --- NEW: Settings for Remote Embeddings ---
	enableRemoteEmbeddings: boolean;
	remoteEmbeddingUrl: string;
	remoteEmbeddingApiKey: string;
	remoteEmbeddingModelName: string;
	indexFileExtensions: string; // New setting for file extensions
	mcpServers: MCPServerConfig[]; // Added mcpServers property

	// --- MCP PATH Configuration ---
	mcpCustomPaths: string; // Comma-separated list of paths to add to PATH for MCP servers

	enableVaultInstructions: boolean;

	enableStreaming: boolean;

	enableMemories: boolean;
	// Vault folder that receives files dropped into chat.
	attachmentsFolder: string;
	// Record<memory file path, epoch-ms of last readFile of that path> — the
	// LRU signal buildMemoryIndex uses to decide eviction order.
	memoryLastUsed: Record<string, number>;

	// Per-model token-limit overrides, keyed by model name. Only overrides
	// are persisted here — absent input/output entries fall back to the
	// modelLimits.ts defaults for that model (see resolveLimits).
	modelTokenLimits: Record<string, { input?: number; output?: number }>;

	// --- OpenAI source: API key or the user's ChatGPT plan ---
	openaiSource: OpenaiSource;
	// Tokens for the ChatGPT plan; null when signed out.
	chatgptSession: ChatgptSession | null;
	// Stable per install; sent as ext_agent_host_id on sign-in.
	chatgptHostId: string;
	// The issued oaiapp_ client id; kept after sign-out.
	chatgptClientId: string | null;
	// Models the plan offers, in server order (GET /v1/models).
	chatgptPlanModels: PlanModel[];
	chatgptPlanNoticeSeen: boolean;
	// Email of the last ChatGPT sign-in, kept after sign-out as a login hint.
	chatgptLastEmail: string;

	// --- Custom OpenAI-compatible provider (Ollama, LM Studio, OpenRouter, ...) ---
	customProviderEnabled: boolean;
	customBaseUrl: string;
	customModel: string;
	customApiKey: string; // Sent only to customBaseUrl, and only when non-empty
	customContextWindow: number;
	customSupportsImages: boolean;

	// Model lists read from each provider with the user's key, newest first.
	providerModels: ProviderModels;
}

export const REACT_HOST_VIEW_TYPE = "hydrate-react-host"; // Define type for React host

interface MCPConfig {
	servers: MCPServerConfig[];
}

export default class HydratePlugin extends Plugin {
	settings: HydratePluginSettings;
	isSwitchingToMarkdown: boolean = false;
	isInlineReviewActive: boolean = false; // Prevents auto-switch to ReactView during inline review
	isIndexing: boolean = false; // Flag to prevent concurrent indexing
	mcpManager: MCPServerManager | null = null; // MCP Server Manager
	viewLoader: ViewLoader | null = null; // Custom view loader
	conversationStore: ConversationStore; // Agent conversations, one JSON file each
	settingTab: HydrateSettingTab | null = null;
	ribbonIconEl: HTMLElement | null = null;
	ribbonCountEl: HTMLElement | null = null;
	// One per plugin instance, so refreshes are serialized across sends.
	readonly chatgptFetch: typeof fetch = createNodeFetch();
	readonly chatgptKeeper = new TokenKeeper(
		this.chatgptFetch,
		() => this.settings.chatgptSession,
		async (session) => {
			this.settings.chatgptSession = session;
			await this.saveSettings();
		},
	);

	async onload() {
		await this.loadSettings();
		// Model lists refresh in the background; startup and the view do not wait.
		void this.refreshModelLists({ force: false });
		// Set developmentPath dynamically based on the actual config directory
		this.settings.developmentPath = this.manifest.dir || "";
		this.conversationStore = new ConversationStore(
			vaultConversationFiles(this.app),
			`${this.manifest.dir}/conversations`,
		);

		// --- Initialize Vector System (Only if embeddings are enabled) ---
		// Don't initialize vector system for new users or when embeddings are disabled
		// This prevents unnecessary directory creation and setup for users who haven't configured embeddings
		if (
			this.settings.enableRemoteEmbeddings &&
			this.settings.remoteEmbeddingUrl &&
			this.settings.remoteEmbeddingApiKey
		) {
			await initializeVectorSystem(this.app);
		} else {
			devLog.warn(
				"Embeddings are disabled or not configured, skipping vector system initialization.",
			);
		}

		// --- Initialize MCP Server Manager ---
		try {
			// Create MCP server manager
			const configStorage: MCPConfigStorage = {
				saveConfig: async (config: MCPConfig): Promise<void> => {
					// Store MCP config in plugin settings
					this.settings.mcpServers = config.servers || [];
					await this.saveSettings();
				},
				loadConfig: (): Promise<MCPConfig> => {
					// Load MCP config from plugin settings
					return Promise.resolve({
						servers: this.settings.mcpServers || [],
					});
				},
			};

			this.mcpManager = new MCPServerManager();
			this.mcpManager.setStorage(configStorage);

			// Set custom paths from settings
			if (this.settings.mcpCustomPaths) {
				this.mcpManager.setCustomPaths(
					parseCustomPaths(this.settings.mcpCustomPaths),
				);
			}

			// Debug: Check what MCP servers are in settings

			// Load existing MCP servers from settings
			if (
				this.settings.mcpServers &&
				this.settings.mcpServers.length > 0
			) {
				for (const serverConfig of this.settings.mcpServers) {
					try {
						await this.mcpManager.addServer(
							serverConfig.id,
							serverConfig,
						);
					} catch (error) {
						devLog.error(
							`✗ Failed to load server ${serverConfig.id} (${serverConfig.name}):`,
							error,
						);
					}
				}

				// Verify servers are actually in the manager
				const managerServerIds = this.mcpManager.getServerIds();

				// Trigger tool discovery for any servers that are already running
				for (const serverId of managerServerIds) {
					const server = this.mcpManager.getServer(serverId);
					const status = this.mcpManager.getServerStatus(serverId);
					if (server && status === MCPServerStatus.RUNNING) {
						try {
							await this.mcpManager.refreshServerTools(serverId);
						} catch (error) {
							devLog.error(
								`✗ Tool discovery failed for ${serverId}:`,
								error,
							);
						}
					}
				}
			} else {
				devLog.warn("No MCP servers configured in settings");
			}
		} catch (error) {
			devLog.error("Failed to initialize MCP Server Manager:", error);
			new Notice(
				"Failed to initialize server manager. Tools will not be available.",
			);
		}

		// Custom styles are now loaded automatically from styles.css

		// Register the custom view
		this.registerView(HYDRATE_VIEW_TYPE, (leaf: WorkspaceLeaf) => {
			return new HydrateView(leaf, this);
		});

		// Register inline review CodeMirror extension for track-changes style diff review
		this.registerEditorExtension(createInlineReviewExtension());

		// Register built-in view components
		registerReactView("issue-board", IssueBoardView);

		// --- Initialize Custom View Loader ---
		this.viewLoader = new ViewLoader(this.app);
		await this.viewLoader.loadAllViews();

		// Watch for changes to custom view files for hot reloading
		this.registerEvent(
			this.app.vault.on("modify", async (file) => {
				if (
					file.path.startsWith(
						this.viewLoader?.getViewsDir() ?? "",
					) &&
					file.path.endsWith(".jsx")
				) {
					devLog.debug(`ViewLoader: Detected change in ${file.path}`);
					await this.viewLoader?.reloadView(file.path);
				}
			}),
		);

		this.registerEvent(
			this.app.vault.on("create", async (file) => {
				if (
					file.path.startsWith(
						this.viewLoader?.getViewsDir() ?? "",
					) &&
					file.path.endsWith(".jsx")
				) {
					devLog.debug(`ViewLoader: Detected new view ${file.path}`);
					await this.viewLoader?.loadView(file.path);
				}
			}),
		);

		// --- Event Listeners for File Changes ---
		// REMOVED: Automatic indexing on file create/modify to prevent unwanted indexing on startup
		// Users must manually trigger indexing via settings panel

		// Keep only the delete event listener to clean up deleted files from index
		this.registerEvent(
			this.app.vault.on("delete", (file) => {
				// Only attempt to remove from index if embeddings are enabled
				// This prevents unnecessary operations when vector indexing is not being used
				if (this.settings.enableRemoteEmbeddings) {
					// No need to await, let it run in the background
					deleteDocumentFromIndex(this.app, file.path).catch(
						(err: unknown) =>
							devLog.error(
								`Error removing deleted file ${file.path} from index:`,
								err,
							),
					);
				}
				// Drop stale attachment pills pointing at the deleted file
				for (const leaf of this.app.workspace.getLeavesOfType(
					HYDRATE_VIEW_TYPE,
				)) {
					if (leaf.view instanceof HydrateView) {
						leaf.view.handleFileDeleted(file.path);
					}
				}
			}),
		);

		this.registerEvent(
			this.app.vault.on("rename", (file, oldPath) => {
				// Keep attachment pills pointing at the file's new path
				for (const leaf of this.app.workspace.getLeavesOfType(
					HYDRATE_VIEW_TYPE,
				)) {
					if (leaf.view instanceof HydrateView) {
						leaf.view.handleFileRenamed(oldPath, file.path);
					}
				}
			}),
		);

		// --- Event Listener for File Open (Re-enabled for file attachment logic) ---
		this.registerEvent(
			this.app.workspace.on("file-open", this.handleFileOpen),
		);

		// --- Toggle Command ---
		this.addCommand({
			id: "toggle-react-view",
			name: "Toggle view",
			checkCallback: this.checkToggleReactView,
		});

		// --- Add Layout Change Handler ---
		this.registerEvent(
			this.app.workspace.on("layout-change", this.handleLayoutChange),
		);

		// Add hotkey command to open Hydrate pane
		this.addCommand({
			id: "open-pane",
			name: "Open pane",
			callback: async () => {
				await this.activateView();
			},
		});

		// Add hotkey command to apply a custom view to the active file
		this.addCommand({
			id: "apply-custom-view",
			name: "Apply custom view to file",
			checkCallback: (checking: boolean) => {
				const activeFile = this.app.workspace.getActiveFile();
				if (!activeFile) return false;

				if (checking) return true;

				// Collect available views: built-in + custom
				const views: { name: string; source: "built-in" | "custom" }[] =
					[{ name: "issue-board", source: "built-in" }];

				const customViewNames =
					this.viewLoader?.getLoadedViewNames() ?? [];
				for (const name of customViewNames) {
					views.push({ name, source: "custom" });
				}

				if (views.length === 0) {
					new Notice("No custom views available.");
					return true;
				}

				new ViewPickerModal(
					this.app,
					views,
					(viewName: string) => {
						void (async () => {
							const file = this.app.workspace.getActiveFile();
							if (!file) {
								new Notice("No active file.");
								return;
							}

							await this.app.fileManager.processFrontMatter(
								file,
								(frontmatter: Record<string, unknown>) => {
									frontmatter["hydrate-plugin"] = viewName;
								},
							);

							new Notice(
								`Applied view "${viewName}" to ${file.basename}.`,
							);
						})().catch((error: unknown) => {
							new Notice(
								`Failed to apply view: ${getErrorMessage(error)}`,
							);
						});
					},
				).open();

				return true;
			},
		});

		// This creates an icon in the left ribbon to open the Hydrate pane
		const ribbonIconEl = this.addRibbonIcon(
			"droplet", // Water droplet icon for Hydrate
			"Open hydrate pane",
			async () => {
				// Open the pane when the icon is clicked
				await this.activateView();
				// Then go to the first task that needs the user
				const view = this.app.workspace
					.getLeavesOfType(HYDRATE_VIEW_TYPE)
					.map((leaf) => leaf.view)
					.find((v) => v instanceof HydrateView);
				if (view instanceof HydrateView) {
					const [first] = view.tasks.needingYou();
					if (first) await view.goToTask(first);
				}
			},
		);
		// Perform additional things with the ribbon
		ribbonIconEl.addClass("hydrate-ribbon-class");
		this.ribbonIconEl = ribbonIconEl;
		this.ribbonCountEl = ribbonIconEl.createSpan({
			cls: "hydrate-ribbon-count",
		});
		this.setNeedsYouCount(0);

		// This adds a settings tab so the user can configure various aspects of the plugin
		this.settingTab = new HydrateSettingTab(this.app, this);
		this.addSettingTab(this.settingTab);

		// --- React View Host Registration ---
		this.registerView(REACT_HOST_VIEW_TYPE, (leaf: WorkspaceLeaf) => {
			return new ReactViewHost(leaf, this);
		});

		// --- Add Selection Command ---
		this.addCommand({
			id: "add-selection-to-context",
			name: "Add selection to context",
			checkCallback: (checking: boolean) => {
				// 1. Check if we have an active Markdown editor with selection
				const activeMdView =
					this.app.workspace.getActiveViewOfType(MarkdownView);
				if (!activeMdView || !activeMdView.editor) {
					return false; // No active Markdown editor
				}

				const selection = activeMdView.editor.getSelection();
				if (!selection) {
					return false; // No text selected
				}

				// 2. Check if Hydrate view exists
				const leaves =
					this.app.workspace.getLeavesOfType(HYDRATE_VIEW_TYPE);
				if (
					leaves.length === 0 ||
					!(leaves[0].view instanceof HydrateView)
				) {
					return false; // Hydrate pane not available
				}

				// If we're just checking, return true (command should be enabled)
				if (checking) {
					return true;
				}

				// Execute the command
				const hydrateView = leaves[0].view;

				// 3. Store selection and update input
				hydrateView.capturedSelections.push(selection); // Push to array
				const index = hydrateView.capturedSelections.length; // Get the new length (which is the index+1)
				const formattedIndex = index.toString().padStart(2, "0"); // Zero-pad
				const token = `/select${formattedIndex}`; // Create token like /select01

				// Append the token to the current text
				const currentText = hydrateView.textInput.value;
				const separator =
					currentText.length > 0 && !currentText.endsWith(" ")
						? " "
						: ""; // Add space if needed
				const newValue = `${currentText}${separator}${token} `;
				hydrateView.textInput.value = newValue;

				// Trigger input event for potential UI updates (like textarea resize)
				hydrateView.textInput.dispatchEvent(
					new Event("input", { bubbles: true }),
				);

				// Focus the input area
				hydrateView.textInput.focus();

				new Notice(
					"Selected text captured and /select added to hydrate.",
				);

				return true; // Command executed successfully
			},
		});

		// --- Add Context Menu for Text Selection ---
		this.registerEvent(
			this.app.workspace.on("editor-menu", (menu, editor) => {
				// Only add menu item if there's a text selection
				if (editor.getSelection()) {
					menu.addItem((item) => {
						item.setTitle("Capture selection for hydrate")
							.setIcon("droplet")
							.onClick(() => {
								// Execute the same logic as the command
								interface AppWithCommands {
									commands: {
										executeCommandById: (
											id: string,
										) => void;
									};
								}
								(
									this.app as unknown as AppWithCommands
								).commands.executeCommandById(
									"add-selection-to-hydrate",
								);
							});
					});
				}
			}),
		);
		// --- End Add Selection Command ---
	}

	// --- Activate/Deactivate View ---
	/** Shows how many tasks need the user on the ribbon icon; hidden at 0. */
	setNeedsYouCount(n: number): void {
		const el = this.ribbonCountEl;
		if (!el) return;
		el.setText(String(n));
		el.toggleClass("is-hidden", n <= 0);
	}

	async activateView() {
		const { workspace } = this.app;
		let sourceFilePath: string | null = null;

		// Get active file path BEFORE activating Hydrate view
		// Try to get current file from active Markdown view first
		const activeMarkdownView = workspace.getActiveViewOfType(MarkdownView);
		if (activeMarkdownView && activeMarkdownView.file) {
			sourceFilePath = activeMarkdownView.file.path;
		} else {
			// Try ReactViewHost if no Markdown view
			const activeReactView =
				workspace.getActiveViewOfType(ReactViewHost);
			if (activeReactView && activeReactView.currentFilePath) {
				sourceFilePath = activeReactView.currentFilePath;
			} else {
				devLog.warn(
					`Hydrate activateView: No active Markdown or React view found with a file.`,
				);
			}
		}

		// If view is already open in a leaf, reveal that leaf
		const existingLeaves = workspace.getLeavesOfType(HYDRATE_VIEW_TYPE);
		if (existingLeaves.length > 0) {
			const existingLeaf = existingLeaves[0];
			void workspace.revealLeaf(existingLeaf);
			// If a source file was found *now*, and the existing view has no files attached, attach it.
			if (
				sourceFilePath &&
				existingLeaf.view instanceof HydrateView &&
				existingLeaf.view.shownTask.attachedFiles.length === 0
			) {
				existingLeaf.view.attachInitialFile(sourceFilePath);
			} else {
				devLog.warn(
					`Hydrate activateView: Existing view revealed. Source file: ${sourceFilePath}. View state not modified.`,
				);
			}
			return;
		}

		// Open the view in the right sidebar
		const leaf = workspace.getRightLeaf(false);

		if (!leaf) {
			devLog.error("Hydrate: Could not get right sidebar leaf");
			return;
		}

		// Pass the source file path in the state when opening the view
		interface ViewStateToSet {
			type: string;
			active: boolean;
			state: {
				sourceFilePath?: string;
			};
		}
		const viewStateToSet: ViewStateToSet = {
			type: HYDRATE_VIEW_TYPE,
			active: true,
			state: {}, // Initialize empty state object
		};
		if (sourceFilePath) {
			viewStateToSet.state.sourceFilePath = sourceFilePath; // Add sourceFilePath if found
		}

		await leaf.setViewState(viewStateToSet);

		void workspace.revealLeaf(leaf); // Reveal after setting state
	}

	// --- File Open Handler (Simplified for File Attachment Logic) ---
	handleFileOpen = (file: TFile | null) => {
		// --- Part 1: Notify the Hydrate Pane (Keep this logic) ---
		const hydrateLeaves =
			this.app.workspace.getLeavesOfType(HYDRATE_VIEW_TYPE);
		if (hydrateLeaves.length > 0) {
			const view = hydrateLeaves[0].view;
			if (view instanceof HydrateView && view.containerEl.isShown()) {
				// Pass the new file path (or null) to the view instance
				view.handleActiveFileChange(file?.path ?? null);
			} else {
				devLog.warn(
					`Hydrate [file-open]: Hydrate view is not visible, ignoring file change.`,
				);
			}
		} else {
			devLog.warn(
				`Hydrate [file-open]: Hydrate view is not open, ignoring file change.`,
			);
		}

		// --- Part 2: Handle Main Editor View Switching (Uncommented and Refined) ---
		// Handle case where file becomes null (e.g., closing last tab)
		if (!file) {
			// Check if we have an active ReactViewHost that needs to switch back to Markdown
			const activeReactView =
				this.app.workspace.getActiveViewOfType(ReactViewHost);
			if (activeReactView) {
				devLog.warn(
					"Hydrate [file-open]: File is null, switching React Host back to Markdown.",
				);
				if (!this.isSwitchingToMarkdown) {
					void activeReactView.switchToMarkdownView();
				} else {
					devLog.warn(
						"Hydrate [file-open]: Already switching to markdown, skipping.",
					);
				}
			} else {
				devLog.warn(
					"Hydrate [file-open]: File is null, no active React Host. No action needed.",
				);
			}
			return; // Stop processing if file is null
		}

		// File is guaranteed non-null from here onwards

		// ---- VIEW SWITCHING LOGIC REMOVED ----
		// The handleLayoutChange listener is now responsible for enforcing the correct view type.
		// Attempting to switch views directly within file-open proved unreliable.
		// We keep the file-open listener primarily to notify the separate Hydrate pane if needed.
	};
	// --- End File Open Handler ---

	// --- Toggle Command Check Callback ---
	checkToggleReactView = (checking: boolean): boolean => {
		// Check for active ReactViewHost first
		const activeReactView =
			this.app.workspace.getActiveViewOfType(ReactViewHost);
		if (activeReactView) {
			// Can always toggle back to Markdown from React Host
			if (!checking) {
				void activeReactView.switchToMarkdownView(); // Use the host's method
			}
			return true;
		}

		// Check for active MarkdownView
		const activeMarkdownView =
			this.app.workspace.getActiveViewOfType(MarkdownView);
		if (!activeMarkdownView) return false;

		if (activeMarkdownView.file) {
			// Check if the Markdown view *should* have a React view
			const file = activeMarkdownView.file;
			const fileCache = this.app.metadataCache.getFileCache(file);
			const frontmatter = fileCache?.frontmatter;
			const triggerKey = "hydrate-plugin"; // Consistent key
			const viewKey = frontmatter?.[triggerKey] as string | undefined;
			const ReactComponent = viewKey
				? getReactViewComponent(viewKey)
				: undefined;

			if (ReactComponent) {
				// Can toggle to React view
				if (!checking && viewKey) {
					// Get the active leaf to switch the view
					const activeLeaf = this.app.workspace.getLeaf();
					if (activeLeaf) {
						interface ReactHostViewState {
							type: string;
							state: {
								filePath: string;
								viewKey: string;
							};
							active: boolean;
						}
						void activeLeaf.setViewState({
							type: REACT_HOST_VIEW_TYPE,
							state: { filePath: file.path, viewKey: viewKey },
							active: true, // Ensure the leaf becomes active
						} as ReactHostViewState);
					}
				}
				return true;
			}
		}

		// Cannot toggle in other cases
		return false;
	};
	// --- End Toggle Command Check Callback ---

	// --- Layout Change Handler (Re-enabled and Refined) ---
	handleLayoutChange = async () => {
		// Check if we are intentionally switching back to markdown
		if (this.isSwitchingToMarkdown) {
			this.isSwitchingToMarkdown = false; // Reset the flag *after* skipping the check
			return;
		}

		// Skip view switching during inline review (file is temporarily in markdown mode)
		if (this.isInlineReviewActive) {
			return;
		}

		// Check for active MarkdownView first
		const activeMarkdownView =
			this.app.workspace.getActiveViewOfType(MarkdownView);
		if (activeMarkdownView) {
			await this.handleMarkdownViewInLayoutChange(activeMarkdownView);
			return;
		}

		// Check for active ReactViewHost
		const activeReactView =
			this.app.workspace.getActiveViewOfType(ReactViewHost);
		if (activeReactView) {
			await this.handleReactViewInLayoutChange(activeReactView);
			return;
		}

		devLog.debug(
			"Hydrate [layout-change]: No active Markdown or React view.",
		);
	};

	private async handleMarkdownViewInLayoutChange(currentView: MarkdownView) {
		// Scenario 1: Active view is Markdown, but should it be React?
		if (currentView instanceof MarkdownView && currentView.file) {
			const file = currentView.file;
			const fileCache = this.app.metadataCache.getFileCache(file);
			if (!fileCache) {
				devLog.debug(
					"Hydrate [layout-change]: File cache not ready, skipping check.",
				);
				return;
			}
			const frontmatter = fileCache.frontmatter;
			const triggerKey = "hydrate-plugin";
			const viewKey = frontmatter?.[triggerKey] as string | undefined;
			const ReactComponent = viewKey
				? getReactViewComponent(viewKey)
				: undefined;

			if (ReactComponent && viewKey) {
				// It should be a React view, but it's currently Markdown.
				const currentMode = currentView.getMode();
				const currentState = currentView.getState();
				const isSourceMode = currentState.source === true; // Explicitly check source state

				// Switch if in Reading ("preview") or Live Preview (mode=="source" AND state.source==false)
				if (currentMode === "preview" || !isSourceMode) {
					try {
						const activeLeaf = this.app.workspace.getLeaf();
						if (activeLeaf) {
							await activeLeaf.setViewState({
								type: REACT_HOST_VIEW_TYPE,
								state: {
									filePath: file.path,
									viewKey: viewKey,
								},
								active: true,
							});
						}
					} catch (error) {
						devLog.error(
							"Hydrate [layout-change]: Error switching Markdown to React:",
							error,
						);
					}
				}
			}
		}
	}

	private async handleReactViewInLayoutChange(currentView: ReactViewHost) {
		const filePath = currentView.currentFilePath;
		if (!filePath) {
			await currentView.switchToMarkdownView();
			return;
		}

		const file = this.app.vault.getAbstractFileByPath(filePath);
		if (!(file instanceof TFile)) {
			devLog.warn(
				`Hydrate [layout-change]: ReactHost has path ${filePath}, but it's not a valid file. Switching to Markdown.`,
			);
			await currentView.switchToMarkdownView();
			return;
		}

		const fileCache = this.app.metadataCache.getFileCache(file);
		if (!fileCache) {
			devLog.debug(
				"Hydrate [layout-change]: File cache not ready for ReactHost file, skipping check.",
			);
			return;
		}
		const frontmatter = fileCache.frontmatter;
		const triggerKey = "hydrate-plugin";
		const viewKey = frontmatter?.[triggerKey] as string | undefined;
		const ReactComponent = viewKey
			? getReactViewComponent(viewKey)
			: undefined;

		if (!ReactComponent || !viewKey) {
			devLog.debug(
				`Hydrate [layout-change]: Active view is React for ${filePath}, but should be Markdown (key missing or invalid). Switching back...`,
			);
			await currentView.switchToMarkdownView();
		}
	}
	// --- End Layout Change Handler ---

	onunload() {
		// Stop every running task; Obsidian does not always close the pane first.
		for (const leaf of this.app.workspace.getLeavesOfType(HYDRATE_VIEW_TYPE)) {
			if (leaf.view instanceof HydrateView) leaf.view.abortAllTasks();
		}
		this.ribbonCountEl = null;
		// Stop a pending "Continue with ChatGPT" (closes its local listener).
		this.settingTab?.cancelChatgptSignIn();
		// Clean up internal resources only
		// Note: We don't detach leaves as this is an antipattern - Obsidian manages view lifecycle

		// Clean up MCP Server Manager
		if (this.mcpManager) {
			try {
				// Stop all servers
				void this.mcpManager.stopAllServers();
				this.mcpManager = null;
			} catch (error) {
				devLog.error(
					"Error during MCP Server Manager shutdown:",
					error,
				);
			}
		}
	}

	async loadSettings() {
		const raw: unknown = await this.loadData();
		this.settings = normalizeSettings(raw);
		// Save a newly made host id now, so it is the same on the next launch.
		if (needsInitialSave(raw)) await this.saveSettings();
	}

	/**
	 * Reads each keyed provider's model list (and the custom provider's) and saves it. A failed provider
	 * keeps its old list. A forced (user-initiated) refresh shows one Notice per
	 * failure, never the key; `force: false` (startup) skips lists fetched within
	 * the last 24 h and stays quiet.
	 */
	async refreshModelLists(opts: { force: boolean; only?: CatalogProvider | "custom" }): Promise<void> {
		const { changed, failures } = await refreshProviderLists({
			settings: this.settings,
			force: opts.force,
			only: opts.only,
			now: Date.now(),
			fetchList: (provider, apiKey) => fetchModelList(provider, apiKey, nodeFetch),
			fetchCustom: (baseUrl, apiKey) => fetchCustomModelList(baseUrl, apiKey, nodeFetch),
		});
		if (changed) {
			await this.saveSettings();
			if (this.settingTab) this.settingTab.refreshModelDropdown();
			else this.refreshModelButtons();
			this.settingTab?.refreshCustomModelField();
		}
		for (const f of failures) devLog.debug(`Model list refresh failed (${f.provider}): ${f.message}`);
		for (const text of refreshNotices(failures, opts.force)) new Notice(text);
	}

	async saveSettings() {
		await this.saveData(this.settings);
	}

	/** Saves the model chats use and shows it everywhere it appears. */
	async setSelectedModel(id: string): Promise<void> {
		this.settings.selectedModel = id;
		await this.saveSettings();
		this.refreshModelButtons();
		// An open settings tab re-renders so its dropdown and token-limit fields follow.
		if (this.settingTab?.containerEl.isConnected) this.settingTab.display();
	}

	/** Updates the model button in every Hydrate pane. */
	refreshModelButtons(): void {
		for (const leaf of this.app.workspace.getLeavesOfType(HYDRATE_VIEW_TYPE)) {
			if (leaf.view instanceof HydrateView) leaf.view.updateModelButton();
		}
	}

	// --- Helper function to get registry entries (for agent/slash commands) ---
	getRegistryEntries(): RegistryEntry[] {
		// Built-in commands that are always available
		const builtInCommands: RegistryEntry[] = [
			{
				id: "builtin-create-view",
				description: "Create a custom view for the attached file",
				slashCommandTrigger: "/create-view",
				content: "", // Handled specially in eventHandlers
				contentType: "text",
				version: 1,
			},
			{
				id: "builtin-edit-view",
				description:
					"Edit an existing custom view for the attached file",
				slashCommandTrigger: "/edit-view",
				content: "", // Handled specially in eventHandlers
				contentType: "text",
				version: 1,
			},
		];

		// Ensure array exists, combine with built-ins
		const userEntries = this.settings.registryEntries || [];
		return [...builtInCommands, ...userEntries];
	}

	getRegistryEntryByTrigger(trigger: string): RegistryEntry | undefined {
		// Search all entries including built-ins
		return this.getRegistryEntries().find(
			(entry) => entry.slashCommandTrigger === trigger,
		);
	}

	getRegistryEntryById(id: string): RegistryEntry | undefined {
		// Ensure array exists before searching
		return this.settings.registryEntries?.find((entry) => entry.id === id);
	}
	// --- End Helper functions ---

	// --- Helper functions for Rules Registry --- <<< ADDED
	getRulesRegistryEntries(): RuleEntry[] {
		// Ensure array exists, return empty array if not
		return this.settings.rulesRegistryEntries || [];
	}

	getRuleById(id: string): RuleEntry | undefined {
		// Ensure array exists before searching
		return this.settings.rulesRegistryEntries?.find(
			(entry) => entry.id === id,
		);
	}
	// --- End Rules Registry Helper functions ---

	// --- Helper function to get selected model --- // <<< ADDED
	getSelectedModel(): string {
		// The stored value if the picker offers it, otherwise a fallback
		return validSelectedModel(this.settings);
	}

	/** True when OpenAI models run on the user's ChatGPT plan. */
	usesChatgptPlan(): boolean {
		return this.settings.openaiSource === "chatgptPlan";
	}

	/** Provider credentials for one request: see providerKeys. */
	keys(): ApiKeys {
		return providerKeys(this.settings, this.chatgptKeeper);
	}

	// --- End Helper function --- // <<< ADDED

	// --- Helper functions for Chat History Management ---
	getChatHistories(): ChatHistory[] {
		return this.settings.chatHistories || [];
	}

	getChatHistoryById(id: string): ChatHistory | undefined {
		return this.settings.chatHistories?.find((chat) => chat.id === id);
	}

	/**
	 * Chat history writes go through this queue so parallel task ends do not
	 * write data.json at the same moment.
	 */
	private readonly chatHistorySaves = createSerialQueue();

	async saveChatHistory(chatHistory: ChatHistory): Promise<void> {
		if (!this.settings.chatHistories) {
			this.settings.chatHistories = [];
		}

		const existingIndex = this.settings.chatHistories.findIndex(
			(chat) => chat.id === chatHistory.id,
		);

		if (existingIndex >= 0) {
			// Update existing chat
			this.settings.chatHistories[existingIndex] = chatHistory;
		} else {
			// Add new chat
			this.settings.chatHistories.push(chatHistory);
		}

		await this.chatHistorySaves(() => this.saveSettings());
	}

	async deleteChatHistory(id: string): Promise<void> {
		if (!this.settings.chatHistories) return;

		const conversationId = this.settings.chatHistories.find(
			(chat) => chat.id === id,
		)?.conversationId;
		if (conversationId) {
			try {
				await this.conversationStore.delete(conversationId);
			} catch (error) {
				devLog.warn("Could not delete conversation file:", error);
			}
		}

		this.settings.chatHistories = this.settings.chatHistories.filter(
			(chat) => chat.id !== id,
		);

		await this.chatHistorySaves(() => this.saveSettings());
	}
	// --- End Chat History Helper functions ---

	// --- Add method to initialize vector system from settings ---
	async initializeVectorSystemIfNeeded() {
		if (
			this.settings.enableRemoteEmbeddings &&
			this.settings.remoteEmbeddingUrl &&
			this.settings.remoteEmbeddingApiKey
		) {
			await initializeVectorSystem(this.app);
		}
	}

	// --- Add Initial Indexing Function ---
	async triggerInitialIndexing(forceRebuild: boolean = false) {
		if (!this.settings.enableRemoteEmbeddings) {
			new Notice(
				"Remote embeddings are disabled in settings. Cannot start indexing.",
			);
			return;
		}
		// Add check for incomplete remote embedding config before starting
		if (
			!this.settings.remoteEmbeddingUrl ||
			!this.settings.remoteEmbeddingApiKey ||
			!this.settings.remoteEmbeddingModelName
		) {
			new Notice(
				"Remote embedding configuration is incomplete. Please check settings in hydrate plugin options.",
			);
			return;
		}

		if (this.isIndexing) {
			new Notice("Indexing is already in progress.");
			return;
		}

		this.isIndexing = true;

		if (forceRebuild) {
			new Notice("Rebuilding vector index from scratch...");
			// Reinitialize with force rebuild to clear corrupted data
			await initializeVectorSystem(this.app, true);
		} else {
			new Notice(
				"Starting vault indexing... This will be much faster with batch processing.",
			);
		}

		const allFiles = this.app.vault.getFiles();

		// Pre-filter files to avoid processing obviously irrelevant files
		const fileExtension = this.settings.indexFileExtensions || "";
		const allowedExtensions = fileExtension
			.split(",")
			.map((ext) => ext.trim().toLowerCase())
			.filter((ext) => ext.length > 0);

		const filteredFiles = allFiles.filter((file) => {
			// CRITICAL: Extension check is mandatory - only process configured extensions
			if (allowedExtensions.length === 0) {
				// If no extensions configured, don't process ANY files
				return false;
			}

			const fileExt = file.extension.toLowerCase();
			if (!allowedExtensions.includes(fileExt)) {
				// File extension not in allowed list - skip
				return false;
			}

			// Path filtering using shouldSkipPath (which blocks ALL hidden files)
			const shouldSkip = shouldSkipPath(file.path);
			return !shouldSkip;
		});

		try {
			const result = await addOrUpdateDocumentsBatch(
				this.app,
				filteredFiles,
				this.settings,
			);

			const completionMessage = `Vault indexing completed! Processed: ${result.processed}, Indexed: ${result.indexed}, Skipped: ${result.skipped}, Errors: ${result.errors}`;

			if (result.errors > 0) {
				devLog.warn(completionMessage);
			}

			new Notice(completionMessage);
		} catch (error) {
			devLog.error("Vault indexing failed:", error);
			new Notice("Vault indexing failed. Check console for details.");
		}

		this.isIndexing = false;
	}

	// Add a function to potentially stop indexing if needed
	stopIndexing() {
		if (this.isIndexing) {
			this.isIndexing = false; // Set flag to stop loop
		}
	}

}

// --- REMOVED RegistryEditModal class definition (moved to src/settings/RegistryEditModal.ts) ---

// --- REMOVED HydrateSettingTab class definition (moved to src/settings/HydrateSettingTab.ts) ---
