import { createJsonLogger, type JsonLogger } from "./json-logger.js";
import {
  acceptRequestId,
  REQUEST_ID_HEADER,
  type RequestLogEvent,
} from "./request-id.js";

export { REQUEST_ID_HEADER, type RequestLogEvent };

/** Keeps a caller-supplied request id, or mints one for this process. */
export function requestIdFromHeader(value: string | undefined): string {
  return acceptRequestId(value) ?? crypto.randomUUID();
}

/** One JSON line for an HTTP request. Secret field names stay redacted by the logger. */
export function logHttpRequest(
  logger: JsonLogger,
  event: RequestLogEvent,
): void {
  logger.log("info", "http.request", {
    requestId: event.requestId,
    method: event.method,
    path: event.path,
    status: event.status,
    durationMs: event.durationMs,
  });
}

export function createServiceLogger(service: string): JsonLogger {
  return createJsonLogger({ service });
}
