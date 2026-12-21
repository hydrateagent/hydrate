import {
	App,
	PluginSettingTab,
	Setting,
	Notice,
	ButtonComponent,
	Modal,
	type DropdownComponent,
} from "obsidian";
import HydratePlugin from "../main"; // Corrected path & ADDED IMPORTS
import { resolveAttachmentsFolder } from "../settingsDefaults";
import { INPUT_LIMIT_RANGE, OUTPUT_LIMIT_RANGE } from "../modelLimits";
import { modelDefaultsFor, modelOptions, tokenLimitKey, type OpenaiSource } from "../models";
import { bindContextWindowInput } from "./contextWindowField";
import { revoke } from "../agent/llm/chatgptAuth";
import { signInWithChatgpt } from "../agent/llm/chatgptSignIn";
import { customListFor, hasCatalogKey, openaiSourceRefreshNeeded } from "../modelCatalog";
import { fetchPlanModels } from "../agent/llm/planModels";
import { ChatgptPlanNoticeModal } from "./ChatgptPlanNoticeModal";
import { RegistryEditModal } from "./RegistryEditModal";
import { RuleEditModal } from "./RuleEditModal"; // <<< IMPORT NEW MODAL
import { MCPServersConfigModal } from "./MCPServerEditModal";
import { devLog } from "../utils/logger";
import { getErrorMessage } from "../utils/errors";
import { normalizeBaseUrl, type Provider } from "../agent/llm/providers";
import { keyFormatWarning, modelKeyWarning } from "../agent/llm/keys";
import { MCPServerSettingsModal } from "./MCPServerSettingsModal"; // <<< IMPORT MCP SERVER MODAL
// Settings styles are now compiled into styles.css via hydrate-styles.css
import {
	MCPServerConfig,
	MCPServerStatus,
	MCPServerHealth,
} from "../mcp/MCPServerConfig"; // <<< IMPORT MCP TYPES
import { ConfirmationModal } from "../utils/ConfirmationModal";
import { parseCustomPaths } from "../mcp/MCPServer";

export class HydrateSettingTab extends PluginSettingTab {
	plugin: HydratePlugin;
	startIndexingButton: ButtonComponent | null = null;
	private mcpServersContainer: HTMLElement | null = null;
	private modelKeyWarningEl: HTMLElement | null = null;
	private modelDropdown: DropdownComponent | null = null;
	private customModelHost: HTMLElement | null = null;
	// Set while "Continue with ChatGPT" waits for the browser; Cancel aborts it.
	private signInController: AbortController | null = null;
	private serverStatusListeners = new Map<
		string,
		(...args: unknown[]) => void
	>();

	constructor(app: App, plugin: HydratePlugin) {
		super(app, plugin);
		this.plugin = plugin;
	}

	hide(): void {
		this.removeStatusListeners();
		if (this.signInController) {
			this.cancelChatgptSignIn();
			new Notice("ChatGPT sign-in was cancelled.");
		}
		super.hide();
	}

	/** Aborts a pending "Continue with ChatGPT", if any. */
	cancelChatgptSignIn(): void {
		this.signInController?.abort();
	}

	private setupStatusListeners(): void {
		if (!this.plugin.mcpManager) return;

		// Store event handlers so we can remove them properly
		const statusChangeHandler = (
			serverId: string,
			status: MCPServerStatus,
			previousStatus: MCPServerStatus,
		) => {
			if (this.mcpServersContainer) {
				this.renderMCPServersList(this.mcpServersContainer);
			}
		};

		const healthChangeHandler = (
			serverId: string,
			health: MCPServerHealth,
			previousHealth: MCPServerHealth,
		) => {
			if (this.mcpServersContainer) {
				this.renderMCPServersList(this.mcpServersContainer);
			}
		};

		// Listen for server status changes and update UI
		this.plugin.mcpManager.on("server-status-changed", statusChangeHandler);
		this.plugin.mcpManager.on("server-health-changed", healthChangeHandler);

		// Store handlers for cleanup
		this.serverStatusListeners.set("status", statusChangeHandler);
		this.serverStatusListeners.set("health", healthChangeHandler);
	}

	private removeStatusListeners(): void {
		if (this.plugin.mcpManager) {
			const statusHandler = this.serverStatusListeners.get("status");
			const healthHandler = this.serverStatusListeners.get("health");

			if (statusHandler) {
				this.plugin.mcpManager.off(
					"server-status-changed",
					statusHandler,
				);
			}
			if (healthHandler) {
				this.plugin.mcpManager.off(
					"server-health-changed",
					healthHandler,
				);
			}
		}
		this.serverStatusListeners.clear();
	}

	// Rebuilds the Default model entries (OpenAI entries follow the OpenAI
	// source; the custom model follows the custom provider fields) and
	// selects the saved model, or the fallback when it is not offered.
	refreshModelDropdown(): void {
		// The pane buttons show the same model, so they follow every change made here.
		this.plugin.refreshModelButtons();
		const dropdown = this.modelDropdown;
		if (!dropdown) return;
		dropdown.selectEl.empty();
		for (const option of modelOptions(this.plugin.settings)) {
			dropdown.addOption(option.id, option.label);
		}
		dropdown.setValue(this.plugin.getSelectedModel());
		this.updateModelKeyWarning();
	}

	// Shows or hides the warning under the Default model dropdown for the
	// currently selected model and saved keys (or ChatGPT sign-in).
	private updateModelKeyWarning(): void {
		const el = this.modelKeyWarningEl;
		if (!el) return;
		const modelId = this.plugin.getSelectedModel();
		const warning =
			this.plugin.usesChatgptPlan() && modelId.startsWith("gpt-")
				? this.plugin.settings.chatgptSession
					? null
					: "Not signed in to ChatGPT. Use Continue with ChatGPT below to use this model."
				: modelKeyWarning(modelId, this.plugin.keys());
		el.setText(warning ?? "");
		el.toggle(warning !== null);
	}

