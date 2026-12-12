import {
  createServiceLogger,
  logHttpRequest,
  requestIdFromHeader,
  type JsonLogger,
  type RequestLogEvent,
} from "@linger/service-kit/node";

export function createCliLogger(): JsonLogger {
  return createServiceLogger("linger-teamhub-cli");
}

export function logCliRequest(
  logger: JsonLogger,
  event: RequestLogEvent,
): void {
  logHttpRequest(logger, {
    ...event,
    requestId: requestIdFromHeader(event.requestId),
  });
}
