import { gptMajor } from "../../modelLimits";
import { PROVIDER_LABEL } from "./keys";
import { normalizeBaseUrl } from "./providers";

const TIMEOUT_MS = 30_000;
const MAX_PAGES = 10;

/** One model a provider's list offers, with token sizes when the list has them. */
export interface CatalogModel {
	id: string;
	displayName: string;
	contextWindow?: number;
	maxOutput?: number;
}

/** A provider's saved model list and when it was read. */
export interface ProviderModelList {
	fetchedAt: number;
	models: CatalogModel[];
}

/** The custom provider's saved list, used only while `baseUrl` is the current base URL. */
export type CustomModelList = ProviderModelList & { baseUrl: string };

type ListedProvider = "openai" | "anthropic" | "google";

const OPENAI_EXCLUDE = [
	"audio",
	"realtime",
	"tts",
	"transcribe",
	"search",
	"image",
	"instruct",
	"embedding",
	"healthcare",
	"translate",
	"whisper",
	"live",
];
const GOOGLE_EXCLUDE = [
	"embedding",
	"image",
	"tts",
	"live",
	"audio",
	"transcribe",
	"nano-banana",
	"robotics",
	"computer-use",
];
const DATED_SNAPSHOT = /-\d{4}-\d{2}-\d{2}$/;
const MIN_OPENAI_MAJOR = 5;

/** `[major, minor]` of a `gemini-<major>[.<minor>]` id, or null for an unversioned alias. */
function geminiVersion(id: string): [number, number] | null {
	const m = /^gemini-(\d+)(?:\.(\d+))?(?:-|$)/.exec(id);
	return m ? [Number(m[1]), Number(m[2] ?? 0)] : null;
}

/** Newest version first; equal versions keep server order; unversioned aliases (`gemini-flash-latest`) go last. */
function byGeminiVersion(a: CatalogModel, b: CatalogModel): number {
	const va = geminiVersion(a.id);
	const vb = geminiVersion(b.id);
	if (!va || !vb) return (va ? 0 : 1) - (vb ? 0 : 1);
	return vb[0] - va[0] || vb[1] - va[1];
}

function objects(list: unknown): Record<string, unknown>[] {
	if (!Array.isArray(list)) return [];
	return list.filter((e): e is Record<string, unknown> => typeof e === "object" && e !== null);
}

function record(json: unknown): Record<string, unknown> {
	return typeof json === "object" && json !== null ? (json as Record<string, unknown>) : {};
}

function size(v: unknown): number | undefined {
	return typeof v === "number" && v > 0 ? v : undefined;
}

function withSizes(model: CatalogModel, contextWindow: unknown, maxOutput: unknown): CatalogModel {
	const cw = size(contextWindow);
	const mo = size(maxOutput);
	if (cw !== undefined) model.contextWindow = cw;
	if (mo !== undefined) model.maxOutput = mo;
	return model;
}

/** `GET /v1/models` reply: `gpt-` chat models from gpt-5 on, newest `created` first. */
export function parseOpenaiModels(json: unknown): CatalogModel[] {
	const rows: { model: CatalogModel; created: number }[] = [];
	for (const e of objects(record(json).data)) {
		const id = e.id;
		if (typeof id !== "string" || (gptMajor(id) ?? 0) < MIN_OPENAI_MAJOR) continue;
		if (OPENAI_EXCLUDE.some((s) => id.includes(s)) || DATED_SNAPSHOT.test(id)) continue;
		rows.push({ model: { id, displayName: id }, created: typeof e.created === "number" ? e.created : 0 });
	}
	return rows.sort((a, b) => b.created - a.created).map((r) => r.model);
}

/** Anthropic `GET /v1/models` page: non-retired `claude-` models, newest `created_at` first. */
export function parseAnthropicModels(json: unknown): { models: CatalogModel[]; nextAfter: string | null } {
	const root = record(json);
	const rows: { model: CatalogModel; created: number }[] = [];
	for (const e of objects(root.data)) {
		const id = e.id;
		if (typeof id !== "string" || !id.startsWith("claude-") || e.lifecycle === "retired") continue;
		const name = typeof e.display_name === "string" && e.display_name ? e.display_name : id;
		const t = typeof e.created_at === "string" ? Date.parse(e.created_at) : NaN;
		rows.push({
			model: withSizes({ id, displayName: name }, e.max_input_tokens, e.max_tokens),
			created: Number.isNaN(t) ? 0 : t,
		});
	}
	const models = rows.sort((a, b) => b.created - a.created).map((r) => r.model);
	const nextAfter = root.has_more === true && typeof root.last_id === "string" ? root.last_id : null;
	return { models, nextAfter };
}

