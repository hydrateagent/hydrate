// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import { hasCatalogKey, needsRefresh, openaiSourceRefreshNeeded, refreshProviderLists, customRefreshable, refreshNotices, REFRESH_AGE_MS, type CatalogSettings } from "./modelCatalog";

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

describe("custom provider list", () => {
	const on = { customProviderEnabled: true, customBaseUrl: "http://h/v1/" };
	it("is refreshed when enabled with a base URL, saved with that base URL", async () => {
		const s = settings(on);
		const fetchList = vi.fn(() => Promise.resolve([]));
		const fetchCustom = vi.fn((_b: string, _k: string) => Promise.resolve([model("m")]));
		const r = await refreshProviderLists({ settings: s, force: true, now: NOW, fetchList, fetchCustom });
		expect(fetchList).not.toHaveBeenCalled();
		expect(fetchCustom.mock.calls[0][0]).toBe("http://h/v1");
		expect(s.providerModels.custom).toEqual({ fetchedAt: NOW, baseUrl: "http://h/v1", models: [model("m")] });
		expect(r.changed).toBe(true);
	});
	it("is skipped when disabled or without a base URL", () => {
		expect(customRefreshable(settings({ customProviderEnabled: false, customBaseUrl: "http://h" }))).toBe(false);
		expect(customRefreshable(settings({ customProviderEnabled: true, customBaseUrl: " " }))).toBe(false);
		expect(customRefreshable(settings(on))).toBe(true);
	});
	it("refetches a fresh list saved for another base URL, even when not forced", async () => {
		const s = settings({ ...on, providerModels: { custom: { fetchedAt: NOW, baseUrl: "http://other/v1", models: [model("x")] } } });
		const fetchCustom = vi.fn(() => Promise.resolve([model("m")]));
		await refreshProviderLists({ settings: s, force: false, now: NOW, fetchList: vi.fn(), fetchCustom });
		expect(fetchCustom).toHaveBeenCalledTimes(1);
	});
	it("keeps the old list when the custom refresh fails", async () => {
		const old = { fetchedAt: 1, baseUrl: "http://h/v1", models: [model("old")] };
		const s = settings({ ...on, providerModels: { custom: old } });
		const r = await refreshProviderLists({
			settings: s, force: true, now: NOW, fetchList: vi.fn(),
			fetchCustom: () => Promise.reject(new Error("Could not reach http://h/v1.")),
		});
		expect(s.providerModels.custom).toBe(old);
		expect(r.failures).toEqual([{ provider: "custom", message: "Could not reach http://h/v1." }]);
		expect(r.changed).toBe(false);
	});
	it("honours only", async () => {
		const fetchList = vi.fn(() => Promise.resolve([]));
		const fetchCustom = vi.fn(() => Promise.resolve([]));
		await refreshProviderLists({ settings: settings({ ...on, googleApiKey: "k" }), force: true, only: "custom", now: NOW, fetchList, fetchCustom });
		expect(fetchList).not.toHaveBeenCalled();
		expect(fetchCustom).toHaveBeenCalled();
	});
});

describe("refreshNotices", () => {
	const failures = [
		{ provider: "anthropic" as const, message: "HTTP 401" },
		{ provider: "custom" as const, message: "Could not reach http://localhost:1234/v1." },
	];
	it("shows nothing for a non-forced (startup) refresh", () => {
		expect(refreshNotices(failures, false)).toEqual([]);
	});
	it("shows one notice per failed provider for a forced refresh; custom is the message alone", () => {
		expect(refreshNotices(failures, true)).toEqual([
			"Could not refresh Anthropic models: HTTP 401",
			"Could not reach http://localhost:1234/v1.",
		]);
	});
});
