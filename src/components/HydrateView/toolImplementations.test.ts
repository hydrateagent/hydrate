import { beforeAll, describe, expect, it, vi } from "vitest";
import type { App } from "obsidian";
import { TFile } from "obsidian";
import { toolReadFile, toolReadImage, toolFetchImage } from "./toolImplementations";
import type { ImageCodec } from "../../imageResize";
import { MAX_IMAGE_BYTES } from "../../imageTools";

// jsdom has no createImageBitmap; small test images measure as 10×10 px.
beforeAll(() => {
	vi.stubGlobal("createImageBitmap", () => Promise.resolve({ width: 10, height: 10, close: () => undefined }));
});

/** A 4000×3000 image that encodes to 3 bytes. */
const bigCodec: ImageCodec = {
	decode: () =>
		Promise.resolve({
			width: 4000,
			height: 3000,
			draw: () => Promise.resolve(new Uint8Array([7, 7, 7]).buffer),
			close: () => undefined,
		}),
};

const SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="5" height="5"/></svg>';
const fakePng = () => Promise.resolve(new Uint8Array([9, 9]).buffer);

function fakeApp(files: Record<string, string>): App {
	return {
		vault: {
			adapter: { exists: async (p: string) => p in files },
			getAbstractFileByPath: (p: string) => {
				if (!(p in files)) {
					return null;
				}
				const f = new TFile();
				f.path = p;
				return f;
			},
			read: async (f: TFile) => files[f.path],
		},
		workspace: { getActiveFile: () => null },
	} as unknown as App;
}

describe("toolReadFile", () => {
	const content = Array.from(
		{ length: 50 },
		(_, i) => `row ${i + 1}`,
	).join("\n");

	it("reads whole small files", async () => {
		const out = await toolReadFile(fakeApp({ "a.md": content }), "a.md");
		expect(out).toBe(content);
	});

	it("pages with offset/limit and notices", async () => {
		const out = await toolReadFile(
			fakeApp({ "a.md": content }),
			"a.md",
			10,
			2,
		);
		expect(out).toContain("row 10");
		expect(out).toContain("row 11");
		expect(out).not.toContain("row 12");
		expect(out).toContain("lines 10-11");
	});

	it("still throws on missing files", async () => {
		await expect(
			toolReadFile(fakeApp({}), "missing.md"),
		).rejects.toThrow("File not found");
	});
});

describe("toolReadImage", () => {
	function fakeBinaryApp(files: Record<string, ArrayBuffer>) {
		return {
			vault: {
				adapter: { exists: () => Promise.resolve(true) },
				getAbstractFileByPath: (p: string) => {
					if (!(p in files)) {
						return null;
					}
					const f = new TFile();
					f.path = p;
					return f;
				},
				readBinary: (f: TFile) => Promise.resolve(files[f.path]),
			},
			workspace: { getActiveFile: () => null },
		} as unknown as App;
	}

	it("returns the structured image result", async () => {
		const bytes = new Uint8Array([1, 2, 3]).buffer;
		const out = await toolReadImage(
			fakeBinaryApp({ "a.png": bytes }),
			"a.png",
		);
		expect(out.type).toBe("image");
		expect(out.mime_type).toBe("image/png");
		expect(out.data).toBe("AQID"); // base64 of [1,2,3]
		expect(out.source).toBe("a.png");
	});

	it("resizes an image that is too large and tells the model", async () => {
		const out = await toolReadImage(
			fakeBinaryApp({ "big.png": new ArrayBuffer(MAX_IMAGE_BYTES + 1) }),
			"big.png",
			fakePng,
			bigCodec,
		);
		expect(out.mime_type).toBe("image/png");
		expect(out.data).toBe("BwcH");
		expect(out.note).toBe("Resized from 4000×3000 to 2048×1536.");
	});

	it("refuses a vault image over 20 MB without reading it", async () => {
		const app = fakeBinaryApp({ "huge.png": new ArrayBuffer(1) });
		let read = false;
		app.vault.getAbstractFileByPath = (p: string) => {
			const f = new TFile();
			f.path = p;
			f.stat = { ctime: 0, mtime: 0, size: 20_000_001 };
			return f;
		};
		app.vault.readBinary = () => {
			read = true;
			return Promise.resolve(new ArrayBuffer(1));
		};
		await expect(toolReadImage(app, "huge.png", fakePng, bigCodec)).rejects.toThrow(/too large/i);
		expect(read).toBe(false);
	});

	it("throws on unsupported extensions and missing files", async () => {
		const bytes = new Uint8Array([1]).buffer;
		await expect(
			toolReadImage(fakeBinaryApp({ "a.txt": bytes }), "a.txt"),
		).rejects.toThrow(/supported.*svg/i);
		await expect(
			toolReadImage(fakeBinaryApp({}), "missing.png"),
		).rejects.toThrow(/not found/i);
	});

	it("turns a vault svg into png", async () => {
		const svgBytes = new TextEncoder().encode(SVG).buffer;
		const out = await toolReadImage(
			fakeBinaryApp({ "d/flow.svg": svgBytes }),
			"d/flow.svg",
			fakePng,
		);
		expect(out).toEqual({
			type: "image",
			mime_type: "image/png",
			data: "CQk=",
			source: "d/flow.svg",
		});
	});

	it("passes svg drawing errors through", async () => {
		const svgBytes = new TextEncoder().encode(SVG).buffer;
		const broken = () => Promise.reject(new Error("Could not draw svg: the image did not load"));
		await expect(
			toolReadImage(fakeBinaryApp({ "a.svg": svgBytes }), "a.svg", broken),
		).rejects.toThrow(/could not draw svg/i);
	});
});

