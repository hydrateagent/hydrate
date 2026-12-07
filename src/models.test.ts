// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
	ALLOWED_MODELS,
	isAllowedModel,
	limitOverridesFor,
	modelDefaultsFor,
	modelOptions,
	validSelectedModel,
	customImageRefusal,
	type ModelSettings,
} from "./models";

const planModels = [
	{ slug: "gpt-6.2-sol", displayName: "GPT-6.2 Sol", contextWindow: 400_000 },
	{ slug: "gpt-6-luna", displayName: "GPT-6 Luna" },
	{ slug: "o9-weird", displayName: "Not a gpt slug" },
];

function settings(over: Partial<ModelSettings> = {}): ModelSettings {
	return {
		selectedModel: "gpt-6-luna",
		openaiSource: "apiKey",
		chatgptPlanModels: planModels,
		modelTokenLimits: {},
		...over,
	};
}

describe("modelOptions", () => {
	it("lists today's models with the API key source", () => {
		expect(modelOptions(settings()).map((o) => o.id)).toEqual([...ALLOWED_MODELS]);
		expect(modelOptions(settings())[0]).toEqual({ id: "gpt-6-luna", label: "gpt-6-luna (OpenAI)" });
	});
	it("takes OpenAI entries from the plan models when the plan is on, labelled by display name", () => {
		const opts = modelOptions(settings({ openaiSource: "chatgptPlan" }));
		expect(opts.slice(0, 2)).toEqual([
			{ id: "gpt-6.2-sol", label: "GPT-6.2 Sol" },
			{ id: "gpt-6-luna", label: "GPT-6 Luna" },
		]);
		expect(opts.map((o) => o.id)).not.toContain("gpt-6-astra");
		expect(opts.map((o) => o.id)).not.toContain("o9-weird");
		expect(opts.map((o) => o.id)).toContain("claude-sonnet-5");
		expect(opts.map((o) => o.id)).toContain("gemini-3.8-flash");
	});
});

describe("selected-model validation", () => {
	it("accepts a plan slug when the plan is on", () => {
		const s = settings({ openaiSource: "chatgptPlan", selectedModel: "gpt-6.2-sol" });
		expect(isAllowedModel(s, "gpt-6.2-sol")).toBe(true);
		expect(validSelectedModel(s)).toBe("gpt-6.2-sol");
	});
	it("rejects a plan slug with the API key source", () => {
		const s = settings({ selectedModel: "gpt-6.2-sol" });
		expect(isAllowedModel(s, "gpt-6.2-sol")).toBe(false);
		expect(validSelectedModel(s)).toBe("gpt-6-luna");
	});
	it("falls back to the first plan model when gpt-6-luna is not on the plan", () => {
		const s = settings({
			openaiSource: "chatgptPlan",
			selectedModel: "gpt-6-astra",
			chatgptPlanModels: [{ slug: "gpt-6.2-sol", displayName: "Sol" }],
		});
		expect(validSelectedModel(s)).toBe("gpt-6.2-sol");
	});
	it("keeps the saved gpt selection while the plan list is empty", () => {
		const s = settings({ openaiSource: "chatgptPlan", selectedModel: "gpt-6-astra", chatgptPlanModels: [] });
		expect(validSelectedModel(s)).toBe("gpt-6-astra");
	});
	it("keeps a saved plan-only slug while the plan list is empty", () => {
		const s = settings({ openaiSource: "chatgptPlan", selectedModel: "gpt-6.2-sol", chatgptPlanModels: [] });
		expect(validSelectedModel(s)).toBe("gpt-6.2-sol");
	});
	it("uses gpt-6-luna, not another provider, when the plan list is empty and the saved id is unknown", () => {
		const s = settings({ openaiSource: "chatgptPlan", selectedModel: "retired-model", chatgptPlanModels: [] });
		expect(validSelectedModel(s)).toBe("gpt-6-luna");
	});
	it("lists the built-in gpt ids while the plan list is empty", () => {
		const ids = modelOptions(settings({ openaiSource: "chatgptPlan", chatgptPlanModels: [] })).map((o) => o.id);
		expect(ids.filter((id) => id.startsWith("gpt-"))).toEqual(["gpt-6-luna", "gpt-6-sol", "gpt-6-astra"]);
	});
	it("keeps a non-OpenAI selection when the source changes", () => {
		expect(validSelectedModel(settings({ openaiSource: "chatgptPlan", selectedModel: "claude-sonnet-5" }))).toBe(
			"claude-sonnet-5",
		);
	});
});

