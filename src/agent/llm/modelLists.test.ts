import { describe, expect, it, vi } from "vitest";
import anthropicFixture from "./__fixtures__/models-anthropic.json";
import googleFixture from "./__fixtures__/models-google.json";
import openaiFixture from "./__fixtures__/models-openai.json";
import { fetchCustomModelList, fetchModelList, parseAnthropicModels, parseGoogleModels, parseOpenaiModels } from "./modelLists";

const ids = (l: { id: string }[]) => l.map((m) => m.id);

describe("parseOpenaiModels", () => {
	const out = parseOpenaiModels(openaiFixture);
	it("keeps chat models, id as displayName", () => {
		expect(ids(out)).toContain("gpt-6-luna");
		expect(ids(out)).toContain("gpt-6.2-sol");
		expect(ids(out)).toContain("gpt-5.5-pro");
		expect(out.find((m) => m.id === "gpt-6-luna")?.displayName).toBe("gpt-6-luna");
	});
	it("drops non-chat, healthcare, translate, whisper and dated ids", () => {
		for (const id of ids(out)) {
			expect(id).toMatch(/^gpt-/);
			expect(id).not.toMatch(/audio|realtime|tts|transcribe|search|image|instruct|embedding|healthcare|translate|whisper/);
			expect(id).not.toMatch(/-\d{4}-\d{2}-\d{2}$/);
		}
		expect(ids(out)).not.toContain("gpt-5.5-2026-04-23");
	});
	it("drops inline examples", () => {
		const j = {
			data: ["gpt-6-audio-preview", "gpt-6-sol-2026-09-01", "gpt-6-search-preview", "gpt-6-instruct", "o3", "gpt-6-ok"].map(
				(id) => ({ id, created: 1 }),
			),
		};
		expect(ids(parseOpenaiModels(j))).toEqual(["gpt-6-ok"]);
	});
	it("orders newest created first", () => {
		const j = {
			data: [
				{ id: "gpt-6-a", created: 1 },
				{ id: "gpt-6-b", created: 3 },
				{ id: "gpt-6-c", created: 2 },
			],
		};
		expect(ids(parseOpenaiModels(j))).toEqual(["gpt-6-b", "gpt-6-c", "gpt-6-a"]);
	});
	it("keeps only gpt-5 and newer", () => {
		for (const id of ["gpt-4o", "gpt-4.1", "gpt-4.1-mini", "gpt-4-turbo", "gpt-4", "gpt-3.5-turbo"]) {
			expect(ids(out)).not.toContain(id);
		}
		expect(ids(out)).toContain("gpt-5");
		const j = { data: ["gpt-5", "gpt-5.4-mini", "gpt-6", "gpt-7.1", "gpt-10", "gpt-4o", "gpt-x"].map((id) => ({ id, created: 1 })) };
		expect(ids(parseOpenaiModels(j))).toEqual(["gpt-5", "gpt-5.4-mini", "gpt-6", "gpt-7.1", "gpt-10"]);
	});
	it("drops live (voice) ids", () => {
		expect(ids(out)).not.toContain("gpt-live-2");
		expect(ids(out)).not.toContain("gpt-live-2-mini");
		expect(ids(parseOpenaiModels({ data: [{ id: "gpt-6-live", created: 1 }] }))).toEqual([]);
	});
});

describe("parseAnthropicModels", () => {
	const { models, nextAfter } = parseAnthropicModels(anthropicFixture);
	it("maps fields", () => {
		expect(models[0]).toEqual({
			id: "claude-opus-5-5",
			displayName: "Claude Opus 5.5",
			contextWindow: 1000000,
			maxOutput: 32000,
		});
	});
	it("treats 0 sizes as undefined and drops retired", () => {
		const haiku = models.find((m) => m.id === "claude-haiku-4-5");
		expect(haiku?.contextWindow).toBeUndefined();
		expect(haiku?.maxOutput).toBeUndefined();
		expect(ids(models)).not.toContain("claude-3-opus-20240229");
		expect(nextAfter).toBeNull();
	});
	it("returns last_id when has_more", () => {
		const r = parseAnthropicModels({ data: [], has_more: true, last_id: "x" });
		expect(r.nextAfter).toBe("x");
	});
	it("orders by created_at newest first", () => {
		const r = parseAnthropicModels({
			data: [
				{ id: "claude-old", created_at: "2024-01-01T00:00:00Z" },
				{ id: "claude-new", created_at: "2026-01-01T00:00:00Z" },
			],
		});
		expect(ids(r.models)).toEqual(["claude-new", "claude-old"]);
	});
});

