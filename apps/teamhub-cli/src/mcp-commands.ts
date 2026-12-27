import type { CommandDefinition } from "./command-definition.js";
import { assertPositionals, option } from "./command-input.js";
import { displayText } from "./display-text.js";
import { CliError } from "./errors.js";
import { teamHubData } from "./http-client.js";
import { echo, inputIssue, invalidFlag } from "./input-issues.js";

type Json = Record<string, unknown>;

const SAFE_AUTH_TOKEN_RE = /^[\x21-\x7e]{8,512}$/u;

const line = (value: unknown) =>
  displayText(value ?? "")
    .replace(/\s+/gu, " ")
    .trim();

function normalizeLoopbackHostFlag(raw: string): string | undefined {
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return undefined;
  const unbracketed =
    trimmed.startsWith("[") && trimmed.endsWith("]")
      ? trimmed.slice(1, -1)
      : trimmed;
  if (
    unbracketed === "127.0.0.1" ||
    unbracketed === "::1" ||
    unbracketed === "localhost"
  ) {
    return unbracketed;
  }
  return undefined;
}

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

const mcpServeInputSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    transport: {
      enum: ["stdio", "http"],
      description: "MCP transport protocol: stdio (default) or loopback http.",
    },
    host: {
      enum: ["127.0.0.1", "::1", "localhost"],
      description:
        "Loopback bind host for HTTP transport (default 127.0.0.1; non-loopback hosts are rejected).",
    },
    port: {
      type: "integer",
      minimum: 0,
      maximum: 65535,
      description:
        "Loopback listen port for HTTP transport (0 for ephemeral port, or 1-65535).",
    },
    auth_token: {
      type: "string",
      minLength: 8,
      maxLength: 512,
      description:
        "Bearer token for HTTP transport (8-512 printable ASCII chars; required for http unless TEAMHUB_MCP_AUTH_TOKEN is set).",
    },
    read_only: {
      type: "boolean",
      description:
        "Locally restrict invoke_capability to Tier A read-only commands only.",
    },
  },
} as const;

const mcpServeOutputSchema = {
  type: "object",
  additionalProperties: true,
  required: ["jsonrpc", "id"],
  properties: {
    jsonrpc: { const: "2.0" },
    id: { anyOf: [{ type: "string" }, { type: "number" }, { type: "null" }] },
    result: { type: "object" },
    error: {
      type: "object",
      required: ["code", "message"],
      properties: {
        code: { type: "integer" },
        message: { type: "string" },
        data: {},
      },
    },
  },
} as const;

