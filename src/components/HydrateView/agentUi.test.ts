import { describe, expect, it, vi } from "vitest";
import type { BackendToolCall, ContextStatus, ToolResult } from "./backendTypes";
import type { ChatTurn } from "../../types";
import {
	buildSessionHooks,
	describeBackendError,
	formatContextMeter,
	legacyTurnsBefore,
	type AgentUi,
	type StreamingBubble,
} from "./agentUi";

function makeContextStatus(overrides: Partial<ContextStatus> = {}): ContextStatus {
	return {
		estimated_tokens: 1000,
		percent_left: 50,
		above_warning: false,
		above_autocompact: false,
		...overrides,
	};
}

describe("formatContextMeter", () => {
	it("formats percent used and carries the warning flag through", () => {
		expect(
			formatContextMeter(makeContextStatus({ percent_left: 37.4, above_warning: true })),
		).toEqual({ text: "Context: 63% used", warning: true });

		expect(
			formatContextMeter(makeContextStatus({ percent_left: 37.4, above_warning: false })),
		).toEqual({ text: "Context: 63% used", warning: false });
	});

	it("clamps at 0% used when percent_left exceeds 100", () => {
		expect(formatContextMeter(makeContextStatus({ percent_left: 110 }))).toEqual({
			text: "Context: 0% used",
			warning: false,
		});
	});
});

describe("describeBackendError", () => {
	it("returns the cancellation message for a real AbortError", () => {
		const err = Object.assign(new Error("aborted"), { name: "AbortError" });
		expect(describeBackendError(err)).toBe("Request cancelled by user.");
	});

	it("returns Error: <message> for a normal Error", () => {
		expect(describeBackendError(new Error("boom"))).toBe("Error: boom");
	});

	// Real catch behavior: `error instanceof Error ? error.message : "Unknown error"`.
	// A plain object shaped like an AbortError does NOT match `instanceof Error`,
	// so it falls through to the generic "Unknown error" branch rather than the
	// cancellation message.
	it("does not treat a plain object with name AbortError as a real AbortError", () => {
		expect(describeBackendError({ name: "AbortError" })).toBe("Error: Unknown error");
	});

	// Real catch behavior does not stringify arbitrary thrown values -- it always
	// falls back to the literal string "Unknown error" for non-Error throws.
	it("falls back to Unknown error for non-Error thrown values", () => {
		expect(describeBackendError("oops")).toBe("Error: Unknown error");
		expect(describeBackendError(42)).toBe("Error: Unknown error");
		expect(describeBackendError(undefined)).toBe("Error: Unknown error");
	});
});

describe("legacyTurnsBefore", () => {
	const turn = (role: "user" | "agent", content: string): ChatTurn => ({
		role,
		content,
		timestamp: "2026-12-06T00:00:00.000Z",
	});

	it("drops the just-added trailing user turn and keeps role/content only", () => {
		const turns = [turn("user", "a"), turn("agent", "b"), turn("user", "c")];
		expect(legacyTurnsBefore(turns)).toEqual([
			{ role: "user", content: "a" },
			{ role: "agent", content: "b" },
		]);
	});

	it("keeps every turn when the last one is not a user turn", () => {
		const turns = [turn("user", "a"), turn("agent", "b")];
		expect(legacyTurnsBefore(turns)).toHaveLength(2);
	});

	it("returns an empty list for an empty chat", () => {
		expect(legacyTurnsBefore([])).toEqual([]);
	});
});

type BubbleLog = { bubble: StreamingBubble; calls: string[] };

function makeUi(opts: { results?: ToolResult[] } = {}) {
	const bubbles: BubbleLog[] = [];
	const log: string[] = [];
	const ui: AgentUi = {
		createBubble: vi.fn(() => {
			const calls: string[] = [];
			const bubble: StreamingBubble = {
				update: (t) => calls.push(`update:${t}`),
				updateThinking: (t) => calls.push(`thinking:${t}`),
				finalize: (t) => calls.push(`finalize:${t}`),
				teardown: () => calls.push("teardown"),
				commitThinkingOnly: () => calls.push("commitThinkingOnly"),
			};
			bubbles.push({ bubble, calls });
			log.push("createBubble");
			return bubble;
		}),
		renderAgentMessage: vi.fn(async (text: string, thinking: string) => {
			await Promise.resolve();
			log.push(`render:${text}|${thinking}`);
		}),
		addAgentMessage: vi.fn(async (text: string) => {
			await Promise.resolve();
			log.push(`agentMessage:${text}`);
		}),
		setLoading: vi.fn((message: string) => {
			log.push(`loading:${message}`);
		}),
		runTools: vi.fn(async () => {
			await Promise.resolve();
			log.push("runTools");
			return opts.results ?? [];
		}),
		updateContextMeter: vi.fn((state: { text: string; warning: boolean }) => {
			log.push(`meter:${state.text}`);
		}),
	};
	return { ui, bubbles, log };
}

