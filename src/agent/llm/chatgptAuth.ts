import { createHash, randomBytes, randomUUID } from "crypto";

export const OPENAI_AUTH_HOST = "https://auth.openai.com";
export const CHATGPT_AUTHORIZE_URL = `${OPENAI_AUTH_HOST}/api/accounts/authorize`;
export const CHATGPT_TOKEN_URL = `${OPENAI_AUTH_HOST}/api/accounts/oauth/token`;
export const CHATGPT_DISCOVERY_URL = `${OPENAI_AUTH_HOST}/.well-known/openid-configuration`;
export const CHATGPT_SCOPE =
	"openid profile email offline_access resource.invoke chatgpt.tokens.use.direct";
export const CHATGPT_RESOURCE = "https://api.openai.com/v1";
export const DYNAMIC_CLIENT_ID = "dynamic_agent_client";
export const AGENT_NAME_HINT = "Hydrate";

const REFRESH_MARGIN_MS = 60_000;

const REAUTH_CODES = new Set([
	"invalid_grant",
	"refresh_token_reused",
	"refresh_token_invalidated",
	"refresh_token_expired",
	"invalid_refresh_token",
	"token_expired",
]);

export interface ChatgptSession {
	clientId: string;
	hostId: string;
	refreshToken: string;
	accessToken: string;
	expiresAt: number;
	email?: string;
	idToken?: string;
}

export interface TokenResponse {
	access_token: string;
	refresh_token: string;
	expires_in: number;
	id_token?: string;
	token_type?: string;
	scope?: string;
}

export class ChatgptAuthError extends Error {
	code: string;
	reauth: boolean;
	constructor(code: string, message: string, reauth = false) {
		super(message);
		this.name = "ChatgptAuthError";
		this.code = code;
		this.reauth = reauth;
	}
}

export function newHostId(): string {
	return `urn:uuid:${randomUUID()}`;
}

