import { triggerArtifactDownload } from "@/features/rooms/files/artifact-preview-loader";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import type {
  TeamHubMessage,
  TeamHubMessagePage,
} from "@/features/teamhub/teamhub-types";
import { b14aModelCalmExportMessages as b14a } from "@/i18n/b14a-model-calm-export.messages";
import { translate, type Translate } from "@/i18n/language";

export const SIDE_CHAT_EXPORT_PAGE_SIZE = 100;
export const SIDE_CHAT_EXPORT_MAX_PAGES = 100;
export const SIDE_CHAT_EXPORT_MAX_MESSAGES = 20_000;
export const SIDE_CHAT_EXPORT_MAX_FILENAME_CODE_POINTS = 64;

const MARKDOWN_EXTENSION = ".md";
const MAX_STEM_CODE_POINTS =
  SIDE_CHAT_EXPORT_MAX_FILENAME_CODE_POINTS - MARKDOWN_EXTENSION.length;

const WINDOWS_RESERVED_BASENAMES = new Set([
  "CON",
  "PRN",
  "AUX",
  "NUL",
  "COM1",
  "COM2",
  "COM3",
  "COM4",
  "COM5",
  "COM6",
  "COM7",
  "COM8",
  "COM9",
  "LPT1",
  "LPT2",
  "LPT3",
  "LPT4",
  "LPT5",
  "LPT6",
  "LPT7",
  "LPT8",
  "LPT9",
]);

function isStrippedFilenameCodePoint(cp: number): boolean {
  // ASCII control chars + DEL + C1 controls
  if (cp <= 0x1f || (cp >= 0x7f && cp <= 0x9f)) return true;
  // Unicode bidi directional marks, embeddings, overrides, and isolates
  if (
    cp === 0x061c ||
    cp === 0x200e ||
    cp === 0x200f ||
    (cp >= 0x202a && cp <= 0x202e) ||
    (cp >= 0x2066 && cp <= 0x2069)
  ) {
    return true;
  }
  return false;
}

function isReplacedSeparatorCodePoint(cp: number): boolean {
  // Path separators, filesystem-unsafe characters, and ASCII/Unicode whitespace
  if (
    cp === 0x2f || // /
    cp === 0x5c || // \
    cp === 0x3a || // :
    cp === 0x2a || // *
    cp === 0x3f || // ?
    cp === 0x22 || // "
    cp === 0x3c || // <
    cp === 0x3e || // >
    cp === 0x7c || // |
    cp === 0x20 || // space
    cp === 0x09 || // tab
    cp === 0x0a || // LF
    cp === 0x0d || // CR
    cp === 0xa0 || // NBSP
    cp === 0x3000 // ideographic space
  ) {
    return true;
  }
  return false;
}

/**
 * Produces a safe, single-pass O(n) Markdown filename (`<= 64` Unicode code
 * points including `.md`):
 * - Strips ASCII/C1 control chars, Unicode bidi overrides/isolates, and lone
 *   UTF-16 surrogates.
 * - Neutralizes path separators (`/`, `\`) and filesystem-unsafe punctuation.
 * - Guards Windows reserved device names (`CON`, `PRN`, `AUX`, `NUL`,
 *   `COM1..9`, `LPT1..9`).
 * - Truncates cleanly on Unicode code-point boundaries (never splitting an
 *   Emoji surrogate pair).
 */
export function sanitizeSideChatExportFilename(
  rawTitle: string,
  fallbackStem: string = "side-chat",
): string {
  const safeStem =
    sanitizeStem(rawTitle) || sanitizeStem(fallbackStem) || "side-chat";
  return `${safeStem}${MARKDOWN_EXTENSION}`;
}

