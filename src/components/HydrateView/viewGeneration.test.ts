// @vitest-environment node
import { describe, it, expect } from "vitest";
import { generateViewText } from "./viewGeneration";
import { OutputLimitError } from "../../agent/oneShot";
import { ConfigError } from "../../agent/llm/providers";
import { classifyProviderError } from "../../agent/llm/errors";

const view = {
	plugin: {
		settings: { openaiApiKey: "k", anthropicApiKey: "", googleApiKey: "" },
		getSelectedModel: () => "gpt-6-luna",
	},
} as never;

const failing = (e: unknown) => async () => {
	throw e;
};

describe("generateViewText error mapping", () => {
	it("keeps OutputLimitError message", async () => {
		await expect(generateViewText(view, "s", "p", failing(new OutputLimitError()))).rejects.toThrow(
			"Output limit reached before the view was complete.",
		);
	});
	it("keeps ConfigError message", async () => {
		await expect(generateViewText(view, "s", "p", failing(new ConfigError("add a key")))).rejects.toThrow(
			/^add a key$/,
		);
	});
	it("classifies other errors", async () => {
		const e = new Error("boom");
		await expect(generateViewText(view, "s", "p", failing(e))).rejects.toThrow(
			classifyProviderError(e).userMessage,
		);
	});
});
