import { describe, expect, it, vi } from "vitest";
import { estimateTokens } from "../output-budget.js";
import { JSONRPC_ERROR, type JsonRpcResponse } from "./protocol.js";
import { createMcpServer } from "./server.js";

function createOfflineServer(readOnly = false) {
  const fetcher = vi.fn<typeof fetch>(async () => {
    throw new Error("Offline MCP protocol test must not call fetch");
  });
  const server = createMcpServer({
    cwd: "/",
    env: {},
    fetch: fetcher,
    readOnly,
  });
  return { server, fetcher };
}

describe("MCP JSON-RPC 2.0 protocol and token budget", () => {
  it("supports initialize, notifications/initialized, ping, and tools/list within strict token budget", async () => {
    const { server, fetcher } = createOfflineServer();

    const init2025 = (await server.handleRawJson(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "claude-code", version: "1.0.0" },
        },
      }),
    )) as JsonRpcResponse;
    expect("result" in init2025).toBe(true);
    if ("result" in init2025) {
      const result = init2025.result as {
        protocolVersion: string;
        capabilities: { tools: object; resources: object };
        serverInfo: { name: string; version: string };
      };
      expect(result.protocolVersion).toBe("2025-03-26");
      expect(result.serverInfo.name).toBe("lingerx-teamhub-mcp");
      expect(result.capabilities.tools).toBeDefined();
      expect(result.capabilities.resources).toBeDefined();
    }

    // Backwards-compatible negotiation for 2024-11-05 clients.
    const init2024 = (await server.handleRawJson(
      JSON.stringify({
        jsonrpc: "2.0",
        id: "init-2024",
        method: "initialize",
        params: { protocolVersion: "2024-11-05" },
      }),
    )) as JsonRpcResponse;
    expect("result" in init2024).toBe(true);
    if ("result" in init2024) {
      expect(
        (init2024.result as { protocolVersion: string }).protocolVersion,
      ).toBe("2024-11-05");
    }

    // Notification produces no response frame.
    const initialized = await server.handleRawJson(
      JSON.stringify({
        jsonrpc: "2.0",
        method: "notifications/initialized",
      }),
    );
    expect(initialized).toBeUndefined();

    // Ping responds with empty result object.
    const ping = (await server.handleRawJson(
      JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" }),
    )) as JsonRpcResponse;
    expect(ping).toEqual({ jsonrpc: "2.0", id: 2, result: {} });

    // tools/list returns EXACTLY 3 progressive-discovery meta-tools under < 4000 bytes / < 1000 tokens.
    const toolsList = (await server.handleRawJson(
      JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list" }),
    )) as JsonRpcResponse;
    expect("result" in toolsList).toBe(true);
    if ("result" in toolsList) {
      const payload = toolsList.result as {
        tools: Array<{ name: string; inputSchema: object }>;
      };
      expect(payload.tools.map((t) => t.name)).toEqual([
        "discover_capabilities",
        "describe_capability",
        "invoke_capability",
      ]);
      const payloadSerialized = JSON.stringify(payload);
      const envelopeSerialized = JSON.stringify(toolsList);
      expect(Buffer.byteLength(payloadSerialized, "utf8")).toBeLessThan(4000);
      expect(Buffer.byteLength(envelopeSerialized, "utf8")).toBeLessThan(4000);
      expect(estimateTokens(payloadSerialized)).toBeLessThan(1000);
      expect(estimateTokens(envelopeSerialized)).toBeLessThan(1000);
    }

    expect(fetcher).not.toHaveBeenCalled();
  });

  it("returns spec-compliant JSON-RPC errors for parse error, invalid request, unknown method, and invalid params", async () => {
    const { server } = createOfflineServer();

    // Malformed JSON -> -32700
    const parseErr = (await server.handleRawJson(
      "{not-valid-json",
    )) as JsonRpcResponse;
    expect("error" in parseErr).toBe(true);
    if ("error" in parseErr) {
      expect(parseErr.error.code).toBe(JSONRPC_ERROR.PARSE_ERROR);
      expect(parseErr.id).toBeNull();
    }

    // Invalid request envelope -> -32600
    const badEnvelope = (await server.handleRawJson(
      JSON.stringify({ jsonrpc: "1.0", id: 9, method: "ping" }),
    )) as JsonRpcResponse;
    expect("error" in badEnvelope).toBe(true);
    if ("error" in badEnvelope) {
      expect(badEnvelope.error.code).toBe(JSONRPC_ERROR.INVALID_REQUEST);
    }

    // Empty batch -> -32600
    const emptyBatch = (await server.handleRawJson("[]")) as JsonRpcResponse;
    expect("error" in emptyBatch).toBe(true);
    if ("error" in emptyBatch) {
      expect(emptyBatch.error.code).toBe(JSONRPC_ERROR.INVALID_REQUEST);
    }

    // Unknown method -> -32601
    const unknownMethod = (await server.handleRawJson(
      JSON.stringify({ jsonrpc: "2.0", id: 10, method: "prompts/list" }),
    )) as JsonRpcResponse;
    expect("error" in unknownMethod).toBe(true);
    if ("error" in unknownMethod) {
      expect(unknownMethod.error.code).toBe(JSONRPC_ERROR.METHOD_NOT_FOUND);
      expect(unknownMethod.id).toBe(10);
    }

    // Invalid params on tools/call -> -32602
    const badToolCall = (await server.handleRawJson(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 11,
        method: "tools/call",
        params: { name: "nonexistent_tool", arguments: {} },
      }),
    )) as JsonRpcResponse;
    expect("error" in badToolCall).toBe(true);
    if ("error" in badToolCall) {
      expect(badToolCall.error.code).toBe(JSONRPC_ERROR.INVALID_PARAMS);
    }

    // Invalid params on resources/read -> -32602
    const badRead = (await server.handleRawJson(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 12,
        method: "resources/read",
        params: { uri: 12345 },
      }),
    )) as JsonRpcResponse;
    expect("error" in badRead).toBe(true);
    if ("error" in badRead) {
      expect(badRead.error.code).toBe(JSONRPC_ERROR.INVALID_PARAMS);
    }
  });

  it("handles JSON-RPC batch requests and notification-only batches cleanly", async () => {
    const { server } = createOfflineServer();

    const mixedBatch = await server.handleHttpRawJson(
      JSON.stringify([
        { jsonrpc: "2.0", method: "notifications/initialized" },
        { jsonrpc: "2.0", id: 1, method: "ping" },
        { jsonrpc: "2.0", id: 2, method: "tools/list" },
      ]),
    );
    expect(mixedBatch.kind).toBe("response");
    expect(Array.isArray(mixedBatch.payload)).toBe(true);
    expect((mixedBatch.payload as JsonRpcResponse[]).length).toBe(2);

    const notifOnlyBatch = await server.handleHttpRawJson(
      JSON.stringify([
        { jsonrpc: "2.0", method: "notifications/initialized" },
        { jsonrpc: "2.0", method: "notifications/cancelled" },
      ]),
    );
    expect(notifOnlyBatch.kind).toBe("accepted");
    expect(notifOnlyBatch.payload).toBeUndefined();
  });
});
