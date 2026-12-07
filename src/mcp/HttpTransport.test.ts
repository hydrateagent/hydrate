// @vitest-environment node
import { describe, expect, it } from "vitest";
import { HttpTransport, readSseEvents } from "./HttpTransport";

// The transport uses window timers (Obsidian popout rule); Node has none.
(globalThis as { window?: unknown }).window ??= globalThis;

const URL_ = "https://mcp.example.com/mcp";

interface Call {
	url: string;
	method: string;
	headers: Record<string, string>;
	body?: string;
}

function streamOf(chunks: string[]): ReadableStream<Uint8Array> {
	const enc = new TextEncoder();
	return new ReadableStream({
		start(c) {
			for (const ch of chunks) c.enqueue(enc.encode(ch));
			c.close();
		},
	});
}

/** A stream the test pushes to after the fact; stays open until closed. */
function openStream() {
	const enc = new TextEncoder();
	let ctrl!: ReadableStreamDefaultController<Uint8Array>;
	const stream = new ReadableStream<Uint8Array>({
		start(c) {
			ctrl = c;
		},
	});
	return {
		stream,
		push: (s: string) => ctrl.enqueue(enc.encode(s)),
		close: () => ctrl.close(),
	};
}

function fakeFetch(handler: (call: Call) => Response) {
	const calls: Call[] = [];
	const fn = (input: RequestInfo | URL, init?: RequestInit) => {
		const call: Call = {
			url: input instanceof Request ? input.url : input.toString(),
			method: init?.method ?? "GET",
			headers: (init?.headers ?? {}) as Record<string, string>,
			body: init?.body as string | undefined,
		};
		calls.push(call);
		return Promise.resolve(handler(call));
	};
	return { fetch: fn as unknown as typeof fetch, calls };
}

function nextMessage(t: HttpTransport): Promise<unknown> {
	return new Promise((resolve) => t.once("message", resolve));
}

const tick = () => new Promise((r) => setTimeout(r, 0));

describe("readSseEvents", () => {
	it("parses events split across chunks with CRLF line ends", async () => {
		const events = [];
		for await (const ev of readSseEvents(
			streamOf(["event: endpoint\r\nda", "ta: /m?s=1\r\n\r\n: ping\n\ndata: {\"a\":", "1}\n\n"]),
		)) {
			events.push(ev);
		}
		expect(events).toEqual([
			{ event: "endpoint", data: "/m?s=1" },
			{ event: "message", data: '{"a":1}' },
		]);
	});
});

describe("HttpTransport (Streamable HTTP)", () => {
	it("posts JSON-RPC, emits a JSON reply and reuses the session id", async () => {
		const { fetch, calls } = fakeFetch(
			() =>
				new Response('{"jsonrpc":"2.0","id":1,"result":{}}', {
					status: 200,
					headers: {
						"content-type": "application/json",
						"mcp-session-id": "s-1",
					},
				}),
		);
		const t = new HttpTransport(URL_, { Authorization: "Bearer x" }, fetch);
		await t.connect();
		const got = nextMessage(t);
		await t.send({ jsonrpc: "2.0", id: 1, method: "initialize" });
		expect(await got).toEqual({ jsonrpc: "2.0", id: 1, result: {} });

		await t.send({ jsonrpc: "2.0", method: "notifications/initialized" });
		expect(calls[0].method).toBe("POST");
		expect(calls[0].headers.Accept).toBe("application/json, text/event-stream");
		expect(calls[0].headers.Authorization).toBe("Bearer x");
		expect(calls[0].headers["Mcp-Session-Id"]).toBeUndefined();
		expect(calls[1].headers["Mcp-Session-Id"]).toBe("s-1");
	});

	it("emits a reply sent as an SSE stream", async () => {
		const { fetch } = fakeFetch(
			() =>
				new Response(
					streamOf(['event: message\ndata: {"jsonrpc":"2.0","id":2,"result":{"ok":true}}\n\n']),
					{ status: 200, headers: { "content-type": "text/event-stream" } },
				),
		);
		const t = new HttpTransport(URL_, {}, fetch);
		await t.connect();
		const got = nextMessage(t);
		await t.send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
		expect(await got).toEqual({ jsonrpc: "2.0", id: 2, result: { ok: true } });
	});

	it("emits nothing for a 202 Accepted notification", async () => {
		const { fetch } = fakeFetch(() => new Response(null, { status: 202 }));
		const t = new HttpTransport(URL_, {}, fetch);
		await t.connect();
		let count = 0;
		t.on("message", () => count++);
		await t.send({ jsonrpc: "2.0", method: "notifications/initialized" });
		await tick();
		expect(count).toBe(0);
	});

	it("rejects send on a server error", async () => {
		const { fetch } = fakeFetch(() => new Response("boom", { status: 500 }));
		const t = new HttpTransport(URL_, {}, fetch);
		await t.connect();
		await expect(t.send({ jsonrpc: "2.0", id: 1, method: "x" })).rejects.toThrow(
			"HTTP 500",
		);
	});

	it("sends DELETE with the session id on disconnect", async () => {
		const { fetch, calls } = fakeFetch((c) =>
			c.method === "DELETE"
				? new Response(null, { status: 200 })
				: new Response("{}", {
						status: 200,
						headers: { "content-type": "application/json", "mcp-session-id": "s-9" },
					}),
		);
		const t = new HttpTransport(URL_, {}, fetch);
		await t.connect();
		await t.send({ jsonrpc: "2.0", id: 1, method: "initialize" });
		await t.disconnect();
		const del = calls.find((c) => c.method === "DELETE");
		expect(del?.headers["Mcp-Session-Id"]).toBe("s-9");
		expect(t.isConnected()).toBe(false);
	});
});

