/**
 * Live provider smoke test for the local agent loop (dev only, never bundled).
 *
 * Run (from the plugin repo root; keys come from the environment only):
 *
 *   npx esbuild scripts/live-smoke.ts --bundle --platform=node --outfile=/tmp/hydrate-live-smoke.cjs && node /tmp/hydrate-live-smoke.cjs
 *
 * Env: OPENAI_API_KEY, ANTHROPIC_API_KEY, GOOGLE_API_KEY. A provider whose key is unset is skipped.
 * Keys are never printed. Exit code 1 if any run provider fails a check.
 *
 * ChatGPT plan run (signs in through the system browser; the session stays in memory only):
 *
 *   node /tmp/hydrate-live-smoke.cjs --chatgpt
 *
 * With --chatgpt only the plan run happens: it uses the first model the plan lists and the same checks.
 * Tokens are never printed.
 *
 * Env for --chatgpt: CHATGPT_CLIENT_ID (an issued oaiapp_… id) and CHATGPT_HOST_ID reuse an earlier
 * registration. Without them, each run registers a new "Hydrate" app in ChatGPT's connected apps.
 * The run prints the issued client id and host id (they are not secrets) so you can set them next time.
 *
 * Custom provider run (any OpenAI-compatible server: Ollama, LM Studio, OpenRouter, ...):
 *
 *   node /tmp/hydrate-live-smoke.cjs --custom http://localhost:11434/v1 llama3.1 [--images]
 *
 * With --custom only that run happens, with the same checks. Without --images the image tools are
 * dropped and the prompt skips the image step. Env: CUSTOM_API_KEY (optional; empty for local servers).
 *
 * Model list check (reads each provider's live model list):
 *
 *   node /tmp/hydrate-live-smoke.cjs --lists
 *
 * Prints provider, count, and the first 5 ids with contextWindow/maxOutput when present, for each of
 * OPENAI_API_KEY, ANTHROPIC_API_KEY, GOOGLE_API_KEY (or GEMINI_API_KEY) that is set. Keys are never printed.
 */
import "./nodeWindowShim";
import { execFile } from "node:child_process";
import type { LanguageModel } from "ai";
import { AgentSession, type SessionHooks } from "../src/agent/session";
import { ConversationStore, type ConversationFiles } from "../src/agent/store";
import { classifyProviderError } from "../src/agent/llm/errors";
import { getModel as defaultGetModel, customModelId, normalizeBaseUrl, type ApiKeys } from "../src/agent/llm/providers";
import { TokenKeeper, newHostId, type ChatgptSession } from "../src/agent/llm/chatgptAuth";
import { signInWithChatgpt } from "../src/agent/llm/chatgptSignIn";
import { fetchPlanModels } from "../src/agent/llm/planModels";
import { fetchModelList } from "../src/agent/llm/modelLists";
import type { BackendToolCall, ToolResult } from "../src/components/HydrateView/backendTypes";

const TARGETS = [
	{ provider: "openai", env: "OPENAI_API_KEY", modelId: "gpt-6-luna" },
	{ provider: "anthropic", env: "ANTHROPIC_API_KEY", modelId: "claude-sonnet-5" },
	{ provider: "google", env: "GOOGLE_API_KEY", modelId: "gemini-3.8-flash" },
] as const;

const PROMPT = "Read notes/a.md, then look at img.png, then summarise both.";
const PROMPT_NO_IMAGE = "Read notes/a.md, then summarise it.";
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

interface RunTarget {
	provider: (typeof TARGETS)[number]["provider"] | "custom";
	modelId: string;
	/** False drops the image tools and the image step from the prompt. Default true. */
	images?: boolean;
}

async function runProvider(t: RunTarget, keys: ApiKeys, redact: (s: string) => string): Promise<boolean> {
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
			supportsImages: () => t.images ?? true,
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
		await session.send({ text: t.images === false ? PROMPT_NO_IMAGE : PROMPT }, hooks, signal);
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
		["no provider error", thrown === null && firstSendMessages === 0, thrown ? `send threw: ${redact(classifyProviderError(thrown).userMessage)}` : `${firstSendMessages} agent message(s)`],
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
		for (const m of agentMessages) console.log(`      agent message: ${redact(m)}`);
	}
	return ok;
}

function openBrowser(url: string): void {
	if (process.platform === "darwin") {
		execFile("open", [url], () => {});
	} else {
		console.log(`Open this URL in your browser:\n${url}`);
	}
}

