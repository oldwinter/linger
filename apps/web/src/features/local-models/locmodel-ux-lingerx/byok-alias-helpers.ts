export const MAX_BYOK_DISPLAY_NAME_LENGTH = 64;

/**
 * Normalizes a user-supplied BYOK display alias: strips control characters,
 * trims leading/trailing whitespace, and enforces the 64-character cap.
 * Returns empty string when unset so callers fall back to the real `model_id`.
 */
export function sanitizeByokDisplayName(
  raw: string | null | undefined,
): string {
  if (typeof raw !== "string") return "";
  // eslint-disable-next-line no-control-regex
  const cleaned = raw.replace(/[\x00-\x1f\x7f]+/gu, " ").trim();
  if (!cleaned) return "";
  const chars = Array.from(cleaned);
  return chars.length <= MAX_BYOK_DISPLAY_NAME_LENGTH
    ? cleaned
    : chars.slice(0, MAX_BYOK_DISPLAY_NAME_LENGTH).join("").trim();
}

/**
 * Resolves the UI display name for a BYOK configuration: prefers the user's
 * custom `display_name` alias when set, otherwise falls back cleanly to the
 * real `model_id` (and then optional fallback).
 */
export function resolveByokDisplayLabel(
  byok:
    | {
        readonly display_name?: string | null;
        readonly model_id?: string | null;
      }
    | null
    | undefined,
  fallback = "",
): string {
  const alias = sanitizeByokDisplayName(byok?.display_name);
  if (alias) return alias;
  const modelId =
    typeof byok?.model_id === "string" ? byok.model_id.trim() : "";
  if (modelId) return modelId;
  return fallback;
}