	// One provider API key field. The input is a password field with a
	// show/hide button. A key that does not look like the provider's
	// format replaces the description with a warning (saving is never
	// blocked). Each edit also refreshes the default-model warning in place.
	private renderApiKeyField(
		containerEl: HTMLElement,
		opts: {
			provider: Provider;
			settingKey: "openaiApiKey" | "anthropicApiKey" | "googleApiKey" | "customApiKey";
			name: string;
			desc: string;
			placeholder?: string;
		},
	): void {
		const setting = new Setting(containerEl).setName(opts.name);
		const showDescription = (key: string) => {
			const warning = keyFormatWarning(opts.provider, key);
			setting.setDesc(warning ?? opts.desc);
			setting.descEl.toggleClass("mod-warning", warning !== null);
		};
		showDescription(this.plugin.settings[opts.settingKey]);

		setting.addText((text) => {
			let visible = false;
			text.setPlaceholder(opts.placeholder ?? "API key")
				.setValue(this.plugin.settings[opts.settingKey])
				.onChange(async (value) => {
					this.plugin.settings[opts.settingKey] = value.trim();
					showDescription(value);
					await this.plugin.saveSettings();
					// Whether a key is set decides which models the picker offers.
					this.refreshModelDropdown();
				});
			text.inputEl.type = "password";
			// Read the provider's models once the user leaves the field, not per keystroke.
			const provider = opts.provider;
			text.inputEl.addEventListener("change", () => {
				void this.plugin.refreshModelLists({ force: true, only: provider });
			});
			// Add flat eye icon button
			const eyeBtn = createEl("button");
			eyeBtn.type = "button";
			eyeBtn.addClass("hydrate-eye-button");
			eyeBtn.appendChild(document.createTextNode("\u{1F441}"));
			eyeBtn.onclick = (e) => {
				e.preventDefault();
				visible = !visible;
				text.inputEl.type = visible ? "text" : "password";
			};
			text.inputEl.parentElement?.appendChild(eyeBtn);
		});
	}

	// Renders one numeric override field (input or output) for the
	// currently selected model. Placeholder shows that model's default;
	// an existing override is shown as the value. Clearing the field
	// deletes the override; an out-of-range or non-integer value is
	// rejected with a Notice and not stored.
	private renderTokenLimitField(
		containerEl: HTMLElement,
		opts: {
			key: "input" | "output";
			name: string;
			range: { min: number; max: number };
			defaultValue: number;
		},
	): void {
		const { key, name, range, defaultValue } = opts;
		const selectedModel = this.plugin.getSelectedModel();
		// Overrides saved under a model's undated id apply to its dated id.
		const limitKey = tokenLimitKey(this.plugin.settings, selectedModel);
		const current = this.plugin.settings.modelTokenLimits[limitKey]?.[key];

		new Setting(containerEl)
			.setName(name)
			.setDesc(
				`Override the ${key} token budget for ${selectedModel}. Leave blank to use the default (${defaultValue.toLocaleString()}).`,
			)
			.addText((text) => {
				text.setPlaceholder(String(defaultValue))
					.setValue(current !== undefined ? String(current) : "")
					.onChange(async (value) => {
						const trimmed = value.trim();
						const overridesForModel = {
							...(this.plugin.settings.modelTokenLimits[limitKey] ?? {}),
						};

						if (trimmed === "") {
							delete overridesForModel[key];
						} else {
							const parsed = Number(trimmed);
							if (!Number.isInteger(parsed) || parsed <= 0) {
								new Notice(
									`${name} must be a positive whole number.`,
								);
								return;
							}
							if (parsed < range.min || parsed > range.max) {
								new Notice(
									`${name} must be between ${range.min.toLocaleString()} and ${range.max.toLocaleString()}.`,
								);
								return;
							}
							overridesForModel[key] = parsed;
						}

						if (Object.keys(overridesForModel).length === 0) {
							delete this.plugin.settings.modelTokenLimits[limitKey];
						} else {
							this.plugin.settings.modelTokenLimits[limitKey] = overridesForModel;
						}
						await this.plugin.saveSettings();
					});
			});
	}

	// OpenAI models run on an API key or on the user's ChatGPT plan.
	private renderOpenaiSource(containerEl: HTMLElement): void {
		const { settings } = this.plugin;
		new Setting(containerEl)
			.setName("OpenAI models")
			.setDesc("Pay for GPT models with an OpenAI API key or your ChatGPT plan.")
			.addDropdown((dropdown) =>
				dropdown
					.addOption("apiKey", "OpenAI API key")
					.addOption("chatgptPlan", "Use your ChatGPT plan")
					.setValue(settings.openaiSource)
					.onChange(async (value) => {
						const previous = settings.openaiSource;
						settings.openaiSource = value as OpenaiSource;
						if (value === "apiKey") this.cancelChatgptSignIn();
						await this.plugin.saveSettings();
						// The API key's list may be missing or stale after a stay on the plan.
						if (openaiSourceRefreshNeeded(previous, settings)) {
							void this.plugin.refreshModelLists({ force: true, only: "openai" });
						}
						// The model list and the rows below follow the source.
						this.display();
					}),
			);

		if (settings.openaiSource === "apiKey") {
			this.renderApiKeyField(containerEl, {
				provider: "openai",
				settingKey: "openaiApiKey",
				name: "OpenAI key",
				desc: "Required for GPT models.",
			});
			return;
		}

		const planRow = new Setting(containerEl)
			.setName("Use your ChatGPT plan")
			.setDesc(
				"Complete eligible AI requests in this app with usage included in your ChatGPT plan or credits balance.",
			);
		const session = settings.chatgptSession;

		if (this.signInController) {
			planRow.setDesc("Waiting for ChatGPT…");
			planRow.addButton((button) =>
				button
					.setButtonText("Cancel")
					.onClick(() => this.cancelChatgptSignIn()),
			);
			return;
		}

		if (!session) {
			planRow.addButton((button) =>
				button
					.setButtonText("Continue with ChatGPT")
					.setCta()
					.onClick(() => void this.signInToChatgpt()),
			);
			return;
		}

		new Setting(containerEl)
			.setName(session.email ? `Signed in as ${session.email}` : "Signed in to ChatGPT")
			.setDesc(
				`${settings.chatgptPlanModels.length} models on your plan.`,
			)
			.addButton((button) =>
				button.setButtonText("Refresh models").onClick(async () => {
					button.setDisabled(true);
					await this.refreshPlanModels();
					this.display();
				}),
			)
			.addButton((button) =>
				button
					.setButtonText("Sign out")
					.setWarning()
					.onClick(() => void this.signOutOfChatgpt()),
			);
	}

