import { isDocumentCardSegment } from "@/features/teamhub/teamhub-message-content";
import { markdownPlainText } from "@/features/teamhub/markdown-plain-text";
import type { TeamHubMessagePresentation } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubMessage } from "@/features/teamhub/teamhub-types";
import {
  formatLocale,
  type Translate,
  type Translation,
} from "@/i18n/language";
import { dateTimeFormat } from "@/lib/date-format";

import type { DocumentCardMetadata } from "../../files/document-card-metadata";
import { chatHistoryRailMessages as m } from "./chat-history-rail.messages";

export const HISTORY_RAIL_MIN_PROMPTS = 3;
export const MAX_VISIBLE_RAIL_TICKS = 28;
const MAX_PREVIEW_CHARS = 120;

const IMAGE_EXTENSION_RE = /\.(?:png|jpe?g|gif|webp|avif|bmp|heic|heif|svg)$/iu;

export type PromptEntryKind = "text" | "image" | "attachment" | "fallback";

export interface PromptHistoryEntry {
  readonly id: string;
  readonly index: number;
  readonly createdAt: string;
  readonly createdAtMs: number;
  readonly preview: string;
  readonly searchText: string;
  readonly kind: PromptEntryKind;
}

export interface RailTickSlot {
  readonly key: string;
  readonly targetMessageId: string;
  readonly targetIndex: number;
  readonly preview: string;
  readonly isActive: boolean;
  readonly count: number;
}

interface CollectedAttachment {
  readonly key: string;
  readonly filename: string;
  readonly isImage: boolean;
}

export interface ExtractPromptEntriesOptions {
  readonly documentMetadata?: Readonly<Record<string, DocumentCardMetadata>>;
  readonly presentations?: Readonly<Record<string, TeamHubMessagePresentation>>;
  readonly t: Translate;
}

/**
 * Whether a Room message counts as a navigable user prompt in the History Rail.
 */
export function isUserPromptMessage(
  message: TeamHubMessage | null | undefined,
): message is TeamHubMessage {
  if (!message) return false;
  if (message.card_context_message_id) return false;
  if (message.message_kind === "agent_runtime") return false;
  if (message.message_kind === "room_notice") return false;
  if (message.card) return false;
  return message.author?.kind === "human";
}

function isImageMedia(
  mediaType: string | null | undefined,
  filename: string | null | undefined,
): boolean {
  if (
    typeof mediaType === "string" &&
    mediaType.toLowerCase().startsWith("image/")
  ) {
    return true;
  }
  if (
    typeof filename === "string" &&
    IMAGE_EXTENSION_RE.test(filename.trim())
  ) {
    return true;
  }
  return false;
}

function collectMessageAttachments(
  message: TeamHubMessage,
  options: ExtractPromptEntriesOptions,
): CollectedAttachment[] {
  const seenKeys = new Set<string>();
  const seenFilenamesFromAttachments = new Set<string>();
  const collected: CollectedAttachment[] = [];

  const pushAttachment = (
    key: string,
    rawFilename: string | null | undefined,
    mediaType: string | null | undefined,
    source: "attachment" | "segment",
  ) => {
    const filename = typeof rawFilename === "string" ? rawFilename.trim() : "";
    const dedupeKey = key || filename;
    if (!dedupeKey || seenKeys.has(dedupeKey)) return;
    if (
      source === "segment" &&
      filename &&
      seenFilenamesFromAttachments.has(filename.toLowerCase())
    ) {
      return;
    }
    seenKeys.add(dedupeKey);
    if (source === "attachment" && filename) {
      seenFilenamesFromAttachments.add(filename.toLowerCase());
    }
    collected.push({
      filename,
      isImage: isImageMedia(mediaType, filename),
      key: dedupeKey,
    });
  };

  if (Array.isArray(message.attachments)) {
    for (const attachment of message.attachments) {
      if (!attachment) continue;
      const meta = options.documentMetadata?.[attachment.document_id];
      pushAttachment(
        attachment.document_id || attachment.id,
        attachment.filename || meta?.version?.filename || meta?.title,
        attachment.media_type || meta?.version?.media_type,
        "attachment",
      );
    }
  }

  const presented = options.presentations?.[message.id]?.attachments;
  if (Array.isArray(presented)) {
    for (const attachment of presented) {
      if (!attachment) continue;
      const meta = options.documentMetadata?.[attachment.document.id];
      pushAttachment(
        attachment.document.id || attachment.id,
        attachment.filename || meta?.version?.filename || meta?.title,
        attachment.mediaType || meta?.version?.media_type,
        "attachment",
      );
    }
  }

  if (Array.isArray(message.segments)) {
    for (const segment of message.segments) {
      if (!segment) continue;
      if (segment.type === "file") {
        const meta = options.documentMetadata?.[segment.document_id];
        pushAttachment(
          segment.document_id || segment.document_version_id,
          segment.filename ||
            segment.content ||
            meta?.version?.filename ||
            meta?.title,
          segment.media_type || meta?.version?.media_type,
          "segment",
        );
      } else if (
        segment.type === "document" &&
        isDocumentCardSegment(segment)
      ) {
        const meta = options.documentMetadata?.[segment.document_id];
        pushAttachment(
          segment.document_id,
          meta?.version?.filename || segment.content || meta?.title,
          meta?.version?.media_type,
          "segment",
        );
      }
    }
  }

  return collected;
}