describe("plan context window", () => {
	it("uses the plan model's context window as the input limit", () => {
		const s = settings({ openaiSource: "chatgptPlan" });
		expect(limitOverridesFor(s, "gpt-6.2-sol")).toEqual({ input: 400_000 });
		expect(modelDefaultsFor(s, "gpt-6.2-sol")).toEqual({ input: 400_000, output: 32_768 });
	});
	it("lets a user input override win", () => {
		const s = settings({ openaiSource: "chatgptPlan", modelTokenLimits: { "gpt-6.2-sol": { input: 100_000 } } });
		expect(limitOverridesFor(s, "gpt-6.2-sol")).toEqual({ input: 100_000 });
	});
	it("keeps the user output override and adds the plan window", () => {
		const s = settings({ openaiSource: "chatgptPlan", modelTokenLimits: { "gpt-6.2-sol": { output: 8_000 } } });
		expect(limitOverridesFor(s, "gpt-6.2-sol")).toEqual({ output: 8_000, input: 400_000 });
	});
	it("ignores the plan window with the API key source or no window", () => {
		expect(limitOverridesFor(settings(), "gpt-6.2-sol")).toBeUndefined();
		expect(limitOverridesFor(settings({ openaiSource: "chatgptPlan" }), "gpt-6-luna")).toBeUndefined();
	});
});

const customOn = {
	customProviderEnabled: true,
	customBaseUrl: "http://localhost:11434/v1",
	customModel: "qwen3:32b",
	customContextWindow: 32768,
	customSupportsImages: false,
} satisfies Partial<ModelSettings>;

describe("custom provider model", () => {
	it("appends the custom entry last when complete", () => {
		const opts = modelOptions(settings(customOn));
		expect(opts[opts.length - 1]).toEqual({ id: "custom:qwen3:32b", label: "qwen3:32b (Custom)" });
		expect(opts).toHaveLength(ALLOWED_MODELS.length + 1);
	});
	it.each([
		["disabled", { customProviderEnabled: false }],
		["no base URL", { customBaseUrl: "  " }],
		["no model", { customModel: "" }],
	])("omits the entry when %s", (_n, over) => {
		expect(modelOptions(settings({ ...customOn, ...over })).map((o) => o.id)).toEqual([...ALLOWED_MODELS]);
	});
	it("falls back to gpt-6-luna when the saved custom model is no longer offered", () => {
		expect(validSelectedModel(settings({ selectedModel: "custom:x", customProviderEnabled: false }))).toBe("gpt-6-luna");
		expect(validSelectedModel(settings({ ...customOn, selectedModel: "custom:other" }))).toBe("gpt-6-luna");
		expect(validSelectedModel(settings({ ...customOn, selectedModel: "custom:qwen3:32b" }))).toBe("custom:qwen3:32b");
	});
	it("defaults input to the window and output to min(8192, window/4)", () => {
		const id = "custom:qwen3:32b";
		expect(modelDefaultsFor(settings({ ...customOn, customContextWindow: 8192 }), id)).toEqual({ input: 8192, output: 2048 });
		expect(modelDefaultsFor(settings({ ...customOn, customContextWindow: 131072 }), id)).toEqual({ input: 131072, output: 8192 });
	});
	it("uses the custom defaults as limit overrides, user values winning", () => {
		const id = "custom:qwen3:32b";
		expect(limitOverridesFor(settings({ ...customOn, customContextWindow: 8192 }), id)).toEqual({ input: 8192, output: 2048 });
		const s = settings({ ...customOn, modelTokenLimits: { [id]: { output: 1000 } } });
		expect(limitOverridesFor(s, id)).toEqual({ input: 32768, output: 1000 });
	});
});

describe("customImageRefusal", () => {
	const text =
		"This custom model is set up without image support. Turn on \u201CModel can see images\u201D in Settings \u2192 Hydrate to send images.";
	it("refuses for a custom model with images off", () => {
		expect(customImageRefusal(settings(customOn), "custom:qwen3:32b")).toBe(text);
	});
	it("allows custom with images on, and every other model", () => {
		expect(customImageRefusal(settings({ ...customOn, customSupportsImages: true }), "custom:qwen3:32b")).toBeNull();
		expect(customImageRefusal(settings(customOn), "gpt-6-luna")).toBeNull();
	});
});
