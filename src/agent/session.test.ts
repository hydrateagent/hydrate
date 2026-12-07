// @vitest-environment node
import { describe, it, expect, vi } from "vitest";
import { APICallError, type ModelMessage } from "ai";
import { MockLanguageModelV4, convertArrayToReadableStream } from "ai/test";
import { CONTRACT } from "./contract";
import { classifyProviderError, isAbortError } from "./llm/errors";
import { buildSystemPrompt } from "./prompts";
import { ConversationStore, newRecord, type ConversationFiles, type ConversationRecord } from "./store";
import { AgentSession, type SessionDeps, type SessionHooks } from "./session";
import type { TokenKeeper } from "./llm/chatgptAuth";
import type { ApiKeys } from "./llm/providers";
import type { BackendToolCall, ContextStatus, ToolResult } from "../components/HydrateView/backendTypes";

// ---------- fakes ----------

type Chunk = Record<string, unknown>;

class MemFiles implements ConversationFiles {
	data = new Map<string, string>();
	async read(p: string) {
		return this.data.get(p) ?? null;
	}
	async write(p: string, d: string) {
		this.data.set(p, d);
	}
	async rename(a: string, b: string) {
		const v = this.data.get(a);
		if (v === undefined) throw new Error("ENOENT");
		this.data.delete(a);
		this.data.set(b, v);
	}
	async remove(p: string) {
		this.data.delete(p);
	}
	async mkdir() {}
}

const usage = (input = 5, output = 5) => ({
	inputTokens: { total: input, noCache: input, cacheRead: undefined, cacheWrite: undefined },
	outputTokens: { total: output, text: output, reasoning: undefined },
});
const finish = (unified: string, u = usage()): Chunk => ({ type: "finish", finishReason: { unified, raw: unified }, usage: u });

/** A scripted step: either chunks for one streamed response, or an error thrown by doStream. */
type Step = { text?: string; thinking?: string; calls?: { id: string; name?: string; input?: unknown }[]; usage?: [number, number] } | Error | (() => Promise<never>);

function stepChunks(s: Exclude<Step, Error | (() => Promise<never>)>): Chunk[] {
	const out: Chunk[] = [{ type: "stream-start", warnings: [] }];
	if (s.thinking) {
		out.push({ type: "reasoning-start", id: "r" }, { type: "reasoning-delta", id: "r", delta: s.thinking }, { type: "reasoning-end", id: "r" });
	}
	if (s.text) out.push({ type: "text-start", id: "t" }, { type: "text-delta", id: "t", delta: s.text }, { type: "text-end", id: "t" });
	for (const c of s.calls ?? []) {
		out.push({
			type: "tool-call",
			toolCallId: c.id,
			toolName: c.name ?? "readFile",
			input: typeof c.input === "string" ? c.input : JSON.stringify(c.input ?? { path: "a.md" }),
		});
	}
	out.push(finish(s.calls?.length ? "tool-calls" : "stop", usage(...(s.usage ?? [5, 5]))));
	return out;
}

function scripted(steps: Step[] | ((i: number) => Step)) {
	let i = 0;
	return new MockLanguageModelV4({
		doStream: async () => {
			const s = typeof steps === "function" ? steps(i) : steps[i];
			i++;
			if (s === undefined) throw new Error("script exhausted");
			if (s instanceof Error) throw s;
			if (typeof s === "function") return s();
			return { stream: convertArrayToReadableStream(stepChunks(s) as never[]) };
		},
	});
}

const ptlError = () =>
	new APICallError({
		message: "prompt is too long: 214315 tokens > 200000 maximum",
		url: "http://x",
		requestBodyValues: {},
		statusCode: 400,
		isRetryable: false,
	});

const MODEL = "gpt-5.4-mini";

function setup(opts: {
	model: MockLanguageModelV4;
	summarizer?: MockLanguageModelV4;
	modelId?: string;
	overrides?: { input?: number; output?: number };
	keys?: ApiKeys;
	realGetModel?: boolean;
}) {
	const files = new MemFiles();
	const store = new ConversationStore(files, "convos");
	const getModel = vi.fn((id: string) => (opts.summarizer && id !== (opts.modelId ?? MODEL) ? opts.summarizer : opts.model));
	const deps: SessionDeps = {
		store,
		keys: () => opts.keys ?? { openai: "k", anthropic: "k", google: "k" },
		modelId: () => opts.modelId ?? MODEL,
		limitOverrides: () => opts.overrides,
		mcpTools: () => [],
		...(opts.realGetModel ? {} : { getModel: getModel as never }),
	};
	return { files, store, deps, getModel };
}

function hooks(over: Partial<SessionHooks> = {}) {
	const log = {
		text: [] as string[],
		thinking: [] as string[],
		steps: [] as { text: string; thinking: string; hasToolCalls: boolean }[],
		batches: [] as BackendToolCall[][],
		status: [] as ContextStatus[],
		agent: [] as string[],
	};
	const h: SessionHooks = {
		onTextDelta: (d) => log.text.push(d),
		onThinkingDelta: (d) => log.thinking.push(d),
		onStepComplete: async (s) => void log.steps.push(s),
		executeToolCalls: async (calls) => {
			log.batches.push(calls);
			return calls.map((c) => ({ id: c.id, result: `result of ${c.id}` }));
		},
		onContextStatus: (s) => void log.status.push(s),
		onAgentMessage: async (t) => void log.agent.push(t),
		...over,
	};
	return { h, log };
}

