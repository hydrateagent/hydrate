import { describe, expect, it, vi } from "vitest";
import { isAbortError } from "../../agent/llm/errors";
import { ReviewGate, acquireWhileShown } from "./reviewGate";

const flush = async (): Promise<void> => {
	for (let i = 0; i < 5; i++) await Promise.resolve();
};

function track<T>(p: Promise<T>): { settled: () => boolean; value: () => T | undefined } {
	let done = false;
	let val: T | undefined;
	p.then(
		(v) => {
			done = true;
			val = v;
		},
		() => {
			done = true;
		},
	);
	return { settled: () => done, value: () => val };
}

const gate = (shown: string[] = []): ReviewGate => new ReviewGate((id) => shown.includes(id));

describe("ReviewGate", () => {
	it("resolves at once for a shown task with nothing open", async () => {
		const g = gate(["a"]);
		const t = track(g.request("a", new AbortController().signal));
		await flush();
		expect(t.settled()).toBe(true);
		expect(g.isWaiting("a")).toBe(false);
	});

	it("keeps a task that is not shown pending until admit", async () => {
		const g = gate();
		const t = track(g.request("a", new AbortController().signal));
		await flush();
		expect(t.settled()).toBe(false);
		expect(g.isWaiting("a")).toBe(true);
		g.admit("a");
		await flush();
		expect(t.settled()).toBe(true);
		expect(g.isWaiting("a")).toBe(false);
	});

	it("resolves the second admitted task only after the first releases", async () => {
		const g = gate();
		const sig = new AbortController().signal;
		const a = g.request("a", sig);
		const b = g.request("b", sig);
		const tb = track(b);
		g.admit("a");
		g.admit("b");
		const releaseA = await a;
		await flush();
		expect(tb.settled()).toBe(false);
		releaseA();
		await flush();
		expect(tb.settled()).toBe(true);
	});

	it("makes a shown task wait while another review is open", async () => {
		const g = gate(["a", "b"]);
		const sig = new AbortController().signal;
		const releaseA = await g.request("a", sig);
		const tb = track(g.request("b", sig));
		await flush();
		expect(tb.settled()).toBe(false);
		expect(g.isWaiting("b")).toBe(true);
		releaseA();
		await flush();
		expect(tb.settled()).toBe(true);
	});

	it("resolves admitted waiters in admission order", async () => {
		const g2 = gate(["x"]);
		const sig = new AbortController().signal;
		const order: string[] = [];
		const releaseX = await g2.request("x", sig);
		const mk = (id: string): Promise<void> =>
			g2.request(id, sig).then((r) => {
				order.push(id);
				r();
			});
		const pa = mk("a");
		const pb = mk("b");
		g2.admit("b");
		g2.admit("a");
		releaseX();
		await Promise.all([pa, pb]);
		expect(order).toEqual(["b", "a"]);
	});

	it("rejects with an AbortError on abort, clears waiting, and lets the next waiter proceed", async () => {
		const g = gate(["x"]);
		const sig = new AbortController().signal;
		const releaseX = await g.request("x", sig);
		const ac = new AbortController();
		const pa = g.request("a", ac.signal);
		const caught = pa.catch((e: unknown) => e);
		const tb = track(g.request("b", sig));
		g.admit("a");
		g.admit("b");
		ac.abort();
		const err = await caught;
		expect(isAbortError(err)).toBe(true);
		expect(g.isWaiting("a")).toBe(false);
		releaseX();
		await flush();
		expect(tb.settled()).toBe(true);
	});

	it("rejects at once when the signal is already aborted", async () => {
		const g = gate(["a"]);
		const ac = new AbortController();
		ac.abort();
		await expect(g.request("a", ac.signal)).rejects.toSatisfy(isAbortError);
		expect(g.isWaiting("a")).toBe(false);
		const t = track(g.request("a", new AbortController().signal));
		await flush();
		expect(t.settled()).toBe(true);
	});

	it("ignores admit for a task that is not waiting, including before it requests", async () => {
		const g = gate();
		g.admit("a");
		const t = track(g.request("a", new AbortController().signal));
		await flush();
		expect(t.settled()).toBe(false);
		expect(g.isWaiting("a")).toBe(true);
	});

	it("keeps a waiting task waiting when it becomes shown, until admit", async () => {
		const shown: string[] = [];
		const g = gate(shown);
		const t = track(g.request("a", new AbortController().signal));
		shown.push("a");
		await flush();
		expect(t.settled()).toBe(false);
	});

	it("frees the gate once when release is called twice", async () => {
		const g = gate(["a"]);
		const sig = new AbortController().signal;
		const releaseA = await g.request("a", sig);
		const rb = g.request("b", sig);
		g.admit("b");
		releaseA();
		const releaseB = await rb;
		releaseA();
		const tc = track(g.request("c", sig));
		g.admit("c");
		await flush();
		expect(tc.settled()).toBe(false);
		releaseB();
		await flush();
		expect(tc.settled()).toBe(true);
	});

	it("notifies on wait start and end, not for immediate requests, and unsubscribes", async () => {
		const g = gate(["a"]);
		const cb = vi.fn();
		const off = g.onWaitingChange(cb);
		const sig = new AbortController().signal;
		const releaseA = await g.request("a", sig);
		expect(cb).not.toHaveBeenCalled();
		const rb = g.request("b", sig);
		expect(cb).toHaveBeenCalledTimes(1);
		g.admit("b");
		releaseA();
		await rb;
		expect(cb).toHaveBeenCalledTimes(2);
		const ac = new AbortController();
		const rc = g.request("c", ac.signal).catch(() => undefined);
		expect(cb).toHaveBeenCalledTimes(3);
		ac.abort();
		await rc;
		expect(cb).toHaveBeenCalledTimes(4);
		off();
		g.request("d", sig).catch(() => undefined);
		expect(cb).toHaveBeenCalledTimes(4);
	});
});

