/**
 * Serialises inline reviews across tasks: only one review is open at a time, and a
 * task the user is not looking at waits until the pane admits it.
 */

interface Waiter {
	taskId: string;
	/** Admission order; undefined until the task is admitted. */
	admittedAt?: number;
	grant: (release: () => void) => void;
	cancel: () => void;
}

function abortError(): Error {
	const e = new Error("The operation was aborted");
	e.name = "AbortError";
	return e;
}

export class ReviewGate {
	private open = false;
	private seq = 0;
	private readonly waiters = new Set<Waiter>();
	private readonly listeners = new Set<() => void>();

	constructor(private readonly isShown: (taskId: string) => boolean) {}

	request(taskId: string, signal: AbortSignal): Promise<() => void> {
		if (signal.aborted) return Promise.reject(abortError());
		if (!this.open && this.isShown(taskId)) return Promise.resolve(this.take());

		return new Promise<() => void>((resolve, reject) => {
			const waiter: Waiter = {
				taskId,
				grant: (release) => {
					cleanup();
					this.waiters.delete(waiter);
					resolve(release);
					this.notify();
				},
				cancel: () => {
					cleanup();
					this.waiters.delete(waiter);
					reject(abortError());
					this.notify();
					this.pump();
				},
			};
			const onAbort = (): void => waiter.cancel();
			const cleanup = (): void => signal.removeEventListener("abort", onAbort);
			signal.addEventListener("abort", onAbort, { once: true });
			if (this.isShown(taskId) && this.open) waiter.admittedAt = this.seq++;
			this.waiters.add(waiter);
			this.notify();
		});
	}

	/** Marks a waiting task as free to review. Does nothing for a task that is not waiting. */
	admit(taskId: string): void {
		for (const w of this.waiters) {
			if (w.taskId === taskId && w.admittedAt === undefined) w.admittedAt = this.seq++;
		}
		this.pump();
	}

	isWaiting(taskId: string): boolean {
		for (const w of this.waiters) if (w.taskId === taskId) return true;
		return false;
	}

	onWaitingChange(cb: () => void): () => void {
		this.listeners.add(cb);
		return () => {
			this.listeners.delete(cb);
		};
	}

	private take(): () => void {
		this.open = true;
		let released = false;
		return () => {
			if (released) return;
			released = true;
			this.open = false;
			this.pump();
		};
	}

	private pump(): void {
		if (this.open) return;
		let next: Waiter | undefined;
		for (const w of this.waiters) {
			if (w.admittedAt === undefined) continue;
			if (!next || w.admittedAt < (next.admittedAt ?? 0)) next = w;
		}
		if (next) next.grant(this.take());
	}

	private notify(): void {
		for (const cb of [...this.listeners]) cb();
	}
}

/**
 * Takes the gate for `taskId` and keeps it only while `isShownNow()` holds.
 * A grant that arrives after the user moved to another task is released at
 * once (the next admitted waiter proceeds) and the task waits again until it
 * is admitted anew. `onWait` runs each time the task starts waiting; a throw
 * from it is ignored so the wait is never left behind. Rejects with
 * AbortError when `signal` aborts; a throw from `isShownNow` releases the
 * grant and rejects with that error.
 */
export async function acquireWhileShown(
	gate: ReviewGate,
	taskId: string,
	isShownNow: () => boolean,
	signal: AbortSignal,
	onWait: () => void,
): Promise<() => void> {
	for (;;) {
		const granted = gate.request(taskId, signal);
		if (gate.isWaiting(taskId)) {
			try {
				onWait();
			} catch {
				// The wait goes on; the caller's state update is best effort.
			}
		}
		const release = await granted;
		let shown = false;
		try {
			shown = isShownNow();
		} finally {
			// Never keep a grant the caller will not get.
			if (!shown) release();
		}
		if (shown) return release;
	}
}
