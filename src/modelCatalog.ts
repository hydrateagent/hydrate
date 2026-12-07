// Refreshes the saved model lists. Pure (no obsidian imports): the plugin
// supplies the fetcher and shows the Notices.
import type { CatalogModel, ProviderModelList } from "./agent/llm/modelLists";

export const REFRESH_AGE_MS = 24 * 60 * 60 * 1000;

export type CatalogProvider = "openai" | "anthropic" | "google";
export const CATALOG_PROVIDERS: readonly CatalogProvider[] = ["openai", "anthropic", "google"];

export type ProviderModels = Partial<Record<CatalogProvider, ProviderModelList>>;

/** The settings slice the refresh reads and writes. */
export interface CatalogSettings {
	openaiSource: "apiKey" | "chatgptPlan";
	openaiApiKey: string;
	anthropicApiKey: string;
	googleApiKey: string;
	providerModels: ProviderModels;
}

/** True when the list is missing or was fetched more than 24 h ago. */
export function needsRefresh(list: ProviderModelList | undefined, now: number): boolean {
	return !list || now - list.fetchedAt > REFRESH_AGE_MS;
}

export interface RefreshFailure {
	provider: CatalogProvider;
	message: string;
}

export interface RefreshResult {
	changed: boolean;
	failures: RefreshFailure[];
}

type ListFetcher = (provider: CatalogProvider, apiKey: string) => Promise<CatalogModel[]>;

function keyOf(s: CatalogSettings, provider: CatalogProvider): string {
	if (provider === "openai") return s.openaiSource === "apiKey" ? s.openaiApiKey : "";
	return provider === "anthropic" ? s.anthropicApiKey : s.googleApiKey;
}

/** True when some built-in provider has a key the refresh would use. */
export function hasCatalogKey(s: CatalogSettings): boolean {
	return CATALOG_PROVIDERS.some((p) => keyOf(s, p).trim() !== "");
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
	only?: CatalogProvider;
	now: number;
	fetchList: ListFetcher;
}): Promise<RefreshResult> {
	const { settings, force, now, fetchList } = opts;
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
	const failures = outcomes.filter((o): o is RefreshFailure => o !== null);
	return { changed: targets.length > failures.length, failures };
}
