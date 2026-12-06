import type { SessionHooks } from "../../agent/session";
import type { ChatTurn } from "../../types";
import type { BackendToolCall, ContextStatus, ToolResult } from "./backendTypes";

/**
 * Formats a context-window status into the meter text + warning flag
 * displayed in the chat header.
 */
export function formatContextMeter(
	cs: ContextStatus,
): { text: string; warning: boolean } {
	return {
		text: `Context: ${Math.max(0, 100 - cs.percent_left).toFixed(0)}% used`,
		warning: cs.above_warning,
	};
}

/**
 * Chat message for a failed agent run:
 * - a real `Error` named "AbortError" -> cancellation message
 * - any other `Error` -> "Error: <message>"
 * - anything else (including non-Error objects that merely look like an
 *   AbortError) -> "Error: Unknown error".
 */
export function describeBackendError(error: unknown): string {
	if (error instanceof Error && error.name === "AbortError") {
		return "Request cancelled by user.";
	}
	const message = error instanceof Error ? error.message : "Unknown error";
	return `Error: ${message}`;
}

/**
 * Display turns that seed a conversation with no saved record (a chat saved
 * while the cloud backend held its history). The trailing user turn is the
 * message being sent now, which the session adds itself.
 */
export function legacyTurnsBefore(
	turns: ChatTurn[],
): { role: "user" | "agent"; content: string }[] {
	const prior = turns.length > 0 && turns[turns.length - 1].role === "user" ? turns.slice(0, -1) : turns;
	return prior.map((t) => ({ role: t.role, content: t.content }));
}

/** The transient streaming bubble from `createStreamingAgentMessage`. */
export interface StreamingBubble {
	update: (text: string) => void;
	updateThinking: (text: string) => void;
	finalize: (finalText: string) => void;
	teardown: () => void;
	commitThinkingOnly: () => void;
}

/** What the session hooks need from the chat view. */
export interface AgentUi {
	createBubble: () => StreamingBubble;
	/** Renders a finished reply, with a collapsed thinking section when `thinking` is non-empty. */
	renderAgentMessage: (text: string, thinking: string) => Promise<void>;
	addAgentMessage: (text: string) => Promise<void>;
	setLoading: (message: string) => void;
	runTools: (calls: BackendToolCall[], signal: AbortSignal) => Promise<ToolResult[]>;
	updateContextMeter: (state: { text: string; warning: boolean }) => void;
}

/**
 * Maps session events onto the chat view.
 *
 * Streaming: deltas lazily create a bubble, so a tool-call-only step never
 * shows an empty one. The bubble is transient until the step completes:
 * - tool-call step: keep only the thinking the user watched stream in
 *   (`commitThinkingOnly`); the preamble text is not shown;
 * - final step with thinking: tear the bubble down and render through
 *   `renderAgentMessage`, the only path that shows the collapsible thinking;
 * - final step without thinking: `finalize` with the step text.
 * Every step after a tool batch starts a fresh bubble.
 *
 * Non-streaming: deltas are ignored and the final step renders through
 * `renderAgentMessage`.
 *
 * Once `signal` aborts, completed steps render nothing (the chat may just
 * have been cleared) and an open bubble is torn down.
 *
 * `discard()` tears down a bubble left open by an aborted or failed run.
 */
export function buildSessionHooks(
	ui: AgentUi,
	opts: { streaming: boolean; signal: AbortSignal },
): { hooks: SessionHooks; discard: () => void } {
	const state: { bubble: StreamingBubble | null; text: string; thinking: string } = {
		bubble: null,
		text: "",
		thinking: "",
	};
	const reset = () => {
		state.bubble = null;
		state.text = "";
		state.thinking = "";
	};
	const bubble = (): StreamingBubble => (state.bubble ??= ui.createBubble());
	const discard = () => {
		state.bubble?.teardown();
		reset();
	};

	const hooks: SessionHooks = {
		onTextDelta: (d) => {
			if (!opts.streaming) return;
			state.text += d;
			bubble().update(state.text);
		},
		onThinkingDelta: (d) => {
			if (!opts.streaming) return;
			state.thinking += d;
			bubble().updateThinking(state.thinking);
		},
		onStepComplete: async ({ text, thinking, hasToolCalls }) => {
			const open = state.bubble;
			reset();
			if (opts.signal.aborted) {
				open?.teardown();
				return;
			}
			if (open) {
				if (hasToolCalls) {
					open.commitThinkingOnly();
				} else if (thinking) {
					open.teardown();
					await ui.renderAgentMessage(text, thinking);
				} else {
					open.finalize(text);
				}
				return;
			}
			if (!hasToolCalls && (text || thinking)) {
				await ui.renderAgentMessage(text, thinking);
			}
		},
		executeToolCalls: async (calls) => {
			const results = await ui.runTools(calls, opts.signal);
			if (!opts.signal.aborted) ui.setLoading("Working on the reply");
			return results;
		},
		onContextStatus: (s) => {
			ui.updateContextMeter(formatContextMeter(s));
		},
		onAgentMessage: async (text) => {
			discard();
			await ui.addAgentMessage(text);
		},
	};
	return { hooks, discard };
}