function extractRawPromptText(message: TeamHubMessage): string {
  if (Array.isArray(message.segments) && message.segments.length > 0) {
    let combined = "";
    for (const segment of message.segments) {
      if (!segment) continue;
      if (
        segment.type === "file" ||
        segment.type === "artifact_tree" ||
        segment.type === "html_fragment" ||
        segment.type === "meeting_notes" ||
        (segment.type === "document" && isDocumentCardSegment(segment))
      ) {
        continue;
      }
      if (typeof segment.content === "string") {
        combined += segment.content;
      }
    }
    return combined;
  }
  return typeof message.raw_message === "string" ? message.raw_message : "";
}

function normalizePromptText(raw: string): string {
  const plain = markdownPlainText(raw);
  return plain.replace(/\s+/gu, " ").trim();
}

function truncatePromptPreview(text: string): string {
  if (text.length <= MAX_PREVIEW_CHARS) return text;
  return `${text.slice(0, MAX_PREVIEW_CHARS - 1).trimEnd()}…`;
}

/**
 * Extracts a single lightweight prompt summary from a human message, ensuring
 * pure-image and attachment-only turns never produce blank rows.
 */
export function extractPromptEntry(
  message: TeamHubMessage,
  index: number,
  options: ExtractPromptEntriesOptions,
): PromptHistoryEntry {
  const { t } = options;
  const normalizedText = normalizePromptText(extractRawPromptText(message));
  const attachments = collectMessageAttachments(message, options);
  const attachmentNames = attachments
    .map((item) => item.filename)
    .filter(Boolean);

  let preview: string;
  let kind: PromptEntryKind;

  if (normalizedText.length > 0) {
    preview = truncatePromptPreview(normalizedText);
    kind = "text";
  } else if (attachments.length > 0) {
    const allImages = attachments.every((item) => item.isImage);
    if (allImages) {
      preview =
        attachments.length === 1
          ? t(m.imageFallback)
          : t(m.imagesFallback, { count: attachments.length });
      kind = "image";
    } else {
      const firstFile =
        attachments.find((item) => !item.isImage && item.filename)?.filename ||
        attachments[0]!.filename ||
        t(m.imageFallback);
      preview =
        attachments.length === 1
          ? truncatePromptPreview(firstFile)
          : truncatePromptPreview(
              t(m.attachmentMultipleFallback, {
                count: attachments.length - 1,
                filename: firstFile,
              }),
            );
      kind = "attachment";
    }
  } else {
    preview = t(m.emptyMessageFallback);
    kind = "fallback";
  }

  const searchPieces = [normalizedText || preview, ...attachmentNames].filter(
    Boolean,
  );
  const parsedTime = Date.parse(message.created_at);

  return {
    createdAt: message.created_at,
    createdAtMs: Number.isFinite(parsedTime) ? parsedTime : 0,
    id: message.id,
    index,
    kind,
    preview,
    searchText: searchPieces.join(" ").toLocaleLowerCase(),
  };
}

/**
 * Projects an ordered list of user prompt messages into lightweight entries.
 */
export function extractPromptEntries(
  userPromptMessages: readonly TeamHubMessage[],
  options: ExtractPromptEntriesOptions,
): readonly PromptHistoryEntry[] {
  const entries: PromptHistoryEntry[] = [];
  for (let i = 0; i < userPromptMessages.length; i += 1) {
    const message = userPromptMessages[i];
    if (!isUserPromptMessage(message)) continue;
    entries.push(extractPromptEntry(message, entries.length + 1, options));
  }
  return entries;
}

/**
 * Filters prompt entries by whitespace-separated case-insensitive keywords,
 * supporting both Chinese and English queries.
 */
export function filterPromptEntries(
  entries: readonly PromptHistoryEntry[],
  query: string,
): readonly PromptHistoryEntry[] {
  const terms = query.trim().toLocaleLowerCase().split(/\s+/u).filter(Boolean);
  if (terms.length === 0) return entries;
  return entries.filter((entry) =>
    terms.every((term) => entry.searchText.includes(term)),
  );
}

/**
 * Builds visual tick slots for the right-edge rail. Keeps 1:1 correspondence
 * up to `maxTicks` prompts, and proportionally compresses longer conversations
 * (e.g. 200+ turns) so the rail remains quiet, bounded, and legible.
 */
