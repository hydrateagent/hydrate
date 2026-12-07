// Per-model token-limit defaults and override bounds. src/agent/limits.ts
// resolves them (with any user overrides) into the agent's context limits.

export type TokenLimits = {
	input: number;
	output: number;
};

export type TokenLimitOverrides = {
	input?: number;
	output?: number;
};

// output default / input default (context window), per model.
export const MODEL_TOKEN_LIMITS: Record<string, TokenLimits> = {
	"gpt-6-luna": { output: 32_768, input: 1_050_000 },
	"gpt-6-sol": { output: 32_768, input: 1_050_000 },
	"gpt-6-astra": { output: 32_768, input: 1_050_000 },
	"claude-opus-5-5": { output: 32_000, input: 1_000_000 },
	"claude-sonnet-5": { output: 64_000, input: 1_000_000 },
	"claude-fable-5-1": { output: 64_000, input: 1_000_000 },
	"gemini-3.8-flash": { output: 65_536, input: 1_048_576 },
	"gemini-3.5-flash-lite": { output: 65_536, input: 1_048_576 },
	"gpt-5.5": { output: 32_768, input: 400_000 },
	"gpt-5.4": { output: 32_768, input: 400_000 },
	"gpt-5.4-mini": { output: 32_768, input: 400_000 },
	"gpt-5.4-nano": { output: 32_768, input: 400_000 },
	"claude-opus-4-8": { output: 32_000, input: 200_000 },
	"claude-sonnet-4-6": { output: 64_000, input: 200_000 },
	"claude-haiku-4-5": { output: 64_000, input: 200_000 },
	"gemini-3.1-pro-preview": { output: 65_536, input: 1_000_000 },
	"gemini-3.5-flash": { output: 65_536, input: 1_000_000 },
	"gemini-3.1-flash-lite": { output: 65_536, input: 1_000_000 },
};

// Unknown model (not in the table above) ⇒ conservative fallback.
export const FALLBACK_TOKEN_LIMITS: TokenLimits = {
	output: 32_768,
	input: 200_000,
};

// Override bounds: the settings UI rejects values outside these ranges and
// src/agent/limits.ts clamps to them.
export const OUTPUT_LIMIT_RANGE = { min: 256, max: 131_072 };
export const INPUT_LIMIT_RANGE = { min: 4_096, max: 2_000_000 };

// ChatGPT plan models and the OpenAI model list carry slugs this table does
// not know; an unknown gpt-6 or newer slug takes the gpt-6-sol limits, an
// older one the fallback.
const UNKNOWN_GPT_LIMITS_FROM = "gpt-6-sol";
const UNKNOWN_GPT_MIN_MAJOR = 6;

const DATE_SUFFIX = /-\d{8}$/;

/** The major version of a `gpt-<n>` id, or null when the id carries none. */
export function gptMajor(id: string): number | null {
	const m = /^gpt-(\d+)/.exec(id);
	return m ? Number(m[1]) : null;
}

/** The id without a trailing `-YYYYMMDD` date (`claude-haiku-4-5-20251001` ⇒ `claude-haiku-4-5`). */
export function undatedId(id: string): string {
	return id.replace(DATE_SUFFIX, "");
}

/** Per-model defaults, used for settings UI placeholders. A dated id matches its undated entry. */
export function getModelDefaults(model: string): TokenLimits {
	const known = MODEL_TOKEN_LIMITS[model] ?? MODEL_TOKEN_LIMITS[undatedId(model)];
	if (known) return known;
	if ((gptMajor(model) ?? 0) >= UNKNOWN_GPT_MIN_MAJOR) return MODEL_TOKEN_LIMITS[UNKNOWN_GPT_LIMITS_FROM];
	return FALLBACK_TOKEN_LIMITS;
}

/**
 * Resolves the effective token limits for a model: an explicit override
 * wins, otherwise the model's default (or the conservative fallback for
 * an unrecognized model).
 */
export function resolveLimits(
	model: string,
	overrides?: TokenLimitOverrides,
): TokenLimits {
	const defaults = getModelDefaults(model);
	return {
		input: overrides?.input ?? defaults.input,
		output: overrides?.output ?? defaults.output,
	};
}
