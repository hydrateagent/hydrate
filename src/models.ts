// Model picker list, selected-model validation and plan context windows.
// Pure (no obsidian imports) so it is testable; main.ts re-exports
// ALLOWED_MODELS and ModelName.
import { PROVIDER_LABEL } from "./agent/llm/keys";
import type { PlanModel } from "./agent/llm/planModels";
import { CUSTOM_PREFIX, customModelId, isCustomModel, normalizeBaseUrl, providerOf } from "./agent/llm/providers";
import type { CatalogModel } from "./agent/llm/modelLists";
import { CATALOG_PROVIDERS, customListFor, type CatalogProvider, type ProviderModels } from "./modelCatalog";
import { getModelDefaults, undatedId, type TokenLimitOverrides, type TokenLimits } from "./modelLimits";

// Current picker models. normalizeSettings upgrades saved legacy IDs to these.
export const ALLOWED_MODELS = [
	"gpt-6-luna",
	"gpt-6-sol",
	"gpt-6-astra",
	"claude-opus-5-5",
	"claude-sonnet-5",
	"claude-fable-5-1",
	"claude-haiku-4-5",
	"gemini-3.1-pro-preview",
	"gemini-3.8-flash",
	"gemini-3.5-flash-lite",
] as const;

export type ModelName = (typeof ALLOWED_MODELS)[number];

export type OpenaiSource = "apiKey" | "chatgptPlan";

const DEFAULT_MODEL = "gpt-6-luna";
const DEFAULT_CUSTOM_CONTEXT_WINDOW = 32768;

/** The settings slice these helpers read. */
export interface ModelSettings {
	selectedModel: string;
	openaiSource: OpenaiSource;
	chatgptPlanModels: PlanModel[];
	modelTokenLimits: Record<string, TokenLimitOverrides>;
	openaiApiKey?: string;
	anthropicApiKey?: string;
	googleApiKey?: string;
	customProviderEnabled?: boolean;
	customBaseUrl?: string;
	customModel?: string;
	customContextWindow?: number;
	customSupportsImages?: boolean;
	providerModels?: ProviderModels;
}

export interface ModelOption {
	id: string;
	label: string;
}

const isOpenai = (id: string) => id.startsWith("gpt-");

/** True when the ChatGPT plan is the OpenAI source but its model list has not loaded. */
const planListEmpty = (s: ModelSettings) => s.openaiSource === "chatgptPlan" && s.chatgptPlanModels.length === 0;

/** The custom model name when the custom provider is enabled with a base URL and a model; otherwise null. */
function completeCustomModel(s: ModelSettings): string | null {
	const model = (s.customModel ?? "").trim();
	return s.customProviderEnabled && normalizeBaseUrl(s.customBaseUrl ?? "") && model ? model : null;
}

const KEY_FIELD = { openai: "openaiApiKey", anthropic: "anthropicApiKey", google: "googleApiKey" } as const;

/** A provider's saved model list when it has models and its key is set; otherwise null (built-in ids). */
function catalogOf(s: ModelSettings, provider: CatalogProvider): CatalogModel[] | null {
	if (provider === "openai" && s.openaiSource === "chatgptPlan") return null;
	if (!(s[KEY_FIELD[provider]] ?? "").trim()) return null;
	const models = s.providerModels?.[provider]?.models ?? [];
	return models.length > 0 ? models : null;
}

function catalogModel(s: ModelSettings, id: string): CatalogModel | undefined {
	for (const provider of CATALOG_PROVIDERS) {
		const found = catalogOf(s, provider)?.find((m) => m.id === id);
		if (found) return found;
	}
	return undefined;
}

/**
 * Picker entries. Each provider offers its saved model list when it has
 * models, else the built-in ids. With the ChatGPT plan, OpenAI entries are
 * the plan's models (gpt- slugs only, labelled by display name); until the
 * plan list loads, the built-in gpt ids. A complete custom provider adds its
 * model last.
 */
export function modelOptions(s: ModelSettings): ModelOption[] {
	const builtIn = (id: string): ModelOption => ({
		id,
		label: `${id} (${PROVIDER_LABEL[providerOf(id)]})`,
	});
	const forProvider = (provider: CatalogProvider, builtInFilter: (id: string) => boolean): ModelOption[] =>
		catalogOf(s, provider)?.map((m) => ({ id: m.id, label: `${m.displayName} (${PROVIDER_LABEL[provider]})` })) ??
		ALLOWED_MODELS.filter(builtInFilter).map(builtIn);
	const openai =
		s.openaiSource === "chatgptPlan" && !planListEmpty(s)
			? s.chatgptPlanModels
					.filter((m) => isOpenai(m.slug))
					.map((m) => ({ id: m.slug, label: m.displayName }))
			: forProvider("openai", isOpenai);
	const anthropic = forProvider("anthropic", (id) => id.startsWith("claude-"));
	const google = forProvider("google", (id) => id.startsWith("gemini-"));
	const customModel = completeCustomModel(s);
	const custom = customModel
		? [{ id: customModelId(customModel), label: `${customModel} (${PROVIDER_LABEL.custom})` }]
		: [];
	return [...openai, ...anthropic, ...google, ...custom];
}

