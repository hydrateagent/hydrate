/**
 * Live provider smoke test for the local agent loop (dev only, never bundled).
 *
 * Run (from the plugin repo root; keys come from the environment only):
 *
 *   npx esbuild scripts/live-smoke.ts --bundle --platform=node --outfile=/tmp/hydrate-live-smoke.cjs && node /tmp/hydrate-live-smoke.cjs
 *
 * Env: OPENAI_API_KEY, ANTHROPIC_API_KEY, GOOGLE_API_KEY. A provider whose key is unset is skipped.
 * Keys are never printed. Exit code 1 if any run provider fails a check.
 */
import type { LanguageModel } from "ai";
import { AgentSession, type SessionHooks } from "../src/agent/session";
import { ConversationStore, type ConversationFiles } from "../src/agent/store";
import { classifyProviderError } from "../src/agent/llm/errors";
import { getModel as defaultGetModel, type ApiKeys } from "../src/agent/llm/providers";
import type { BackendToolCall, ToolResult } from "../src/components/HydrateView/backendTypes";

const TARGETS = [
	{ provider: "openai", env: "OPENAI_API_KEY", modelId: "gpt-6-luna" },
	{ provider: "anthropic", env: "ANTHROPIC_API_KEY", modelId: "claude-sonnet-5" },
	{ provider: "google", env: "GOOGLE_API_KEY", modelId: "gemini-3.8-flash" },
] as const;

const PROMPT = "Read notes/a.md, then look at img.png, then summarise both.";
const FOLLOW_UP = "In one sentence, which of the two did you find more interesting?";
// 1x1 red PNG.
const PNG_B64 =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";
const NOTE_TEXT = ("The quick brown fox jumps over the lazy dog. ").repeat(70).slice(0, 3000);

class MemFiles implements ConversationFiles {
	files = new Map<string, string>();
	async read(p: string) {
		return this.files.get(p) ?? null;
	}
	async write(p: string, d: string) {
		this.files.set(p, d);
	}
	async rename(from: string, to: string) {
		const d = this.files.get(from);
		if (d === undefined) throw new Error("ENOENT");
		this.files.delete(from);
		this.files.set(to, d);
	}
	async remove(p: string) {
		this.files.delete(p);
	}
	async mkdir() {}
}

interface CallRecord {
	cacheRead: number;
	inputTotal: number;
}

/** Wraps doStream to record per-call usage from the stream's finish part. */
function instrument(model: LanguageModel, calls: CallRecord[]): LanguageModel {
	if (typeof model === "string") return model;
	return new Proxy(model, {
		get(target, prop) {
			if (prop !== "doStream") {
				const v = Reflect.get(target, prop, target);
				return typeof v === "function" ? v.bind(target) : v;
			}
			return async (options: unknown) => {
				const res = await (target as unknown as { doStream: (o: unknown) => Promise<{ stream: ReadableStream<unknown> }> }).doStream(options);
				const rec: CallRecord = { cacheRead: 0, inputTotal: 0 };
				calls.push(rec);
				const stream = res.stream.pipeThrough(
					new TransformStream<unknown, unknown>({
						transform(part, controller) {
							const p = part as { type?: string; usage?: { inputTokens?: unknown } };
							if (p.type === "finish" && p.usage) {
								const it = p.usage.inputTokens as { total?: number; cacheRead?: number } | number | undefined;
								if (typeof it === "object" && it) {
									rec.cacheRead = it.cacheRead ?? 0;
									rec.inputTotal = it.total ?? 0;
								} else if (typeof it === "number") {
									rec.inputTotal = it;
								}
							}
							controller.enqueue(part);
						},
					}),
				);
				return { ...res, stream };
			};
		},
	});
}