export function buildRailTicks(
  entries: readonly PromptHistoryEntry[],
  activeMessageId: string | null,
  maxTicks = MAX_VISIBLE_RAIL_TICKS,
): readonly RailTickSlot[] {
  if (entries.length === 0) return [];
  if (entries.length <= maxTicks) {
    return entries.map((entry) => ({
      count: 1,
      isActive: entry.id === activeMessageId,
      key: entry.id,
      preview: entry.preview,
      targetIndex: entry.index,
      targetMessageId: entry.id,
    }));
  }

  const ticks: RailTickSlot[] = [];
  for (let slot = 0; slot < maxTicks; slot += 1) {
    const start = Math.floor((slot * entries.length) / maxTicks);
    const end = Math.max(
      start + 1,
      Math.floor(((slot + 1) * entries.length) / maxTicks),
    );
    const slice = entries.slice(start, end);
    const activeInSlice = slice.find((entry) => entry.id === activeMessageId);
    const representative = activeInSlice ?? slice[0]!;
    ticks.push({
      count: slice.length,
      isActive: Boolean(activeInSlice),
      key: `bucket-${slot}-${representative.id}`,
      preview: representative.preview,
      targetIndex: representative.index,
      targetMessageId: representative.id,
    });
  }
  return ticks;
}

const clock24Formatters = new Map<string, Intl.DateTimeFormat>();
const clock12Formatters = new Map<string, Intl.DateTimeFormat>();
const monthDayTimeFormatters = new Map<string, Intl.DateTimeFormat>();
const fullDateFormatters = new Map<string, Intl.DateTimeFormat>();

function formatClockTime(
  date: Date,
  language: Translation["language"],
): string {
  const locale = formatLocale(language);
  const use24Hour = language === "zh-CN";
  const cache = use24Hour ? clock24Formatters : clock12Formatters;
  let formatter = cache.get(locale);
  if (!formatter) {
    formatter = dateTimeFormat(
      use24Hour
        ? { hour: "2-digit", hour12: false, minute: "2-digit" }
        : { hour: "numeric", minute: "2-digit" },
      locale,
    );
    cache.set(locale, formatter);
  }
  return formatter.format(date);
}

function formatMonthDayTime(
  date: Date,
  language: Translation["language"],
): string {
  const locale = formatLocale(language);
  let formatter = monthDayTimeFormatters.get(locale);
  if (!formatter) {
    formatter = dateTimeFormat(
      language === "zh-CN"
        ? {
            day: "numeric",
            hour: "2-digit",
            hour12: false,
            minute: "2-digit",
            month: "short",
          }
        : {
            day: "numeric",
            hour: "numeric",
            minute: "2-digit",
            month: "short",
          },
      locale,
    );
    monthDayTimeFormatters.set(locale, formatter);
  }
  return formatter.format(date);
}

function formatFullDate(date: Date, language: Translation["language"]): string {
  const locale = formatLocale(language);
  let formatter = fullDateFormatters.get(locale);
  if (!formatter) {
    formatter = dateTimeFormat(
      { day: "numeric", month: "short", year: "numeric" },
      locale,
    );
    fullDateFormatters.set(locale, formatter);
  }
  return formatter.format(date);
}

function isSameLocalDay(a: Date, b: Date): boolean {
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  );
}

/**
 * Formats a prompt timestamp for hover/selection preview in the History Rail
 * (e.g. "Just now", "3m ago", "Yesterday 2:20 PM" and localized Chinese forms).
 */
export function formatPromptRelativeTime(
  timestamp: string | number,
  nowMs: number,
  translation: Translation,
): string {
  const targetMs =
    typeof timestamp === "number" ? timestamp : Date.parse(timestamp);
  if (!Number.isFinite(targetMs)) return "";
  const { language, t } = translation;
  const targetDate = new Date(targetMs);
  const nowDate = new Date(nowMs);
  const diffMs = Math.max(0, nowMs - targetMs);

  if (diffMs < 60_000) {
    return t(m.justNow);
  }
  if (diffMs < 60 * 60_000) {
    return t(m.minutesAgo, { count: Math.floor(diffMs / 60_000) });
  }
  if (isSameLocalDay(targetDate, nowDate)) {
    const hours = Math.floor(diffMs / (60 * 60_000));
    if (hours < 6) {
      return t(m.hoursAgo, { count: hours });
    }
    return t(m.todayAt, { time: formatClockTime(targetDate, language) });
  }

  const yesterday = new Date(
    nowDate.getFullYear(),
    nowDate.getMonth(),
    nowDate.getDate() - 1,
  );
  if (isSameLocalDay(targetDate, yesterday)) {
    return t(m.yesterdayAt, { time: formatClockTime(targetDate, language) });
  }

  if (targetDate.getFullYear() === nowDate.getFullYear()) {
    return formatMonthDayTime(targetDate, language);
  }

  return formatFullDate(targetDate, language);
}
