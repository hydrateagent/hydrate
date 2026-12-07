// @vitest-environment node
import http from "http";
import net from "net";
import { describe, expect, it, vi } from "vitest";
import { ChatgptAuthError } from "./chatgptAuth";
import { signInWithChatgpt } from "./chatgptSignIn";

(globalThis as { window?: unknown }).window ??= globalThis;

function get(url: string): Promise<number> {
	return new Promise((resolve, reject) => {
		http.get(url, (res) => {
			res.resume();
			res.on("end", () => resolve(res.statusCode ?? 0));
		}).on("error", reject);
	});
}

function freePort(): Promise<number> {
	return new Promise((resolve) => {
		const srv = net.createServer();
		srv.listen(0, "127.0.0.1", () => {
			const p = (srv.address() as net.AddressInfo).port;
			srv.close(() => resolve(p));
		});
	});
}

function b64url(o: unknown): string {
	return Buffer.from(JSON.stringify(o)).toString("base64url");
}

function idToken(claims: Record<string, unknown>): string {
	return `${b64url({ alg: "none" })}.${b64url(claims)}.sig`;
}

interface Opts {
	callback?: (q: URLSearchParams) => Record<string, string>;
	token?: (nonce: string) => Record<string, unknown>;
	status?: number;
}

function setup(o: Opts = {}) {
	const bodies: URLSearchParams[] = [];
	const fetchImpl = vi.fn(async (_u: unknown, init?: RequestInit) => {
		bodies.push(new URLSearchParams(init?.body as string));
		const nonce = seen.nonce;
		const body = (o.token ?? defaultToken)(nonce);
		return new Response(JSON.stringify(body), { status: o.status ?? 200 });
	});
	const seen = { nonce: "", url: "" };
	const defaultToken = (nonce: string) => ({
		access_token: "AT",
		refresh_token: "RT",
		expires_in: 3600,
		scope: "openid chatgpt.tokens.use.direct",
		id_token: idToken({ email: "a@b.co", nonce }),
	});
	let listenerUp: boolean | null = null;
	const openBrowser = (url: string) => {
		const u = new URL(url);
		seen.url = url;
		seen.nonce = u.searchParams.get("nonce") ?? "";
		const redirect = u.searchParams.get("redirect_uri") ?? "";
		const cb = new URL(redirect);
		const extra = (
			o.callback ??
			((q) => ({
				code: "CODE",
				state: q.get("state") ?? "",
				client_id: "oaiapp_123",
			}))
		)(u.searchParams);
		for (const [k, v] of Object.entries(extra)) cb.searchParams.set(k, v);
		// Listener must already accept connections when the browser opens.
		get(cb.toString()).then(
			() => (listenerUp = true),
			() => (listenerUp = false),
		);
	};
	return { fetchImpl, openBrowser, bodies, seen, up: () => listenerUp };
}

const saved = { clientId: null, hostId: "urn:uuid:host-1" };

