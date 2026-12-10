import type { ChatTask } from "./chatTask";
import type { ChatHistory } from "../../types";

export type SwitcherItem =
	| { kind: "task"; task: ChatTask }
	| { kind: "saved"; chat: ChatHistory };

/**
 * The switcher's rows, in order: tasks that need you (creation order), the
 * other live tasks (newest first), then saved chats (newest `lastModified`
 * first). A saved chat that a live task holds (its `chatId`) is left out:
 * the task row stands for it.
 */
export function switcherItems(
	tasks: ChatTask[],
	saved: ChatHistory[],
): SwitcherItem[] {
	// Registry order is creation order; it breaks createdAt ties.
	const indexed = tasks.map((task, index) => ({ task, index }));
	const needsYou = indexed
		.filter(({ task }) => task.state === "needs-you")
		.sort((a, b) => a.task.createdAt - b.task.createdAt || a.index - b.index);
	const others = indexed
		.filter(({ task }) => task.state !== "needs-you")
		.sort((a, b) => b.task.createdAt - a.task.createdAt || b.index - a.index);

	const liveChatIds = new Set(
		tasks.map((t) => t.chatId).filter((id): id is string => id !== null),
	);
	const chats = saved
		.filter((chat) => !liveChatIds.has(chat.id))
		.sort(
			(a, b) =>
				new Date(b.lastModified).getTime() -
				new Date(a.lastModified).getTime(),
		);

	return [
		...needsYou.map(({ task }) => ({ kind: "task" as const, task })),
		...others.map(({ task }) => ({ kind: "task" as const, task })),
		...chats.map((chat) => ({ kind: "saved" as const, chat })),
	];
}
