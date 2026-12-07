import { createAnthropic } from "@ai-sdk/anthropic";
import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { createOpenAI } from "@ai-sdk/openai";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import type { LanguageModel, streamText } from "ai";
import { undatedId } from "../../modelLimits";
import { CONTRACT } from "../contract";
import type { TokenKeeper } from "./chatgptAuth";
import { nodeFetch } from "./nodeFetch";
import { createPlanFetch } from "./planFetch";

export type Provider = "openai" | "anthropic" | "google" | "custom";
export interface ApiKeys {
	openai: string;
	anthropic: string;
	google: string;
	openaiPlan?: TokenKeeper;
	// Model slugs the ChatGPT plan offers; set with openaiPlan.
	openaiPlanModels?: string[];
	// Model ids each provider's saved list offers; absent for a provider with no list.
	catalogModels?: Partial<Record<"openai" | "anthropic" | "google", string[]>>;
	// An OpenAI-compatible endpoint; set when the custom provider is configured.
	custom?: { baseUrl: string; apiKey: string; model: string };
}
export type ProviderOptions = NonNullable<Parameters<typeof streamText>[0]["providerOptions"]>;

export class ConfigError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ConfigError";
	}
}

export const CUSTOM_PREFIX = "custom:";
export const customModelId = (model: string): string => `${CUSTOM_PREFIX}${model}`;
export const isCustomModel = (id: string): boolean => id.startsWith(CUSTOM_PREFIX);

export const CUSTOM_CONFIG_ERROR = "Set a base URL and model for the custom provider in Settings → Hydrate.";

/** Trims the URL and drops a trailing slash and a trailing `/chat/completions`. */
export function normalizeBaseUrl(url: string): string {
	return url
		.trim()
		.replace(/\/+$/, "")
		.replace(/\/chat\/completions$/, "")
		.replace(/\/+$/, "");
}

export function providerOf(modelId: string): Provider {
	if (isCustomModel(modelId)) return "custom";
	if (modelId.startsWith("gpt-")) return "openai";
	if (modelId.startsWith("claude-")) return "anthropic";
	if (modelId.startsWith("gemini-")) return "google";
	throw new ConfigError(`Unsupported model name: ${modelId}`);
}

type Factory = (id: string) => LanguageModel;
const cache = new Map<string, Factory>();

function factoryFor(provider: Exclude<Provider, "custom">, apiKey: string): Factory {
	const key = `${provider}\0${apiKey}`;
	let f = cache.get(key);
	if (!f) {
		const settings = { apiKey, fetch: nodeFetch };
		// openai(id) is the Responses API model in @ai-sdk/openai v4.
		f =
			provider === "openai"
				? createOpenAI(settings)
				: provider === "anthropic"
					? createAnthropic(settings)
					: createGoogleGenerativeAI(settings);
		cache.set(key, f);
	}
	return f;
}

function customFactoryFor(baseUrl: string, apiKey: string): Factory {
	const key = `custom\0${baseUrl}\0${apiKey}`;
	let f = cache.get(key);
	if (!f) {
		// No apiKey ⇒ no Authorization header.
		f = createOpenAICompatible({ name: "custom", baseURL: baseUrl, apiKey: apiKey || undefined, fetch: nodeFetch });
		cache.set(key, f);
	}
	return f;
}

const planFactories = new WeakMap<TokenKeeper, Factory>();

function planFactoryFor(keeper: TokenKeeper): Factory {
	let f = planFactories.get(keeper);
	if (!f) {
		f = createOpenAI({ apiKey: "chatgpt-plan", fetch: createPlanFetch(keeper) });
		planFactories.set(keeper, f);
	}
	return f;
}

export function getModel(modelId: string, keys: ApiKeys): LanguageModel {
	const provider = providerOf(modelId);
	if (provider === "openai" && keys.openaiPlan) return planFactoryFor(keys.openaiPlan)(modelId);
	if (provider === "custom") {
		const c = keys.custom;
		const baseUrl = c ? normalizeBaseUrl(c.baseUrl) : "";
		if (!c || !baseUrl) throw new ConfigError(CUSTOM_CONFIG_ERROR);
		return customFactoryFor(baseUrl, c.apiKey)(modelId.slice(CUSTOM_PREFIX.length));
	}
	const apiKey = keys[provider];
	if (!apiKey) throw new ConfigError(CONTRACT.configErrors[provider]);
	return factoryFor(provider, apiKey)(modelId);
}

export function usesPlan(modelId: string, keys: ApiKeys): boolean {
	return !!keys.openaiPlan && providerOf(modelId) === "openai";
}

export function providerOptionsFor(modelId: string, opts: { plan: boolean } = { plan: false }): ProviderOptions {
	switch (providerOf(modelId)) {
		case "openai":
			return {
				openai: {
					store: false,
					reasoningEffort: "medium",
					include: ["reasoning.encrypted_content"],
					...(opts.plan ? { systemMessageMode: "developer" as const } : {}),
				},
			};
		case "google":
			return { google: { thinkingConfig: { includeThoughts: true } } };
		default:
			return {};
	}
}

/**
 * The cheap model for summaries. `available` is the list of model ids the
 * user can use for this provider (the ChatGPT plan's slugs or the provider's
 * saved list); when given, the cheap id is used only if it is in it, else the
 * selected model itself. Without a list the cheap id is used.
 */
export function pickSummarizer(modelId: string, available?: string[]): string {
	// A listed dated id (`claude-haiku-4-5-20251001`) stands in for its undated id.
	const cheap = (id: string) =>
		!available ? id : available.includes(id) ? id : available.find((a) => undatedId(a) === id) ?? modelId;
	switch (providerOf(modelId)) {
		case "anthropic":
			return cheap("claude-haiku-4-5");
		case "openai":
			return cheap("gpt-6-luna");
		case "google":
			return cheap("gemini-3.5-flash-lite");
		case "custom":
			return modelId;
	}
}

/** Model ids the summarizer may pick from: the plan's slugs on the plan, else the provider's saved list; undefined when there is none. */
export function availableModels(modelId: string, keys: ApiKeys): string[] | undefined {
	if (usesPlan(modelId, keys)) return keys.openaiPlanModels ?? [];
	const provider = providerOf(modelId);
	return provider === "custom" ? undefined : keys.catalogModels?.[provider];
}