function sanitizeStem(input: string): string {
  const units: string[] = [];
  let pendingHyphen = false;

  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    // Guard lone UTF-16 surrogates cleanly in O(n) without splitting valid pairs.
    let cp: number;
    let char: string;
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < input.length ? input.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        cp = ((code - 0xd800) << 10) + (next - 0xdc00) + 0x10000;
        char = input.slice(i, i + 2);
        i += 1;
      } else {
        // Lone high surrogate: strip
        continue;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      // Lone low surrogate: strip
      continue;
    } else {
      cp = code;
      char = input[i]!;
    }

    if (isStrippedFilenameCodePoint(cp)) {
      continue;
    }
    if (isReplacedSeparatorCodePoint(cp) || cp === 0x2d /* - */) {
      if (units.length > 0) {
        pendingHyphen = true;
      }
      continue;
    }
    if (pendingHyphen) {
      if (units.length >= MAX_STEM_CODE_POINTS) break;
      units.push("-");
      pendingHyphen = false;
    }
    if (units.length >= MAX_STEM_CODE_POINTS) break;
    units.push(char);
  }

  // Trim leading/trailing dots and hyphens so hidden files or `..` cannot form.
  let start = 0;
  let end = units.length;
  while (start < end && (units[start] === "." || units[start] === "-")) {
    start += 1;
  }
  while (end > start && (units[end - 1] === "." || units[end - 1] === "-")) {
    end -= 1;
  }
  let stem = units.slice(start, end).join("");
  if (!stem) return "";

  // Guard Windows reserved device names (including dotted forms like `CON.txt`).
  const firstDot = stem.indexOf(".");
  const baseUpper = (
    firstDot >= 0 ? stem.slice(0, firstDot) : stem
  ).toUpperCase();
  if (WINDOWS_RESERVED_BASENAMES.has(baseUpper)) {
    const prefixed = Array.from(`export-${stem}`).slice(
      0,
      MAX_STEM_CODE_POINTS,
    );
    let endTrimmed = prefixed.length;
    while (
      endTrimmed > 0 &&
      (prefixed[endTrimmed - 1] === "." || prefixed[endTrimmed - 1] === "-")
    ) {
      endTrimmed -= 1;
    }
    stem = prefixed.slice(0, endTrimmed).join("");
  }

  return stem;
}

function sanitizeMarkdownHeadingText(value: string): string {
  return value.replace(/[\r\n]+/gu, " ").trim();
}

