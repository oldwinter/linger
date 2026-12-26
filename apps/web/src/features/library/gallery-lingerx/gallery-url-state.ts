// Bidirectional URLSearchParams helpers for the Library Image Gallery.

export type GalleryUrlOrigin = "generated" | "all";

export interface GalleryUrlState {
  readonly hiddenOnly: boolean;
  readonly origin: GalleryUrlOrigin;
  readonly query: string;
  readonly roomId: string;
}

const FORBIDDEN_PARAM_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const MAX_ROOM_ID_LENGTH = 128;
const MAX_QUERY_LENGTH = 200;

function isControlCharCode(code: number): boolean {
  return (code >= 0 && code <= 0x1f) || code === 0x7f;
}

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    if (isControlCharCode(value.charCodeAt(i))) return true;
  }
  return false;
}

function stripControlChars(value: string): string {
  let out = "";
  for (let i = 0; i < value.length; i += 1) {
    if (!isControlCharCode(value.charCodeAt(i))) {
      out += value[i]!;
    }
  }
  return out;
}

function sanitizeRoomId(raw: string | null): string {
  if (!raw) return "";
  const trimmed = raw.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > MAX_ROOM_ID_LENGTH ||
    FORBIDDEN_PARAM_KEYS.has(trimmed) ||
    hasControlChars(trimmed)
  ) {
    return "";
  }
  return trimmed;
}

function sanitizeSearchQuery(raw: string | null): string {
  if (!raw) return "";
  return stripControlChars(raw).trim().slice(0, MAX_QUERY_LENGTH);
}

/**
 * Parses and sanitizes gallery filter & view parameters from URL search params.
 * Invalid, unknown, or prototype-polluting values fall back safely to defaults.
 */
export function parseGalleryUrlState(
  searchParams: URLSearchParams,
): GalleryUrlState {
  const rawOrigin = searchParams.get("origin");
  const origin: GalleryUrlOrigin = rawOrigin === "all" ? "all" : "generated";
  const roomId = sanitizeRoomId(searchParams.get("room"));
  const query = sanitizeSearchQuery(searchParams.get("q"));
  const hiddenOnly = searchParams.get("hidden") === "1";

  return {
    hiddenOnly,
    origin,
    query,
    roomId,
  };
}

/**
 * Merges gallery filter & view parameters into a cloned `URLSearchParams`
 * while preserving unrelated parameters (such as `tab=gallery`).
 */
export function buildGallerySearchParams(
  current: URLSearchParams,
  next: GalleryUrlState,
): URLSearchParams {
  const params = new URLSearchParams(current);

  if (next.origin === "all") {
    params.set("origin", "all");
  } else {
    params.delete("origin");
  }

  const cleanRoom = sanitizeRoomId(next.roomId);
  if (cleanRoom) {
    params.set("room", cleanRoom);
  } else {
    params.delete("room");
  }

  const cleanQuery = sanitizeSearchQuery(next.query);
  if (cleanQuery) {
    params.set("q", cleanQuery);
  } else {
    params.delete("q");
  }

  if (next.hiddenOnly) {
    params.set("hidden", "1");
  } else {
    params.delete("hidden");
  }

  return params;
}