	private async signInToChatgpt(): Promise<void> {
		const { settings } = this.plugin;
		const controller = new AbortController();
		this.signInController = controller;
		this.display();
		try {
			const session = await signInWithChatgpt(
				{
					fetchImpl: this.plugin.chatgptFetch,
					openBrowser: (url) => {
						window.open(url);
					},
					saved: {
						clientId: settings.chatgptClientId,
						hostId: settings.chatgptHostId,
						email: settings.chatgptLastEmail || undefined,
					},
				},
				controller.signal,
			);
			// Cancelled after the browser finished: save nothing.
			if (controller.signal.aborted) return;
			settings.chatgptSession = session;
			settings.chatgptClientId = session.clientId;
			if (session.email) settings.chatgptLastEmail = session.email;
			await this.plugin.saveSettings();
			// A failed model list does not undo the sign-in.
			await this.refreshPlanModels();
			if (!settings.chatgptPlanNoticeSeen) {
				settings.chatgptPlanNoticeSeen = true;
				await this.plugin.saveSettings();
				new ChatgptPlanNoticeModal(this.app).open();
			}
		} catch (error) {
			if (!controller.signal.aborted) new Notice(getErrorMessage(error));
		} finally {
			if (this.signInController === controller) this.signInController = null;
			this.display();
		}
	}

	// Loads the plan's models; on failure keeps the old list and shows a Notice.
	private async refreshPlanModels(): Promise<void> {
		try {
			this.plugin.settings.chatgptPlanModels = await fetchPlanModels(
				this.plugin.chatgptKeeper,
				this.plugin.chatgptFetch,
			);
			await this.plugin.saveSettings();
		} catch (error) {
			new Notice(getErrorMessage(error));
		}
	}

	// Clears the tokens at once; revocation is best effort in the background.
	// The issued client id and the host id are kept for the next sign-in.
	private async signOutOfChatgpt(): Promise<void> {
		const { settings } = this.plugin;
		const session = settings.chatgptSession;
		settings.chatgptSession = null;
		await this.plugin.saveSettings();
		this.display();
		if (session) await revoke(this.plugin.chatgptFetch, session);
	}

	// The custom OpenAI-compatible provider: a switch, and when on its
	// connection fields. Edits save at once and refresh the model picker.
	private renderCustomProvider(containerEl: HTMLElement): void {
		const { settings } = this.plugin;
		const save = async () => {
			await this.plugin.saveSettings();
			this.refreshModelDropdown();
		};

		new Setting(containerEl).setName("Custom provider").setHeading();
		new Setting(containerEl)
			.setName("Use a custom provider")
			.setDesc(
				"Connect any OpenAI-compatible server, such as Ollama, LM Studio or OpenRouter.",
			)
			.addToggle((toggle) =>
				toggle
					.setValue(settings.customProviderEnabled)
					.onChange(async (value) => {
						settings.customProviderEnabled = value;
						await this.plugin.saveSettings();
						if (value) void this.plugin.refreshModelLists({ force: false, only: "custom" });
						this.display();
					}),
			);
		if (!settings.customProviderEnabled) return;

		const baseUrlSetting = new Setting(containerEl).setName("Base URL");
		const baseUrlDesc =
			"The server's OpenAI-compatible address, usually ending in /v1.";
		const showBaseUrlDesc = (value: string) => {
			const bad = value.trim() !== "" && !/^https?:\/\//i.test(value.trim());
			baseUrlSetting.setDesc(
				bad ? "The base URL must start with http:// or https://." : baseUrlDesc,
			);
			baseUrlSetting.descEl.toggleClass("mod-warning", bad);
			return !bad;
		};
		showBaseUrlDesc(settings.customBaseUrl);
		baseUrlSetting.addText((text) =>
			text
				.setPlaceholder("http://localhost:11434/v1")
				.setValue(settings.customBaseUrl)
				.onChange(async (value) => {
					if (!showBaseUrlDesc(value)) return;
					settings.customBaseUrl = normalizeBaseUrl(value);
					await save();
				}),
		);
		// Read the server's models once the user leaves the field, not per keystroke.
		baseUrlSetting.controlEl.querySelector("input")?.addEventListener("change", () => {
			void this.plugin.refreshModelLists({ force: true, only: "custom" });
		});

		this.customModelHost = containerEl.createDiv();
		this.renderCustomModelField(this.customModelHost);

		this.renderApiKeyField(containerEl, {
			provider: "custom",
			settingKey: "customApiKey",
			name: "API key",
			desc: "Leave empty if the server needs no key",
		});

		new Setting(containerEl)
			.setName("Context window")
			.setDesc(
				"Tokens the model accepts at once. Ollama defaults to a small window unless you raise it on the server.",
			)
			.addText((text) => {
				text.setPlaceholder("32768").setValue(String(settings.customContextWindow));
				bindContextWindowInput(text.inputEl, {
					current: () => settings.customContextWindow,
					save: async (window) => {
						settings.customContextWindow = window;
						await save();
					},
					notify: (message) => new Notice(message),
				});
				text.inputEl.type = "number";
				text.inputEl.min = String(INPUT_LIMIT_RANGE.min);
			});

		new Setting(containerEl)
			.setName("Model can see images")
			.setDesc("Turn on only if the model accepts image input.")
			.addToggle((toggle) =>
				toggle
					.setValue(settings.customSupportsImages)
					.onChange(async (value) => {
						settings.customSupportsImages = value;
						await this.plugin.saveSettings();
					}),
			);
	}

	/** Re-renders the custom Model field after its list changes; a no-op when the field is not shown. */
	refreshCustomModelField(): void {
		if (this.customModelHost?.isConnected) this.renderCustomModelField(this.customModelHost);
	}

	// The custom Model field: a dropdown of the server's listed ids plus
	// "Other…" (which shows the text field) when a list is loaded for the
	// current base URL; otherwise the text field alone.
	private renderCustomModelField(host: HTMLElement): void {
		const { settings } = this.plugin;
		host.empty();
		const ids = (customListFor(settings)?.models ?? []).map((m) => m.id);
		const setting = new Setting(host)
			.setName("Model")
			.setDesc("The model name the server expects.");
		let textEl: HTMLInputElement | null = null;
		setting.addText((text) => {
			textEl = text.inputEl;
			text.setPlaceholder("qwen3:32b")
				.setValue(settings.customModel)
				.onChange(async (value) => {
					settings.customModel = value.trim();
					await this.plugin.saveSettings();
					this.refreshModelDropdown();
				});
		});
		if (ids.length === 0) return;
		const OTHER = "__other__";
		const listed = ids.includes(settings.customModel);
		const textInput = textEl as HTMLInputElement | null;
		if (listed) textInput?.hide();
		setting.addDropdown((dropdown) => {
			for (const id of ids) dropdown.addOption(id, id);
			dropdown.addOption(OTHER, "Other…");
			dropdown.setValue(listed ? settings.customModel : OTHER);
			dropdown.onChange(async (value) => {
				if (value === OTHER) {
					textInput?.show();
					textInput?.focus();
					return;
				}
				if (textInput) {
					textInput.hide();
					textInput.value = value;
				}
				settings.customModel = value;
				await this.plugin.saveSettings();
				this.refreshModelDropdown();
			});
			// Place the dropdown before the text field.
			setting.controlEl.insertBefore(dropdown.selectEl, setting.controlEl.firstChild);
		});
	}

