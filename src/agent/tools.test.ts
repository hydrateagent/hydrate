// @vitest-environment node
import { describe, expect, it } from "vitest";
import { CONTRACT } from "./contract";
import { buildToolSet, toBackendToolCall } from "./tools";
import type { MCPToolSchemaWithMetadata } from "../mcp/MCPServerManager";

const mcp = (name: string, extra: Record<string, unknown> = {}) =>
	({
		name,
		description: `${name} desc`,
		inputSchema: { type: "object", properties: { q: { type: "string" } } },
		serverId: "s1",
		serverName: "Server One",
		...extra,
	}) as unknown as MCPToolSchemaWithMetadata;

const names = CONTRACT.tools.map((t) => t.name);

describe("buildToolSet", () => {
	it("exposes exactly the contract built-ins without execute", () => {
		const { tools } = buildToolSet([]);
		expect(Object.keys(tools)).toEqual(names);
		for (const t of CONTRACT.tools) {
			expect(tools[t.name].description).toBe(t.description);
			expect("execute" in tools[t.name] && tools[t.name].execute).toBeFalsy();
		}
	});

	it("appends MCP tools sorted by name with real schemas and routing", () => {
		const { tools, mcpRouting } = buildToolSet([mcp("zeta"), mcp("alpha")]);
		expect(Object.keys(tools)).toEqual([...names, "alpha", "zeta"]);
		expect(tools.alpha.inputSchema).toMatchObject({
			jsonSchema: { type: "object", properties: { q: { type: "string" } } },
		});
		expect(mcpRouting.get("alpha")).toEqual({
			server_id: "s1",
			server_name: "Server One",
			is_mcp_tool: true,
		});
	});

	it("accepts snake_case server keys", () => {
		const t = mcp("a", { serverId: undefined, serverName: undefined, server_id: "x", server_name: "X" });
		expect(buildToolSet([t]).mcpRouting.get("a")).toEqual({
			server_id: "x",
			server_name: "X",
			is_mcp_tool: true,
		});
	});

	it("falls back to an empty object schema", () => {
		const { tools } = buildToolSet([mcp("a", { inputSchema: undefined }), mcp("b", { inputSchema: "x" })]);
		for (const n of ["a", "b"])
			expect(tools[n].inputSchema).toMatchObject({ jsonSchema: { type: "object", properties: {} } });
	});

	it("skips MCP tools colliding with built-ins and warns", () => {
		const warns: string[] = [];
		const { tools, mcpRouting } = buildToolSet([mcp("readFile")], (m) => warns.push(m));
		expect(tools.readFile.description).toBe(CONTRACT.tools[0].description);
		expect(mcpRouting.has("readFile")).toBe(false);
		expect(warns).toHaveLength(1);
	});
});

describe("toBackendToolCall", () => {
	it("maps built-in calls without mcp_info", () => {
		const r = toBackendToolCall({ toolCallId: "c1", toolName: "readFile", input: { path: "a.md" } }, new Map());
		expect(r).toEqual({ action: "tool_call", tool: "readFile", params: { path: "a.md" }, id: "c1" });
		expect("mcp_info" in r).toBe(false);
	});

	it("attaches mcp_info and tolerates non-object input", () => {
		const routing = buildToolSet([mcp("alpha")]).mcpRouting;
		const r = toBackendToolCall({ toolCallId: "c2", toolName: "alpha", input: "bad" }, routing);
		expect(r.params).toEqual({});
		expect(r.mcp_info).toEqual({ server_id: "s1", server_name: "Server One", is_mcp_tool: true });
	});
});

describe("buildToolSet images option", () => {
	it("drops the image tools when images is false", () => {
		const { tools } = buildToolSet([], () => {}, { images: false });
		expect(tools).not.toHaveProperty("readImage");
		expect(tools).not.toHaveProperty("fetchImage");
		expect(Object.keys(tools)).toHaveLength(names.length - 2);
	});
	it("keeps both when images is true or omitted", () => {
		for (const t of [buildToolSet([], () => {}, { images: true }).tools, buildToolSet([]).tools]) {
			expect(t).toHaveProperty("readImage");
			expect(t).toHaveProperty("fetchImage");
		}
	});
});
