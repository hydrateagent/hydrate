import { describe, expect, it, vi } from "vitest";
import { FileSystemAdapter, type App } from "obsidian";
import {
	diskUriFor,
	hasSendableContent,
	MAX_ATTACHMENT_BYTES,
	saveDocumentToVault,
	splitDroppedFiles,
	vaultPillPayload,
	withDocumentLines,
	isBinaryAttachment,
	toFileUri,
	uniqueVaultPath,
} from "./attachedDocuments";

describe("isBinaryAttachment", () => {
	const pathCases: Array<[string, boolean]> = [
		["a.pdf", true],
		["A.DOCX", true],
		["n.md", false],
		[".pdf", false],
	];
	for (const [path, expected] of pathCases) {
		it(`classifies ${path} by extension`, () => {
			expect(isBinaryAttachment(path), path).toBe(expected);
		});
	}

	const sampleCases: Array<[string, string, string | undefined, boolean]> = [
		["NUL byte in sample", "n.md", "abc\u0000def", true],
		["plain sample", "n.md", "plain", false],
		["no extension, no sample", "noext", undefined, false],
	];
	for (const [name, path, sample, expected] of sampleCases) {
		it(`classifies by sample: ${name}`, () => {
			expect(isBinaryAttachment(path, sample), name).toBe(expected);
		});
	}
});

describe("uniqueVaultPath", () => {
	const cases: Array<[string, string, string, string[], string]> = [
		["skips taken names", "f", "r.pdf", ["f/r.pdf", "f/r-1.pdf"], "f/r-2.pdf"],
		["no clash", "f", "r.pdf", [], "f/r.pdf"],
		["no extension", "f", "README", ["f/README"], "f/README-1"],
		["dotfile has no extension", "f", ".env", ["f/.env"], "f/.env-1"],
		["dot in folder name", "a.b", "README", ["a.b/README"], "a.b/README-1"],
	];
	for (const [name, folder, file, taken, expected] of cases) {
		it(name, async () => {
			const set = new Set(taken);
			expect(await uniqueVaultPath(folder, file, (p) => set.has(p)), name).toBe(expected);
		});
	}

	it("gives distinct names to same-named files in one send via a growing taken-set", async () => {
		const set = new Set<string>();
		const a = await uniqueVaultPath("f", "r.pdf", async (p) => set.has(p));
		set.add(a);
		const b = await uniqueVaultPath("f", "r.pdf", async (p) => set.has(p));
		expect(a).not.toBe(b);
		expect([a, b]).toEqual(["f/r.pdf", "f/r-1.pdf"]);
	});
});

describe("toFileUri", () => {
	const cases: Array<[string, string, string]> = [
		["spaces, # and ?", "/Users/a/My Docs/q#1?.pdf", "file:///Users/a/My%20Docs/q%231%3F.pdf"],
		["non-ASCII", "/tmp/résumé.pdf", "file:///tmp/r%C3%A9sum%C3%A9.pdf"],
		["Windows drive path", "C:\\x\\y.pdf", "file:///C:/x/y.pdf"],
		["Windows path with space and #", "C:\\My Docs\\q#1.pdf", "file:///C:/My%20Docs/q%231.pdf"],
	];
	for (const [name, input, expected] of cases) {
		it(name, () => {
			expect(toFileUri(input), name).toBe(expected);
		});
	}
});

function fakeApp(existing: string[] = []) {
	const present = new Set(existing);
	const createFolder = vi.fn(async (p: string) => {
		present.add(p);
	});
	const createBinary = vi.fn(async (p: string, _d: ArrayBuffer) => {
		present.add(p);
	});
	const app = {
		vault: {
			adapter: { exists: vi.fn(async (p: string) => present.has(p)) },
			createFolder,
			createBinary,
		},
	} as unknown as App;
	return { app, createFolder, createBinary };
}

