import type { ModelMessage } from "ai";

export interface ContextMeta {
	turnCount: number;
	compactFailures: number;
}

export interface ConversationRecord {
	version: 1;
	id: string;
	modelId: string;
	messages: ModelMessage[];
	contextMeta: ContextMeta;
	lastUsage: { inputTokens: number; outputTokens: number } | null;
	updatedAt: string;
}

export interface ConversationFiles {
	read(path: string): Promise<string | null>;
	write(path: string, data: string): Promise<void>;
	rename(from: string, to: string): Promise<void>;
	remove(path: string): Promise<void>;
	mkdir(path: string): Promise<void>;
}

function assertSafeId(id: string): void {
	if (!id || id.includes("/") || id.includes("\\") || id.includes("..")) {
		throw new Error(`Invalid conversation id: ${id}`);
	}
}

export class ConversationStore {
	constructor(
		private readonly files: ConversationFiles,
		private readonly dir: string
	) {}

	private path(id: string, suffix = ".json"): string {
		assertSafeId(id);
		return `${this.dir}/${id}${suffix}`;
	}

	async load(id: string): Promise<{ record: ConversationRecord | null; corrupt: boolean }> {
		const path = this.path(id);
		const raw = await this.files.read(path);
		if (raw === null) return { record: null, corrupt: false };
		let parsed: unknown;
		try {
			parsed = JSON.parse(raw);
		} catch {
			parsed = null;
		}
		const rec = parsed as ConversationRecord | null;
		if (!rec || typeof rec !== "object" || rec.version !== 1 || !Array.isArray(rec.messages)) {
			await this.files.rename(path, this.path(id, ".corrupt.json"));
			return { record: null, corrupt: true };
		}
		return { record: rec, corrupt: false };
	}

	async save(record: ConversationRecord): Promise<void> {
		const path = this.path(record.id);
		const tmp = this.path(record.id, ".json.tmp");
		const data = JSON.stringify({ ...record, updatedAt: new Date().toISOString() });
		await this.files.mkdir(this.dir);
		await this.files.write(tmp, data);
		await this.files.rename(tmp, path);
	}

	async delete(id: string): Promise<void> {
		await this.files.remove(this.path(id));
	}
}

export function newRecord(id: string, modelId: string, systemPrompt: string): ConversationRecord {
	return {
		version: 1,
		id,
		modelId,
		messages: [{ role: "system", content: systemPrompt }],
		contextMeta: { turnCount: 0, compactFailures: 0 },
		lastUsage: null,
		updatedAt: new Date().toISOString(),
	};
}

export function seedFromTurns(
	id: string,
	modelId: string,
	systemPrompt: string,
	turns: { role: "user" | "agent"; content: string }[]
): ConversationRecord {
	const rec = newRecord(id, modelId, systemPrompt);
	for (const t of turns) {
		rec.messages.push({ role: t.role === "user" ? "user" : "assistant", content: t.content });
	}
	return rec;
}