const call: BackendToolCall = { action: "tool_call", id: "c1", tool: "readFile", params: {} };

describe("buildSessionHooks (streaming)", () => {
	it("lazily creates one bubble for text and thinking deltas, accumulating each", () => {
		const { ui, bubbles } = makeUi();
		const { hooks } = buildSessionHooks(ui, { streaming: true, signal: new AbortController().signal });
		expect(ui.createBubble).not.toHaveBeenCalled();
		hooks.onThinkingDelta("th");
		hooks.onTextDelta("he");
		hooks.onTextDelta("llo");
		expect(ui.createBubble).toHaveBeenCalledTimes(1);
		expect(bubbles[0].calls).toEqual(["thinking:th", "update:he", "update:hello"]);
	});

	it("finalizes the bubble with the step text when there are no tool calls and no thinking", async () => {
		const { ui, bubbles } = makeUi();
		const { hooks } = buildSessionHooks(ui, { streaming: true, signal: new AbortController().signal });
		hooks.onTextDelta("partial");
		await hooks.onStepComplete({ text: "final", thinking: "", hasToolCalls: false });
		expect(bubbles[0].calls.at(-1)).toBe("finalize:final");
		expect(ui.renderAgentMessage).not.toHaveBeenCalled();
	});

	it("tears the bubble down and re-renders through renderAgentMessage when the step has thinking", async () => {
		const { ui, bubbles, log } = makeUi();
		const { hooks } = buildSessionHooks(ui, { streaming: true, signal: new AbortController().signal });
		hooks.onThinkingDelta("why");
		hooks.onTextDelta("answer");
		await hooks.onStepComplete({ text: "answer", thinking: "why", hasToolCalls: false });
		expect(bubbles[0].calls.at(-1)).toBe("teardown");
		expect(log.at(-1)).toBe("render:answer|why");
	});

	it("keeps only the thinking for a tool-call step, and the next step gets a fresh bubble", async () => {
		const { ui, bubbles } = makeUi();
		const { hooks } = buildSessionHooks(ui, { streaming: true, signal: new AbortController().signal });
		hooks.onTextDelta("let me look");
		await hooks.onStepComplete({ text: "let me look", thinking: "", hasToolCalls: true });
		expect(bubbles[0].calls.at(-1)).toBe("commitThinkingOnly");
		expect(ui.renderAgentMessage).not.toHaveBeenCalled();

		hooks.onTextDelta("done");
		expect(bubbles).toHaveLength(2);
		expect(bubbles[1].calls).toEqual(["update:done"]);
	});

	it("renders a no-delta final step through renderAgentMessage", async () => {
		const { ui } = makeUi();
		const { hooks } = buildSessionHooks(ui, { streaming: true, signal: new AbortController().signal });
		await hooks.onStepComplete({ text: "hi", thinking: "", hasToolCalls: false });
		expect(ui.renderAgentMessage).toHaveBeenCalledWith("hi", "");
		expect(ui.createBubble).not.toHaveBeenCalled();
	});

	it("renders nothing for a tool-call step without deltas", async () => {
		const { ui } = makeUi();
		const { hooks } = buildSessionHooks(ui, { streaming: true, signal: new AbortController().signal });
		await hooks.onStepComplete({ text: "preamble", thinking: "", hasToolCalls: true });
		expect(ui.renderAgentMessage).not.toHaveBeenCalled();
		expect(ui.createBubble).not.toHaveBeenCalled();
	});

	it("tears down an open bubble before a synthetic agent message", async () => {
		const { ui, bubbles, log } = makeUi();
		const { hooks } = buildSessionHooks(ui, { streaming: true, signal: new AbortController().signal });
		hooks.onTextDelta("half an ans");
		await hooks.onAgentMessage("The model provider is rate-limiting requests.");
		expect(bubbles[0].calls.at(-1)).toBe("teardown");
		expect(log.at(-1)).toBe("agentMessage:The model provider is rate-limiting requests.");
	});

	it("discard() tears down an open bubble and is a no-op otherwise", () => {
		const { ui, bubbles } = makeUi();
		const r = buildSessionHooks(ui, { streaming: true, signal: new AbortController().signal });
		r.discard();
		r.hooks.onTextDelta("x");
		r.discard();
		expect(bubbles[0].calls).toEqual(["update:x", "teardown"]);
	});
});