function compareMessagesAscending(
  a: TeamHubMessage,
  b: TeamHubMessage,
): number {
  const seqA =
    typeof a.room_seq === "number" && Number.isFinite(a.room_seq)
      ? a.room_seq
      : null;
  const seqB =
    typeof b.room_seq === "number" && Number.isFinite(b.room_seq)
      ? b.room_seq
      : null;
  if (seqA !== null && seqB !== null && seqA !== seqB) {
    return seqA - seqB;
  }
  const timeA = Date.parse(a.created_at ?? "");
  const timeB = Date.parse(b.created_at ?? "");
  if (Number.isFinite(timeA) && Number.isFinite(timeB) && timeA !== timeB) {
    return timeA - timeB;
  }
  if ((a.created_at ?? "") !== (b.created_at ?? "")) {
    return (a.created_at ?? "") < (b.created_at ?? "") ? -1 : 1;
  }
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/**
 * Fetches all conversation messages for a single Side Chat or `/btw` cabin
 * directly from `GET /v0/rooms/{roomId}/messages` without touching TanStack
 * Query caches. Enforces hard `(room_id, tenant_id, message_kind)` isolation,
 * cursor-cycle protection, bounded pagination (100 pages / 20,000 messages),
 * ID deduplication, and ascending `(room_seq ?? created_at, id)` ordering.
 */
export async function fetchSideChatExportMessages({
  client,
  sideChatId,
  signal,
  tenantId,
}: {
  readonly client: Pick<TeamHubClient, "api">;
  readonly sideChatId: string;
  readonly signal?: AbortSignal;
  readonly tenantId: string;
}): Promise<TeamHubMessage[]> {
  if (!sideChatId || !tenantId) return [];
  const byId = new Map<string, TeamHubMessage>();
  const seenCursors = new Set<string>();
  let cursor: string | undefined;
  let pagesLoaded = 0;

  while (
    pagesLoaded < SIDE_CHAT_EXPORT_MAX_PAGES &&
    byId.size < SIDE_CHAT_EXPORT_MAX_MESSAGES
  ) {
    signal?.throwIfAborted();
    const page: TeamHubMessagePage = await teamHubData(
      client.api.GET("/v0/rooms/{roomId}/messages", {
        params: {
          path: { roomId: sideChatId },
          query: {
            ...(cursor ? { cursor } : {}),
            limit: SIDE_CHAT_EXPORT_PAGE_SIZE,
          },
        },
        ...(signal ? { signal } : {}),
      }),
    );
    signal?.throwIfAborted();
    pagesLoaded += 1;

    const items = Array.isArray(page?.items) ? page.items : [];
    for (const msg of items) {
      if (
        !msg ||
        typeof msg.id !== "string" ||
        !msg.id ||
        msg.room_id !== sideChatId ||
        msg.tenant_id !== tenantId ||
        msg.message_kind === "agent_runtime"
      ) {
        continue;
      }
      if (!byId.has(msg.id)) {
        if (byId.size >= SIDE_CHAT_EXPORT_MAX_MESSAGES) break;
        byId.set(msg.id, msg);
      }
    }

    const pageMeta =
      page &&
      typeof page === "object" &&
      page.page &&
      typeof page.page === "object"
        ? page.page
        : undefined;
    if (!pageMeta?.has_more) {
      break;
    }
    const nextCursor = pageMeta.next_cursor;
    if (!nextCursor || seenCursors.has(nextCursor)) {
      break;
    }
    seenCursors.add(nextCursor);
    cursor = nextCursor;
  }

  return Array.from(byId.values()).sort(compareMessagesAscending);
}

function extractMessageText(message: TeamHubMessage): string {
  const raw =
    typeof message.raw_message === "string" ? message.raw_message.trim() : "";
  if (raw) return raw;
  if (!Array.isArray(message.segments)) return "";
  return message.segments
    .map((segment) =>
      segment &&
      typeof segment === "object" &&
      "content" in segment &&
      typeof segment.content === "string"
        ? segment.content
        : "",
    )
    .join("")
    .trim();
}

export function formatSideChatMarkdown({
  exportedAt = new Date().toISOString(),
  messages,
  parentRoomLabel,
  t = translate,
  title,
}: {
  readonly exportedAt?: string;
  readonly messages: readonly TeamHubMessage[];
  readonly parentRoomLabel?: string;
  readonly t?: Translate;
  readonly title: string;
}): string {
  const headingTitle =
    sanitizeMarkdownHeadingText(title) ||
    sanitizeMarkdownHeadingText(t(b14a.exportMarkdownDefaultSideChatTitle));
  const cleanParentLabel = parentRoomLabel
    ? sanitizeMarkdownHeadingText(parentRoomLabel)
    : "";
  const metaLines: string[] = [];
  if (cleanParentLabel) {
    metaLines.push(
      `- ${t(b14a.exportMarkdownHeadingParent)}: ${cleanParentLabel}`,
    );
  }
  metaLines.push(`- ${t(b14a.exportMarkdownHeadingExportedAt)}: ${exportedAt}`);
  metaLines.push(
    `- ${t(b14a.exportMarkdownHeadingMessages)}: ${messages.length}`,
  );

  const sections: string[] = [`# ${headingTitle}`, metaLines.join("\n"), "---"];

  for (const message of messages) {
    const cleanAuthor =
      typeof message.author?.display_name === "string"
        ? sanitizeMarkdownHeadingText(message.author.display_name)
        : "";
    const author =
      cleanAuthor || (message.author?.kind === "agent" ? "Agent" : "User");
    const timestamp =
      typeof message.created_at === "string" && message.created_at.trim()
        ? ` · ${message.created_at.trim()}`
        : "";
    const body = extractMessageText(message);
    const attachmentNames = Array.isArray(message.attachments)
      ? message.attachments.flatMap((item) => {
          if (
            item &&
            typeof item === "object" &&
            "filename" in item &&
            typeof item.filename === "string"
          ) {
            const name = item.filename.trim();
            return name ? [name] : [];
          }
          return [];
        })
      : [];
    const parts: string[] = [`## ${author}${timestamp}`];
    if (body) parts.push(body);
    if (attachmentNames.length > 0) {
      parts.push(attachmentNames.map((name) => `- \`${name}\``).join("\n"));
    }
    sections.push(parts.join("\n\n"));
  }

  return `${sections.join("\n\n")}\n`;
}

export type SideChatMarkdownExportResult =
  | { readonly status: "empty" }
  | {
      readonly filename: string;
      readonly messageCount: number;
      readonly status: "exported";
    };

export async function exportSideChatToMarkdown({
  client,
  fallbackStem = "side-chat",
  parentRoomLabel,
  sideChatId,
  signal,
  t = translate,
  tenantId,
  title,
}: {
  readonly client: Pick<TeamHubClient, "api">;
  readonly fallbackStem?: string;
  readonly parentRoomLabel?: string;
  readonly sideChatId: string;
  readonly signal?: AbortSignal;
  readonly t?: Translate;
  readonly tenantId: string;
  readonly title: string;
}): Promise<SideChatMarkdownExportResult> {
  const messages = await fetchSideChatExportMessages({
    client,
    sideChatId,
    signal,
    tenantId,
  });
  signal?.throwIfAborted();
  if (messages.length === 0) {
    return { status: "empty" };
  }
  const markdown = formatSideChatMarkdown({
    messages,
    parentRoomLabel,
    t,
    title,
  });
  const filename = sanitizeSideChatExportFilename(title, fallbackStem);
  const blob = new Blob([markdown], { type: "text/markdown;charset=utf-8" });
  triggerArtifactDownload(blob, filename);
  return {
    filename,
    messageCount: messages.length,
    status: "exported",
  };
}
