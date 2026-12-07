import { streamText, type ModelMessage, type UserContent } from "ai";
import type { BackendToolCall, ContextStatus, ToolResult } from "../components/HydrateView/backendTypes";
import type { MCPToolSchemaWithMetadata } from "../mcp/MCPServerManager";
import { getModelDefaults, type TokenLimitOverrides, type TokenLimits } from "../modelLimits";
import { compactMessages, CompactionError } from "./context/compactor";
import { microcompact } from "./context/microcompact";
import { calculateContextStatus, estimateMessagesTokens } from "./context/tokens";
import { buildToolResultMessages, fillOrphanToolResults } from "./context/toolResults";
import { truncateHead } from "./context/truncateHead";
import { CONTRACT } from "./contract";
import { resolveContextLimits } from "./limits";
import { classifyProviderError, isAbortError } from "./llm/errors";
import { availableModels, ConfigError, getModel as defaultGetModel, isCustomModel, pickSummarizer, providerOf, providerOptionsFor, usesPlan, type ApiKeys } from "./llm/providers";
import { streamToText } from "./oneShot";
import { buildSystemPrompt } from "./prompts";
import { runStep, stripOpenaiState, type StepResult } from "./step";
import { newRecord, seedFromTurns, type ConversationRecord, type ConversationStore } from "./store";
import { buildToolSet, toBackendToolCall } from "./tools";

// Port of run_agent (vault:src/agent.py) plus the plugin↔server ping-pong in main.py,
// run as one local loop per user message.
const MAX_TURNS_PER_TASK = 50;
const MAX_CONSECUTIVE_COMPACT_FAILURES = 3;
const PTL_MARGIN_TOKENS = 10_000;

export interface SessionHooks {
	onTextDelta: (d: string) => void;
	onThinkingDelta: (d: string) => void;
	onStepComplete: (s: { text: string; thinking: string; hasToolCalls: boolean }) => Promise<void>;
	executeToolCalls: (calls: BackendToolCall[]) => Promise<ToolResult[]>;
	onContextStatus: (s: ContextStatus) => void;
	/** Synthetic messages: turn cap, config error, provider error. Not added to history. */
	onAgentMessage: (text: string) => Promise<void>;
}

export interface SessionDeps {
	store: ConversationStore;
	keys: () => ApiKeys;
	modelId: () => string;
	limitOverrides: (modelId: string) => TokenLimitOverrides | undefined;
	/** A model's own token limits, plan and model-list sizes included; absent means the built-in table. */
	modelDefaults?: (modelId: string) => TokenLimits | undefined;
	mcpTools: () => MCPToolSchemaWithMetadata[];
	/** False drops the image tools for that model; absent means every model sees images. */
	supportsImages?: (modelId: string) => boolean;
	getModel?: typeof defaultGetModel; // injectable for tests
}

export interface SessionInit {
	vaultInstructions?: string;
	memoryIndex?: string;
	legacyTurns?: { role: "user" | "agent"; content: string }[];
}

function abortError(): Error {
	const e = new Error("The operation was aborted");
	e.name = "AbortError";
	return e;
}

/** providerOf without the throw: an unsupported id surfaces later as a ConfigError reply. */
function isOpenaiModel(modelId: string): boolean {
	try {
		return providerOf(modelId) === "openai";
	} catch {
		return false;
	}
}

/**
 * One conversation. `send` runs model steps and tool batches until the model
 * stops calling tools, the turn cap is hit, or an error ends the turn.
 *
 * Callers must not open() a second session for an id while a send on another
 * session for that id is in flight: each session owns its record in memory and
 * the last save wins.
 */
export class AgentSession {
	private sending = false;
	/** Index into record.messages where messages not covered by record.lastUsage begin. */
	private usageIndex: number;

	private constructor(
		private readonly deps: SessionDeps,
		private record: ConversationRecord,
		readonly wasCorrupt: boolean,
	) {
		this.usageIndex = record.messages.length;
	}

	get id(): string {
		return this.record.id;
	}

