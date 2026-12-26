/**
 * Local-only Rearview Desktop IPC bridge and pure formatting helpers.
 *
 * Hard invariant: ZERO outbound network calls. When running in a
 * non-Desktop browser, `getRearviewClient()` returns `null` quietly.
 */

export type RearviewMark = "\u2713" | "?" | "!";

export const REARVIEW_MARK_OK: RearviewMark = "\u2713";
export const REARVIEW_MARK_UNKNOWN: RearviewMark = "?";
export const REARVIEW_MARK_ERROR: RearviewMark = "!";

export interface RearviewPrivateMeta {
  readonly roomId?: string;
  readonly runId?: string;
  readonly agentActorId?: string;
}

export interface RearviewPublicEntry {
  readonly i: string;
  readonly t: string;
  readonly c: string;
  readonly m: RearviewMark;
}

export interface RearviewEntry extends RearviewPublicEntry {
  readonly x?: RearviewPrivateMeta;
}

export interface RearviewStatus {
  readonly available: boolean;
  readonly count: number;
  readonly lastMilestone: number;
  readonly ackedMilestone: number;
  readonly pendingMilestoneAck: boolean;
  readonly okCount: number;
  readonly errorCount: number;
  readonly unknownCount: number;
  readonly snapshotsDir: string;
}

export interface RearviewWaypointStats {
  readonly total: number;
  readonly error: number;
  readonly unknown: number;
}

export interface RearviewStats {
  readonly total: number;
  readonly byMark: Readonly<Record<RearviewMark, number>>;
  readonly byRoot: Readonly<Record<string, number>>;
  readonly byWaypoint: Readonly<Record<string, RearviewWaypointStats>>;
}

export interface RearviewEntriesRequest {
  readonly limit?: number;
  readonly offset?: number;
  readonly filter?: "all" | "issues" | RearviewMark;
  readonly query?: string;
}

export interface RearviewFreezeResult {
  readonly path: string;
  readonly filename: string;
  readonly lineCount: number;
  readonly previewLines: readonly string[];
  readonly content: string;
  readonly filter: "all" | "issues";
}

export interface RearviewAckResult {
  readonly count: number;
  readonly lastMilestone: number;
  readonly ackedMilestone: number;
  readonly pendingMilestoneAck: boolean;
}

export interface RearviewOpenSnapshotsResult {
  readonly ok: boolean;
  readonly path: string;
  readonly error?: string;
}

export interface RearviewClient {
  status(): Promise<RearviewStatus>;
  entries(request?: RearviewEntriesRequest): Promise<readonly RearviewEntry[]>;
  entry(request: { readonly id: string }): Promise<RearviewEntry | null>;
  stats(): Promise<RearviewStats>;
  freeze(request?: {
    readonly filter?: "all" | "issues";
  }): Promise<RearviewFreezeResult>;
  ack(request?: { readonly milestone?: number }): Promise<RearviewAckResult>;
  openSnapshotsFolder(request?: {
    readonly filename?: string;
  }): Promise<RearviewOpenSnapshotsResult>;
}

export interface ParsedRearviewStep {
  readonly name: string;
  readonly mark: RearviewMark;
}

export function getRearviewClient(): RearviewClient | null {
  if (typeof window === "undefined") return null;
  const candidate = (
    window as { lingerDesktop?: { rearview?: Partial<RearviewClient> } }
  ).lingerDesktop?.rearview;
  if (
    typeof candidate?.status === "function" &&
    typeof candidate?.entries === "function" &&
    typeof candidate?.entry === "function" &&
    typeof candidate?.stats === "function" &&
    typeof candidate?.freeze === "function" &&
    typeof candidate?.ack === "function" &&
    typeof candidate?.openSnapshotsFolder === "function"
  ) {
    return candidate as RearviewClient;
  }
  return null;
}

export function isDesktopRearviewAvailable(): boolean {
  return getRearviewClient() !== null;
}

export function parseRearviewChain(
  chain: string,
): readonly ParsedRearviewStep[] {
  if (!chain) return [];
  return chain
    .split(">")
    .filter(Boolean)
    .map((segment) => {
      const tail = segment.at(-1);
      if (tail === REARVIEW_MARK_ERROR || tail === REARVIEW_MARK_UNKNOWN) {
        return { name: segment.slice(0, -1), mark: tail };
      }
      return { name: segment, mark: REARVIEW_MARK_OK };
    });
}

/** Extracts strictly the 4 public columns, stripping private `x` metadata. */
export function toPublicRearviewEntry(
  entry: RearviewEntry,
): RearviewPublicEntry {
  return {
    i: entry.i,
    t: entry.t,
    c: entry.c,
    m: entry.m,
  };
}

/**
 * Formats strictly the 4 public columns for chat troubleshooting.
 * Private `x` fields (`roomId`, `runId`, `agentActorId`) are NEVER included.
 */
export function formatPublicRearviewLine(entry: RearviewPublicEntry): string {
  return `${entry.t} ${entry.i} ${entry.c} ${entry.m}`;
}

