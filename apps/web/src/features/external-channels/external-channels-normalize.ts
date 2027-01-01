/** Returns a string value or an empty string for non-string runtime fields. */
export function asNonEmptyString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/** Returns a finite non-negative integer count or the provided fallback. */
export function finiteCountOr(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : fallback;
}

/** Filters malformed/null array elements, keeping only objects with a non-empty string id. */
export function filterValidExternalItems<T extends { readonly id: string }>(
  items: unknown,
): readonly T[] {
  if (!Array.isArray(items)) return [];
  return items.filter(
    (item): item is T =>
      Boolean(item) &&
      typeof item === "object" &&
      !Array.isArray(item) &&
      typeof (item as { readonly id?: unknown }).id === "string" &&
      (item as { readonly id: string }).id.trim().length > 0,
  );
}

/** Resolves a safe external asker label from display_name, external_user_id, or id. */
export function askerLabel(asker: {
  readonly id: string;
  readonly display_name?: unknown;
  readonly external_user_id?: unknown;
}): string {
  return (
    asNonEmptyString(asker.display_name) ||
    asNonEmptyString(asker.external_user_id) ||
    asker.id
  );
}

/** Resolves a safe binding workspace label from workspace_name, workspace_id, or id. */
export function bindingLabel(binding: {
  readonly id: string;
  readonly workspace_name?: unknown;
  readonly workspace_id?: unknown;
}): string {
  return (
    asNonEmptyString(binding.workspace_name) ||
    asNonEmptyString(binding.workspace_id) ||
    binding.id
  );
}

/** Extracts a safe http(s) deep-link URL from an external thread link record. */
export function safeExternalDeepLinkUrl(deepLink: unknown): string | null {
  if (!deepLink || typeof deepLink !== "object" || Array.isArray(deepLink)) {
    return null;
  }
  const url = (deepLink as { readonly url?: unknown }).url;
  return typeof url === "string" && /^https?:\/\//iu.test(url) ? url : null;
}
