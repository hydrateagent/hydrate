// @vitest-environment node
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it, vi } from "vitest";
import { CONTRACT } from "../contract";
import { runStep } from "../step";
import { ChatgptAuthError, type TokenKeeper } from "./chatgptAuth";
import { createPlanFetch } from "./planFetch";
import { ConfigError, getModel, providerOptionsFor } from "./providers";

function keeper(tokens = ["tok1", "tok2"]) {
	let n = 0;
	return {
		accessToken: vi.fn(async () => tokens[0]),
		forceRefresh: vi.fn(async () => tokens[Math.min(++n, tokens.length - 1)]),
		signOut: vi.fn(async () => undefined),
	} as unknown as TokenKeeper & {
		accessToken: ReturnType<typeof vi.fn>;
		forceRefresh: ReturnType<typeof vi.fn>;
		signOut: ReturnType<typeof vi.fn>;
	};
}

function baseFetch(responses: Response[]) {
	return vi.fn(async (_i: RequestInfo | URL, _init?: RequestInit) => responses.shift() ?? new Response("", { status: 500 }));
}
const auth = (init: RequestInit | undefined) => new Headers(init?.headers).get("authorization");
const URL_RESP = "https://api.openai.com/v1/responses";

describe("createPlanFetch", () => {
	it("replaces the placeholder Authorization with the plan token", async () => {
		const base = baseFetch([new Response("{}")]);
		const f = createPlanFetch(keeper(), base as never);
		await f(URL_RESP, { method: "POST", headers: { Authorization: "Bearer chatgpt-plan", AUTHORIZATION: "x" }, body: "{}" });
		expect(auth(base.mock.calls[0][1])).toBe("Bearer tok1");
	});

	it("strips forbidden fields and forces store/stream on /responses", async () => {
		const base = baseFetch([new Response("{}")]);
		const f = createPlanFetch(keeper(), base as never);
		const body = {
			model: "gpt-6-sol",
			input: [],
			max_output_tokens: 5,
			temperature: 1,
			top_p: 1,
			user: "u",
			previous_response_id: "r",
			metadata: {},
			truncation: "auto",
			store: true,
			stream: false,
			include: ["reasoning.encrypted_content"],
		};
		await f(URL_RESP, { method: "POST", body: JSON.stringify(body) });
		const sent = JSON.parse(base.mock.calls[0][1]?.body as string) as Record<string, unknown>;
		expect(sent).toEqual({ model: "gpt-6-sol", input: [], store: false, stream: true, include: ["reasoning.encrypted_content"] });
	});

	it("passes other paths through unchanged", async () => {
		const base = baseFetch([new Response("{}")]);
		const f = createPlanFetch(keeper(), base as never);
		const body = JSON.stringify({ temperature: 1 });
		await f("https://api.openai.com/v1/models", { method: "POST", body });
		expect(base.mock.calls[0][1]?.body).toBe(body);
	});

	it("refreshes once on 401 and retries once", async () => {
		const k = keeper();
		const base = baseFetch([new Response("no", { status: 401 }), new Response("ok")]);
		const res = await createPlanFetch(k, base as never)(URL_RESP, { method: "POST", body: "{}" });
		expect(await res.text()).toBe("ok");
		expect(k.forceRefresh).toHaveBeenCalledTimes(1);
		expect(k.forceRefresh).toHaveBeenCalledWith("tok1");
		expect(auth(base.mock.calls[1][1])).toBe("Bearer tok2");
	});

	it("returns a second 401 as is", async () => {
		const k = keeper();
		const base = baseFetch([new Response("a", { status: 401 }), new Response("b", { status: 401 })]);
		const res = await createPlanFetch(k, base as never)(URL_RESP, { method: "POST", body: "{}" });
		expect(res.status).toBe(401);
		expect(base).toHaveBeenCalledTimes(2);
		expect(k.forceRefresh).toHaveBeenCalledTimes(1);
	});

	it("signs out when the retried request is a 401 invalid-user", async () => {
		const k = keeper();
		const body = JSON.stringify({ error: { code: "subscription_sharing_invalid_user", message: "x" } });
		const base = baseFetch([new Response("a", { status: 401 }), new Response(body, { status: 401 })]);
		const res = await createPlanFetch(k, base as never)(URL_RESP, { method: "POST", body: "{}" });
		expect(res.status).toBe(401);
		expect(await res.text()).toBe(body);
		expect(k.signOut).toHaveBeenCalledTimes(1);
	});

	it("does not sign out on a second 401 with another body", async () => {
		const k = keeper();
		const base = baseFetch([new Response("a", { status: 401 }), new Response("b", { status: 401 })]);
		await createPlanFetch(k, base as never)(URL_RESP, { method: "POST", body: "{}" });
		expect(k.signOut).not.toHaveBeenCalled();
	});

	it("propagates ChatgptAuthError from the keeper", async () => {
		const k = keeper();
		k.forceRefresh.mockRejectedValue(new ChatgptAuthError("invalid_grant", "x", true));
		const base = baseFetch([new Response("no", { status: 401 })]);
		await expect(createPlanFetch(k, base as never)(URL_RESP, { method: "POST", body: "{}" })).rejects.toBeInstanceOf(ChatgptAuthError);
	});

	it("rejects other hosts and plain http without a request", async () => {
		const base = baseFetch([]);
		const f = createPlanFetch(keeper(), base as never);
		await expect(f("https://evil.example/v1/responses", { body: "{}" })).rejects.toThrow();
		await expect(f("http://api.openai.com/v1/responses", { body: "{}" })).rejects.toThrow();
		await expect(f("https://api.openai.com.evil.example/v1/responses")).rejects.toThrow();
		expect(base).not.toHaveBeenCalled();
	});

	it("maps a plan-limit 429 to 400 with the same body", async () => {
		const body = '{"error":{"code":"subscription_sharing_usage_limit_exceeded"}}';
		const base = baseFetch([new Response(body, { status: 429, headers: { "x-a": "1" } })]);
		const res = await createPlanFetch(keeper(), base as never)(URL_RESP, { method: "POST", body: "{}" });
		expect(res.status).toBe(400);
		expect(res.headers.get("x-a")).toBe("1");
		expect(await res.text()).toBe(body);
	});

	it("leaves other 429s alone", async () => {
		const base = baseFetch([new Response("slow down", { status: 429 })]);
		const res = await createPlanFetch(keeper(), base as never)(URL_RESP, { method: "POST", body: "{}" });
		expect(res.status).toBe(429);
		expect(await res.text()).toBe("slow down");
	});
});

