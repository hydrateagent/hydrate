import { App, FuzzyMatch, FuzzySuggestModal } from "obsidian";
import type { ModelOption } from "../../models";

/** Type-to-filter list of the picker's models; the choice goes to onSelect. */
export class ModelSuggestModal extends FuzzySuggestModal<ModelOption> {
	constructor(
		app: App,
		private readonly options: ModelOption[],
		private readonly currentId: string,
		private readonly onSelect: (id: string) => void,
	) {
		super(app);
		this.setPlaceholder("Search models…");
	}

	getItems(): ModelOption[] {
		return this.options;
	}

	getItemText(option: ModelOption): string {
		return `${option.label} ${option.id}`;
	}

	renderSuggestion(match: FuzzyMatch<ModelOption>, el: HTMLElement): void {
		const option = match.item;
		const current = option.id === this.currentId;
		el.createDiv({
			text: current ? `${option.label} ✓` : option.label,
			cls: "hydrate-suggestion-title",
		});
		if (!option.label.startsWith(option.id)) {
			el.createEl("small", { text: option.id, cls: "hydrate-suggestion-note" });
		}
	}

	onChooseItem(option: ModelOption): void {
		this.onSelect(option.id);
	}
}