describe("HttpTransport (legacy SSE fallback)", () => {
	it("falls back to GET + endpoint event when POST returns 405", async () => {
		const sse = openStream();
		const { fetch, calls } = fakeFetch((c) => {
			if (c.method === "GET") {
				return new Response(sse.stream, {
					status: 200,
					headers: { "content-type": "text/event-stream" },
				});
			}
			if (c.url === URL_) return new Response(null, { status: 405 });
			return new Response(null, { status: 202 });
		});
		const t = new HttpTransport(URL_, { Authorization: "Bearer y" }, fetch);
		await t.connect();
		sse.push("event: endpoint\ndata: /messages?sessionId=abc\n\n");

		const msg = { jsonrpc: "2.0", id: 1, method: "initialize" };
		await t.send(msg);

		const posts = calls.filter((c) => c.method === "POST");
		expect(posts[1].url).toBe("https://mcp.example.com/messages?sessionId=abc");
		expect(posts[1].body).toBe(JSON.stringify(msg));
		expect(posts[1].headers.Authorization).toBe("Bearer y");

		// Replies arrive on the same open stream, after the endpoint event.
		const got = nextMessage(t);
		sse.push('event: message\ndata: {"jsonrpc":"2.0","id":1,"result":{}}\n\n');
		expect(await got).toEqual({ jsonrpc: "2.0", id: 1, result: {} });

		// Later sends go straight to the endpoint.
		await t.send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
		expect(calls.filter((c) => c.method === "POST").at(-1)?.url).toBe(
			"https://mcp.example.com/messages?sessionId=abc",
		);
	});

	it("reports a disconnect when the legacy stream ends", async () => {
		const sse = openStream();
		const { fetch } = fakeFetch((c) =>
			c.method === "GET"
				? new Response(sse.stream, { status: 200, headers: { "content-type": "text/event-stream" } })
				: c.url === URL_
					? new Response(null, { status: 404 })
					: new Response(null, { status: 202 }),
		);
		const t = new HttpTransport(URL_, {}, fetch);
		await t.connect();
		sse.push("event: endpoint\ndata: /m\n\n");
		await t.send({ jsonrpc: "2.0", id: 1, method: "initialize" });
		const gone = new Promise((r) => t.once("disconnect", r));
		sse.close();
		await gone;
		expect(t.isConnected()).toBe(false);
	});

	it("fails clearly when neither transport is accepted", async () => {
		const { fetch } = fakeFetch(() => new Response(null, { status: 404 }));
		const t = new HttpTransport(URL_, {}, fetch);
		await t.connect();
		await expect(t.send({ jsonrpc: "2.0", id: 1, method: "initialize" })).rejects.toThrow(
			"rejected both Streamable HTTP and SSE",
		);
	});
});