export function isAllowedModel(s: ModelSettings, id: string): boolean {
	return modelOptions(s).some((o) => o.id === id);
}

function savedProvider(id: string): string | null {
	try {
		return providerOf(id);
	} catch {
		return null;
	}
}

/**
 * The saved model if the picker offers it; otherwise the listed dated id
 * (`<saved>-YYYYMMDD`) of a saved undated id; otherwise the first entry of the
 * same provider, else gpt-6-luna, else the first entry. While the plan list is empty, a saved gpt id is kept and any
 * other unknown id becomes gpt-6-luna, so the chat never moves to another
 * provider; the plan's token keeper then reports that sign-in is needed.
 */
export function validSelectedModel(s: ModelSettings): string {
	const options = modelOptions(s);
	if (options.some((o) => o.id === s.selectedModel)) return s.selectedModel;
	const dated = options.find((o) => undatedId(o.id) === s.selectedModel);
	if (dated) return dated.id;
	if (planListEmpty(s)) return isOpenai(s.selectedModel) ? s.selectedModel : DEFAULT_MODEL;
	// A custom model that is gone falls to the default, never to a different custom model.
	const saved = savedProvider(s.selectedModel);
	const sameProvider = saved && saved !== "custom" ? options.find((o) => providerOf(o.id) === saved) : undefined;
	if (sameProvider) return sameProvider.id;
	if (options.some((o) => o.id === DEFAULT_MODEL)) return DEFAULT_MODEL;
	return options[0]?.id ?? DEFAULT_MODEL;
}

/** The picker label of the model chats use; the id itself when no picker entry matches. */
export function selectedModelLabel(s: ModelSettings): string {
	const id = validSelectedModel(s);
	return modelOptions(s).find((o) => o.id === id)?.label ?? id;
}

function planWindow(s: ModelSettings, id: string): number | undefined {
	if (s.openaiSource !== "chatgptPlan") return undefined;
	return s.chatgptPlanModels.find((m) => m.slug === id)?.contextWindow;
}

/**
 * Input is the user's window, else the listed window for the chosen model,
 * else 32768. A field value equal to the 32768 default counts as not set, so
 * saved settings keep working. Output is a quarter of it, at most 8192.
 */
function customDefaults(s: ModelSettings, id: string): TokenLimits {
	const field = s.customContextWindow ?? DEFAULT_CUSTOM_CONTEXT_WINDOW;
	const model = id.slice(CUSTOM_PREFIX.length);
	const listed = customListFor(s)?.models.find((m) => m.id === model)?.contextWindow;
	const input = field !== DEFAULT_CUSTOM_CONTEXT_WINDOW ? field : (listed ?? field);
	return { input, output: Math.min(8192, Math.floor(input / 4)) };
}

/** The catalog's sizes for a model, when its list carries them. */
function catalogLimits(s: ModelSettings, id: string): TokenLimitOverrides | undefined {
	const m = catalogModel(s, id);
	if (m?.contextWindow === undefined && m?.maxOutput === undefined) return undefined;
	return {
		...(m.contextWindow !== undefined ? { input: m.contextWindow } : {}),
		...(m.maxOutput !== undefined ? { output: m.maxOutput } : {}),
	};
}

/** The modelTokenLimits key holding a model's overrides: the id, else its undated id when only that has overrides. */
export function tokenLimitKey(s: ModelSettings, id: string): string {
	const undated = undatedId(id);
	return !s.modelTokenLimits[id] && s.modelTokenLimits[undated] ? undated : id;
}

/** The user's overrides; the plan model's, catalog model's or custom model's sizes fill any limit the user left unset. */
export function limitOverridesFor(s: ModelSettings, id: string): TokenLimitOverrides | undefined {
	const user = s.modelTokenLimits[tokenLimitKey(s, id)];
	if (isCustomModel(id)) return { ...customDefaults(s, id), ...user };
	const window = planWindow(s, id);
	const sized = window === undefined ? catalogLimits(s, id) : { input: window };
	return sized ? { ...sized, ...user } : user;
}

/** Defaults shown in the settings tab: the plan, catalog or custom model's own sizes replace the built-in ones. */
export function modelDefaultsFor(s: ModelSettings, id: string): TokenLimits {
	if (isCustomModel(id)) return customDefaults(s, id);
	const defaults = getModelDefaults(id);
	const window = planWindow(s, id);
	const sized = window === undefined ? catalogLimits(s, id) : { input: window };
	return { ...defaults, ...sized };
}

export const CUSTOM_IMAGE_REFUSAL =
	"This custom model is set up without image support. Turn on \u201CModel can see images\u201D in Settings \u2192 Hydrate to send images.";

/** The refusal text when `modelId` is a custom model set up without image support; otherwise null. */
export function customImageRefusal(s: ModelSettings, modelId: string): string | null {
	return isCustomModel(modelId) && !s.customSupportsImages ? CUSTOM_IMAGE_REFUSAL : null;
}
