import { streamText } from "ai";
import type { LanguageModel, LanguageModelUsage, ModelMessage, ToolSet } from "ai";
import { annotateCacheBreakpoints } from "./context/cacheControl";
import { CONTRACT } from "./contract";
import { providerOf, providerOptionsFor, type Provider } from "./llm/providers";

export interface StepUsage {
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens: number;
	cacheWriteTokens: number;
}
export interface StepResult {
	/** Assistant messages only: never contains role "tool" messages. */
	responseMessages: ModelMessage[];
	toolCalls: { toolCallId: string; toolName: string; input: unknown }[];
	text: string;
	thinking: string;
	truncated: boolean;
	usage: StepUsage | null;
}

type Part = { type: string; text?: string; providerOptions?: object; providerMetadata?: object } & Record<
	string,
	unknown
>;

function isForeign(part: Part, provider: Provider): boolean {
	const keys = [
		...Object.keys(part.providerOptions ?? {}),
		...Object.keys(part.providerMetadata ?? {}),
	];
	return keys.length > 0 && !keys.includes(provider);
}

/**
 * Drops reasoning parts that carry provider keys none of which is `provider`
 * (their signatures/item ids are meaningless, or rejected, by another provider).
 * Reasoning with no provider keys is kept. Text and tool-call parts are never
 * dropped; assistant messages left empty (and without tool calls) are removed.
 */
export function stripForeignReasoning(messages: ModelMessage[], provider: Provider): ModelMessage[] {
	const out: ModelMessage[] = [];
	for (const m of messages) {
		if (m.role !== "assistant" || !Array.isArray(m.content)) {
			out.push(m);
			continue;
		}
		const kept = (m.content as Part[]).filter((p) => !(p.type === "reasoning" && isForeign(p, provider)));
		if (kept.length === m.content.length) {
			out.push(m);
		} else if (kept.length > 0) {
			out.push({ ...m, content: kept } as ModelMessage);
		}
	}
	return out;
}

function withoutOpenaiKey(p: Part): Part {
	const out: Part = { ...p };
	for (const field of ["providerOptions", "providerMetadata"] as const) {
		const v = p[field] as Record<string, unknown> | undefined;
		if (!v || !("openai" in v)) continue;
		const { openai: _drop, ...rest } = v;
		if (Object.keys(rest).length > 0) out[field] = rest;
		else delete out[field];
	}
	return out;
}

const hasOpenaiKey = (p: Part): boolean =>
	"openai" in ((p.providerOptions ?? {}) as object) || "openai" in ((p.providerMetadata ?? {}) as object);

/**
 * For a change of OpenAI account (API key ↔ ChatGPT plan): drops OpenAI
 * reasoning parts (item ids and encrypted content belong to the other
 * account) and removes OpenAI provider data from the other assistant parts.
 * Other providers' data is kept. Assistant messages left empty are removed.
 */
export function stripOpenaiState(messages: ModelMessage[]): ModelMessage[] {
	const out: ModelMessage[] = [];
	for (const m of messages) {
		if (m.role !== "assistant" || !Array.isArray(m.content)) {
			out.push(m);
			continue;
		}
		const parts = m.content as Part[];
		if (!parts.some(hasOpenaiKey)) {
			out.push(m);
			continue;
		}
		const kept = parts
			.filter((p) => !(p.type === "reasoning" && hasOpenaiKey(p)))
			.map((p) => (hasOpenaiKey(p) ? withoutOpenaiKey(p) : p));
		if (kept.length > 0) out.push({ ...m, content: kept } as ModelMessage);
	}
	return out;
}

function abortError(): Error {
	const e = new Error("The operation was aborted");
	e.name = "AbortError";
	return e;
}

