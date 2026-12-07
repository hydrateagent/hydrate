import { describe, expect, it, vi } from "vitest";
import { bindContextWindowInput } from "./contextWindowField";

function typeInto(el: HTMLInputElement, value: string) {
	for (let i = 1; i <= value.length; i++) {
		el.value = value.slice(0, i);
		el.dispatchEvent(new Event("input"));
	}
}

function setup(saved = 32768) {
	const el = document.createElement("input");
	el.value = String(saved);
	const save = vi.fn(async (_n: number) => {});
	const notify = vi.fn();
	bindContextWindowInput(el, { current: () => saved, save, notify });
	return { el, save, notify };
}

describe("bindContextWindowInput", () => {
	it("does not validate or save while typing", () => {
		const { el, save, notify } = setup();
		typeInto(el, "65536");
		expect(notify).not.toHaveBeenCalled();
		expect(save).not.toHaveBeenCalled();
	});
	it("saves a valid value once on commit", () => {
		const { el, save, notify } = setup();
		typeInto(el, "65536");
		el.dispatchEvent(new Event("change"));
		expect(save).toHaveBeenCalledTimes(1);
		expect(save).toHaveBeenCalledWith(65536);
		expect(notify).not.toHaveBeenCalled();
	});
	it("shows one Notice for an invalid final value and restores the saved value", () => {
		const { el, save, notify } = setup(8192);
		typeInto(el, "100");
		el.dispatchEvent(new Event("change"));
		expect(notify).toHaveBeenCalledTimes(1);
		expect(notify.mock.calls[0][0]).toMatch(/whole number between 4,096 and 2,000,000/);
		expect(save).not.toHaveBeenCalled();
		expect(el.value).toBe("8192");
	});
	it("rejects non-integers and values above the range", () => {
		for (const v of ["4096.5", "abc", "", "2000001"]) {
			const { el, save, notify } = setup();
			el.value = v;
			el.dispatchEvent(new Event("change"));
			expect(notify).toHaveBeenCalledTimes(1);
			expect(save).not.toHaveBeenCalled();
		}
	});
});
