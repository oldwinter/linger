import {
  JSONRPC_ERROR,
  MAX_MCP_BODY_BYTES,
  jsonRpcError,
  type JsonRpcResponse,
} from "./protocol.js";

export type McpRawMessageHandler = (
  rawJson: string,
) => Promise<JsonRpcResponse | readonly JsonRpcResponse[] | undefined>;

export interface McpStdioTransportOptions {
  readonly stdin: AsyncIterable<Uint8Array | string>;
  readonly stdout: (text: string) => void | Promise<void>;
  readonly signal?: AbortSignal;
  readonly installProcessSignals?: boolean;
}

export async function runMcpStdioTransport(
  handleRawMessage: McpRawMessageHandler,
  options: McpStdioTransportOptions,
): Promise<void> {
  const { stdin, stdout, signal, installProcessSignals = false } = options;
  let shuttingDown = signal?.aborted === true;

  const onAbort = () => {
    shuttingDown = true;
  };
  signal?.addEventListener("abort", onAbort, { once: true });

  const onProcessSignal = () => {
    shuttingDown = true;
    if (
      stdin === process.stdin &&
      typeof process.stdin.pause === "function" &&
      !process.stdin.destroyed
    ) {
      process.stdin.pause();
      process.stdin.destroy();
    }
  };
  if (installProcessSignals) {
    process.once("SIGINT", onProcessSignal);
    process.once("SIGTERM", onProcessSignal);
  }

  const decoder = new TextDecoder("utf-8", { fatal: false });
  let buffer = "";
  let oversizedLine = false;

  const emitResponse = async (
    response: JsonRpcResponse | readonly JsonRpcResponse[] | undefined,
  ): Promise<void> => {
    if (response === undefined) return;
    await stdout(JSON.stringify(response) + "\n");
  };

  const processLine = async (rawLine: string): Promise<void> => {
    const trimmed = rawLine.trim();
    if (!trimmed) return;
    const response = await handleRawMessage(trimmed);
    await emitResponse(response);
  };

  try {
    if (shuttingDown) return;

    for await (const chunk of stdin) {
      if (shuttingDown) break;
      const decoded =
        typeof chunk === "string"
          ? chunk
          : decoder.decode(chunk, { stream: true });
      buffer += decoded;

      for (;;) {
        const newlineIdx = buffer.indexOf("\n");
        if (newlineIdx < 0) {
          if (Buffer.byteLength(buffer, "utf8") > MAX_MCP_BODY_BYTES) {
            oversizedLine = true;
            buffer = "";
          }
          break;
        }
        const line = buffer.slice(0, newlineIdx);
        buffer = buffer.slice(newlineIdx + 1);
        if (oversizedLine) {
          oversizedLine = false;
          await emitResponse(
            jsonRpcError(
              null,
              JSONRPC_ERROR.PARSE_ERROR,
              "Request frame exceeds 1 MiB limit.",
            ),
          );
          continue;
        }
        if (Buffer.byteLength(line, "utf8") > MAX_MCP_BODY_BYTES) {
          await emitResponse(
            jsonRpcError(
              null,
              JSONRPC_ERROR.PARSE_ERROR,
              "Request frame exceeds 1 MiB limit.",
            ),
          );
          continue;
        }
        await processLine(line);
        if (shuttingDown) break;
      }
    }

    if (!shuttingDown) {
      const trailing = buffer + decoder.decode();
      if (oversizedLine) {
        await emitResponse(
          jsonRpcError(
            null,
            JSONRPC_ERROR.PARSE_ERROR,
            "Request frame exceeds 1 MiB limit.",
          ),
        );
      } else if (trailing.trim()) {
        if (Buffer.byteLength(trailing, "utf8") > MAX_MCP_BODY_BYTES) {
          await emitResponse(
            jsonRpcError(
              null,
              JSONRPC_ERROR.PARSE_ERROR,
              "Request frame exceeds 1 MiB limit.",
            ),
          );
        } else {
          await processLine(trailing);
        }
      }
    }
  } finally {
    signal?.removeEventListener("abort", onAbort);
    if (installProcessSignals) {
      process.removeListener("SIGINT", onProcessSignal);
      process.removeListener("SIGTERM", onProcessSignal);
    }
  }
}
