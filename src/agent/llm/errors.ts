import { APICallError, RetryError } from "ai";
import { ChatgptAuthError } from "./chatgptAuth";

export type ProviderErrorType =
	| "prompt_too_long"
	| "rate_limit"
	| "overloaded"
	| "auth"
	| "plan_limit"
	| "plan_not_eligible"
	| "plan_reauth"
	| "plan_unavailable"
	| "plan_unsupported"
	| "custom_unreachable"
	| "custom_auth"
	| "custom_not_found"
	| "unknown";
export interface ProviderErrorInfo {
	type: ProviderErrorType;
	tokenGap: number | null;
	userMessage: string;
}

// Ported from the backend's provider_errors.py.
const ANTHROPIC_PTL = /prompt is too long:\s*(\d+)\s*tokens?\s*>\s*(\d+)/i;
// group 1 = limit, group 2 = actual
const OPENAI_PTL = /maximum context length is\s*(\d+)\s*tokens[\s\S]*?(?:resulted in|requested)\s*(\d+)/i;
const GEMINI_PTL = /input token count\s*\((\d+)\)\s*exceeds the maximum[\s\S]*?\((\d+)\)/i;

const PTL_MARKERS = [
	"prompt is too long",
	"context_length_exceeded",
	"maximum context length",
	"exceeds the maximum number of tokens",
];

const MESSAGES: Record<ProviderErrorType, string> = {
	prompt_too_long:
		"The conversation grew too long for the model's context window. The oldest messages were dropped — please retry.",
	rate_limit: "The model provider is rate-limiting requests. Wait a moment and try again.",
	overloaded: "The model provider is temporarily overloaded. Try again shortly.",
	auth: "The provider rejected the API key. Check the key in your plugin settings.",
	plan_limit:
		"Usage limit reached. Review your plan or this app's limit in ChatGPT settings: https://chatgpt.com/settings/usage",
	plan_not_eligible: "Your ChatGPT account cannot use its plan in other apps. Use an OpenAI API key instead.",
	plan_reauth: "Sign in with ChatGPT again in Settings \u2192 Hydrate.",
	plan_unavailable: "ChatGPT plan usage is unavailable right now. Try again in a moment.",
	plan_unsupported: "This request uses a feature your ChatGPT plan does not support here: unknown.",
	custom_unreachable: "Could not reach the custom provider. Is the server running?",
	custom_auth: "The custom provider rejected the API key.",
	custom_not_found: "The custom provider has no such model.",
	unknown:
		"Sorry, an unexpected error occurred while processing your request. Please try again — the details are in the server logs.",
};

const PLAN_CODE_TYPES: Record<string, ProviderErrorType> = {
	subscription_sharing_usage_limit_exceeded: "plan_limit",
	subscription_sharing_user_not_eligible: "plan_not_eligible",
	subscription_sharing_invalid_user: "plan_reauth",
	subscription_sharing_usage_unavailable: "plan_unavailable",
	subscription_sharing_user_unavailable: "plan_unavailable",
	subscription_sharing_unsupported_capability: "plan_unsupported",
};
const PLAN_CODE_FIELD_RE = /"code"\s*:\s*"(subscription_sharing_[a-z_]+)"/;
const ANY_CODE_FIELD_RE = /"code"\s*:/;
const PLAN_CODE_LOOSE_RE = /\bsubscription_sharing_[a-z_]+/;
const PLAN_PARAM_RE = /"param"\s*:\s*"([^"]+)"/;

/** True when an OpenAI error body carries the plan usage-limit code (so the caller can avoid retrying it). */
export function isPlanLimitBody(text: string): boolean {
	return text.includes("subscription_sharing_usage_limit_exceeded");
}

/** Plan error code and param from an APICallError body, a stream error object, or an Error carrying either. */
function findPlanError(text: string): { type: ProviderErrorType; param: string | null } | null {
	const field = PLAN_CODE_FIELD_RE.exec(text);
	if (field) {
		const type = PLAN_CODE_TYPES[field[1]];
		if (!type) return null;
		// The error object is flat: take `param` from the braces around the code.
		const start = text.lastIndexOf("{", field.index);
		const end = text.indexOf("}", field.index);
		const scope = text.slice(start < 0 ? 0 : start, end < 0 ? undefined : end);
		return { type, param: PLAN_PARAM_RE.exec(scope)?.[1] ?? null };
	}
	// Loose fallback only when no JSON `code` field names a different error.
	if (ANY_CODE_FIELD_RE.test(text)) return null;
	const code = PLAN_CODE_LOOSE_RE.exec(text)?.[0];
	const type = code ? PLAN_CODE_TYPES[code] : undefined;
	return type ? { type, param: PLAN_PARAM_RE.exec(text)?.[1] ?? null } : null;
}

