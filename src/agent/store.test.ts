// @vitest-environment node
import { describe, expect, it } from "vitest";
import type { ModelMessage } from "ai";
import { ConversationStore, newRecord, seedFromTurns, type ConversationFiles } from "./store";

class MemFiles implements ConversationFiles {
	files = new Map<string, string>();
	ops: string[] = [];
	failWrite = false;
	async read(p: string) {
		return this.files.get(p) ?? null;
	}
	async write(p: string, d: string) {
		this.ops.push(`write ${p}`);
		if (this.failWrite) {
			this.files.set(p, d.slice(0, 3));
			throw new Error("disk full");
		}
		this.files.set(p, d);
	}
	async rename(from: string, to: string) {
		this.ops.push(`rename ${from} ${to}`);
		const d = this.files.get(from);
		if (d === undefined) throw new Error("ENOENT");
		this.files.delete(from);
		this.files.set(to, d);
	}
	async remove(p: string) {
		this.files.delete(p);
	}
	async mkdir() {}
}

const DIR = "plugins/hydrate/conversations";

const messages: ModelMessage[] = [
	{ role: "system", content: "sys" },
	{
		role: "user",
		content: [
			{ type: "text", text: "look" },
			{ type: "image", image: "aGVsbG8=", mediaType: "image/png" },
		],
	},
	{
		role: "assistant",
		content: [
			{
				type: "reasoning",
				text: "thinking",
				providerOptions: { anthropic: { signature: "sig123" } },
			},
			{ type: "tool-call", toolCallId: "c1", toolName: "readImage", input: { path: "a.png" } },
		],
	},
	{
		role: "tool",
		content: [
			{
				type: "tool-result",
				toolCallId: "c1",
				toolName: "readImage",
				output: {
					type: "content",
					value: [{ type: "file", mediaType: "image/png", data: { type: "data", data: "aGVsbG8=" } }],
				},
			},
		],
	},
] as unknown as ModelMessage[];

