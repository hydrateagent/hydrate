import http from "http";
import type { AddressInfo } from "net";
import { ChatgptAuthError } from "./chatgptAuth";

export interface Loopback {
	redirectUri: string;
	result: Promise<URL>;
	close: () => void;
}

// Fixed text only: no query values are reflected into the page.
const page = (text: string) =>
	`<!doctype html><meta charset="utf-8"><title>Hydrate</title><p>${text}</p>`;
const PAGE_OK = page("Hydrate is connected. You can close this tab.");
const PAGE_ERROR = page("Hydrate was not connected. You can close this tab and try again.");

function listenOn(server: http.Server, port: number): Promise<number> {
	return new Promise((resolve, reject) => {
		const onError = (err: Error) => reject(err);
		server.once("error", onError);
		server.listen(port, "127.0.0.1", () => {
			server.off("error", onError);
			resolve((server.address() as AddressInfo).port);
		});
	});
}

/**
 * One-shot HTTP listener on 127.0.0.1 for the OAuth redirect. Tries each
 * port in order. `result` settles with the first callback URL, or rejects on
 * timeout, abort or close(). The server closes whenever `result` settles.
 */
export async function startLoopback(opts: {
	ports: number[];
	path: "/auth/callback";
	timeoutMs: number;
	signal?: AbortSignal;
}): Promise<Loopback> {
	let settle!: { ok(u: URL): void; fail(e: Error): void };
	const result = new Promise<URL>((resolve, reject) => {
		settle = { ok: resolve, fail: reject };
	});
	// The caller may attach late; never surface an unhandled rejection.
	result.catch(() => {});

	let done = false;
	let timer: number | undefined;
	const server = http.createServer((req, res) => {
		const url = new URL(req.url ?? "/", "http://127.0.0.1");
		if (req.method !== "GET" || url.pathname !== opts.path) {
			res.writeHead(404, { Connection: "close" });
			res.end();
			return;
		}
		res.writeHead(200, {
			"Content-Type": "text/html; charset=utf-8",
			"Cache-Control": "no-store",
			Connection: "close",
		});
		res.end(url.searchParams.has("error") ? PAGE_ERROR : PAGE_OK);
		finish(() => settle.ok(url));
	});

	function finish(action: () => void): void {
		if (done) return;
		done = true;
		if (timer !== undefined) window.clearTimeout(timer);
		opts.signal?.removeEventListener("abort", onAbort);
		server.close();
		server.closeIdleConnections();
		action();
	}
	const cancel = () =>
		finish(() =>
			settle.fail(
				new ChatgptAuthError("cancelled", "Sign-in was cancelled."),
			),
		);
	function onAbort(): void {
		cancel();
	}

	let port: number | null = null;
	for (const p of opts.ports) {
		try {
			port = await listenOn(server, p);
			break;
		} catch {
			// Port busy: try the next one.
		}
	}
	if (port === null) {
		throw new ChatgptAuthError(
			"port_busy",
			"Hydrate could not open a local port for sign-in (1455–1459 are in use).",
		);
	}

	try {
		server.on("error", (err) =>
			finish(() =>
				settle.fail(
					new ChatgptAuthError(
						"listener_error",
						`Sign-in failed: ${err.message}.`,
					),
				),
			),
		);

		timer = window.setTimeout(
			() =>
				finish(() =>
					settle.fail(
						new ChatgptAuthError(
							"timeout",
							"Sign-in timed out. Try again.",
						),
					),
				),
			opts.timeoutMs,
		);
		if (opts.signal?.aborted) cancel();
		else opts.signal?.addEventListener("abort", onAbort, { once: true });
	} catch (err) {
		// Never leave the port bound when setup fails.
		done = true;
		if (timer !== undefined) window.clearTimeout(timer);
		opts.signal?.removeEventListener("abort", onAbort);
		server.close();
		throw err;
	}

	return {
		redirectUri: `http://127.0.0.1:${port}${opts.path}`,
		result,
		close: cancel,
	};
}
