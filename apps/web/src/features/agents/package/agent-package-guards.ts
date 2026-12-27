/**
 * Runtime payload guards for untrusted or partial Agent Package API responses.
 */
export function isPlainRecord(
  value: unknown,
): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function safeString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

export function trimmedString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}
