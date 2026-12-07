import { createAnthropic } from "@ai-sdk/anthropic";
import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { createOpenAI } from "@ai-sdk/openai";
import type { LanguageModel, streamText } from "ai";
import { CONTRACT } from "../contract";
import type { TokenKeeper } from "./chatgptAuth";
import { nodeFetch } from "./nodeFetch";
import { createPlanFetch } from "./planFetch";

export type Provider = "openai" | "anthropic" | "google";
export interface ApiKeys {
	openai: string;
	anthropic: string;
	google: string;
	openaiPlan?: TokenKeeper;
	// Model slugs the ChatGPT plan offers; set with openaiPlan.
	openaiPlanModels?: string[];
}
export type ProviderOptions = NonNullable<Parameters<typeof streamText>[0]["providerOptions"]>;

export class ConfigError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ConfigError";
	}
}

export function providerOf(modelId: string): Provider {
	if (modelId.startsWith("gpt-")) return "openai";
	if (modelId.startsWith("claude-")) return "anthropic";
	if (modelId.startsWith("gemini-")) return "google";
	throw new ConfigError(`Unsupported model name: ${modelId}`);
}

type Factory = (id: string) => LanguageModel;
const cache = new Map<string, Factory>();

function factoryFor(provider: Provider, apiKey: string): Factory {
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
 * The cheap model for summaries. `planModels` is the ChatGPT plan's list when
 * the OpenAI model runs on the plan: gpt-6-luna only if the plan offers it,
 * else the selected model itself.
 */
export function pickSummarizer(modelId: string, planModels?: string[]): string {
	switch (providerOf(modelId)) {
		case "anthropic":
			return "claude-haiku-4-5";
		case "openai":
			return !planModels || planModels.includes("gpt-6-luna") ? "gpt-6-luna" : modelId;
		case "google":
			return "gemini-3.5-flash-lite";
	}
}
