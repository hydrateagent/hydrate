import type { ModelMessage } from "ai";
import type { ToolResult } from "../../components/HydrateView/backendTypes";
import type { ImageToolResult } from "../../imageTools";
import { CONTRACT } from "../contract";

// Ports of src/tool_result_limits.py, src/image_results.py and the tool-result
// handling in agent.py (run_agent, _fill_orphan_tool_results).

const TOOL_RESULT_HARD_CAP_CHARS = 60_000;
const MAX_IMAGE_B64_CHARS = 2_000_000;
const SUPPORTED_MEDIA_TYPES = ["image/gif", "image/jpeg", "image/png", "image/webp"];

type ToolMessage = Extract<ModelMessage, { role: "tool" }>;
type ToolOutput = Extract<ToolMessage["content"][number], { type: "tool-result" }>["output"];

function isImageResult(v: unknown): v is ImageToolResult {
	if (typeof v !== "object" || v === null) return false;
	const o = v as Record<string, unknown>;
	return o.type === "image" && typeof o.mime_type === "string" && typeof o.data === "string";
}

function stringify(value: unknown): string {
	if (typeof value === "string") return value;
	return JSON.stringify(value) ?? String(value);
}

export function capToolResultText(value: unknown): string {
	const text = stringify(value);
	const cap = TOOL_RESULT_HARD_CAP_CHARS;
	if (text.length <= cap) return text;
	let end = cap;
	const last = text.charCodeAt(end - 1);
	if (last >= 0xd800 && last <= 0xdbff) end--; // drop a lone high surrogate at the cut
	const notice = CONTRACT.notices.toolResultTruncatedSuffix
		.split("{length}")
		.join(String(text.length))
		.split("{cap}")
		.join(String(cap));
	return text.slice(0, end) + notice;
}

function pointerText(img: ImageToolResult): string {
	return CONTRACT.imageTexts.toolPointer
		.split("{source}")
		.join(img.source || "image")
		.split("{mime}")
		.join(img.mime_type)
		.concat(img.note ? ` ${img.note}` : "");
}

function toolMessage(toolCallId: string, toolName: string, output: ToolOutput): ToolMessage {
	return { role: "tool", content: [{ type: "tool-result", toolCallId, toolName, output }] };
}

export function buildToolResultMessages(
	results: ToolResult[],
	pendingCalls: { toolCallId: string; toolName: string }[],
	modelId: string,
): ModelMessage[] {
	const names = new Map(pendingCalls.map((c) => [c.toolCallId, c.toolName]));
	const out: ModelMessage[] = [];
	// Tool messages must stay contiguous right after the assistant turn (Anthropic rejects
	// a user message between tool_use and its tool_result), so error notes go after them.
	const errors: ModelMessage[] = [];
	const companions: ImageToolResult[] = [];

	for (const res of results) {
		const r = res as Partial<ToolResult> | null;
		if (!r || typeof r.id !== "string" || !("result" in r) || !names.has(r.id)) {
			errors.push({ role: "user", content: `Error processing tool result: ${JSON.stringify(res)}` });
			continue;
		}
		const toolName = names.get(r.id) as string;
		const value = r.result;
		if (!isImageResult(value)) {
			out.push(toolMessage(r.id, toolName, { type: "text", value: capToolResultText(value) }));
			continue;
		}
		const source = value.source || "image";
		if (!SUPPORTED_MEDIA_TYPES.includes(value.mime_type)) {
			out.push(
				toolMessage(r.id, toolName, {
					type: "text",
					value: `[Image ${source} has unsupported media type ${value.mime_type}; supported: ${SUPPORTED_MEDIA_TYPES.join(", ")}.]`,
				}),
			);
		} else if (value.data.length > MAX_IMAGE_B64_CHARS) {
			out.push(
				toolMessage(r.id, toolName, {
					type: "text",
					value: `[Image ${source} is too large to return (${value.data.length} base64 chars > ${MAX_IMAGE_B64_CHARS}). Ask the user to attach a smaller version to the chat.]`,
				}),
			);
		} else if (modelId.startsWith("claude-") || modelId.startsWith("gemini-")) {
			out.push(
				toolMessage(r.id, toolName, {
					type: "content",
					value: [
						{ type: "file", mediaType: value.mime_type, data: { type: "data", data: value.data } },
						{ type: "text", text: pointerText(value) },
					],
				}),
			);
		} else {
			out.push(toolMessage(r.id, toolName, { type: "text", value: pointerText(value) }));
			companions.push(value);
		}
	}

	out.push(...errors);
	if (companions.length > 0) {
		out.push({
			role: "user",
			content: [
				{ type: "text", text: CONTRACT.imageTexts.companionHeader },
				...companions.map((img) => ({
					type: "file" as const,
					mediaType: img.mime_type,
					data: { type: "data" as const, data: img.data },
				})),
			],
		});
	}
	return out;
}

export function fillOrphanToolResults(messages: ModelMessage[], providedIds: Set<string>): ModelMessage[] {
	let lastAssistant = -1;
	for (let i = messages.length - 1; i >= 0; i--) {
		if (messages[i].role === "assistant") {
			lastAssistant = i;
			break;
		}
	}
	if (lastAssistant < 0) return [...messages];
	const content = messages[lastAssistant].content;
	const calls = Array.isArray(content) ? content.filter((p) => p.type === "tool-call") : [];
	if (calls.length === 0) return [...messages];

	const satisfied = new Set(providedIds);
	// Tool results must stay contiguous after the assistant turn, so cancelled fills
	// go after the existing tool block rather than after any trailing companion message.
	let insertAt = lastAssistant + 1;
	for (let i = lastAssistant + 1; i < messages.length; i++) {
		const m = messages[i];
		if (m.role !== "tool") continue;
		for (const p of m.content) if (p.type === "tool-result") satisfied.add(p.toolCallId);
	}
	while (insertAt < messages.length && messages[insertAt].role === "tool") insertAt++;

	const fills: ModelMessage[] = [];
	for (const c of calls) {
		if (c.toolCallId && !satisfied.has(c.toolCallId)) {
			fills.push(toolMessage(c.toolCallId, c.toolName, { type: "text", value: CONTRACT.notices.cancelledTool }));
		}
	}
	if (fills.length === 0) return [...messages];
	return [...messages.slice(0, insertAt), ...fills, ...messages.slice(insertAt)];
}
