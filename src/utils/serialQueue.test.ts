import { describe, expect, it } from "vitest";
import { createSerialQueue } from "./serialQueue";

function deferred(): { promise: Promise<void>; resolve: () => void; reject: (e: Error) => void } {
	let resolve!: () => void;
	let reject!: (e: Error) => void;
	const promise = new Promise<void>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

describe("createSerialQueue", () => {
	it("starts each job only after the previous one settles", async () => {
		const run = createSerialQueue();
		const log: string[] = [];
		const first = deferred();
		const a = run(async () => {
			log.push("a start");
			await first.promise;
			log.push("a end");
		});
		const b = run(async () => {
			log.push("b start");
		});
		await Promise.resolve();
		await Promise.resolve();
		expect(log).toEqual(["a start"]);
		first.resolve();
		await Promise.all([a, b]);
		expect(log).toEqual(["a start", "a end", "b start"]);
	});

	it("passes a job's result and error to its own caller", async () => {
		const run = createSerialQueue();
		await expect(run(async () => 42)).resolves.toBe(42);
		await expect(run(() => Promise.reject(new Error("disk full")))).rejects.toThrow("disk full");
	});

	it("keeps running jobs after one fails", async () => {
		const run = createSerialQueue();
		const failing = deferred();
		const a = run(() => failing.promise);
		const b = run(async () => "after");
		failing.reject(new Error("boom"));
		await expect(a).rejects.toThrow("boom");
		await expect(b).resolves.toBe("after");
	});

	it("runs a job that throws synchronously as a rejection", async () => {
		const run = createSerialQueue();
		await expect(
			run(() => {
				throw new Error("sync");
			}),
		).rejects.toThrow("sync");
		await expect(run(async () => "ok")).resolves.toBe("ok");
	});
});