describe("buildSessionHooks (aborted run)", () => {
	it("renders nothing for a completed step once aborted, and tears down an open bubble", async () => {
		const ctrl = new AbortController();
		const { ui, bubbles } = makeUi();
		const { hooks } = buildSessionHooks(ui, { streaming: true, signal: ctrl.signal });
		hooks.onTextDelta("partial");
		ctrl.abort();
		await hooks.onStepComplete({ text: "final", thinking: "t", hasToolCalls: false });
		expect(bubbles[0].calls.at(-1)).toBe("teardown");
		expect(bubbles[0].calls).not.toContain("finalize:final");
		expect(ui.renderAgentMessage).not.toHaveBeenCalled();
	});

	it("renders nothing for a no-bubble step once aborted", async () => {
		const ctrl = new AbortController();
		ctrl.abort();
		const { ui } = makeUi();
		const { hooks } = buildSessionHooks(ui, { streaming: false, signal: ctrl.signal });
		await hooks.onStepComplete({ text: "final", thinking: "", hasToolCalls: false });
		expect(ui.renderAgentMessage).not.toHaveBeenCalled();
	});
});

describe("buildSessionHooks (non-streaming)", () => {
	it("ignores deltas and renders the final step via renderAgentMessage", async () => {
		const { ui } = makeUi();
		const { hooks } = buildSessionHooks(ui, { streaming: false, signal: new AbortController().signal });
		hooks.onTextDelta("ignored");
		hooks.onThinkingDelta("ignored");
		expect(ui.createBubble).not.toHaveBeenCalled();
		await hooks.onStepComplete({ text: "answer", thinking: "why", hasToolCalls: false });
		expect(ui.renderAgentMessage).toHaveBeenCalledWith("answer", "why");
	});

	it("renders nothing for tool-call steps", async () => {
		const { ui } = makeUi();
		const { hooks } = buildSessionHooks(ui, { streaming: false, signal: new AbortController().signal });
		await hooks.onStepComplete({ text: "preamble", thinking: "t", hasToolCalls: true });
		expect(ui.renderAgentMessage).not.toHaveBeenCalled();
	});
});

describe("buildSessionHooks (tools, meter, messages)", () => {
	it("runs tools, returns their results, then switches the loading text", async () => {
		const results: ToolResult[] = [{ id: "c1", result: "ok" }];
		const { ui, log } = makeUi({ results });
		const { hooks } = buildSessionHooks(ui, { streaming: true, signal: new AbortController().signal });
		await expect(hooks.executeToolCalls([call])).resolves.toBe(results);
		expect(ui.runTools).toHaveBeenCalledWith([call], expect.any(AbortSignal));
		expect(log.slice(-2)).toEqual(["runTools", "loading:Working on the reply"]);
	});

	it("does not turn loading back on after Stop was pressed during tools", async () => {
		const ctrl = new AbortController();
		const { ui } = makeUi();
		(ui.runTools as ReturnType<typeof vi.fn>).mockImplementation(async () => {
			ctrl.abort();
			return [];
		});
		const { hooks } = buildSessionHooks(ui, { streaming: true, signal: ctrl.signal });
		await hooks.executeToolCalls([call]);
		expect(ui.setLoading).not.toHaveBeenCalled();
	});

	it("maps context status through formatContextMeter", () => {
		const { ui } = makeUi();
		const { hooks } = buildSessionHooks(ui, { streaming: true, signal: new AbortController().signal });
		hooks.onContextStatus(makeContextStatus({ percent_left: 20, above_warning: true }));
		expect(ui.updateContextMeter).toHaveBeenCalledWith({ text: "Context: 80% used", warning: true });
	});

	it("passes synthetic agent messages straight through", async () => {
		const { ui } = makeUi();
		const { hooks } = buildSessionHooks(ui, { streaming: false, signal: new AbortController().signal });
		await hooks.onAgentMessage("Turn cap reached");
		expect(ui.addAgentMessage).toHaveBeenCalledWith("Turn cap reached");
	});
});
