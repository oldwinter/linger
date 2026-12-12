export const DEFAULT_MAX_HTML_ATTACHMENT_BYTES = 2 * 1024 * 1024;
export const DEFAULT_MAX_HTML_ATTACHMENTS = 5;
export const HTML_ATTACHMENT_MEDIA_TYPE = "text/html";

const MAX_HTML_FILENAME_SLUG_LENGTH = 64;
const textEncoder = new TextEncoder();

// CommonMark §4.5 fence matcher: backtick info strings cannot contain backticks.
const FENCE_OPEN_RE = /^\s{0,3}(?:(`{3,})([^`\n]*)|(~{3,})(.*))$/;
const FENCE_CLOSE_RE = /^\s{0,3}(`{3,}|~{3,})\s*$/;
const HTML_START_PREFIX_RE =
  /^(?:<!doctype\s+html(?:\s[^>]*)?>|<html(?:\s[^>]*)?>)/i;
const HTML_END_SUFFIX_RE = /<\/html>\s*$/i;
const RAW_HTML_OPEN_RE =
  /(?:<!doctype\s+html(?:\s[^>]*)?>|<html(?:\s[^>]*)?>)/gi;
const RAW_HTML_CLOSE_RE = /<\/html>/gi;
const TITLE_TAG_RE = /<title\b[^>]*>([\s\S]*?)<\/title>/i;

const HTML_FENCE_LANGUAGES = new Set(["", "html", "htm"]);

export interface HtmlPageAttachment {
  readonly filename: string;
  readonly mediaType: typeof HTML_ATTACHMENT_MEDIA_TYPE;
  readonly bytes: Uint8Array;
  readonly title?: string;
}

export interface ExtractHtmlPageAttachmentsOptions {
  readonly maxBytesPerDocument?: number;
  readonly maxAttachments?: number;
  readonly fallbackNotice?: (
    attachments: readonly HtmlPageAttachment[],
  ) => string;
}

export interface HtmlPageExtractionResult {
  readonly text: string;
  readonly attachments: readonly HtmlPageAttachment[];
  readonly extracted: boolean;
  readonly skippedCount: number;
}

function decodeMinimalHtmlEntities(raw: string): string {
  return raw
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&nbsp;/gi, " ");
}

function extractHtmlTitle(documentHtml: string): string | undefined {
  const match = TITLE_TAG_RE.exec(documentHtml);
  if (!match?.[1]) return undefined;
  const cleaned = decodeMinimalHtmlEntities(match[1])
    .replace(/\s+/g, " ")
    .trim();
  return cleaned || undefined;
}

/**
 * Converts an HTML `<title>` into a safe lowercase ASCII slug filename ending
 * in `.html`, falling back to `page-<ordinal>.html` when no ASCII slug exists.
 */
export function sanitizeHtmlAttachmentFilename(
  title: string | undefined,
  ordinal: number,
  usedFilenames: Set<string>,
): string {
  const normalized = (title ?? "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, MAX_HTML_FILENAME_SLUG_LENGTH)
    .replace(/-+$/g, "");
  const base = normalized || `page-${String(ordinal)}`;
  let candidate = `${base}.html`;
  let suffix = 2;
  while (usedFilenames.has(candidate)) {
    candidate = `${base}-${String(suffix)}.html`;
    suffix += 1;
  }
  usedFilenames.add(candidate);
  return candidate;
}

/**
 * Reports whether a trimmed string is a complete HTML document (starting with
 * `<!doctype html>` or `<html...>` and ending with `</html>`), excluding small
 * inline HTML snippets like `<b>hi</b>` or `<div>demo</div>`.
 */
export function isCompleteHtmlDocument(raw: string): boolean {
  const trimmed = raw.replace(/^\uFEFF/, "").trim();
  if (!trimmed) return false;
  return HTML_START_PREFIX_RE.test(trimmed) && HTML_END_SUFFIX_RE.test(trimmed);
}

function defaultFallbackNotice(
  attachments: readonly HtmlPageAttachment[],
): string {
  if (attachments.length === 1) {
    return `Attached HTML page: ${attachments[0]!.filename}`;
  }
  const names = attachments.map((item) => item.filename).join(", ");
  return `Attached ${String(attachments.length)} HTML pages: ${names}`;
}

function isInsideInlineBackticks(source: string, index: number): boolean {
  const lineStart = source.lastIndexOf("\n", index - 1) + 1;
  const prefix = source.slice(lineStart, index);
  let backticks = 0;
  for (let i = 0; i < prefix.length; i += 1) {
    if (prefix[i] === "`") backticks += 1;
  }
  return backticks % 2 === 1;
}

