import { describe, expect, it } from "vitest";
import { ChatTask, type TaskState } from "./chatTask";
import { taskBarLabels, taskStateLabel } from "./taskBar";

function task(state: TaskState = "idle", file?: string): ChatTask {
	const t = new ChatTask({} as HTMLDivElement); // chatEl is unused here
	t.state = state;
	if (file) t.attachedFiles = [file];
	return t;
}

describe("taskStateLabel", () => {
	it("names every state", () => {
		expect(
			(["idle", "working", "needs-you", "done", "stopped", "error"] as const).map(
				taskStateLabel,
			),
		).toEqual(["Idle", "Working", "Needs you", "Done", "Stopped", "Error"]);
	});
});

describe("taskBarLabels", () => {
	it("hides the bar for one idle task", () => {
		const only = task("idle", "Notes/Plan.md");
		expect(taskBarLabels(only, [only])).toEqual({
			hidden: true,
			name: "Plan",
			state: null,
			right: null,
		});
	});

	it("hides the bar for one task in any state", () => {
		const states = ["idle", "working", "needs-you", "done", "stopped", "error"] as const;
		for (const state of states) {
			const only = task(state, "Plan.md");
			expect(taskBarLabels(only, [only]).hidden).toBe(true);
		}
	});

	it("keeps name and state for one busy task, without the right button", () => {
		const only = task("working", "Plan.md");
		expect(taskBarLabels(only, [only])).toEqual({
			hidden: true,
			name: "Plan",
			state: "Working",
			right: null,
		});
	});

	it("counts tasks when several and none need you", () => {
		const a = task("idle");
		const b = task("done");
		const labels = taskBarLabels(a, [a, b, task("stopped")]);
		expect(labels).toEqual({
			hidden: false,
			name: "New task",
			state: null,
			right: "3 tasks",
		});
	});

	it("counts tasks that need you when any do", () => {
		const a = task("error");
		const labels = taskBarLabels(a, [a, task("needs-you"), task("needs-you"), task("working")]);
		expect(labels.state).toBe("Error");
		expect(labels.right).toBe("● 2 need you");
	});

	it("hides the right button for a single task that needs you", () => {
		const only = task("needs-you");
		expect(taskBarLabels(only, [only]).right).toBeNull();
	});
});
