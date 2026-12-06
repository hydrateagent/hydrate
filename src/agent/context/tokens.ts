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

function estimateToolOutput(output: any): number {
	if (!output || typeof output !== "object") return 0;
	switch (output.type) {
		case "text":
		case "error-text":
			return estimateTokens(output.value ?? "");
		case "json":
		case "error-json":
			return estimateJson(output.value);
		case "execution-denied":
			return estimateTokens(output.reason ?? "");
		case "content":
			return Array.isArray(output.value)
				? (output.value as any[]).reduce((sum, item) => sum + estimateContentItem(item), 0)
				: 0;
		default:
			return 0;
	}
}

function estimateContentItem(item: any): number {
	switch (item?.type) {
		case "text":
			return estimateTokens(item.text ?? "");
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
			return isImageMedia(item.mediaType) ? IMAGE_TOKEN_ESTIMATE : 0;
		default:
			return 0;
	}
}

function estimatePart(part: any): number {
	switch (part?.type) {
		case "text":
		case "reasoning":
			return estimateTokens(part.text ?? "");
		case "image":
			return IMAGE_TOKEN_ESTIMATE;
		case "file":
			return isImageMedia(part.mediaType) ? IMAGE_TOKEN_ESTIMATE : 0;
		case "tool-call":
			return estimateTokens((part.toolName ?? "") + (JSON.stringify(part.input) ?? ""));
		case "tool-result":
			return estimateToolOutput(part.output);
		default:
			return 0;
	}
}

function estimateMessageTokens(message: ModelMessage): number {
	const content: unknown = message.content;
	if (typeof content === "string") return estimateTokens(content);
	if (Array.isArray(content)) return content.reduce((sum, p) => sum + estimatePart(p), 0);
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
