import { App, Modal, Setting } from "obsidian";

/** Shown once, after the first successful "Continue with ChatGPT". */
export class ChatgptPlanNoticeModal extends Modal {
	constructor(app: App) {
		super(app);
	}

	onOpen(): void {
		this.titleEl.setText("You're using your ChatGPT plan");
		this.contentEl.createEl("p", {
			text: "Eligible usage in this app uses your ChatGPT plan. Manage usage in your ChatGPT settings.",
		});
		new Setting(this.contentEl).addButton((button) =>
			button
				.setButtonText("Got it")
				.setCta()
				.onClick(() => this.close()),
		);
	}

	onClose(): void {
		this.contentEl.empty();
	}
}