describe("acquireWhileShown", () => {
	it("resolves at once for a shown task with nothing open", async () => {
		const shown = ["a"];
		const g = new ReviewGate((id) => shown.includes(id));
		const onWait = vi.fn();
		const t = track(
			acquireWhileShown(g, "a", () => shown.includes("a"), new AbortController().signal, onWait),
		);
		await flush();
		expect(t.settled()).toBe(true);
		expect(onWait).not.toHaveBeenCalled();
	});

	it("releases a grant that arrives once the task is no longer shown, lets the next waiter in, and waits again", async () => {
		const shown = ["a"];
		const g = new ReviewGate((id) => shown.includes(id));
		const releaseA = await g.request("a", new AbortController().signal);

		// b waits behind a's review; the user goes to b (admit), then to c.
		const onWait = vi.fn();
		const b = track(
			acquireWhileShown(g, "b", () => shown.includes("b"), new AbortController().signal, onWait),
		);
		await flush();
		expect(onWait).toHaveBeenCalledTimes(1);
		g.admit("b");
		const c = track(g.request("c", new AbortController().signal));
		g.admit("c");
		shown.splice(0, shown.length, "c");

		releaseA();
		await flush();
		// b's grant was handed back: b waits again, c got the slot.
		expect(b.settled()).toBe(false);
		expect(g.isWaiting("b")).toBe(true);
		expect(onWait).toHaveBeenCalledTimes(2);
		expect(c.settled()).toBe(true);

		// c finishes; b is not admitted anew, so it keeps waiting.
		c.value()?.();
		await flush();
		expect(b.settled()).toBe(false);

		// The user goes to b again.
		shown.splice(0, shown.length, "b");
		g.admit("b");
		await flush();
		expect(b.settled()).toBe(true);
		expect(g.isWaiting("b")).toBe(false);
	});

	it("rejects with AbortError when aborted during a re-wait, leaving the gate free", async () => {
		const shown = ["a"];
		const g = new ReviewGate((id) => shown.includes(id));
		const releaseA = await g.request("a", new AbortController().signal);
		const ac = new AbortController();
		const p = acquireWhileShown(g, "b", () => shown.includes("b"), ac.signal, () => {});
		let error: unknown;
		p.catch((e: unknown) => {
			error = e;
		});
		g.admit("b");
		shown.splice(0, shown.length, "c");
		releaseA();
		await flush();
		expect(g.isWaiting("b")).toBe(true);

		ac.abort();
		await flush();
		expect(isAbortError(error)).toBe(true);
		expect(g.isWaiting("b")).toBe(false);
		shown.splice(0, shown.length, "d");
		const d = track(g.request("d", new AbortController().signal));
		await flush();
		expect(d.settled()).toBe(true);
	});

	it("keeps waiting when onWait throws", async () => {
		const shown: string[] = [];
		const g = new ReviewGate((id) => shown.includes(id));
		const t = track(
			acquireWhileShown(g, "b", () => shown.includes("b"), new AbortController().signal, () => {
				throw new Error("listener");
			}),
		);
		await flush();
		expect(g.isWaiting("b")).toBe(true);
		shown.push("b");
		g.admit("b");
		await flush();
		expect(t.settled()).toBe(true);
	});
});
