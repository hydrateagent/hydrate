// @vitest-environment node
import { describe, expect, it } from "vitest";
import { buildStdioEnv, parseCustomPaths } from "./MCPServer";
import { MCPServerManager } from "./MCPServerManager";

describe("parseCustomPaths", () => {
	it.each([
		["trims and drops empties", " /a , ,/b ", ["/a", "/b"]],
		["empty string", "", []],
	])("%s", (name, raw, expected) => {
		expect(parseCustomPaths(raw), name).toEqual(expected);
	});
});

describe("buildStdioEnv", () => {
	it("puts custom paths ahead of the inherited PATH", () => {
		const env = buildStdioEnv({ PATH: "/usr/bin" }, ["/x/bin", "/y/bin"], undefined);
		expect(env.PATH).toBe("/x/bin:/y/bin:/usr/bin");
	});

	it("leaves PATH alone with no custom paths, and lets server env win", () => {
		const env = buildStdioEnv({ PATH: "/usr/bin", A: "1" }, [], { A: "2" });
		expect(env.PATH).toBe("/usr/bin");
		expect(env.A).toBe("2");
	});
});

describe("custom paths changed after a server exists", () => {
	it("a server added earlier uses the paths set later", async () => {
		const manager = new MCPServerManager();
		manager.setCustomPaths(["/old/bin"]);
		await manager.addServer("pdf", {
			name: "pdf",
			command: "pdf-mcp",
			args: [],
			enabled: false,
			transport: { type: "stdio" },
		});
		manager.setCustomPaths(["/new/bin"]);

		const env = manager.getServer("pdf")!.stdioEnv();
		expect(env.PATH?.startsWith("/new/bin")).toBe(true);
		expect(env.PATH).not.toContain("/old/bin");
	});
});
