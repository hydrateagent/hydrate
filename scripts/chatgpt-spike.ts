/**
 * Live spike for "Sign in with ChatGPT" (dev only, never bundled).
 *
 * Run (from the plugin repo root):
 *
 *   npx esbuild scripts/chatgpt-spike.ts --bundle --platform=node --target=es2022 --outfile=/tmp/hydrate-chatgpt-spike.cjs && node /tmp/hydrate-chatgpt-spike.cjs
 *
 * Opens the system browser for consent, then checks the plan's inference rules.
 * Prints only status codes, error codes, model slugs and pass/fail. Tokens stay in memory.
 */
import * as http from "http";
import { createHash, randomBytes, randomUUID } from "crypto";
import { execFile } from "child_process";

const AUTH = "https://auth.openai.com";
const API = "https://api.openai.com/v1";
const SCOPE = "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct";
const PORT = 1455;
const REDIRECT = `http://127.0.0.1:${PORT}/auth/callback`;
const PNG_B64 =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";
const IMG = `data:image/png;base64,${PNG_B64}`;

const b64url = (b: Buffer) => b.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const results: Record<string, string> = {};
const record = (k: string, v: string) => {
	results[k] = v;
	console.log(`${k}: ${v}`);
};

async function errCode(res: Response): Promise<string> {
	const text = await res.text().catch(() => "");
	try {
		const j = JSON.parse(text) as { error?: { code?: string; type?: string; param?: string; message?: string } | string };
		if (typeof j.error === "string") return j.error;
		const e = j.error;
		return `${e?.code ?? e?.type ?? "?"}${e?.param ? ` param=${e.param}` : ""}${e?.message ? ` msg=${e.message.slice(0, 160)}` : ""}`;
	} catch {
		return text.slice(0, 160).replace(/[A-Za-z0-9_-]{40,}/g, "<redacted>");
	}
}

function waitForCallback(state: string): Promise<URL> {
	return new Promise((resolve, reject) => {
		const server = http.createServer((req, res) => {
			const url = new URL(req.url ?? "/", REDIRECT);
			if (url.pathname !== "/auth/callback") {
				res.writeHead(404).end();
				return;
			}
			res.writeHead(200, { "content-type": "text/html" }).end("<p>Hydrate spike is connected. You can close this tab.</p>");
			server.close();
			if (url.searchParams.get("state") !== state) reject(new Error("state mismatch"));
			else resolve(url);
		});
		server.on("error", reject);
		server.listen(PORT, "127.0.0.1");
		setTimeout(() => {
			server.close();
			reject(new Error("timed out after 10 minutes"));
		}, 600_000).unref();
	});
}

async function postForm(path: string, fields: Record<string, string>): Promise<Response> {
	return fetch(`${AUTH}${path}`, {
		method: "POST",
		headers: { "content-type": "application/x-www-form-urlencoded" },
		body: new URLSearchParams(fields).toString(),
		signal: AbortSignal.timeout(30_000),
	});
}

interface Item { type: string; [k: string]: unknown }

/** POST /responses with stream:true; returns status, error code or the completed output items. */
async function respond(token: string, body: Record<string, unknown>): Promise<{ status: number; error?: string; output?: Item[] }> {
	const res = await fetch(`${API}/responses`, {
		method: "POST",
		headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
		body: JSON.stringify({ ...body, store: false, stream: true }),
		signal: AbortSignal.timeout(120_000),
	});
	if (!res.ok) return { status: res.status, error: await errCode(res) };
	const text = await res.text();
	let output: Item[] | undefined;
	let error: string | undefined;
	for (const block of text.split(/\n\n/)) {
		const data = block.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).join("\n");
		if (!data || data === "[DONE]") continue;
		try {
			const ev = JSON.parse(data) as { type?: string; response?: { output?: Item[]; error?: { code?: string } }; error?: { code?: string } };
			if (ev.type === "response.completed") output = ev.response?.output;
			if (ev.type === "response.failed") error = ev.response?.error?.code ?? "response.failed";
			if (ev.type === "error") error = ev.error?.code ?? "error";
		} catch {
			// ignore
		}
	}
	return { status: res.status, error, output };
}