describe("parseGoogleModels", () => {
	const { models, nextPageToken } = parseGoogleModels(googleFixture);
	it("strips models/ and keeps sizes", () => {
		const m = models.find((x) => x.id === "gemini-3.8-flash");
		expect(m?.displayName).toBeTruthy();
		expect(m?.contextWindow).toBeGreaterThan(0);
		expect(m?.maxOutput).toBeGreaterThan(0);
		expect(nextPageToken).toBeNull();
	});
	it("keeps pro and customtools variants", () => {
		expect(ids(models)).toContain("gemini-3.1-pro-preview");
		expect(ids(models)).toContain("gemini-3.1-pro-preview-customtools");
	});
	it("drops tts, image, transcribe, embedding, live, and non-generateContent", () => {
		for (const id of ids(models)) {
			expect(id).toMatch(/^gemini-/);
			expect(id).not.toMatch(/embedding|image|tts|live|audio|transcribe/);
		}
	});
	it("drops nano-banana, robotics and computer-use ids", () => {
		for (const id of [
			"gemini-3.8-flash-nano-banana-preview",
			"gemini-robotics-er-1.5-preview",
			"gemini-2.5-computer-use-preview-10-2025",
		]) {
			expect(ids(models)).not.toContain(id);
		}
	});
	it("orders newest version first, ties in server order, unversioned aliases last", () => {
		const list = ids(models);
		const at = (id: string) => list.indexOf(id);
		expect(list[0]).toBe("gemini-4-pro-preview");
		expect(at("gemini-3.8-flash")).toBeLessThan(at("gemini-3.7-flash"));
		expect(at("gemini-3.5-flash")).toBeLessThan(at("gemini-3.1-pro-preview"));
		expect(at("gemini-3.1-pro-preview")).toBeLessThan(at("gemini-3.1-pro-preview-customtools"));
		expect(at("gemini-3.1-flash-lite")).toBeLessThan(at("gemini-3-flash-preview"));
		expect(at("gemini-3-flash-preview")).toBeLessThan(at("gemini-2.5-flash"));
		expect(list.at(-1)).toBe("gemini-flash-latest");
		const gc = ["generateContent"];
		const r = parseGoogleModels({
			models: ["gemini-2.5-pro", "gemini-pro-latest", "gemini-3.10-flash", "gemini-3.9-flash", "gemini-4-flash"].map((n) => ({
				name: `models/${n}`,
				supportedGenerationMethods: gc,
			})),
		});
		expect(ids(r.models)).toEqual(["gemini-4-flash", "gemini-3.10-flash", "gemini-3.9-flash", "gemini-2.5-pro", "gemini-pro-latest"]);
	});
	it("drops inline examples and returns the token", () => {
		const gc = ["generateContent"];
		const r = parseGoogleModels({
			models: [
				{ name: "models/text-embedding-004", supportedGenerationMethods: gc },
				{ name: "models/gemini-2.0-flash-live-001", supportedGenerationMethods: gc },
				{ name: "models/imagen-4", supportedGenerationMethods: gc },
				{ name: "models/gemini-x", supportedGenerationMethods: ["countTokens"] },
				{ name: "models/gemini-ok", supportedGenerationMethods: gc },
			],
			nextPageToken: "tok",
		});
		expect(ids(r.models)).toEqual(["gemini-ok"]);
		expect(r.models[0].displayName).toBe("gemini-ok");
		expect(r.nextPageToken).toBe("tok");
	});
});

describe("parsers on junk", () => {
	it("return empty", () => {
		for (const j of [null, {}, { data: [1, null, "x", {}] }, { models: [1, null, {}] }]) {
			expect(parseOpenaiModels(j)).toEqual([]);
			expect(parseAnthropicModels(j).models).toEqual([]);
			expect(parseGoogleModels(j).models).toEqual([]);
		}
	});
});

function reply(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), { status });
}