	display(): void {
		const { containerEl } = this;

		containerEl.empty();

		// --- General Settings ---

		new Setting(containerEl)
			.setName("Default model")
			.setDesc(
				"Select the language model to use. Ensure you have the corresponding API key set.",
			)
			.addDropdown((dropdown) => {
				this.modelDropdown = dropdown;
				this.refreshModelDropdown();

				dropdown
					.onChange(async (value) => {
						this.plugin.settings.selectedModel = value;
						await this.plugin.saveSettings();
						new Notice(`Default model set to: ${value}`);
						// Re-render so the token-limit fields below reflect
						// the newly selected model's override/default.
						this.display();
					});
			});

		new Setting(containerEl)
			.setName("Refresh models")
			.setDesc("Read the model lists from the providers whose keys are set.")
			.addButton((button) =>
				button.setButtonText("Refresh models").onClick(async () => {
					if (!hasCatalogKey(this.plugin.settings)) {
						new Notice("Add an API key to load models.");
						return;
					}
					button.setDisabled(true);
					try {
						await this.plugin.refreshModelLists({ force: true });
						this.display();
					} finally {
						button.setDisabled(false);
					}
				}),
			);

		this.modelKeyWarningEl = containerEl.createEl("p", {
			cls: "setting-item-description mod-warning",
		});
		this.updateModelKeyWarning();

		const selectedModelDefaults = modelDefaultsFor(
			this.plugin.settings,
			this.plugin.getSelectedModel(),
		);
		this.renderTokenLimitField(containerEl, {
			key: "input",
			name: "Max input tokens",
			range: INPUT_LIMIT_RANGE,
			defaultValue: selectedModelDefaults.input,
		});
		this.renderTokenLimitField(containerEl, {
			key: "output",
			name: "Max output tokens",
			range: OUTPUT_LIMIT_RANGE,
			defaultValue: selectedModelDefaults.output,
		});

		new Setting(containerEl)
			.setName("Send vault instructions")
			.setDesc(
				"On new conversations, include HYDRATE.md from the vault root in the agent's instructions.",
			)
			.addToggle((toggle) =>
				toggle
					.setValue(this.plugin.settings.enableVaultInstructions)
					.onChange(async (value) => {
						this.plugin.settings.enableVaultInstructions = value;
						await this.plugin.saveSettings();
					}),
			);

		new Setting(containerEl)
			.setName("Enable memories")
			.setDesc(
				"When on, the agent recalls saved memories and can save new ones. When off: no new memories are saved, none are injected — existing memory files are kept. Delete memory files manually in hydrate-chats/memories/.",
			)
			.addToggle((toggle) =>
				toggle
					.setValue(this.plugin.settings.enableMemories)
					.onChange(async (value) => {
						this.plugin.settings.enableMemories = value;
						await this.plugin.saveSettings();
					}),
			);

		new Setting(containerEl)
			.setName("Attached files folder")
			.setDesc("Vault folder for files dropped into chat. Created if missing.")
			.addText((text) =>
				text
					.setPlaceholder("hydrate-chats/files")
					.setValue(this.plugin.settings.attachmentsFolder)
					.onChange(async (value) => {
						this.plugin.settings.attachmentsFolder = resolveAttachmentsFolder(value);
						await this.plugin.saveSettings();
					}),
			);

		new Setting(containerEl)
			.setName("Stream responses")
			.setDesc(
				"Show the agent's reply as it is generated instead of waiting for the full response.",
			)
			.addToggle((toggle) =>
				toggle
					.setValue(this.plugin.settings.enableStreaming)
					.onChange(async (value) => {
						this.plugin.settings.enableStreaming = value;
						await this.plugin.saveSettings();
					}),
			);

		// --- API keys ---
		new Setting(containerEl).setName("API keys").setHeading();

		const apiKeysDesc = containerEl.createEl("p", {
			text: "Keys are saved in this vault's plugin data and sent only to the provider you pick. They are never sent to Hydrate.",
			cls: "setting-item-description",
		});
		apiKeysDesc.addClass("hydrate-api-keys-desc");

		this.renderOpenaiSource(containerEl);
		this.renderApiKeyField(containerEl, {
			provider: "anthropic",
			settingKey: "anthropicApiKey",
			name: "Anthropic key",
			desc: "Required for Claude models.",
		});
		this.renderApiKeyField(containerEl, {
			provider: "google",
			settingKey: "googleApiKey",
			name: "Google key",
			desc: "Required for Gemini models.",
		});
		this.renderCustomProvider(containerEl);
		// --- End API keys ---

		// --- Format & context registry section ---
		const formatRegistrySection = containerEl.createDiv(
			"hydrate-settings-section",
		);
		const formatHeadingEl = formatRegistrySection.createDiv({
			cls: "hydrate-settings-heading",
		});
		new Setting(formatHeadingEl)
			.setName("Format & context registry")
			.setHeading();
		const formatAddButtonContainer = formatHeadingEl.createDiv({
			cls: "hydrate-heading-actions",
		}); // Container for button

		// Add New Entry Button (aligned with heading)
		new ButtonComponent(formatAddButtonContainer)
			.setButtonText("Add new entry")
			.setCta()
			.onClick(() => {
				const modal = new RegistryEditModal(
					this.app,
					this.plugin,
					null, // Creating a new entry
					(newEntry) => {
						// Add the new entry to settings
						this.plugin.settings.registryEntries = [
							...this.plugin.getRegistryEntries(), // Use getter to ensure array exists
							newEntry,
						];
						void this.plugin.saveSettings();
						this.renderFormatRegistryList(formatRegistryListEl); // Use specific renderer
						new Notice(
							`Added format entry: ${
								newEntry.description || newEntry.id
							}`,
						);
					},
				);
				modal.open();
			});

		formatRegistrySection.createEl("p", {
			text: "Manage reusable templates and context snippets.",
			cls: "setting-item-description", // Use Obsidian's class
		});

		const formatRegistryListEl = formatRegistrySection.createDiv(
			"hydrate-registry-list",
		); // Container for the list items

		this.renderFormatRegistryList(formatRegistryListEl); // Call helper to render the list items

		// --- Rules Registry Section ---
		const rulesRegistrySection = containerEl.createDiv(
			"hydrate-settings-section",
		);
		const rulesHeadingEl = rulesRegistrySection.createDiv({
			cls: "hydrate-settings-heading",
		});
		new Setting(rulesHeadingEl).setName("Rules registry").setHeading();
		const rulesAddButtonContainer = rulesHeadingEl.createDiv({
			cls: "hydrate-heading-actions",
		});
		new ButtonComponent(rulesAddButtonContainer)
			.setButtonText("Add new rule")
			.setCta()
			.onClick(() => {
				const modal = new RuleEditModal( // Use new modal
					this.app,
					this.plugin,
					null, // Creating a new rule
					(newRule) => {
						// Add the new rule to settings
						this.plugin.settings.rulesRegistryEntries = [
							...this.plugin.getRulesRegistryEntries(), // Use rules getter
							newRule,
						];
						void this.plugin.saveSettings();
						this.renderRulesRegistryList(rulesRegistryListEl); // Re-render the rules list
						new Notice(
							`Added rule: ${newRule.description || newRule.id}`,
						);
					},
				);
				modal.open();
			});
		rulesRegistrySection.createEl("p", {
			text: "Manage rules applied to agent context based on `hydrate-rule` tags in file frontmatter.",
			cls: "setting-item-description",
		});
		const rulesRegistryListEl = rulesRegistrySection.createDiv(
			"hydrate-registry-list",
		);
		this.renderRulesRegistryList(rulesRegistryListEl); // Call rules list renderer

		// --- MCP Servers Section ---
		const mcpServersSection = containerEl.createDiv(
			"hydrate-settings-section",
		);
		const mcpHeadingEl = mcpServersSection.createDiv({
			cls: "hydrate-settings-heading",
		});
		new Setting(mcpHeadingEl).setName("Servers").setHeading();
		const mcpAddButtonContainer = mcpHeadingEl.createDiv({
			cls: "hydrate-heading-actions",
		});
		new ButtonComponent(mcpAddButtonContainer)
			.setButtonText("Configure")
			.setCta()
			.onClick(() => {
				const modal = new MCPServersConfigModal(
					this.app,
					this.plugin.settings.mcpServers || [],
					(newServers) => {
						void (async () => {
							// Save to settings
							this.plugin.settings.mcpServers = newServers;
							await this.plugin.saveSettings();

							// Update MCP Server Manager
							if (this.plugin.mcpManager) {
								// Remove all existing servers
								const existingIds =
									this.plugin.mcpManager.getServerIds();
								for (const id of existingIds) {
									try {
										await this.plugin.mcpManager.removeServer(
											id,
										);
									} catch (error) {
										devLog.warn(
											`Failed to remove server ${id}:`,
											error,
										);
									}
								}

								// Add new servers
								for (const config of newServers) {
									try {
										await this.plugin.mcpManager.addServer(
											config.id,
											config,
										);
									} catch (error) {
										devLog.error(
											`Failed to add server ${config.id}:`,
											error,
										);
									}
								}
							}

							this.display();
							new Notice(
								`Configured ${newServers.length} MCP server${
									newServers.length === 1 ? "" : "s"
								}`,
							);
						})();
					},
				);
				modal.open();
			});

		mcpServersSection.createEl("p", {
			text: "Configure servers to extend the agent's tools.",
			cls: "setting-item-description",
		});

		const mcpServersListEl = mcpServersSection.createDiv(
			"hydrate-registry-list",
		);
		this.mcpServersContainer = mcpServersListEl;
		this.renderMCPServersList(mcpServersListEl);
		this.setupStatusListeners();

		// --- MCP PATH Configuration ---
		new Setting(containerEl)
			.setName("Custom path")
			.setDesc(
				"Comma-separated paths to add to path. Needed if Obsidian can't find executables.",
			)
			.addText((text) =>
				text
					.setPlaceholder("/usr/local/bin,/opt/homebrew/bin")
					.setValue(this.plugin.settings.mcpCustomPaths)
					.onChange(async (value) => {
						this.plugin.settings.mcpCustomPaths = value.trim();
						this.plugin.mcpManager?.setCustomPaths(parseCustomPaths(value));
						await this.plugin.saveSettings();
					}),
			);

		// --- Embeddings Section ---
		new Setting(containerEl).setName("Embeddings").setHeading();

		// Add helpful notice for new users
		if (!this.plugin.settings.enableRemoteEmbeddings) {
			const noticeEl = containerEl.createDiv({
				cls: "hydrate-embeddings-notice",
			});
			noticeEl.createEl("p", {
				text: "💡 Enable embeddings for context search. Requires an API key.",
				cls: "hydrate-embeddings-help",
			});
		}

		new Setting(containerEl)
			.setName("Enable embedding")
			.setDesc(
				"Use an API endpoint to generate embeddings. Requires configuration below.",
			)
			.addToggle((toggle) =>
				toggle
					.setValue(this.plugin.settings.enableRemoteEmbeddings)
					.onChange(async (value) => {
						this.plugin.settings.enableRemoteEmbeddings = value;
						await this.plugin.saveSettings();

						// Initialize vector system when embeddings are first enabled
						if (value) {
							try {
								await this.plugin.initializeVectorSystemIfNeeded();
								if (
									this.plugin.settings.remoteEmbeddingUrl &&
									this.plugin.settings.remoteEmbeddingApiKey
								) {
									new Notice(
										"Vector system initialized. You can now index your vault.",
									);
								}
							} catch (error) {
								devLog.error(
									"Failed to initialize vector system:",
									error,
								);
								new Notice(
									"Failed to initialize vector system. Check console for details.",
								);
							}
						}

						this.display();
					}),
			);

		if (this.plugin.settings.enableRemoteEmbeddings) {
			new Setting(containerEl)
				.setName("Embedding URL")
				.setDesc(
					"Full URL of the OpenAI-compatible embedding API endpoint",
				)
				.addText((text) =>
					text
						.setPlaceholder(
							"E.g., https://api.openai.com/v1/embeddings",
						)
						.setValue(this.plugin.settings.remoteEmbeddingUrl)
						.onChange(async (value) => {
							this.plugin.settings.remoteEmbeddingUrl =
								value.trim();
							await this.plugin.saveSettings();
						}),
				);

			new Setting(containerEl)
				.setName("Embedding API key")
				.setDesc(
					"Your API key for the embedding service. Will be sent with requests. Ensure you trust the endpoint.",
				)
				.addText((text) => {
					text.setPlaceholder("Enter API key (e.g., sk-...)")
						.setValue(this.plugin.settings.remoteEmbeddingApiKey)
						.onChange(async (value: string) => {
							this.plugin.settings.remoteEmbeddingApiKey =
								value.trim();
							await this.plugin.saveSettings();
						});

					text.inputEl.type = "password";
				});

			new Setting(containerEl)
				.setName("Embedding model name")
				.setDesc("Model name to use")
				.addText((text) =>
					text
						.setPlaceholder("Name")
						.setValue(this.plugin.settings.remoteEmbeddingModelName)
						.onChange(async (value) => {
							this.plugin.settings.remoteEmbeddingModelName =
								value.trim();
							await this.plugin.saveSettings();
						}),
				);

			new Setting(containerEl)
				.setName("Indexed file extensions")
				.setDesc(
					"Comma-separated list of file extensions to index (e.g., md,txt,js). Leave empty to index no files. Changes require re-indexing.",
				)
				.addText((text) =>
					text
						.setPlaceholder("Ext")
						.setValue(this.plugin.settings.indexFileExtensions)
						.onChange(async (value) => {
							this.plugin.settings.indexFileExtensions = value
								.split(",")
								.map((ext) => ext.trim().toLowerCase())
								.filter((ext) => ext.length > 0)
								.join(",");
							await this.plugin.saveSettings();
						}),
				);

			const indexingDesc = createFragment();
			indexingDesc.append(
				"Scan the entire vault and generate embeddings for specified file types using the configured remote endpoint.",
				indexingDesc.createEl("br"),
				indexingDesc.createEl("strong", { text: "Warning:" }),
				" This may take a long time and may incur costs.",
			);

			new Setting(containerEl)
				.setName("Re-index entire vault")
				.setDesc(indexingDesc)
				.addButton((button) => {
					this.startIndexingButton = button
						.setButtonText("Start full vault indexing")
						.setCta()
						.onClick(async () => {
							if (this.plugin.isIndexing) {
								new Notice("Indexing is already in progress.");
								return;
							}
							if (this.startIndexingButton) {
								this.startIndexingButton.setDisabled(true);
								this.startIndexingButton.setButtonText(
									"Indexing...",
								);
							}
							try {
								await this.plugin.triggerInitialIndexing();
							} catch (error) {
								devLog.error(
									"Initial indexing trigger failed:",
									error,
								);
								new Notice(
									"Failed to start indexing. Check console.",
								);
							} finally {
								if (this.startIndexingButton) {
									this.startIndexingButton.setDisabled(false);
									this.startIndexingButton.setButtonText(
										"Start full vault indexing",
									);
								}
							}
						});
					if (this.plugin.isIndexing) {
						button.setDisabled(true);
						button.setButtonText("Indexing...");
					}
				})
				.addButton((button) => {
					button
						.setButtonText("Rebuild index")
						.setWarning()
						.setTooltip(
							"Clear corrupted index and rebuild from scratch",
						)
						.onClick(async () => {
							if (this.plugin.isIndexing) {
								new Notice("Indexing is already in progress.");
								return;
							}

							// Confirm before rebuilding
							const confirmed = await new Promise<boolean>(
								(resolve) => {
									const modal = new (class extends Modal {
										constructor(app: App) {
											super(app);
										}

										onOpen() {
											const { contentEl } = this;
											new Setting(contentEl)
												.setName("Rebuild vector index")
												.setHeading();
											contentEl.createEl("p", {
												text: "This will completely delete the existing index and rebuild it from scratch. This is useful if you're experiencing search errors due to corrupted index data.",
											});
											contentEl.createEl("p", {
												text: "This operation cannot be undone and may take several minutes to complete.",
											});

											const buttonContainer =
												contentEl.createDiv({
													cls: "hydrate-modal-button-container",
												});
											buttonContainer.createEl("button", {
												text: "Cancel",
												cls: "mod-cancel",
											}).onclick = () => {
												resolve(false);
												this.close();
											};

											new ButtonComponent(buttonContainer)
												.setButtonText("Rebuild index")
												.setCta()
												.setWarning()
												.onClick(() => {
													resolve(true);
													this.close();
												});
										}

										onClose() {
											const { contentEl } = this;
											contentEl.empty();
										}
									})(this.app);
									modal.open();
								},
							);

							if (!confirmed) return;

							if (this.startIndexingButton) {
								this.startIndexingButton.setDisabled(true);
								this.startIndexingButton.setButtonText(
									"Rebuilding...",
								);
							}
							button.setDisabled(true);
							button.setButtonText("Rebuilding...");

							try {
								await this.plugin.triggerInitialIndexing(true); // Force rebuild
								new Notice("Index rebuilt successfully!");
							} catch (error) {
								devLog.error("Index rebuild failed:", error);
								new Notice(
									"Failed to rebuild index. Check console for details.",
								);
							} finally {
								if (this.startIndexingButton) {
									this.startIndexingButton.setDisabled(false);
									this.startIndexingButton.setButtonText(
										"Start full vault indexing",
									);
								}
								button.setDisabled(false);
								button.setButtonText("Rebuild index");
							}
						});
					if (this.plugin.isIndexing) {
						button.setDisabled(true);
						button.setButtonText("Rebuilding...");
					}
				});
		}

		// --- Inject CSS --- <<< CALL INJECTOR FUNCTION
		// Settings styles are now compiled into styles.css
	}

