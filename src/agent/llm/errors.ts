import { APICallError, RetryError } from "ai";

export type ProviderErrorType = "prompt_too_long" | "rate_limit" | "overloaded" | "auth" | "unknown";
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
	unknown:
		"Sorry, an unexpected error occurred while processing your request. Please try again — the details are in the server logs.",
};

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

export function classifyProviderError(err: unknown): ProviderErrorInfo {
	const inner = unwrap(err);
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
