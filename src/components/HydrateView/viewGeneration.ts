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
	try {
		return await generate({
			modelId,
			keys,
			// A custom model has no built-in output limit: use the configured one.
			...(isCustomModel(modelId)
				? { maxOutputTokens: resolveContextLimits(modelId, limitOverridesFor(view.plugin.settings, modelId)).output }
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
