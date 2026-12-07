import { jsonSchema, tool, type ToolSet } from "ai";
import { CONTRACT } from "./contract";
import { devLog } from "../utils/logger";
import type { MCPToolSchemaWithMetadata } from "../mcp/MCPServerManager";
import type { BackendToolCall, MCPToolInfo } from "../components/HydrateView/backendTypes";

export interface AgentToolSet {
	tools: ToolSet;
	mcpRouting: Map<string, MCPToolInfo>;
}

type JsonObject = Record<string, unknown>;

const isPlainObject = (v: unknown): v is JsonObject =>
	typeof v === "object" && v !== null && !Array.isArray(v);

// Contract/MCP schemas are plain JSON; jsonSchema() wants the narrower JSONSchema7 type.
const toSchema = (s: unknown) => jsonSchema(s as Parameters<typeof jsonSchema>[0]);

const EMPTY_SCHEMA = (): JsonObject => ({ type: "object", properties: {} });

const IMAGE_TOOLS = new Set(["readImage", "fetchImage"]);

/**
 * Tools carry no `execute`: the loop returns calls to the plugin, which runs them.
 * Built-ins first (contract order), then MCP tools sorted by name for a stable
 * provider-cached prefix. Collisions with built-ins are skipped.
 */
export function buildToolSet(
	mcpTools: MCPToolSchemaWithMetadata[],
	warn: (message: string) => void = (m) => devLog.warn(m),
	opts: { images: boolean } = { images: true },
): AgentToolSet {
	const tools: ToolSet = {};
	const mcpRouting = new Map<string, MCPToolInfo>();

	for (const t of CONTRACT.tools) {
		if (!opts.images && IMAGE_TOOLS.has(t.name)) continue;
		tools[t.name] = tool({ description: t.description, inputSchema: toSchema(t.parameters) });
	}

	const sorted = [...mcpTools].sort((a, b) => {
		const x = a.name ?? "";
		const y = b.name ?? "";
		return x < y ? -1 : x > y ? 1 : 0;
	});

	for (const t of sorted) {
		if (!t.name) continue;
		if (Object.prototype.hasOwnProperty.call(tools, t.name)) {
			warn(`MCP tool "${t.name}" collides with a built-in tool; skipping`);
			continue;
		}
		const raw = t as unknown as { server_id?: string; server_name?: string };
		const schema = isPlainObject(t.inputSchema) ? t.inputSchema : EMPTY_SCHEMA();
		tools[t.name] = tool({
			description: t.description ?? "",
			inputSchema: toSchema(schema),
		});
		mcpRouting.set(t.name, {
			server_id: t.serverId ?? raw.server_id ?? "",
			server_name: t.serverName ?? raw.server_name ?? "",
			is_mcp_tool: true,
		});
	}

	return { tools, mcpRouting };
}

export function toBackendToolCall(
	call: { toolCallId: string; toolName: string; input: unknown },
	routing: Map<string, MCPToolInfo>,
): BackendToolCall {
	const result: BackendToolCall = {
		action: "tool_call",
		tool: call.toolName,
		params: isPlainObject(call.input) ? call.input : {},
		id: call.toolCallId,
	};
	const info = routing.get(call.toolName);
	if (info) result.mcp_info = info;
	return result;
}
