// @vitest-environment node
import http from "http";
import net from "net";
import { afterEach, describe, expect, it } from "vitest";
import { startLoopback } from "./loopback";

// The listener uses window timers (Obsidian popout rule); Node has none.
(globalThis as { window?: unknown }).window ??= globalThis;

function get(url: string): Promise<{ status: number; body: string }> {
	return new Promise((resolve, reject) => {
		http
			.get(url, (res) => {
				let body = "";
				res.on("data", (c) => (body += c));
				res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
			})
			.on("error", reject);
	});
}

function freePort(): Promise<number> {
	return new Promise((resolve) => {
		const s = net.createServer();
		s.listen(0, "127.0.0.1", () => {
			const p = (s.address() as net.AddressInfo).port;
			s.close(() => resolve(p));
		});
	});
}

const blockers: net.Server[] = [];
const closers: Array<() => void> = [];
afterEach(() => {
	for (const c of closers.splice(0)) c();
	for (const b of blockers.splice(0)) b.close();
});

function block(port: number, host = "127.0.0.1"): Promise<void> {
	return new Promise((resolve) => {
		const s = net.createServer();
		blockers.push(s);
		s.listen(port, host, () => resolve());
	});
}

describe("startLoopback", () => {
	it("binds 127.0.0.1 on the first free port and reports it", async () => {
		const a = await freePort();
		const lb = await startLoopback({
			ports: [a],
			path: "/auth/callback",
			timeoutMs: 5000,
		});
		closers.push(lb.close);
		expect(lb.redirectUri).toBe(`http://127.0.0.1:${a}/auth/callback`);
		// Not reachable on any other address family member we can probe.
		const r = await get(`http://127.0.0.1:${a}/nope`);
		expect(r.status).toBe(404);
		lb.result.catch(() => {});
	});

	it("tries ports in order and skips busy ones", async () => {
		const a = await freePort();
		const b = await freePort();
		await block(a);
		const lb = await startLoopback({
			ports: [a, b],
			path: "/auth/callback",
			timeoutMs: 5000,
		});
		closers.push(lb.close);
		expect(lb.redirectUri).toBe(`http://127.0.0.1:${b}/auth/callback`);
		lb.result.catch(() => {});
	});

	it("fails with a clear message when every port is busy", async () => {
		const a = await freePort();
		await block(a);
		await expect(
			startLoopback({ ports: [a], path: "/auth/callback", timeoutMs: 5000 }),
		).rejects.toThrow(
			"Hydrate could not open a local port for sign-in (1455–1459 are in use).",
		);
	});

	it("resolves result on the callback path and answers HTML", async () => {
		const a = await freePort();
		const lb = await startLoopback({
			ports: [a],
			path: "/auth/callback",
			timeoutMs: 5000,
		});
		closers.push(lb.close);
		const r = await get(`${lb.redirectUri}?code=abc&state=xyz`);
		expect(r.status).toBe(200);
		expect(r.body).toContain("Hydrate is connected. You can close this tab.");
		const url = await lb.result;
		expect(url.searchParams.get("code")).toBe("abc");
		expect(url.searchParams.get("state")).toBe("xyz");
	});

	it("answers 200 even when the callback carries an error", async () => {
		const a = await freePort();
		const lb = await startLoopback({
			ports: [a],
			path: "/auth/callback",
			timeoutMs: 5000,
		});
		closers.push(lb.close);
		const r = await get(`${lb.redirectUri}?error=access_denied&error_description=%3Cb%3Eboom%3C%2Fb%3E`);
		expect(r.status).toBe(200);
		expect(r.body).toContain("Hydrate was not connected. You can close this tab and try again.");
		expect(r.body).not.toContain("is connected");
		expect(r.body).not.toContain("access_denied");
		expect(r.body).not.toContain("boom");
		expect((await lb.result).searchParams.get("error")).toBe("access_denied");
	});

	it("closes the listener when setup fails after the port binds", async () => {
		const a = await freePort();
		const w = (globalThis as { window?: unknown }).window;
		(globalThis as { window?: unknown }).window = {};
		try {
			await expect(startLoopback({ ports: [a], path: "/auth/callback", timeoutMs: 5000 })).rejects.toThrow();
		} finally {
			(globalThis as { window?: unknown }).window = w;
		}
		await expect(get(`http://127.0.0.1:${a}/auth/callback`)).rejects.toThrow();
	});

	it("only the first callback settles result; server closes after", async () => {
		const a = await freePort();
		const lb = await startLoopback({
			ports: [a],
			path: "/auth/callback",
			timeoutMs: 5000,
		});
		closers.push(lb.close);
		await get(`${lb.redirectUri}?code=first`);
		expect((await lb.result).searchParams.get("code")).toBe("first");
		await expect(get(`${lb.redirectUri}?code=second`)).rejects.toThrow();
	});

	it("returns 404 for other paths and does not settle", async () => {
		const a = await freePort();
		const lb = await startLoopback({
			ports: [a],
			path: "/auth/callback",
			timeoutMs: 80,
		});
		closers.push(lb.close);
		const r = await get(`http://127.0.0.1:${a}/other?code=x`);
		expect(r.status).toBe(404);
		await expect(lb.result).rejects.toThrow("Sign-in timed out. Try again.");
	});

	it("times out, rejects, and closes the server", async () => {
		const a = await freePort();
		const lb = await startLoopback({
			ports: [a],
			path: "/auth/callback",
			timeoutMs: 50,
		});
		await expect(lb.result).rejects.toThrow("Sign-in timed out. Try again.");
		await expect(get(`http://127.0.0.1:${a}/auth/callback`)).rejects.toThrow();
	});

	it("abort rejects and closes the server", async () => {
		const a = await freePort();
		const ac = new AbortController();
		const lb = await startLoopback({
			ports: [a],
			path: "/auth/callback",
			timeoutMs: 5000,
			signal: ac.signal,
		});
		ac.abort();
		await expect(lb.result).rejects.toThrow("Sign-in was cancelled.");
		await expect(get(`http://127.0.0.1:${a}/auth/callback`)).rejects.toThrow();
	});

	it("close() closes the server and rejects result", async () => {
		const a = await freePort();
		const lb = await startLoopback({
			ports: [a],
			path: "/auth/callback",
			timeoutMs: 5000,
		});
		lb.close();
		await expect(lb.result).rejects.toThrow("Sign-in was cancelled.");
		await expect(get(`http://127.0.0.1:${a}/auth/callback`)).rejects.toThrow();
	});
});
