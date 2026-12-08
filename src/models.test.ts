// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
	ALLOWED_MODELS,
	isAllowedModel,
	limitOverridesFor,
	tokenLimitKey,
	modelDefaultsFor,
	modelOptions,
	validSelectedModel,
	selectedModelLabel,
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

describe("selectedModelLabel", () => {
	it("is the picker label of the selected model", () => {
		expect(selectedModelLabel(settings({ selectedModel: "claude-sonnet-5" }))).toBe(
			modelOptions(settings()).find((o) => o.id === "claude-sonnet-5")?.label,
		);
	});
	it("is the fallback model's label when the saved model is gone", () => {
		expect(selectedModelLabel(settings({ selectedModel: "gpt-6.2-sol" }))).toBe("gpt-6-luna (OpenAI)");
	});
	it("is the id itself when no picker entry matches", () => {
		const s = settings({ openaiSource: "chatgptPlan", chatgptPlanModels: [], selectedModel: "gpt-9-x" });
		expect(selectedModelLabel(s)).toBe("gpt-9-x");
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

describe("custom context window from the list", () => {
	const id = "custom:qwen3:32b";
	const list = (baseUrl: string) => ({ custom: { fetchedAt: 1, baseUrl, models: [{ id: "qwen3:32b", displayName: "qwen3:32b", contextWindow: 131072 }] } });
	it("uses the listed window when the field is at its default", () => {
		expect(modelDefaultsFor(settings({ ...customOn, providerModels: list("http://localhost:11434/v1") }), id)).toEqual({ input: 131072, output: 8192 });
	});
	it("prefers a window the user set", () => {
		expect(modelDefaultsFor(settings({ ...customOn, customContextWindow: 8192, providerModels: list("http://localhost:11434/v1") }), id).input).toBe(8192);
	});
	it("ignores a list fetched for another base URL", () => {
		expect(modelDefaultsFor(settings({ ...customOn, providerModels: list("http://other/v1") }), id).input).toBe(32768);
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

describe("catalog lists", () => {
	const at = 1_000;
	const keys = { openaiApiKey: "k", anthropicApiKey: "k", googleApiKey: "k" };
	const anthropic = { fetchedAt: at, models: [{ id: "claude-opus-6", displayName: "Claude Opus 6" }] };

	it("shows a saved Anthropic list instead of the built-in Claude ids", () => {
		const ids = modelOptions(settings({ ...keys, providerModels: { anthropic } })).map((o) => o.id);
		expect(ids).toContain("claude-opus-6");
		expect(ids.filter((id) => id.startsWith("claude-"))).toEqual(["claude-opus-6"]);
		expect(ids).toContain("gemini-3.8-flash");
	});
	it("falls back to the built-in ids when a saved list is empty", () => {
		const ids = modelOptions(settings({ ...keys, providerModels: { anthropic: { fetchedAt: at, models: [] } } })).map((o) => o.id);
		expect(ids).toEqual([...ALLOWED_MODELS]);
	});
	it("uses the OpenAI list only with the API key source", () => {
		const openai = { fetchedAt: at, models: [{ id: "gpt-7", displayName: "gpt-7" }] };
		expect(modelOptions(settings({ ...keys, providerModels: { openai } }))[0]?.id).toBe("gpt-7");
		const plan = modelOptions(settings({ ...keys, openaiSource: "chatgptPlan", providerModels: { openai } }));
		expect(plan.map((o) => o.id)).not.toContain("gpt-7");
		expect(plan[0]?.id).toBe("gpt-6.2-sol");
	});
	it("keeps the custom entry last", () => {
		const s = settings({
			...keys,
			providerModels: { google: { fetchedAt: at, models: [{ id: "gemini-9", displayName: "Gemini 9" }] } },
			customProviderEnabled: true,
			customBaseUrl: "http://localhost:11434/v1",
			customModel: "qwen",
		});
		expect(modelOptions(s).at(-1)?.id).toBe("custom:qwen");
	});
	it("takes defaults and overrides from the catalog sizes before the built-in table", () => {
		const s = settings({
			...keys,
			providerModels: {
				anthropic: {
					fetchedAt: at,
					models: [
						{ id: "claude-opus-6", displayName: "x", contextWindow: 500_000, maxOutput: 16_000 },
						{ id: "claude-plain", displayName: "y" },
					],
				},
			},
		});
		expect(modelDefaultsFor(s, "claude-opus-6")).toEqual({ input: 500_000, output: 16_000 });
		expect(limitOverridesFor(s, "claude-opus-6")).toEqual({ input: 500_000, output: 16_000 });
		expect(modelDefaultsFor(s, "claude-plain")).toEqual(modelDefaultsFor(settings(), "claude-plain"));
		const own = settings({ ...s, modelTokenLimits: { "claude-opus-6": { input: 100_000 } } });
		expect(limitOverridesFor(own, "claude-opus-6")).toEqual({ input: 100_000, output: 16_000 });
	});
	it("ignores the OpenAI catalog sizes on the ChatGPT plan", () => {
		const openai = { fetchedAt: at, models: [{ id: "gpt-7", displayName: "gpt-7", contextWindow: 999_999 }] };
		const s = settings({ ...keys, openaiSource: "chatgptPlan", providerModels: { openai } });
		expect(modelDefaultsFor(s, "gpt-7").input).not.toBe(999_999);
	});

	it("uses a provider's list only while its key is set", () => {
		const noKey = { ...keys, anthropicApiKey: "  " };
		const opts = modelOptions(settings({ ...noKey, providerModels: { anthropic } })).map((o) => o.id);
		expect(opts).not.toContain("claude-opus-6");
		expect(opts).toContain("claude-haiku-4-5");
		expect(modelDefaultsFor(settings({ ...noKey, providerModels: { anthropic: { fetchedAt: at, models: [{ id: "claude-opus-6", displayName: "x", contextWindow: 500_000 }] } } }), "claude-opus-6").input).not.toBe(500_000);
	});
	it("keeps a saved undated id as its listed dated id", () => {
		const dated = {
			fetchedAt: at,
			models: [
				{ id: "claude-opus-6-20260301", displayName: "Claude Opus 6" },
				{ id: "claude-sonnet-5-20260101", displayName: "Claude Sonnet 5" },
			],
		};
		const s = settings({ ...keys, selectedModel: "claude-sonnet-5", providerModels: { anthropic: dated } });
		expect(validSelectedModel(s)).toBe("claude-sonnet-5-20260101");
	});
	it("applies overrides saved under the undated id to the dated id", () => {
		const dated = { fetchedAt: at, models: [{ id: "claude-sonnet-5-20260101", displayName: "Claude Sonnet 5" }] };
		const s = settings({
			...keys,
			providerModels: { anthropic: dated },
			modelTokenLimits: { "claude-sonnet-5": { input: 300_000 } },
		});
		expect(limitOverridesFor(s, "claude-sonnet-5-20260101")).toEqual({ input: 300_000 });
		const own = settings({ ...s, modelTokenLimits: { ...s.modelTokenLimits, "claude-sonnet-5-20260101": { output: 9_000 } } });
		expect(limitOverridesFor(own, "claude-sonnet-5-20260101")).toEqual({ output: 9_000 });
		expect(tokenLimitKey(s, "claude-sonnet-5-20260101")).toBe("claude-sonnet-5");
		expect(tokenLimitKey(own, "claude-sonnet-5-20260101")).toBe("claude-sonnet-5-20260101");
		expect(tokenLimitKey(settings(), "claude-sonnet-5-20260101")).toBe("claude-sonnet-5-20260101");
	});
	it("gives a dated id its undated built-in defaults when the list has no sizes", () => {
		const dated = { fetchedAt: at, models: [{ id: "claude-haiku-4-5-20251001", displayName: "Claude Haiku 4.5" }] };
		const s = settings({ ...keys, providerModels: { anthropic: dated } });
		expect(modelDefaultsFor(s, "claude-haiku-4-5-20251001")).toEqual(modelDefaultsFor(settings(), "claude-haiku-4-5"));
	});
	it("falls back to the same provider's first entry when the saved model is gone", () => {
		const s = settings({ ...keys, selectedModel: "claude-sonnet-5", providerModels: { anthropic } });
		expect(validSelectedModel(s)).toBe("claude-opus-6");
		const g = settings({ ...keys, selectedModel: "gemini-old", providerModels: {} });
		expect(validSelectedModel(g)).toBe("gemini-3.1-pro-preview");
		expect(validSelectedModel(settings({ selectedModel: "mystery" }))).toBe("gpt-6-luna");
	});
});
