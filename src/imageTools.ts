// Image tool result shape; src/agent/context/toolResults.ts turns it into model messages.
export interface ImageToolResult {
	type: "image";
	mime_type: string;
	data: string; // base64, no data: prefix
	source: string; // vault path or URL
	note?: string; // e.g. "Resized from 4000×3000 to 2048×1536.", shown to the model
}

export function isImageToolResult(v: unknown): v is ImageToolResult {
	return (
		typeof v === "object" &&
		v !== null &&
		(v as Record<string, unknown>).type === "image" &&
		typeof (v as Record<string, unknown>).data === "string"
	);
}

export const MAX_IMAGE_BYTES = 1_500_000;

const MIME_BY_EXT: Record<string, string> = {
	png: "image/png",
	jpg: "image/jpeg",
	jpeg: "image/jpeg",
	gif: "image/gif",
	webp: "image/webp",
};

export function mimeTypeForPath(path: string): string | null {
	const ext = path.split(".").pop()?.toLowerCase() ?? "";
	return MIME_BY_EXT[ext] ?? null;
}

const SUPPORTED_MIMES = new Set(Object.values(MIME_BY_EXT));

// Must stay aligned with SUPPORTED_MEDIA_TYPES in
// src/agent/context/toolResults.ts, which rejects anything outside this set.
export function isSupportedMime(mime: string): boolean {
	return SUPPORTED_MIMES.has(mime);
}

export const SVG_MIME = "image/svg+xml";

// SVG never reaches the model: src/svgRaster.ts turns it into PNG first.
export function isSvgMime(mime: string): boolean {
	return mime === SVG_MIME;
}

// True when the path, or a URL's path, ends in .svg. Query and hash are ignored.
export function isSvgPath(pathOrUrl: string): boolean {
	let path = pathOrUrl;
	try {
		path = new URL(pathOrUrl).pathname;
	} catch {
		path = pathOrUrl.split(/[?#]/)[0];
	}
	return /\.svg$/i.test(path);
}

export function validateImageUrl(url: string): string | null {
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		return `Not a valid URL: ${url}`;
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
		return `Only http/https image URLs are supported (got ${parsed.protocol})`;
	}
	return null;
}
