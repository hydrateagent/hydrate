// @vitest-environment node
import * as http from "http";
import type { AddressInfo } from "net";
import { generateText } from "ai";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getModel } from "./providers";

const none = { openai: "", anthropic: "", google: "" };
const seen: { url?: string; auth?: string | string[] }[] = [];
let server: http.Server;
let port: number;

beforeAll(async () => {
	server = http.createServer((req, res) => {
		seen.push({ url: req.url, auth: req.headers.authorization });
		req.resume();
		req.on("end", () => {
			res.setHeader("content-type", "application/json");
			res.end(
				JSON.stringify({
					id: "x",
					object: "chat.completion",
					created: 0,
					model: "m",
					choices: [{ index: 0, message: { role: "assistant", content: "hi" }, finish_reason: "stop" }],
					usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
				}),
			);
		});
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	port = (server.address() as AddressInfo).port;
});
afterAll(() => server.close());

async function run(apiKey: string, suffix = "") {
	seen.length = 0;
	const custom = { baseUrl: `http://127.0.0.1:${port}/v1${suffix}`, apiKey, model: "m" };
	await generateText({ model: getModel("custom:m", { ...none, custom }), prompt: "hello" });
	return seen[0];
}

describe("custom provider requests", () => {
	it("sends no Authorization header when the key is empty", async () => {
		const r = await run("");
		expect(r.url).toBe("/v1/chat/completions");
		expect(r.auth).toBeUndefined();
	});
	it("sends Bearer when the key is set", async () => {
		expect((await run("k")).auth).toBe("Bearer k");
	});
	it("posts to <base>/chat/completions once for a messy base URL", async () => {
		expect((await run("", "/chat/completions/")).url).toBe("/v1/chat/completions");
	});
});
