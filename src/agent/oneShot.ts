import { streamText } from "ai";
import { getModelDefaults } from "../modelLimits";
import { getModel as defaultGetModel, providerOptionsFor, usesPlan, type ApiKeys } from "./llm/providers";

export class OutputLimitError extends Error {
	constructor() {
		super("Output limit reached before the view was complete.");
		this.name = "OutputLimitError";
	}
}

type StreamResult = ReturnType<typeof streamText>;

function abortError(): Error {
	const e = new Error("The operation was aborted");
	e.name = "AbortError";
	return e;
}

/**
 * Drains a streamText result into its text parts (reasoning dropped).
 * A stream `error` part rejects; an abort rejects with an AbortError.
 */
export async function streamToText(result: StreamResult, signal?: AbortSignal): Promise<string> {
	let text = "";
	let aborted = false;
	for await (const part of result.fullStream) {
		if (part.type === "text-delta") text += part.text;
		else if (part.type === "error") throw part.error;
		else if (part.type === "abort") aborted = true;
	}
	if (aborted || signal?.aborted) throw abortError();
	return text;
}

/** One-shot, tool-less model call returning the text parts only (reasoning dropped). */
export async function generateOnce(opts: {
	modelId: string;
	keys: ApiKeys;
	system: string;
	prompt: string;
	signal?: AbortSignal;
	/** Overrides the model's default output budget (a custom model has none built in). */
	maxOutputTokens?: number;
	getModel?: typeof defaultGetModel;
}): Promise<string> {
	const model = (opts.getModel ?? defaultGetModel)(opts.modelId, opts.keys);
	const result = streamText({
		model,
		system: opts.system,
		prompt: opts.prompt,
		maxOutputTokens: opts.maxOutputTokens ?? getModelDefaults(opts.modelId).output,
		providerOptions: providerOptionsFor(opts.modelId, { plan: usesPlan(opts.modelId, opts.keys) }),
		abortSignal: opts.signal,
		maxRetries: 2,
		onError: () => {}, // errors surface as stream parts; the SDK default would log the full error
	});
	const text = await streamToText(result, opts.signal);
	if ((await result.finishReason) === "length") throw new OutputLimitError();
	return text;
}