describe("getModel with plan", () => {
	it("never reads keys.openai and caches per keeper", () => {
		const k = keeper();
		const keys = {
			get openai(): string {
				throw new Error("read openai key");
			},
			anthropic: "",
			google: "",
			openaiPlan: k,
		};
		const m = getModel("gpt-6-sol", keys) as { modelId: string; provider: string };
		expect(m.modelId).toBe("gpt-6-sol");
		expect(m.provider).toContain("openai");
		expect(getModel("gpt-6-sol", keys)).toBeDefined();
	});
	it("still throws ConfigError without plan or key", () => {
		const keys = { openai: "", anthropic: "", google: "" };
		expect(() => getModel("gpt-6-sol", keys)).toThrow(ConfigError);
		expect(() => getModel("gpt-6-sol", keys)).toThrow(CONTRACT.configErrors.openai);
	});
	it("does not use the plan for other providers", () => {
		const keys = { openai: "", anthropic: "", google: "", openaiPlan: keeper() };
		expect(() => getModel("claude-sonnet-5", keys)).toThrow(ConfigError);
	});
});

describe("providerOptionsFor plan", () => {
	it("adds developer system mode only on the plan", () => {
		expect(providerOptionsFor("gpt-6-sol", { plan: true }).openai).toMatchObject({ systemMessageMode: "developer", store: false });
		expect(providerOptionsFor("gpt-6-sol").openai).not.toHaveProperty("systemMessageMode");
	});
});

