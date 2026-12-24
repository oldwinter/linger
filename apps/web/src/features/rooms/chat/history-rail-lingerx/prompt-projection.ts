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

export interface HighlightSegment {
  readonly matched: boolean;
  readonly text: string;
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
  readonly language?: string;
  readonly presentations?: Readonly<Record<string, TeamHubMessagePresentation>>;
  readonly t: Translate;
}

interface CachedBasePrompt {
  readonly attachmentRefs: readonly unknown[];
  readonly attachmentSig: string;
  readonly attachments: TeamHubMessage["attachments"];
  readonly createdAt: string;
  readonly createdAtMs: number;
  readonly docMetaSig: string;
  readonly kind: PromptEntryKind;
  readonly language: string;
  readonly presentation: TeamHubMessagePresentation | undefined;
  readonly presentationSig: string;
  readonly preview: string;
  readonly rawMessage: string;
  readonly searchText: string;
  readonly segmentRefs: readonly unknown[];
  readonly segmentSig: string;
  readonly segments: TeamHubMessage["segments"];
  readonly t: Translate;
}

interface CachedMessageDocIds {
  readonly attachmentRefs: readonly unknown[];
  readonly attachments: TeamHubMessage["attachments"];
  readonly docIds: readonly string[];
  readonly presentation: TeamHubMessagePresentation | undefined;
  readonly presentationAttachments:
    | TeamHubMessagePresentation["attachments"]
    | undefined;
  readonly presentationSig: string;
  readonly segmentRefs: readonly unknown[];
  readonly segments: TeamHubMessage["segments"];
  readonly sig: string;
}

const promptEntryCache = new WeakMap<TeamHubMessage, CachedBasePrompt>();
const messageDocIdsCache = new WeakMap<TeamHubMessage, CachedMessageDocIds>();
const EMPTY_DOC_IDS: readonly string[] = [];
const EMPTY_REFS: readonly unknown[] = [];
let promptMutationEpoch = 0;

function messageAttachmentsSignature(message: TeamHubMessage): string {
  const atts = message.attachments;
  if (!Array.isArray(atts) || atts.length === 0) return "";
  let sig = "";
  for (let i = 0; i < atts.length; i += 1) {
    const att = atts[i];
    const filename = typeof att?.filename === "string" ? att.filename : "";
    sig += `${att?.id ?? ""}:${att?.document_id ?? ""}:${att?.document_version_id ?? ""}:${att?.media_type ?? ""}:${filename.length}:${filename}|`;
  }
  return sig;
}

function presentationAttachmentsSignature(
  presentation: TeamHubMessagePresentation | undefined,
): string {
  const atts = presentation?.attachments;
  if (!Array.isArray(atts) || atts.length === 0) return "";
  let sig = "";
  for (let i = 0; i < atts.length; i += 1) {
    const att = atts[i];
    const filename = typeof att?.filename === "string" ? att.filename : "";
    sig += `${att?.id ?? ""}:${att?.document?.id ?? ""}:${att?.mediaType ?? ""}:${filename.length}:${filename}|`;
  }
  return sig;
}

function messageSegmentsSignature(message: TeamHubMessage): string {
  const segs = message.segments;
  if (!Array.isArray(segs) || segs.length === 0) return "";
  let sig = "";
  for (let i = 0; i < segs.length; i += 1) {
    const seg = segs[i];
    if (!seg) continue;
    const content = typeof seg.content === "string" ? seg.content : "";
    const presentation =
      "presentation" in seg && typeof seg.presentation === "string"
        ? seg.presentation
        : "";
    const docId =
      "document_id" in seg && typeof seg.document_id === "string"
        ? seg.document_id
        : "";
    const docVerId =
      "document_version_id" in seg &&
      typeof seg.document_version_id === "string"
        ? seg.document_version_id
        : "";
    const fileName =
      "filename" in seg && typeof seg.filename === "string" ? seg.filename : "";
    const mediaType =
      "media_type" in seg && typeof seg.media_type === "string"
        ? seg.media_type
        : "";
    sig += `${seg.type}:${presentation}:${docId}:${docVerId}:${fileName.length}:${fileName}:${mediaType}:${content.length}:${content}|`;
  }
  return sig;
}