async function main() {
	const hostId = `urn:uuid:${randomUUID()}`;
	const verifier = b64url(randomBytes(32));
	const challenge = b64url(createHash("sha256").update(verifier).digest());
	const state = b64url(randomBytes(16));
	const nonce = b64url(randomBytes(16));

	const authorize = new URL(`${AUTH}/api/accounts/authorize`);
	for (const [k, v] of Object.entries({
		response_type: "code",
		client_id: "dynamic_agent_client",
		redirect_uri: REDIRECT,
		scope: SCOPE,
		code_challenge: challenge,
		code_challenge_method: "S256",
		state,
		nonce,
		resource: API,
		agent_name_hint: "Hydrate",
		ext_agent_host_id: hostId,
	})) authorize.searchParams.set(k, v);

	const cb = waitForCallback(state);
	console.log(`\nOpen this URL and approve:\n${authorize.toString()}\n`);
	execFile("open", [authorize.toString()], () => undefined);

	const url = await cb;
	if (url.searchParams.get("error")) {
		record("consent", `error=${url.searchParams.get("error")}`);
		return;
	}
	const code = url.searchParams.get("code") ?? "";
	const clientId = url.searchParams.get("client_id") ?? "";
	record("callback client_id prefix", clientId ? clientId.slice(0, 7) : "MISSING");

	const tok = await postForm("/api/accounts/oauth/token", {
		grant_type: "authorization_code",
		client_id: clientId,
		code,
		code_verifier: verifier,
		redirect_uri: REDIRECT,
		resource: API,
	});
	if (!tok.ok) {
		record("code exchange (authorization_code)", `FAIL ${tok.status} ${await errCode(tok)}`);
		return;
	}
	const t = (await tok.json()) as { access_token: string; refresh_token: string; expires_in: number; id_token?: string };
	record("code exchange (authorization_code)", `PASS expires_in=${t.expires_in} refresh=${t.refresh_token ? "yes" : "no"} id_token=${t.id_token ? "yes" : "no"}`);
	let access = t.access_token;

	const m = await fetch(`${API}/models`, { headers: { authorization: `Bearer ${access}` }, signal: AbortSignal.timeout(30_000) });
	let model = "gpt-6-luna";
	if (!m.ok) {
		record("GET /v1/models", `FAIL ${m.status} ${await errCode(m)}`);
	} else {
		const j = (await m.json()) as Record<string, unknown>;
		const list = (Array.isArray(j.models) ? j.models : Array.isArray(j.data) ? j.data : []) as Record<string, unknown>[];
		record("GET /v1/models top keys", Object.keys(j).join(","));
		record("GET /v1/models entry keys", list[0] ? Object.keys(list[0]).join(",") : "(empty)");
		const listed = list.filter((e) => e.visibility === undefined || e.visibility === "list");
		record("models", listed.map((e) => `${String(e.slug ?? e.id)}${e.visibility ? `[${String(e.visibility)}]` : ""}`).join(" "));
		const first = listed[0];
		if (first) model = String(first.slug ?? first.id);
	}
	record("model used", model);

	const tools = [{ type: "function", name: "read_image", description: "Return the image the user mentioned.", parameters: { type: "object", properties: {}, additionalProperties: false } }];
	const input: unknown[] = [
		{ role: "developer", content: "You are a test assistant. Call read_image before answering." },
		{ role: "user", content: [{ type: "input_text", text: "Look at this image, then call read_image." }, { type: "input_image", image_url: IMG }] },
	];
	const base = { model, tools, tool_choice: "required", reasoning: { effort: "low" } };

	let r1 = await respond(access, { ...base, input, include: ["reasoning.encrypted_content"] });
	record("responses + include encrypted_content + image", r1.error ? `FAIL ${r1.status} ${r1.error}` : `PASS ${r1.status}`);
	if (r1.error) {
		r1 = await respond(access, { ...base, input });
		record("responses without include", r1.error ? `FAIL ${r1.status} ${r1.error}` : `PASS ${r1.status}`);
	}
	const sys = await respond(access, { model, input: [{ role: "system", content: "Say hi." }, { role: "user", content: "hi" }] });
	record("system-role input item", sys.error ? `REJECTED ${sys.status} ${sys.error}` : `accepted ${sys.status}`);

	const out = r1.output ?? [];
	const reasoning = out.find((i) => i.type === "reasoning");
	const call = out.find((i) => i.type === "function_call");
	record("reasoning item has encrypted_content", reasoning?.encrypted_content ? "yes" : "no");
	if (call) {
		const replay = [...input, ...(reasoning ? [reasoning] : []), call];
		const r2 = await respond(access, {
			model,
			tools,
			include: ["reasoning.encrypted_content"],
			reasoning: { effort: "low" },
			input: [...replay, { type: "function_call_output", call_id: call.call_id, output: [{ type: "input_image", image_url: IMG }] }],
		});
		record("function_call_output with image (+ replayed reasoning)", r2.error ? `FAIL ${r2.status} ${r2.error}` : `PASS ${r2.status}`);
		if (r2.error) {
			const r3 = await respond(access, {
				model,
				tools,
				input: [...input, call, { type: "function_call_output", call_id: call.call_id, output: "ok" }, { role: "user", content: [{ type: "input_image", image_url: IMG }] }],
			});
			record("fallback: text output + image in user message", r3.error ? `FAIL ${r3.status} ${r3.error}` : `PASS ${r3.status}`);
		}
	} else {
		record("function call", "model made no function call");
	}

	const rf = await postForm("/api/accounts/oauth/token", {
		grant_type: "refresh_token",
		client_id: clientId,
		refresh_token: t.refresh_token,
		resource: API,
	});
	if (rf.ok) {
		const j = (await rf.json()) as { access_token?: string; refresh_token?: string };
		record("refresh", `PASS rotated=${j.refresh_token && j.refresh_token !== t.refresh_token ? "yes" : "no"}`);
		if (j.access_token) access = j.access_token;
	} else {
		record("refresh", `FAIL ${rf.status} ${await errCode(rf)}`);
	}

	const disc = await fetch(`${AUTH}/.well-known/openid-configuration`, { signal: AbortSignal.timeout(30_000) });
	const dj = disc.ok ? ((await disc.json()) as { revocation_endpoint?: string }) : {};
	record("revocation_endpoint", dj.revocation_endpoint ?? "MISSING");

	console.log("\nSUMMARY\n" + JSON.stringify(results, null, 2));
}

main().catch((e: unknown) => {
	console.error("spike error:", e instanceof Error ? e.message : String(e));
	process.exit(1);
});
