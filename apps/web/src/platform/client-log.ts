import { acceptRequestId, REQUEST_ID_HEADER } from "@linger/service-kit";

export interface ClientLogFields {
  readonly requestId?: string;
  readonly method?: string;
  readonly path?: string;
  readonly status?: number;
  readonly durationMs?: number;
  readonly token?: string;
}

const SECRET_FIELD = /token|secret|password|credential|authorization/i;

function redact(fields: ClientLogFields): ClientLogFields {
  const safe: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(fields)) {
    safe[key] = SECRET_FIELD.test(key) ? "[Redacted]" : value;
  }
  return safe;
}

/** One JSON line for a browser request. The caller supplies the sink so tests stay quiet. */
export function clientLogLine(event: string, fields: ClientLogFields): string {
  return JSON.stringify({
    service: "linger-web",
    event,
    ...redact(fields),
    requestId: acceptRequestId(fields.requestId),
  });
}

export function requestIdForFetch(headers: Headers): string | undefined {
  return acceptRequestId(headers.get(REQUEST_ID_HEADER) ?? undefined);
}
