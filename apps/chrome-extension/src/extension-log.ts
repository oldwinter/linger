const REQUEST_ID_PATTERN = /^[A-Za-z0-9._:-]{8,128}$/;
const SECRET_FIELD = /token|secret|password|credential|authorization/i;

export interface ExtensionLogEvent {
  readonly requestId?: string;
  readonly method: string;
  readonly path: string;
  readonly status: number;
  readonly durationMs: number;
  readonly token?: string;
}

/** JSON line for an extension request. No Node APIs: the extension page is a browser. */
export function extensionLogLine(event: ExtensionLogEvent): string {
  const requestId = event.requestId?.trim() ?? "";
  const fields: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(event)) {
    if (key === "requestId") continue;
    fields[key] = SECRET_FIELD.test(key) ? "[Redacted]" : value;
  }
  return JSON.stringify({
    service: "linger-chrome-extension",
    event: "http.request",
    requestId: REQUEST_ID_PATTERN.test(requestId) ? requestId : undefined,
    ...fields,
  });
}
