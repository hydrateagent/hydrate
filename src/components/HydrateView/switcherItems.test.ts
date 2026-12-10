import { describe, expect, it } from "vitest";
import { ChatTask, type TaskState } from "./chatTask";
import type { ChatHistory } from "../../types";
import { switcherItems } from "./switcherItems";

function task(state: TaskState, createdAt: number, chatId: string | null = null): ChatTask {
	const t = new ChatTask({} as HTMLDivElement); // chatEl is unused here
	t.state = state;
	t.chatId = chatId;
	Object.defineProperty(t, "createdAt", { value: createdAt });
	return t;
}

function saved(id: string, lastModified: string): ChatHistory {
	return {
		id,
		title: id,
		turns: [],
		conversationId: null,
		attachedFiles: [],
		created: lastModified,
		lastModified,
	};
}

function label(item: ReturnType<typeof switcherItems>[number]): string {
	return item.kind === "task" ? `task:${item.task.createdAt}` : `saved:${item.chat.id}`;
}

describe("switcherItems", () => {
	it("orders needs-you tasks (creation order), other tasks (newest first), then saved chats (newest first)", () => {
		const tasks = [
			task("done", 1),
			task("needs-you", 2),
			task("working", 3),
			task("needs-you", 4),
			task("idle", 5),
		];
		const chats = [
			saved("old", "2026-01-01T00:00:00.000Z"),
			saved("new", "2026-06-01T00:00:00.000Z"),
			saved("mid", "2026-03-01T00:00:00.000Z"),
		];
		expect(switcherItems(tasks, chats).map(label)).toEqual([
			"task:2",
			"task:4",
			"task:5",
			"task:3",
			"task:1",
			"saved:new",
			"saved:mid",
			"saved:old",
		]);
	});

	it("leaves out a saved chat whose id is a live task's chatId", () => {
		const tasks = [task("done", 1, "live"), task("idle", 2)];
		const chats = [
			saved("live", "2026-06-01T00:00:00.000Z"),
			saved("other", "2026-01-01T00:00:00.000Z"),
		];
		expect(switcherItems(tasks, chats).map(label)).toEqual([
			"task:2",
			"task:1",
			"saved:other",
		]);
	});

	it("keeps registry order for tasks created in the same millisecond (later is newer)", () => {
		const tasks = [task("done", 7), task("stopped", 7), task("error", 7)];
		const items = switcherItems(tasks, []);
		expect(items.map((i) => (i.kind === "task" ? i.task.state : ""))).toEqual([
			"error",
			"stopped",
			"done",
		]);
	});

	it("does not mutate its inputs", () => {
		const tasks = [task("done", 1), task("needs-you", 2)];
		const chats = [
			saved("a", "2026-01-01T00:00:00.000Z"),
			saved("b", "2026-06-01T00:00:00.000Z"),
		];
		switcherItems(tasks, chats);
		expect(tasks.map((t) => t.createdAt)).toEqual([1, 2]);
		expect(chats.map((c) => c.id)).toEqual(["a", "b"]);
	});
});