	// --- Helper to Render the Format Registry List ---
	renderFormatRegistryList(containerEl: HTMLElement) {
		containerEl.empty(); // Clear previous list

		const entries = this.plugin.getRegistryEntries(); // Use getter

		if (entries.length === 0) {
			containerEl.createEl("p", {
				text: "No entries defined. Click 'add new entry' to create one.",
				cls: "hydrate-empty-list-message", // Custom class for styling
			});
			return;
		}

		// Sort alphabetically by description for consistent order
		entries.sort((a, b) =>
			(a.description || a.id).localeCompare(b.description || b.id),
		);

		entries.forEach((entry) => {
			new Setting(containerEl)
				.setName(entry.description || `(ID: ${entry.id})`) // Show ID if no description
				.setDesc(
					`Trigger: ${entry.slashCommandTrigger || "None"} | Type: ${
						entry.contentType
					} | v${entry.version}`,
				)
				.setClass("hydrate-registry-item") // Custom class for item styling

				// Edit Button
				.addButton((button) =>
					button
						.setIcon("pencil") // Use Obsidian's pencil icon
						.setTooltip("Edit format entry") // Updated tooltip
						.onClick(() => {
							const modal = new RegistryEditModal(
								this.app,
								this.plugin,
								entry, // Pass the existing entry (modal constructor makes a copy)
								(updatedEntry) => {
									// Update the entry in the settings array
									this.plugin.settings.registryEntries =
										this.plugin
											.getRegistryEntries()
											.map((e) =>
												e.id === updatedEntry.id
													? updatedEntry
													: e,
											);
									void this.plugin.saveSettings();
									this.renderFormatRegistryList(containerEl); // Use specific renderer
									new Notice(
										`Updated format entry: ${
											updatedEntry.description ||
											updatedEntry.id
										}`,
									);
								},
							);
							modal.open();
						}),
				)
				// Delete Button
				.addButton((button) =>
					button
						.setIcon("trash") // Use Obsidian's trash icon
						.setTooltip("Delete format entry") // Updated tooltip
						.setWarning() // Use Obsidian's warning style for delete
						.onClick(() => {
							new ConfirmationModal(
								this.app,
								`Are you sure you want to delete "${
									entry.description || entry.id
								}"?`,
								() => {
									void (async () => {
										this.plugin.settings.registryEntries =
											this.plugin
												.getRegistryEntries()
												.filter(
													(e) => e.id !== entry.id,
												); // Filter out the entry
										await this.plugin.saveSettings();
										this.renderFormatRegistryList(
											containerEl,
										); // Use specific renderer
										new Notice(
											`Deleted format entry: ${
												entry.description || entry.id
											}`,
										);
									})();
								},
								undefined,
								"Delete",
								"Cancel",
							).open();
						}),
				);
		});
	}

