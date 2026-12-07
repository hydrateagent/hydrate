// @vitest-environment node
import { describe, expect, it } from "vitest";
import { resolveContextLimits } from "./limits";

describe("resolveContextLimits", () => {
	it("computes defaults for claude-sonnet-5", () => {
		expect(resolveContextLimits("claude-sonnet-5")).toEqual({
			window: 1_000_000,
			output: 64_000,
			effective: 936_000,
			autocompact: 923_000,
			warning: 903_000,
			microcompact: 374_400,
		});
	});
	it("clamps output and honours input override", () => {
		const r = resolveContextLimits("claude-sonnet-5", { input: 100_000, output: 1 });
		expect(r.output).toBe(256);
		expect(r.window).toBe(100_000);
	});
	it("caps window at the model window", () => {
		expect(resolveContextLimits("claude-sonnet-5", { input: 5_000_000 }).window).toBe(1_000_000);
	});
	it("clamps input override up to the minimum", () => {
		expect(resolveContextLimits("claude-sonnet-5", { input: 10 }).window).toBe(4_096);
	});
	it("floors microcompact", () => {
		const r = resolveContextLimits("claude-sonnet-5", { input: 100_001, output: 257 });
		expect(r.microcompact).toBe(Math.floor((100_001 - 257) * 0.4));
	});
	it("uses gpt-6-sol limits for an unknown gpt- slug", () => {
		expect(resolveContextLimits("gpt-6.2-astra")).toEqual(resolveContextLimits("gpt-6-sol"));
	});
	it("uses a plan context window passed as the input override", () => {
		const r = resolveContextLimits("gpt-6.2-astra", { input: 400_000 });
		expect(r.window).toBe(400_000);
		expect(r.output).toBe(resolveContextLimits("gpt-6-sol").output);
	});
});

describe("resolveContextLimits custom", () => {
	it("accepts a 4096 window without clamping it up", () => {
		expect(resolveContextLimits("custom:m", { input: 4096, output: 1024 }).window).toBe(4096);
	});
	it("is not capped by the fallback window", () => {
		expect(resolveContextLimits("custom:m", { input: 500_000 }).window).toBe(500_000);
	});
});
