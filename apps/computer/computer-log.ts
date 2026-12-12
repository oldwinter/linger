export interface ComputerLogEvent {
  readonly requestId: string;
  readonly method: string;
  readonly path: string;
  readonly status: number;
  readonly durationMs: number;
  readonly token?: string;
}

const SECRET_FIELD = /token|secret|password|credential|authorization/i;

/** JSON line for a Computer request. Secret-like fields are redacted. */
export function computerLogLine(event: ComputerLogEvent): string {
  const fields: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(event)) {
    fields[key] = SECRET_FIELD.test(key) ? "[Redacted]" : value;
  }
  return JSON.stringify({
    service: "linger-computer",
    event: "http.request",
    ...fields,
  });
}
