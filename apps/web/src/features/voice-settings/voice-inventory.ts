/** Keep addressable rows when a Computer returns a partial model or voice list. */
export function voiceInventoryItems<T extends { readonly id: string }>(
  entries: readonly T[] | null | undefined,
): T[] {
  return Array.isArray(entries)
    ? entries.filter(
        (entry) => typeof entry?.id === "string" && entry.id.length > 0,
      )
    : [];
}
