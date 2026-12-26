import { randomBytes } from "node:crypto";
import pkg from "../../package.json" with { type: "json" };
import type { OfflineCommandContext } from "../command-definition.js";
import { CliError } from "../errors.js";
import {
  startMcpHttpServer,
  type McpHttpMessageOutcome,
  type RunningMcpHttpServer,
} from "./http-transport.js";
import {
  JSONRPC_ERROR,
  McpProtocolError,
  SAFE_AUTH_TOKEN_RE,
  isPlainObject,
  isValidJsonRpcId,
  jsonRpcError,
  jsonRpcSuccess,
  negotiateProtocolVersion,
  normalizeLoopbackHost,
  sanitizeSingleLineText,
  type JsonRpcId,
  type JsonRpcResponse,
} from "./protocol.js";
import {
  MCP_RESOURCE_TEMPLATES,
  STATIC_MCP_RESOURCES,
  readMcpResource,
} from "./resources.js";
import { runMcpStdioTransport } from "./stdio-transport.js";
import {
  MCP_META_TOOLS,
  dispatchMcpToolCall,
  type McpExecutionEnvironment,
} from "./tools.js";

const SERVER_NAME = "lingerx-teamhub-mcp";
const SERVER_VERSION = typeof pkg.version === "string" ? pkg.version : "0.1.0";

const SERVER_INSTRUCTIONS =
  "Use discover_capabilities to search LingerX commands offline, describe_capability to inspect exact schema and tier, and invoke_capability to execute under Tier A/B/C governance. Read-only linger:// resources expose identity, models, rooms, goals, recent messages, documents, and wiki memory.";

const MAX_BATCH_SIZE = 32;

export interface McpServerInstance {
  handleJsonRpcObject(raw: unknown): Promise<JsonRpcResponse | undefined>;
  handleRawJson(
    rawJson: string,
  ): Promise<JsonRpcResponse | readonly JsonRpcResponse[] | undefined>;
  handleHttpRawJson(rawJson: string): Promise<McpHttpMessageOutcome>;
}

