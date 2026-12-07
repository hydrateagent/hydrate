import type { TokenKeeper } from "./chatgptAuth";
import { isPlanLimitBody } from "./errors";
import { createNodeFetch } from "./nodeFetch";

const PLAN_HOST = "api.openai.com";
const INVALID_USER_CODE = "subscription_sharing_invalid_user";

const FORBIDDEN_FIELDS = [
	"background",
	"conversation",
	"max_output_tokens",
	"max_tool_calls",
	"metadata",
	"moderation",
	"multi_agent",
	"prompt",
	"prompt_cache_retention",
	"safety_identifier",
	"temperature",
	"top_logprobs",
	"top_p",
	"truncation",
	"user",
	"previous_response_id",
];

function urlOf(input: RequestInfo | URL): URL {
	if (typeof input === "string") return new URL(input);
	if (input instanceof URL) return input;
	return new URL(input.url);
}

function rewriteBody(url: URL, method: string, body: BodyInit | null | undefined): BodyInit | null | undefined {
	if (method !== "POST" || !url.pathname.endsWith("/responses")) return body;
	if (typeof body !== "string") throw new Error("ChatGPT plan requests to /responses need a string body");
	const json = JSON.parse(body) as Record<string, unknown>;
	for (const f of FORBIDDEN_FIELDS) delete json[f];
	json.store = false;
	json.stream = true;
	return JSON.stringify(json);
}

/** Fetch wrapper for ChatGPT plan requests: adds the OAuth token, refreshes on 401, enforces plan request rules. */
export function createPlanFetch(keeper: TokenKeeper, base: typeof fetch = createNodeFetch()): typeof fetch {
	return async function planFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
		const url = urlOf(input);
		if (url.protocol !== "https:" || url.hostname !== PLAN_HOST) {
			throw new Error(`ChatGPT plan requests may only go to ${PLAN_HOST}`);
		}
		const request = typeof Request !== "undefined" && input instanceof Request ? input : undefined;
		const method = (init?.method ?? request?.method ?? "GET").toUpperCase();
		const body = rewriteBody(url, method, init?.body);

		const send = (token: string): Promise<Response> => {
			const headers = new Headers(request?.headers);
			if (init?.headers) new Headers(init.headers).forEach((v, k) => headers.set(k, v));
			headers.delete("authorization");
			headers.set("Authorization", `Bearer ${token}`);
			return base(input, { ...init, method, headers, body });
		};

		const token = await keeper.accessToken();
		let res = await send(token);
		if (res.status === 401) {
			await res.body?.cancel().catch(() => undefined);
			const fresh = await keeper.forceRefresh(token);
			res = await send(fresh);
			if (res.status === 401) {
				const text = await res.text();
				// The account can no longer use its plan here: clear the session so the user can sign in again.
				if (text.includes(INVALID_USER_CODE)) await keeper.signOut();
				return new Response(text, { status: 401, statusText: res.statusText, headers: res.headers });
			}
		}
		if (res.status === 429) {
			const text = await res.text();
			if (isPlanLimitBody(text)) {
				return new Response(text, { status: 400, statusText: "Bad Request", headers: res.headers });
			}
			return new Response(text, { status: 429, statusText: res.statusText, headers: res.headers });
		}
		return res;
	} as typeof fetch;
}
