import { randomBytes } from "crypto";
import {
	ChatgptAuthError,
	buildAuthorizeUrl,
	createPkce,
	exchangeCode,
	parseCallback,
	type ChatgptSession,
} from "./chatgptAuth";
import { startLoopback } from "./loopback";

const PORTS = [1455, 1456, 1457, 1458, 1459];
const TIMEOUT_MS = 5 * 60_000;
const PLAN_SCOPE = "chatgpt.tokens.use.direct";

export interface SignInDeps {
	fetchImpl: typeof fetch;
	openBrowser: (url: string) => void;
	saved: { clientId: string | null; hostId: string; email?: string };
	ports?: number[];
}

function randomToken(): string {
	return randomBytes(24).toString("base64url");
}

/** Display-only decode: the signature is not checked. */
function decodeIdToken(
	token: string | undefined,
): { email?: string; nonce?: string } | null {
	if (!token) return null;
	try {
		const payload = token.split(".")[1];
		if (!payload) return null;
		const json: unknown = JSON.parse(
			Buffer.from(payload, "base64url").toString("utf8"),
		);
		if (typeof json !== "object" || json === null) return null;
		const c = json as { email?: unknown; nonce?: unknown };
		return {
			email: typeof c.email === "string" ? c.email : undefined,
			nonce: typeof c.nonce === "string" ? c.nonce : undefined,
		};
	} catch {
		return null;
	}
}

export async function signInWithChatgpt(
	deps: SignInDeps,
	signal: AbortSignal,
): Promise<ChatgptSession> {
	const { saved } = deps;
	const loopback = await startLoopback({
		ports: deps.ports ?? PORTS,
		path: "/auth/callback",
		timeoutMs: TIMEOUT_MS,
		signal,
	});
	try {
		if (signal.aborted) {
			throw new ChatgptAuthError("cancelled", "Sign-in was cancelled.");
		}
		const pkce = createPkce();
		const state = randomToken();
		const nonce = randomToken();
		const authorizeUrl = buildAuthorizeUrl({
			clientId: saved.clientId,
			hostId: saved.hostId,
			redirectUri: loopback.redirectUri,
			challenge: pkce.challenge,
			state,
			nonce,
			loginHint: saved.clientId && saved.email ? saved.email : undefined,
		});
		// The listener is up; now the browser may open.
		deps.openBrowser(authorizeUrl);

		const callbackUrl = await loopback.result;
		const { code, clientId } = parseCallback(callbackUrl, {
			state,
			clientId: saved.clientId,
		});
		const tokens = await exchangeCode(deps.fetchImpl, {
			clientId,
			code,
			verifier: pkce.verifier,
			redirectUri: loopback.redirectUri,
		});

		const scope = tokens.scope;
		if (
			scope !== undefined &&
			(typeof scope !== "string" ||
				!scope.split(/\s+/).includes(PLAN_SCOPE))
		) {
			throw new ChatgptAuthError(
				"plan_scope_missing",
				"ChatGPT did not grant plan access. Try again and allow it.",
			);
		}
		const claims = decodeIdToken(tokens.id_token);
		if (claims && claims.nonce !== nonce) {
			throw new ChatgptAuthError(
				"nonce_mismatch",
				"Sign-in failed: the reply from ChatGPT did not match. Try again.",
			);
		}
		return {
			clientId,
			hostId: saved.hostId,
			refreshToken: tokens.refresh_token,
			accessToken: tokens.access_token,
			expiresAt: Date.now() + tokens.expires_in * 1000,
			email: claims?.email,
			idToken: tokens.id_token,
		};
	} finally {
		loopback.close();
	}
}
