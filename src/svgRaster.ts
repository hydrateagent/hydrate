// Turns SVG into PNG so the model can see it. Model vision input takes only
// png, jpeg, gif and webp (see SUPPORTED_MEDIA_TYPES in src/agent/context/toolResults.ts).
import { MAX_IMAGE_BYTES } from "./imageTools";

export interface RenderSize {
	width: number;
	height: number;
}

/** Draws prepared SVG markup at the given size and returns PNG bytes. */
export type SvgRasterizer = (svg: string, size: RenderSize) => Promise<ArrayBuffer>;

const SVG_NS = "http://www.w3.org/2000/svg";
const DEFAULT_SIDE = 1024;
const MIN_SIDE = 512;
const MAX_SIDE = 2048;
const SHRINK_SIDES = [1024, 512];
const LOAD_TIMEOUT_MS = 10_000;

function parseLength(value: string | null): number | null {
	if (!value) return null;
	const m = /^\s*([0-9]*\.?[0-9]+)\s*(px)?\s*$/i.exec(value);
	if (!m) return null;
	const n = Number(m[1]);
	return n > 0 ? n : null;
}

function parseViewBox(value: string | null): { w: number; h: number } | null {
	if (!value) return null;
	const parts = value.trim().split(/[\s,]+/).map(Number);
	if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) return null;
	const [, , w, h] = parts;
	return w > 0 && h > 0 ? { w, h } : null;
}

/** Scales (w, h) so the longest side is `side`, keeping the aspect ratio. */
function scaleTo(w: number, h: number, side: number): RenderSize {
	const k = side / Math.max(w, h);
	return { width: Math.max(1, Math.round(w * k)), height: Math.max(1, Math.round(h * k)) };
}

function clampSide(longest: number): number {
	return Math.min(MAX_SIDE, Math.max(MIN_SIDE, longest));
}

function parseSvgRoot(text: string): Element {
	const doc = new DOMParser().parseFromString(text, "image/svg+xml");
	const root = doc.documentElement;
	if (doc.getElementsByTagName("parsererror").length > 0 || !root || root.localName !== "svg") {
		throw new Error("Not a valid svg: the file is not well-formed SVG markup");
	}
	return root;
}

/** Makes sure an error from drawing names svg, so the model can tell the user. */
export function asSvgError(e: unknown): Error {
	if (e instanceof Error && e.message.startsWith("Could not draw svg")) return e;
	const message = e instanceof Error || e instanceof DOMException ? e.message : String(e);
	return new Error(`Could not draw svg: ${message}`);
}

/**
 * Checks that `text` is an SVG document and readies it for drawing as an image:
 * adds the SVG namespace if missing, keeps the drawing's own size as a viewBox,
 * and sets width/height to the render size.
 */
export function prepareSvg(text: string): { svg: string; size: RenderSize } {
	const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
	let root = parseSvgRoot(src);
	if (root.namespaceURI !== SVG_NS) {
		// Chromium draws an SVG image only when its root is in the SVG namespace.
		// Serialize the root alone (comments and doctype before it drop out),
		// so the tag at index 0 is the root, then add xmlns there.
		const rootText = new XMLSerializer().serializeToString(root);
		root = parseSvgRoot(rootText.replace(/^<svg\b/, `<svg xmlns="${SVG_NS}"`));
	}

	const w = parseLength(root.getAttribute("width"));
	const h = parseLength(root.getAttribute("height"));
	const box = parseViewBox(root.getAttribute("viewBox"));
	let size: RenderSize;
	if (w && h) {
		size = scaleTo(w, h, clampSide(Math.max(w, h)));
		if (!box) root.setAttribute("viewBox", `0 0 ${w} ${h}`);
	} else if (box) {
		size = scaleTo(box.w, box.h, clampSide(Math.max(box.w, box.h)));
	} else {
		size = { width: DEFAULT_SIDE, height: DEFAULT_SIDE };
	}
	root.setAttribute("width", String(size.width));
	root.setAttribute("height", String(size.height));
	return { svg: new XMLSerializer().serializeToString(root), size };
}

/** Browser implementation: draws through an <img>, so scripts and external resources never load. */
export const rasterizeSvg: SvgRasterizer = (svg, size) =>
	new Promise<ArrayBuffer>((resolve, reject) => {
		const img = new Image();
		const timer = window.setTimeout(() => {
			img.onload = img.onerror = null;
			img.src = "";
			reject(new Error(`Could not draw svg: timed out after ${LOAD_TIMEOUT_MS / 1000} s`));
		}, LOAD_TIMEOUT_MS);
		img.onerror = () => {
			window.clearTimeout(timer);
			reject(new Error("Could not draw svg: the image did not load"));
		};
		img.onload = () => {
			window.clearTimeout(timer);
			try {
				const canvas = createEl("canvas");
				canvas.width = size.width;
				canvas.height = size.height;
				const ctx = canvas.getContext("2d");
				if (!ctx) throw new Error("Could not draw svg: no 2d canvas");
				ctx.fillStyle = "#ffffff";
				ctx.fillRect(0, 0, size.width, size.height);
				ctx.drawImage(img, 0, 0, size.width, size.height);
				canvas.toBlob((blob) => {
					if (!blob) {
						reject(new Error("Could not draw svg: the canvas gave no image"));
						return;
					}
					blob.arrayBuffer().then(resolve, (e: unknown) => reject(asSvgError(e)));
				}, "image/png");
			} catch (e) {
				reject(asSvgError(e));
			}
		};
		img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
	});

/** SVG bytes in, PNG bytes out. Draws smaller when the PNG is over MAX_IMAGE_BYTES. */
export async function svgToPng(
	bytes: ArrayBuffer,
	rasterize: SvgRasterizer = rasterizeSvg,
): Promise<ArrayBuffer> {
	if (bytes.byteLength > MAX_IMAGE_BYTES) {
		throw new Error(`The svg is too large (${bytes.byteLength} bytes > ${MAX_IMAGE_BYTES}).`);
	}
	const { svg, size } = prepareSvg(new TextDecoder().decode(bytes));
	let png = await rasterize(svg, size);
	const longest = Math.max(size.width, size.height);
	for (const side of SHRINK_SIDES) {
		if (png.byteLength <= MAX_IMAGE_BYTES) break;
		if (side >= longest) continue;
		const smaller = scaleTo(size.width, size.height, side);
		png = await rasterize(withSize(svg, smaller), smaller);
	}
	if (png.byteLength > MAX_IMAGE_BYTES) {
		throw new Error(`The svg is too large to send as an image, even at ${SHRINK_SIDES[SHRINK_SIDES.length - 1]} px.`);
	}
	return png;
}

function withSize(svg: string, size: RenderSize): string {
	const doc = new DOMParser().parseFromString(svg, "image/svg+xml");
	doc.documentElement.setAttribute("width", String(size.width));
	doc.documentElement.setAttribute("height", String(size.height));
	return new XMLSerializer().serializeToString(doc.documentElement);
}
