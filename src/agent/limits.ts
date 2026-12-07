import {
	INPUT_LIMIT_RANGE,
	OUTPUT_LIMIT_RANGE,
	getModelDefaults,
	type TokenLimitOverrides,
	type TokenLimits,
} from "../modelLimits";
import { isCustomModel } from "./llm/providers";

// Port of src/model_limits.py threshold arithmetic. On a small window the
// buffers shrink to a fraction of the usable window, so both thresholds stay
// positive and the agent does not compact on every step.
const AUTOCOMPACT_BUFFER_TOKENS = 13_000;
const WARNING_BUFFER_TOKENS = 20_000;
const AUTOCOMPACT_BUFFER_FRACTION = 0.2;
const WARNING_BUFFER_FRACTION = 0.2;
const MICROCOMPACT_TRIGGER_FRACTION = 0.4;

export interface ResolvedLimits {
	window: number;
	output: number;
	effective: number;
	autocompact: number;
	warning: number;
	microcompact: number;
}

const clamp = (v: number, r: { min: number; max: number }) => Math.max(r.min, Math.min(r.max, v));

/**
 * The agent's context limits for a model. `defaults` are the model's own
 * sizes (a plan, model-list or custom window included); without them the
 * built-in table applies. The window is the override (else the default),
 * clamped to INPUT_LIMIT_RANGE and at most the model's own window.
 */
export function resolveContextLimits(
	modelId: string,
	overrides?: TokenLimitOverrides,
	defaults: TokenLimits = getModelDefaults(modelId),
): ResolvedLimits {
	const inputBase = overrides?.input ?? defaults.input;
	// A custom model has no table entry: its window is the user's setting.
	const clamped = clamp(inputBase, INPUT_LIMIT_RANGE);
	const window = isCustomModel(modelId) ? clamped : Math.min(clamp(defaults.input, INPUT_LIMIT_RANGE), clamped);
	const output = clamp(overrides?.output ?? defaults.output, OUTPUT_LIMIT_RANGE);
	const effective = window - output;
	const autocompact =
		effective - Math.min(AUTOCOMPACT_BUFFER_TOKENS, Math.floor(effective * AUTOCOMPACT_BUFFER_FRACTION));
	return {
		window,
		output,
		effective,
		autocompact,
		warning: autocompact - Math.min(WARNING_BUFFER_TOKENS, Math.floor(effective * WARNING_BUFFER_FRACTION)),
		microcompact: Math.trunc(effective * MICROCOMPACT_TRIGGER_FRACTION),
	};
}
