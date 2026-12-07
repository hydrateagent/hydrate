// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import { ChatgptAuthError, TokenKeeper } from "./agent/llm/chatgptAuth";
import { getModel } from "./agent/llm/providers";
import { providerKeys } from "./providerKeys";

const keys = { openaiApiKey: "sk-should-not-be-used", anthropicApiKey: "a", googleApiKey: "g" };

function signedOutKeeper() {
	const fetchImpl = vi.fn(async () => new Response("{}"));
	const keeper = new TokenKeeper(fetchImpl as unknown as typeof fetch, () => null, async () => {});
	return { keeper, fetchImpl };
}

describe("providerKeys", () => {
	it("uses the API key with the API key source", () => {
		const { keeper } = signedOutKeeper();
		const k = providerKeys({ ...keys, openaiSource: "apiKey" }, keeper);
		expect(k).toEqual({ openai: "sk-should-not-be-used", anthropic: "a", google: "g" });
		expect(k.openaiPlan).toBeUndefined();
	});

	it("passes the keeper and no API key with the plan source, even when signed out", () => {
		const { keeper } = signedOutKeeper();
		const k = providerKeys({ ...keys, openaiSource: "chatgptPlan" }, keeper);
		expect(k.openaiPlan).toBe(keeper);
		expect(k.openai).toBe("");
		expect(k.anthropic).toBe("a");
	});

	it("passes the plan's model slugs with the plan source", () => {
		const { keeper } = signedOutKeeper();
		const plan = [{ slug: "gpt-6.2-sol", displayName: "Sol" }];
		expect(providerKeys({ ...keys, openaiSource: "chatgptPlan", chatgptPlanModels: plan }, keeper).openaiPlanModels).toEqual([
			"gpt-6.2-sol",
		]);
		expect(providerKeys({ ...keys, openaiSource: "apiKey", chatgptPlanModels: plan }, keeper).openaiPlanModels).toBeUndefined();
	});

	it("passes saved catalog ids per provider, the OpenAI list only with the API key source", () => {
		const { keeper } = signedOutKeeper();
		const providerModels = {
			openai: { fetchedAt: 1, models: [{ id: "gpt-7", displayName: "gpt-7" }] },
			anthropic: { fetchedAt: 1, models: [{ id: "claude-opus-6", displayName: "Opus 6" }] },
			google: { fetchedAt: 1, models: [] },
		};
		expect(providerKeys({ ...keys, openaiSource: "apiKey", providerModels }, keeper).catalogModels).toEqual({
			openai: ["gpt-7"],
			anthropic: ["claude-opus-6"],
		});
		expect(providerKeys({ ...keys, openaiSource: "chatgptPlan", providerModels }, keeper).catalogModels).toEqual({
			anthropic: ["claude-opus-6"],
		});
	});

	it("getModel never uses keys.openai when the plan keeper is set", async () => {
		const { keeper, fetchImpl } = signedOutKeeper();
		const k = { ...providerKeys({ ...keys, openaiSource: "chatgptPlan" }, keeper), openai: "sk-should-not-be-used" };
		const model = getModel("gpt-6-sol", k);
		if (typeof model === "string") throw new Error("expected a model object");
		let err: unknown;
		try {
			await model.doGenerate({ prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }] });
		} catch (e) {
			err = e;
		}
		const cause = err instanceof ChatgptAuthError ? err : (err as { cause?: unknown })?.cause;
		expect(cause).toBeInstanceOf(ChatgptAuthError);
		expect((cause as ChatgptAuthError).code).toBe("not_signed_in");
		expect(fetchImpl).not.toHaveBeenCalled();
	});
});

describe("providerKeys custom", () => {
	const base = { ...keys, openaiSource: "apiKey" as const };
	it("builds keys.custom when enabled with base URL and model", () => {
		const { keeper } = signedOutKeeper();
		const k = providerKeys(
			{ ...base, customProviderEnabled: true, customBaseUrl: "http://h/v1/chat/completions", customModel: "m", customApiKey: "k" },
			keeper,
		);
		expect(k.custom).toEqual({ baseUrl: "http://h/v1", apiKey: "k", model: "m" });
	});
	it("omits keys.custom when disabled or incomplete", () => {
		const { keeper } = signedOutKeeper();
		expect(providerKeys({ ...base, customBaseUrl: "http://h", customModel: "m" }, keeper).custom).toBeUndefined();
		expect(providerKeys({ ...base, customProviderEnabled: true, customModel: "m" }, keeper).custom).toBeUndefined();
		expect(providerKeys({ ...base, customProviderEnabled: true, customBaseUrl: "http://h" }, keeper).custom).toBeUndefined();
	});
});
