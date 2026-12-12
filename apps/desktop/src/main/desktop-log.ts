import {
  createServiceLogger,
  logHttpRequest,
  type JsonLogger,
  type RequestLogEvent,
} from "@linger/service-kit/node";

export function createDesktopLogger(): JsonLogger {
  return createServiceLogger("linger-desktop");
}

export function logDesktopRequest(
  logger: JsonLogger,
  event: RequestLogEvent,
): void {
  logHttpRequest(logger, event);
}
