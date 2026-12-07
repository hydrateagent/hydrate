// Model picker list, selected-model validation and plan context windows.
// Pure (no obsidian imports) so it is testable; main.ts re-exports
// ALLOWED_MODELS and ModelName.
import { PROVIDER_LABEL } from "./agent/llm/keys";
import type { PlanModel } from "./agent/llm/planModels";
import { providerOf } from "./agent/llm/providers";
import { getModelDefaults, type TokenLimitOverrides, type TokenLimits } from "./modelLimits";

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

/** The settings slice these helpers read. */
export interface ModelSettings {
	selectedModel: string;
	openaiSource: OpenaiSource;
	chatgptPlanModels: PlanModel[];
	modelTokenLimits: Record<string, TokenLimitOverrides>;
}

export interface ModelOption {
	id: string;
	label: string;
}

const isOpenai = (id: string) => id.startsWith("gpt-");

/** True when the ChatGPT plan is the OpenAI source but its model list has not loaded. */
const planListEmpty = (s: ModelSettings) => s.openaiSource === "chatgptPlan" && s.chatgptPlanModels.length === 0;

/**
 * Picker entries. With the ChatGPT plan, OpenAI entries are the plan's
 * models (gpt- slugs only, labelled by display name); until the plan list
 * loads, the built-in gpt ids. Anthropic and Google entries do not change.
 */
export function modelOptions(s: ModelSettings): ModelOption[] {
	const builtIn = (id: string): ModelOption => ({
		id,
		label: `${id} (${PROVIDER_LABEL[providerOf(id)]})`,
	});
	const others = ALLOWED_MODELS.filter((id) => !isOpenai(id)).map(builtIn);
	const openai =
		s.openaiSource === "chatgptPlan" && !planListEmpty(s)
			? s.chatgptPlanModels
					.filter((m) => isOpenai(m.slug))
					.map((m) => ({ id: m.slug, label: m.displayName }))
			: ALLOWED_MODELS.filter(isOpenai).map(builtIn);
	return [...openai, ...others];
}

export function isAllowedModel(s: ModelSettings, id: string): boolean {
	return modelOptions(s).some((o) => o.id === id);
}

/**
 * The saved model if the picker offers it; otherwise gpt-6-luna, else the
 * first entry. While the plan list is empty, a saved gpt id is kept and any
 * other unknown id becomes gpt-6-luna, so the chat never moves to another
 * provider; the plan's token keeper then reports that sign-in is needed.
 */
export function validSelectedModel(s: ModelSettings): string {
	const options = modelOptions(s);
	if (options.some((o) => o.id === s.selectedModel)) return s.selectedModel;
	if (planListEmpty(s)) return isOpenai(s.selectedModel) ? s.selectedModel : DEFAULT_MODEL;
	if (options.some((o) => o.id === DEFAULT_MODEL)) return DEFAULT_MODEL;
	return options[0]?.id ?? DEFAULT_MODEL;
}

function planWindow(s: ModelSettings, id: string): number | undefined {
	if (s.openaiSource !== "chatgptPlan") return undefined;
	return s.chatgptPlanModels.find((m) => m.slug === id)?.contextWindow;
}

/** The user's overrides, with the plan model's context window as the input limit when the user set none. */
export function limitOverridesFor(s: ModelSettings, id: string): TokenLimitOverrides | undefined {
	const user = s.modelTokenLimits[id];
	const window = planWindow(s, id);
	if (window === undefined || user?.input !== undefined) return user;
	return { ...user, input: window };
}

/** Defaults shown in the settings tab: the plan model's context window replaces the input default. */
export function modelDefaultsFor(s: ModelSettings, id: string): TokenLimits {
	const defaults = getModelDefaults(id);
	const window = planWindow(s, id);
	return window === undefined ? defaults : { ...defaults, input: window };
}
