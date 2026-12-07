import type { TokenKeeper } from "./agent/llm/chatgptAuth";
import { normalizeBaseUrl, type ApiKeys } from "./agent/llm/providers";
import type { PlanModel } from "./agent/llm/planModels";
import type { OpenaiSource } from "./models";

export interface KeySettings {
	openaiSource: OpenaiSource;
	openaiApiKey?: string;
	anthropicApiKey?: string;
	googleApiKey?: string;
	chatgptPlanModels?: PlanModel[];
	customProviderEnabled?: boolean;
	customBaseUrl?: string;
	customModel?: string;
	customApiKey?: string;
	customContextWindow?: number;
	customSupportsImages?: boolean;
}

/**
 * Provider credentials for one request. With the ChatGPT plan selected,
 * OpenAI models always go through the keeper (signed in or not) and the
 * API key is never passed; when signed out, the keeper fails with
 * "Sign in with ChatGPT in Settings → Hydrate."
 */
export function providerKeys(settings: KeySettings, keeper: TokenKeeper): ApiKeys {
	const plan = settings.openaiSource === "chatgptPlan";
	const customBaseUrl = normalizeBaseUrl(settings.customBaseUrl ?? "");
	const customModel = (settings.customModel ?? "").trim();
	return {
		openai: plan ? "" : (settings.openaiApiKey ?? ""),
		anthropic: settings.anthropicApiKey ?? "",
		google: settings.googleApiKey ?? "",
		...(settings.customProviderEnabled && customBaseUrl && customModel
			? { custom: { baseUrl: customBaseUrl, apiKey: (settings.customApiKey ?? "").trim(), model: customModel } }
			: {}),
		...(plan
			? {
					openaiPlan: keeper,
					openaiPlanModels: (settings.chatgptPlanModels ?? []).map((m) => m.slug),
				}
			: {}),
	};
}