	// --- Helper to Render the Rules Registry List ---
	renderRulesRegistryList(containerEl: HTMLElement) {
		containerEl.empty(); // Clear previous list

		const rules = this.plugin.getRulesRegistryEntries(); // Use rules getter

		if (rules.length === 0) {
			containerEl.createEl("p", {
				text: "No rules defined. Click 'add new rule' to create one.",
				cls: "hydrate-empty-list-message",
			});
			return;
		}

		// Sort alphabetically by description or ID for consistent order
		rules.sort((a, b) =>
			(a.description || a.id).localeCompare(b.description || b.id),
		);

		rules.forEach((rule) => {
			new Setting(containerEl)
				.setName(rule.description || `(ID: ${rule.id})`) // Show ID if no description
				.setDesc(`Tag: ${rule.id} | v${rule.version}`)
				.setClass("hydrate-registry-item") // Reuse existing class

				// Edit Button
				.addButton((button) =>
					button
						.setIcon("pencil")
						.setTooltip("Edit rule")
						.onClick(() => {
							const modal = new RuleEditModal(
								this.app,
								this.plugin,
								rule, // Pass the existing rule
								(updatedRule) => {
									// Update the rule in the settings array
									this.plugin.settings.rulesRegistryEntries =
										this.plugin
											.getRulesRegistryEntries()
											.map((r) =>
												r.id === updatedRule.id
													? updatedRule
													: r,
											);
									void this.plugin.saveSettings();
									this.renderRulesRegistryList(containerEl); // Re-render this list
									new Notice(
										`Updated rule: ${
											updatedRule.description ||
											updatedRule.id
										}`,
									);
								},
							);
							modal.open();
						}),
				)
				// Delete Button
				.addButton((button) =>
					button
						.setIcon("trash")
						.setTooltip("Delete rule")
						.setWarning()
						.onClick(() => {
							new ConfirmationModal(
								this.app,
								`Are you sure you want to delete the rule "${
									rule.description || rule.id
								}"?`,
								() => {
									void (async () => {
										this.plugin.settings.rulesRegistryEntries =
											this.plugin
												.getRulesRegistryEntries()
												.filter(
													(r) => r.id !== rule.id,
												); // Filter out the rule
										await this.plugin.saveSettings();
										this.renderRulesRegistryList(
											containerEl,
										); // Re-render this list
										new Notice(
											`Deleted rule: ${
												rule.description || rule.id
											}`,
										);
									})();
								},
								undefined,
								"Delete",
								"Cancel",
							).open();
						}),
				);
		});
	}