interface ExtractionState {
  readonly maxBytes: number;
  readonly maxAttachments: number;
  readonly usedFilenames: Set<string>;
  readonly attachments: HtmlPageAttachment[];
  skippedCount: number;
}

function tryAddHtmlAttachment(
  documentHtml: string,
  state: ExtractionState,
): boolean {
  const trimmed = documentHtml.replace(/^\uFEFF/, "").trim();
  if (!isCompleteHtmlDocument(trimmed)) return false;
  if (state.attachments.length >= state.maxAttachments) {
    state.skippedCount += 1;
    return false;
  }
  const bytes = textEncoder.encode(trimmed);
  if (bytes.byteLength === 0 || bytes.byteLength > state.maxBytes) {
    state.skippedCount += 1;
    return false;
  }
  const title = extractHtmlTitle(trimmed);
  const filename = sanitizeHtmlAttachmentFilename(
    title,
    state.attachments.length + 1,
    state.usedFilenames,
  );
  state.attachments.push({
    filename,
    mediaType: HTML_ATTACHMENT_MEDIA_TYPE,
    bytes,
    ...(title ? { title } : {}),
  });
  return true;
}

const LEADING_HTML_OPEN_AFTER_DOCTYPE_RE = /^\s*<html(?:\s[^>]*)?>/i;

function extractRawHtmlFromProse(
  prose: string,
  state: ExtractionState,
): string {
  if (!prose) return prose;
  let output = "";
  let cursor = 0;

  while (cursor < prose.length) {
    RAW_HTML_OPEN_RE.lastIndex = cursor;
    const openMatch = RAW_HTML_OPEN_RE.exec(prose);
    if (!openMatch) {
      output += prose.slice(cursor);
      break;
    }
    const openIndex = openMatch.index;
    const openToken = openMatch[0];
    const prevChar = openIndex > 0 ? prose[openIndex - 1] : undefined;
    const precededBySafeBoundary =
      prevChar === undefined || /\s/.test(prevChar);
    if (!precededBySafeBoundary || isInsideInlineBackticks(prose, openIndex)) {
      output += prose.slice(cursor, openIndex + openToken.length);
      cursor = openIndex + openToken.length;
      continue;
    }

    let searchAfter = openIndex + openToken.length;
    if (/^<!doctype/i.test(openToken)) {
      const htmlAfterDoctype = LEADING_HTML_OPEN_AFTER_DOCTYPE_RE.exec(
        prose.slice(searchAfter),
      );
      if (htmlAfterDoctype) {
        searchAfter += htmlAfterDoctype[0].length;
      }
    }

    RAW_HTML_CLOSE_RE.lastIndex = searchAfter;
    const closeMatch = RAW_HTML_CLOSE_RE.exec(prose);
    if (!closeMatch) {
      output += prose.slice(cursor);
      break;
    }

    // If a stray prose mention like "The <html> tag..." precedes a real
    // document root before </html>, skip the stray mention and start at the
    // real document root instead.
    RAW_HTML_OPEN_RE.lastIndex = searchAfter;
    const innerOpen = RAW_HTML_OPEN_RE.exec(prose);
    if (
      innerOpen &&
      innerOpen.index < closeMatch.index &&
      (innerOpen.index === 0 || /\s/.test(prose[innerOpen.index - 1]!)) &&
      !isInsideInlineBackticks(prose, innerOpen.index)
    ) {
      output += prose.slice(cursor, innerOpen.index);
      cursor = innerOpen.index;
      continue;
    }

    const closeEnd = closeMatch.index + closeMatch[0].length;
    const candidate = prose.slice(openIndex, closeEnd);

    if (tryAddHtmlAttachment(candidate, state)) {
      output += prose.slice(cursor, openIndex);
    } else {
      output += prose.slice(cursor, closeEnd);
    }
    cursor = closeEnd;
  }

  return output;
}