const signal = () => new AbortController().signal;

async function saved(store: ConversationStore, id: string): Promise<ConversationRecord> {
	const { record } = await store.load(id);
	if (!record) throw new Error("no record");
	return record;
}

/** sys, user "go", then n rounds of readFile call + 4000-char result. */
function heavyHistory(n: number, bodyChars = 4000): ModelMessage[] {
	const msgs: ModelMessage[] = [
		{ role: "system", content: "sys" },
		{ role: "user", content: "go" },
	];
	for (let i = 0; i < n; i++) {
		msgs.push({ role: "assistant", content: [{ type: "tool-call", toolCallId: `h${i}`, toolName: "readFile", input: { path: "a" } }] });
		msgs.push({
			role: "tool",
			content: [{ type: "tool-result", toolCallId: `h${i}`, toolName: "readFile", output: { type: "text", value: `B${i}` + "x".repeat(bodyChars) } }],
		});
	}
	msgs.push({ role: "assistant", content: [{ type: "text", text: "done" }] });
	return msgs;
}

async function seed(store: ConversationStore, id: string, messages: ModelMessage[], extra: Partial<ConversationRecord> = {}) {
	const rec = newRecord(id, MODEL, "sys");
	rec.messages = messages;
	Object.assign(rec, extra);
	await store.save(rec);
}

const promptOf = (m: MockLanguageModelV4, i: number) => m.doStreamCalls[i].prompt as unknown as { role: string; content: unknown }[];
const json = (v: unknown) => JSON.stringify(v);

// ---------- tests ----------

