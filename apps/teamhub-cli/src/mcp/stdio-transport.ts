import {
  JSONRPC_ERROR,
  MAX_MCP_BODY_BYTES,
  jsonRpcError,
  type JsonRpcResponse,
} from "./protocol.js";

export type McpRawMessageHandler = (
  rawJson: string,
  options?: { readonly signal?: AbortSignal },
) => Promise<JsonRpcResponse | readonly JsonRpcResponse[] | undefined>;

export interface McpStdioTransportOptions {
  readonly stdin: AsyncIterable<Uint8Array | string>;
  readonly stdout: (text: string) => void | Promise<void>;
  readonly signal?: AbortSignal;
  readonly installProcessSignals?: boolean;
}

function isShutdownStreamError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const code = "code" in error ? error.code : undefined;
  const name = "name" in error ? error.name : undefined;
  return (
    code === "ERR_STREAM_PREMATURE_CLOSE" ||
    code === "ABORT_ERR" ||
    name === "AbortError"
  );
}

export async function runMcpStdioTransport(
  handleRawMessage: McpRawMessageHandler,
  options: McpStdioTransportOptions,
): Promise<void> {
  const { stdin, stdout, signal, installProcessSignals = false } = options;
  const transportController = new AbortController();
  let shuttingDown = signal?.aborted === true;

  let resolveAbort: (() => void) | undefined;
  const abortPromise = new Promise<{ readonly aborted: true }>((resolve) => {
    resolveAbort = () => resolve({ aborted: true });
  });

  const triggerShutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    transportController.abort();
    resolveAbort?.();
    if (stdin === process.stdin) {
      if (typeof process.stdin.pause === "function") {
        process.stdin.pause();
      }
      if (typeof process.stdin.unref === "function") {
        process.stdin.unref();
      }
      if (
        !process.stdin.destroyed &&
        typeof process.stdin.destroy === "function"
      ) {
        process.stdin.destroy();
      }
    }
  };

  if (shuttingDown) {
    transportController.abort();
    resolveAbort?.();
  }

  const onAbort = () => {
    triggerShutdown();
  };
  signal?.addEventListener("abort", onAbort, { once: true });

  const onProcessSignal = () => {
    triggerShutdown();
  };
  if (installProcessSignals) {
    process.once("SIGINT", onProcessSignal);
    process.once("SIGTERM", onProcessSignal);
  }

  const effectiveSignal = signal
    ? AbortSignal.any([signal, transportController.signal])
    : transportController.signal;

  const decoder = new TextDecoder("utf-8", { fatal: false });
  let buffer = "";
  let oversizedLine = false;

  const emitResponse = async (
    response: JsonRpcResponse | readonly JsonRpcResponse[] | undefined,
  ): Promise<void> => {
    if (response === undefined || shuttingDown || effectiveSignal.aborted) {
      return;
    }
    await stdout(JSON.stringify(response) + "\n");
  };

  const processLine = async (rawLine: string): Promise<void> => {
    const trimmed = rawLine.trim();
    if (!trimmed || shuttingDown || effectiveSignal.aborted) return;
    try {
      const response = await handleRawMessage(trimmed, {
        signal: effectiveSignal,
      });
      await emitResponse(response);
    } catch (error) {
      if (shuttingDown || effectiveSignal.aborted) {
        return;
      }
      throw error;
    }
  };

  let iterator: AsyncIterator<Uint8Array | string> | undefined;

  try {
    if (shuttingDown) return;
    iterator = stdin[Symbol.asyncIterator]();

    for (;;) {
      if (shuttingDown || effectiveSignal.aborted) break;
      const nextPromise = iterator.next();
      // Attach a noop catch handler so if shutdown wins the race and the
      // destroyed Readable rejects with ERR_STREAM_PREMATURE_CLOSE, Node never
      // raises an unhandled rejection.
      nextPromise.catch(() => undefined);

      const raced = await Promise.race([
        nextPromise.then(
          (result) => ({ aborted: false as const, result }),
          (error: unknown) => ({ aborted: false as const, error }),
        ),
        abortPromise,
      ]);

      if (raced.aborted || shuttingDown || effectiveSignal.aborted) {
        break;
      }
      if ("error" in raced) {
        if (isShutdownStreamError(raced.error)) {
          break;
        }
        throw raced.error;
      }
      if (raced.result.done) {
        break;
      }

      const chunk = raced.result.value;
      const decoded =
        typeof chunk === "string"
          ? chunk
          : decoder.decode(chunk, { stream: true });
      buffer += decoded;

      for (;;) {
        if (shuttingDown || effectiveSignal.aborted) break;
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
        if (shuttingDown || effectiveSignal.aborted) break;
      }
    }

    if (!shuttingDown && !effectiveSignal.aborted) {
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
  } catch (error) {
    if (
      shuttingDown ||
      effectiveSignal.aborted ||
      isShutdownStreamError(error)
    ) {
      return;
    }
    throw error;
  } finally {
    signal?.removeEventListener("abort", onAbort);
    if (installProcessSignals) {
      process.removeListener("SIGINT", onProcessSignal);
      process.removeListener("SIGTERM", onProcessSignal);
    }
    if (iterator && typeof iterator.return === "function") {
      // Do not await indefinitely if an external generator ignores return().
      void Promise.resolve(iterator.return()).catch(() => undefined);
    }
  }
}
