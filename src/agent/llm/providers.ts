import { createAnthropic } from "@ai-sdk/anthropic";
import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { createOpenAI } from "@ai-sdk/openai";
import type { LanguageModel, streamText } from "ai";
import { CONTRACT } from "../contract";
import { nodeFetch } from "./nodeFetch";

export type Provider = "openai" | "anthropic" | "google";
export interface ApiKeys {
	openai: string;
	anthropic: string;
	google: string;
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

export function getModel(modelId: string, keys: ApiKeys): LanguageModel {
	const provider = providerOf(modelId);
	const apiKey = keys[provider];
	if (!apiKey) throw new ConfigError(CONTRACT.configErrors[provider]);
	return factoryFor(provider, apiKey)(modelId);
}

export function providerOptionsFor(modelId: string): ProviderOptions {
	switch (providerOf(modelId)) {
		case "openai":
			return {
				openai: {
					store: false,
					reasoningEffort: "medium",
					include: ["reasoning.encrypted_content"],
				},
			};
		case "google":
			return { google: { thinkingConfig: { includeThoughts: true } } };
		default:
			return {};
	}
}

export function pickSummarizer(modelId: string): string {
	switch (providerOf(modelId)) {
		case "anthropic":
			return "claude-haiku-4-5";
		case "openai":
			return "gpt-6-luna";
		case "google":
			return "gemini-3.5-flash-lite";
	}
}