function toolResults(calls: BackendToolCall[]): ToolResult[] {
	return calls.map((c) => {
		if (c.tool === "readFile") return { id: c.id, result: NOTE_TEXT };
		if (c.tool === "readImage")
			return { id: c.id, result: { type: "image", mime_type: "image/png", data: PNG_B64, source: "img.png" } };
		return { id: c.id, result: `Error: tool ${c.tool} is not available in the smoke test` };
	});
}

async function runProvider(t: (typeof TARGETS)[number], key: string): Promise<boolean> {
	const keys: ApiKeys = { openai: "", anthropic: "", google: "" };
	keys[t.provider] = key;
	const calls: CallRecord[] = [];
	const agentMessages: string[] = [];
	let thinkingChars = 0;
	const toolsCalled: string[] = [];

	const store = new ConversationStore(new MemFiles(), "smoke/conversations");
	const session = await AgentSession.open(
		{
			store,
			keys: () => keys,
			modelId: () => t.modelId,
			limitOverrides: () => undefined,
			mcpTools: () => [],
			getModel: (id, k) => instrument(defaultGetModel(id, k), calls),
		},
		null,
		{},
	);
	const hooks: SessionHooks = {
		onTextDelta: () => {},
		onThinkingDelta: (d) => {
			thinkingChars += d.length;
		},
		onStepComplete: async () => {},
		executeToolCalls: async (cs) => {
			toolsCalled.push(...cs.map((c) => c.tool));
			return toolResults(cs);
		},
		onContextStatus: () => {},
		onAgentMessage: async (m) => {
			agentMessages.push(m);
		},
	};

	const signal = AbortSignal.timeout(180_000);
	let thrown: unknown = null;
	try {
		await session.send({ text: PROMPT }, hooks, signal);
	} catch (e) {
		thrown = e;
	}
	const firstSendCalls = calls.length;
	const firstSendMessages = agentMessages.length;

	let secondOk = false;
	try {
		await session.send({ text: FOLLOW_UP }, hooks, signal);
		secondOk = calls.length > firstSendCalls && agentMessages.length === firstSendMessages;
	} catch {
		secondOk = false;
	}

	const checks: [string, boolean, string?][] = [
		[">= 2 model calls", firstSendCalls >= 2, `${firstSendCalls} calls, tools: ${toolsCalled.join(",") || "none"}`],
		["no provider error", thrown === null && firstSendMessages === 0, thrown ? `send threw: ${classifyProviderError(thrown).userMessage.split(key).join("***")}` : `${firstSendMessages} agent message(s)`],
		["second send succeeds", secondOk],
	];
	if (t.provider === "google") checks.push(["thinking deltas seen", thinkingChars > 0, `${thinkingChars} chars`]);
	if (t.provider === "anthropic") {
		const second = calls[1];
		checks.push(["cacheReadTokens > 0 on step 2", !!second && second.cacheRead > 0, `step 2 cacheRead=${second?.cacheRead ?? "n/a"}`]);
	}

	console.log(`\n== ${t.provider} (${t.modelId}) ==`);
	let ok = true;
	for (const [name, pass, note] of checks) {
		ok &&= pass;
		console.log(`${pass ? "PASS" : "FAIL"}  ${name}${note ? `  [${note}]` : ""}`);
	}
	if (!ok && agentMessages.length) {
		// Provider error text is safe to print; it never contains the key.
		for (const m of agentMessages) console.log(`      agent message: ${m.split(key).join("***")}`);
	}
	return ok;
}

async function main(): Promise<void> {
	let failed = false;
	for (const t of TARGETS) {
		const key = process.env[t.env];
		if (!key) {
			console.log(`\n== ${t.provider} (${t.modelId}) ==\nskipped (${t.env} not set)`);
			continue;
		}
		try {
			if (!(await runProvider(t, key))) failed = true;
		} catch (e) {
			failed = true;
			console.log(`FAIL  ${t.provider}: ${String(e instanceof Error ? e.message : e).split(key).join("***")}`);
		}
	}
	process.exit(failed ? 1 : 0);
}

void main();
