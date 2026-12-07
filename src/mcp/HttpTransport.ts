import { EventEmitter } from "events";
import { createNodeFetch } from "../agent/llm/nodeFetch";
import type { JsonRpcFrame, MCPTransport } from "./MCPTransport";

/**
 * Transport for remote MCP servers reached by URL.
 *
 * Speaks MCP "Streamable HTTP" (each JSON-RPC message is a POST; the reply is
 * JSON or an SSE stream). When the server rejects the first POST with 400, 404
 * or 405 it falls back to the legacy HTTP+SSE transport (a long-lived GET
 * stream whose first `endpoint` event names the URL to POST messages to).
 *
 * Requests go through Node's http/https (nodeFetch), not the browser fetch,
 * so CORS does not apply.
 */

type Mode = "unknown" | "streamable" | "legacy";

export interface SseEvent {
	event: string;
	data: string;
}

/** Parse a text/event-stream body into events. */
export async function* readSseEvents(
	body: ReadableStream<Uint8Array>,
): AsyncGenerator<SseEvent> {
	const reader = body.getReader();
	const decoder = new TextDecoder();
	let buffer = "";
	let event = "";
	let data: string[] = [];
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			buffer += decoder.decode(value, { stream: true });
			let nl: number;
			while ((nl = buffer.indexOf("\n")) >= 0) {
				let line = buffer.slice(0, nl);
				buffer = buffer.slice(nl + 1);
				if (line.endsWith("\r")) line = line.slice(0, -1);
				if (line === "") {
					if (data.length > 0) {
						yield { event: event || "message", data: data.join("\n") };
					}
					event = "";
					data = [];
					continue;
				}
				if (line.startsWith(":")) continue;
				const colon = line.indexOf(":");
				const field = colon < 0 ? line : line.slice(0, colon);
				let val = colon < 0 ? "" : line.slice(colon + 1);
				if (val.startsWith(" ")) val = val.slice(1);
				if (field === "event") event = val;
				else if (field === "data") data.push(val);
			}
		}
		if (data.length > 0) {
			yield { event: event || "message", data: data.join("\n") };
		}
	} finally {
		reader.releaseLock();
	}
}

const LEGACY_FALLBACK_STATUSES = new Set([400, 404, 405]);
const ENDPOINT_TIMEOUT_MS = 15_000;

export class HttpTransport extends EventEmitter implements MCPTransport {
	private connected = false;
	private mode: Mode = "unknown";
	private sessionId: string | null = null;
	private legacyEndpoint: string | null = null;
	private controller = new AbortController();
	private readonly fetchImpl: typeof fetch;
	private readonly streamFetch: typeof fetch;

	constructor(
		private readonly url: string,
		private readonly headers: Record<string, string> = {},
		fetchImpl?: typeof fetch,
	) {
		super();
		this.fetchImpl = fetchImpl ?? createNodeFetch();
		// Long-lived SSE streams can be quiet for a long time.
		this.streamFetch =
			fetchImpl ?? createNodeFetch({ idleTimeoutMs: 86_400_000 });
	}

	connect(): Promise<void> {
		if (this.connected) {
			return Promise.reject(new Error("Transport already connected"));
		}
		this.controller = new AbortController();
		this.connected = true;
		this.emit("connect");
		return Promise.resolve();
	}

	async disconnect(): Promise<void> {
		if (!this.connected) return;
		this.connected = false;
		const sessionId = this.sessionId;
		this.controller.abort();
		if (this.mode === "streamable" && sessionId) {
			// Best effort: tell the server the session is over.
			try {
				await this.fetchImpl(this.url, {
					method: "DELETE",
					headers: { ...this.headers, "Mcp-Session-Id": sessionId },
					signal: AbortSignal.timeout(5_000),
				});
			} catch {
				// ignore
			}
		}
		this.sessionId = null;
		this.legacyEndpoint = null;
		this.mode = "unknown";
		this.emit("disconnect");
	}

	isConnected(): boolean {
		return this.connected;
	}

