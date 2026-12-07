// @vitest-environment node
import { APICallError, RetryError } from "ai";
import { describe, expect, it } from "vitest";
import { CONTRACT } from "../contract";
import { ChatgptAuthError } from "./chatgptAuth";
import { classifyProviderError, isAbortError, isPlanLimitBody, LOCAL_MESSAGE_OVERRIDES } from "./errors";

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

describe("ChatGPT plan errors", () => {
	const body = (code: string, param: string | null = null) =>
		JSON.stringify({ error: { message: "m", type: "t", code, param } });
	const LIMIT = "Usage limit reached. Review your plan or this app's limit in ChatGPT settings: https://chatgpt.com/settings/usage";
	const REAUTH = "Sign in with ChatGPT again in Settings \u2192 Hydrate.";

	it("maps usage limit (429)", () => {
		const r = classifyProviderError(apiError({ message: "x", statusCode: 429, responseBody: body("subscription_sharing_usage_limit_exceeded") }));
		expect(r.type).toBe("plan_limit");
		expect(r.userMessage).toBe(LIMIT);
	});
	it("maps not eligible (403)", () => {
		const r = classifyProviderError(apiError({ message: "x", statusCode: 403, responseBody: body("subscription_sharing_user_not_eligible") }));
		expect(r.type).toBe("plan_not_eligible");
		expect(r.userMessage).toBe("Your ChatGPT account cannot use its plan in other apps. Use an OpenAI API key instead.");
	});
	it("maps invalid user (401) and ChatgptAuthError.reauth", () => {
		const r = classifyProviderError(apiError({ message: "x", statusCode: 401, responseBody: body("subscription_sharing_invalid_user") }));
		expect(r.type).toBe("plan_reauth");
		expect(r.userMessage).toBe(REAUTH);
		const a = classifyProviderError(new ChatgptAuthError("invalid_grant", "gone", true));
		expect(a.type).toBe("plan_reauth");
		expect(a.userMessage).toBe(REAUTH);
		expect(classifyProviderError(new ChatgptAuthError("x", "y", false)).type).not.toBe("plan_reauth");
	});
	it("shows a non-reauth ChatgptAuthError's own message", () => {
		const net = new ChatgptAuthError("network", "Could not reach ChatGPT to renew sign-in. Try again.");
		const r = classifyProviderError(net);
		expect(r.type).toBe("unknown");
		expect(r.userMessage).toBe("Could not reach ChatGPT to renew sign-in. Try again.");
		const wrapped = classifyProviderError(Object.assign(new Error("outer"), { cause: net }));
		expect(wrapped.userMessage).toBe("Could not reach ChatGPT to renew sign-in. Try again.");
	});
	it("maps unavailable (503)", () => {
		for (const code of ["subscription_sharing_usage_unavailable", "subscription_sharing_user_unavailable"]) {
			const r = classifyProviderError(apiError({ message: "x", statusCode: 503, responseBody: body(code) }));
			expect(r.type).toBe("plan_unavailable");
			expect(r.userMessage).toBe("ChatGPT plan usage is unavailable right now. Try again in a moment.");
		}
	});
	it("maps unsupported capability and names the param", () => {
		const r = classifyProviderError(apiError({ message: "x", statusCode: 400, responseBody: body("subscription_sharing_unsupported_capability", "temperature") }));
		expect(r.type).toBe("plan_unsupported");
		expect(r.userMessage).toBe("This request uses a feature your ChatGPT plan does not support here: temperature.");
		const u = classifyProviderError(apiError({ message: "x", statusCode: 400, responseBody: body("subscription_sharing_unsupported_capability") }));
		expect(u.userMessage).toContain("here: unknown.");
	});
	it("reads a code from a stream error object", () => {
		const r = classifyProviderError({ type: "error", error: { code: "subscription_sharing_usage_limit_exceeded", message: "m" } });
		expect(r.type).toBe("plan_limit");
		const w = classifyProviderError({ error: { code: "subscription_sharing_unsupported_capability", param: "top_p" } });
		expect(w.userMessage).toContain("top_p");
	});
	it("reads a code from an Error message or cause", () => {
		const o = { type: "error", error: { code: "subscription_sharing_user_not_eligible" } };
		expect(classifyProviderError(new Error(JSON.stringify(o))).type).toBe("plan_not_eligible");
		expect(classifyProviderError(Object.assign(new Error("outer"), { cause: o })).type).toBe("plan_not_eligible");
	});
	it("ignores a plan token echoed inside a non-plan error message", () => {
		const b = JSON.stringify({ error: { message: "unknown value subscription_sharing_usage_limit_exceeded", code: "invalid_request_error", param: "x" } });
		const r = classifyProviderError(apiError({ message: "Bad Request", statusCode: 400, responseBody: b }));
		expect(r.type).toBe("unknown");
	});
	it("reads param from the same error object as the code", () => {
		const b = JSON.stringify({ other: { param: "wrong" }, error: { code: "subscription_sharing_unsupported_capability", param: "top_p" } });
		expect(classifyProviderError(apiError({ message: "x", statusCode: 400, responseBody: b })).userMessage).toContain("top_p.");
	});
	it("isPlanLimitBody detects the usage-limit code", () => {
		expect(isPlanLimitBody(body("subscription_sharing_usage_limit_exceeded"))).toBe(true);
		expect(isPlanLimitBody(body("rate_limit_exceeded"))).toBe(false);
		expect(isPlanLimitBody("")).toBe(false);
	});
});

describe("custom provider errors", () => {
	const custom = { baseUrl: "http://localhost:11434/v1", model: "qwen3:32b" };
	it.each([
		["connect ECONNREFUSED 127.0.0.1:11434"],
		["getaddrinfo ENOTFOUND my.host"],
		["Request timed out: connect exceeded 15000ms"],
		["Request timed out: no data for 60000ms"],
	])("reports an unreachable server for %s", (msg) => {
		const r = classifyProviderError(apiError({ message: `Cannot connect to API: ${msg}` }), custom);
		expect(r.type).toBe("custom_unreachable");
		expect(r.userMessage).toBe("Could not reach http://localhost:11434/v1. Is the server running?");
		expect(classifyProviderError(new Error(msg), custom).type).toBe("custom_unreachable");
	});
	it("reports a rejected key for 401 and 403", () => {
		for (const statusCode of [401, 403]) {
			const r = classifyProviderError(apiError({ message: "x", statusCode }), custom);
			expect(r.type).toBe("custom_auth");
			expect(r.userMessage).toBe("The custom provider rejected the API key.");
		}
	});
	it("reports a missing model for 404", () => {
		const r = classifyProviderError(apiError({ message: "x", statusCode: 404 }), custom);
		expect(r.type).toBe("custom_not_found");
		expect(r.userMessage).toBe("The custom provider has no model \u201Cqwen3:32b\u201D at http://localhost:11434/v1.");
	});
	it("leaves other errors and non-custom calls alone", () => {
		expect(classifyProviderError(apiError({ message: "x", statusCode: 429 }), custom).type).toBe("rate_limit");
		expect(classifyProviderError(apiError({ message: "x", statusCode: 401 })).type).toBe("auth");
		expect(classifyProviderError(new Error("connect ECONNREFUSED 1.2.3.4:1")).type).toBe("unknown");
	});
});
