import type { ChatTask, TaskState } from "./chatTask";

const STATE_LABELS: Record<TaskState, string> = {
	idle: "Idle",
	working: "Working",
	"needs-you": "Needs you",
	done: "Done",
	stopped: "Stopped",
	error: "Error",
};

/** The word shown for a task's state (bar and switcher). */
export function taskStateLabel(state: TaskState): string {
	return STATE_LABELS[state];
}

export interface TaskBarLabels {
	/** The whole bar is hidden: there is only one task, whatever its state. */
	hidden: boolean;
	/** The shown task's name. */
	name: string;
	/** The shown task's state word; null when idle. */
	state: string | null;
	/** "● N need you", "M tasks", or null (one task: no right button). */
	right: string | null;
}

/** What the task bar shows for `shown` among `tasks`. */
export function taskBarLabels(shown: ChatTask, tasks: ChatTask[]): TaskBarLabels {
	const count = tasks.length;
	const needYou = tasks.filter((t) => t.state === "needs-you").length;
	let right: string | null = null;
	if (count > 1) {
		right = needYou > 0 ? `● ${needYou} need you` : `${count} tasks`;
	}
	return {
		hidden: count <= 1,
		name: shown.name,
		state: shown.state === "idle" ? null : taskStateLabel(shown.state),
		right,
	};
}

/**
 * The one-line bar above the chat. Left: the shown task's name and state
 * (goes to the task). Right: the switcher button. Rendering only rewrites
 * three text nodes and two visibility flags.
 */
export class TaskBar {
	readonly el: HTMLDivElement;
	private readonly nameEl: HTMLSpanElement;
	private readonly stateEl: HTMLSpanElement;
	private readonly rightButton: HTMLButtonElement;

	constructor(el: HTMLDivElement, handlers: { onName: () => void; onRight: () => void }) {
		this.el = el;
		el.addClass("hydrate-task-bar");
		const nameButton = el.createEl("button", {
			cls: "hydrate-task-bar-name",
			attr: { title: "Go to this task's note" },
		});
		this.nameEl = nameButton.createSpan({ cls: "hydrate-task-bar-label" });
		this.stateEl = nameButton.createSpan({ cls: "hydrate-task-bar-state" });
		nameButton.addEventListener("click", handlers.onName);

		this.rightButton = el.createEl("button", {
			cls: "hydrate-task-bar-switch",
			attr: { title: "Switch task" },
		});
		this.rightButton.addEventListener("click", handlers.onRight);
	}

	render(shown: ChatTask, tasks: ChatTask[]): void {
		const labels = taskBarLabels(shown, tasks);
		this.el.toggleClass("hydrate-hidden", labels.hidden);
		this.nameEl.setText(labels.name);
		this.stateEl.setText(labels.state ? ` · ${labels.state}` : "");
		this.rightButton.setText(labels.right ?? "");
		this.rightButton.toggleClass("hydrate-hidden", labels.right === null);
	}
}
