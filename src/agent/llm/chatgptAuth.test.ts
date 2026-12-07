// @vitest-environment node
import { createHash } from "crypto";
import { describe, expect, it, vi } from "vitest";
import {
	ChatgptAuthError,
	TokenKeeper,
	buildAuthorizeUrl,
	createPkce,
	exchangeCode,
	newHostId,
	parseCallback,
	revoke,
	type ChatgptSession,
} from "./chatgptAuth";

const REDIRECT = "http://127.0.0.1:1455/auth/callback";

function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});
}

function session(over: Partial<ChatgptSession> = {}): ChatgptSession {
	return {
		clientId: "oaiapp_abc",
		hostId: "host-1",
		refreshToken: "rt-old",
		accessToken: "at-old",
		expiresAt: 1_000_000,
		...over,
	};
}

async function caught(p: Promise<unknown>): Promise<ChatgptAuthError> {
	try {
		await p;
	} catch (e) {
		return e as ChatgptAuthError;
	}
	throw new Error("expected rejection");
}

function formOf(init: RequestInit | undefined): URLSearchParams {
	return new URLSearchParams(init?.body as string);
}

describe("newHostId", () => {
	it("returns a urn:uuid", () => {
		expect(newHostId()).toMatch(/^urn:uuid:[0-9a-f-]{36}$/);
	});
});