// jsdom's File has no arrayBuffer(); Electron's does. Give the test File one.
function mkFile(content: string | Uint8Array, name: string): File {
	const bytes = typeof content === "string" ? new TextEncoder().encode(content) : content;
	const f = new File([bytes as BlobPart], name);
	f.arrayBuffer = async () =>
		bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
	return f;
}

describe("saveDocumentToVault", () => {
	it("creates a missing folder once", async () => {
		const { app, createFolder } = fakeApp();
		const reserved = new Set<string>();
		await saveDocumentToVault(app, mkFile("a", "r.pdf"), "hydrate-chats/files", reserved);
		await saveDocumentToVault(app, mkFile("b", "s.pdf"), "hydrate-chats/files", reserved);
		expect(createFolder).toHaveBeenCalledTimes(1);
		expect(createFolder).toHaveBeenCalledWith("hydrate-chats/files");
	});

	it("does not create an existing folder", async () => {
		const { app, createFolder } = fakeApp(["f"]);
		await saveDocumentToVault(app, mkFile("a", "r.pdf"), "f", new Set());
		expect(createFolder).not.toHaveBeenCalled();
	});

	it("gives same-named files in one send distinct paths", async () => {
		const { app } = fakeApp();
		const reserved = new Set<string>();
		const a = await saveDocumentToVault(app, mkFile("a", "r.pdf"), "f", reserved);
		const b = await saveDocumentToVault(app, mkFile("b", "r.pdf"), "f", reserved);
		expect([a, b]).toEqual(["f/r.pdf", "f/r-1.pdf"]);
		expect(reserved.has(a) && reserved.has(b)).toBe(true);
	});

	it("avoids files already on disk", async () => {
		const { app } = fakeApp(["f", "f/r.pdf"]);
		const p = await saveDocumentToVault(app, mkFile("a", "r.pdf"), "f", new Set());
		expect(p).toBe("f/r-1.pdf");
	});

	it("writes the file bytes to the returned path", async () => {
		const { app, createBinary } = fakeApp();
		const bytes = new Uint8Array([1, 2, 3, 250]);
		const p = await saveDocumentToVault(app, mkFile(bytes, "r.bin"), "f", new Set());
		expect(createBinary).toHaveBeenCalledTimes(1);
		const [path, data] = createBinary.mock.calls[0];
		expect(path).toBe(p);
		expect(Array.from(new Uint8Array(data))).toEqual([1, 2, 3, 250]);
	});
});

describe("diskUriFor", () => {
	function appWith(adapter: unknown): App {
		return { vault: { adapter } } as unknown as App;
	}
	function fsAdapter(full: string | (() => string)) {
		const a = new FileSystemAdapter();
		a.getFullPath = typeof full === "function" ? full : () => full;
		return a;
	}
	const cases: Array<[string, unknown, string | null]> = [
		["non-FileSystemAdapter", {}, null],
		["FileSystemAdapter", fsAdapter("/v/My Docs/r#1.pdf"), "file:///v/My%20Docs/r%231.pdf"],
		["UNC path", fsAdapter("\\\\server\\share\\r.pdf"), null],
		["lone surrogate makes encodeURI throw", fsAdapter("/v/\uD800.pdf"), null],
		["getFullPath throws", fsAdapter(() => { throw new Error("x"); }), null],
	];
	for (const [name, adapter, expected] of cases) {
		it(name, () => {
			expect(diskUriFor(appWith(adapter), "f/r.pdf"), name).toBe(expected);
		});
	}
});

