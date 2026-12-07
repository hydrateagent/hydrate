// @vitest-environment node
import { afterEach, describe, expect, it } from "vitest";
import * as http from "http";
import type { AddressInfo } from "net";
import { createNodeFetch, nodeFetch } from "./nodeFetch";

let server: http.Server | undefined;

async function start(handler: http.RequestListener): Promise<string> {
	server = http.createServer(handler);
	await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
	return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

afterEach(async () => {
	if (server) {
		server.closeAllConnections();
		await new Promise<void>((r) => server!.close(() => r()));
		server = undefined;
	}
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("nodeFetch", () => {
	it("streams chunks as they arrive", async () => {
		let secondWritten = false;
		const url = await start((_req, res) => {
			res.writeHead(200, { "content-type": "text/plain" });
			res.write("a");
			void sleep(50).then(() => {
				secondWritten = true;
				res.end("b");
			});
		});
		const res = await nodeFetch(url);
		const reader = res.body!.getReader();
		const first = await reader.read();
		expect(new TextDecoder().decode(first.value)).toBe("a");
		expect(secondWritten).toBe(false);
		const second = await reader.read();
		expect(new TextDecoder().decode(second.value)).toBe("b");
		expect((await reader.read()).done).toBe(true);
	});

	it("passes method, headers and body", async () => {
		const url = await start((req, res) => {
			const chunks: Buffer[] = [];
			req.on("data", (c: Buffer) => chunks.push(c));
			req.on("end", () => {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(
					JSON.stringify({
						method: req.method,
						ct: req.headers["content-type"],
						body: Buffer.concat(chunks).toString(),
					}),
				);
			});
		});
		const res = await nodeFetch(url, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ hi: 1 }),
		});
		expect(await res.json()).toEqual({
			method: "POST",
			ct: "application/json",
			body: '{"hi":1}',
		});
	});

	it("non-2xx keeps status and body", async () => {
		const url = await start((_req, res) => {
			res.writeHead(429, { "content-type": "application/json" });
			res.end('{"error":"x"}');
		});
		const res = await nodeFetch(url);
		expect(res.status).toBe(429);
		expect(await res.text()).toBe('{"error":"x"}');
	});

	it("abort rejects with AbortError and destroys the socket", async () => {
		let closed!: () => void;
		const serverSawClose = new Promise<void>((r) => (closed = r));
		const url = await start((req, res) => {
			res.writeHead(200);
			res.write("a");
			req.socket.on("close", () => closed());
		});
		const ac = new AbortController();
		const res = await nodeFetch(url, { signal: ac.signal });
		const reader = res.body!.getReader();
		await reader.read();
		const pending = reader.read();
		ac.abort();
		await expect(pending).rejects.toMatchObject({ name: "AbortError" });
		await serverSawClose;
	});

	it("rejects immediately when signal already aborted", async () => {
		const ac = new AbortController();
		ac.abort();
		await expect(
			nodeFetch("http://127.0.0.1:1/", { signal: ac.signal }),
		).rejects.toMatchObject({ name: "AbortError" });
	});

	it("idle timeout rejects", async () => {
		const url = await start((_req, res) => {
			res.writeHead(200);
			res.write("a");
		});
		const f = createNodeFetch({ idleTimeoutMs: 100 });
		const res = await f(url);
		const reader = res.body!.getReader();
		await reader.read();
		await expect(reader.read()).rejects.toThrow(/timed out/);
	});

	it("idle timeout applies while waiting for headers", async () => {
		const url = await start(() => {
			/* never respond */
		});
		const f = createNodeFetch({ idleTimeoutMs: 100 });
		await expect(f(url)).rejects.toThrow(/timed out/);
	});

	it("rejects unsupported body types", async () => {
		await expect(
			nodeFetch("http://127.0.0.1:1/", {
				method: "POST",
				body: new URLSearchParams({ a: "b" }),
			}),
		).rejects.toBeInstanceOf(TypeError);
	});
});
