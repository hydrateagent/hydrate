import type { TokenKeeper } from "./chatgptAuth";

export const PLAN_MODELS_URL = "https://api.openai.com/v1/models";
const TIMEOUT_MS = 30_000;

/** One model the user's ChatGPT plan offers. */
export interface PlanModel {
	slug: string;
	displayName: string;
	contextWindow?: number;
}

/**
 * Reads the `GET /v1/models` reply for a plan access token. Keeps entries
 * with `visibility == "list"` and a string slug, in server order.
 */
export function parsePlanModels(json: unknown): PlanModel[] {
	if (typeof json !== "object" || json === null) return [];
	const list = (json as { models?: unknown }).models;
	if (!Array.isArray(list)) return [];
	const out: PlanModel[] = [];
	for (const entry of list) {
		if (typeof entry !== "object" || entry === null) continue;
		const m = entry as {
			slug?: unknown;
			display_name?: unknown;
			visibility?: unknown;
			context_window?: unknown;
		};
		if (m.visibility !== "list" || typeof m.slug !== "string" || !m.slug) continue;
		const model: PlanModel = {
			slug: m.slug,
			displayName: typeof m.display_name === "string" && m.display_name ? m.display_name : m.slug,
		};
		if (typeof m.context_window === "number" && m.context_window > 0) {
			model.contextWindow = m.context_window;
		}
		out.push(model);
	}
	return out;
}

/**
 * Lists the models on the user's ChatGPT plan. On a 401 the token is
 * refreshed once and the request retried. Throws an Error with a
 * user-facing message.
 */
export async function fetchPlanModels(keeper: TokenKeeper, fetchImpl: typeof fetch): Promise<PlanModel[]> {
	const get = (token: string) =>
		fetchImpl(PLAN_MODELS_URL, {
			headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
			signal: AbortSignal.timeout(TIMEOUT_MS),
		});
	const token = await keeper.accessToken();
	let res = await get(token);
	if (res.status === 401) {
		await res.body?.cancel().catch(() => {});
		res = await get(await keeper.forceRefresh(token));
	}
	if (!res.ok) {
		throw new Error(`Could not load ChatGPT models (HTTP ${res.status}). Try Refresh models.`);
	}
	return parsePlanModels(await res.json());
}