describe("createPkce", () => {
	it("challenge is base64url(sha256(verifier)) without padding", () => {
		const { verifier, challenge } = createPkce();
		const expected = createHash("sha256")
			.update(verifier)
			.digest("base64")
			.replace(/\+/g, "-")
			.replace(/\//g, "_")
			.replace(/=+$/, "");
		expect(challenge).toBe(expected);
		expect(challenge).not.toContain("=");
		expect(verifier.length).toBeGreaterThanOrEqual(43);
	});
});

describe("buildAuthorizeUrl", () => {
	const base = {
		hostId: "host-1",
		redirectUri: REDIRECT,
		challenge: "chal",
		state: "st",
		nonce: "no",
	};

	it("first sign-in uses the dynamic client and name hint", () => {
		const u = new URL(buildAuthorizeUrl({ ...base, clientId: null }));
		expect(u.origin + u.pathname).toBe(
			"https://auth.openai.com/api/accounts/authorize",
		);
		const p = u.searchParams;
		expect(p.get("response_type")).toBe("code");
		expect(p.get("client_id")).toBe("dynamic_agent_client");
		expect(p.get("agent_name_hint")).toBe("Hydrate");
		expect(p.get("ext_agent_host_id")).toBe("host-1");
		expect(p.get("scope")).toBe(
			"openid profile email offline_access resource.invoke chatgpt.tokens.use.direct",
		);
		expect(p.get("resource")).toBe("https://api.openai.com/v1");
		expect(p.get("code_challenge")).toBe("chal");
		expect(p.get("code_challenge_method")).toBe("S256");
		expect(p.get("state")).toBe("st");
		expect(p.get("nonce")).toBe("no");
		expect(p.get("redirect_uri")).toBe(REDIRECT);
		expect(p.has("login_hint")).toBe(false);
	});

	it("later sign-in uses the saved client id and no name hint", () => {
		const u = new URL(
			buildAuthorizeUrl({
				...base,
				clientId: "oaiapp_abc",
				loginHint: "me@example.com",
			}),
		);
		expect(u.searchParams.get("client_id")).toBe("oaiapp_abc");
		expect(u.searchParams.has("agent_name_hint")).toBe(false);
		expect(u.searchParams.get("ext_agent_host_id")).toBe("host-1");
		expect(u.searchParams.get("login_hint")).toBe("me@example.com");
	});
});

describe("parseCallback", () => {
	const cb = (qs: string) => new URL(`${REDIRECT}?${qs}`);

	it("returns code and issued client id on first sign-in", () => {
		expect(
			parseCallback(cb("code=c1&state=s&client_id=oaiapp_new"), {
				state: "s",
				clientId: null,
			}),
		).toEqual({ code: "c1", clientId: "oaiapp_new" });
	});

	it("uses the expected client id when the callback has none", () => {
		expect(
			parseCallback(cb("code=c1&state=s"), {
				state: "s",
				clientId: "oaiapp_abc",
			}),
		).toEqual({ code: "c1", clientId: "oaiapp_abc" });
	});

	it("rejects a wrong state", () => {
		expect(() =>
			parseCallback(cb("code=c1&state=bad"), { state: "s", clientId: null }),
		).toThrow("Sign-in failed: the reply from ChatGPT did not match. Try again.");
	});

	it("rejects access_denied", () => {
		expect(() =>
			parseCallback(cb("error=access_denied&state=s"), {
				state: "s",
				clientId: null,
			}),
		).toThrow("You declined access in ChatGPT.");
	});

	it("replaces odd error codes from the callback", () => {
		expect(() =>
			parseCallback(cb("error=%3Cb%3Ehi%20there%3C%2Fb%3E&state=s"), {
				state: "s",
				clientId: null,
			}),
		).toThrow("Sign-in failed: unknown_error.");
	});

	it("rejects other errors", () => {
		expect(() =>
			parseCallback(cb("error=server_error&state=s"), {
				state: "s",
				clientId: null,
			}),
		).toThrow("Sign-in failed: server_error.");
	});

	it("rejects a different client id", () => {
		expect(() =>
			parseCallback(cb("code=c1&state=s&client_id=oaiapp_other"), {
				state: "s",
				clientId: "oaiapp_abc",
			}),
		).toThrow(ChatgptAuthError);
	});

	it("rejects a missing code", () => {
		expect(() =>
			parseCallback(cb("state=s"), { state: "s", clientId: null }),
		).toThrow(ChatgptAuthError);
	});
});

describe("exchangeCode", () => {
	it("posts the form fields and no secret", async () => {
		const fetchImpl = vi.fn(async () =>
			jsonResponse({
				access_token: "a",
				refresh_token: "r",
				expires_in: 3600,
			}),
		);
		const tok = await exchangeCode(fetchImpl as unknown as typeof fetch, {
			clientId: "oaiapp_abc",
			code: "c",
			verifier: "v",
			redirectUri: REDIRECT,
		});
		expect(tok.access_token).toBe("a");
		const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
		expect(url).toBe("https://auth.openai.com/api/accounts/oauth/token");
		expect(init.method).toBe("POST");
		const f = formOf(init);
		expect(Object.fromEntries(f.entries())).toEqual({
			grant_type: "authorization_code",
			client_id: "oaiapp_abc",
			code: "c",
			code_verifier: "v",
			redirect_uri: REDIRECT,
			resource: "https://api.openai.com/v1",
		});
	});

	it("replaces odd error codes from the token endpoint", async () => {
		const fetchImpl = vi.fn(async () => jsonResponse({ error: "x".repeat(65) }, 400));
		const err = await caught(
			exchangeCode(fetchImpl as unknown as typeof fetch, {
				clientId: "x",
				code: "c",
				verifier: "v",
				redirectUri: REDIRECT,
			}),
		);
		expect(err.code).toBe("unknown_error");
		expect(err.message).toBe("Sign-in failed: unknown_error.");
	});

	it("throws ChatgptAuthError on failure", async () => {
		const fetchImpl = vi.fn(async () => jsonResponse({ error: "invalid_grant" }, 400));
		await expect(
			exchangeCode(fetchImpl as unknown as typeof fetch, {
				clientId: "x",
				code: "c",
				verifier: "v",
				redirectUri: REDIRECT,
			}),
		).rejects.toBeInstanceOf(ChatgptAuthError);
	});
});

describe("TokenKeeper", () => {
	function setup(initial: ChatgptSession | null, fetchImpl: typeof fetch, nowMs = 2_000_000) {
		let current = initial;
		const order: string[] = [];
		const save = vi.fn(async (s: ChatgptSession | null) => {
			order.push("save");
			current = s;
		});
		const keeper = new TokenKeeper(fetchImpl, () => current, save, () => nowMs);
		return { keeper, save, order, get: () => current };
	}

	it("returns the stored token when it is still fresh", async () => {
		const fetchImpl = vi.fn();
		const { keeper } = setup(
			session({ expiresAt: 2_000_000 + 120_000 }),
			fetchImpl as unknown as typeof fetch,
		);
		expect(await keeper.accessToken()).toBe("at-old");
		expect(fetchImpl).not.toHaveBeenCalled();
	});

	it("refreshes once for two concurrent calls and saves before resolving", async () => {
		let resolveFetch: (r: Response) => void = () => {};
		const fetchImpl = vi.fn(
			() => new Promise<Response>((res) => (resolveFetch = res)),
		);
		const { keeper, save, order } = setup(
			session(),
			fetchImpl as unknown as typeof fetch,
		);
		const p1 = keeper.accessToken().then((t) => (order.push("resolved1"), t));
		const p2 = keeper.accessToken();
		await Promise.resolve();
		resolveFetch(
			jsonResponse({
				access_token: "at-new",
				refresh_token: "rt-new",
				expires_in: 3600,
			}),
		);
		expect(await p1).toBe("at-new");
		expect(await p2).toBe("at-new");
		expect(fetchImpl).toHaveBeenCalledTimes(1);
		expect(order).toEqual(["save", "resolved1"]);
		const saved = save.mock.calls[0][0] as ChatgptSession;
		expect(saved.refreshToken).toBe("rt-new");
		expect(saved.accessToken).toBe("at-new");
		expect(saved.expiresAt).toBe(2_000_000 + 3600 * 1000);
		const f = formOf((fetchImpl.mock.calls[0] as unknown as [string, RequestInit])[1]);
		expect(Object.fromEntries(f.entries())).toEqual({
			grant_type: "refresh_token",
			client_id: "oaiapp_abc",
			refresh_token: "rt-old",
			resource: "https://api.openai.com/v1",
		});
	});

	it("keeps the old refresh token when the response omits one", async () => {
		const fetchImpl = vi.fn(async () =>
			jsonResponse({ access_token: "at-new", expires_in: 3600 }),
		);
		const { keeper, save } = setup(session(), fetchImpl as unknown as typeof fetch);
		await keeper.accessToken();
		expect((save.mock.calls[0][0] as ChatgptSession).refreshToken).toBe("rt-old");
	});

	it("forceRefresh refreshes even when the token is fresh", async () => {
		const fetchImpl = vi.fn(async () =>
			jsonResponse({ access_token: "at-new", refresh_token: "rt-new", expires_in: 3600 }),
		);
		const { keeper } = setup(
			session({ expiresAt: 9_999_999_999 }),
			fetchImpl as unknown as typeof fetch,
		);
		expect(await keeper.forceRefresh()).toBe("at-new");
		expect(fetchImpl).toHaveBeenCalledTimes(1);
	});

	it("does not write the old session back when the user signs out mid-refresh", async () => {
		let resolveFetch: (r: Response) => void = () => {};
		const fetchImpl = vi.fn(
			() => new Promise<Response>((res) => (resolveFetch = res)),
		);
		const { keeper, save } = setup(session(), fetchImpl as unknown as typeof fetch);
		const p = caught(keeper.accessToken());
		await Promise.resolve();
		await save(null);
		save.mockClear();
		resolveFetch(
			jsonResponse({ access_token: "at-new", refresh_token: "rt-new", expires_in: 3600 }),
		);
		const err = await p;
		expect(err.code).toBe("not_signed_in");
		expect(err.reauth).toBe(true);
		expect(save).not.toHaveBeenCalled();
	});

	it("returns the new session's token without writing back when the user signed in again mid-refresh", async () => {
		let resolveFetch: (r: Response) => void = () => {};
		const fetchImpl = vi.fn(
			() => new Promise<Response>((res) => (resolveFetch = res)),
		);
		const { keeper, save } = setup(session(), fetchImpl as unknown as typeof fetch);
		const p = keeper.accessToken();
		await Promise.resolve();
		await save(session({ refreshToken: "rt-fresh-login", accessToken: "at-fresh-login" }));
		save.mockClear();
		resolveFetch(
			jsonResponse({ access_token: "at-new", refresh_token: "rt-new", expires_in: 3600 }),
		);
		expect(await p).toBe("at-fresh-login");
		expect(save).not.toHaveBeenCalled();
	});

	it("signOut clears the saved session", async () => {
		const { keeper, save, get } = setup(session(), vi.fn() as unknown as typeof fetch);
		await keeper.signOut();
		expect(save).toHaveBeenCalledWith(null);
		expect(get()).toBeNull();
	});

	it("forceRefresh skips the refresh when the stored token is not the rejected one", async () => {
		const fetchImpl = vi.fn(async () =>
			jsonResponse({ access_token: "at-new", refresh_token: "rt-new", expires_in: 3600 }),
		);
		const { keeper } = setup(
			session({ expiresAt: 9_999_999_999 }),
			fetchImpl as unknown as typeof fetch,
		);
		expect(await keeper.forceRefresh("at-old")).toBe("at-new");
		expect(await keeper.forceRefresh("at-old")).toBe("at-new");
		expect(fetchImpl).toHaveBeenCalledTimes(1);
	});

	it.each([
		"invalid_grant",
		"refresh_token_reused",
		"refresh_token_invalidated",
		"refresh_token_expired",
		"invalid_refresh_token",
		"token_expired",
	])("clears the session on %s", async (code) => {
		const fetchImpl = vi.fn(async () => jsonResponse({ error: code }, 400));
		const { keeper, save } = setup(session(), fetchImpl as unknown as typeof fetch);
		const err = await caught(keeper.accessToken());
		expect(err).toBeInstanceOf(ChatgptAuthError);
		expect(err.reauth).toBe(true);
		expect(save).toHaveBeenCalledWith(null);
	});

	it("reads the error code from error.code too", async () => {
		const fetchImpl = vi.fn(async () =>
			jsonResponse({ error: { code: "refresh_token_reused" } }, 401),
		);
		const { keeper, save } = setup(session(), fetchImpl as unknown as typeof fetch);
		const err = await caught(keeper.accessToken());
		expect(err.reauth).toBe(true);
		expect(save).toHaveBeenCalledWith(null);
	});

	it("does not clear the session on a 5xx", async () => {
		const fetchImpl = vi.fn(async () => new Response("oops", { status: 503 }));
		const { keeper, save } = setup(session(), fetchImpl as unknown as typeof fetch);
		const err = await caught(keeper.accessToken());
		expect(err).toBeInstanceOf(ChatgptAuthError);
		expect(err.reauth).toBe(false);
		expect(save).not.toHaveBeenCalled();
	});

	it("does not clear the session on a network error", async () => {
		const fetchImpl = vi.fn(async () => {
			throw new Error("ECONNRESET");
		});
		const { keeper, save } = setup(session(), fetchImpl as unknown as typeof fetch);
		const err = await caught(keeper.accessToken());
		expect(err).toBeInstanceOf(ChatgptAuthError);
		expect(err.reauth).toBe(false);
		expect(save).not.toHaveBeenCalled();
	});

	it("allows a new refresh after a failed one", async () => {
		const fetchImpl = vi
			.fn()
			.mockResolvedValueOnce(new Response("oops", { status: 503 }))
			.mockResolvedValueOnce(
				jsonResponse({ access_token: "at-new", expires_in: 3600 }),
			);
		const { keeper } = setup(session(), fetchImpl as unknown as typeof fetch);
		await keeper.accessToken().catch(() => undefined);
		expect(await keeper.accessToken()).toBe("at-new");
	});

	it("throws not_signed_in when nothing is stored", async () => {
		const fetchImpl = vi.fn();
		const { keeper } = setup(null, fetchImpl as unknown as typeof fetch);
		const err = await caught(keeper.accessToken());
		expect(err).toBeInstanceOf(ChatgptAuthError);
		expect(err.code).toBe("not_signed_in");
		expect(err.reauth).toBe(true);
		expect(err.message).toBe("Sign in with ChatGPT in Settings → Hydrate.");
	});
});

describe("revoke", () => {
	it("posts the refresh token to the discovered revocation endpoint", async () => {
		const fetchImpl = vi.fn(async (url: string) => {
			if (url.endsWith("/.well-known/openid-configuration")) {
				return jsonResponse({ revocation_endpoint: "https://auth.openai.com/revoke" });
			}
			return new Response("", { status: 200 });
		});
		await revoke(fetchImpl as unknown as typeof fetch, session());
		expect(fetchImpl).toHaveBeenCalledTimes(2);
		const [url, init] = fetchImpl.mock.calls[1] as unknown as [string, RequestInit];
		expect(url).toBe("https://auth.openai.com/revoke");
		expect(Object.fromEntries(formOf(init).entries())).toEqual({
			token: "rt-old",
			token_type_hint: "refresh_token",
			client_id: "oaiapp_abc",
		});
	});

	it("does not post the token to a revocation endpoint off auth.openai.com or without https", async () => {
		for (const endpoint of [
			"https://evil.example/revoke",
			"http://auth.openai.com/revoke",
			"https://auth.openai.com.evil.example/revoke",
			"not a url",
		]) {
			const fetchImpl = vi.fn(async () => jsonResponse({ revocation_endpoint: endpoint }));
			await revoke(fetchImpl as unknown as typeof fetch, session());
			expect(fetchImpl).toHaveBeenCalledTimes(1);
		}
	});

	it("does nothing when discovery has no revocation endpoint", async () => {
		const fetchImpl = vi.fn(async () => jsonResponse({}));
		await revoke(fetchImpl as unknown as typeof fetch, session());
		expect(fetchImpl).toHaveBeenCalledTimes(1);
	});
});
