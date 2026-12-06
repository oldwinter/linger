const BEARER_PATTERN = /Bearer\s+[^\s"',;)]+/gi;

/**
 * Redacts credentials and Bearer headers from an error before logging so API
 * keys and per-process worker tokens never appear in diagnostics.
 */
export function sanitizeErrorForLog(
  error: unknown,
  secrets: readonly (string | undefined)[] = [],
): Record<string, unknown> {
  const redact = (input: string): string => {
    let output = input.replace(BEARER_PATTERN, "Bearer [REDACTED]");
    for (const secret of secrets) {
      if (secret && secret.length > 0) {
        output = output.split(secret).join("[REDACTED]");
      }
    }
    return output;
  };
  if (error instanceof Error) {
    const record: Record<string, unknown> = {
      name: error.name,
      message: redact(error.message),
    };
    const code = (error as NodeJS.ErrnoException).code;
    if (typeof code === "string" && code.length > 0) {
      record.code = code;
    }
    return record;
  }
  if (typeof error === "string") {
    return { message: redact(error) };
  }
  if (error && typeof error === "object") {
    const result: Record<string, unknown> = {};
    const source = error as Record<string, unknown>;
    if (typeof source.code === "number" || typeof source.code === "string") {
      result.code = source.code;
    }
    if (typeof source.signal === "string" || source.signal === null) {
      result.signal = source.signal;
    }
    if (typeof source.message === "string") {
      result.message = redact(source.message);
    }
    if (Object.keys(result).length > 0) {
      return result;
    }
  }
  return { message: redact(String(error)) };
}