/** Google `GET /v1beta/models` page: `gemini-` models that support `generateContent`, newest version first. */
export function parseGoogleModels(json: unknown): { models: CatalogModel[]; nextPageToken: string | null } {
	const root = record(json);
	const models: CatalogModel[] = [];
	for (const e of objects(root.models)) {
		if (typeof e.name !== "string") continue;
		const id = e.name.replace(/^models\//, "");
		if (!id.startsWith("gemini-") || GOOGLE_EXCLUDE.some((s) => id.includes(s))) continue;
		const methods = e.supportedGenerationMethods;
		if (!Array.isArray(methods) || !methods.includes("generateContent")) continue;
		const name = typeof e.displayName === "string" && e.displayName ? e.displayName : id;
		models.push(withSizes({ id, displayName: name }, e.inputTokenLimit, e.outputTokenLimit));
	}
	const nextPageToken = typeof root.nextPageToken === "string" && root.nextPageToken ? root.nextPageToken : null;
	return { models: models.sort(byGeminiVersion), nextPageToken };
}

async function getJson(
	fetchImpl: typeof fetch,
	provider: ListedProvider,
	url: string,
	headers: Record<string, string>,
): Promise<unknown> {
	const res = await fetchImpl(url, {
		headers: { ...headers, Accept: "application/json" },
		signal: AbortSignal.timeout(TIMEOUT_MS),
	});
	if (!res.ok) {
		await res.body?.cancel().catch(() => {});
		throw new Error(`Could not load ${PROVIDER_LABEL[provider]} models (HTTP ${res.status}).`);
	}
	return res.json();
}

/**
 * Reads a provider's model list, following pages (at most 10), with the
 * provider's filters and order applied. Throws an Error with a user-facing
 * message that never contains the key.
 */
export async function fetchModelList(
	provider: ListedProvider,
	apiKey: string,
	fetchImpl: typeof fetch,
): Promise<CatalogModel[]> {
	if (provider === "openai") {
		const json = await getJson(fetchImpl, provider, "https://api.openai.com/v1/models", {
			Authorization: `Bearer ${apiKey}`,
		});
		return parseOpenaiModels(json);
	}
	const out: CatalogModel[] = [];
	let cursor: string | null = null;
	for (let page = 0; page < MAX_PAGES; page++) {
		if (provider === "anthropic") {
			const after = cursor ? `&after_id=${encodeURIComponent(cursor)}` : "";
			const json = await getJson(fetchImpl, provider, `https://api.anthropic.com/v1/models?limit=1000${after}`, {
				"x-api-key": apiKey,
				"anthropic-version": "2023-06-01",
			});
			const parsed = parseAnthropicModels(json);
			out.push(...parsed.models);
			cursor = parsed.nextAfter;
		} else {
			const token = cursor ? `&pageToken=${encodeURIComponent(cursor)}` : "";
			const json = await getJson(
				fetchImpl,
				provider,
				`https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000${token}`,
				{ "x-goog-api-key": apiKey },
			);
			const parsed = parseGoogleModels(json);
			out.push(...parsed.models);
			cursor = parsed.nextPageToken;
		}
		if (!cursor) break;
	}
	return provider === "google" ? out.sort(byGeminiVersion) : out;
}

/**
 * Reads an OpenAI-compatible server's `GET <baseUrl>/models`: every string id
 * in server order (no filter), with `context_length` as the window when the
 * server reports it. The key is sent only when non-empty and never appears in
 * an error.
 */
export async function fetchCustomModelList(
	baseUrl: string,
	apiKey: string,
	fetchImpl: typeof fetch,
): Promise<CatalogModel[]> {
	const base = normalizeBaseUrl(baseUrl);
	const headers: Record<string, string> = { Accept: "application/json" };
	if (apiKey.trim()) headers.Authorization = `Bearer ${apiKey.trim()}`;
	let res: Response;
	try {
		res = await fetchImpl(`${base}/models`, { headers, signal: AbortSignal.timeout(TIMEOUT_MS) });
	} catch {
		throw new Error(`Could not reach ${base}.`);
	}
	if (!res.ok) {
		await res.body?.cancel().catch(() => {});
		throw new Error(`Could not load models from ${base} (HTTP ${res.status}).`);
	}
	let json: unknown;
	try {
		json = await res.json();
	} catch {
		return [];
	}
	const out: CatalogModel[] = [];
	for (const e of objects(record(json).data)) {
		if (typeof e.id === "string" && e.id) out.push(withSizes({ id: e.id, displayName: e.id }, e.context_length, undefined));
	}
	return out;
}