function mapUsage(u: LanguageModelUsage): StepUsage | null {
	const d = u.inputTokenDetails;
	const all = [u.inputTokens, u.outputTokens, d?.cacheReadTokens, d?.cacheWriteTokens];
	if (all.every((v) => v === undefined)) return null;
	return {
		inputTokens: u.inputTokens ?? 0,
		outputTokens: u.outputTokens ?? 0,
		cacheReadTokens: d?.cacheReadTokens ?? 0,
		cacheWriteTokens: d?.cacheWriteTokens ?? 0,
	};
}

function appendNotice(messages: ModelMessage[], notice: string): ModelMessage[] {
	const out = [...messages];
	let i = out.length - 1;
	while (i >= 0 && out[i].role !== "assistant") i--;
	if (i < 0) return [...out, { role: "assistant", content: [{ type: "text", text: notice }] }];
	const msg = out[i];
	const parts: Part[] =
		typeof msg.content === "string"
			? [{ type: "text", text: msg.content }]
			: (msg.content as Part[]).map((p) => ({ ...p }));
	let idx = -1;
	for (let k = parts.length - 1; k >= 0; k--) {
		if (parts[k].type === "text") {
			idx = k;
			break;
		}
	}
	if (idx >= 0) parts[idx] = { ...parts[idx], text: (parts[idx].text ?? "") + notice };
	else parts.push({ type: "text", text: notice });
	out[i] = { ...msg, content: parts } as ModelMessage;
	return out;
}

export async function runStep(opts: {
	model: LanguageModel;
	modelId: string;
	plan?: boolean;
	messages: ModelMessage[];
	tools: ToolSet;
	maxOutputTokens: number;
	signal: AbortSignal;
	onTextDelta?: (d: string) => void;
	onThinkingDelta?: (d: string) => void;
}): Promise<StepResult> {
	const provider = providerOf(opts.modelId);
	let messages = stripForeignReasoning(opts.messages, provider);
	if (provider === "anthropic") messages = annotateCacheBreakpoints(messages);

	// One model step, no stopWhen. maxRetries: 2 matches the old backend clients
	// (transient 429/5xx retried twice); the SDK never retries a non-retryable
	// 400 such as prompt-too-long, so the caller's PTL recovery is unaffected.
	// Exhausted retries throw a RetryError; classifyProviderError unwraps lastError.
	const result = streamText({
		model: opts.model,
		messages,
		tools: opts.tools,
		maxOutputTokens: opts.maxOutputTokens,
		providerOptions: providerOptionsFor(opts.modelId, { plan: !!opts.plan }),
		abortSignal: opts.signal,
		maxRetries: 2,
		allowSystemInMessages: true,
		onError: () => {}, // errors surface as stream parts; the SDK default would log the full error (message text)
	});

	let text = "";
	let thinking = "";
	let aborted = false;
	const toolCalls: StepResult["toolCalls"] = [];
	for await (const part of result.fullStream) {
		switch (part.type) {
			case "text-delta":
				text += part.text;
				opts.onTextDelta?.(part.text);
				break;
			case "reasoning-delta":
				thinking += part.text;
				opts.onThinkingDelta?.(part.text);
				break;
			case "tool-call":
				toolCalls.push({ toolCallId: part.toolCallId, toolName: part.toolName, input: part.input });
				break;
			case "error":
				throw part.error;
			case "abort":
				aborted = true;
				break;
		}
	}
	if (aborted || opts.signal.aborted) throw abortError();

	const finishReason = await result.finishReason;
	const response = await result.response;
	const usage = mapUsage(await result.usage);

	const truncated = finishReason === "length";
	// Our tools have no execute, so any tool message here is the SDK's own error-text
	// result for an invalid call (unparsable input). Drop it: the plugin's dispatcher
	// answers every call, and a second result for one id is rejected by providers.
	let responseMessages: ModelMessage[] = (response.messages as ModelMessage[]).filter((m) => m.role !== "tool");
	if (truncated) {
		const notice = CONTRACT.notices.outputTruncation;
		text += notice;
		responseMessages = appendNotice(responseMessages, notice);
	}
	return { responseMessages, toolCalls, text, thinking, truncated, usage };
}
