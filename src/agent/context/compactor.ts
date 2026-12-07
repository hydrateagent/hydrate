import type { ModelMessage } from "ai";
import { CONTRACT } from "../contract";
import { isAbortError } from "../llm/errors";
import { findSafeBoundary } from "./microcompact";

// Port of src/compactor.py (autocompact).
const KEEP_TAIL_MESSAGES = 6;
const MAX_CHARS_PER_MESSAGE = 8_000;
const MAX_TOTAL_CHARS = 400_000;
const OMITTED_MARKER = "[remaining messages omitted from summarizer input]";

export class CompactionError extends Error {
	cause?: unknown;
	constructor(message: string) {
		super(message);
		this.name = "CompactionError";
	}
}

// The wrapping template is pinned by the fixture: split the first case on its summary.
const [SUMMARY_PREFIX, SUMMARY_SUFFIX] = (() => {
	const c = CONTRACT.summaryCases[0];
	const at = c.expected.indexOf(c.summary);
	return [c.expected.slice(0, at), c.expected.slice(at + c.summary.length)];
})();

const wrapSummary = (summary: string): string => `${SUMMARY_PREFIX}${summary}${SUMMARY_SUFFIX}`;

const stringify = (v: unknown): string => {
	if (typeof v === "string") return v;
	try {
		return JSON.stringify(v) ?? "";
	} catch {
		return String(v);
	}
};

function toolOutputText(output: unknown): string {
	const o = output as { type?: string; value?: unknown } | undefined;
	if (!o || typeof o !== "object") return stringify(output);
	if (o.type === "content" && Array.isArray(o.value)) {
		return (o.value as { type?: string; text?: string }[])
			.filter((p) => p.type === "text" && typeof p.text === "string")
			.map((p) => p.text)
			.join("\n");
	}
	if (o.type === "execution-denied") return (o as { reason?: string }).reason ?? "";
	return stringify(o.value);
}

function label(role: ModelMessage["role"]): string {
	switch (role) {
		case "user":
			return "User";
		case "assistant":
			return "Assistant";
		case "tool":
			return "Tool result";
		default:
			return "System";
	}
}

function messageText(msg: ModelMessage): string {
	let text: string;
	const calls: string[] = [];
	if (typeof msg.content === "string") {
		text = msg.content;
	} else {
		const parts: string[] = [];
		for (const part of msg.content as { type: string }[]) {
			if (part.type === "text") parts.push((part as unknown as { text: string }).text);
			else if (part.type === "tool-result") parts.push(toolOutputText((part as unknown as { output: unknown }).output));
			else if (part.type === "tool-call") {
				const c = part as unknown as { toolName: string; input: unknown };
				calls.push(`${c.toolName}(${stringify(c.input)})`);
			}
			// reasoning, image, file and other parts are skipped (Python skips non-text blocks).
		}
		text = parts.join("\n");
	}
	if (calls.length) {
		const list = `[tool calls: ${calls.join(", ")}]`;
		text = text ? `${text}\n${list}` : list;
	}
	if (text.length <= MAX_CHARS_PER_MESSAGE) return text;
	let end = MAX_CHARS_PER_MESSAGE;
	const last = text.charCodeAt(end - 1);
	if (last >= 0xd800 && last <= 0xdbff) end--; // drop a lone high surrogate at the cut
	return text.slice(0, end);
}

export function renderTranscript(messages: ModelMessage[]): string {
	const lines: string[] = [];
	let total = 0;
	for (const msg of messages) {
		const entry = `${label(msg.role)}: ${messageText(msg)}`;
		total += entry.length;
		if (total > MAX_TOTAL_CHARS) {
			lines.push(OMITTED_MARKER);
			break;
		}
		lines.push(entry);
	}
	return lines.join("\n\n");
}

const abortError = () => new DOMException("Aborted", "AbortError");

/** Summarize messages[1:boundary]; return [system, summary, ...tail]. */
export async function compactMessages(
	messages: ModelMessage[],
	summarize: (prompt: string, transcript: string, signal: AbortSignal) => Promise<string>,
	signal: AbortSignal,
): Promise<ModelMessage[]> {
	if (messages.length === 0 || messages[0].role !== "system") {
		throw new CompactionError("history does not start with a system prompt");
	}
	const boundary = findSafeBoundary(messages, KEEP_TAIL_MESSAGES);
	if (boundary <= 1 || boundary >= messages.length) throw new CompactionError("nothing to compact");

	const transcript = renderTranscript(messages.slice(1, boundary));
	if (signal.aborted) throw abortError();

	let raw: string;
	try {
		raw = await summarize(CONTRACT.summarizationPrompt, transcript, signal);
	} catch (e) {
		if (isAbortError(e)) throw e;
		const err = new CompactionError(`summarizer call failed: ${e instanceof Error ? e.message : String(e)}`);
		err.cause = e;
		throw err;
	}
	const summary = (raw ?? "").trim();
	if (!summary) throw new CompactionError("summarizer returned an empty summary");

	return [messages[0], { role: "user", content: wrapSummary(summary) }, ...messages.slice(boundary)];
}
