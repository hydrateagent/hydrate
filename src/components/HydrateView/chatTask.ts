import type { ChatTurn } from "../../types";
import type { AgentSession } from "../../agent/session";

export type TaskState =
	| "idle"
	| "working"
	| "needs-you"
	| "done"
	| "stopped"
	| "error";

let counter = 0;

function newId(): string {
	if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
		return crypto.randomUUID();
	}
	counter += 1;
	return `task-${Date.now()}-${counter}`;
}

/** Everything the pane holds per chat. */
export class ChatTask {
	readonly id: string = newId();
	readonly createdAt: number = Date.now();
	readonly chatEl: HTMLDivElement;
	turns: ChatTurn[] = [];
	chatId: string | null = null;
	conversationId: string | null = null;
	/** Chat title when loaded from history. */
	title: string | null = null;
	session: AgentSession | null = null;
	currentRun: Promise<void> | null = null;
	abortController: AbortController | null = null;
	attachedFiles: string[] = [];
	wasInitiallyAttached = false;
	sentFileContentRegistry: Set<string> = new Set();
	appliedRuleIds: Set<string> = new Set();
	loadingMessage: string | null = null;
	contextMeter: { text: string; warning: boolean } | null = null;
	state: TaskState = "idle";

	/** `chatEl` is the task's own chat container; the pane creates it. */
	constructor(chatEl: HTMLDivElement) {
		this.chatEl = chatEl;
	}

	get name(): string {
		const first = this.attachedFiles[0];
		if (first) {
			const base = first.split("/").pop() ?? first;
			return base.replace(/\.[^.]+$/, "");
		}
		return this.title ?? "New task";
	}
}