	// --- Helper to Render the MCP Servers List ---
	renderMCPServersList(containerEl: HTMLElement) {
		containerEl.empty();
		const servers = this.plugin.settings.mcpServers || [];

		if (servers.length === 0) {
			containerEl.createEl("p", {
				text: "No servers configured. Add a server to extend capabilities.",
				cls: "hydrate-empty-list-message",
			});
			return;
		}

		servers.forEach((server, index) => {
			const serverRow = containerEl.createDiv("hydrate-mcp-server-row");

			// Server Info
			const serverInfo = serverRow.createDiv("hydrate-mcp-server-info");
			const serverTitle = serverInfo.createDiv({
				cls: "hydrate-mcp-server-title",
			});
			serverTitle.createEl("strong", { text: server.name || server.id });

			// Health Indicator
			const healthIndicator = serverTitle.createSpan({
				cls: "hydrate-mcp-health",
			});
			const healthStatus = this.getServerHealthStatus(server);
			healthIndicator.textContent = healthStatus.indicator;
			healthIndicator.title = healthStatus.tooltip;
			healthIndicator.className = `hydrate-mcp-health ${healthStatus.class}`;

			// Optional: Show basic transport type only
			if (server.transport?.type === "sse" || server.command) {
				const serverDetails = serverInfo.createDiv({
					cls: "hydrate-mcp-server-details",
				});
				const transportType =
					server.transport?.type === "sse" ? "SSE" : "STDIO";
				serverDetails.createSpan({ text: transportType });
			}

			// Server Controls
			const serverControls = serverRow.createDiv(
				"hydrate-mcp-server-controls",
			);

			// Enable/Disable Toggle
			const toggleContainer =
				serverControls.createDiv("hydrate-mcp-toggle");
			const toggle = toggleContainer.createEl("input", {
				type: "checkbox",
				cls: "hydrate-mcp-checkbox",
			});
			toggle.checked = server.enabled !== false;
			toggle.onchange = async () => {
				// Prevent double-clicks during operation
				if (toggle.disabled) return;

				const originalChecked = !toggle.checked;
				server.enabled = toggle.checked;
				await this.plugin.saveSettings();

				// Disable toggle during operation
				toggle.disabled = true;
				const label = toggleContainer.querySelector("label");
				if (label)
					label.textContent = toggle.checked
						? "Starting..."
						: "Stopping...";

				try {
					// Update the server configuration in the MCP manager
					if (
						this.plugin.mcpManager &&
						this.plugin.mcpManager.hasServer(server.id)
					) {
						await this.plugin.mcpManager.updateServerConfig(
							server.id,
							{
								enabled: server.enabled,
							},
						);
					}

					// Start or stop server based on new state
					if (this.plugin.mcpManager) {
						if (toggle.checked) {
							await this.plugin.mcpManager.startServer(server.id);
						} else {
							await this.plugin.mcpManager.stopServer(server.id);
						}
					}
				} catch (error) {
					devLog.error(
						`Failed to ${
							toggle.checked ? "start" : "stop"
						} server ${server.id}:`,
						error,
					);
					// Revert the toggle state on error
					toggle.checked = originalChecked;
					server.enabled = originalChecked;
					await this.plugin.saveSettings();

					// Update the server config in manager to match reverted state
					if (
						this.plugin.mcpManager &&
						this.plugin.mcpManager.hasServer(server.id)
					) {
						await this.plugin.mcpManager.updateServerConfig(
							server.id,
							{
								enabled: server.enabled,
							},
						);
					}
				} finally {
					// Re-enable toggle
					toggle.disabled = false;
					// Don't immediately re-render - let event listeners handle UI updates
				}
			};
			toggleContainer.createEl("label", {
				text: toggle.checked ? "Enabled" : "Disabled",
				cls: toggle.checked
					? "hydrate-mcp-enabled"
					: "hydrate-mcp-disabled",
			});

			// Action Buttons
			const actionButtons = serverControls.createDiv(
				"hydrate-mcp-actions",
			);

			// Settings Button
			const settingsButton = actionButtons.createEl("button", {
				text: "Settings",
				cls: "hydrate-mcp-action-btn",
			});
			settingsButton.onclick = () => {
				new MCPServerSettingsModal(this.app, server, (updatedServer) =>
					this.updateServerSettings(index, updatedServer),
				).open();
			};

			// Test Button
			const testButton = actionButtons.createEl("button", {
				text: "Test",
				cls: "hydrate-mcp-action-btn",
			});
			testButton.onclick = () => this.testServerConnection(server);
		});
	}

