import { normalizePath, type App } from "obsidian";
import type { ConversationFiles } from "../store";

/** Adapter over `app.vault.adapter`. The only file under src/agent that imports obsidian. */
export function vaultConversationFiles(app: App): ConversationFiles {
	const adapter = app.vault.adapter;
	return {
		async read(path) {
			const p = normalizePath(path);
			return (await adapter.exists(p)) ? adapter.read(p) : null;
		},
		write: (path, data) => adapter.write(normalizePath(path), data),
		async rename(from, to) {
			// DataAdapter.rename fails when the target exists; replace it.
			const dst = normalizePath(to);
			if (await adapter.exists(dst)) await adapter.remove(dst);
			await adapter.rename(normalizePath(from), dst);
		},
		async remove(path) {
			const p = normalizePath(path);
			if (await adapter.exists(p)) await adapter.remove(p);
		},
		async mkdir(path) {
			const p = normalizePath(path);
			if (!(await adapter.exists(p))) await adapter.mkdir(p);
		},
	};
}