describe("splitDroppedFiles", () => {
	const sized = (name: string, type: string, size: number): File => {
		const f = new File(["x"], name, { type });
		Object.defineProperty(f, "size", { value: size });
		return f;
	};

	it("sorts a mixed drop into images, documents and too-large files, keeping order", () => {
		const png = sized("a.png", "image/png", 10);
		const pdf = sized("b.pdf", "application/pdf", 10);
		const huge = sized("c.zip", "application/zip", MAX_ATTACHMENT_BYTES + 1);
		const txt = sized("d.txt", "", 10);
		const jpg = sized("e.jpg", "image/jpeg", 10);
		const result = splitDroppedFiles([png, pdf, huge, txt, jpg]);
		expect(result.images, "images").toEqual([png, jpg]);
		expect(result.documents, "documents").toEqual([pdf, txt]);
		expect(result.tooLarge, "tooLarge").toEqual([huge]);
	});

	const cases: Array<[string, File, "images" | "documents" | "tooLarge"]> = [
		["file at the size limit is a document", sized("at.pdf", "application/pdf", MAX_ATTACHMENT_BYTES), "documents"],
		["file one byte over the limit is too large", sized("over.pdf", "application/pdf", MAX_ATTACHMENT_BYTES + 1), "tooLarge"],
		["unsupported image type is a document", sized("s.svg", "image/svg+xml", 10), "documents"],
		["large supported image stays an image", sized("big.png", "image/png", MAX_ATTACHMENT_BYTES + 1), "images"],
	];
	for (const [name, file, bucket] of cases) {
		it(name, () => {
			const result = splitDroppedFiles([file]);
			expect(result[bucket], name).toEqual([file]);
		});
	}

	it("returns empty buckets for no files", () => {
		expect(splitDroppedFiles([])).toEqual({ images: [], documents: [], tooLarge: [] });
	});
});

describe("vaultPillPayload", () => {
	const uri = "file:///v/f.pdf";

	it("sends a reference for a denylisted extension without reading the file", async () => {
		const read = vi.fn(async () => "%PDF-1.7");
		const out = await vaultPillPayload("f/r.pdf", read, () => uri);
		expect(read).not.toHaveBeenCalled();
		expect(out).toContain("--- Attached File: f/r.pdf ---");
		expect(out).toContain(`Disk path: ${uri}`);
		expect(out).not.toContain("%PDF");
	});

	it("sends a reference when a text-extension file holds a NUL byte", async () => {
		const out = await vaultPillPayload("n.md", async () => "ab\u0000cd", () => null);
		expect(out).toContain("--- Attached File: n.md ---");
		expect(out).not.toContain("Disk path:");
		expect(out).not.toContain("\u0000");
	});

	it("ignores a NUL byte beyond the first 8192 characters", async () => {
		const content = "a".repeat(8192) + "\u0000";
		const out = await vaultPillPayload("n.md", async () => content, () => uri);
		expect(out).toContain("--- File Content: n.md ---");
	});

	it("inlines a normal text note and never asks for a disk path", async () => {
		const diskUri = vi.fn(() => uri);
		const out = await vaultPillPayload("n.md", async () => "hello", diskUri);
		expect(out).toContain("--- File Content: n.md ---");
		expect(out).toContain("hello");
		expect(diskUri).not.toHaveBeenCalled();
	});
});

describe("hasSendableContent", () => {
	const cases: Array<[string, string, number, number, boolean]> = [
		["only a saved document", "", 0, 1, true],
		["only text", "hi", 0, 0, true],
		["only a vault pill", "", 1, 0, true],
		["nothing (every document failed to save)", "", 0, 0, false],
	];
	for (const [name, text, pills, docs, expected] of cases) {
		it(name, () => {
			expect(hasSendableContent(text, pills, docs), name).toBe(expected);
		});
	}
});

describe("withDocumentLines", () => {
	const cases: Array<[string, string, string[], string]> = [
		["no documents leaves the text alone", "hi", [], "hi"],
		["one document after a blank line", "hi", ["f/a.pdf"], "hi\n\n📎 f/a.pdf"],
		["two documents, one line each", "hi", ["f/a.pdf", "f/b.txt"], "hi\n\n📎 f/a.pdf\n📎 f/b.txt"],
		["fallback text keeps its lines", "(Sent with 1 attached file(s))", ["f/a.pdf"], "(Sent with 1 attached file(s))\n\n📎 f/a.pdf"],
	];
	for (const [name, text, paths, expected] of cases) {
		it(name, () => {
			expect(withDocumentLines(text, paths), name).toBe(expected);
		});
	}
});
