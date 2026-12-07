// @vitest-environment node
import type { streamText } from "ai";
import { describe, expect, it } from "vitest";
import { CONTRACT } from "../contract";
import { ConfigError, getModel, normalizeBaseUrl, pickSummarizer, providerOf, providerOptionsFor } from "./providers";

const none = { openai: "", anthropic: "", google: "" };
const keys = { openai: "sk-o", anthropic: "sk-a", google: "g-key" };

describe("providerOf", () => {
	it("maps prefixes", () => {
		expect(providerOf("gpt-6-sol")).toBe("openai");
		expect(providerOf("claude-sonnet-5")).toBe("anthropic");
		expect(providerOf("gemini-3.8-flash")).toBe("google");
	});
	it("throws on unsupported", () => {
		expect(() => providerOf("gptx")).toThrow(ConfigError);
		expect(() => providerOf("llama-3")).toThrow(ConfigError);
		expect(() => providerOf("llama-3")).toThrow("Unsupported model name: llama-3");
	});
});

describe("getModel", () => {
	it("throws config errors for missing keys", () => {
		for (const [id, p] of [
			["gpt-6-sol", "openai"],
			["claude-sonnet-5", "anthropic"],
			["gemini-3.8-flash", "google"],
		] as const) {
			expect(() => getModel(id, none)).toThrow(ConfigError);
			expect(() => getModel(id, none)).toThrow(CONTRACT.configErrors[p]);
			try {
				getModel(id, none);
			} catch (e) {
				expect((e as Error).message).toBe(CONTRACT.configErrors[p]);
			}
		}
	});
	it("builds models without network", () => {
		const o = getModel("gpt-6-sol", keys) as { provider: string; modelId: string };
		expect(o.modelId).toBe("gpt-6-sol");
		expect(o.provider).toContain("openai");
		const a = getModel("claude-sonnet-5", keys) as { provider: string; modelId: string };
		expect(a.modelId).toBe("claude-sonnet-5");
		expect(a.provider).toContain("anthropic");
		const g = getModel("gemini-3.8-flash", keys) as { provider: string; modelId: string };
		expect(g.modelId).toBe("gemini-3.8-flash");
		expect(g.provider).toContain("google");
	});
});

describe("providerOptionsFor", () => {
	it("is assignable to streamText providerOptions", () => {
		const opts: NonNullable<Parameters<typeof streamText>[0]["providerOptions"]> =
			providerOptionsFor("gpt-6-luna");
		expect(opts).toBeDefined();
	});
	it("returns per-provider options", () => {
		expect(providerOptionsFor("gpt-6-luna")).toEqual({
			openai: { store: false, reasoningEffort: "medium", include: ["reasoning.encrypted_content"] },
		});
		expect(providerOptionsFor("gemini-3.8-flash")).toEqual({
			google: { thinkingConfig: { includeThoughts: true } },
		});
		expect(providerOptionsFor("claude-opus-5-5")).toEqual({});
	});
});

describe("pickSummarizer", () => {
	it("picks per provider", () => {
		expect(pickSummarizer("claude-opus-5-5")).toBe("claude-haiku-4-5");
		expect(pickSummarizer("gpt-6-sol")).toBe("gpt-6-luna");
		expect(pickSummarizer("gemini-3.8-flash")).toBe("gemini-3.5-flash-lite");
	});
	it("on the ChatGPT plan picks gpt-6-luna only if the plan offers it", () => {
		expect(pickSummarizer("gpt-6.2-sol", ["gpt-6.2-sol", "gpt-6-luna"])).toBe("gpt-6-luna");
		expect(pickSummarizer("gpt-6.2-sol", ["gpt-6.2-sol"])).toBe("gpt-6.2-sol");
		expect(pickSummarizer("gpt-6.2-sol", [])).toBe("gpt-6.2-sol");
	});
	it("uses a provider's catalog ids the same way", () => {
		expect(pickSummarizer("claude-opus-6", ["claude-opus-6"])).toBe("claude-opus-6");
		expect(pickSummarizer("claude-opus-6", ["claude-opus-6", "claude-haiku-4-5"])).toBe("claude-haiku-4-5");
		expect(pickSummarizer("gemini-9", ["gemini-9"])).toBe("gemini-9");
		expect(pickSummarizer("gemini-9", ["gemini-9", "gemini-3.5-flash-lite"])).toBe("gemini-3.5-flash-lite");
	});
	it("picks a listed dated id for the undated summarizer id", () => {
		expect(pickSummarizer("claude-opus-6-20260301", ["claude-opus-6-20260301", "claude-haiku-4-5-20251001"])).toBe(
			"claude-haiku-4-5-20251001",
		);
		expect(pickSummarizer("claude-opus-6", ["claude-haiku-4-5-20251001", "claude-haiku-4-5"])).toBe("claude-haiku-4-5");
		expect(pickSummarizer("claude-opus-6", ["claude-opus-6", "claude-haiku-4-5-extra"])).toBe("claude-opus-6");
	});
	it("keeps a custom model on itself", () => {
		expect(pickSummarizer("custom:m")).toBe("custom:m");
		expect(pickSummarizer("custom:m", ["custom:m"])).toBe("custom:m");
	});
});

describe("custom provider", () => {
	const custom = { baseUrl: "http://localhost:11434/v1", apiKey: "", model: "qwen3:32b" };
	it("routes custom: ids to custom", () => {
		for (const id of ["custom:gpt-5", "custom:openai/gpt-5", "custom:claude-x"]) {
			expect(providerOf(id)).toBe("custom");
		}
	});
	it("builds a model with the prefix stripped", () => {
		const m = getModel("custom:qwen3:32b", { ...none, custom }) as { provider: string; modelId: string };
		expect(m.modelId).toBe("qwen3:32b");
		expect(m.provider).toContain("custom");
	});
	it("throws the config error without custom keys", () => {
		expect(() => getModel("custom:x", none)).toThrow(ConfigError);
		expect(() => getModel("custom:x", none)).toThrow(
			"Set a base URL and model for the custom provider in Settings → Hydrate.",
		);
	});
	it("normalizes base URLs", () => {
		expect(normalizeBaseUrl("http://h/v1/")).toBe("http://h/v1");
		expect(normalizeBaseUrl("http://h/v1/chat/completions")).toBe("http://h/v1");
		expect(normalizeBaseUrl(" https://openrouter.ai/api/v1 ")).toBe("https://openrouter.ai/api/v1");
	});
	it("summarizes with itself and has no provider options", () => {
		expect(pickSummarizer("custom:m")).toBe("custom:m");
		expect(providerOptionsFor("custom:m")).toEqual({});
	});
});