describe("runStep with plan options", () => {
	it("passes systemMessageMode developer to the model", async () => {
		const model = new MockLanguageModelV4({
			doStream: async () => ({
				stream: new ReadableStream({
					start(c) {
						c.enqueue({ type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage: { inputTokens: { total: 1 }, outputTokens: { total: 1 } } });
						c.close();
					},
				}),
			}),
		} as never);
		await runStep({
			model,
			modelId: "gpt-6-sol",
			plan: true,
			messages: [{ role: "user", content: "hi" }],
			tools: {},
			maxOutputTokens: 100,
			signal: new AbortController().signal,
		}).catch(() => undefined);
		expect(model.doStreamCalls[0].providerOptions?.openai).toMatchObject({ systemMessageMode: "developer" });
	});
});

describe("wire format with the OpenAI provider", () => {
	it("sends a developer item and no system item", async () => {
		const { createOpenAI } = await import("@ai-sdk/openai");
		const { streamText } = await import("ai");
		const base = baseFetch([new Response("", { status: 500 })]);
		const openai = createOpenAI({ apiKey: "chatgpt-plan", fetch: createPlanFetch(keeper(), base as never) });
		const r = streamText({
			model: openai("gpt-6-sol"),
			system: "be brief",
			prompt: "hi",
			maxOutputTokens: 50,
			temperature: 0.5,
			providerOptions: providerOptionsFor("gpt-6-sol", { plan: true }),
			maxRetries: 0,
			onError: () => {},
		});
		await r.consumeStream({ onError: () => {} });
		const sent = JSON.parse(base.mock.calls[0][1]?.body as string) as Record<string, unknown>;
		const roles = (sent.input as { role?: string }[]).map((i) => i.role);
		expect(roles).toContain("developer");
		expect(roles).not.toContain("system");
		expect(sent.max_output_tokens).toBeUndefined();
		expect(sent.temperature).toBeUndefined();
		expect(sent.store).toBe(false);
		expect(sent.stream).toBe(true);
	});
});

describe("plan fetch hardening", () => {
	it("throws for a non-string /responses body without sending", async () => {
		const base = baseFetch([new Response("{}")]);
		const f = createPlanFetch(keeper(), base as never);
		await expect(f(URL_RESP, { method: "POST", body: new Uint8Array([1]) })).rejects.toThrow();
		await expect(f(new Request(URL_RESP, { method: "POST", body: "{}" }))).rejects.toThrow();
		expect(base).not.toHaveBeenCalled();
	});

	it("cancels the 401 body before refreshing", async () => {
		const cancel = vi.fn(async () => undefined);
		const first = new Response("no", { status: 401 });
		Object.defineProperty(first, "body", { value: { cancel } });
		const base = baseFetch([first, new Response("ok")]);
		await createPlanFetch(keeper(), base as never)(URL_RESP, { method: "POST", body: "{}" });
		expect(cancel).toHaveBeenCalledTimes(1);
	});

	it("runStep with a system message sends developer, not system", async () => {
		const { createOpenAI } = await import("@ai-sdk/openai");
		const base = baseFetch([new Response("{}", { status: 400 })]);
		const model = createOpenAI({ apiKey: "chatgpt-plan", fetch: createPlanFetch(keeper(), base as never) })("gpt-6-sol");
		await runStep({
			model,
			modelId: "gpt-6-sol",
			plan: true,
			messages: [
				{ role: "system", content: "be brief" },
				{ role: "user", content: "hi" },
			],
			tools: {},
			maxOutputTokens: 50,
			signal: new AbortController().signal,
		}).catch(() => undefined);
		const sent = JSON.parse(base.mock.calls[0][1]?.body as string) as { input: { role?: string }[] };
		const roles = sent.input.map((i) => i.role);
		expect(roles).toContain("developer");
		expect(roles).not.toContain("system");
	});
});