function refsEqual(
  cached: readonly unknown[],
  live: readonly unknown[] | undefined,
): boolean {
  const len = Array.isArray(live) ? live.length : 0;
  if (cached.length !== len) return false;
  for (let i = 0; i < len; i += 1) {
    if (cached[i] !== live![i]) return false;
  }
  return true;
}

function hasSameObjectPromptMutation(
  message: TeamHubMessage | null | undefined,
  presentations?: Readonly<Record<string, TeamHubMessagePresentation>>,
): boolean {
  if (!message) return false;
  const cached = promptEntryCache.get(message);
  if (!cached) return false;
  if (
    cached.rawMessage !== message.raw_message ||
    cached.createdAt !== message.created_at ||
    cached.attachments !== message.attachments ||
    cached.segments !== message.segments ||
    !refsEqual(cached.attachmentRefs, message.attachments) ||
    !refsEqual(cached.segmentRefs, message.segments) ||
    cached.attachmentSig !== messageAttachmentsSignature(message) ||
    cached.segmentSig !== messageSegmentsSignature(message)
  ) {
    return true;
  }
  if (presentations !== undefined) {
    const presentation = presentations[message.id];
    if (
      cached.presentation !== presentation ||
      cached.presentationSig !== presentationAttachmentsSignature(presentation)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Checks whether any WeakMap-cached human prompt in `messages` had text,
 * timestamp, attachment, presentation-attachment, or segment fields
 * replaced/mutated in place on the same object reference.
 */
export function hasAnySameObjectPromptMutation(
  messages: readonly TeamHubMessage[],
  presentations?: Readonly<Record<string, TeamHubMessagePresentation>>,
): boolean {
  for (let i = 0; i < messages.length; i += 1) {
    if (hasSameObjectPromptMutation(messages[i], presentations)) {
      return true;
    }
  }
  return false;
}

/**
 * Returns a stable monotonic projection version for `useMemo` dependency lists:
 * stays constant across renders when no in-place mutation occurred, and
 * advances to `promptMutationEpoch + 1` whenever a WeakMap-cached human prompt
 * mutated in place so `useMemo` recomputes and persists the fresh entries
 * across subsequent close/reopen renders.
 */
export function getPromptProjectionVersion(
  messages: readonly TeamHubMessage[],
  presentations?: Readonly<Record<string, TeamHubMessagePresentation>>,
): number {
  return hasAnySameObjectPromptMutation(messages, presentations)
    ? promptMutationEpoch + 1
    : promptMutationEpoch;
}

const GRAPHEME_EXTEND_RE =
  /[\p{Mark}\p{Variation_Selector}\p{Emoji_Modifier}\u{E0020}-\u{E007F}\u200C]/u;

function isRegionalIndicator(cp: number): boolean {
  return cp >= 0x1f1e6 && cp <= 0x1f1ff;
}

/**
 * Fallback grapheme cluster splitter when `Intl.Segmenter` is unavailable.
 * Keeps ZWJ emoji sequences, variation selectors, skin-tone modifiers,
 * combining marks, and regional-indicator flag pairs intact.
 */
export function segmentGraphemesFallback(text: string): string[] {
  const codePoints = Array.from(text);
  const clusters: string[] = [];
  let i = 0;
  while (i < codePoints.length) {
    let cluster = codePoints[i]!;
    const firstCp = cluster.codePointAt(0)!;
    i += 1;

    if (
      isRegionalIndicator(firstCp) &&
      i < codePoints.length &&
      isRegionalIndicator(codePoints[i]!.codePointAt(0)!)
    ) {
      cluster += codePoints[i]!;
      i += 1;
    }

    while (i < codePoints.length) {
      const next = codePoints[i]!;
      if (next === "\u200d") {
        cluster += next;
        i += 1;
        if (i < codePoints.length) {
          cluster += codePoints[i]!;
          i += 1;
        }
        continue;
      }
      if (GRAPHEME_EXTEND_RE.test(next)) {
        cluster += next;
        i += 1;
        continue;
      }
      break;
    }

    clusters.push(cluster);
  }
  return clusters;
}

const GRAPHEME_SEGMENTER =
  typeof Intl !== "undefined" && typeof Intl.Segmenter === "function"
    ? new Intl.Segmenter(undefined, { granularity: "grapheme" })
    : null;

/**
 * Truncates text safely along grapheme / Unicode code-point boundaries so
 * UTF-16 surrogate pairs (emoji), ZWJ families, and combining sequences are
 * never split.
 */
export function truncatePromptPreview(
  text: string,
  maxUnits = MAX_PREVIEW_CHARS,
  options?: { readonly forceFallbackSegmenter?: boolean },
): string {
  if (maxUnits <= 0) return "";
  // Fast path: UTF-16 length <= maxUnits means grapheme count is also <= maxUnits.
  if (text.length <= maxUnits) return text;

  if (GRAPHEME_SEGMENTER && !options?.forceFallbackSegmenter) {
    const kept: string[] = [];
    let count = 0;
    for (const part of GRAPHEME_SEGMENTER.segment(text)) {
      count += 1;
      if (count <= maxUnits - 1) {
        kept.push(part.segment);
      } else if (count > maxUnits) {
        return `${kept.join("").trimEnd()}\u2026`;
      }
    }
    return text;
  }

  const clusters = segmentGraphemesFallback(text);
  if (clusters.length <= maxUnits) return text;
  return `${clusters
    .slice(0, maxUnits - 1)
    .join("")
    .trimEnd()}\u2026`;
}

/**
 * Splits `text` into matched/unmatched segments for case-insensitive keyword
 * highlighting while mapping lowered code units back to exact original UTF-16
 * code-point boundaries (prevents index drift on characters like Turkish `İ`
 * whose `.toLocaleLowerCase()` expands from 1 code unit to 2, and never splits
 * emoji surrogate pairs).
 */
export function splitHighlightedSegments(
  text: string | null | undefined,
  query: string | null | undefined,
): readonly HighlightSegment[] {
  const safeText = typeof text === "string" ? text : "";
  const safeQuery = typeof query === "string" ? query : "";
  const terms = safeQuery.toLocaleLowerCase().split(/\s+/u).filter(Boolean);
  if (terms.length === 0 || safeText.length === 0) {
    return safeText ? [{ matched: false, text: safeText }] : [];
  }

  // Build lowered string alongside exact original code-point boundary maps.
  const origStarts: number[] = [];
  const origEnds: number[] = [];
  let lowered = "";
  for (let i = 0; i < safeText.length; ) {
    const cp = safeText.codePointAt(i)!;
    const width = cp > 0xffff ? 2 : 1;
    const chunk = safeText.slice(i, i + width);
    const low = chunk.toLocaleLowerCase();
    for (let j = 0; j < low.length; j += 1) {
      origStarts.push(i);
      origEnds.push(i + width);
    }
    lowered += low;
    i += width;
  }

  // Collect all matches in lowered space and map back to original UTF-16 ranges.
  const rawRanges: Array<[number, number]> = [];
  let cursor = 0;
  while (cursor < lowered.length) {
    let best: { index: number; length: number } | undefined;
    for (const term of terms) {
      const idx = lowered.indexOf(term, cursor);
      if (idx < 0) continue;
      if (
        !best ||
        idx < best.index ||
        (idx === best.index && term.length > best.length)
      ) {
        best = { index: idx, length: term.length };
      }
    }
    if (!best) break;
    const startOrig = origStarts[best.index]!;
    const endOrig = origEnds[best.index + best.length - 1]!;
    rawRanges.push([startOrig, endOrig]);
    cursor = best.index + best.length;
  }

  if (rawRanges.length === 0) {
    return [{ matched: false, text: safeText }];
  }

  // Merge overlapping or touching original ranges.
  rawRanges.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged: Array<[number, number]> = [rawRanges[0]!];
  for (let i = 1; i < rawRanges.length; i += 1) {
    const [start, end] = rawRanges[i]!;
    const prev = merged.at(-1)!;
    if (start <= prev[1]) {
      if (end > prev[1]) prev[1] = end;
    } else {
      merged.push([start, end]);
    }
  }

  const segments: HighlightSegment[] = [];
  let pos = 0;
  for (const [start, end] of merged) {
    if (start > pos) {
      segments.push({ matched: false, text: safeText.slice(pos, start) });
    }
    segments.push({ matched: true, text: safeText.slice(start, end) });
    pos = end;
  }
  if (pos < safeText.length) {
    segments.push({ matched: false, text: safeText.slice(pos) });
  }
  return segments;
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

function collectReferencedDocumentIds(
  message: TeamHubMessage,
  presentation: TeamHubMessagePresentation | undefined,
): string[] {
  const ids: string[] = [];
  if (Array.isArray(message.attachments)) {
    for (const att of message.attachments) {
      if (att?.document_id) ids.push(att.document_id);
    }
  }
  if (Array.isArray(presentation?.attachments)) {
    for (const att of presentation.attachments) {
      if (att?.document?.id) ids.push(att.document.id);
    }
  }
  if (Array.isArray(message.segments)) {
    for (const seg of message.segments) {
      if (
        seg &&
        (seg.type === "file" ||
          (seg.type === "document" && isDocumentCardSegment(seg))) &&
        seg.document_id
      ) {
        ids.push(seg.document_id);
      }
    }
  }
  return ids;
}

function getCachedMessageDocIds(
  message: TeamHubMessage,
  presentation: TeamHubMessagePresentation | undefined,
  verifyInPlaceMutation = true,
): readonly string[] {
  const cached = messageDocIdsCache.get(message);
  if (cached !== undefined && cached.presentation === presentation) {
    if (!verifyInPlaceMutation) {
      return cached.docIds;
    }
    const sig = `${messageAttachmentsSignature(message)}#${messageSegmentsSignature(message)}`;
    const presentationSig = presentationAttachmentsSignature(presentation);
    if (
      cached.presentationAttachments === presentation?.attachments &&
      cached.presentationSig === presentationSig &&
      cached.attachments === message.attachments &&
      cached.segments === message.segments &&
      cached.sig === sig &&
      refsEqual(cached.attachmentRefs, message.attachments) &&
      refsEqual(cached.segmentRefs, message.segments)
    ) {
      return cached.docIds;
    }
  }
  const sig = `${messageAttachmentsSignature(message)}#${messageSegmentsSignature(message)}`;
  const presentationSig = presentationAttachmentsSignature(presentation);
  const ids = collectReferencedDocumentIds(message, presentation);
  const docIds = ids.length === 0 ? EMPTY_DOC_IDS : ids;
  messageDocIdsCache.set(message, {
    attachmentRefs: Array.isArray(message.attachments)
      ? [...message.attachments]
      : EMPTY_REFS,
    attachments: message.attachments,
    docIds,
    presentation,
    presentationAttachments: presentation?.attachments,
    presentationSig,
    segmentRefs: Array.isArray(message.segments)
      ? [...message.segments]
      : EMPTY_REFS,
    segments: message.segments,
    sig,
  });
  return docIds;
}

function docMetadataSignature(
  docIds: readonly string[],
  documentMetadata: Readonly<Record<string, DocumentCardMetadata>> | undefined,
): string {
  if (!documentMetadata || docIds.length === 0) return "";
  let sig = "";
  for (let i = 0; i < docIds.length; i += 1) {
    const id = docIds[i]!;
    const meta = documentMetadata[id];
    if (!meta) continue;
    sig += `${id}:${meta.version?.filename ?? ""}:${meta.title ?? ""}:${meta.version?.media_type ?? ""}|`;
  }
  return sig;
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

/**
 * Extracts a single lightweight prompt summary from a human message, ensuring
 * pure-image and attachment-only turns never produce blank rows. Caches base
 * extraction per immutable message object in a WeakMap keyed on its own
 * presentation, document metadata signature, and locale so assistant churn
 * never re-parses existing human prompts.
 */
export function extractPromptEntry(
  message: TeamHubMessage,
  index: number,
  options: ExtractPromptEntriesOptions,
): PromptHistoryEntry {
  const presentation = options.presentations?.[message.id];
  const presentationSig = presentationAttachmentsSignature(presentation);
  const language = options.language ?? "";
  const docIds = collectReferencedDocumentIds(message, presentation);
  const docMetaSig = docMetadataSignature(docIds, options.documentMetadata);
  const attachmentSig = messageAttachmentsSignature(message);
  const segmentSig = messageSegmentsSignature(message);

  const cached = promptEntryCache.get(message);
  if (
    cached &&
    cached.t === options.t &&
    cached.language === language &&
    cached.presentation === presentation &&
    cached.presentationSig === presentationSig &&
    cached.docMetaSig === docMetaSig &&
    cached.attachmentSig === attachmentSig &&
    cached.segmentSig === segmentSig &&
    cached.rawMessage === message.raw_message &&
    cached.segments === message.segments &&
    cached.attachments === message.attachments &&
    refsEqual(cached.attachmentRefs, message.attachments) &&
    refsEqual(cached.segmentRefs, message.segments) &&
    cached.createdAt === message.created_at
  ) {
    return {
      createdAt: message.created_at,
      createdAtMs: cached.createdAtMs,
      id: message.id,
      index,
      kind: cached.kind,
      preview: cached.preview,
      searchText: cached.searchText,
    };
  }

  const { t } = options;
  const normalizedText = normalizePromptText(extractRawPromptText(message));
  const attachments = collectMessageAttachments(message, options);
  const attachmentNames = attachments.flatMap((item) =>
    item.filename ? [item.filename] : [],
  );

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
  const createdAtMs = Number.isFinite(parsedTime) ? parsedTime : 0;
  const searchText = searchPieces.join(" ").toLocaleLowerCase();

  const attachmentRefs = Array.isArray(message.attachments)
    ? [...message.attachments]
    : EMPTY_REFS;
  const segmentRefs = Array.isArray(message.segments)
    ? [...message.segments]
    : EMPTY_REFS;

  promptEntryCache.set(message, {
    attachmentRefs,
    attachmentSig,
    attachments: message.attachments,
    createdAt: message.created_at,
    createdAtMs,
    docMetaSig,
    kind,
    language,
    presentation,
    presentationSig,
    preview,
    rawMessage: message.raw_message,
    searchText,
    segmentRefs,
    segmentSig,
    segments: message.segments,
    t,
  });

  // Prime combined (message, presentation) doc-id cache alongside prompt cache
  // so subsequent assistant streaming ticks with unrelated documentMetadata
  // changes incur zero human attachment/segment reads even when a human prompt
  // has presented attachments.
  messageDocIdsCache.set(message, {
    attachmentRefs,
    attachments: message.attachments,
    docIds: docIds.length === 0 ? EMPTY_DOC_IDS : docIds,
    presentation,
    presentationAttachments: presentation?.attachments,
    presentationSig,
    segmentRefs,
    segments: message.segments,
    sig: `${attachmentSig}#${segmentSig}`,
  });

  return {
    createdAt: message.created_at,
    createdAtMs,
    id: message.id,
    index,
    kind,
    preview,
    searchText,
  };
}

/**
 * Projects an ordered list of messages into lightweight user prompt entries.
 */
export function extractPromptEntries(
  messages: readonly TeamHubMessage[],
  options: ExtractPromptEntriesOptions,
): readonly PromptHistoryEntry[] {
  const entries: PromptHistoryEntry[] = [];
  let invalidatedExisting = false;
  for (let i = 0; i < messages.length; i += 1) {
    const message = messages[i];
    if (!isUserPromptMessage(message)) continue;
    const prevCached = promptEntryCache.get(message);
    entries.push(extractPromptEntry(message, entries.length + 1, options));
    if (prevCached && promptEntryCache.get(message) !== prevCached) {
      invalidatedExisting = true;
    }
  }
  if (invalidatedExisting) {
    promptMutationEpoch += 1;
  }
  return entries;
}

/**
 * Compares two message/presentation/metadata snapshots for History Rail
 * relevance without touching `author`, `attachments`, or `segments` on
 * unchanged human messages during assistant streaming ticks. Returns `true`
 * when only assistant messages, assistant presentations, or unrelated document
 * metadata changed (zero re-render, zero re-projection, zero human scans).
 */
export function arePromptInputsEquivalent(
  prev: {
    readonly documentMetadata?: Readonly<Record<string, DocumentCardMetadata>>;
    readonly messages: readonly TeamHubMessage[];
    readonly presentations?: Readonly<
      Record<string, TeamHubMessagePresentation>
    >;
  },
  next: {
    readonly documentMetadata?: Readonly<Record<string, DocumentCardMetadata>>;
    readonly messages: readonly TeamHubMessage[];
    readonly presentations?: Readonly<
      Record<string, TeamHubMessagePresentation>
    >;
  },
): boolean {
  const prevMsgs = prev.messages;
  const nextMsgs = next.messages;
  let isAssistantOnlyStreamTick = false;

  // Step 1: Compare message arrays touching ONLY slots whose reference changed
  // on assistant streaming ticks (zero human property scans). Fall back to
  // in-place WeakMap mutation verification only when no slot reference changed
  // (e.g. same-object mutation on reused or shallow-cloned message arrays).
  if (prevMsgs === nextMsgs) {
    const assistantPresentationOnly =
      prev.presentations !== next.presentations &&
      prev.documentMetadata === next.documentMetadata;
    if (assistantPresentationOnly) {
      isAssistantOnlyStreamTick = true;
    } else if (hasAnySameObjectPromptMutation(nextMsgs, next.presentations)) {
      return false;
    }
  } else {
    if (prevMsgs.length === nextMsgs.length) {
      let changedSlots = 0;
      for (let i = 0; i < prevMsgs.length; i += 1) {
        const a = prevMsgs[i];
        const b = nextMsgs[i];
        if (a === b) continue;
        changedSlots += 1;
        // Reference changed at slot i: check whether either side is a human prompt.
        const aHuman = isUserPromptMessage(a);
        const bHuman = isUserPromptMessage(b);
        if (aHuman || bHuman) {
          if (
            !aHuman ||
            !bHuman ||
            a.id !== b.id ||
            a.created_at !== b.created_at ||
            a.raw_message !== b.raw_message ||
            a.segments !== b.segments ||
            a.attachments !== b.attachments ||
            hasSameObjectPromptMutation(b, next.presentations)
          ) {
            return false;
          }
        }
      }
      if (changedSlots > 0) {
        isAssistantOnlyStreamTick = true;
      } else if (hasAnySameObjectPromptMutation(nextMsgs, next.presentations)) {
        return false;
      }
    } else if (
      nextMsgs.length > prevMsgs.length &&
      prefixReferencesEqual(prevMsgs, nextMsgs)
    ) {
      // Common append fast path (e.g. new assistant reply appended at tail).
      for (let i = prevMsgs.length; i < nextMsgs.length; i += 1) {
        if (isUserPromptMessage(nextMsgs[i])) return false;
      }
      isAssistantOnlyStreamTick = true;
    } else if (
      prevMsgs.length > nextMsgs.length &&
      prefixReferencesEqual(nextMsgs, prevMsgs)
    ) {
      // Common tail-removal fast path.
      for (let i = nextMsgs.length; i < prevMsgs.length; i += 1) {
        if (isUserPromptMessage(prevMsgs[i])) return false;
      }
      isAssistantOnlyStreamTick = true;
    } else {
      // Structural shift (e.g. older page prepended): compare human prompt sequence.
      let pi = 0;
      let ni = 0;
      while (pi < prevMsgs.length || ni < nextMsgs.length) {
        while (pi < prevMsgs.length && !isUserPromptMessage(prevMsgs[pi])) {
          pi += 1;
        }
        while (ni < nextMsgs.length && !isUserPromptMessage(nextMsgs[ni])) {
          ni += 1;
        }
        const a = prevMsgs[pi];
        const b = nextMsgs[ni];
        if (!a && !b) break;
        if (!a || !b) return false;
        if (
          (a !== b &&
            (a.id !== b.id ||
              a.created_at !== b.created_at ||
              a.raw_message !== b.raw_message ||
              a.segments !== b.segments ||
              a.attachments !== b.attachments)) ||
          hasSameObjectPromptMutation(b, next.presentations)
        ) {
          return false;
        }
        pi += 1;
        ni += 1;
      }
    }
  }

  // Step 2: Ignore assistant-only presentation updates.
  if (prev.presentations !== next.presentations) {
    const prevPres = prev.presentations;
    const nextPres = next.presentations;
    // Check only changed keys and see whether any changed key belongs to a human prompt.
    const changedIds = new Set<string>();
    if (prevPres) {
      for (const key of Object.keys(prevPres)) {
        if (prevPres[key] !== nextPres?.[key]) changedIds.add(key);
      }
    }
    if (nextPres) {
      for (const key of Object.keys(nextPres)) {
        if (prevPres?.[key] !== nextPres[key]) changedIds.add(key);
      }
    }
    if (changedIds.size > 0) {
      for (let i = nextMsgs.length - 1; i >= 0; i -= 1) {
        const msg = nextMsgs[i];
        if (msg && changedIds.has(msg.id) && isUserPromptMessage(msg)) {
          return false;
        }
      }
    }
  }

  // Step 3: Ignore documentMetadata updates not referenced by any human prompt.
  if (prev.documentMetadata !== next.documentMetadata) {
    const prevMeta = prev.documentMetadata;
    const nextMeta = next.documentMetadata;
    const changedDocIds = new Set<string>();
    if (prevMeta) {
      for (const key of Object.keys(prevMeta)) {
        if (prevMeta[key] !== nextMeta?.[key]) changedDocIds.add(key);
      }
    }
    if (nextMeta) {
      for (const key of Object.keys(nextMeta)) {
        if (prevMeta?.[key] !== nextMeta[key]) changedDocIds.add(key);
      }
    }
    if (changedDocIds.size > 0) {
      const verifyMutation = !isAssistantOnlyStreamTick;
      for (let i = 0; i < nextMsgs.length; i += 1) {
        const msg = nextMsgs[i];
        if (!msg) continue;
        const docIds = getCachedMessageDocIds(
          msg,
          next.presentations?.[msg.id],
          verifyMutation,
        );
        if (
          docIds.length > 0 &&
          docIds.some((id) => changedDocIds.has(id)) &&
          isUserPromptMessage(msg)
        ) {
          return false;
        }
      }
    }
  }

  return true;
}

function prefixReferencesEqual(
  shorter: readonly TeamHubMessage[],
  longer: readonly TeamHubMessage[],
): boolean {
  for (let i = 0; i < shorter.length; i += 1) {
    if (shorter[i] !== longer[i]) return false;
  }
  return true;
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
