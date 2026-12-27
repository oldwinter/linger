import { redactSensitiveVoiceText } from "./voice-hardening-lingerx.js";

/**
 * Redacts credentials, Bearer/Basic/Cookie/API-key headers, internal URLs,
 * host paths, and explicit secrets from an error before logging so API keys
 * and per-process worker tokens never appear in diagnostics.
 */
export function sanitizeErrorForLog(
  error: unknown,
  secrets: readonly (string | undefined)[] = [],
): Record<string, unknown> {
  const redact = (input: string): string =>
    redactSensitiveVoiceText(input, secrets);
  if (error instanceof Error) {
    const record: Record<string, unknown> = {
      name: redact(error.name || "Error"),
      message: redact(error.message),
    };
    const code = (error as NodeJS.ErrnoException).code;
    if (typeof code === "string" && code.length > 0) {
      record.code = redact(code);
    }
    return record;
  }
  if (typeof error === "string") {
    return { message: redact(error) };
  }
  if (error && typeof error === "object") {
    const result: Record<string, unknown> = {};
    const source = error as Record<string, unknown>;
    if (typeof source.code === "number") {
      result.code = source.code;
    } else if (typeof source.code === "string") {
      result.code = redact(source.code);
    }
    if (typeof source.signal === "string") {
      result.signal = redact(source.signal);
    } else if (source.signal === null) {
      result.signal = null;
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