const mcpServe: CommandDefinition = {
  command: ["mcp", "serve"],
  toolName: "mcp_serve",
  description:
    "Run the unified local MCP server over stdio or loopback HTTP with 3 progressive-discovery meta-tools and read-only linger:// resources.",
  readOnly: false,
  approval: "judge",
  tier: "B",
  offline: true,
  streaming: true,
  schema: true,
  operationId: false,
  discoveryTags: [
    "mcp",
    "serve",
    "server",
    "local-mcp",
    "stdio",
    "http",
    "json-rpc",
    "progressive-discovery",
    "resources",
    "claude",
    "codex",
    "cursor",
    "orca",
  ],
  discoveryAliases: [
    "mcp server",
    "local mcp server",
    "serve mcp",
    "start mcp server",
    "model context protocol",
  ],
  usage: [
    "[--transport <stdio|http>] [--host <127.0.0.1|::1|localhost>] [--port <0..65535>] [--auth-token <token>] [--read-only]",
  ],
  arguments: [],
  options: {
    "--transport": {
      description: "MCP transport: stdio (default) or loopback http.",
      rejectLeadingHyphen: true,
    },
    "--host": {
      description:
        "Loopback bind address for HTTP transport (default 127.0.0.1; only 127.0.0.1, ::1, or localhost).",
      rejectLeadingHyphen: true,
    },
    "--port": {
      description:
        "Loopback listen port for HTTP transport (default 0 for ephemeral, or 1-65535; bound URL printed to stderr).",
      rejectLeadingHyphen: true,
    },
    "--auth-token": {
      description:
        "HTTP Bearer token (8-512 printable ASCII chars; required for --transport http unless TEAMHUB_MCP_AUTH_TOKEN is set).",
      rejectLeadingHyphen: true,
    },
    "--read-only": {
      description:
        "Locally restrict invoke_capability to Tier A read-only commands before any API call.",
      boolean: true,
    },
  },
  notes: [
    "Exposes exactly 3 progressive-discovery tools (discover_capabilities, describe_capability, invoke_capability) and read-only linger:// resources.",
    "Stdio mode emits strictly line-delimited JSON-RPC 2.0 frames on stdout; diagnostics go to stderr only.",
    "HTTP mode binds strictly to loopback interfaces and enforces Bearer auth (timingSafeEqual), Host/Origin checks, 1 MiB body limit, and Cache-Control: no-store.",
  ],
  examples: [
    "teamhub mcp serve --transport stdio",
    "teamhub mcp serve --transport stdio --read-only",
    "TEAMHUB_MCP_AUTH_TOKEN=<token> teamhub mcp serve --transport http --host 127.0.0.1 --port 0",
  ],
  inputSchema: mcpServeInputSchema,
  outputSchema: mcpServeOutputSchema,
  async normalize(args) {
    assertPositionals(args, 0);
    const rawTransport = option(args, "--transport");
    let transport: "stdio" | "http" = "stdio";
    if (rawTransport !== undefined) {
      const normalized = rawTransport.trim().toLowerCase();
      if (normalized !== "stdio" && normalized !== "http") {
        throw invalidFlag(
          "--transport",
          "invalid_value",
          `expected stdio or http; got ${echo(rawTransport)}.`,
        );
      }
      transport = normalized;
    }

    const rawHost = option(args, "--host");
    const rawPort = option(args, "--port");
    const rawAuthToken = option(args, "--auth-token");

    if (
      transport === "stdio" &&
      (rawHost !== undefined ||
        rawPort !== undefined ||
        rawAuthToken !== undefined)
    ) {
      const badFlags = [
        ...(rawHost !== undefined ? ["--host"] : []),
        ...(rawPort !== undefined ? ["--port"] : []),
        ...(rawAuthToken !== undefined ? ["--auth-token"] : []),
      ];
      throw new CliError(
        "unsupported_combination",
        `${badFlags.join(", ")} can only be used with --transport http.`,
        {
          issues: badFlags.map((flag) =>
            inputIssue(
              flag,
              "conflict",
              "only supported when --transport http is selected.",
            ),
          ),
        },
      );
    }

    let host: string | undefined;
    if (rawHost !== undefined) {
      const normalizedHost = normalizeLoopbackHostFlag(rawHost);
      if (!normalizedHost) {
        throw invalidFlag(
          "--host",
          "invalid_value",
          `must be a loopback host (127.0.0.1, ::1, or localhost); non-loopback address ${echo(rawHost)} is rejected.`,
        );
      }
      host = normalizedHost;
    }

    let port: number | undefined;
    if (rawPort !== undefined) {
      const trimmed = rawPort.trim();
      if (!/^\d+$/u.test(trimmed)) {
        throw invalidFlag(
          "--port",
          "invalid_value",
          `must be an integer from 0 to 65535; got ${echo(rawPort)}.`,
        );
      }
      const parsed = Number(trimmed);
      if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > 65535) {
        throw invalidFlag(
          "--port",
          "out_of_range",
          `must be an integer from 0 to 65535; got ${echo(rawPort)}.`,
        );
      }
      port = parsed;
    }

    let authToken: string | undefined;
    if (rawAuthToken !== undefined) {
      const trimmed = rawAuthToken.trim();
      if (trimmed !== rawAuthToken || !SAFE_AUTH_TOKEN_RE.test(trimmed)) {
        throw invalidFlag(
          "--auth-token",
          "invalid_value",
          "must be 8 to 512 printable ASCII characters without whitespace.",
        );
      }
      authToken = trimmed;
    }

    const readOnly = option(args, "--read-only") === "true";

    return {
      input: {
        transport,
        ...(host !== undefined ? { host } : {}),
        ...(port !== undefined ? { port } : {}),
        ...(authToken !== undefined ? { auth_token: authToken } : {}),
        read_only: readOnly,
      },
    };
  },
  async offlineExecute(input, context) {
    // Dynamic import isolates MCP server code into a lazy split chunk so
    // ordinary CLI commands pay zero startup or memory overhead.
    const { runMcpServeCommand } = await import("./mcp/server.js");
    return await runMcpServeCommand(
      {
        transport: input.transport === "http" ? "http" : "stdio",
        ...(typeof input.host === "string" ? { host: input.host } : {}),
        ...(typeof input.port === "number" ? { port: input.port } : {}),
        ...(typeof input.auth_token === "string"
          ? { auth_token: input.auth_token }
          : {}),
        read_only: input.read_only === true,
      },
      context,
    );
  },
};

export const mcpCommandDefinitions: readonly CommandDefinition[] = [
  mcpList,
  mcpServe,
];
