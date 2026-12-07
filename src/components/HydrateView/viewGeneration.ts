import { generateOnce, OutputLimitError } from "../../agent/oneShot";
import { ConfigError, type ApiKeys } from "../../agent/llm/providers";
import { classifyProviderError } from "../../agent/llm/errors";

/** The slice of the view that generation needs (keeps this module free of obsidian imports). */
export interface ViewGenerationHost {
	plugin: {
		keys(): ApiKeys;
		getSelectedModel(): string;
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
	try {
		return await generate({
			modelId: view.plugin.getSelectedModel(),
			keys: view.plugin.keys(),
			system,
			prompt,
		});
	} catch (e) {
		throw new Error(
			e instanceof ConfigError || e instanceof OutputLimitError
				? e.message
				: classifyProviderError(e).userMessage,
		);
	}
}
