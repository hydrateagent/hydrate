import { describe, expect, it } from "vitest";
import { processImageFiles } from "./imageUtils";
import type { ImageCodec } from "../../imageResize";
import { MAX_SOURCE_BYTES } from "../../imageResize";
import { MAX_IMAGE_BYTES } from "../../imageTools";

const bigCodec: ImageCodec = {
	decode: () =>
		Promise.resolve({
			width: 4000,
			height: 3000,
			draw: () => Promise.resolve(new Uint8Array([7, 7, 7]).buffer),
			close: () => undefined,
		}),
};

const file = (bytes: number, name: string, type: string) => new File([new Uint8Array(bytes)], name, { type });

describe("processImageFiles", () => {
	it("resizes a large dropped image", async () => {
		const { attachments, errors } = await processImageFiles([file(3_000_000, "photo.jpg", "image/jpeg")], bigCodec);
		expect(errors).toEqual([]);
		expect(attachments).toEqual([{ data: "BwcH", mimeType: "image/jpeg", filename: "photo.jpg" }]);
	});

	it("keeps a small image as it is", async () => {
		const small: ImageCodec = {
			decode: () => Promise.resolve({ width: 10, height: 10, draw: () => Promise.reject(new Error("unused")), close: () => undefined }),
		};
		const { attachments } = await processImageFiles([file(3, "a.png", "image/png")], small);
		expect(attachments).toEqual([{ data: "AAAA", mimeType: "image/png", filename: "a.png" }]);
	});

	it("refuses a file over the source limit", async () => {
		const { attachments, errors } = await processImageFiles(
			[file(MAX_SOURCE_BYTES + 1, "huge.png", "image/png")],
			bigCodec,
		);
		expect(attachments).toEqual([]);
		expect(errors[0]).toMatch(/too large/i);
	});

	it("reports an image that is still too big", async () => {
		const stuck: ImageCodec = {
			decode: () =>
				Promise.resolve({
					width: 4000,
					height: 3000,
					draw: () => Promise.resolve(new ArrayBuffer(MAX_IMAGE_BYTES + 1)),
					close: () => undefined,
				}),
		};
		const { errors } = await processImageFiles([file(3_000_000, "x.webp", "image/webp")], stuck);
		expect(errors[0]).toMatch(/x\.webp.*768 px/);
	});
});
