/**
 * Decodes a single percent-encoded URI path segment without throwing on
 * malformed escape sequences (such as `%E0%A4%A`).
 */
export function safeDecodeURIComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}