	static async open(deps: SessionDeps, id: string | null, init: SessionInit): Promise<AgentSession> {
		const convoId = id ?? crypto.randomUUID();
		let record: ConversationRecord | null = null;
		let corrupt = false;
		if (id !== null) {
			const loaded = await deps.store.load(id);
			record = loaded.record;
			corrupt = loaded.corrupt;
		}
		if (!record) {
			const prompt = buildSystemPrompt(init.vaultInstructions, init.memoryIndex);
			const modelId = deps.modelId();
			record = init.legacyTurns
				? seedFromTurns(convoId, modelId, prompt, init.legacyTurns)
				: newRecord(convoId, modelId, prompt);
		}
		return new AgentSession(deps, record, corrupt);
	}

	async send(
		input: { text: string; images?: { data: string; mimeType: string }[] },
		hooks: SessionHooks,
		signal: AbortSignal,
	): Promise<void> {
		if (this.sending) throw new Error("A message is already in progress for this conversation");
		this.sending = true;
		try {
			await this.run(input, hooks, signal);
		} finally {
			this.sending = false;
		}
	}

	private async run(
		input: { text: string; images?: { data: string; mimeType: string }[] },
		hooks: SessionHooks,
		signal: AbortSignal,
	): Promise<void> {
		const deps = this.deps;
		const getModel = deps.getModel ?? defaultGetModel;
		const modelId = deps.modelId();
		const keys = deps.keys();
		const overrides = deps.limitOverrides(modelId);
		const { tools, mcpRouting } = buildToolSet(deps.mcpTools(), undefined, {
			images: deps.supportsImages?.(modelId) ?? true,
		});

		const userContent: UserContent = [
			{ type: "text", text: input.text },
			...(input.images ?? []).map((img) => ({ type: "image" as const, image: img.data, mediaType: img.mimeType })),
		];
		// OpenAI reasoning items belong to one OpenAI account: when the source
		// (API key or ChatGPT plan) changes, drop them from the history.
		let history = this.record.messages;
		let openaiSource = this.record.openaiSource;
		if (isOpenaiModel(modelId)) {
			const current = usesPlan(modelId, keys) ? "chatgptPlan" : "apiKey";
			if ((openaiSource ?? "apiKey") !== current) history = stripOpenaiState(history);
			openaiSource = current;
		}
		// Committed history: only what a completed step or tool batch produced.
		this.record = {
			...this.record,
			modelId,
			openaiSource,
			messages: [...fillOrphanToolResults(history, new Set()), { role: "user", content: userContent }],
			contextMeta: { ...this.record.contextMeta, turnCount: 0, compactFailures: 0 },
		};
		const persist = () => deps.store.save(this.record);
		const abort = async (): Promise<never> => {
			await persist();
			throw abortError();
		};
		const customContext = isCustomModel(modelId) && keys.custom ? keys.custom : undefined;
		// Logs the error class only; never message text, bodies, URLs, headers or chat content.
		const reportError = (e: unknown): string => {
			const info = classifyProviderError(e, customContext);
			const status = (e as { statusCode?: unknown } | null)?.statusCode;
			console.error("[Hydrate] agent error", {
				type: info.type,
				statusCode: typeof status === "number" ? status : undefined,
				name: e instanceof Error ? e.name : typeof e,
			});
			return info.userMessage;
		};
		const fail = async (message: string): Promise<void> => {
			await persist();
			await hooks.onAgentMessage(message);
		};

		const summarize = async (prompt: string, transcript: string, sig: AbortSignal): Promise<string> => {
			const id = pickSummarizer(modelId, availableModels(modelId, keys));
			const r = streamText({
				model: getModel(id, keys),
				system: prompt,
				prompt: transcript,
				// A custom model has no built-in limits: use the configured ones; a listed model uses its catalog size.
				maxOutputTokens: isCustomModel(id) ? resolveContextLimits(id, overrides).output : (deps.modelDefaults?.(id) ?? getModelDefaults(id)).output,
				abortSignal: sig,
				providerOptions: providerOptionsFor(id, { plan: usesPlan(id, keys) }),
				maxRetries: 2,
				onError: () => {},
			});
			return streamToText(r, sig);
		};

		for (;;) {
			if (signal.aborted) return abort();
			const limits = resolveContextLimits(modelId, overrides, deps.modelDefaults?.(modelId));
			const meta = this.record.contextMeta;

			// Context passes work on a copy, committed only when the step succeeds.
			let messages = this.record.messages;
			const last = this.record.lastUsage;
			let estimated = last
				? last.inputTokens + last.outputTokens + estimateMessagesTokens(messages.slice(this.usageIndex))
				: estimateMessagesTokens(messages);

			if (estimated >= limits.microcompact) {
				const mc = microcompact(messages);
				messages = mc.messages;
				estimated = Math.max(0, estimated - mc.clearedTokens);
			}
			if (estimated >= limits.autocompact && meta.compactFailures < MAX_CONSECUTIVE_COMPACT_FAILURES) {
				try {
					messages = await compactMessages(messages, summarize, signal);
					meta.compactFailures = 0;
					estimated = estimateMessagesTokens(messages);
				} catch (e) {
					if (isAbortError(e)) return abort();
					if (!(e instanceof CompactionError || e instanceof ConfigError)) throw e;
					meta.compactFailures++;
				}
			}

			let step: StepResult;
			try {
				const attempt = (msgs: ModelMessage[]) =>
					runStep({
						model: getModel(modelId, keys),
						modelId,
						plan: usesPlan(modelId, keys),
						messages: msgs,
						tools,
						maxOutputTokens: limits.output,
						signal,
						onTextDelta: hooks.onTextDelta,
						onThinkingDelta: hooks.onThinkingDelta,
					});
				try {
					step = await attempt(messages);
				} catch (e) {
					if (isAbortError(e) || e instanceof ConfigError) throw e;
					const info = classifyProviderError(e);
					if (info.type !== "prompt_too_long") throw e;
					const drop = info.tokenGap
						? info.tokenGap + PTL_MARGIN_TOKENS
						: Math.max(PTL_MARGIN_TOKENS, Math.floor(estimated / 3));
					const truncated = truncateHead(messages, drop);
					if (truncated.dropped <= 0) throw e;
					messages = truncated.messages;
					step = await attempt(messages);
				}
			} catch (e) {
				if (isAbortError(e) || signal.aborted) return abort();
				if (e instanceof ConfigError) return fail(`Configuration error: ${e.message}`);
				return fail(reportError(e));
			}

			messages = [...messages, ...step.responseMessages];
			const usage = step.usage ? { inputTokens: step.usage.inputTokens, outputTokens: step.usage.outputTokens } : null;
			this.record = { ...this.record, messages, lastUsage: usage };
			this.usageIndex = messages.length;
			await persist();
			const used = usage ? usage.inputTokens + usage.outputTokens : 0;
			hooks.onContextStatus(calculateContextStatus(used || estimateMessagesTokens(messages), limits));

			await hooks.onStepComplete({ text: step.text, thinking: step.thinking, hasToolCalls: step.toolCalls.length > 0 });
			if (step.toolCalls.length === 0) return;
			// Stop pressed during onStepComplete: run no tools. The step is committed;
			// the next send fills its calls with cancelled results.
			if (signal.aborted) return abort();

			// Invalid calls (unparsable args) arrive like any other; the dispatcher reports bad params.
			let results: ToolResult[];
			try {
				results = await hooks.executeToolCalls(step.toolCalls.map((c) => toBackendToolCall(c, mcpRouting)));
			} catch (e) {
				if (isAbortError(e) || signal.aborted) return abort();
				return fail(reportError(e));
			}
			const provided = new Set(
				results.filter((r) => r && typeof r.id === "string" && "result" in r).map((r) => r.id),
			);
			const withResults = fillOrphanToolResults(
				[...this.record.messages, ...buildToolResultMessages(results, step.toolCalls, modelId)],
				provided,
			);
			this.record = {
				...this.record,
				messages: withResults,
				contextMeta: { ...this.record.contextMeta, turnCount: this.record.contextMeta.turnCount + 1 },
			};
			await persist();
			if (signal.aborted) throw abortError();

			if (this.record.contextMeta.turnCount > MAX_TURNS_PER_TASK) {
				await hooks.onAgentMessage(CONTRACT.notices.turnCap);
				return;
			}
		}
	}
}
