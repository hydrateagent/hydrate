import type { TokenKeeper } from "./agent/llm/chatgptAuth";
import { normalizeBaseUrl, type ApiKeys } from "./agent/llm/providers";
import type { ProviderModels } from "./modelCatalog";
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
	providerModels?: ProviderModels;
}

/**
 * Provider credentials for one request. With the ChatGPT plan selected,
 * OpenAI models always go through the keeper (signed in or not) and the
 * API key is never passed; when signed out, the keeper fails with
 * "Sign in with ChatGPT in Settings → Hydrate."
 */
function catalogModels(settings: KeySettings, plan: boolean): ApiKeys["catalogModels"] {
	const out: NonNullable<ApiKeys["catalogModels"]> = {};
	for (const provider of ["openai", "anthropic", "google"] as const) {
		if (provider === "openai" && plan) continue;
		const models = settings.providerModels?.[provider]?.models ?? [];
		if (models.length > 0) out[provider] = models.map((m) => m.id);
	}
	return Object.keys(out).length > 0 ? out : undefined;
}

export function providerKeys(settings: KeySettings, keeper: TokenKeeper): ApiKeys {
	const plan = settings.openaiSource === "chatgptPlan";
	const customBaseUrl = normalizeBaseUrl(settings.customBaseUrl ?? "");
	const customModel = (settings.customModel ?? "").trim();
	const catalog = catalogModels(settings, plan);
	return {
		openai: plan ? "" : (settings.openaiApiKey ?? ""),
		anthropic: settings.anthropicApiKey ?? "",
		google: settings.googleApiKey ?? "",
		...(catalog ? { catalogModels: catalog } : {}),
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
