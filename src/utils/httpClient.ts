/**
 * HTTP client utility using native fetch (used for remote embeddings).
 */

interface HttpRequestOptions {
	method?: "GET" | "POST" | "PUT" | "DELETE";
	headers?: Record<string, string>;
	body?: string;
	signal?: AbortSignal;
}

interface HttpResponse {
	ok: boolean;
	status: number;
	json: () => Promise<unknown>;
	text: () => Promise<string>;
	/** Raw response body stream, for SSE consumption. Null on network failure. */
	body: ReadableStream<Uint8Array> | null;
	/** Value of the Content-Type response header (empty string if absent or on network failure). */
	contentType: string;
}

export async function httpRequest(
	url: string,
	options: HttpRequestOptions = {}
): Promise<HttpResponse> {
	const { method = "GET", headers = {}, body, signal } = options;

	try {
		// Obsidian's requestUrl buffers the entire response and cannot expose
		// a ReadableStream, which the chat transport needs for SSE
		// (see src/utils/sseClient.ts). This is the one place fetch is
		// required; every non-streaming call uses requestUrl.
		const response = await fetch(url, {
			method,
			headers,
			body,
			mode: "cors",
			signal,
		});

		return {
			ok: response.ok,
			status: response.status,
			json: () => response.json(),
			text: () => response.text(),
			body: response.body,
			contentType: response.headers.get("content-type") ?? "",
		};
	} catch (error) {
		// Re-throw AbortError so callers can handle cancellation
		if (error instanceof Error && error.name === "AbortError") {
			throw error;
		}
		console.error("[Hydrate] HTTP request failed:", url, error);
		return {
			ok: false,
			status: 0,
			json: async () => ({ error: String(error) }),
			text: async () => String(error),
			body: null,
			contentType: "",
		};
	}
}
