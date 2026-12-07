import { generateOnce, OutputLimitError } from "../../agent/oneShot";
import { ConfigError, isCustomModel, type ApiKeys } from "../../agent/llm/providers";
import { resolveContextLimits } from "../../agent/limits";
import { limitOverridesFor, type ModelSettings } from "../../models";
import { classifyProviderError } from "../../agent/llm/errors";

/** The slice of the view that generation needs (keeps this module free of obsidian imports). */
export interface ViewGenerationHost {
	plugin: {
		keys(): ApiKeys;
		getSelectedModel(): string;
		settings: ModelSettings;
	};
}

/**
 * One-shot local model call for view generation. Config and output-limit errors
 * keep their own message; other errors are classified. Callers add their own prefix.
 */
export async function generateViewText(
	view: ViewGenerationHost,
	system: string,
	prompt: string,
	generate: typeof generateOnce = generateOnce,
): Promise<string> {
	const modelId = view.plugin.getSelectedModel();
	const keys = view.plugin.keys();
	// A custom or listed model carries its own output size; a built-in one keeps the default.
	const overrides = limitOverridesFor(view.plugin.settings, modelId);
	try {
		return await generate({
			modelId,
			keys,
			...(overrides?.output !== undefined
				? { maxOutputTokens: resolveContextLimits(modelId, overrides).output }
				: {}),
			system,
			prompt,
		});
	} catch (e) {
		throw new Error(
			e instanceof ConfigError || e instanceof OutputLimitError
				? e.message
				: classifyProviderError(e, isCustomModel(modelId) ? keys.custom : undefined).userMessage,
		);
	}
}