// Deliberate change from the backend text: there is no server in the local plugin.
export const LOCAL_MESSAGE_OVERRIDES: Partial<Record<ProviderErrorType, string>> = {
	unknown:
		"Sorry, an unexpected error occurred while processing your request. Please try again — the details are in the developer console.",
};

/** [actual, limit] when the text is a parseable prompt-too-long error. */
function parsePromptTooLong(text: string): [number, number] | null {
	let m = ANTHROPIC_PTL.exec(text);
	if (m) return [Number(m[1]), Number(m[2])];
	m = OPENAI_PTL.exec(text);
	if (m) return [Number(m[2]), Number(m[1])];
	m = GEMINI_PTL.exec(text);
	if (m) return [Number(m[1]), Number(m[2])];
	return null;
}

const MAX_UNWRAP = 8;

/** Innermost cause of SDK wrappers (RetryError.lastError, generic `cause`). APICallError is a leaf. */
function unwrap(err: unknown): unknown {
	let cur = err;
	for (let i = 0; i < MAX_UNWRAP; i++) {
		if (APICallError.isInstance(cur)) return cur;
		let next: unknown;
		if (RetryError.isInstance(cur)) next = cur.lastError;
		else if (cur instanceof Error) next = (cur as { cause?: unknown }).cause;
		if (next === undefined || next === null) return cur;
		cur = next;
	}
	return cur;
}

function stringifySafe(v: unknown): string {
	if (typeof v === "string") return v;
	try {
		return JSON.stringify(v) ?? "";
	} catch {
		return "";
	}
}

/** Where a custom-provider request went; lets its errors name the server and model. */
export interface CustomErrorContext {
	baseUrl: string;
	model: string;
}

const UNREACHABLE_RE = /ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|ECONNRESET|timed out|cannot connect|fetch failed/i;

function customError(
	text: string,
	status: number | undefined,
	custom: CustomErrorContext,
): ProviderErrorInfo | null {
	const make = (type: ProviderErrorType, userMessage: string): ProviderErrorInfo => ({ type, tokenGap: null, userMessage });
	if (status === 401 || status === 403) return make("custom_auth", MESSAGES.custom_auth);
	if (status === 404)
		return make("custom_not_found", `The custom provider has no model \u201C${custom.model}\u201D at ${custom.baseUrl}.`);
	if (status === undefined && UNREACHABLE_RE.test(text))
		return make("custom_unreachable", `Could not reach ${custom.baseUrl}. Is the server running?`);
	return null;
}

export function classifyProviderError(err: unknown, custom?: CustomErrorContext): ProviderErrorInfo {
	const inner = unwrap(err);
	if (inner instanceof ChatgptAuthError) {
		return inner.reauth
			? { type: "plan_reauth", tokenGap: null, userMessage: MESSAGES.plan_reauth }
			: { type: "unknown", tokenGap: null, userMessage: inner.message };
	}
	let text: string;
	let status: number | undefined;
	if (APICallError.isInstance(inner)) {
		text = `${inner.message} ${inner.responseBody ?? ""}`;
		status = inner.statusCode;
	} else if (inner instanceof Error) {
		text = inner.message;
	} else {
		text = stringifySafe(inner);
	}
	const lowered = text.toLowerCase();

	if (custom) {
		const info = customError(text, status, custom);
		if (info) return info;
	}

	const plan = findPlanError(text);
	if (plan) {
		const userMessage =
			plan.type === "plan_unsupported"
				? `This request uses a feature your ChatGPT plan does not support here: ${plan.param ?? "unknown"}.`
				: MESSAGES[plan.type];
		return { type: plan.type, tokenGap: null, userMessage };
	}

	const parsed = parsePromptTooLong(text);
	if (parsed || PTL_MARKERS.some((m) => lowered.includes(m))) {
		return {
			type: "prompt_too_long",
			tokenGap: parsed ? parsed[0] - parsed[1] : null,
			userMessage: MESSAGES.prompt_too_long,
		};
	}
	const make = (type: ProviderErrorType): ProviderErrorInfo => ({ type, tokenGap: null, userMessage: LOCAL_MESSAGE_OVERRIDES[type] ?? MESSAGES[type] });
	if (status === 429 || lowered.includes("rate limit") || lowered.includes("rate_limit") || lowered.includes("429"))
		return make("rate_limit");
	if (status === 529 || lowered.includes("overloaded") || lowered.includes("529")) return make("overloaded");
	if (
		status === 401 ||
		status === 403 ||
		lowered.includes("api key") ||
		lowered.includes("api-key") ||
		lowered.includes("authentication") ||
		lowered.includes("401")
	)
		return make("auth");
	return make("unknown");
}

const hasAbortName = (e: unknown): boolean =>
	typeof e === "object" && e !== null && (e as { name?: unknown }).name === "AbortError";

export function isAbortError(err: unknown): boolean {
	if (hasAbortName(err)) return true;
	return typeof err === "object" && err !== null && hasAbortName((err as { cause?: unknown }).cause);
}
