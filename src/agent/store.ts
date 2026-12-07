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
	/**
	 * The OpenAI account the history's OpenAI items came from: an API key or
	 * the ChatGPT plan. Absent means "apiKey" (records from before the plan).
	 */
	openaiSource?: "apiKey" | "chatgptPlan";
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

	private parse(raw: string): ConversationRecord | null {
		try {
			const rec = JSON.parse(raw) as ConversationRecord | null;
			if (rec && typeof rec === "object" && rec.version === 1 && Array.isArray(rec.messages)) return rec;
		} catch {
			// fall through
		}
		return null;
	}

	async load(id: string): Promise<{ record: ConversationRecord | null; corrupt: boolean }> {
		const path = this.path(id);
		const raw = await this.files.read(path);
		if (raw === null) {
			// A crash between write(tmp) and rename(tmp, json) can leave only the tmp file.
			const tmpPath = this.path(id, ".json.tmp");
			const tmpRaw = await this.files.read(tmpPath);
			const rec = tmpRaw === null ? null : this.parse(tmpRaw);
			if (!rec) return { record: null, corrupt: false };
			try {
				await this.files.rename(tmpPath, path);
			} catch {
				// promotion is best-effort
			}
			return { record: rec, corrupt: false };
		}
		const rec = this.parse(raw);
		if (!rec) {
			try {
				await this.files.rename(path, this.path(id, ".corrupt.json"));
			} catch {
				// quarantine is best-effort
			}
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
		const paths = [this.path(id), this.path(id, ".json.tmp"), this.path(id, ".corrupt.json")];
		await this.files.remove(paths[0]);
		for (const p of paths.slice(1)) {
			try {
				await this.files.remove(p);
			} catch {
				// leftover files may not exist
			}
		}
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