describe("toolFetchImage", () => {
	it("fetches via the injected requester", async () => {
		const bytes = new Uint8Array([1, 2, 3]).buffer;
		const requester = (() =>
			Promise.resolve({
				status: 200,
				headers: { "content-type": "image/png" },
				arrayBuffer: bytes,
			})) as never;
		const out = await toolFetchImage(
			"https://example.com/a.png",
			requester,
		);
		expect(out.mime_type).toBe("image/png");
		expect(out.data).toBe("AQID");
		expect(out.source).toBe("https://example.com/a.png");
	});

	it("resizes a large remote image", async () => {
		const requester = (() =>
			Promise.resolve({
				status: 200,
				headers: { "content-type": "image/jpeg" },
				arrayBuffer: new ArrayBuffer(MAX_IMAGE_BYTES + 1),
			})) as never;
		const out = await toolFetchImage("https://example.com/photo.jpg", requester, fakePng, bigCodec);
		expect(out.mime_type).toBe("image/jpeg");
		expect(out.note).toBe("Resized from 4000×3000 to 2048×1536.");
		expect(out.source).toBe("https://example.com/photo.jpg");
	});

	it("rejects non-image responses and bad status", async () => {
		const html = (() =>
			Promise.resolve({
				status: 200,
				headers: { "content-type": "text/html" },
				arrayBuffer: new Uint8Array([1]).buffer,
			})) as never;
		await expect(
			toolFetchImage("https://example.com/page", html),
		).rejects.toThrow(/did not return an image/i);
		const err404 = (() =>
			Promise.resolve({
				status: 404,
				headers: {},
				arrayBuffer: new Uint8Array().buffer,
			})) as never;
		await expect(
			toolFetchImage("https://example.com/a.png", err404),
		).rejects.toThrow(/404/);
	});
});

describe("toolFetchImage svg and mime whitelist", () => {
	const respond = (contentType: string, body: ArrayBuffer) =>
		(() =>
			Promise.resolve({
				status: 200,
				headers: { "content-type": contentType },
				arrayBuffer: body,
			})) as never;
	const svgBody = () => new TextEncoder().encode(SVG).buffer;

	it("turns an image/svg+xml response into png", async () => {
		const out = await toolFetchImage(
			"https://example.com/pic",
			respond("image/svg+xml; charset=utf-8", svgBody()),
			fakePng,
		);
		expect(out.mime_type).toBe("image/png");
		expect(out.data).toBe("CQk=");
		expect(out.source).toBe("https://example.com/pic");
	});

	it("uses the .svg url path when the content type is not an image", async () => {
		const out = await toolFetchImage(
			"https://x.org/logo.svg?v=3",
			respond("text/plain", svgBody()),
			fakePng,
		);
		expect(out.mime_type).toBe("image/png");
	});

	it("still rejects unsupported image types and lists svg as supported", async () => {
		await expect(
			toolFetchImage(
				"https://example.com/pic",
				respond("image/bmp", new Uint8Array([1]).buffer),
				fakePng,
			),
		).rejects.toThrow(/supported.*svg/i);
	});

	it("gives a clear error when a .svg url returns html", async () => {
		const html = new TextEncoder().encode("<html><body>nope</body></html>").buffer;
		await expect(
			toolFetchImage("https://x.org/logo.svg", respond("text/html", html), fakePng),
		).rejects.toThrow(/not a valid svg/i);
	});
});