export function createMcpServer(
  runtime: McpExecutionEnvironment,
): McpServerInstance {
  const dispatchMethod = async (
    method: string,
    params: unknown,
    isNotification: boolean,
  ): Promise<unknown> => {
    switch (method) {
      case "initialize": {
        if (params !== undefined && !isPlainObject(params)) {
          throw new McpProtocolError(
            JSONRPC_ERROR.INVALID_PARAMS,
            "initialize: params must be an object when provided.",
          );
        }
        const protocolVersion = negotiateProtocolVersion(
          params?.protocolVersion,
        );
        return {
          protocolVersion,
          capabilities: {
            tools: { listChanged: false },
            resources: { subscribe: false, listChanged: false },
          },
          serverInfo: {
            name: SERVER_NAME,
            version: SERVER_VERSION,
          },
          instructions: SERVER_INSTRUCTIONS,
        };
      }
      case "notifications/initialized":
        return {};
      case "ping":
        return {};
      case "tools/list":
        return {
          tools: MCP_META_TOOLS,
        };
      case "tools/call": {
        if (!isPlainObject(params)) {
          throw new McpProtocolError(
            JSONRPC_ERROR.INVALID_PARAMS,
            "tools/call: params must be an object with name and optional arguments.",
          );
        }
        const name = params.name;
        if (typeof name !== "string" || !name.trim()) {
          throw new McpProtocolError(
            JSONRPC_ERROR.INVALID_PARAMS,
            "tools/call: params.name must be a non-empty string.",
          );
        }
        return await dispatchMcpToolCall(name, params.arguments, runtime);
      }
      case "resources/list":
        return {
          resources: STATIC_MCP_RESOURCES,
        };
      case "resources/templates/list":
        return {
          resourceTemplates: MCP_RESOURCE_TEMPLATES,
        };
      case "resources/read": {
        if (!isPlainObject(params) || typeof params.uri !== "string") {
          throw new McpProtocolError(
            JSONRPC_ERROR.INVALID_PARAMS,
            "resources/read: params.uri must be a string.",
          );
        }
        return await readMcpResource(params.uri, runtime);
      }
      default: {
        if (isNotification) {
          return undefined;
        }
        throw new McpProtocolError(
          JSONRPC_ERROR.METHOD_NOT_FOUND,
          `Method not found: ${sanitizeSingleLineText(method, 64)}`,
        );
      }
    }
  };

  const handleJsonRpcObject = async (
    raw: unknown,
  ): Promise<JsonRpcResponse | undefined> => {
    if (!isPlainObject(raw)) {
      return jsonRpcError(
        null,
        JSONRPC_ERROR.INVALID_REQUEST,
        "Invalid JSON-RPC request object.",
      );
    }

    const hasId = Object.hasOwn(raw, "id");
    const rawId = raw.id;
    if (hasId && !isValidJsonRpcId(rawId)) {
      return jsonRpcError(
        null,
        JSONRPC_ERROR.INVALID_REQUEST,
        "JSON-RPC id must be a string, finite number, or null.",
      );
    }
    const id: JsonRpcId = hasId ? (rawId as JsonRpcId) : null;

    if (
      raw.jsonrpc !== "2.0" ||
      typeof raw.method !== "string" ||
      !raw.method
    ) {
      return jsonRpcError(
        id,
        JSONRPC_ERROR.INVALID_REQUEST,
        "Invalid JSON-RPC 2.0 request envelope.",
      );
    }

    const isNotification = !hasId;

    try {
      const result = await dispatchMethod(
        raw.method,
        raw.params,
        isNotification,
      );
      if (isNotification) {
        return undefined;
      }
      return jsonRpcSuccess(id, result);
    } catch (error) {
      if (isNotification) {
        return undefined;
      }
      if (error instanceof McpProtocolError) {
        return jsonRpcError(id, error.code, error.message, error.data);
      }
      return jsonRpcError(
        id,
        JSONRPC_ERROR.INTERNAL_ERROR,
        "Internal MCP server error.",
      );
    }
  };

  const handleHttpRawJson = async (
    rawJson: string,
  ): Promise<McpHttpMessageOutcome> => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawJson);
    } catch {
      return {
        kind: "bad_request",
        payload: jsonRpcError(
          null,
          JSONRPC_ERROR.PARSE_ERROR,
          "Malformed JSON payload.",
        ),
      };
    }

    if (Array.isArray(parsed)) {
      if (parsed.length === 0 || parsed.length > MAX_BATCH_SIZE) {
        return {
          kind: "bad_request",
          payload: jsonRpcError(
            null,
            JSONRPC_ERROR.INVALID_REQUEST,
            parsed.length === 0
              ? "JSON-RPC batch must not be empty."
              : `JSON-RPC batch exceeds maximum size of ${MAX_BATCH_SIZE}.`,
          ),
        };
      }
      const responses: JsonRpcResponse[] = [];
      for (const item of parsed) {
        const res = await handleJsonRpcObject(item);
        if (res !== undefined) {
          responses.push(res);
        }
      }
      if (responses.length === 0) {
        return { kind: "accepted" };
      }
      return { kind: "response", payload: responses };
    }

    if (!isPlainObject(parsed)) {
      return {
        kind: "bad_request",
        payload: jsonRpcError(
          null,
          JSONRPC_ERROR.INVALID_REQUEST,
          "JSON-RPC payload must be a JSON object or array.",
        ),
      };
    }

    const hasId = Object.hasOwn(parsed, "id");
    const response = await handleJsonRpcObject(parsed);
    if (response === undefined) {
      return { kind: "accepted" };
    }
    if (
      !hasId &&
      "error" in response &&
      response.error.code === JSONRPC_ERROR.INVALID_REQUEST
    ) {
      return { kind: "bad_request", payload: response };
    }
    return { kind: "response", payload: response };
  };

  const handleRawJson = async (
    rawJson: string,
  ): Promise<JsonRpcResponse | readonly JsonRpcResponse[] | undefined> => {
    const outcome = await handleHttpRawJson(rawJson);
    if (outcome.kind === "accepted") {
      return undefined;
    }
    return outcome.payload;
  };

  return {
    handleJsonRpcObject,
    handleRawJson,
    handleHttpRawJson,
  };
}

export interface McpServeInput {
  readonly transport: "stdio" | "http";
  readonly host?: string;
  readonly port?: number;
  readonly auth_token?: string;
  readonly read_only: boolean;
}

