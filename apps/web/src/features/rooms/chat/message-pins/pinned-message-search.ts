import {
  matchesSearchQuery,
  normalizeSearchQuery,
} from "@/features/search/search-text";

/** What the Pinned panel shows of a pin: its Message text and author. */
export interface PinnedMessageSearchTarget {
  message?: {
    author?: { display_name?: string | null } | null;
    raw_message?: string | null;
  } | null;
}

export interface PinnedMessageSearchResult<Pin> {
  count: number;
  /** The matching pins in their existing order. */
  items: Pin[];
}

/**
 * The pins whose Message text or author holds every word of the query,
 * case-insensitively. An empty query keeps every pin, so clearing restores the
 * list the panel showed before.
 */
export function searchPinnedMessages<Pin extends PinnedMessageSearchTarget>(
  pins: readonly Pin[],
  query: string,
): PinnedMessageSearchResult<Pin> {
  const safePins = Array.isArray(pins)
    ? pins.filter((pin): pin is Pin => Boolean(pin?.message))
    : [];
  const words = normalizeSearchQuery(typeof query === "string" ? query : "")
    .split(/\s+/u)
    .filter(Boolean);
  const items = words.length
    ? safePins.filter((pin) =>
        words.every((word) =>
          matchesSearchQuery(word, [
            typeof pin.message?.raw_message === "string"
              ? pin.message.raw_message
              : "",
            typeof pin.message?.author?.display_name === "string"
              ? pin.message.author.display_name
              : "",
          ]),
        ),
      )
    : [...safePins];
  return { count: items.length, items };
}