describe("fetchModelList", () => {
	it("OpenAI: bearer header and signal", async () => {
		const f = vi.fn(async () => reply(openaiFixture));
		const list = await fetchModelList("openai", "sk-secret", f as unknown as typeof fetch);
		expect(ids(list)).toContain("gpt-6-luna");
		const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
		expect(url).toBe("https://api.openai.com/v1/models");
		expect((init.headers as Record<string, string>).Authorization).toBe("Bearer sk-secret");
		expect(init.signal).toBeInstanceOf(AbortSignal);
	});
	it("Anthropic: headers and two pages", async () => {
		const f = vi
			.fn()
			.mockResolvedValueOnce(
				reply({ data: [{ id: "claude-a", display_name: "A" }], has_more: true, last_id: "claude-a" }),
			)
			.mockResolvedValueOnce(reply({ data: [{ id: "claude-b", display_name: "B" }], has_more: false }));
		const list = await fetchModelList("anthropic", "ak", f as unknown as typeof fetch);
		expect(ids(list)).toEqual(["claude-a", "claude-b"]);
		const calls = f.mock.calls as unknown as [string, RequestInit][];
		expect(calls[0][0]).toContain("limit=1000");
		expect(calls[1][0]).toContain("after_id=claude-a");
		const h = calls[0][1].headers as Record<string, string>;
		expect(h["x-api-key"]).toBe("ak");
		expect(h["anthropic-version"]).toBe("2023-06-01");
		expect(calls[0][1].signal).toBeInstanceOf(AbortSignal);
	});
	it("Google: orders newest version first across pages", async () => {
		const gc = ["generateContent"];
		const f = vi
			.fn()
			.mockResolvedValueOnce(
				reply({ models: [{ name: "models/gemini-2.5-flash", supportedGenerationMethods: gc }], nextPageToken: "t2" }),
			)
			.mockResolvedValueOnce(reply({ models: [{ name: "models/gemini-4-pro", supportedGenerationMethods: gc }] }));
		const list = await fetchModelList("google", "gk", f as unknown as typeof fetch);
		expect(ids(list)).toEqual(["gemini-4-pro", "gemini-2.5-flash"]);
	});
	it("Google: header key, no key in URL, follows pages", async () => {
		const gc = ["generateContent"];
		const f = vi
			.fn()
			.mockResolvedValueOnce(
				reply({ models: [{ name: "models/gemini-a", supportedGenerationMethods: gc }], nextPageToken: "t2" }),
			)
			.mockResolvedValueOnce(reply({ models: [{ name: "models/gemini-b", supportedGenerationMethods: gc }] }));
		const list = await fetchModelList("google", "gk", f as unknown as typeof fetch);
		expect(ids(list)).toEqual(["gemini-a", "gemini-b"]);
		const calls = f.mock.calls as unknown as [string, RequestInit][];
		expect(calls[0][0]).toContain("pageSize=1000");
		expect(calls[1][0]).toContain("pageToken=t2");
		for (const [url, init] of calls) {
			expect(url).not.toContain("key=");
			expect(url).not.toContain("gk");
			expect((init.headers as Record<string, string>)["x-goog-api-key"]).toBe("gk");
			expect(init.signal).toBeInstanceOf(AbortSignal);
		}
	});
	it("stops after 10 pages", async () => {
		const f = vi.fn(async () => reply({ data: [], has_more: true, last_id: "z" }));
		await fetchModelList("anthropic", "k", f as unknown as typeof fetch);
		expect(f).toHaveBeenCalledTimes(10);
	});
	it("401 throws a message without the key", async () => {
		const f = vi.fn(async () => reply({ error: "bad sk-secret" }, 401));
		await expect(fetchModelList("openai", "sk-secret", f as unknown as typeof fetch)).rejects.toThrow(
			"Could not load OpenAI models (HTTP 401).",
		);
		await fetchModelList("openai", "sk-secret", f as unknown as typeof fetch).catch((e: Error) => {
			expect(e.message).not.toContain("sk-secret");
		});
	});
});

describe("fetchCustomModelList", () => {
	const reply = (body: unknown, status = 200) => () => Promise.resolve(new Response(JSON.stringify(body), { status }));
	it("keeps every id in server order, unfiltered", async () => {
		const out = await fetchCustomModelList("http://h/v1", "", reply({ data: [{ id: "b" }, { id: "text-embedding-x" }, { id: "a" }, { id: 3 }] }) as typeof fetch);
		expect(out.map((m) => m.id)).toEqual(["b", "text-embedding-x", "a"]);
		expect(out[0]).toEqual({ id: "b", displayName: "b" });
	});
	it("reads context_length when present", async () => {
		const out = await fetchCustomModelList("http://h/v1", "", reply({ data: [{ id: "m", context_length: 200000 }, { id: "n" }] }) as typeof fetch);
		expect(out[0].contextWindow).toBe(200000);
		expect(out[1].contextWindow).toBeUndefined();
	});
	it("sends Authorization only with a key, to <base>/models once", async () => {
		const f = vi.fn(reply({ data: [] }));
		await fetchCustomModelList("http://h/v1/", "", f as typeof fetch);
		await fetchCustomModelList("http://h/v1/chat/completions", "k", f as typeof fetch);
		const [u1, i1] = f.mock.calls[0] as unknown as [string, RequestInit];
		const [u2, i2] = f.mock.calls[1] as unknown as [string, RequestInit];
		expect(u1).toBe("http://h/v1/models");
		expect(u2).toBe("http://h/v1/models");
		expect((i1.headers as Record<string, string>).Authorization).toBeUndefined();
		expect((i2.headers as Record<string, string>).Authorization).toBe("Bearer k");
	});
	it("reports HTTP and network failures without the key", async () => {
		await expect(fetchCustomModelList("http://h/v1", "secret", reply({}, 404) as typeof fetch)).rejects.toThrow(
			"Could not load models from http://h/v1 (HTTP 404).",
		);
		const err = await fetchCustomModelList("http://h/v1", "secret", (() => Promise.reject(new Error("ECONNREFUSED secret"))) as typeof fetch).catch((e: Error) => e);
		expect((err as Error).message).toBe("Could not reach http://h/v1.");
		expect((err as Error).message).not.toContain("secret");
	});
	it("returns [] for junk", async () => {
		expect(await fetchCustomModelList("http://h/v1", "", reply({}) as typeof fetch)).toEqual([]);
		expect(await fetchCustomModelList("http://h/v1", "", reply("junk") as typeof fetch)).toEqual([]);
	});
});
