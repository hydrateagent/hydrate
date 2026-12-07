import type { ModelMessage } from "ai";
import { CONTRACT } from "../contract";
import { estimateMessagesTokens } from "./tokens";

// Port of microcompact / find_safe_boundary in src/context_assembler.py.
// Only tools whose results can be re-derived by calling them again.
export const CLEARABLE_TOOLS: ReadonlySet<string> = new Set([
	"readFile",
	"search_project",
	"context_search",
	"readImage",
	"fetchImage",
]);

const KEEP_RECENT_TOOL_RESULTS = 3;

type ToolMessage = Extract<ModelMessage, { role: "tool" }>;

const isToolMessage = (m: ModelMessage): boolean => m.role === "tool";

type Loose = Record<string, unknown>;

const asLoose = (v: unknown): Loose | null =>
	v !== null && typeof v === "object" ? (v as Loose) : null;

function resultParts(m: ModelMessage): Loose[] {
	const content: unknown = m.content;
	if (!Array.isArray(content)) return [];
	const parts: Loose[] = [];
	for (const raw of content as unknown[]) {
		const p = asLoose(raw);
		if (p?.type === "tool-result") parts.push(p);
	}
	return parts;
}

// Mirrors Python: strings are skipped when already the placeholder or no longer
// than it (character length); structured (list) content is always clearable.
function worthClearing(output: unknown): boolean {
	const placeholder = CONTRACT.notices.clearedToolResult;
	const o = asLoose(output);
	if (!o) return false;
	switch (o.type) {
		case "text":
		case "error-text":
			if (typeof o.value !== "string") return false;
			return o.value !== placeholder && o.value.length > placeholder.length;
		case "json":
		case "error-json":
			return (JSON.stringify(o.value) ?? "").length > placeholder.length;
		case "content":
			return true;
		default:
			return false;
	}
}

export function microcompact(messages: ModelMessage[]): { messages: ModelMessage[]; clearedTokens: number } {
	const out = [...messages];
	const toolIdx: number[] = [];
	let lastAssistant = -1;
	out.forEach((m, i) => {
		if (isToolMessage(m)) toolIdx.push(i);
		if (m.role === "assistant") lastAssistant = i;
	});
	if (toolIdx.length === 0) return { messages: out, clearedTokens: 0 };

	const protectedIdx = new Set<number>(toolIdx.slice(-KEEP_RECENT_TOOL_RESULTS));
	for (const i of toolIdx) if (i > lastAssistant) protectedIdx.add(i);

	let clearedTokens = 0;
	for (const i of toolIdx) {
		if (protectedIdx.has(i)) continue;
		const msg = out[i];
		const parts = resultParts(msg);
		const clearable = parts.filter((p) => typeof p.toolName === "string" && CLEARABLE_TOOLS.has(p.toolName) && worthClearing(p.output));
		if (clearable.length === 0) continue;
		clearedTokens += estimateMessagesTokens([msg]);
		out[i] = {
			...msg,
			content: (msg.content as unknown as Loose[]).map((p) =>
				clearable.includes(p)
					? { ...p, output: { type: "text", value: CONTRACT.notices.clearedToolResult } }
					: p,
			),
		} as ToolMessage;
	}
	return { messages: out, clearedTokens };
}

/** Largest i >= 1 with messages[i:] >= tail long and messages[i] not a tool message. */
export function findSafeBoundary(messages: ModelMessage[], tail: number): number {
	let i = Math.max(1, messages.length - tail);
	while (i > 1 && isToolMessage(messages[i])) i--;
	return i;
}
