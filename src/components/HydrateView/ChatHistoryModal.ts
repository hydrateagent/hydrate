import { App, FuzzySuggestModal, FuzzyMatch } from "obsidian";
import { ChatHistory } from "../../types";
import { HydrateView } from "./hydrateView";
import { devLog } from "../../utils/logger";
import { ConfirmationModal } from "../../utils/ConfirmationModal";
import { switcherItems, type SwitcherItem } from "./switcherItems";
import { taskStateLabel } from "./taskBar";
import type { ChatTask } from "./chatTask";

/**
 * The task switcher: live tasks, then saved chats. Choosing a task goes to
 * it; choosing a saved chat loads it. ✕ on a task stops, saves and removes
 * it; ✕ on a saved chat deletes it after confirmation.
 */
export class ChatHistoryModal extends FuzzySuggestModal<SwitcherItem> {
	private view: HydrateView;

	constructor(app: App, view: HydrateView) {
		super(app);
		this.view = view;
		this.setPlaceholder("Search tasks and chats…");
	}

	getItems(): SwitcherItem[] {
		return switcherItems(
			this.view.tasks.list(),
			this.view.plugin.getChatHistories(),
		);
	}

	getItemText(item: SwitcherItem): string {
		if (item.kind === "task") {
			const task = item.task;
			return `${task.name} ${task.title ?? ""} ${taskStateLabel(task.state)}`;
		}
		return item.chat.title;
	}

	renderSuggestion(match: FuzzyMatch<SwitcherItem>, el: HTMLElement): void {
		const item = match.item;
		if (item.kind === "task") {
			this.renderTaskRow(item.task, el);
		} else {
			this.renderSavedRow(item.chat, el);
		}
		el.addClass("hydrate-flex-container");
	}

	onChooseItem(item: SwitcherItem): void {
		if (item.kind === "task") {
			void this.view.goToTask(item.task);
		} else {
			void this.view.loadSavedChat(item.chat);
		}
	}

	/** Recomputes the list after a row was removed (public API: the input event). */
	private refreshList(): void {
		this.inputEl.dispatchEvent(new Event("input"));
	}

	private renderTaskRow(task: ChatTask, el: HTMLElement): void {
		const content = el.createDiv({ cls: "hydrate-suggestion-content" });
		content.createDiv({ text: task.name, cls: "hydrate-suggestion-title" });
		content.createEl("small", {
			text: taskStateLabel(task.state),
			cls: "hydrate-suggestion-note",
		});

		const closeButton = el.createEl("button", {
			cls: "hydrate-chat-history-delete-button",
			text: "✕",
			attr: { title: "Stop, save and close this task" },
		});
		closeButton.addEventListener("click", (e) => {
			e.stopPropagation();
			e.preventDefault();
			void (async () => {
				try {
					await this.view.closeTask(task);
				} catch (error) {
					devLog.error("Error closing task:", error);
				}
				this.refreshList();
			})();
		});
	}

	private renderSavedRow(chat: ChatHistory, el: HTMLElement): void {
		const contentContainer = el.createDiv({
			cls: "hydrate-suggestion-content",
		});

		contentContainer.createDiv({
			text: chat.title,
			cls: "hydrate-suggestion-title",
		});

		// Metadata line with date and message count
		const lastModified = new Date(chat.lastModified).toLocaleDateString();
		const messageCount = chat.turns.length;
		const metaText = `${messageCount} message${
			messageCount !== 1 ? "s" : ""
		} • ${lastModified}`;

		contentContainer.createEl("small", {
			text: metaText,
			cls: "hydrate-suggestion-note",
		});

		// Preview of first user message (if exists)
		const firstUserTurn = chat.turns.find((turn) => turn.role === "user");
		if (firstUserTurn) {
			const preview =
				firstUserTurn.content.length > 60
					? firstUserTurn.content.substring(0, 60) + "..."
					: firstUserTurn.content;
			contentContainer.createEl("small", {
				text: preview,
				cls: "hydrate-suggestion-note hydrate-chat-preview",
			});
		}

		const deleteButton = el.createEl("button", {
			cls: "hydrate-chat-history-delete-button",
			text: "✕",
			attr: { title: "Delete this chat" },
		});

		deleteButton.addEventListener("click", (e) => {
			e.stopPropagation(); // Prevent selecting the item
			e.preventDefault();

			new ConfirmationModal(
				this.app,
				`Are you sure you want to delete "${chat.title}"?`,
				() => {
					void (async () => {
						try {
							await this.view.deleteSavedChat(chat.id);
						} catch (error) {
							devLog.error("Error deleting chat history:", error);
						}
						this.refreshList();
					})();
				},
				undefined,
				"Delete",
				"Cancel",
			).open();
		});
	}
}
