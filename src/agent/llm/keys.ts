import { type ApiKeys, CUSTOM_CONFIG_ERROR, type Provider, providerOf } from "./providers";

export const PROVIDER_LABEL: Record<Provider, string> = {
	openai: "OpenAI",
	anthropic: "Anthropic",
	google: "Google",
	custom: "Custom",
};

// Same prefixes the retired Hydrate backend enforced; here they only warn.
const KEY_PREFIX: Record<Exclude<Provider, "custom">, string> = {
	openai: "sk-",
	anthropic: "sk-ant-",
	google: "AIza",
};

// For the custom provider this is its base URL, so a missing value means it is not configured.
export function keyFor(provider: Provider, keys: ApiKeys): string {
	return provider === "custom" ? (keys.custom?.baseUrl ?? "") : keys[provider];
}

/**
 * The provider whose key the model needs but is not set, or null when it is set.
 * Throws ConfigError (via providerOf) for an unknown model id.
 */
export function missingKeyFor(modelId: string, keys: ApiKeys): Provider | null {
	const provider = providerOf(modelId);
	return keyFor(provider, keys).trim() ? null : provider;
}

/** Soft format check for display only; never blocks saving or use. Empty key → null. */
export function keyFormatWarning(provider: Provider, key: string): string | null {
	const trimmed = key.trim();
	if (!trimmed || provider === "custom") return null;
	const prefix = KEY_PREFIX[provider];
	if (trimmed.startsWith(prefix)) return null;
	return `${PROVIDER_LABEL[provider]} keys usually start with "${prefix}". Check that you pasted the right key.`;
}

/** Settings-tab warning shown under the model dropdown, or null when the model's key is set. */
export function modelKeyWarning(modelId: string, keys: ApiKeys): string | null {
	const missing = missingKeyFor(modelId, keys);
	if (missing === "custom") return CUSTOM_CONFIG_ERROR;
	return missing ? `No ${PROVIDER_LABEL[missing]} key set. Add it below to use this model.` : null;
}