function base64url(buf: Buffer): string {
	return buf
		.toString("base64")
		.replace(/\+/g, "-")
		.replace(/\//g, "_")
		.replace(/=+$/, "");
}

export function createPkce(): { verifier: string; challenge: string } {
	const verifier = base64url(randomBytes(32));
	const challenge = base64url(createHash("sha256").update(verifier).digest());
	return { verifier, challenge };
}

export function buildAuthorizeUrl(p: {
	clientId: string | null;
	hostId: string;
	redirectUri: string;
	challenge: string;
	state: string;
	nonce: string;
	loginHint?: string;
}): string {
	const q = new URLSearchParams();
	q.set("response_type", "code");
	q.set("client_id", p.clientId ?? DYNAMIC_CLIENT_ID);
	q.set("redirect_uri", p.redirectUri);
	q.set("scope", CHATGPT_SCOPE);
	q.set("code_challenge", p.challenge);
	q.set("code_challenge_method", "S256");
	q.set("state", p.state);
	q.set("nonce", p.nonce);
	q.set("resource", CHATGPT_RESOURCE);
	q.set("ext_agent_host_id", p.hostId);
	if (p.clientId === null) q.set("agent_name_hint", AGENT_NAME_HINT);
	if (p.loginHint) q.set("login_hint", p.loginHint);
	return `${CHATGPT_AUTHORIZE_URL}?${q.toString()}`;
}

export function parseCallback(
	url: URL,
	expected: { state: string; clientId: string | null },
): { code: string; clientId: string } {
	const q = url.searchParams;
	if (q.get("state") !== expected.state) {
		throw new ChatgptAuthError(
			"state_mismatch",
			"Sign-in failed: the reply from ChatGPT did not match. Try again.",
		);
	}
	const rawError = q.get("error");
	if (rawError) {
		const error = safeCode(rawError);
		if (error === "access_denied") {
			throw new ChatgptAuthError(
				"access_denied",
				"You declined access in ChatGPT.",
			);
		}
		throw new ChatgptAuthError(error, `Sign-in failed: ${error}.`);
	}
	const code = q.get("code");
	if (!code) {
		throw new ChatgptAuthError(
			"missing_code",
			"Sign-in failed: ChatGPT did not return a code. Try again.",
		);
	}
	const returned = q.get("client_id");
	let clientId: string;
	if (expected.clientId === null) {
		if (!returned) {
			throw new ChatgptAuthError(
				"missing_client_id",
				"Sign-in failed: ChatGPT did not return an app id. Try again.",
			);
		}
		clientId = returned;
	} else {
		if (returned && returned !== expected.clientId) {
			throw new ChatgptAuthError(
				"client_id_mismatch",
				"Sign-in failed: ChatGPT returned a different app id. Try again.",
			);
		}
		clientId = expected.clientId;
	}
	return { code, clientId };
}

function safeCode(v: string): string {
	return /^[\w.-]{1,64}$/.test(v) ? v : "unknown_error";
}

function formBody(fields: Record<string, string>): string {
	return new URLSearchParams(fields).toString();
}

function postForm(
	fetchImpl: typeof fetch,
	url: string,
	fields: Record<string, string>,
): Promise<Response> {
	return fetchImpl(url, {
		method: "POST",
		headers: {
			"Content-Type": "application/x-www-form-urlencoded",
			Accept: "application/json",
		},
		body: formBody(fields),
	});
}

async function readErrorCode(res: Response): Promise<string | undefined> {
	try {
		const body = (await res.json()) as {
			error?: string | { code?: string };
		};
		if (typeof body.error === "string") return safeCode(body.error);
		if (body.error && typeof body.error.code === "string") {
			return safeCode(body.error.code);
		}
	} catch {
		// Non-JSON body: no error code.
	}
	return undefined;
}

function isTokenResponse(
	v: unknown,
): v is Omit<TokenResponse, "refresh_token"> & { refresh_token?: string } {
	return (
		typeof v === "object" &&
		v !== null &&
		typeof (v as { access_token?: unknown }).access_token === "string" &&
		typeof (v as { expires_in?: unknown }).expires_in === "number"
	);
}

export async function exchangeCode(
	fetchImpl: typeof fetch,
	p: { clientId: string; code: string; verifier: string; redirectUri: string },
): Promise<TokenResponse> {
	let res: Response;
	try {
		res = await postForm(fetchImpl, CHATGPT_TOKEN_URL, {
			grant_type: "authorization_code",
			client_id: p.clientId,
			code: p.code,
			code_verifier: p.verifier,
			redirect_uri: p.redirectUri,
			resource: CHATGPT_RESOURCE,
		});
	} catch {
		throw new ChatgptAuthError(
			"network",
			"Sign-in failed: could not reach ChatGPT. Try again.",
		);
	}
	if (!res.ok) {
		const code = (await readErrorCode(res)) ?? `http_${res.status}`;
		throw new ChatgptAuthError(code, `Sign-in failed: ${code}.`);
	}
	const body: unknown = await res.json().catch(() => null);
	if (!isTokenResponse(body) || typeof body.refresh_token !== "string") {
		throw new ChatgptAuthError(
			"bad_token_response",
			"Sign-in failed: ChatGPT sent an unexpected reply. Try again.",
		);
	}
	return body as TokenResponse;
}

export class TokenKeeper {
	private inFlight: Promise<string> | null = null;

	constructor(
		private readonly fetchImpl: typeof fetch,
		private readonly load: () => ChatgptSession | null,
		private readonly save: (s: ChatgptSession | null) => Promise<void>,
		private readonly now: () => number = Date.now,
	) {}

	async accessToken(): Promise<string> {
		if (this.inFlight) return this.inFlight;
		const s = this.requireSession();
		if (s.expiresAt - this.now() >= REFRESH_MARGIN_MS) return s.accessToken;
		return this.refresh();
	}

	/**
	 * Call after a 401. Pass the access token the server rejected: if another
	 * caller already replaced it, the stored token is returned without a refresh.
	 */
	async forceRefresh(rejectedToken?: string): Promise<string> {
		if (this.inFlight) return this.inFlight;
		const s = this.requireSession();
		if (rejectedToken !== undefined && s.accessToken !== rejectedToken) {
			return s.accessToken;
		}
		return this.refresh();
	}

	/** Clears the saved session, so settings show the user as signed out. */
	async signOut(): Promise<void> {
		await this.save(null);
	}

	private requireSession(): ChatgptSession {
		const s = this.load();
		if (!s) {
			throw new ChatgptAuthError(
				"not_signed_in",
				"Sign in with ChatGPT in Settings → Hydrate.",
				true,
			);
		}
		return s;
	}

	private refresh(): Promise<string> {
		const p = this.doRefresh().finally(() => {
			if (this.inFlight === p) this.inFlight = null;
		});
		this.inFlight = p;
		return p;
	}

	private async doRefresh(): Promise<string> {
		const s = this.requireSession();
		let res: Response;
		try {
			res = await postForm(this.fetchImpl, CHATGPT_TOKEN_URL, {
				grant_type: "refresh_token",
				client_id: s.clientId,
				refresh_token: s.refreshToken,
				resource: CHATGPT_RESOURCE,
			});
		} catch {
			throw new ChatgptAuthError(
				"network",
				"Could not reach ChatGPT to renew sign-in. Try again.",
			);
		}
		if (!res.ok) {
			const code = await readErrorCode(res);
			if (code && REAUTH_CODES.has(code)) {
				await this.save(null);
				throw new ChatgptAuthError(
					code,
					"ChatGPT sign-in expired. Sign in with ChatGPT in Settings → Hydrate.",
					true,
				);
			}
			throw new ChatgptAuthError(
				code ?? `http_${res.status}`,
				"Could not renew ChatGPT sign-in. Try again.",
			);
		}
		const body: unknown = await res.json().catch(() => null);
		if (!isTokenResponse(body)) {
			throw new ChatgptAuthError(
				"bad_token_response",
				"Could not renew ChatGPT sign-in. Try again.",
			);
		}
		const current = this.load();
		if (!current) {
			throw new ChatgptAuthError(
				"not_signed_in",
				"Sign in with ChatGPT in Settings → Hydrate.",
				true,
			);
		}
		if (current.refreshToken !== s.refreshToken || current.clientId !== s.clientId) {
			// The user signed in again during the refresh: use the new session as it is.
			return current.accessToken;
		}
		const next: ChatgptSession = {
			...s,
			accessToken: body.access_token,
			refreshToken: body.refresh_token || s.refreshToken,
			expiresAt: this.now() + body.expires_in * 1000,
			idToken: body.id_token ?? s.idToken,
		};
		await this.save(next);
		return next.accessToken;
	}
}

/** True for an https URL on the auth host (the only place a token may go). */
function isAuthHostUrl(raw: string): boolean {
	try {
		const u = new URL(raw);
		return u.protocol === "https:" && u.host === new URL(OPENAI_AUTH_HOST).host;
	} catch {
		return false;
	}
}

/** Best effort: asks ChatGPT to revoke the refresh token. Never throws. */
export async function revoke(
	fetchImpl: typeof fetch,
	s: ChatgptSession,
): Promise<void> {
	try {
		const disc = await fetchImpl(CHATGPT_DISCOVERY_URL, {
			headers: { Accept: "application/json" },
		});
		if (!disc.ok) return;
		const meta = (await disc.json()) as { revocation_endpoint?: unknown };
		const endpoint = meta.revocation_endpoint;
		if (typeof endpoint !== "string" || !isAuthHostUrl(endpoint)) return;
		await postForm(fetchImpl, endpoint, {
			token: s.refreshToken,
			token_type_hint: "refresh_token",
			client_id: s.clientId,
		});
	} catch {
		// Local sign-out proceeds even if revocation fails.
	}
}