export function resolveHttpAuthToken(
  explicitToken: string | undefined,
  env: NodeJS.ProcessEnv,
): { readonly token: string; readonly source: "flag" | "env" | "generated" } {
  if (explicitToken !== undefined) {
    return { token: explicitToken, source: "flag" };
  }
  const fromEnv = env.TEAMHUB_MCP_AUTH_TOKEN?.trim();
  if (fromEnv) {
    if (!SAFE_AUTH_TOKEN_RE.test(fromEnv)) {
      throw new CliError(
        "invalid_input",
        "TEAMHUB_MCP_AUTH_TOKEN must be 8 to 512 printable ASCII characters without whitespace.",
      );
    }
    return { token: fromEnv, source: "env" };
  }
  return {
    token: randomBytes(32).toString("hex"),
    source: "generated",
  };
}

export async function startMcpHttpFromContext(
  input: {
    readonly host?: string;
    readonly port?: number;
    readonly auth_token?: string;
    readonly read_only: boolean;
  },
  context: OfflineCommandContext,
): Promise<{
  readonly server: RunningMcpHttpServer;
  readonly tokenSource: "flag" | "env" | "generated";
}> {
  const host = normalizeLoopbackHost(input.host ?? "127.0.0.1");
  if (!host) {
    throw new CliError(
      "invalid_input",
      "MCP HTTP host must be a loopback address (127.0.0.1, ::1, or localhost).",
    );
  }
  const port = input.port ?? 0;
  const env = context.env ?? {};
  const { token, source } = resolveHttpAuthToken(input.auth_token, env);
  const runtime: McpExecutionEnvironment = {
    cwd: context.cwd,
    env,
    fetch: context.fetch ?? globalThis.fetch,
    readOnly: input.read_only,
    ...(context.timing ? { timing: context.timing } : {}),
    ...(context.lookupHost ? { lookupHost: context.lookupHost } : {}),
    ...(context.sleep ? { sleep: context.sleep } : {}),
    ...(context.signal ? { signal: context.signal } : {}),
  };
  const mcpServer = createMcpServer(runtime);
  const server = await startMcpHttpServer(
    (rawJson) => mcpServer.handleHttpRawJson(rawJson),
    {
      host,
      port,
      authToken: token,
      readOnly: input.read_only,
    },
  );
  return { server, tokenSource: source };
}

export async function runMcpServeCommand(
  input: McpServeInput,
  context: OfflineCommandContext,
): Promise<Record<string, unknown>> {
  const env = context.env ?? {};
  const runtime: McpExecutionEnvironment = {
    cwd: context.cwd,
    env,
    fetch: context.fetch ?? globalThis.fetch,
    readOnly: input.read_only,
    ...(context.timing ? { timing: context.timing } : {}),
    ...(context.lookupHost ? { lookupHost: context.lookupHost } : {}),
    ...(context.sleep ? { sleep: context.sleep } : {}),
    ...(context.signal ? { signal: context.signal } : {}),
  };

  if (input.transport === "stdio") {
    const stdout = context.stdout;
    if (!stdout) {
      throw new CliError(
        "internal_error",
        "MCP stdio transport requires a stdout writer.",
      );
    }
    const stdin = context.stdin ?? process.stdin;
    const mcpServer = createMcpServer(runtime);
    await runMcpStdioTransport((rawJson) => mcpServer.handleRawJson(rawJson), {
      stdin,
      stdout,
      signal: context.signal,
      installProcessSignals: stdin === process.stdin,
    });
    return {};
  }

  // Streamable HTTP transport on strict loopback interface.
  const { server, tokenSource } = await startMcpHttpFromContext(input, context);
  const stderr = context.stderr;
  // Bound URL is reported strictly to stderr; raw tokens and TeamHub credentials are never printed.
  stderr?.(
    `LingerX MCP HTTP server listening on ${server.url} (health=${server.healthUrl}, auth=${tokenSource}, read_only=${input.read_only})\n`,
  );

  await new Promise<void>((resolve) => {
    let settled = false;
    const shutdown = () => {
      if (settled) return;
      settled = true;
      context.signal?.removeEventListener("abort", shutdown);
      process.removeListener("SIGINT", shutdown);
      process.removeListener("SIGTERM", shutdown);
      void server.close().finally(resolve);
    };
    if (context.signal?.aborted) {
      shutdown();
      return;
    }
    context.signal?.addEventListener("abort", shutdown, { once: true });
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
  });

  return {};
}