describe("signInWithChatgpt", () => {
	it("completes the flow and returns a session", async () => {
		const s = setup();
		const before = Date.now();
		const session = await signInWithChatgpt(
			{
				fetchImpl: s.fetchImpl as unknown as typeof fetch,
				openBrowser: s.openBrowser,
				saved,
				ports: [await freePort()],
			},
			new AbortController().signal,
		);
		await vi.waitFor(() => expect(s.up()).toBe(true));
		expect(session.clientId).toBe("oaiapp_123");
		expect(session.hostId).toBe("urn:uuid:host-1");
		expect(session.accessToken).toBe("AT");
		expect(session.refreshToken).toBe("RT");
		expect(session.email).toBe("a@b.co");
		expect(session.idToken).toBeTruthy();
		expect(session.expiresAt).toBeGreaterThanOrEqual(before + 3600_000);
		expect(session.expiresAt).toBeLessThanOrEqual(Date.now() + 3600_000);
		const u = new URL(s.seen.url);
		expect(u.searchParams.get("client_id")).toBe("dynamic_agent_client");
		expect(u.searchParams.get("redirect_uri")).toMatch(
			/^http:\/\/127\.0\.0\.1:\d+\/auth\/callback$/,
		);
		expect(s.bodies[0].get("client_id")).toBe("oaiapp_123");
		expect(s.bodies[0].get("code")).toBe("CODE");
	});

	it("uses the saved client id and sends the email as login_hint", async () => {
		const s = setup({
			callback: (q) => ({ code: "C", state: q.get("state") ?? "" }),
		});
		await signInWithChatgpt(
			{
				fetchImpl: s.fetchImpl as unknown as typeof fetch,
				openBrowser: s.openBrowser,
				saved: {
					clientId: "oaiapp_9",
					hostId: "urn:uuid:h",
					email: "x@y.z",
				},
				ports: [await freePort()],
			},
			new AbortController().signal,
		);
		const u = new URL(s.seen.url);
		expect(u.searchParams.get("client_id")).toBe("oaiapp_9");
		expect(u.searchParams.get("login_hint")).toBe("x@y.z");
		expect(s.bodies[0].get("client_id")).toBe("oaiapp_9");
	});

	it("rejects a callback with the wrong state", async () => {
		const s = setup({ callback: () => ({ code: "C", state: "bad" }) });
		await expect(
			signInWithChatgpt(
				{
					fetchImpl: s.fetchImpl as unknown as typeof fetch,
					openBrowser: s.openBrowser,
					saved,
					ports: [await freePort()],
				},
				new AbortController().signal,
			),
		).rejects.toMatchObject({ code: "state_mismatch" });
		expect(s.fetchImpl).not.toHaveBeenCalled();
	});

	it("reports a declined consent", async () => {
		const s = setup({
			callback: (q) => ({
				error: "access_denied",
				state: q.get("state") ?? "",
			}),
		});
		await expect(
			signInWithChatgpt(
				{
					fetchImpl: s.fetchImpl as unknown as typeof fetch,
					openBrowser: s.openBrowser,
					saved,
					ports: [await freePort()],
				},
				new AbortController().signal,
			),
		).rejects.toMatchObject({ code: "access_denied" });
	});

	it("rejects when the plan scope is missing", async () => {
		const s = setup({
			token: (nonce) => ({
				access_token: "AT",
				refresh_token: "RT",
				expires_in: 3600,
				scope: "openid profile",
				id_token: idToken({ nonce }),
			}),
		});
		const p = signInWithChatgpt(
			{
				fetchImpl: s.fetchImpl as unknown as typeof fetch,
				openBrowser: s.openBrowser,
				saved,
				ports: [await freePort()],
			},
			new AbortController().signal,
		);
		await expect(p).rejects.toMatchObject({
			code: "plan_scope_missing",
			message:
				"ChatGPT did not grant plan access. Try again and allow it.",
		});
	});

	it("accepts a token response with no scope field", async () => {
		const s = setup({
			token: (nonce) => ({
				access_token: "AT",
				refresh_token: "RT",
				expires_in: 60,
				id_token: idToken({ nonce }),
			}),
		});
		const session = await signInWithChatgpt(
			{
				fetchImpl: s.fetchImpl as unknown as typeof fetch,
				openBrowser: s.openBrowser,
				saved,
				ports: [await freePort()],
			},
			new AbortController().signal,
		);
		expect(session.email).toBeUndefined();
	});

	it("rejects an ID token with a different nonce", async () => {
		const s = setup({
			token: () => ({
				access_token: "AT",
				refresh_token: "RT",
				expires_in: 3600,
				scope: "chatgpt.tokens.use.direct",
				id_token: idToken({ nonce: "other", email: "a@b.co" }),
			}),
		});
		await expect(
			signInWithChatgpt(
				{
					fetchImpl: s.fetchImpl as unknown as typeof fetch,
					openBrowser: s.openBrowser,
					saved,
					ports: [await freePort()],
				},
				new AbortController().signal,
			),
		).rejects.toMatchObject({
			code: "nonce_mismatch",
			message:
				"Sign-in failed: the reply from ChatGPT did not match. Try again.",
		});
	});

	it("does not fail when the ID token cannot be decoded", async () => {
		const s = setup({
			token: () => ({
				access_token: "AT",
				refresh_token: "RT",
				expires_in: 3600,
				scope: "chatgpt.tokens.use.direct",
				id_token: "garbage",
			}),
		});
		const session = await signInWithChatgpt(
			{
				fetchImpl: s.fetchImpl as unknown as typeof fetch,
				openBrowser: s.openBrowser,
				saved,
				ports: [await freePort()],
			},
			new AbortController().signal,
		);
		expect(session.email).toBeUndefined();
		expect(session.accessToken).toBe("AT");
	});

	it("is cancelled by the abort signal and closes the listener", async () => {
		const ac = new AbortController();
		const port = await freePort();
		let redirect = "";
		const p = signInWithChatgpt(
			{
				fetchImpl: vi.fn() as unknown as typeof fetch,
				openBrowser: (url) => {
					redirect =
						new URL(url).searchParams.get("redirect_uri") ?? "";
					ac.abort();
				},
				saved,
				ports: [await freePort()],
			},
			ac.signal,
		);
		await expect(p).rejects.toBeInstanceOf(ChatgptAuthError);
		await expect(p).rejects.toThrow("Sign-in was cancelled.");
		await expect(get(redirect)).rejects.toThrow();
	});

	it("does not open the browser when already aborted", async () => {
		const ac = new AbortController();
		ac.abort();
		const port = await freePort();
		const openBrowser = vi.fn();
		await expect(
			signInWithChatgpt(
				{
					fetchImpl: vi.fn() as unknown as typeof fetch,
					openBrowser,
					saved,
					ports: [port],
				},
				ac.signal,
			),
		).rejects.toMatchObject({
			code: "cancelled",
			message: "Sign-in was cancelled.",
		});
		expect(openBrowser).not.toHaveBeenCalled();
		await expect(
			get(`http://127.0.0.1:${port}/auth/callback`),
		).rejects.toThrow();
	});

	it("rejects a decodable ID token with no nonce", async () => {
		const s = setup({
			token: () => ({
				access_token: "AT",
				refresh_token: "RT",
				expires_in: 3600,
				scope: "chatgpt.tokens.use.direct",
				id_token: idToken({ email: "a@b.co" }),
			}),
		});
		await expect(
			signInWithChatgpt(
				{
					fetchImpl: s.fetchImpl as unknown as typeof fetch,
					openBrowser: s.openBrowser,
					saved,
					ports: [await freePort()],
				},
				new AbortController().signal,
			),
		).rejects.toMatchObject({ code: "nonce_mismatch" });
	});

	it("rejects a non-string scope", async () => {
		const s = setup({
			token: (nonce) => ({
				access_token: "AT",
				refresh_token: "RT",
				expires_in: 3600,
				scope: ["chatgpt.tokens.use.direct"],
				id_token: idToken({ nonce }),
			}),
		});
		await expect(
			signInWithChatgpt(
				{
					fetchImpl: s.fetchImpl as unknown as typeof fetch,
					openBrowser: s.openBrowser,
					saved,
					ports: [await freePort()],
				},
				new AbortController().signal,
			),
		).rejects.toMatchObject({ code: "plan_scope_missing" });
	});
});
