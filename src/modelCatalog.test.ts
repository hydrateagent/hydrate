// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import { hasCatalogKey, needsRefresh, openaiSourceRefreshNeeded, refreshProviderLists, REFRESH_AGE_MS, type CatalogSettings } from "./modelCatalog";

const HOUR = 60 * 60 * 1000;
const NOW = 100 * HOUR;
const model = (id: string) => ({ id, displayName: id });

function settings(over: Partial<CatalogSettings> = {}): CatalogSettings {
	return {
		openaiSource: "apiKey",
		openaiApiKey: "",
		anthropicApiKey: "",
		googleApiKey: "",
		providerModels: {},
		...over,
	};
}

describe("needsRefresh", () => {
	it("is true for a missing list and one older than 24 h", () => {
		expect(needsRefresh(undefined, NOW)).toBe(true);
		expect(needsRefresh({ fetchedAt: NOW - 25 * HOUR, models: [] }, NOW)).toBe(true);
	});
	it("is false for a list fetched 23 h ago", () => {
		expect(needsRefresh({ fetchedAt: NOW - 23 * HOUR, models: [] }, NOW)).toBe(false);
		expect(REFRESH_AGE_MS).toBe(24 * HOUR);
	});
});

describe("refreshProviderLists", () => {
	it("skips providers without a key", async () => {
		const fetchList = vi.fn((_p: string, _k: string) => Promise.resolve([model("a")]));
		const r = await refreshProviderLists({ settings: settings({ anthropicApiKey: "k" }), force: true, now: NOW, fetchList });
		expect(fetchList.mock.calls.map((c) => c[0])).toEqual(["anthropic"]);
		expect(r.changed).toBe(true);
		expect(r.failures).toEqual([]);
	});
	it("skips OpenAI when the ChatGPT plan is the source", async () => {
		const fetchList = vi.fn((_p: string, _k: string) => Promise.resolve([model("a")]));
		await refreshProviderLists({
			settings: settings({ openaiSource: "chatgptPlan", openaiApiKey: "k" }),
			force: true,
			now: NOW,
			fetchList,
		});
		expect(fetchList).not.toHaveBeenCalled();
	});
	it("saves the fetched list with the time", async () => {
		const s = settings({ googleApiKey: "k" });
		await refreshProviderLists({ settings: s, force: true, now: NOW, fetchList: () => Promise.resolve([model("g")]) });
		expect(s.providerModels.google).toEqual({ fetchedAt: NOW, models: [model("g")] });
	});
	it("keeps the old list and reports each failed provider once", async () => {
		const old = { fetchedAt: 1, models: [model("old")] };
		const s = settings({ anthropicApiKey: "k", googleApiKey: "k", providerModels: { anthropic: old } });
		const fetchList = vi.fn((p: string) =>
			p === "anthropic" ? Promise.reject(new Error("Anthropic said no")) : Promise.resolve([model("g")]),
		);
		const r = await refreshProviderLists({ settings: s, force: true, now: NOW, fetchList });
		expect(s.providerModels.anthropic).toBe(old);
		expect(r.failures).toEqual([{ provider: "anthropic", message: "Anthropic said no" }]);
	});
	it("skips fresh lists unless forced", async () => {
		const fresh = { fetchedAt: NOW - HOUR, models: [model("x")] };
		const s = settings({ anthropicApiKey: "k", googleApiKey: "k", providerModels: { anthropic: fresh } });
		const fetchList = vi.fn((_p: string, _k: string) => Promise.resolve([model("n")]));
		await refreshProviderLists({ settings: s, force: false, now: NOW, fetchList });
		expect(fetchList.mock.calls.map((c) => c[0])).toEqual(["google"]);
		await refreshProviderLists({ settings: s, force: true, now: NOW, fetchList });
		expect(fetchList).toHaveBeenCalledTimes(3);
	});
	it("refreshes only the named provider", async () => {
		const fetchList = vi.fn((_p: string, _k: string) => Promise.resolve([model("n")]));
		await refreshProviderLists({
			settings: settings({ anthropicApiKey: "k", googleApiKey: "k" }),
			force: true,
			only: "google",
			now: NOW,
			fetchList,
		});
		expect(fetchList.mock.calls.map((c) => c[0])).toEqual(["google"]);
	});
});

describe("hasCatalogKey", () => {
	it("is true when a built-in provider has a key the refresh would use", () => {
		expect(hasCatalogKey(settings())).toBe(false);
		expect(hasCatalogKey(settings({ googleApiKey: "k" }))).toBe(true);
		expect(hasCatalogKey(settings({ anthropicApiKey: "  " }))).toBe(false);
		expect(hasCatalogKey(settings({ openaiSource: "chatgptPlan", openaiApiKey: "k" }))).toBe(false);
	});
});

describe("openaiSourceRefreshNeeded", () => {
	it("is true when switching from the plan to the API key with a key set", () => {
		expect(openaiSourceRefreshNeeded("chatgptPlan", settings({ openaiApiKey: "k" }))).toBe(true);
		expect(openaiSourceRefreshNeeded("chatgptPlan", settings())).toBe(false);
		expect(openaiSourceRefreshNeeded("apiKey", settings({ openaiApiKey: "k" }))).toBe(false);
		expect(openaiSourceRefreshNeeded("chatgptPlan", settings({ openaiSource: "chatgptPlan", openaiApiKey: "k" }))).toBe(false);
	});
});
