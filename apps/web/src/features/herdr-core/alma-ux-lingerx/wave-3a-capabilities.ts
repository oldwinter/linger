import type { HerdrCoreStatusResponse, HerdrCoreTerminal } from "../types";

export const FEATURE_HERDR_CORE_ARCHIVE_V1 = "herdr_core_archive_v1";
export const FEATURE_HERDR_CORE_REWIND_V1 = "herdr_core_rewind_v1";
export const FEATURE_HERDR_CORE_SEARCH_V1 = "herdr_core_search_v1";
export const FEATURE_HERDR_CORE_SLEEP_V1 = "herdr_core_sleep_v1";

export function hasHerdrCoreFeature(
  status: HerdrCoreStatusResponse | null | undefined,
  feature: string,
): boolean {
  return Boolean(
    Array.isArray(status?.features) && status.features.includes(feature),
  );
}

export function hasArchiveFeature(
  status: HerdrCoreStatusResponse | null | undefined,
): boolean {
  return hasHerdrCoreFeature(status, FEATURE_HERDR_CORE_ARCHIVE_V1);
}

export function hasRewindFeature(
  status: HerdrCoreStatusResponse | null | undefined,
): boolean {
  return hasHerdrCoreFeature(status, FEATURE_HERDR_CORE_REWIND_V1);
}

export function hasSearchFeature(
  status: HerdrCoreStatusResponse | null | undefined,
): boolean {
  return hasHerdrCoreFeature(status, FEATURE_HERDR_CORE_SEARCH_V1);
}

export function hasSleepFeature(
  status: HerdrCoreStatusResponse | null | undefined,
): boolean {
  return hasHerdrCoreFeature(status, FEATURE_HERDR_CORE_SLEEP_V1);
}

export function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

/**
 * Restores focus to a dialog/drawer trigger element on close or conditional
 * unmount without stealing focus if focus was already explicitly moved to
 * another connected interactive control (e.g., composer input after Rewind)
 * or re-claimed during React StrictMode double-mount.
 */
export function restoreFocusIfUnclaimed(target: HTMLElement | null): void {
  if (!target) return;
  queueMicrotask(() => {
    if (!target.isConnected) return;
    const active = document.activeElement;
    if (
      !active ||
      active === document.body ||
      active === document.documentElement ||
      !active.isConnected
    ) {
      target.focus();
    }
  });
}

/**
 * Sanitizes errors for Everyday mode (`simple === true`) so raw backend
 * strings, technical identifiers, or English exception text never leak into
 * visible UI.
 */
export function formatSafeUserError(
  error: unknown,
  simple: boolean,
  localizedFallback: string,
): string {
  if (simple) {
    return localizedFallback;
  }
  if (error instanceof Error && error.message.trim().length > 0) {
    return error.message.trim();
  }
  return localizedFallback;
}

export interface SnippetSegment {
  readonly text: string;
  readonly match: boolean;
}

function foldChar(ch: string): string {
  return ch
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/gu, "")
    .toLowerCase();
}

/**
 * Pure React-safe snippet tokenizer for cross-session search hits.
 * Splits raw text into alternating plain and matched ranges using accent-folded
 * case-insensitive matching, without ever touching HTML or `innerHTML`.
 */
export function splitHighlightedSnippet(
  snippet: string,
  query: string,
): readonly SnippetSegment[] {
  if (!snippet) return [];
  const terms = query
    .trim()
    .split(/\s+/u)
    .map((term) => foldChar(term))
    .filter((term) => term.length > 0);
  if (terms.length === 0) {
    return [{ text: snippet, match: false }];
  }

  // Build index map from folded string positions back to original UTF-16 indices.
  const chars = Array.from(snippet);
  let folded = "";
  const foldedToStart: number[] = [];
  const foldedToEnd: number[] = [];
  let utf16Offset = 0;
  for (const ch of chars) {
    const startIdx = utf16Offset;
    const endIdx = utf16Offset + ch.length;
    utf16Offset = endIdx;
    const foldedPart = foldChar(ch);
    for (let j = 0; j < foldedPart.length; j += 1) {
      folded += foldedPart[j];
      foldedToStart.push(startIdx);
      foldedToEnd.push(endIdx);
    }
  }

  const ranges: { start: number; end: number }[] = [];
  for (const term of terms) {
    let searchFrom = 0;
    while (searchFrom < folded.length) {
      const idx = folded.indexOf(term, searchFrom);
      if (idx === -1) break;
      const origStart = foldedToStart[idx];
      const origEnd = foldedToEnd[idx + term.length - 1];
      if (origStart !== undefined && origEnd !== undefined) {
        ranges.push({ start: origStart, end: origEnd });
      }
      searchFrom = idx + Math.max(1, term.length);
    }
  }

  if (ranges.length === 0) {
    return [{ text: snippet, match: false }];
  }

  ranges.sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: { start: number; end: number }[] = [];
  for (const r of ranges) {
    const prev = merged[merged.length - 1];
    if (prev && r.start <= prev.end) {
      prev.end = Math.max(prev.end, r.end);
    } else {
      merged.push({ start: r.start, end: r.end });
    }
  }

  const segments: SnippetSegment[] = [];
  let cursor = 0;
  for (const r of merged) {
    if (r.start > cursor) {
      segments.push({ text: snippet.slice(cursor, r.start), match: false });
    }
    if (r.end > r.start) {
      segments.push({ text: snippet.slice(r.start, r.end), match: true });
    }
    cursor = r.end;
  }
  if (cursor < snippet.length) {
    segments.push({ text: snippet.slice(cursor), match: false });
  }
  return segments;
}

/**
 * Stable sort placing `pinned === true` terminals cleanly above unpinned
 * terminals while preserving the relative order within each group.
 */
export function sortNodesPinnedFirst<
  T extends { readonly terminal: HerdrCoreTerminal },
>(nodes: readonly T[]): T[] {
  const pinned: T[] = [];
  const rest: T[] = [];
  for (const node of nodes) {
    if (node.terminal.pinned) {
      pinned.push(node);
    } else {
      rest.push(node);
    }
  }
  return [...pinned, ...rest];
}

export function formatArchiveTimestamp(iso: string | undefined): string {
  if (!iso) return "";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  const date = new Date(ms);
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  const hours = String(date.getHours()).padStart(2, "0");
  const minutes = String(date.getMinutes()).padStart(2, "0");
  return `${year}-${month}-${day} ${hours}:${minutes}`;
}