	async send(message: unknown): Promise<void> {
		if (!this.connected) throw new Error("Transport not connected");
		const body = JSON.stringify(message);

		if (this.mode === "legacy") {
			await this.postLegacy(body);
			return;
		}

		const headers: Record<string, string> = {
			...this.headers,
			"Content-Type": "application/json",
			Accept: "application/json, text/event-stream",
		};
		if (this.sessionId) headers["Mcp-Session-Id"] = this.sessionId;

		const res = await this.fetchImpl(this.url, {
			method: "POST",
			headers,
			body,
			signal: this.controller.signal,
		});

		if (
			this.mode === "unknown" &&
			LEGACY_FALLBACK_STATUSES.has(res.status)
		) {
			await res.body?.cancel().catch(() => undefined);
			await this.openLegacyStream();
			await this.postLegacy(body);
			return;
		}

		if (!res.ok) {
			const text = await res.text().catch(() => "");
			throw new Error(
				`MCP server returned HTTP ${res.status}${text ? `: ${text.slice(0, 200)}` : ""}`,
			);
		}

		this.mode = "streamable";
		const sid = res.headers.get("mcp-session-id");
		if (sid) this.sessionId = sid;

		const type = res.headers.get("content-type") ?? "";
		if (res.status === 202 || !res.body) {
			await res.body?.cancel().catch(() => undefined);
			return;
		}
		if (type.includes("text/event-stream")) {
			// Read the reply stream in the background; responses arrive as events.
			void this.pumpEvents(res.body);
			return;
		}
		const text = await res.text();
		if (text.trim()) this.emitFrames(text);
	}

	private async openLegacyStream(): Promise<void> {
		const res = await this.streamFetch(this.url, {
			method: "GET",
			headers: { ...this.headers, Accept: "text/event-stream" },
			signal: this.controller.signal,
		});
		if (!res.ok || !res.body) {
			await res.body?.cancel().catch(() => undefined);
			throw new Error(
				`MCP server rejected both Streamable HTTP and SSE (HTTP ${res.status})`,
			);
		}
		this.mode = "legacy";
		const events = readSseEvents(res.body);

		// Read with next(), not for-await: breaking out of for-await would
		// close the generator, and the same stream carries every later reply.
		const endpoint = await new Promise<string>((resolve, reject) => {
			const timer = window.setTimeout(() => {
				this.controller.abort();
				reject(new Error("MCP SSE server sent no endpoint event"));
			}, ENDPOINT_TIMEOUT_MS);
			void (async () => {
				try {
					for (;;) {
						const r = await events.next();
						if (r.done) {
							throw new Error(
								"MCP SSE stream ended before the endpoint event",
							);
						}
						if (r.value.event === "endpoint") {
							resolve(
								new URL(r.value.data.trim(), this.url).toString(),
							);
							return;
						}
					}
				} catch (e) {
					reject(e instanceof Error ? e : new Error(String(e)));
				} finally {
					window.clearTimeout(timer);
				}
			})();
		});
		this.legacyEndpoint = endpoint;
		// Keep reading the same stream for server messages.
		void this.pumpEvents(null, events);
	}

	private async postLegacy(body: string): Promise<void> {
		if (!this.legacyEndpoint) throw new Error("MCP SSE endpoint unknown");
		const res = await this.fetchImpl(this.legacyEndpoint, {
			method: "POST",
			headers: { ...this.headers, "Content-Type": "application/json" },
			body,
			signal: this.controller.signal,
		});
		await res.body?.cancel().catch(() => undefined);
		if (!res.ok) {
			throw new Error(`MCP server returned HTTP ${res.status}`);
		}
	}

	private async pumpEvents(
		body: ReadableStream<Uint8Array> | null,
		events?: AsyncGenerator<SseEvent>,
	): Promise<void> {
		const source = events ?? (body ? readSseEvents(body) : null);
		if (!source) return;
		try {
			for await (const ev of source) {
				if (ev.event === "message" && ev.data.trim()) {
					this.emitFrames(ev.data);
				}
			}
		} catch (e) {
			if (!this.connected || this.controller.signal.aborted) return;
			this.emit("error", e instanceof Error ? e : new Error(String(e)));
		}
		// The legacy stream carries every reply: losing it ends the connection.
		if (this.mode === "legacy" && this.connected) {
			this.connected = false;
			this.controller.abort();
			this.emit("disconnect");
		}
	}

	private emitFrames(text: string): void {
		let parsed: unknown;
		try {
			parsed = JSON.parse(text);
		} catch {
			this.emit("error", new Error("MCP server sent invalid JSON"));
			return;
		}
		const frames = Array.isArray(parsed) ? parsed : [parsed];
		for (const frame of frames) {
			this.emit("message", frame as JsonRpcFrame);
		}
	}
}
