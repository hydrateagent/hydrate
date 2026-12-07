import { INPUT_LIMIT_RANGE } from "../modelLimits";

export interface ContextWindowBinding {
	/** The saved window, restored into the field when a committed value is invalid. */
	current: () => number;
	save: (window: number) => Promise<void>;
	notify: (message: string) => void;
}

/**
 * Validates the custom context-window field when its value is committed
 * (blur or Enter), not on each keystroke. An invalid value shows one message
 * and puts the saved window back in the field.
 */
export function bindContextWindowInput(el: HTMLInputElement, b: ContextWindowBinding): void {
	el.addEventListener("change", () => {
		const parsed = Number(el.value.trim());
		if (!Number.isInteger(parsed) || parsed < INPUT_LIMIT_RANGE.min || parsed > INPUT_LIMIT_RANGE.max) {
			b.notify(
				`Context window must be a whole number between ${INPUT_LIMIT_RANGE.min.toLocaleString("en-US")} and ${INPUT_LIMIT_RANGE.max.toLocaleString("en-US")}.`,
			);
			el.value = String(b.current());
			return;
		}
		void b.save(parsed);
	});
}
