import { describe, expect, it, vi } from "vitest";
import { MAX_IMAGE_BYTES } from "./imageTools";
import { asSvgError, prepareSvg, svgToPng, type RenderSize, type SvgRasterizer } from "./svgRaster";

const enc = (s: string) => new TextEncoder().encode(s).buffer;
const svg = (attrs: string) => `<svg xmlns="http://www.w3.org/2000/svg" ${attrs}><rect/></svg>`;

describe("prepareSvg size", () => {
	const cases: [string, string, RenderSize][] = [
		["small size scales up to 512", 'width="300" height="150"', { width: 512, height: 256 }],
		["big size scales down to 2048", 'width="4000" height="1000"', { width: 2048, height: 512 }],
		["px units are numbers", 'width="150px" height="300px"', { width: 256, height: 512 }],
		["viewBox only", 'viewBox="0 0 800 600"', { width: 800, height: 600 }],
		["percent width falls back to viewBox", 'width="100%" viewBox="0 0 200 100"', { width: 512, height: 256 }],
		["comma viewBox", 'viewBox="0,0,1000,500"', { width: 1000, height: 500 }],
		["no size at all", "", { width: 1024, height: 1024 }],
		["zero viewBox falls back to default", 'viewBox="0 0 0 0"', { width: 1024, height: 1024 }],
	];
	for (const [name, attrs, want] of cases) {
		it(name, () => {
			expect(prepareSvg(svg(attrs)).size, name).toEqual(want);
		});
	}

	it("keeps very thin shapes at least 1 px", () => {
		expect(prepareSvg(svg('width="10000" height="1"')).size).toEqual({ width: 2048, height: 1 });
	});
});

describe("prepareSvg markup", () => {
	it("adds xmlns when it is missing", () => {
		const out = prepareSvg('<svg width="10" height="10"><rect/></svg>').svg;
		expect(out).toContain('xmlns="http://www.w3.org/2000/svg"');
	});

	it("keeps an existing xmlns once", () => {
		const out = prepareSvg(svg('width="10" height="10"')).svg;
		expect(out.match(/xmlns="http:\/\/www\.w3\.org\/2000\/svg"/g)).toHaveLength(1);
	});

	it("accepts a BOM and an xml header", () => {
		const text = '﻿<?xml version="1.0" encoding="UTF-8"?>\n' + svg('viewBox="0 0 800 600"');
		expect(prepareSvg(text).size).toEqual({ width: 800, height: 600 });
	});

	it("rejects markup that is not svg", () => {
		expect(() => prepareSvg("<html></html>")).toThrow(/not a valid svg/i);
		expect(() => prepareSvg("<svg")).toThrow(/not a valid svg/i);
		expect(() => prepareSvg("hello")).toThrow(/not a valid svg/i);
	});
});

describe("svgToPng", () => {
	it("passes the prepared size and returns the rasterizer's bytes", async () => {
		const png = new Uint8Array([9, 9]).buffer;
		const fake = vi.fn<SvgRasterizer>(() => Promise.resolve(png));
		const out = await svgToPng(enc(svg('viewBox="0 0 800 600"')), fake);
		expect(out).toBe(png);
		expect(fake).toHaveBeenCalledTimes(1);
		expect(fake.mock.calls[0][1]).toEqual({ width: 800, height: 600 });
	});

	it("draws again at 1024 when the png is too big", async () => {
		const small = new Uint8Array(10).buffer;
		const fake = vi
			.fn<SvgRasterizer>()
			.mockResolvedValueOnce(new Uint8Array(MAX_IMAGE_BYTES + 1).buffer)
			.mockResolvedValueOnce(small);
		const out = await svgToPng(enc(svg('width="2000" height="1000"')), fake);
		expect(out).toBe(small);
		expect(fake.mock.calls[1][1]).toEqual({ width: 1024, height: 512 });
	});

	it("gives up after the 512 attempt", async () => {
		const fake = vi.fn<SvgRasterizer>(() => Promise.resolve(new Uint8Array(MAX_IMAGE_BYTES + 1).buffer));
		await expect(svgToPng(enc(svg('width="2000" height="1000"')), fake)).rejects.toThrow(/svg.*too large/i);
		expect(fake.mock.calls.map((c) => c[1])).toEqual([
			{ width: 2000, height: 1000 },
			{ width: 1024, height: 512 },
			{ width: 512, height: 256 },
		]);
	});

	it("refuses an svg input over the size limit without drawing", async () => {
		const fake = vi.fn<SvgRasterizer>();
		await expect(svgToPng(new Uint8Array(MAX_IMAGE_BYTES + 1).buffer, fake)).rejects.toThrow(/svg.*too large/i);
		expect(fake).not.toHaveBeenCalled();
	});

	it("passes rasterizer errors through", async () => {
		const fake = vi.fn<SvgRasterizer>(() => Promise.reject(new Error("Could not draw svg: timed out after 10 s")));
		await expect(svgToPng(enc(svg("")), fake)).rejects.toThrow(/could not draw svg/i);
	});
});

describe("prepareSvg render attributes", () => {
	it("sets width and height to the render size and keeps the old size as a viewBox", () => {
		const out = prepareSvg(svg('width="300" height="150"')).svg;
		expect(out).toMatch(/width="512"/);
		expect(out).toMatch(/height="256"/);
		expect(out).toMatch(/viewBox="0 0 300 150"/);
	});

	it("keeps an existing viewBox", () => {
		const out = prepareSvg(svg('width="100%" viewBox="0 0 200 100"')).svg;
		expect(out).toMatch(/viewBox="0 0 200 100"/);
		expect(out).toMatch(/width="512"/);
	});
});

describe("prepareSvg namespace edge cases", () => {
	const rootNs = (markup: string) =>
		new DOMParser().parseFromString(markup, "image/svg+xml").documentElement.namespaceURI;

	it("puts xmlns on the root when a comment before it mentions <svg", () => {
		const out = prepareSvg('<!-- old <svg> icon --><svg width="10" height="10"><rect/></svg>').svg;
		expect(rootNs(out)).toBe("http://www.w3.org/2000/svg");
	});

	it("puts xmlns on the root when only a nested svg has it", () => {
		const out = prepareSvg(
			'<svg width="10" height="10"><svg xmlns="http://www.w3.org/2000/svg"><rect/></svg></svg>',
		).svg;
		expect(rootNs(out)).toBe("http://www.w3.org/2000/svg");
	});
});

describe("asSvgError", () => {
	it("prefixes browser errors so the message names svg", () => {
		expect(asSvgError(new DOMException("The canvas has been tainted", "SecurityError")).message).toBe(
			"Could not draw svg: The canvas has been tainted",
		);
		expect(asSvgError("boom").message).toBe("Could not draw svg: boom");
	});

	it("keeps errors that already name svg", () => {
		const e = new Error("Could not draw svg: timed out after 10 s");
		expect(asSvgError(e)).toBe(e);
	});
});
