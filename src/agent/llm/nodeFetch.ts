import * as http from "http";
import * as https from "https";

export interface NodeFetchOptions {
	connectTimeoutMs?: number;
	idleTimeoutMs?: number;
}

const DEFAULT_CONNECT_TIMEOUT_MS = 30_000;
const DEFAULT_IDLE_TIMEOUT_MS = 120_000;
const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);

type Timer = ReturnType<typeof setTimeout>;

function abortError(): DOMException {
	return new DOMException("Aborted", "AbortError");
}

async function serializeBody(body: unknown): Promise<Buffer | undefined> {
	if (body === undefined || body === null) return undefined;
	if (typeof body === "string") return Buffer.from(body, "utf8");
	if (body instanceof Uint8Array) {
		return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
	}
	if (body instanceof ArrayBuffer) return Buffer.from(body);
	throw new TypeError(
		"nodeFetch: unsupported body type (expected string, Uint8Array or ArrayBuffer)",
	);
}

export function createNodeFetch(opts: NodeFetchOptions = {}): typeof fetch {
	const connectTimeoutMs = opts.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
	const idleTimeoutMs = opts.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;

	return async function nodeFetchImpl(
		input: RequestInfo | URL,
		init?: RequestInit,
	): Promise<Response> {
		const isRequest = typeof Request !== "undefined" && input instanceof Request;
		const url = new URL(
			isRequest ? (input as Request).url : String(input instanceof URL ? input.href : input),
		);
		if (url.protocol !== "http:" && url.protocol !== "https:") {
			throw new TypeError(`nodeFetch: unsupported protocol ${url.protocol}`);
		}
		const method = (init?.method ?? (isRequest ? (input as Request).method : "GET")).toUpperCase();
		const headers = new Headers(isRequest ? (input as Request).headers : undefined);
		if (init?.headers) new Headers(init.headers).forEach((v, k) => headers.set(k, v));
		const rawBody: unknown =
			init?.body ?? (isRequest && (input as Request).body ? await (input as Request).arrayBuffer() : undefined);
		const body = await serializeBody(rawBody);
		const signal = init?.signal ?? (isRequest ? (input as Request).signal : undefined);

		if (signal?.aborted) throw abortError();

		const nodeHeaders: Record<string, string> = {};
		headers.forEach((v, k) => (nodeHeaders[k] = v));
		if (body && !("content-length" in nodeHeaders)) {
			nodeHeaders["content-length"] = String(body.length);
		}

		const lib = url.protocol === "https:" ? https : http;

		return new Promise<Response>((resolve, reject) => {
			let settled = false;
			let timer: Timer | undefined;
			let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
			let incoming: http.IncomingMessage | undefined;
			let done = false;

			const clearTimer = () => {
				if (timer !== undefined) clearTimeout(timer);
				timer = undefined;
			};
			const finish = () => {
				done = true;
				clearTimer();
				signal?.removeEventListener("abort", onAbort);
			};
			const fail = (err: Error) => {
				if (done) return;
				finish();
				req.destroy();
				incoming?.destroy();
				if (streamController) {
					try {
						streamController.error(err);
					} catch {
						/* already closed */
					}
				} else if (!settled) {
					settled = true;
					reject(err);
				}
			};
			const armIdle = () => {
				clearTimer();
				timer = setTimeout(
					() => fail(new Error(`Request timed out: no data for ${idleTimeoutMs}ms`)),
					idleTimeoutMs,
				);
			};
			const onAbort = () => fail(abortError());

			const req = lib.request(
				url,
				{ method, headers: nodeHeaders },
				(res) => {
					incoming = res;
					armIdle();
					const outHeaders = new Headers();
					for (const [k, v] of Object.entries(res.headers)) {
						if (Array.isArray(v)) v.forEach((x) => outHeaders.append(k, x));
						else if (v !== undefined) outHeaders.set(k, v);
					}
					const status = res.statusCode ?? 0;
					const nullBody = NULL_BODY_STATUSES.has(status);
					res.pause();

					const stream = nullBody
						? null
						: new ReadableStream<Uint8Array>(
								{
									start(controller) {
										streamController = controller;
										res.on("data", (chunk: Buffer) => {
											if (done) return;
											armIdle();
											controller.enqueue(new Uint8Array(chunk));
											// back-pressure: stop reading until the consumer pulls
											if ((controller.desiredSize ?? 0) <= 0) res.pause();
										});
										res.on("end", () => {
											if (done) return;
											finish();
											controller.close();
										});
										res.on("error", (e) => fail(e));
										res.on("close", () => {
											if (!done && !res.complete) {
												fail(new Error("Connection closed before response completed"));
											}
										});
									},
									pull() {
										res.resume();
									},
									cancel() {
										finish();
										req.destroy();
										res.destroy();
									},
								},
								{ highWaterMark: 1 },
							);
					if (nullBody) {
						finish();
						res.resume();
					}
					settled = true;
					resolve(
						new Response(stream, {
							status,
							statusText: res.statusMessage ?? "",
							headers: outHeaders,
						}),
					);
				},
			);

			req.on("error", (e) => fail(e));
			// Connect timeout: timer runs until the socket connects; then idle timer covers waiting for headers.
			timer = setTimeout(
				() => fail(new Error(`Request timed out: connect exceeded ${connectTimeoutMs}ms`)),
				connectTimeoutMs,
			);
			req.on("socket", (socket) => {
				if (socket.connecting) socket.once("connect", armIdle);
				else armIdle();
			});
			signal?.addEventListener("abort", onAbort, { once: true });
			req.end(body);
		});
	} as typeof fetch;
}

export const nodeFetch: typeof fetch = createNodeFetch();
