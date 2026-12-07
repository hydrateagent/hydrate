import type { ModelMessage } from "ai";
import type { ContextStatus } from "../../components/HydrateView/backendTypes";
import type { ResolvedLimits } from "../limits";

// Port of the estimation / status math in src/model_limits.py.
const BYTES_PER_TOKEN = 4;
const IMAGE_TOKEN_ESTIMATE = 1_000;

const encoder = new TextEncoder();

export function estimateTokens(text: string): number {
	if (!text) return 0;
	return Math.max(1, Math.floor(encoder.encode(text).length / BYTES_PER_TOKEN));
}

const isImageMedia = (mediaType: unknown): boolean =>
	typeof mediaType === "string" && mediaType.startsWith("image");

function estimateJson(value: unknown): number {
	return estimateTokens(JSON.stringify(value) ?? "");
}

type Loose = Record<string, unknown>;

const asLoose = (v: unknown): Loose | null =>
	v !== null && typeof v === "object" ? (v as Loose) : null;

const asString = (v: unknown): string => (typeof v === "string" ? v : "");

function estimateToolOutput(output: unknown): number {
	const o = asLoose(output);
	if (!o) return 0;
	switch (o.type) {
		case "text":
		case "error-text":
			return estimateTokens(asString(o.value));
		case "json":
		case "error-json":
			return estimateJson(o.value);
		case "execution-denied":
			return estimateTokens(asString(o.reason));
		case "content":
			return Array.isArray(o.value)
				? (o.value as unknown[]).reduce<number>((sum, item) => sum + estimateContentItem(item), 0)
				: 0;
		default:
			return 0;
	}
}

function estimateContentItem(item: unknown): number {
	const i = asLoose(item);
	switch (i?.type) {
		case "text":
			return estimateTokens(asString(i?.text));
		case "image-data":
		case "image-url":
		case "image-file-id":
		case "image-file-reference":
			return IMAGE_TOKEN_ESTIMATE;
		case "file":
		case "file-data":
		case "file-url":
		case "file-id":
		case "file-reference":
			return isImageMedia(i?.mediaType) ? IMAGE_TOKEN_ESTIMATE : 0;
		default:
			return 0;
	}
}

function estimatePart(part: unknown): number {
	const p = asLoose(part);
	switch (p?.type) {
		case "text":
		case "reasoning":
			return estimateTokens(asString(p?.text));
		case "image":
			return IMAGE_TOKEN_ESTIMATE;
		case "file":
			return isImageMedia(p?.mediaType) ? IMAGE_TOKEN_ESTIMATE : 0;
		case "tool-call":
			return estimateTokens(asString(p?.toolName) + (JSON.stringify(p?.input) ?? ""));
		case "tool-result":
			return estimateToolOutput(p?.output);
		default:
			return 0;
	}
}

function estimateMessageTokens(message: ModelMessage): number {
	const content: unknown = message.content;
	if (typeof content === "string") return estimateTokens(content);
	if (Array.isArray(content)) return (content as unknown[]).reduce<number>((sum, p) => sum + estimatePart(p), 0);
	return 0;
}

export function estimateMessagesTokens(messages: ModelMessage[]): number {
	return messages.reduce((sum, m) => sum + estimateMessageTokens(m), 0);
}

export function calculateContextStatus(estimated: number, limits: ResolvedLimits): ContextStatus {
	const percentLeft = Math.max(0, (100 * (limits.effective - estimated)) / limits.effective);
	return {
		estimated_tokens: estimated,
		percent_left: Math.round(percentLeft * 10) / 10,
		above_warning: estimated >= limits.warning,
		above_autocompact: estimated >= limits.autocompact,
	};
}
