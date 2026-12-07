import { generateText } from "ai";
import { getModelDefaults } from "../modelLimits";
import { getModel as defaultGetModel, providerOptionsFor, type ApiKeys } from "./llm/providers";

export class OutputLimitError extends Error {
	constructor() {
		super("Output limit reached before the view was complete.");
		this.name = "OutputLimitError";
	}
}

/** One-shot, tool-less model call returning the text parts only (reasoning dropped). */
export async function generateOnce(opts: {
	modelId: string;
	keys: ApiKeys;
	system: string;
	prompt: string;
	signal?: AbortSignal;
	getModel?: typeof defaultGetModel;
}): Promise<string> {
	const model = (opts.getModel ?? defaultGetModel)(opts.modelId, opts.keys);
	const result = await generateText({
		model,
		system: opts.system,
		prompt: opts.prompt,
		maxOutputTokens: getModelDefaults(opts.modelId).output,
		providerOptions: providerOptionsFor(opts.modelId),
		abortSignal: opts.signal,
		maxRetries: 2,
	});
	if (result.finishReason === "length") {
		throw new OutputLimitError();
	}
	return result.content
		.filter((p) => p.type === "text")
		.map((p) => p.text)
		.join("");
}
