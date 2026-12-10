import { describe, it, expect, vi } from "vitest";
import { ChatTask } from "./chatTask";
import { TaskRegistry } from "./taskRegistry";

const mk = () => new ChatTask(document.body.appendChild(document.createElement("div")));

describe("TaskRegistry", () => {
	it("lists tasks in creation order", () => {
		const r = new TaskRegistry();
		const a = mk(), b = mk();
		r.add(a); r.add(b);
		expect(r.list().map((t) => t.id)).toEqual([a.id, b.id]);
		expect(r.get(a.id)).toBe(a);
	});

	it("show of an unknown id throws", () => {
		expect(() => new TaskRegistry().show("nope")).toThrow();
	});

	it("remove of the shown task shows the newest remaining, else null", () => {
		const r = new TaskRegistry();
		const a = mk(), b = mk(), c = mk();
		r.add(a); r.add(b); r.add(c);
		r.show(c.id);
		r.remove(c.id);
		expect(r.shownId).toBe(b.id);
		r.remove(b.id);
		r.remove(a.id);
		expect(r.shownId).toBeNull();
	});

	it("needingYou lists only needs-you tasks in creation order", () => {
		const r = new TaskRegistry();
		const a = mk(), b = mk(), c = mk();
		r.add(a); r.add(b); r.add(c);
		r.setState(c.id, "needs-you");
		r.setState(a.id, "needs-you");
		r.setState(b.id, "working");
		expect(r.needingYou().map((t) => t.id)).toEqual([a.id, c.id]);
	});

	it("onChange fires once per mutation and not after unsubscribe", () => {
		const r = new TaskRegistry();
		const cb = vi.fn();
		const off = r.onChange(cb);
		const a = mk();
		r.add(a);
		r.show(a.id);
		r.setState(a.id, "done");
		r.remove(a.id);
		expect(cb).toHaveBeenCalledTimes(4);
		off();
		r.add(mk());
		expect(cb).toHaveBeenCalledTimes(4);
	});
});

describe("ChatTask.name", () => {
	it("uses first attached file basename without extension, else title, else New task", () => {
		const t = mk();
		expect(t.name).toBe("New task");
		t.title = "Chat title";
		expect(t.name).toBe("Chat title");
		t.attachedFiles = ["school/emilss_precal_hw15.md", "x.md"];
		expect(t.name).toBe("emilss_precal_hw15");
	});
});
