import { describe, expect, it, vi } from "vitest";
import { fitImage, MAX_SOURCE_BYTES, type ImageCodec } from "./imageResize";
import { MAX_IMAGE_BYTES } from "./imageTools";
import type { RenderSize } from "./svgRaster";

const buf = (n: number) => new ArrayBuffer(n);

/** Fake codec: the image is `size`; draw returns `sizeOf(outMime, size)` bytes. */
function fakeCodec(size: RenderSize, sizeOf: (outMime: string, s: RenderSize) => number) {
	const encode = vi.fn(async (s: RenderSize, outMime: "image/png" | "image/jpeg") => buf(sizeOf(outMime, s)));
	const close = vi.fn();
	const measure = vi.fn(async () => ({ ...size, draw: encode, close }));
	return { codec: { decode: measure } as ImageCodec, encode, measure, close };
}

const big = MAX_IMAGE_BYTES + 1;

describe("fitImage", () => {
	it("returns a small image unchanged", async () => {
		const { codec, encode } = fakeCodec({ width: 800, height: 600 }, () => 10);
		const input = buf(1000);
		const out = await fitImage(input, "image/gif", codec);
		expect(out).toEqual({ bytes: input, mime: "image/gif" });
		expect(encode).not.toHaveBeenCalled();
	});

	it("keeps a PNG as PNG when it fits at 2048", async () => {
		const { codec, encode } = fakeCodec({ width: 4000, height: 3000 }, () => 500);
		const out = await fitImage(buf(big), "image/png", codec);
		expect(out.mime).toBe("image/png");
		expect(encode).toHaveBeenCalledTimes(1);
		expect(encode.mock.calls[0][0]).toEqual({ width: 2048, height: 1536 });
		expect(out.note).toBe("Resized from 4000×3000 to 2048×1536.");
	});

	it("falls back to JPEG at the same side when the PNG is still too big", async () => {
		const { codec, encode } = fakeCodec({ width: 4000, height: 3000 }, (m) => (m === "image/png" ? big : 500));
		const out = await fitImage(buf(big), "image/png", codec);
		expect(out.mime).toBe("image/jpeg");
		expect(encode.mock.calls.map((c) => [c[1], c[0].width])).toEqual([
			["image/png", 2048],
			["image/jpeg", 2048],
		]);
	});

	it("resizes an image over 2048 px even when the bytes are small", async () => {
		const { codec } = fakeCodec({ width: 4000, height: 1000 }, () => 100);
		const out = await fitImage(buf(200_000), "image/jpeg", codec);
		expect(out.mime).toBe("image/jpeg");
		expect(out.note).toBe("Resized from 4000×1000 to 2048×512.");
	});

	it("starts at the image's own size when it is under 2048 px, then steps down", async () => {
		const { codec, encode } = fakeCodec({ width: 1800, height: 900 }, (_m, s) => (s.width > 1536 ? big : 100));
		const out = await fitImage(buf(big), "image/jpeg", codec);
		expect(encode.mock.calls.map((c) => c[0].width)).toEqual([1800, 1536]);
		expect(out.note).toBe("Resized from 1800×900 to 1536×768.");
	});

	it("errors when nothing fits, even at 768 px", async () => {
		const { codec } = fakeCodec({ width: 4000, height: 3000 }, () => big);
		await expect(fitImage(buf(big), "image/webp", codec)).rejects.toThrow(/768 px/);
	});

	it("refuses a source over the source limit without decoding it", async () => {
		const { codec, measure } = fakeCodec({ width: 10, height: 10 }, () => 10);
		await expect(fitImage(buf(MAX_SOURCE_BYTES + 1), "image/jpeg", codec)).rejects.toThrow(/too large/i);
		expect(measure).not.toHaveBeenCalled();
	});

	it("names a decode failure", async () => {
		const codec: ImageCodec = { decode: () => Promise.reject(new Error("bad data")) };
		await expect(fitImage(buf(big), "image/png", codec)).rejects.toThrow("Could not read the image: bad data");
	});

	it("keeps a tall narrow image at least 1 px wide", async () => {
		const { codec } = fakeCodec({ width: 500, height: 8000 }, () => 100);
		const out = await fitImage(buf(100), "image/png", codec);
		expect(out.note).toBe("Resized from 500×8000 to 128×2048.");
	});

	it("re-encodes a PNG at its own size as JPEG and says so", async () => {
		const { codec, encode, close } = fakeCodec({ width: 1800, height: 900 }, () => 100);
		const out = await fitImage(buf(big), "image/png", codec);
		expect(encode.mock.calls.map((c) => [c[1], c[0].width])).toEqual([["image/jpeg", 1800]]);
		expect(out).toMatchObject({ mime: "image/jpeg", note: "Re-encoded as JPEG to fit." });
		expect(close).toHaveBeenCalledTimes(1);
	});

	it("says a resized GIF keeps only its first frame", async () => {
		const { codec } = fakeCodec({ width: 4000, height: 2000 }, () => 100);
		const out = await fitImage(buf(100), "image/gif", codec);
		expect(out.note).toBe("Resized from 4000×2000 to 2048×1024. First frame only.");
	});

	it("decodes once and closes the image even when nothing fits", async () => {
		const { codec, measure, close } = fakeCodec({ width: 4000, height: 3000 }, () => big);
		await expect(fitImage(buf(big), "image/png", codec)).rejects.toThrow(/768 px/);
		expect(measure).toHaveBeenCalledTimes(1);
		expect(close).toHaveBeenCalledTimes(1);
	});
});
