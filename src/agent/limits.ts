import {
	INPUT_LIMIT_RANGE,
	OUTPUT_LIMIT_RANGE,
	getModelDefaults,
	type TokenLimitOverrides,
} from "../modelLimits";
import { isCustomModel } from "./llm/providers";

// Port of src/model_limits.py threshold arithmetic.
const AUTOCOMPACT_BUFFER_TOKENS = 13_000;
const WARNING_BUFFER_TOKENS = 20_000;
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

export function resolveContextLimits(
	modelId: string,
	overrides?: TokenLimitOverrides,
): ResolvedLimits {
	const defaults = getModelDefaults(modelId);
	const inputBase = overrides?.input ?? defaults.input;
	// A custom model has no table entry: its window is the user's setting.
	const clamped = clamp(inputBase, INPUT_LIMIT_RANGE);
	const window = isCustomModel(modelId) ? clamped : Math.min(defaults.input, clamped);
	const output = clamp(overrides?.output ?? defaults.output, OUTPUT_LIMIT_RANGE);
	const effective = window - output;
	const autocompact = effective - AUTOCOMPACT_BUFFER_TOKENS;
	return {
		window,
		output,
		effective,
		autocompact,
		warning: autocompact - WARNING_BUFFER_TOKENS,
		microcompact: Math.trunc(effective * MICROCOMPACT_TRIGGER_FRACTION),
	};
}
