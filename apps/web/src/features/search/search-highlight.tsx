import { Fragment, type ReactNode } from "react";

/** Wrap every case-insensitive occurrence of the query's words in <mark>. */
export function HighlightedText({
  query,
  text,
}: {
  query: string | null | undefined;
  text: string | null | undefined;
}): ReactNode {
  const safeText = typeof text === "string" ? text : "";
  const safeQuery = typeof query === "string" ? query : "";
  const words = safeQuery.toLocaleLowerCase().split(/\s+/u).filter(Boolean);
  if (!words.length || !safeText) return safeText;
  const lower = safeText.toLocaleLowerCase();
  const parts: ReactNode[] = [];
  let cursor = 0;
  while (cursor < safeText.length) {
    const match = earliestMatch(lower, words, cursor);
    if (!match) break;
    if (match.index > cursor) parts.push(safeText.slice(cursor, match.index));
    parts.push(
      <mark
        className="rounded-sm bg-(--app-comment-highlight)/25 px-px text-foreground"
        key={`${match.index}-${parts.length}`}
      >
        {safeText.slice(match.index, match.index + match.length)}
      </mark>,
    );
    cursor = match.index + match.length;
  }
  if (cursor < safeText.length) parts.push(safeText.slice(cursor));
  return parts.map((part, position) => (
    <Fragment key={position}>{part}</Fragment>
  ));
}

/** The leftmost occurrence of any word, preferring the longer word at a tie. */
function earliestMatch(text: string, words: readonly string[], from: number) {
  let found: { index: number; length: number } | undefined;
  for (const word of words) {
    const index = text.indexOf(word, from);
    if (index < 0) continue;
    if (
      !found ||
      index < found.index ||
      (index === found.index && word.length > found.length)
    ) {
      found = { index, length: word.length };
    }
  }
  return found;
}
