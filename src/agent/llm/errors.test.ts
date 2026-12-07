// @vitest-environment node
import { APICallError, RetryError } from "ai";
import { describe, expect, it } from "vitest";
import { CONTRACT } from "../contract";
import { classifyProviderError, isAbortError, LOCAL_MESSAGE_OVERRIDES } from "./errors";

const apiError = (o: { message: string; statusCode?: number; responseBody?: string }) =>
	new APICallError({ url: "https://x.test", requestBodyValues: {}, ...o });

const SERVER_TAIL = "— the details are in the server logs.";
const LOCAL_TAIL = "— the details are in the developer console.";
const expectedMessage = (c: { type: string; userMessage: string }) =>
	c.type === "unknown" ? c.userMessage.replace(SERVER_TAIL, LOCAL_TAIL) : c.userMessage;

describe("classifyProviderError fixture parity", () => {
	for (const c of CONTRACT.errorCases) {
		it(`classifies: ${c.input}`, () => {
			const r = classifyProviderError(new Error(c.input));
			expect(r.type).toBe(c.type);
			expect(r.tokenGap).toBe(c.tokenGap);
			expect(r.userMessage).toBe(expectedMessage(c));
		});
	}
});

describe("local message override", () => {
	it("equals the fixture text with only the tail changed", () => {
		const unknown = CONTRACT.errorCases.find((c) => c.type === "unknown");
		expect(unknown?.userMessage.endsWith(SERVER_TAIL)).toBe(true);
		expect(LOCAL_MESSAGE_OVERRIDES.unknown).toBe(unknown?.userMessage.replace(SERVER_TAIL, LOCAL_TAIL));
		expect(LOCAL_MESSAGE_OVERRIDES.unknown).not.toContain("server");
	});
});

describe("classifyProviderError with AI SDK errors", () => {
	const ptlBody = "prompt is too long: 214315 tokens > 200000 maximum";

	it("classifies from responseBody, ahead of the status code", () => {
		const r = classifyProviderError(apiError({ message: "Bad Request", statusCode: 429, responseBody: ptlBody }));
		expect(r.type).toBe("prompt_too_long");
		expect(r.tokenGap).toBe(14315);
	});

	it("maps status codes", () => {
		expect(classifyProviderError(apiError({ message: "x", statusCode: 429 })).type).toBe("rate_limit");
		expect(classifyProviderError(apiError({ message: "x", statusCode: 529 })).type).toBe("overloaded");
		expect(classifyProviderError(apiError({ message: "x", statusCode: 401 })).type).toBe("auth");
		expect(classifyProviderError(apiError({ message: "x", statusCode: 403 })).type).toBe("auth");
		expect(classifyProviderError(apiError({ message: "x", statusCode: 400 })).type).toBe("unknown");
	});

	it("classifies the innermost cause of a wrapper", () => {
		const inner = apiError({ message: "Bad Request", statusCode: 400, responseBody: ptlBody });
		const wrapped = new RetryError({ message: "Failed after 3 attempts", reason: "maxRetriesExceeded", errors: [inner] });
		expect(classifyProviderError(wrapped).type).toBe("prompt_too_long");
		expect(classifyProviderError(Object.assign(new Error("outer"), { cause: inner })).type).toBe("prompt_too_long");
	});

	it("never leaks raw provider text", () => {
		const r = classifyProviderError(apiError({ message: "secret-detail", statusCode: 500, responseBody: "secret-body" }));
		expect(r.userMessage).not.toContain("secret");
	});

	it("handles non-Error input", () => {
		expect(classifyProviderError("weird").type).toBe("unknown");
		expect(classifyProviderError(undefined).type).toBe("unknown");
	});
});

describe("isAbortError", () => {
	it("detects DOMException AbortError", () => {
		expect(isAbortError(new DOMException("x", "AbortError"))).toBe(true);
	});
	it("detects AbortError on the cause", () => {
		expect(isAbortError(Object.assign(new Error("w"), { cause: new DOMException("x", "AbortError") }))).toBe(true);
	});
	it("rejects other errors", () => {
		expect(isAbortError(new Error("x"))).toBe(false);
		expect(isAbortError(null)).toBe(false);
	});
});

describe("classifyProviderError robustness", () => {
	it("does not throw on a circular non-Error body", () => {
		const body: Record<string, unknown> = {};
		body.self = body;
		expect(classifyProviderError(body).type).toBe("unknown");
	});
});
