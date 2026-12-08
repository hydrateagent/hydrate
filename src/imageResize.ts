// Draws a large image smaller so a model accepts it. Used by readImage,
// fetchImage and images dragged or pasted into the chat.
import { MAX_IMAGE_BYTES } from "./imageTools";
import type { RenderSize } from "./svgRaster";

type OutMime = "image/png" | "image/jpeg";

/** A decoded image, drawn as many times as needed, then closed. */
export interface DecodedImage {
	width: number;
	height: number;
	draw(size: RenderSize, outMime: OutMime): Promise<ArrayBuffer>;
	close(): void;
}

/** Decodes images. The browser version is below; tests pass a fake. */
export interface ImageCodec {
	decode(bytes: ArrayBuffer, mime: string): Promise<DecodedImage>;
}

export interface FittedImage {
	bytes: ArrayBuffer;
	mime: string;
	/** Set when the image was resized, for the model. */
	note?: string;
}

/** Largest download or file Hydrate decodes before resizing. */
export const MAX_SOURCE_BYTES = 20_000_000;
const MAX_SIDE = 2048;
const SHRINK_SIDES = [1536, 1024, 768];
const JPEG_QUALITY = 0.85;

const mb = (n: number) => `${(n / 1_000_000).toFixed(1)} MB`;

/** Scales (w, h) so the longest side is `side`, keeping the aspect ratio. */
function scaleTo(size: RenderSize, side: number): RenderSize {
	const k = side / Math.max(size.width, size.height);
	return {
		width: Math.max(1, Math.round(size.width * k)),
		height: Math.max(1, Math.round(size.height * k)),
	};
}

/**
 * The image unchanged when it is within MAX_IMAGE_BYTES and MAX_SIDE;
 * otherwise drawn with its longest side at min(longest, 2048), then 1536,
 * 1024, 768, until it fits. A PNG is tried as PNG before JPEG at each side,
 * except at its own size, where only JPEG can make it smaller.
 */
export async function fitImage(
	bytes: ArrayBuffer,
	mime: string,
	codec: ImageCodec = browserCodec,
): Promise<FittedImage> {
	if (bytes.byteLength > MAX_SOURCE_BYTES) {
		throw new Error(`Image too large to load (${mb(bytes.byteLength)} > ${mb(MAX_SOURCE_BYTES)}).`);
	}
	let image: DecodedImage;
	try {
		image = await codec.decode(bytes, mime);
	} catch (e) {
		throw new Error(`Could not read the image: ${e instanceof Error ? e.message : String(e)}`);
	}
	try {
		const size = { width: image.width, height: image.height };
		const longest = Math.max(size.width, size.height);
		if (bytes.byteLength <= MAX_IMAGE_BYTES && longest <= MAX_SIDE) return { bytes, mime };

		const first = Math.min(longest, MAX_SIDE);
		const sides = [first, ...SHRINK_SIDES.filter((s) => s < first)];
		for (const side of sides) {
			const target = scaleTo(size, side);
			const sameSize = side === longest;
			const formats: OutMime[] = mime === "image/png" && !sameSize ? ["image/png", "image/jpeg"] : ["image/jpeg"];
			for (const outMime of formats) {
				const out = await image.draw(target, outMime);
				if (out.byteLength <= MAX_IMAGE_BYTES) {
					return { bytes: out, mime: outMime, note: resizeNote(size, target, sameSize, mime) };
				}
			}
		}
		throw new Error(`Image too large to send, even at ${sides[sides.length - 1]} px.`);
	} finally {
		image.close();
	}
}

function resizeNote(from: RenderSize, to: RenderSize, sameSize: boolean, mime: string): string {
	const what = sameSize
		? "Re-encoded as JPEG to fit."
		: `Resized from ${from.width}×${from.height} to ${to.width}×${to.height}.`;
	return mime === "image/gif" ? `${what} First frame only.` : what;
}

/** Browser codec: createImageBitmap decodes once (photos turned upright), a canvas draws and encodes. */
export const browserCodec: ImageCodec = {
	async decode(bytes, mime) {
		const bitmap = await createImageBitmap(new Blob([bytes], { type: mime }), {
			imageOrientation: "from-image",
		});
		return {
			width: bitmap.width,
			height: bitmap.height,
			close: () => bitmap.close(),
			async draw(size, outMime) {
				const canvas = createEl("canvas");
				canvas.width = size.width;
				canvas.height = size.height;
				const ctx = canvas.getContext("2d");
				if (!ctx) throw new Error("Could not resize the image: no 2d canvas");
				if (outMime === "image/jpeg") {
					// JPEG has no transparency; white keeps dark lines visible.
					ctx.fillStyle = "#ffffff";
					ctx.fillRect(0, 0, size.width, size.height);
				}
				ctx.imageSmoothingQuality = "high";
				ctx.drawImage(bitmap, 0, 0, size.width, size.height);
				const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, outMime, JPEG_QUALITY));
				if (!blob) throw new Error("Could not resize the image: the canvas gave no image");
				return blob.arrayBuffer();
			},
		};
	},
};
