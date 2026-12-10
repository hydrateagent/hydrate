import type { ChatTask, TaskState } from "./chatTask";

export class TaskRegistry {
	shownId: string | null = null;
	private tasks: ChatTask[] = [];
	private listeners = new Set<() => void>();

	add(task: ChatTask): void {
		this.tasks.push(task);
		this.emit();
	}

	remove(id: string): void {
		const idx = this.tasks.findIndex((t) => t.id === id);
		if (idx < 0) return;
		this.tasks.splice(idx, 1);
		if (this.shownId === id) {
			this.shownId = this.tasks.length
				? this.tasks[this.tasks.length - 1].id
				: null;
		}
		this.emit();
	}

	get(id: string): ChatTask | undefined {
		return this.tasks.find((t) => t.id === id);
	}

	list(): ChatTask[] {
		return [...this.tasks];
	}

	show(id: string): void {
		if (!this.get(id)) throw new Error(`Unknown task: ${id}`);
		this.shownId = id;
		this.emit();
	}

	setState(id: string, state: TaskState): void {
		const task = this.get(id);
		if (!task) throw new Error(`Unknown task: ${id}`);
		task.state = state;
		this.emit();
	}

	needingYou(): ChatTask[] {
		return this.tasks.filter((t) => t.state === "needs-you");
	}

	onChange(cb: () => void): () => void {
		this.listeners.add(cb);
		return () => {
			this.listeners.delete(cb);
		};
	}

	private emit(): void {
		for (const cb of [...this.listeners]) cb();
	}
}
