// Refreshes the saved model lists. Pure (no obsidian imports): the plugin
// supplies the fetcher and shows the Notices.
import type { CatalogModel, CustomModelList, ProviderModelList } from "./agent/llm/modelLists";
import { PROVIDER_LABEL } from "./agent/llm/keys";
import { normalizeBaseUrl } from "./agent/llm/providers";

export const REFRESH_AGE_MS = 24 * 60 * 60 * 1000;

export type CatalogProvider = "openai" | "anthropic" | "google";
export const CATALOG_PROVIDERS: readonly CatalogProvider[] = ["openai", "anthropic", "google"];

export type ProviderModels = Partial<Record<CatalogProvider, ProviderModelList>> & { custom?: CustomModelList };

/** The settings slice the refresh reads and writes. */
export interface CatalogSettings {
	openaiSource: "apiKey" | "chatgptPlan";
	openaiApiKey: string;
	anthropicApiKey: string;
	googleApiKey: string;
	customProviderEnabled?: boolean;
	customBaseUrl?: string;
	customApiKey?: string;
	providerModels: ProviderModels;
}

/** True when the list is missing or was fetched more than 24 h ago. */
export function needsRefresh(list: ProviderModelList | undefined, now: number): boolean {
	return !list || now - list.fetchedAt > REFRESH_AGE_MS;
}

export interface RefreshFailure {
	provider: CatalogProvider | "custom";
	message: string;
}

export interface RefreshResult {
	changed: boolean;
	failures: RefreshFailure[];
}

type ListFetcher = (provider: CatalogProvider, apiKey: string) => Promise<CatalogModel[]>;
type CustomFetcher = (baseUrl: string, apiKey: string) => Promise<CatalogModel[]>;

/** True when the custom provider is enabled with a base URL, so its list can be read. */
export function customRefreshable(s: CatalogSettings): boolean {
	return s.customProviderEnabled === true && normalizeBaseUrl(s.customBaseUrl ?? "") !== "";
}

/** The saved custom list while it belongs to the current base URL; otherwise undefined. */
export function customListFor(s: CatalogSettings | { customBaseUrl?: string; providerModels?: ProviderModels }): CustomModelList | undefined {
	const list = s.providerModels?.custom;
	return list && list.baseUrl === normalizeBaseUrl(s.customBaseUrl ?? "") ? list : undefined;
}

function keyOf(s: CatalogSettings, provider: CatalogProvider): string {
	if (provider === "openai") return s.openaiSource === "apiKey" ? s.openaiApiKey : "";
	return provider === "anthropic" ? s.anthropicApiKey : s.googleApiKey;
}

/** True when some provider has a key (or the custom provider a base URL) the refresh would use. */
export function hasCatalogKey(s: CatalogSettings): boolean {
	return customRefreshable(s) || CATALOG_PROVIDERS.some((p) => keyOf(s, p).trim() !== "");
}

/** True when the OpenAI source just moved from the plan to the API key and an OpenAI key is set. */
export function openaiSourceRefreshNeeded(previous: CatalogSettings["openaiSource"], s: CatalogSettings): boolean {
	return previous === "chatgptPlan" && s.openaiSource === "apiKey" && s.openaiApiKey.trim() !== "";
}

/**
 * Fetches the model list of each provider that has a key (OpenAI only with
 * the API key source) and saves it in `settings.providerModels`. A failed
 * fetch leaves the old list and is reported once. Fresh lists are skipped
 * unless `force`. Fetch errors never carry the key.
 */
export async function refreshProviderLists(opts: {
	settings: CatalogSettings;
	force: boolean;
	only?: CatalogProvider | "custom";
	now: number;
	fetchList: ListFetcher;
	fetchCustom?: CustomFetcher;
}): Promise<RefreshResult> {
	const { settings, force, now, fetchList, fetchCustom } = opts;
	const targets = CATALOG_PROVIDERS.filter((p) => (!opts.only || p === opts.only) && keyOf(settings, p).trim() !== "")
		.filter((p) => force || needsRefresh(settings.providerModels[p], now));
	const outcomes = await Promise.all(
		targets.map(async (provider): Promise<RefreshFailure | null> => {
			try {
				const models = await fetchList(provider, keyOf(settings, provider).trim());
				settings.providerModels[provider] = { fetchedAt: now, models };
				return null;
			} catch (e) {
				return { provider, message: e instanceof Error ? e.message : String(e) };
			}
		}),
	);
	let attempted = targets.length;
	const customTarget =
		fetchCustom !== undefined &&
		(!opts.only || opts.only === "custom") &&
		customRefreshable(settings) &&
		(force || needsRefresh(customListFor(settings), now));
	if (customTarget) {
		attempted += 1;
		const baseUrl = normalizeBaseUrl(settings.customBaseUrl ?? "");
		try {
			const models = await fetchCustom(baseUrl, (settings.customApiKey ?? "").trim());
			settings.providerModels.custom = { fetchedAt: now, baseUrl, models };
		} catch (e) {
			outcomes.push({ provider: "custom", message: e instanceof Error ? e.message : String(e) });
		}
	}
	const failures = outcomes.filter((o): o is RefreshFailure => o !== null);
	return { changed: attempted > failures.length, failures };
}

/**
 * The Notice texts for failed refreshes: none for a non-forced (startup)
 * refresh, one per failed provider for a user-initiated one. The custom
 * provider's message already names its base URL, so it is shown alone.
 */
export function refreshNotices(failures: RefreshFailure[], force: boolean): string[] {
	if (!force) return [];
	return failures.map((f) =>
		f.provider === "custom" ? f.message : `Could not refresh ${PROVIDER_LABEL[f.provider]} models: ${f.message}`,
	);
}