describe("ConversationStore", () => {
	it("round-trips a rich record", async () => {
		const files = new MemFiles();
		const store = new ConversationStore(files, DIR);
		const rec = { ...newRecord("c1", "m", "sys"), messages, lastUsage: { inputTokens: 1, outputTokens: 2 } };
		await store.save(rec);
		const { record, corrupt } = await store.load("c1");
		expect(corrupt).toBe(false);
		expect(record).toEqual({ ...rec, updatedAt: record!.updatedAt });
		expect(Number.isNaN(Date.parse(record!.updatedAt))).toBe(false);
	});

	it("writes tmp then renames", async () => {
		const files = new MemFiles();
		await new ConversationStore(files, DIR).save(newRecord("c1", "m", "s"));
		expect(files.ops).toEqual([
			`write ${DIR}/c1.json.tmp`,
			`rename ${DIR}/c1.json.tmp ${DIR}/c1.json`,
		]);
		expect(files.files.has(`${DIR}/c1.json`)).toBe(true);
	});

	it("returns null/not corrupt for a missing file", async () => {
		const store = new ConversationStore(new MemFiles(), DIR);
		expect(await store.load("nope")).toEqual({ record: null, corrupt: false });
	});

	it("quarantines invalid JSON", async () => {
		const files = new MemFiles();
		files.files.set(`${DIR}/c1.json`, "{not json");
		const res = await new ConversationStore(files, DIR).load("c1");
		expect(res).toEqual({ record: null, corrupt: true });
		expect(files.files.has(`${DIR}/c1.corrupt.json`)).toBe(true);
		expect(files.files.has(`${DIR}/c1.json`)).toBe(false);
	});

	it("quarantines a wrong version", async () => {
		const files = new MemFiles();
		files.files.set(`${DIR}/c1.json`, JSON.stringify({ ...newRecord("c1", "m", "s"), version: 2 }));
		const res = await new ConversationStore(files, DIR).load("c1");
		expect(res).toEqual({ record: null, corrupt: true });
		expect(files.files.has(`${DIR}/c1.corrupt.json`)).toBe(true);
	});

	it("keeps the previous file when a write fails", async () => {
		const files = new MemFiles();
		const store = new ConversationStore(files, DIR);
		await store.save(newRecord("c1", "m", "old"));
		const before = files.files.get(`${DIR}/c1.json`);
		files.failWrite = true;
		await expect(store.save(newRecord("c1", "m", "new"))).rejects.toThrow("disk full");
		expect(files.files.get(`${DIR}/c1.json`)).toBe(before);
	});

	it("recovers a valid orphaned tmp and promotes it", async () => {
		const files = new MemFiles();
		const rec = newRecord("c1", "m", "s");
		files.files.set(`${DIR}/c1.json.tmp`, JSON.stringify(rec));
		const res = await new ConversationStore(files, DIR).load("c1");
		expect(res).toEqual({ record: rec, corrupt: false });
		expect(files.files.has(`${DIR}/c1.json`)).toBe(true);
		expect(files.files.has(`${DIR}/c1.json.tmp`)).toBe(false);
	});

	it("ignores an invalid orphaned tmp", async () => {
		const files = new MemFiles();
		files.files.set(`${DIR}/c1.json.tmp`, "{trunc");
		expect(await new ConversationStore(files, DIR).load("c1")).toEqual({ record: null, corrupt: false });
	});

	it("never lets tmp override an existing json", async () => {
		const files = new MemFiles();
		const good = newRecord("c1", "m", "good");
		files.files.set(`${DIR}/c1.json`, JSON.stringify(good));
		files.files.set(`${DIR}/c1.json.tmp`, JSON.stringify(newRecord("c1", "m", "tmp")));
		const res = await new ConversationStore(files, DIR).load("c1");
		expect(res.record).toEqual(good);
	});

	it("still reports corrupt when quarantine rename fails", async () => {
		const files = new MemFiles();
		files.files.set(`${DIR}/c1.json`, "{bad");
		files.rename = async () => {
			throw new Error("locked");
		};
		expect(await new ConversationStore(files, DIR).load("c1")).toEqual({ record: null, corrupt: true });
	});

	it("deletes a conversation", async () => {
		const files = new MemFiles();
		const store = new ConversationStore(files, DIR);
		await store.save(newRecord("c1", "m", "s"));
		await store.delete("c1");
		expect((await store.load("c1")).record).toBeNull();
	});

	it("delete also removes the tmp and quarantined files", async () => {
		const files = new MemFiles();
		const store = new ConversationStore(files, DIR);
		await store.save(newRecord("c1", "m", "s"));
		files.files.set(`${DIR}/c1.json.tmp`, "x");
		files.files.set(`${DIR}/c1.corrupt.json`, "x");
		await store.delete("c1");
		expect([...files.files.keys()].filter((k) => k.includes("c1"))).toEqual([]);
		await expect(store.delete("c1")).resolves.toBeUndefined(); // missing files are ignored
	});

	it("rejects ids that escape the directory", async () => {
		const store = new ConversationStore(new MemFiles(), DIR);
		for (const id of ["../x", "a/b", "a\\b", ".."]) {
			await expect(store.load(id)).rejects.toThrow();
			await expect(store.save(newRecord(id, "m", "s"))).rejects.toThrow();
			await expect(store.delete(id)).rejects.toThrow();
		}
	});
});

describe("seedFromTurns", () => {
	it("builds system, user, assistant in order", () => {
		const rec = seedFromTurns("c1", "m", "sys", [
			{ role: "user", content: "hi" },
			{ role: "agent", content: "hello" },
			{ role: "user", content: "bye" },
		]);
		expect(rec.messages).toEqual([
			{ role: "system", content: "sys" },
			{ role: "user", content: "hi" },
			{ role: "assistant", content: "hello" },
			{ role: "user", content: "bye" },
		]);
		expect(rec.version).toBe(1);
		expect(rec.contextMeta).toEqual({ turnCount: 0, compactFailures: 0 });
		expect(rec.lastUsage).toBeNull();
	});
});
