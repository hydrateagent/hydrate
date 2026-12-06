import type { ModelMessage } from "ai";

// Port of apply_cache_annotations in src/cache_annotations.py (backend).
//
// Two ephemeral breakpoints (Anthropic allows four): the system message, which
// given Anthropic's tools -> system -> messages ordering also caches the tool
// definitions, and a rolling breakpoint on the last text-bearing user /
// assistant / tool message so the stable prefix is re-read from cache each turn.
// Applied per call and never persisted into history; only call it when the
// model's provider is "anthropic".
//
// @ai-sdk/anthropic reads `providerOptions.anthropic.cacheControl` (and the
// snake_case alias): message-level options land on the system block, part-level
// options on the matching content block, including `tool-result` parts. Task 19's
// live check confirms `cacheReadTokens > 0` on step 2.

type ProviderOptions = NonNullable<ModelMessage["providerOptions"]>;
type Part = { type: string; providerOptions?: ProviderOptions } & Record<string, unknown>;

const CACHE_CONTROL = { type: "ephemeral" } as const;

function stripCache(po: ProviderOptions | undefined): ProviderOptions | undefined {
	if (!po) return po;
	const { anthropic, ...rest } = po;
	if (anthropic) {
		const { cacheControl: _a, cache_control: _b, ...keep } = anthropic as Record<string, unknown>;
		if (Object.keys(keep).length > 0) (rest as ProviderOptions).anthropic = keep as ProviderOptions[string];
	}
	return Object.keys(rest).length > 0 ? rest : undefined;
}

function withCache(po: ProviderOptions | undefined): ProviderOptions {
	return { ...po, anthropic: { ...po?.anthropic, cacheControl: { ...CACHE_CONTROL } } } as ProviderOptions;
}

function setOptions<T extends { providerOptions?: ProviderOptions }>(obj: T, po: ProviderOptions | undefined): T {
	const { providerOptions: _drop, ...rest } = obj;
	return (po ? { ...rest, providerOptions: po } : rest) as T;
}

// Copy of a part with stale cache control stripped (part level, plus the
// tool-result output levels the SDK also reads).
function cleanPart(part: Part): Part {
	let out = setOptions(part, stripCache(part.providerOptions));
	const output = out.output as ({ providerOptions?: ProviderOptions; value?: unknown } & Record<string, unknown>) | undefined;
	if (out.type === "tool-result" && output && typeof output === "object") {
		let cleaned = setOptions(output, stripCache(output.providerOptions));
		if (Array.isArray(cleaned.value)) {
			cleaned = { ...cleaned, value: (cleaned.value as Part[]).map((v) => setOptions(v, stripCache(v.providerOptions))) };
		}
		out = { ...out, output: cleaned };
	}
	return out;
}

function toolResultHasText(output: unknown): boolean {
	if (!output || typeof output !== "object") return false;
	const o = output as { type?: string; value?: unknown };
	switch (o.type) {
		case "text":
		case "error-text":
			return typeof o.value === "string" && o.value.length > 0;
		case "json":
		case "error-json":
			return o.value !== undefined;
		case "content":
			return Array.isArray(o.value) && o.value.some((v: { type?: string; text?: string }) => v?.type === "text" && !!v.text);
		default:
			return false;
	}
}

function partHasText(part: Part): boolean {
	if (part.type === "text") return typeof part.text === "string" && part.text.length > 0;
	if (part.type === "tool-result") return toolResultHasText(part.output);
	return false;
}

export function annotateCacheBreakpoints(messages: ModelMessage[]): ModelMessage[] {
	// Copy-on-write: every message and part on the cleaned path is a fresh object.
	const out: ModelMessage[] = messages.map((m) => {
		const cleaned = setOptions(m, stripCache(m.providerOptions));
		return Array.isArray(cleaned.content)
			? ({ ...cleaned, content: (cleaned.content as Part[]).map(cleanPart) } as ModelMessage)
			: cleaned;
	});

	const first = out.find((m) => m.role === "system");
	if (first && typeof first.content === "string" && first.content.length > 0) {
		out[out.indexOf(first)] = { ...first, providerOptions: withCache(first.providerOptions) };
	}

	for (let i = out.length - 1; i >= 0; i--) {
		const m = out[i];
		if (m.role === "system") continue;
		if (typeof m.content === "string") {
			if (m.content.length === 0) continue;
			const part: Part = { type: "text", text: m.content, providerOptions: withCache(undefined) };
			out[i] = { ...m, content: [part] } as ModelMessage;
			break;
		}
		const parts = [...(m.content as Part[])];
		let target = -1;
		for (let j = parts.length - 1; j >= 0; j--) {
			if (partHasText(parts[j])) {
				target = j;
				break;
			}
		}
		if (target < 0) continue;
		parts[target] = { ...parts[target], providerOptions: withCache(parts[target].providerOptions) };
		out[i] = { ...m, content: parts } as ModelMessage;
		break;
	}
	return out;
}
