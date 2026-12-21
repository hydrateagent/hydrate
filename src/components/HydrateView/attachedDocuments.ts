import { FileSystemAdapter, type App } from "obsidian";
import { formatFileInjection, formatFileReference } from "./chatPayload";
import { SUPPORTED_IMAGE_TYPES } from "./imageUtils";

/** Max size of a dropped file that Hydrate will copy into the vault. */
export const MAX_ATTACHMENT_BYTES = 50 * 1024 * 1024;

const BINARY_EXTENSIONS = new Set(
	(
		"pdf doc docx xls xlsx ppt pptx odt ods odp epub rtf zip gz tar 7z " +
		"png jpg jpeg gif webp bmp tiff heic mp3 wav m4a mp4 mov avi mkv"
	).split(" "),
);

function splitExtension(name: string): { stem: string; ext: string } {
	const base = name.slice(name.lastIndexOf("/") + 1);
	const dot = base.lastIndexOf(".");
	if (dot <= 0) return { stem: name, ext: "" };
	const extLen = base.length - dot;
	return { stem: name.slice(0, name.length - extLen), ext: name.slice(name.length - extLen) };
}

/** True when the extension is on the binary denylist or the sample contains a NUL byte. */
export function isBinaryAttachment(path: string, sample?: string): boolean {
	const { ext } = splitExtension(path);
	if (ext && BINARY_EXTENSIONS.has(ext.slice(1).toLowerCase())) return true;
	return sample !== undefined && sample.includes("\u0000");
}

/** `folder/name.ext`, or `folder/name-1.ext`, `-2`, … until `taken` says it is free. */
export async function uniqueVaultPath(
	folder: string,
	filename: string,
	taken: (p: string) => boolean | Promise<boolean>,
): Promise<string> {
	const { stem, ext } = splitExtension(filename);
	let candidate = `${folder}/${filename}`;
	for (let n = 1; await taken(candidate); n++) {
		candidate = `${folder}/${stem}-${n}${ext}`;
	}
	return candidate;
}

/** Absolute disk path to a `file://` URI safe for tools that parse URIs. */
export function toFileUri(absPath: string): string {
	let p = absPath;
	if (/^[A-Za-z]:[\\/]/.test(p)) {
		p = "/" + p.replace(/\\/g, "/");
	}
	const encoded = encodeURI(p).replace(/#/g, "%23").replace(/\?/g, "%3F");
	return "file://" + encoded;
}

/**
 * Copy a dropped file into `folder` (created if missing) under a unique name.
 * `reserved` tracks paths claimed earlier in the same send; the chosen path is added to it.
 */
export async function saveDocumentToVault(
	app: App,
	file: File,
	folder: string,
	reserved: Set<string>,
): Promise<string> {
	if (!(await app.vault.adapter.exists(folder))) {
		await app.vault.createFolder(folder);
	}
	const adapter = app.vault.adapter;
	const path = await uniqueVaultPath(
		folder,
		file.name,
		async (p) => reserved.has(p) || (await adapter.exists(p)),
	);
	reserved.add(path);
	await app.vault.createBinary(path, await file.arrayBuffer());
	return path;
}

/** `file://` URI for a vault path, or null when there is no usable local disk path. */
export function diskUriFor(app: App, vaultPath: string): string | null {
	const adapter = app.vault.adapter;
	if (!(adapter instanceof FileSystemAdapter)) return null;
	try {
		const full = adapter.getFullPath(vaultPath);
		if (full.startsWith("\\\\")) return null;
		return toFileUri(full);
	} catch {
		return null;
	}
}

/** Leading characters of a vault file checked for NUL bytes. */
const BINARY_SAMPLE_CHARS = 8192;

/**
 * Sorts dropped or pasted files: supported images go to the image pipeline;
 * every other file is a document, unless it exceeds MAX_ATTACHMENT_BYTES.
 */
export function splitDroppedFiles(files: File[]): {
	images: File[];
	documents: File[];
	tooLarge: File[];
} {
	const images: File[] = [];
	const documents: File[] = [];
	const tooLarge: File[] = [];
	for (const file of files) {
		if (SUPPORTED_IMAGE_TYPES.includes(file.type)) images.push(file);
		else if (file.size > MAX_ATTACHMENT_BYTES) tooLarge.push(file);
		else documents.push(file);
	}
	return { images, documents, tooLarge };
}

/** Error shown for a dropped file over MAX_ATTACHMENT_BYTES. */
export function tooLargeMessage(name: string): string {
	return `${name} is larger than 50 MB and was not attached.`;
}

/**
 * What a vault-file pill contributes to the message: its content, or a
 * reference block when it is binary. A denylisted extension is never read.
 */
export async function vaultPillPayload(
	filePath: string,
	read: () => Promise<string>,
	diskUri: () => string | null,
): Promise<string> {
	if (isBinaryAttachment(filePath)) {
		return formatFileReference(filePath, diskUri());
	}
	const content = await read();
	if (isBinaryAttachment(filePath, content.slice(0, BINARY_SAMPLE_CHARS))) {
		return formatFileReference(filePath, diskUri());
	}
	return formatFileInjection(filePath, content);
}

/** True when a send has something to say: text, a vault pill, or a saved document. */
export function hasSendableContent(
	text: string,
	pillCount: number,
	savedDocumentCount: number,
): boolean {
	return text !== "" || pillCount > 0 || savedDocumentCount > 0;
}

/** Chat-bubble text: the message, then one `📎 <vault path>` line per saved document after a blank line. */
export function withDocumentLines(text: string, vaultPaths: string[]): string {
	if (vaultPaths.length === 0) return text;
	return `${text}\n\n${vaultPaths.map((p) => `📎 ${p}`).join("\n")}`;
}