/**
 * Detects complete HTML documents (raw `<!doctype html>...</html>` /
 * `<html...>...</html>` or fenced ```` ```html ```` blocks) in an outbound IM
 * message, extracts each document into a size-capped `.html` attachment, and
 * strips the raw HTML wall from the remaining message text.
 */
export function extractHtmlPageAttachments(
  rawMessage: string,
  options: ExtractHtmlPageAttachmentsOptions = {},
): HtmlPageExtractionResult {
  if (
    !rawMessage ||
    (!/<html\b/i.test(rawMessage) && !/<!doctype\s+html/i.test(rawMessage))
  ) {
    return {
      text: rawMessage,
      attachments: [],
      extracted: false,
      skippedCount: 0,
    };
  }

  const state: ExtractionState = {
    maxBytes: Math.max(
      1,
      options.maxBytesPerDocument ?? DEFAULT_MAX_HTML_ATTACHMENT_BYTES,
    ),
    maxAttachments: Math.max(
      1,
      options.maxAttachments ?? DEFAULT_MAX_HTML_ATTACHMENTS,
    ),
    usedFilenames: new Set<string>(),
    attachments: [],
    skippedCount: 0,
  };

  const lines = rawMessage.replace(/\r\n?/g, "\n").split("\n");
  const outSegments: string[] = [];
  let proseLines: string[] = [];

  const flushProse = () => {
    if (proseLines.length === 0) return;
    const proseBlock = proseLines.join("\n");
    proseLines = [];
    outSegments.push(extractRawHtmlFromProse(proseBlock, state));
  };

  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    const openMatch = FENCE_OPEN_RE.exec(line);
    const fence = openMatch?.[1] ?? openMatch?.[3];
    if (!fence) {
      proseLines.push(line);
      i += 1;
      continue;
    }

    flushProse();
    const infoString = (openMatch?.[2] ?? openMatch?.[4] ?? "").trim();
    const lang = (infoString.split(/\s+/)[0] ?? "").toLowerCase();
    const fenceLines: string[] = [line];
    const bodyLines: string[] = [];
    let closed = false;
    i += 1;

    while (i < lines.length) {
      const current = lines[i]!;
      fenceLines.push(current);
      const closeMatch = FENCE_CLOSE_RE.exec(current)?.[1];
      if (
        closeMatch &&
        closeMatch[0] === fence[0] &&
        closeMatch.length >= fence.length
      ) {
        closed = true;
        i += 1;
        break;
      }
      bodyLines.push(current);
      i += 1;
    }

    if (
      closed &&
      HTML_FENCE_LANGUAGES.has(lang) &&
      tryAddHtmlAttachment(bodyLines.join("\n"), state)
    ) {
      continue;
    }
    outSegments.push(fenceLines.join("\n"));
  }
  flushProse();

  if (state.attachments.length === 0) {
    return {
      text: rawMessage,
      attachments: [],
      extracted: false,
      skippedCount: state.skippedCount,
    };
  }

  const remaining = outSegments
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  const text =
    remaining ||
    (options.fallbackNotice ?? defaultFallbackNotice)(state.attachments);

  return {
    text,
    attachments: state.attachments,
    extracted: true,
    skippedCount: state.skippedCount,
  };
}