export function formatPublicRearviewPromptBlock(
  entries: readonly RearviewPublicEntry[],
): string {
  if (entries.length === 0) return "";
  const lines = entries.map((entry) => formatPublicRearviewLine(entry));
  return `[Rearview Public Trail]\n${lines.join("\n")}`;
}

export function formatRearviewShortTime(
  utcMinute: string,
  includeUtc = false,
): string {
  const match = /^\d{4}-(\d{2}-\d{2})T(\d{2}:\d{2})Z$/.exec(utcMinute);
  if (!match) return utcMinute;
  return includeUtc ? `${match[1]} ${match[2]} UTC` : `${match[1]} ${match[2]}`;
}

export function formatRearviewClockOnly(utcMinute: string): string {
  const match = /T(\d{2}:\d{2})Z$/.exec(utcMinute);
  return match ? match[1]! : utcMinute;
}

// Unicode escapes keep repository source strictly English-only while matching
// Chinese `@\u8db3\u8ff9` and `@\u5012\u540e\u955c` composer mention triggers.
const REARVIEW_TRIGGER_PREFIXES = [
  "\u8db3\u8ff9",
  "\u5012\u540e\u955c",
  "rearview",
  "trail",
  "rv_",
] as const;

export interface ParsedRearviewMentionQuery {
  readonly matched: boolean;
  readonly filterMark?: RearviewMark | "issues";
  readonly searchText: string;
}

/**
 * Matches `@\u8db3\u8ff9`, `@\u5012\u540e\u955c`, `@rearview`, `@trail`, and `@rv_*`
 * (including progressive prefixes like `@\u8db3`, `@\u5012`, `@rear`, `@rv`).
 */
export function parseRearviewMentionQuery(
  rawQuery: string,
): ParsedRearviewMentionQuery {
  const trimmed = rawQuery.trim().toLowerCase();
  if (!trimmed) {
    return { matched: false, searchText: "" };
  }

  // Direct ID lookup: `@rv` or `@rv_a1b2...`
  if (trimmed === "rv" || trimmed.startsWith("rv_")) {
    return {
      matched: true,
      searchText: trimmed.startsWith("rv_") ? trimmed : "",
    };
  }

  // Exact prefix match against trigger keywords (with optional trailing filter).
  for (const prefix of REARVIEW_TRIGGER_PREFIXES) {
    if (trimmed === prefix || prefix.startsWith(trimmed)) {
      // Avoid hijacking single-letter ASCII `@r` / `@t` meant for people/docs.
      if (/^[a-z]$/.test(trimmed)) continue;
      return { matched: true, searchText: "" };
    }
    if (trimmed.startsWith(`${prefix} `) || trimmed.startsWith(`${prefix}:`)) {
      const rest = trimmed.slice(prefix.length + 1).trim();
      if (rest === "!" || rest === "error" || rest === "err") {
        return {
          matched: true,
          filterMark: REARVIEW_MARK_ERROR,
          searchText: "",
        };
      }
      if (rest === "?" || rest === "unknown") {
        return {
          matched: true,
          filterMark: REARVIEW_MARK_UNKNOWN,
          searchText: "",
        };
      }
      if (rest === "!?" || rest === "?!" || rest === "issues") {
        return { matched: true, filterMark: "issues", searchText: "" };
      }
      return { matched: true, searchText: rest };
    }
  }

  return { matched: false, searchText: "" };
}

/**
 * Prioritizes recent issue entries (`!` / `?`) alongside the latest entries so
 * troubleshooting in chat surfaces degraded runs immediately.
 */
export function filterRearviewMentionEntries(
  entries: readonly RearviewEntry[],
  parsed: ParsedRearviewMentionQuery,
  limit = 10,
): readonly RearviewEntry[] {
  if (!parsed.matched) return [];

  let candidate = entries;
  if (parsed.filterMark === "issues") {
    candidate = candidate.filter(
      (entry) =>
        entry.m === REARVIEW_MARK_ERROR || entry.m === REARVIEW_MARK_UNKNOWN,
    );
  } else if (parsed.filterMark) {
    candidate = candidate.filter((entry) => entry.m === parsed.filterMark);
  }

  if (parsed.searchText) {
    const needle = parsed.searchText;
    candidate = candidate.filter((entry) =>
      `${entry.i} ${entry.t} ${entry.c} ${entry.m}`
        .toLowerCase()
        .includes(needle),
    );
  }

  // Surface issues first when no explicit search term narrows down by ID,
  // preserving newest-first recency within each bucket.
  if (!parsed.searchText && !parsed.filterMark) {
    const issues = candidate.filter((entry) => entry.m !== REARVIEW_MARK_OK);
    const ok = candidate.filter((entry) => entry.m === REARVIEW_MARK_OK);
    return [...issues.slice(0, 5), ...ok, ...issues.slice(5)].slice(0, limit);
  }

  return candidate.slice(0, limit);
}
