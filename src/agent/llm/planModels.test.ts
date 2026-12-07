// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import { fetchPlanModels, parsePlanModels } from "./planModels";
import type { TokenKeeper } from "./chatgptAuth";

const sample = {
	models: [
		{ slug: "gpt-6.2-sol", display_name: "GPT-6.2 Sol", visibility: "list", context_window: 400_000 },
		{ slug: "gpt-hidden", display_name: "Hidden", visibility: "hide", context_window: 1 },
		{ slug: "gpt-6-luna", display_name: "GPT-6 Luna", visibility: "list" },
		{ display_name: "No slug", visibility: "list" },
		{ slug: 42, display_name: "Bad slug", visibility: "list" },
		{ slug: "gpt-6-astra", visibility: "list", context_window: "big" },
	],
};

describe("parsePlanModels", () => {
	it("keeps only visibility=list entries with a string slug, in server order", () => {
		expect(parsePlanModels(sample)).toEqual([
			{ slug: "gpt-6.2-sol", displayName: "GPT-6.2 Sol", contextWindow: 400_000 },
			{ slug: "gpt-6-luna", displayName: "GPT-6 Luna" },
			{ slug: "gpt-6-astra", displayName: "gpt-6-astra" },
		]);
	});
	it("returns [] for malformed input", () => {
		expect(parsePlanModels(null)).toEqual([]);
		expect(parsePlanModels({})).toEqual([]);
		expect(parsePlanModels({ models: "x" })).toEqual([]);
		expect(parsePlanModels({ models: [null, 1] })).toEqual([]);
	});
});

describe("fetchPlanModels", () => {
	it("calls /v1/models with the access token and parses the reply", async () => {
		const keeper = { accessToken: vi.fn(async () => "tok") } as unknown as TokenKeeper;
		const fetchImpl = vi.fn(async () => new Response(JSON.stringify(sample), { status: 200 }));
		const models = await fetchPlanModels(keeper, fetchImpl as unknown as typeof fetch);
		expect(models.map((m) => m.slug)).toEqual(["gpt-6.2-sol", "gpt-6-luna", "gpt-6-astra"]);
		const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
		expect(url).toBe("https://api.openai.com/v1/models");
		expect((init.headers as Record<string, string>).Authorization).toBe("Bearer tok");
		expect(init.signal).toBeInstanceOf(AbortSignal);
	});
	it("throws a plain message on a non-OK reply", async () => {
		const keeper = { accessToken: async () => "tok" } as unknown as TokenKeeper;
		const fetchImpl = async () => new Response("nope", { status: 500 });
		await expect(fetchPlanModels(keeper, fetchImpl as unknown as typeof fetch)).rejects.toThrow(
			"Could not load ChatGPT models (HTTP 500). Try Refresh models.",
		);
	});
	it("on 401 refreshes the token once and retries", async () => {
		const forceRefresh = vi.fn(async () => "new");
		const keeper = { accessToken: vi.fn(async () => "old"), forceRefresh } as unknown as TokenKeeper;
		const cancel = vi.fn(async () => {});
		const fetchImpl = vi
			.fn()
			.mockResolvedValueOnce({ ok: false, status: 401, body: { cancel } })
			.mockResolvedValueOnce(new Response(JSON.stringify(sample), { status: 200 }));
		const models = await fetchPlanModels(keeper, fetchImpl as unknown as typeof fetch);
		expect(models).toHaveLength(3);
		expect(forceRefresh).toHaveBeenCalledWith("old");
		expect(cancel).toHaveBeenCalled();
		const second = fetchImpl.mock.calls[1] as [string, RequestInit];
		expect((second[1].headers as Record<string, string>).Authorization).toBe("Bearer new");
	});
	it("retries only once", async () => {
		const forceRefresh = vi.fn(async () => "new");
		const keeper = { accessToken: async () => "old", forceRefresh } as unknown as TokenKeeper;
		const fetchImpl = vi.fn(async () => new Response("no", { status: 401 }));
		await expect(fetchPlanModels(keeper, fetchImpl as unknown as typeof fetch)).rejects.toThrow("HTTP 401");
		expect(fetchImpl).toHaveBeenCalledTimes(2);
		expect(forceRefresh).toHaveBeenCalledTimes(1);
	});
});
