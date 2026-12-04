import type { CommandDefinition } from "./command-definition.js";
import { assertPositionals } from "./command-input.js";
import { displayText } from "./display-text.js";
import { teamHubData } from "./http-client.js";

type Json = Record<string, unknown>;

const line = (value: unknown) =>
  displayText(value ?? "")
    .replace(/\s+/gu, " ")
    .trim();

const mcpList: CommandDefinition = {
  command: ["mcp", "list"],
  toolName: "list_mcp_servers",
  operationId: false,
  readOnly: true,
  description:
    "List external MCP servers available to this Agent (metadata and masked secret previews only).",
  usage: ["teamhub mcp list"],
  options: {},
  inputSchema: {
    type: "object",
    properties: {},
    additionalProperties: false,
  },
  outputSchema: {
    type: "object",
    properties: {
      inherit_shared_mcps: { type: "boolean" },
      servers: {
        type: "array",
        items: { type: "object" },
      },
    },
    required: ["inherit_shared_mcps", "servers"],
  },
  normalize: async (args) => {
    assertPositionals(args, 0);
    return { input: {} };
  },
  execute: async (_input, context) =>
    await teamHubData(context.client.api.GET("/api/agent/v1/mcp-servers")),
  render: (result) => {
    const inherit = Boolean(result.inherit_shared_mcps);
    const items = Array.isArray(result.servers)
      ? (result.servers as Json[])
      : [];
    const header = `Shared MCP inheritance: ${inherit ? "enabled" : "disabled"}`;
    if (items.length === 0) {
      return `${header}\nNo external MCP servers configured.`;
    }
    const rows = items.map((item) => {
      const name = line(item.name);
      const scope = line(item.scope);
      const transport = line(item.transport);
      const state = item.enabled === false ? "disabled" : "enabled";
      const target =
        transport === "stdio"
          ? [
              line(item.command),
              ...(Array.isArray(item.args)
                ? (item.args as unknown[]).map(line)
                : []),
            ]
              .filter(Boolean)
              .join(" ")
          : line(item.url);
      const auth = item.auth_configured ? "auth:configured" : "auth:none";
      return `${name}  [${scope}/${transport}/${state}/${auth}]  ${target}`;
    });
    return [header, ...rows].join("\n");
  },
};

export const mcpCommandDefinitions: readonly CommandDefinition[] = [mcpList];
