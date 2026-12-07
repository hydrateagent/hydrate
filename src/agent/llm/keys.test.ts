// @vitest-environment node
import { describe, expect, it } from "vitest";
import { keyFor, keyFormatWarning, missingKeyFor, modelKeyWarning, PROVIDER_LABEL } from "./keys";

const keys = { openai: "o", anthropic: "a", google: "g" };

describe("keyFor", () => {
	it("returns the key for the provider", () => {
		expect(keyFor("openai", keys)).toBe("o");
		expect(keyFor("anthropic", keys)).toBe("a");
		expect(keyFor("google", keys)).toBe("g");
	});
});

describe("missingKeyFor", () => {
	it("names the provider whose key is missing for the model", () => {
		expect(missingKeyFor("claude-sonnet-5", { openai: "x", anthropic: "", google: "" })).toBe(
			"anthropic",
		);
		expect(missingKeyFor("gpt-6-luna", { openai: "", anthropic: "a", google: "g" })).toBe("openai");
		expect(missingKeyFor("gemini-3.8-flash", { openai: "o", anthropic: "a", google: "" })).toBe(
			"google",
		);
	});

	it("treats a whitespace-only key as missing", () => {
		expect(missingKeyFor("claude-sonnet-5", { openai: "", anthropic: "  ", google: "" })).toBe(
			"anthropic",
		);
	});

	it("returns null when the key is set", () => {
		expect(missingKeyFor("claude-sonnet-5", { openai: "", anthropic: "sk-ant-x", google: "" })).toBeNull();
	});
});

describe("keyFormatWarning", () => {
	it("accepts keys with the provider's prefix", () => {
		expect(keyFormatWarning("anthropic", "sk-ant-abc")).toBeNull();
		expect(keyFormatWarning("openai", "sk-abc")).toBeNull();
		expect(keyFormatWarning("google", "AIzaX")).toBeNull();
	});

	it("warns on keys without the provider's prefix", () => {
		expect(typeof keyFormatWarning("anthropic", "sk-abc")).toBe("string");
		expect(typeof keyFormatWarning("google", "abc")).toBe("string");
		expect(typeof keyFormatWarning("openai", "abc")).toBe("string");
	});

	it("does not warn on an empty key", () => {
		expect(keyFormatWarning("anthropic", "")).toBeNull();
		expect(keyFormatWarning("google", "   ")).toBeNull();
	});
});

describe("PROVIDER_LABEL", () => {
	it("labels each provider", () => {
		expect(PROVIDER_LABEL).toEqual({ openai: "OpenAI", anthropic: "Anthropic", google: "Google", custom: "Custom" });
	});
});

describe("modelKeyWarning", () => {
	it("names the provider whose key the model is missing", () => {
		expect(modelKeyWarning("claude-sonnet-5", { openai: "x", anthropic: "", google: "" })).toBe(
			"No Anthropic key set. Add it below to use this model.",
		);
	});

	it("returns null when the model's key is set", () => {
		expect(modelKeyWarning("gpt-6-luna", { openai: "sk-x", anthropic: "", google: "" })).toBeNull();
	});
});

describe("custom provider keys", () => {
	const none = { openai: "", anthropic: "", google: "" };
	it("is missing only without keys.custom", () => {
		expect(missingKeyFor("custom:m", none)).toBe("custom");
		expect(missingKeyFor("custom:m", { ...none, custom: { baseUrl: "http://h", apiKey: "", model: "m" } })).toBeNull();
	});
	it("has no key format warning", () => {
		expect(keyFormatWarning("custom", "anything")).toBeNull();
	});
	it("explains the missing configuration", () => {
		expect(modelKeyWarning("custom:m", none)).toBe(
			"Set a base URL and model for the custom provider in Settings → Hydrate.",
		);
	});
});