async function runChatgpt(): Promise<boolean> {
	let session: ChatgptSession | null = null;
	console.log("Signing in with ChatGPT. Finish in the browser (5 minute limit).");
	const saved = {
		clientId: process.env.CHATGPT_CLIENT_ID || null,
		hostId: process.env.CHATGPT_HOST_ID || newHostId(),
	};
	session = await signInWithChatgpt({ fetchImpl: fetch, openBrowser, saved }, AbortSignal.timeout(5 * 60_000));
	console.log(`CHATGPT_CLIENT_ID=${session.clientId} CHATGPT_HOST_ID=${session.hostId}`);
	const keeper = new TokenKeeper(
		fetch,
		() => session,
		async (s) => {
			session = s;
		},
	);
	const models = await fetchPlanModels(keeper, fetch);
	const first = models[0];
	if (!first) {
		console.log("FAIL  the plan lists no models");
		return false;
	}
	const keys: ApiKeys = { openai: "", anthropic: "", google: "", openaiPlan: keeper, openaiPlanModels: models.map((m) => m.slug) };
	const redact = (s: string): string => {
		let out = s;
		for (const secret of [session?.accessToken, session?.refreshToken, session?.idToken]) {
			if (secret) out = out.split(secret).join("***");
		}
		return out;
	};
	return runProvider({ provider: "openai", modelId: first.slug }, keys, redact);
}

async function runCustom(baseUrl: string, model: string, images: boolean): Promise<boolean> {
	const apiKey = process.env.CUSTOM_API_KEY ?? "";
	const keys: ApiKeys = {
		openai: "",
		anthropic: "",
		google: "",
		custom: { baseUrl: normalizeBaseUrl(baseUrl), apiKey, model },
	};
	const redact = (s: string): string => (apiKey ? s.split(apiKey).join("***") : s);
	return runProvider({ provider: "custom", modelId: customModelId(model), images }, keys, redact);
}

async function runLists(): Promise<boolean> {
	const sources = [
		{ provider: "openai", key: process.env.OPENAI_API_KEY },
		{ provider: "anthropic", key: process.env.ANTHROPIC_API_KEY },
		{ provider: "google", key: process.env.GOOGLE_API_KEY || process.env.GEMINI_API_KEY },
	] as const;
	let ok = true;
	let any = false;
	for (const { provider, key } of sources) {
		if (!key) continue;
		any = true;
		try {
			const models = await fetchModelList(provider, key, fetch);
			console.log(`\n== ${provider} ==\n${models.length} models`);
			for (const m of models.slice(0, 5)) {
				const extra = [m.contextWindow ? `contextWindow=${m.contextWindow}` : "", m.maxOutput ? `maxOutput=${m.maxOutput}` : ""]
					.filter(Boolean)
					.join(" ");
				console.log(`  ${m.id}${extra ? `  ${extra}` : ""}`);
			}
		} catch (e) {
			ok = false;
			console.log(`FAIL  ${provider}: ${String(e instanceof Error ? e.message : e).split(key).join("***")}`);
		}
	}
	if (!any) console.log("No keys set (OPENAI_API_KEY, ANTHROPIC_API_KEY, GOOGLE_API_KEY or GEMINI_API_KEY); nothing to list.");
	return ok;
}

async function main(): Promise<void> {
	let failed = false;
	const args = process.argv.slice(2);
	if (args.includes("--lists")) {
		process.exit((await runLists()) ? 0 : 1);
	}
	const ci = args.indexOf("--custom");
	if (ci !== -1) {
		const [baseUrl, model] = [args[ci + 1], args[ci + 2]];
		if (!baseUrl || !model || baseUrl.startsWith("--") || model.startsWith("--")) {
			console.log("Usage: --custom <baseUrl> <model> [--images]");
			process.exit(1);
		}
		try {
			failed = !(await runCustom(baseUrl, model, args.includes("--images")));
		} catch (e) {
			failed = true;
			console.log(`FAIL  custom: ${e instanceof Error ? e.message : "unknown error"}`);
		}
		process.exit(failed ? 1 : 0);
	}
	if (process.argv.includes("--chatgpt")) {
		try {
			failed = !(await runChatgpt());
		} catch (e) {
			failed = true;
			console.log(`FAIL  chatgpt: ${e instanceof Error ? e.message : "unknown error"}`);
		}
		process.exit(failed ? 1 : 0);
	}
	for (const t of TARGETS) {
		const key = process.env[t.env];
		if (!key) {
			console.log(`\n== ${t.provider} (${t.modelId}) ==\nskipped (${t.env} not set)`);
			continue;
		}
		try {
			const keys: ApiKeys = { openai: "", anthropic: "", google: "" };
			keys[t.provider] = key;
			if (!(await runProvider(t, keys, (s) => s.split(key).join("***")))) failed = true;
		} catch (e) {
			failed = true;
			console.log(`FAIL  ${t.provider}: ${String(e instanceof Error ? e.message : e).split(key).join("***")}`);
		}
	}
	process.exit(failed ? 1 : 0);
}

void main();