	private addOrUpdateServer(config: MCPServerConfig, index?: number) {
		const servers = [...(this.plugin.settings.mcpServers || [])];

		if (index !== undefined) {
			// Update existing server
			servers[index] = config;
		} else {
			// Add new server - check for duplicates
			const existingIndex = servers.findIndex((s) => s.id === config.id);
			if (existingIndex !== -1) {
				// Update existing instead of creating duplicate
				servers[existingIndex] = config;
			} else {
				servers.push(config);
			}
		}

		this.plugin.settings.mcpServers = servers;
		void this.plugin.saveSettings();

		// Refresh the display
		this.display();

		// Start the server if enabled
		if (config.enabled && this.plugin.mcpManager) {
			void this.plugin.mcpManager.startServer(config.id);
		}
	}

	private async testServerConnection(server: MCPServerConfig) {
		if (!this.plugin.mcpManager) {
			new Notice("Manager not available.");
			return;
		}

		try {
			new Notice("Testing server connection...");
			const result =
				await this.plugin.mcpManager.testServerConnection(server);

			if (result.success) {
				new Notice(
					`✅ ${server.name}: Connected successfully! found ${
						result.toolCount || 0
					} tools.`,
				);
			} else {
				new Notice(
					`❌ ${server.name}: Connection failed - ${result.error}`,
				);
			}
		} catch (error) {
			new Notice(
				`❌ ${server.name}: Test failed - ${getErrorMessage(error)}`,
			);
		}
	}

	private deleteServer(index: number) {
		const servers = [...(this.plugin.settings.mcpServers || [])];
		const server = servers[index];

		// Stop server if running
		if (this.plugin.mcpManager) {
			void this.plugin.mcpManager.stopServer(server.id);
		}

		servers.splice(index, 1);
		this.plugin.settings.mcpServers = servers;
		void this.plugin.saveSettings();
		this.display();

		new Notice(`Removed server: ${server.name || server.id}`);
	}

	private getMCPServerStatusText(server: MCPServerConfig): string {
		if (!server.enabled) return "Disabled";

		// Try to get actual status from MCP manager
		if (this.plugin.mcpManager) {
			const status = this.plugin.mcpManager.getServerStatus(server.id);
			if (status) {
				switch (status) {
					case MCPServerStatus.RUNNING:
						return "Running";
					case MCPServerStatus.STARTING:
						return "Starting";
					case MCPServerStatus.STOPPING:
						return "Stopping";
					case MCPServerStatus.CRASHED:
						return "Crashed";
					case MCPServerStatus.FAILED:
						return "Failed";
					case MCPServerStatus.RESTARTING:
						return "Restarting";
					default:
						return "Stopped";
				}
			}
		}

		return "Unknown";
	}

	private getMCPServerStatusClass(server: MCPServerConfig): string {
		if (!server.enabled) return "mcp-status-disabled";

		if (this.plugin.mcpManager) {
			const status = this.plugin.mcpManager.getServerStatus(server.id);
			if (status) {
				switch (status) {
					case MCPServerStatus.RUNNING:
						return "mcp-status-running";
					case MCPServerStatus.STARTING:
					case MCPServerStatus.RESTARTING:
						return "mcp-status-starting";
					case MCPServerStatus.CRASHED:
					case MCPServerStatus.FAILED:
						return "mcp-status-error";
					default:
						return "mcp-status-stopped";
				}
			}
		}

		return "mcp-status-unknown";
	}

	private getServerHealthStatus(server: MCPServerConfig): {
		indicator: string;
		tooltip: string;
		class: string;
	} {
		if (!server.enabled) {
			return {
				indicator: "⚫",
				tooltip: "Server disabled",
				class: "disabled",
			};
		}

		// Check if server is running via MCP manager
		if (this.plugin.mcpManager) {
			const status = this.plugin.mcpManager.getServerStatus?.(server.id);
			switch (status) {
				case MCPServerStatus.RUNNING:
					return {
						indicator: "🟢",
						tooltip: "Server running",
						class: "healthy",
					};
				case MCPServerStatus.STARTING:
				case MCPServerStatus.RESTARTING:
					return {
						indicator: "🟡",
						tooltip: "Server starting",
						class: "starting",
					};
				case MCPServerStatus.CRASHED:
				case MCPServerStatus.FAILED:
					return {
						indicator: "🔴",
						tooltip: "Server failed",
						class: "unhealthy",
					};
				case MCPServerStatus.STOPPING:
					return {
						indicator: "🟡",
						tooltip: "Server stopping",
						class: "stopping",
					};
				default:
					return {
						indicator: "⚪",
						tooltip: "Server stopped",
						class: "stopped",
					};
			}
		}

		return {
			indicator: "🟡",
			tooltip: "Server status unknown",
			class: "unknown",
		};
	}

	private updateServerSettings(
		index: number,
		updatedServer: MCPServerConfig,
	) {
		this.plugin.settings.mcpServers[index] = updatedServer;
		void this.plugin.saveSettings();
		this.display(); // Refresh the entire display
	}
}
