// Pure(ish) tool-call batching helpers extracted from processToolCalls.
// No Obsidian/view imports here — this stays unit-testable without a DOM.

import type { BackendToolCall, ToolResult } from "./backendTypes";
import { capToolResult } from "../../toolOutputLimits";
import { devLog } from "../../utils/logger";

export const EDIT_TOOLS: readonly string[] = [
	"editFile",
	"replaceSelectionInFile",
	"applyPatchesToFile",
];

export function partitionToolCalls(toolCalls: BackendToolCall[]): {
	editToolCalls: BackendToolCall[];
	otherToolCalls: BackendToolCall[];
} {
	const editToolCalls = toolCalls.filter((call) =>
		EDIT_TOOLS.includes(call.tool),
	);
	const otherToolCalls = toolCalls.filter(
		(call) => !EDIT_TOOLS.includes(call.tool),
	);
	return { editToolCalls, otherToolCalls };
}

/**
 * Runs non-edit tools one at a time. Once `signal` is aborted no further
 * call starts; the results finished so far are returned and the session
 * fills the rest with its cancelled notice.
 */
export async function runNonEditToolCalls(
	toolCalls: BackendToolCall[],
	execute: (toolCall: BackendToolCall) => Promise<unknown>,
	signal?: AbortSignal,
): Promise<ToolResult[]> {
	const results: ToolResult[] = [];
	for (const toolCall of toolCalls) {
		if (signal?.aborted) break;
		try {
			const result = await execute(toolCall);
			results.push({ id: toolCall.id, result: capToolResult(result) });
		} catch (error) {
			devLog.error(`Error executing tool ${toolCall.tool}:`, error);
			results.push({
				id: toolCall.id,
				result: `Error: ${
					error instanceof Error ? error.message : String(error)
				}`,
			});
		}
	}
	return results;
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** Settles with `p`, or rejects as soon as `signal` aborts. */
function untilAborted<T>(p: Promise<T>, signal?: AbortSignal): Promise<T> {
	if (!signal) return p;
	return new Promise<T>((resolve, reject) => {
		const onAbort = () => reject(new Error("aborted"));
		if (signal.aborted) return onAbort();
		signal.addEventListener("abort", onAbort, { once: true });
		p.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
	});
}

/**
 * Reviews and applies edit tools one at a time.
 *
 * On abort: the pending review is cancelled through `cancelReview`, its
 * outcome is ignored (nothing is applied), no further edit is reviewed, and
 * only the results finished so far are returned. The wait also ends when the
 * review never settles (aborted before its UI opened).
 */
export async function runEditToolCalls<R>(
	toolCalls: BackendToolCall[],
	opts: {
		review: (toolCall: BackendToolCall) => Promise<R>;
		apply: (toolCall: BackendToolCall, reviewed: R) => Promise<ToolResult>;
		cancelReview: () => void;
		signal?: AbortSignal;
	},
): Promise<ToolResult[]> {
	const { signal } = opts;
	const results: ToolResult[] = [];
	for (const toolCall of toolCalls) {
		if (signal?.aborted) break;
		let reviewed: R;
		const onAbort = () => opts.cancelReview();
		signal?.addEventListener("abort", onAbort, { once: true });
		try {
			reviewed = await untilAborted(opts.review(toolCall), signal);
		} catch (error) {
			if (signal?.aborted) break;
			devLog.error(`Error in review process for ${toolCall.tool}:`, error);
			results.push({ id: toolCall.id, result: `Error during review: ${errorText(error)}` });
			continue;
		} finally {
			signal?.removeEventListener("abort", onAbort);
		}
		if (signal?.aborted) break;
		try {
			results.push(await opts.apply(toolCall, reviewed));
		} catch (error) {
			devLog.error(`Error applying ${toolCall.tool}:`, error);
			results.push({ id: toolCall.id, result: `Error during review: ${errorText(error)}` });
		}
	}
	return results;
}