describe("AgentSession", () => {
	it("plain reply streams and persists", async () => {
		const model = scripted([{ text: "Hello there", thinking: "hmm" }]);
		const { store, deps } = setup({ model });
		const s = await AgentSession.open(deps, null, { vaultInstructions: "be nice" });
		const { h, log } = hooks();
		await s.send({ text: "hi" }, h, signal());
		expect(log.text.join("")).toBe("Hello there");
		expect(log.thinking.join("")).toBe("hmm");
		expect(log.steps).toEqual([{ text: "Hello there", thinking: "hmm", hasToolCalls: false }]);
		expect(log.batches).toEqual([]);
		const rec = await saved(store, s.id);
		expect(rec.messages.map((m) => m.role)).toEqual(["system", "user", "assistant"]);
		expect(rec.messages[0].content).toBe(buildSystemPrompt("be nice"));
		expect(rec.messages[1].content).toEqual([{ type: "text", text: "hi" }]);
		expect(rec.lastUsage).toEqual({ inputTokens: 5, outputTokens: 5 });
		expect(rec.modelId).toBe(MODEL);
		expect(s.wasCorrupt).toBe(false);
	});

	it("generates a uuid id for a new conversation and keeps a given one", async () => {
		const { deps } = setup({ model: scripted([]) });
		const a = await AgentSession.open(deps, null, {});
		expect(a.id).toMatch(/^[0-9a-f-]{36}$/);
		const b = await AgentSession.open(deps, "given-id", {});
		expect(b.id).toBe("given-id");
	});

	it("tool round trip runs two model calls and one tool batch", async () => {
		const model = scripted([{ text: "Reading", calls: [{ id: "c1", input: { path: "n.md" } }] }, { text: "Done" }]);
		const { store, deps } = setup({ model });
		const s = await AgentSession.open(deps, null, {});
		const { h, log } = hooks();
		await s.send({ text: "read n" }, h, signal());
		expect(model.doStreamCalls.length).toBe(2);
		expect(log.batches).toEqual([[{ action: "tool_call", tool: "readFile", params: { path: "n.md" }, id: "c1" }]]);
		expect(log.steps.map((x) => x.hasToolCalls)).toEqual([true, false]);
		const second = promptOf(model, 1);
		expect(json(second)).toContain("result of c1");
		const rec = await saved(store, s.id);
		expect(rec.messages.map((m) => m.role)).toEqual(["system", "user", "assistant", "tool", "assistant"]);
		expect(rec.contextMeta.turnCount).toBe(1);
	});

	it("routes MCP tool calls with mcp_info", async () => {
		const model = scripted([{ calls: [{ id: "m1", name: "mcp_search", input: { q: "x" } }] }, { text: "ok" }]);
		const { deps } = setup({ model });
		deps.mcpTools = () => [{ name: "mcp_search", description: "d", inputSchema: { type: "object", properties: {} }, serverId: "s1", serverName: "S" } as never];
		const s = await AgentSession.open(deps, null, {});
		const { h, log } = hooks();
		await s.send({ text: "go" }, h, signal());
		expect(log.batches[0][0].mcp_info).toEqual({ server_id: "s1", server_name: "S", is_mcp_tool: true });
	});

	it("turn count tracked and reset on the next send", async () => {
		const model = scripted([{ calls: [{ id: "a" }] }, { calls: [{ id: "b" }] }, { text: "x" }, { text: "y" }]);
		const { store, deps } = setup({ model });
		const s = await AgentSession.open(deps, null, {});
		await s.send({ text: "1" }, hooks().h, signal());
		expect((await saved(store, s.id)).contextMeta.turnCount).toBe(2);
		await s.send({ text: "2" }, hooks().h, signal());
		expect((await saved(store, s.id)).contextMeta.turnCount).toBe(0);
	});

	it("turn cap stops when the 51st tool batch completes and keeps its results", async () => {
		const model = scripted((i) => ({ calls: [{ id: `c${i}` }] }));
		const { store, deps } = setup({ model });
		const s = await AgentSession.open(deps, null, {});
		const { h, log } = hooks();
		await s.send({ text: "loop" }, h, signal());
		expect(model.doStreamCalls.length).toBe(51);
		expect(log.batches.length).toBe(51);
		expect(log.agent).toEqual([CONTRACT.notices.turnCap]);
		const rec = await saved(store, s.id);
		const last = rec.messages[rec.messages.length - 1];
		expect(last.role).toBe("tool");
		expect(json(last.content)).toContain('"toolCallId":"c50"');
		expect(json(last.content)).toContain("result of c50");
		expect(rec.contextMeta.turnCount).toBe(51);
	});

	it("small context is not microcompacted", async () => {
		const model = scripted([{ text: "ok" }]);
		const { store, deps } = setup({ model });
		await seed(store, "small", heavyHistory(10));
		const s = await AgentSession.open(deps, "small", {});
		await s.send({ text: "continue" }, hooks().h, signal());
		expect(json(promptOf(model, 0))).not.toContain(CONTRACT.notices.clearedToolResult);
	});

	it("microcompact runs when estimate crosses 0.4 × effective", async () => {
		// input 40_000, output 1_000 → effective 39_000, microcompact 15_600, autocompact 26_000.
		const model = scripted([{ text: "ok" }]);
		const { store, deps } = setup({ model, overrides: { input: 40_000, output: 1_000 } });
		await seed(store, "mc", heavyHistory(10), { lastUsage: { inputTokens: 20_000, outputTokens: 0 } });
		const s = await AgentSession.open(deps, "mc", {});
		await s.send({ text: "continue" }, hooks().h, signal());
		const sent = json(promptOf(model, 0));
		expect(sent).toContain(CONTRACT.notices.clearedToolResult);
		expect(sent).not.toContain("B0x");
		expect(sent).toContain("B9x"); // recent results protected
		expect(model.doStreamCalls[0].maxOutputTokens).toBe(1_000);
		// microcompacted history is what persists
		expect(json((await saved(store, "mc")).messages)).not.toContain("B0x");
	});

	it("on the ChatGPT plan summarizes with the selected model when gpt-6-luna is not on the plan", async () => {
		const model = scripted([{ text: "- did things" }, { text: "ok" }]);
		const { store, deps, getModel } = setup({ model, modelId: "gpt-6.2-sol", overrides: { input: 40_000, output: 1_000 } });
		deps.keys = () => ({ openai: "", anthropic: "", google: "", openaiPlan: {} as never, openaiPlanModels: ["gpt-6.2-sol"] });
		await seed(store, "pl", heavyHistory(10), { lastUsage: { inputTokens: 39_000, outputTokens: 0 } });
		const s = await AgentSession.open(deps, "pl", {});
		await s.send({ text: "continue" }, hooks().h, signal());
		expect(getModel).not.toHaveBeenCalledWith("gpt-6-luna", expect.anything());
		expect(json(model.doStreamCalls[0].prompt)).toContain(CONTRACT.summarizationPrompt.slice(0, 40));
	});

	it("caps the summary at the catalog's output size for the summarizer model", async () => {
		const model = scripted([{ text: "ok" }]);
		const summarizer = new MockLanguageModelV4({
			doStream: async () => ({ stream: convertArrayToReadableStream(stepChunks({ text: "- did things" }) as never[]) }),
		});
		const { store, deps } = setup({ model, summarizer, overrides: { input: 40_000, output: 1_000 } });
		deps.modelDefaults = (id) => (id === "gpt-6-luna" ? { input: 1_050_000, output: 4_096 } : undefined);
		await seed(store, "ac2", heavyHistory(10), { lastUsage: { inputTokens: 39_000, outputTokens: 0 } });
		const s = await AgentSession.open(deps, "ac2", {});
		await s.send({ text: "continue" }, hooks().h, signal());
		expect(summarizer.doStreamCalls[0].maxOutputTokens).toBe(4_096);
	});

	it("uses a listed model's window above the built-in fallback without compacting early", async () => {
		const model = scripted([{ text: "ok" }]);
		const summarizer = new MockLanguageModelV4({
			doStream: async () => ({ stream: convertArrayToReadableStream(stepChunks({ text: "- did things" }) as never[]) }),
		});
		const sizes = { input: 1_000_000, output: 128_000 };
		const { store, deps } = setup({ model, summarizer, modelId: "claude-opus-6", overrides: sizes });
		deps.modelDefaults = (id) => (id === "claude-opus-6" ? sizes : undefined);
		await seed(store, "cw", heavyHistory(10), { lastUsage: { inputTokens: 300_000, outputTokens: 0 } });
		const s = await AgentSession.open(deps, "cw", {});
		await s.send({ text: "continue" }, hooks().h, signal());
		expect(summarizer.doStreamCalls).toHaveLength(0);
	});

	it("autocompact replaces history with summary", async () => {
		const model = scripted([{ text: "ok" }]);
		const summarizer = new MockLanguageModelV4({
			doStream: async () => ({ stream: convertArrayToReadableStream(stepChunks({ text: "- did things" }) as never[]) }),
		});
		const { store, deps, getModel } = setup({ model, summarizer, overrides: { input: 40_000, output: 1_000 } });
		await seed(store, "ac", heavyHistory(10), { lastUsage: { inputTokens: 39_000, outputTokens: 0 } });
		const s = await AgentSession.open(deps, "ac", {});
		await s.send({ text: "continue" }, hooks().h, signal());
		expect(getModel).toHaveBeenCalledWith("gpt-6-luna", expect.anything());
		const call = summarizer.doStreamCalls[0];
		expect(json(call.prompt)).toContain(CONTRACT.summarizationPrompt.slice(0, 40));
		expect(call.maxOutputTokens).toBe(32_768);
		expect((call.providerOptions as { openai?: { store?: boolean } } | undefined)?.openai?.store).toBe(false);
		const sent = promptOf(model, 0);
		expect(sent[0].role).toBe("system");
		expect(json(sent[1])).toContain("- did things");
		expect(sent.length).toBeLessThan(24);
		const rec = await saved(store, "ac");
		expect(json(rec.messages[1])).toContain("- did things");
		expect(rec.contextMeta.compactFailures).toBe(0);
	});

	it("breaker opens after 3 failures and resets on next send", async () => {
		const big: [number, number] = [39_000, 0];
		const model = scripted([
			{ calls: [{ id: "a" }], usage: big },
			{ calls: [{ id: "b" }], usage: big },
			{ calls: [{ id: "c" }], usage: big },
			{ text: "done", usage: big },
			{ text: "again", usage: big },
		]);
		const summarizer = new MockLanguageModelV4({
			doStream: async () => {
				throw new Error("summarizer down");
			},
		});
		const { store, deps } = setup({ model, summarizer, overrides: { input: 40_000, output: 1_000 } });
		await seed(store, "br", heavyHistory(10), { lastUsage: { inputTokens: 39_000, outputTokens: 0 } });
		const s = await AgentSession.open(deps, "br", {});
		await s.send({ text: "continue" }, hooks().h, signal());
		expect(model.doStreamCalls.length).toBe(4);
		expect(summarizer.doStreamCalls.length).toBe(3); // 4th iteration skipped: breaker open
		expect((await saved(store, "br")).contextMeta.compactFailures).toBe(3);
		await s.send({ text: "more" }, hooks().h, signal());
		expect(summarizer.doStreamCalls.length).toBe(4); // reset by the new send
		expect((await saved(store, "br")).contextMeta.compactFailures).toBe(1);
	});

	it("logs only type, status and name on a provider error", async () => {
		const spy = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			const model = scripted([
				new APICallError({ message: "SECRET-MSG boom", url: "https://x/SECRET-URL", requestBodyValues: { chat: "SECRET-BODY" }, statusCode: 500, isRetryable: false, responseBody: "SECRET-RESP" }),
			]);
			const { store, deps } = setup({ model });
			await seed(store, "le", [{ role: "system", content: "sys" }]);
			const s = await AgentSession.open(deps, "le", {});
			await s.send({ text: "hi" }, hooks().h, signal());
			expect(spy).toHaveBeenCalledTimes(1);
			expect(spy.mock.calls[0][0]).toBe("[Hydrate] agent error");
			expect(spy.mock.calls[0][1]).toEqual({ type: "unknown", statusCode: 500, name: "AI_APICallError" });
			expect(json(spy.mock.calls)).not.toMatch(/SECRET/);
		} finally {
			spy.mockRestore();
		}
	});

	it("compact failure count survives a failed turn", async () => {
		const model = scripted([new APICallError({ message: "rate limit exceeded", url: "x", requestBodyValues: {}, statusCode: 429, isRetryable: false })]);
		const summarizer = new MockLanguageModelV4({
			doStream: async () => {
				throw new Error("down");
			},
		});
		const { store, deps } = setup({ model, summarizer, overrides: { input: 40_000, output: 1_000 } });
		await seed(store, "cf", heavyHistory(10), { lastUsage: { inputTokens: 39_000, outputTokens: 0 } });
		const s = await AgentSession.open(deps, "cf", {});
		const { h, log } = hooks();
		await s.send({ text: "continue" }, h, signal());
		expect(log.agent).toEqual([classifyProviderError(new Error("rate limit")).userMessage]);
		expect((await saved(store, "cf")).contextMeta.compactFailures).toBe(1);
	});

	it("prompt too long retries once after truncateHead", async () => {
		const model = scripted([ptlError(), { text: "recovered" }]);
		const { store, deps } = setup({ model });
		await seed(store, "ptl", heavyHistory(10));
		const s = await AgentSession.open(deps, "ptl", {});
		const { h, log } = hooks();
		await s.send({ text: "continue" }, h, signal());
		expect(model.doStreamCalls.length).toBe(2);
		const first = promptOf(model, 0);
		const second = promptOf(model, 1);
		expect(second.length).toBeLessThan(first.length);
		expect(second[0].role).toBe("system");
		expect(json(second)).toContain(CONTRACT.notices.headTruncation);
		expect(log.steps[0].text).toBe("recovered");
		expect(log.agent).toEqual([]);
		const rec = await saved(store, "ptl");
		expect(json(rec.messages)).toContain(CONTRACT.notices.headTruncation);
	});

	it("second PTL surfaces user message without advancing turnCount", async () => {
		const model = scripted([{ calls: [{ id: "c1" }] }, ptlError(), ptlError()]);
		const { store, deps } = setup({ model });
		const s = await AgentSession.open(deps, null, {});
		const { h, log } = hooks();
		await s.send({ text: "go" }, h, signal());
		expect(model.doStreamCalls.length).toBe(3);
		expect(log.agent).toEqual([classifyProviderError(ptlError()).userMessage]);
		const rec = await saved(store, s.id);
		expect(rec.contextMeta.turnCount).toBe(1);
		// the failed attempt's truncation is not committed
		expect(rec.messages.map((m) => m.role)).toEqual(["system", "user", "assistant", "tool"]);
	});

	it("PTL with nothing droppable surfaces the message without retry", async () => {
		const model = scripted([ptlError()]);
		const { deps } = setup({ model });
		const s = await AgentSession.open(deps, null, {});
		const { h, log } = hooks();
		await s.send({ text: "hi" }, h, signal());
		expect(model.doStreamCalls.length).toBe(1);
		expect(log.agent[0]).toContain("too long");
	});

	it("typed error message for rate limit", async () => {
		const model = scripted([new APICallError({ message: "Error code: 429 - rate limit exceeded", url: "x", requestBodyValues: {}, statusCode: 429, isRetryable: false })]);
		const { deps } = setup({ model });
		const s = await AgentSession.open(deps, null, {});
		const { h, log } = hooks();
		await s.send({ text: "hi" }, h, signal());
		expect(log.agent).toHaveLength(1);
		expect(log.agent[0]).toContain("rate-limiting");
		expect(log.agent[0]).not.toContain("429");
	});

	it("drops the image tools for a custom model without image support", async () => {
		const toolNames = async (supportsImages?: (id: string) => boolean) => {
			const model = scripted([{ text: "ok" }]);
			const { deps } = setup({ model });
			const s = await AgentSession.open({ ...deps, ...(supportsImages ? { supportsImages } : {}) }, null, {});
			await s.send({ text: "hi" }, hooks().h, signal());
			return (model.doStreamCalls[0].tools ?? []).map((t) => t.name);
		};
		expect(await toolNames()).toContain("readImage");
		expect(await toolNames(() => true)).toContain("readImage");
		expect(await toolNames(() => false)).not.toContain("readImage");
	});

	it("shows the custom unreachable message with the base URL", async () => {
		const model = scripted([new APICallError({ message: "Cannot connect to API: connect ECONNREFUSED 127.0.0.1:11434", url: "x", requestBodyValues: {}, isRetryable: false })]);
		const { deps } = setup({
			model,
			modelId: "custom:qwen3:32b",
			keys: { openai: "", anthropic: "", google: "", custom: { baseUrl: "http://localhost:11434/v1", apiKey: "", model: "qwen3:32b" } },
		});
		const s = await AgentSession.open(deps, null, {});
		const { h, log } = hooks();
		await s.send({ text: "hi" }, h, signal());
		expect(log.agent).toEqual(["Could not reach http://localhost:11434/v1. Is the server running?"]);
	});

	it("missing key shows configuration error", async () => {
		const { store, deps } = setup({
			model: scripted([]),
			modelId: "claude-sonnet-4-6",
			keys: { openai: "k", anthropic: "", google: "k" },
			realGetModel: true,
		});
		const s = await AgentSession.open(deps, null, {});
		const { h, log } = hooks();
		await s.send({ text: "hi" }, h, signal());
		expect(log.agent).toEqual(["Configuration error: " + CONTRACT.configErrors.anthropic]);
		expect((await saved(store, s.id)).messages.map((m) => m.role)).toEqual(["system", "user"]);
	});

	it("abort during step persists nothing from that step", async () => {
		const ac = new AbortController();
		const model = scripted([
			{ calls: [{ id: "c1" }] },
			async () => ({
				stream: new ReadableStream({
					start(c) {
						c.enqueue({ type: "stream-start", warnings: [] });
						c.enqueue({ type: "text-start", id: "t" });
						c.enqueue({ type: "text-delta", id: "t", delta: "partial" });
					},
					pull: () => new Promise(() => {}),
				}),
			}) as never,
		]);
		const { store, deps } = setup({ model });
		const s = await AgentSession.open(deps, null, {});
		const { h } = hooks({ onTextDelta: () => ac.abort() });
		const err = await s.send({ text: "go" }, h, ac.signal).catch((e: unknown) => e);
		expect(isAbortError(err)).toBe(true);
		const rec = await saved(store, s.id);
		expect(rec.messages.map((m) => m.role)).toEqual(["system", "user", "assistant", "tool"]);
		expect(json(rec.messages)).not.toContain("partial");
	});

	it("abort before the first step keeps the user message and never calls the model", async () => {
		const model = scripted([{ text: "x" }]);
		const { store, deps } = setup({ model });
		const s = await AgentSession.open(deps, null, {});
		const ac = new AbortController();
		ac.abort();
		const err = await s.send({ text: "hi" }, hooks().h, ac.signal).catch((e: unknown) => e);
		expect(isAbortError(err)).toBe(true);
		expect(model.doStreamCalls.length).toBe(0);
		expect((await saved(store, s.id)).messages.map((m) => m.role)).toEqual(["system", "user"]);
	});

	it("abort during tool execution then new send fills cancelled results", async () => {
		const model = scripted([{ calls: [{ id: "c1" }, { id: "c2" }] }, { text: "after" }]);
		const { store, deps } = setup({ model });
		const s = await AgentSession.open(deps, null, {});
		const ac = new AbortController();
		const { h } = hooks({
			executeToolCalls: async () => {
				ac.abort();
				throw Object.assign(new Error("aborted"), { name: "AbortError" });
			},
		});
		const err = await s.send({ text: "go" }, h, ac.signal).catch((e: unknown) => e);
		expect(isAbortError(err)).toBe(true);
		expect((await saved(store, s.id)).messages.map((m) => m.role)).toEqual(["system", "user", "assistant"]);

		await s.send({ text: "next" }, hooks().h, signal());
		const sent = promptOf(model, 1);
		const toolMsgs = sent.filter((m) => m.role === "tool");
		const results = toolMsgs.flatMap((m) => m.content as { toolCallId: string; output: { value: string } }[]);
		expect(results.map((r) => r.toolCallId).sort()).toEqual(["c1", "c2"]);
		for (const r of results) expect(json(r.output)).toContain(CONTRACT.notices.cancelledTool);
		expect(sent[sent.length - 1].role).toBe("user");
	});

	it("abort during onStepComplete runs no tools and the next send fills cancelled results", async () => {
		const model = scripted([{ calls: [{ id: "c1" }, { id: "c2" }] }, { text: "after" }]);
		const { store, deps } = setup({ model });
		const s = await AgentSession.open(deps, null, {});
		const ac = new AbortController();
		const execute = vi.fn(async () => [] as ToolResult[]);
		const { h } = hooks({
			onStepComplete: async () => ac.abort(),
			executeToolCalls: execute,
		});
		const err = await s.send({ text: "go" }, h, ac.signal).catch((e: unknown) => e);
		expect(isAbortError(err)).toBe(true);
		expect(execute).not.toHaveBeenCalled();
		expect((await saved(store, s.id)).messages.map((m) => m.role)).toEqual(["system", "user", "assistant"]);

		await s.send({ text: "next" }, hooks().h, signal());
		const results = promptOf(model, 1)
			.filter((m) => m.role === "tool")
			.flatMap((m) => m.content as { toolCallId: string; output: unknown }[]);
		expect(results.map((r) => r.toolCallId).sort()).toEqual(["c1", "c2"]);
		for (const r of results) expect(json(r.output)).toContain(CONTRACT.notices.cancelledTool);
	});

	it("a non-abort error from executeToolCalls surfaces as an agent message", async () => {
		const model = scripted([{ calls: [{ id: "c1" }] }]);
		const { store, deps } = setup({ model });
		const s = await AgentSession.open(deps, null, {});
		const { h, log } = hooks({
			executeToolCalls: async () => {
				throw new Error("dispatcher exploded");
			},
		});
		await s.send({ text: "go" }, h, signal());
		expect(log.agent).toEqual([classifyProviderError(new Error("dispatcher exploded")).userMessage]);
		expect((await saved(store, s.id)).messages.map((m) => m.role)).toEqual(["system", "user", "assistant"]);
	});

	it("results returned after abort are kept, then the abort propagates", async () => {
		const model = scripted([{ calls: [{ id: "c1" }, { id: "c2" }] }]);
		const { store, deps } = setup({ model });
		const s = await AgentSession.open(deps, null, {});
		const ac = new AbortController();
		const { h } = hooks({
			executeToolCalls: async () => {
				ac.abort();
				return [{ id: "c1", result: "done c1" }];
			},
		});
		const err = await s.send({ text: "go" }, h, ac.signal).catch((e: unknown) => e);
		expect(isAbortError(err)).toBe(true);
		const rec = await saved(store, s.id);
		expect(json(rec.messages)).toContain("done c1");
		expect(json(rec.messages)).toContain(CONTRACT.notices.cancelledTool); // c2 filled
	});

	it("partial tool results get cancelled fills for the rest", async () => {
		const model = scripted([{ calls: [{ id: "c0" }, { id: "c1" }] }, { text: "ok" }]);
		const { deps } = setup({ model });
		const s = await AgentSession.open(deps, null, {});
		const { h } = hooks({ executeToolCalls: async () => [{ id: "c0", result: "file a body" }] });
		await s.send({ text: "go" }, h, signal());
		const sent = promptOf(model, 1);
		expect(json(sent)).toContain("file a body");
		const parts = sent.flatMap((m) => (Array.isArray(m.content) ? (m.content as { type: string; toolCallId?: string }[]) : []));
		const c1 = parts.find((p) => p.toolCallId === "c1" && p.type === "tool-result");
		expect(json(c1)).toContain(CONTRACT.notices.cancelledTool);
	});

	it("malformed tool result missing fields becomes an error user message", async () => {
		const model = scripted([{ calls: [{ id: "c0" }] }, { text: "ok" }]);
		const { deps } = setup({ model });
		const s = await AgentSession.open(deps, null, {});
		const { h } = hooks({ executeToolCalls: async () => [{ id: "c0" } as unknown as ToolResult] });
		await s.send({ text: "go" }, h, signal());
		const sent = promptOf(model, 1);
		expect(json(sent)).toContain("Error processing tool result");
		// A result without `result` does not satisfy its call (else the SDK rejects the unpaired call).
		expect(json(sent)).toContain(CONTRACT.notices.cancelledTool);
	});

	it("invalid tool call input is passed through to executeToolCalls", async () => {
		const model = scripted([{ calls: [{ id: "bad", input: "{not json" }] }, { text: "ok" }]);
		const { deps } = setup({ model });
		const s = await AgentSession.open(deps, null, {});
		const { h, log } = hooks();
		await s.send({ text: "go" }, h, signal());
		expect(log.batches).toEqual([[{ action: "tool_call", tool: "readFile", params: {}, id: "bad" }]]);
		expect(model.doStreamCalls.length).toBe(2);
		// The SDK appends its own error-text tool result for an invalid call; only the dispatcher's is kept.
		const results = promptOf(model, 1)
			.filter((m) => m.role === "tool")
			.flatMap((m) => m.content as { toolCallId: string; output: unknown }[]);
		expect(results).toHaveLength(1);
		expect(json(results[0].output)).toContain("result of bad");
	});

	it("builds a multimodal user message with images", async () => {
		const model = scripted([{ text: "a cat" }]);
		const { deps } = setup({ model });
		const s = await AgentSession.open(deps, null, {});
		await s.send({ text: "what's this?", images: [{ data: "aGVsbG8=", mimeType: "image/png" }] }, hooks().h, signal());
		const sent = promptOf(model, 0);
		const user = sent[sent.length - 1];
		expect(user.role).toBe("user");
		const content = user.content as { type: string; text?: string; mediaType?: string }[];
		expect(content[0]).toMatchObject({ type: "text", text: "what's this?" });
		expect(content[1]).toMatchObject({ type: "file", mediaType: "image/png" });
		expect(json(content[1])).toContain("aGVsbG8=");
	});

	it("GPT image tool result adds companion message", async () => {
		const model = scripted([{ calls: [{ id: "i1", name: "readImage", input: { path: "a.png" } }] }, { text: "ok" }]);
		const { deps } = setup({ model });
		const s = await AgentSession.open(deps, null, {});
		const img = { type: "image", mime_type: "image/png", data: "aGVsbG8=", source: "a.png" };
		const { h } = hooks({ executeToolCalls: async () => [{ id: "i1", result: img }] });
		await s.send({ text: "look" }, h, signal());
		const sent = promptOf(model, 1);
		const last = sent[sent.length - 1];
		expect(last.role).toBe("user");
		expect(json(last.content)).toContain(CONTRACT.imageTexts.companionHeader.slice(0, 20));
		expect(json(last.content)).toContain("aGVsbG8=");
	});

	it("Claude image tool result stays inside the tool block", async () => {
		const model = scripted([{ calls: [{ id: "i1", name: "readImage", input: { path: "a.png" } }] }, { text: "ok" }]);
		const { deps } = setup({ model, modelId: "claude-sonnet-4-6" });
		const s = await AgentSession.open(deps, null, {});
		const img = { type: "image", mime_type: "image/png", data: "aGVsbG8=", source: "a.png" };
		const { h } = hooks({ executeToolCalls: async () => [{ id: "i1", result: img }] });
		await s.send({ text: "look" }, h, signal());
		const sent = promptOf(model, 1);
		const last = sent[sent.length - 1];
		expect(last.role).toBe("tool");
		expect(json(last.content)).toContain("aGVsbG8=");
	});

	it("context status reported after each step", async () => {
		const model = scripted([{ calls: [{ id: "c1" }], usage: [1000, 10] }, { text: "ok", usage: [2000, 20] }]);
		const { deps } = setup({ model });
		const s = await AgentSession.open(deps, null, {});
		const { h, log } = hooks();
		await s.send({ text: "go" }, h, signal());
		expect(log.status.map((x) => x.estimated_tokens)).toEqual([1010, 2020]);
		expect(log.status[0].percent_left).toBeGreaterThan(99);
	});

	it("uses the model id current at send time", async () => {
		const model = scripted([{ text: "a" }, { text: "b" }]);
		const { store, deps, getModel } = setup({ model });
		let id = MODEL;
		deps.modelId = () => id;
		const s = await AgentSession.open(deps, null, {});
		await s.send({ text: "1" }, hooks().h, signal());
		id = "gpt-5.4";
		await s.send({ text: "2" }, hooks().h, signal());
		expect(getModel).toHaveBeenLastCalledWith("gpt-5.4", expect.anything());
		expect((await saved(store, s.id)).modelId).toBe("gpt-5.4");
	});

	it("rejects a concurrent send", async () => {
		let release: () => void = () => {};
		const gate = new Promise<void>((r) => (release = r));
		const model = scripted([{ text: "a" }]);
		const { deps } = setup({ model });
		const s = await AgentSession.open(deps, null, {});
		const { h } = hooks({ onStepComplete: () => gate });
		const first = s.send({ text: "1" }, h, signal());
		await expect(s.send({ text: "2" }, hooks().h, signal())).rejects.toThrow(/in progress/);
		release();
		await first;
	});

	it("legacy turns seed a new record", async () => {
		const model = scripted([{ text: "ok" }]);
		const { store, deps } = setup({ model });
		const s = await AgentSession.open(deps, "legacy", {
			vaultInstructions: "v",
			legacyTurns: [
				{ role: "user", content: "old q" },
				{ role: "agent", content: "old a" },
			],
		});
		await s.send({ text: "new q" }, hooks().h, signal());
		const rec = await saved(store, "legacy");
		expect(rec.messages.slice(0, 3)).toEqual([
			{ role: "system", content: buildSystemPrompt("v") },
			{ role: "user", content: "old q" },
			{ role: "assistant", content: "old a" },
		]);
		expect(rec.messages.length).toBe(5);
	});

	it("corrupt record opens fresh with wasCorrupt = true", async () => {
		const { files, store, deps } = setup({ model: scripted([{ text: "ok" }]) });
		files.data.set("convos/bad.json", "{not json");
		const s = await AgentSession.open(deps, "bad", {});
		expect(s.wasCorrupt).toBe(true);
		expect(s.id).toBe("bad");
		await s.send({ text: "hi" }, hooks().h, signal());
		expect((await saved(store, "bad")).messages.map((m) => m.role)).toEqual(["system", "user", "assistant"]);
	});

	it("system prompt built once", async () => {
		const model = scripted([{ text: "a" }, { text: "b" }]);
		const { store, deps } = setup({ model });
		const s1 = await AgentSession.open(deps, null, { vaultInstructions: "first" });
		await s1.send({ text: "1" }, hooks().h, signal());
		const s2 = await AgentSession.open(deps, s1.id, { vaultInstructions: "second" });
		await s2.send({ text: "2" }, hooks().h, signal());
		const rec = await saved(store, s1.id);
		expect(rec.messages[0].content).toBe(buildSystemPrompt("first"));
		expect(rec.messages.length).toBe(5);
	});

	describe("OpenAI source switch", () => {
		const planKeys: ApiKeys = { openai: "", anthropic: "k", google: "k", openaiPlan: {} as TokenKeeper, openaiPlanModels: [MODEL] };
		const apiKeys: ApiKeys = { openai: "k", anthropic: "k", google: "k" };
		const history = (): ModelMessage[] => [
			{ role: "system", content: "sys" },
			{ role: "user", content: "q" },
			{
				role: "assistant",
				content: [
					{ type: "reasoning", text: "r", providerOptions: { openai: { itemId: "rs_old", reasoningEncryptedContent: "enc-old" } } },
					{ type: "text", text: "a", providerOptions: { openai: { itemId: "msg_old" } } },
				],
			} as ModelMessage,
		];

		it("drops OpenAI reasoning from an API-key history on the first plan send and records the source", async () => {
			const model = scripted([{ text: "ok" }]);
			const { store, deps } = setup({ model, keys: planKeys });
			await seed(store, "sw", history());
			const s = await AgentSession.open(deps, "sw", {});
			await s.send({ text: "next" }, hooks().h, signal());
			const sent = json(promptOf(model, 0));
			expect(sent).not.toContain("enc-old");
			expect(sent).not.toContain("rs_old");
			expect(sent).not.toContain("msg_old");
			const rec = await saved(store, "sw");
			expect(rec.openaiSource).toBe("chatgptPlan");
			expect(json(rec.messages)).not.toContain("enc-old");
		});

		it("keeps OpenAI reasoning when the source is unchanged", async () => {
			const model = scripted([{ text: "ok" }]);
			const { store, deps } = setup({ model, keys: planKeys });
			await seed(store, "same", history(), { openaiSource: "chatgptPlan" });
			const s = await AgentSession.open(deps, "same", {});
			await s.send({ text: "next" }, hooks().h, signal());
			expect(json(promptOf(model, 0))).toContain("enc-old");
		});

		it("drops plan reasoning when switching back to the API key", async () => {
			const model = scripted([{ text: "ok" }]);
			const { store, deps } = setup({ model, keys: apiKeys });
			await seed(store, "back", history(), { openaiSource: "chatgptPlan" });
			const s = await AgentSession.open(deps, "back", {});
			await s.send({ text: "next" }, hooks().h, signal());
			expect(json(promptOf(model, 0))).not.toContain("enc-old");
			expect((await saved(store, "back")).openaiSource).toBe("apiKey");
		});

		it("leaves the OpenAI source alone on a non-OpenAI send", async () => {
			const model = scripted([{ text: "ok" }]);
			const { store, deps } = setup({ model, keys: planKeys, modelId: "claude-sonnet-5" });
			await seed(store, "other", history(), { openaiSource: "apiKey" });
			const s = await AgentSession.open(deps, "other", {});
			await s.send({ text: "next" }, hooks().h, signal());
			expect((await saved(store, "other")).openaiSource).toBe("apiKey");
		});
	});
});
