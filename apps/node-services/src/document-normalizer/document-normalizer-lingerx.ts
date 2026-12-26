import { inflateRawSync } from "node:zlib";

import {
  MailParser,
  type AddressObject,
  type AttachmentStream,
  type Headers,
  type MessageText,
} from "mailparser";

import { DocumentNormalizationError } from "./document-normalizer.js";

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

const utf8StrictDecoder = new TextDecoder("utf-8", { fatal: true });
const utf8LossyDecoder = new TextDecoder("utf-8", { fatal: false });
const gb18030StrictDecoder = new TextDecoder("gb18030", { fatal: true });

export const MAX_WORKBOOK_TOTAL_CELLS = 100_000;
const SPARSE_PDF_NATIVE_TEXT_MAX_CHARS = 24;
const MIN_SPARSE_PDF_OCR_IMAGE_DIMENSION = 64;
const MAX_PDF_IMAGE_OBJECT_RESOLVE_MS = 5_000;

function crc32Bytes(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    crc = CRC32_TABLE[(crc ^ bytes[i]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function readInfoZipUnicodePath(
  source: Uint8Array,
  view: DataView,
  extraOffset: number,
  extraLength: number,
  rawNameBytes: Uint8Array,
): string | undefined {
  const end = extraOffset + extraLength;
  if (end > view.byteLength) return undefined;
  let cursor = extraOffset;
  while (cursor + 4 <= end) {
    const headerId = view.getUint16(cursor, true);
    const fieldLength = view.getUint16(cursor + 2, true);
    if (cursor + 4 + fieldLength > end) return undefined;
    if (headerId === 0x7075 && fieldLength >= 5) {
      const version = view.getUint8(cursor + 4);
      const expectedCrc = view.getUint32(cursor + 5, true);
      if (version === 1 && expectedCrc === crc32Bytes(rawNameBytes)) {
        try {
          return utf8StrictDecoder.decode(
            source.subarray(cursor + 9, cursor + 4 + fieldLength),
          );
        } catch {
          return undefined;
        }
      }
    }
    cursor += 4 + fieldLength;
  }
  return undefined;
}

/**
 * Decodes a ZIP entry filename honoring Info-ZIP Unicode Path Extra Field
 * (0x7075), UTF-8 bit 11 (0x0800), strict UTF-8, and GB18030/GBK fallback.
 */
export function decodeZipEntryFilename(
  source: Uint8Array,
  view: DataView,
  rawNameBytes: Uint8Array,
  flags: number,
  extraOffset: number,
  extraLength: number,
): string {
  const fromUnicodeExtra = readInfoZipUnicodePath(
    source,
    view,
    extraOffset,
    extraLength,
    rawNameBytes,
  );
  if (fromUnicodeExtra !== undefined) {
    return fromUnicodeExtra;
  }
  if ((flags & 0x0800) !== 0) {
    try {
      return utf8StrictDecoder.decode(rawNameBytes);
    } catch {
      return utf8LossyDecoder.decode(rawNameBytes);
    }
  }
  try {
    return utf8StrictDecoder.decode(rawNameBytes);
  } catch {
    // Fall through to legacy CJK codepage decoding.
  }
  try {
    return gb18030StrictDecoder.decode(rawNameBytes);
  } catch {
    return utf8LossyDecoder.decode(rawNameBytes);
  }
}

/**
 * Detects Unix symbolic link entries (S_IFLNK = 0o120000) recorded in a ZIP
 * central directory header.
 */
export function isUnixSymlinkZipEntry(
  versionMadeBy: number,
  externalFileAttributes: number,
): boolean {
  const hostOs = versionMadeBy >> 8;
  const unixMode = (externalFileAttributes >>> 16) & 0o170000;
  return hostOs === 3 && unixMode === 0o120000;
}

/**
 * Rejects path traversal, leading root/UNC slashes, Windows drive-letter paths,
 * and embedded NUL bytes in archive entry names.
 */
export function isUnsafeArchiveEntryPath(name: string): boolean {
  if (name.includes("\u0000")) return true;
  const normalized = name.replaceAll("\\", "/");
  return (
    normalized.startsWith("/") ||
    /^[A-Za-z]:/u.test(normalized) ||
    normalized.split("/").includes("..")
  );
}

export interface ZipByteRange {
  readonly start: number;
  readonly end: number;
}

/**
 * Detects overlapping local entry byte spans (overlap ZIP bombs where multiple
 * central directory entries alias the same compressed stream).
 */
export function hasOverlappingZipByteRanges(
  ranges: readonly ZipByteRange[],
): boolean {
  if (ranges.length < 2) return false;
  const sorted = [...ranges].sort((a, b) => a.start - b.start || a.end - b.end);
  for (let i = 1; i < sorted.length; i += 1) {
    if (sorted[i]!.start < sorted[i - 1]!.end) {
      return true;
    }
  }
  return false;
}

export type BoundedZipInflateResult =
  | { readonly kind: "ok"; readonly bytes: Uint8Array }
  | { readonly kind: "bomb" }
  | { readonly kind: "corrupt" };

/**
 * Extracts a single stored or raw-deflated ZIP entry using native zlib with a
 * hard `maxOutputLength` cap so spoofed-header ZIP bombs fail immediately with
 * zero unbounded memory allocation.
 */
export function inflateZipEntryBounded(
  source: Uint8Array,
  dataOffset: number,
  compressedBytes: number,
  uncompressedBytes: number,
  compressionMethod: number,
): BoundedZipInflateResult {
  const payload = source.subarray(dataOffset, dataOffset + compressedBytes);
  if (compressionMethod === 0) {
    if (payload.byteLength !== uncompressedBytes) {
      return { kind: "bomb" };
    }
    return { kind: "ok", bytes: Uint8Array.from(payload) };
  }
  if (compressionMethod !== 8) {
    return { kind: "corrupt" };
  }
  if (compressedBytes === 0 && uncompressedBytes > 0) {
    return { kind: "bomb" };
  }
  try {
    const inflated = inflateRawSync(payload, {
      maxOutputLength: Math.max(1, uncompressedBytes),
    });
    if (inflated.byteLength > uncompressedBytes) {
      return { kind: "bomb" };
    }
    return {
      kind: "ok",
      bytes: new Uint8Array(
        inflated.buffer,
        inflated.byteOffset,
        inflated.byteLength,
      ),
    };
  } catch (error) {
    if (error instanceof RangeError) {
      return { kind: "bomb" };
    }
    return { kind: "corrupt" };
  }
}

export interface StreamedMailResult {
  readonly hasHeaders: boolean;
  readonly subject: string | undefined;
  readonly fromText: string | undefined;
  readonly html: string | undefined;
  readonly text: string | undefined;
}

function isAddressObject(value: unknown): value is AddressObject {
  return (
    typeof value === "object" &&
    value !== null &&
    "text" in value &&
    typeof (value as { text?: unknown }).text === "string"
  );
}

/**
 * Parses an RFC 822 / MHTML message with `MailParser` while immediately
 * draining and releasing attachment streams instead of buffering attachments
 * in memory.
 */
export function parseMailWithoutBufferingAttachments(
  source: Uint8Array,
  maxHtmlLengthToParse: number,
): Promise<StreamedMailResult> {
  return new Promise<StreamedMailResult>((resolve, reject) => {
    let settled = false;
    const settleResolve = (result: StreamedMailResult): void => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    const settleReject = (error: unknown): void => {
      if (settled) return;
      settled = true;
      reject(error);
    };

    const parser = new MailParser({
      skipHtmlToText: true,
      skipTextToHtml: true,
      skipImageLinks: true,
      maxHtmlLengthToParse,
    });

    let headers: Headers | undefined;
    let html: string | undefined;
    let text: string | undefined;
    let reading = false;

    const drainNext = (): void => {
      reading = true;
      const chunk: AttachmentStream | MessageText | null = parser.read();
      if (chunk === null) {
        reading = false;
        return;
      }
      if (chunk.type === "text") {
        if (typeof chunk.html === "string") {
          html = chunk.html;
        }
        if (typeof chunk.text === "string") {
          text = chunk.text;
        }
        drainNext();
        return;
      }
      const attachment = chunk;
      let released = false;
      const releaseAttachment = (): void => {
        if (released) return;
        released = true;
        if (typeof attachment.release === "function") {
          attachment.release();
        }
      };
      const finishAttachment = (): void => {
        if (released) return;
        releaseAttachment();
        drainNext();
      };
      attachment.content.on("data", () => undefined);
      attachment.content.once("end", finishAttachment);
      attachment.content.once("close", finishAttachment);
      attachment.content.once("error", (err: unknown) => {
        releaseAttachment();
        settleReject(err);
      });
      if (
        "resume" in attachment.content &&
        typeof attachment.content.resume === "function"
      ) {
        attachment.content.resume();
      }
    };

    parser.on("error", settleReject);
    parser.on("headers", (parsedHeaders: Headers) => {
      headers = parsedHeaders;
    });
    parser.on("readable", () => {
      if (!reading) {
        drainNext();
      }
    });
    parser.on("end", () => {
      const rawSubject = headers?.get("subject");
      const rawFrom = headers?.get("from");
      settleResolve({
        hasHeaders: (headers?.size ?? 0) > 0,
        subject: typeof rawSubject === "string" ? rawSubject : undefined,
        fromText: isAddressObject(rawFrom) ? rawFrom.text : undefined,
        html,
        text,
      });
    });

    parser.end(
      Buffer.from(source.buffer, source.byteOffset, source.byteLength),
    );
  });
}

export function sanitizeMailHeaderLine(value: string): string {
  return value.replace(/[\r\n]+/gu, " ").trim();
}

/**
 * Single-pass XML entity decoder that rejects out-of-range, NUL, and lone
 * UTF-16 surrogate code points and never double-decodes numeric entities.
 */
export function decodeXmlEntitiesSafe(value: string): string {
  return value.replace(
    /&(?:#x([0-9a-fA-F]+)|#([0-9]+)|(nbsp|quot|apos|lt|gt|amp));/giu,
    (_match, hex?: string, decimal?: string, named?: string): string => {
      if (hex !== undefined || decimal !== undefined) {
        const code =
          hex !== undefined
            ? Number.parseInt(hex, 16)
            : Number.parseInt(decimal!, 10);
        if (
          !Number.isSafeInteger(code) ||
          code < 1 ||
          code > 0x10ffff ||
          (code >= 0xd800 && code <= 0xdfff)
        ) {
          return "";
        }
        return String.fromCodePoint(code);
      }
      switch (named?.toLowerCase()) {
        case "nbsp":
          return " ";
        case "quot":
          return '"';
        case "apos":
          return "'";
        case "lt":
          return "<";
        case "gt":
          return ">";
        case "amp":
          return "&";
        default:
          return "";
      }
    },
  );
}

function isLineBreakingTspanTag(attrs: string): boolean {
  if (/\by\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/iu.test(attrs)) {
    return true;
  }
  const dyMatch = /\bdy\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/iu.exec(attrs);
  if (!dyMatch) return false;
  const rawDy = (dyMatch[1] ?? dyMatch[2] ?? dyMatch[3] ?? "").trim();
  if (!rawDy) return false;
  const numeric = Number.parseFloat(rawDy);
  return Number.isFinite(numeric) && numeric !== 0;
}

/**
 * Extracts visible text blocks (`title`, `desc`, `text`) from an SVG document
 * while stripping `<script>`, `<style>`, `<metadata>`, and XML comments,
 * skipping self-closing tags, preserving literal CDATA, and honoring multiline
 * `<tspan>` vertical offsets.
 */
export function extractSvgTextBlocks(xml: string): string[] {
  const cdataParts: string[] = [];
  let tokenBase = "__LINGERX_SVG_CDATA_";
  while (xml.includes(tokenBase)) {
    tokenBase += "_";
  }

  const shielded = xml.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/gu, (_m, body) => {
    const index = cdataParts.length;
    cdataParts.push(typeof body === "string" ? body : "");
    return `${tokenBase}${index}__`;
  });

  const cleaned = shielded
    .replace(/<!--[\s\S]*?-->/gu, "")
    .replace(/<script(?:\s+[^>]*)?\/>/giu, "")
    .replace(/<script(?:\s+[^>]*)?>[\s\S]*?<\/script\s*>/giu, "")
    .replace(/<style(?:\s+[^>]*)?\/>/giu, "")
    .replace(/<style(?:\s+[^>]*)?>[\s\S]*?<\/style\s*>/giu, "")
    .replace(/<metadata(?:\s+[^>]*)?\/>/giu, "")
    .replace(/<metadata(?:\s+[^>]*)?>[\s\S]*?<\/metadata\s*>/giu, "");

  if (!/<svg(?:\s|>|\/)/iu.test(cleaned)) {
    throw new DocumentNormalizationError("DOCUMENT_SOURCE_INVALID");
  }

  const restorePattern = new RegExp(`${tokenBase}(\\d+)__`, "gu");
  const pieces: string[] = [];
  for (const tag of ["title", "desc", "text"] as const) {
    const pattern = new RegExp(
      `<${tag}(?:\\s+(?:[^>"'/]|/(?!>)|"[^"]*"|'[^']*')*)?>([\\s\\S]*?)</${tag}\\s*>`,
      "giu",
    );
    for (const match of cleaned.matchAll(pattern)) {
      const inner = match[1] ?? "";
      const withTspanBreaks = inner.replace(
        /<tspan\b([^>]*)>/giu,
        (_m, attrs: string) => (isLineBreakingTspanTag(attrs) ? "\n" : ""),
      );
      const stripped = withTspanBreaks.replace(/<[^>]+>/gu, "");
      const decoded = decodeXmlEntitiesSafe(stripped).replace(
        restorePattern,
        (_m, idx: string) => cdataParts[Number(idx)] ?? "",
      );
      const text = sanitizeNormalizedText(decoded)
        .replace(/[ \t]{2,}/gu, " ")
        .replace(/[ \t]*\n[ \t]*/gu, "\n")
        .replace(/\n{3,}/gu, "\n\n")
        .trim();
      if (text) {
        pieces.push(text);
      }
    }
  }
  return pieces;
}

export interface SheetRangePoint {
  readonly r: number;
  readonly c: number;
}

export interface SheetRangeBox {
  readonly s: SheetRangePoint;
  readonly e: SheetRangePoint;
}

export interface EffectiveSheetRange {
  readonly range: string;
  readonly cellCount: number;
}

/**
 * Resolves the effective populated range of an XLSX worksheet within a
 * remaining cumulative workbook cell budget. Rescues sheets whose declared
 * `<dimension ref>` is inflated by column/row formatting while still rejecting
 * truly oversized or sparse-corner tables.
 */
export function resolveEffectiveSheetRange(
  sheet: Record<string, unknown>,
  decodeRange: (ref: string) => SheetRangeBox,
  encodeRange: (box: SheetRangeBox) => string,
  decodeCell: (address: string) => SheetRangePoint,
  remainingCells: number,
): EffectiveSheetRange | null {
  const declaredRef = sheet["!ref"];
  if (typeof declaredRef !== "string" || !declaredRef) {
    return null;
  }
  const declared = decodeRange(declaredRef);
  const declaredCells =
    (declared.e.r - declared.s.r + 1) * (declared.e.c - declared.s.c + 1);
  if (declaredCells <= remainingCells) {
    return { range: declaredRef, cellCount: declaredCells };
  }

  let populatedCount = 0;
  let minR = Number.POSITIVE_INFINITY;
  let maxR = -1;
  let minC = Number.POSITIVE_INFINITY;
  let maxC = -1;

  for (const key of Object.keys(sheet)) {
    if (key.startsWith("!") || !/^[A-Z]+\d+$/u.test(key)) continue;
    const cell = sheet[key] as
      | { v?: unknown; w?: unknown; f?: unknown }
      | undefined;
    if (
      !cell ||
      (cell.v === undefined && cell.w === undefined && cell.f === undefined)
    ) {
      continue;
    }
    populatedCount += 1;
    if (populatedCount > remainingCells) {
      throw new DocumentNormalizationError("DOCUMENT_SOURCE_TOO_LARGE");
    }
    const point = decodeCell(key);
    if (point.r < minR) minR = point.r;
    if (point.r > maxR) maxR = point.r;
    if (point.c < minC) minC = point.c;
    if (point.c > maxC) maxC = point.c;
  }

  if (populatedCount === 0) {
    return null;
  }
  const actualCells = (maxR - minR + 1) * (maxC - minC + 1);
  if (actualCells > remainingCells) {
    throw new DocumentNormalizationError("DOCUMENT_SOURCE_TOO_LARGE");
  }
  return {
    range: encodeRange({
      s: { r: minR, c: minC },
      e: { r: maxR, c: maxC },
    }),
    cellCount: actualCells,
  };
}

export interface PdfObjectStoreLike {
  has(name: string): boolean;
  get(name: string, callback?: (data: unknown) => void): unknown;
}

export interface AsyncPdfPageLike {
  readonly objs: PdfObjectStoreLike;
  readonly commonObjs: PdfObjectStoreLike;
}

/**
 * Resolves a `pdfjs-dist` image XObject synchronously when already decoded, or
 * via pdfjs's asynchronous callback API with a bounded timeout and AbortSignal
 * so real scanned PDFs do not silently skip local OCR.
 */
export async function resolvePdfImageObjectAsync<T>(
  page: AsyncPdfPageLike,
  name: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<T | null> {
  if (signal?.aborted) return null;
  try {
    if (page.objs.has(name)) {
      return page.objs.get(name) as T;
    }
    if (page.commonObjs.has(name)) {
      return page.commonObjs.get(name) as T;
    }
  } catch {
    return null;
  }
  const waitMs = Math.min(timeoutMs, MAX_PDF_IMAGE_OBJECT_RESOLVE_MS);
  if (waitMs <= 0) return null;

  const store = name.startsWith("g_") ? page.commonObjs : page.objs;
  return await new Promise<T | null>((resolve) => {
    let settled = false;
    const finish = (value: T | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve(value);
    };
    const onAbort = (): void => finish(null);
    const timer = setTimeout(() => finish(null), waitMs);
    timer.unref();
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      store.get(name, (data: unknown) => {
        finish((data as T | null) ?? null);
      });
    } catch {
      finish(null);
    }
  });
}

export function shouldRunSparseTextPdfOcr(nativeText: string): boolean {
  return (
    nativeText.replace(/\s+/gu, "").length < SPARSE_PDF_NATIVE_TEXT_MAX_CHARS
  );
}

export function isSubstantiveRasterImage(
  width: number,
  height: number,
  hasNativeText: boolean,
): boolean {
  if (!hasNativeText) {
    return width > 0 && height > 0;
  }
  return (
    width >= MIN_SPARSE_PDF_OCR_IMAGE_DIMENSION &&
    height >= MIN_SPARSE_PDF_OCR_IMAGE_DIMENSION
  );
}

export function mergePdfNativeAndOcrText(
  nativeText: string,
  ocrText: string,
): string {
  const cleanNative = nativeText.trim();
  const cleanOcr = ocrText.trim();
  if (!cleanNative) return cleanOcr;
  if (!cleanOcr) return cleanNative;
  const compactNative = cleanNative.replace(/\s+/gu, "");
  const compactOcr = cleanOcr.replace(/\s+/gu, "");
  if (compactOcr.includes(compactNative)) {
    return cleanOcr;
  }
  return `${cleanNative}\n\n${cleanOcr}`;
}

export function combineAbortSignals(
  timeoutMs: number,
  signal?: AbortSignal,
): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([timeoutSignal, signal]) : timeoutSignal;
}

/**
 * Strips embedded NUL bytes and lone UTF-16 surrogates while preserving valid
 * surrogate pairs (such as emoji and CJK Extension B characters).
 */
export function sanitizeNormalizedText(value: string): string {
  let needsSanitization = false;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code === 0) {
      needsSanitization = true;
      break;
    }
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 1;
        continue;
      }
      needsSanitization = true;
      break;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      needsSanitization = true;
      break;
    }
  }
  if (!needsSanitization) return value;

  let out = "";
  let sliceStart = 0;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code === 0) {
      if (i > sliceStart) out += value.slice(sliceStart, i);
      sliceStart = i + 1;
      continue;
    }
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 1;
        continue;
      }
      if (i > sliceStart) out += value.slice(sliceStart, i);
      sliceStart = i + 1;
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      if (i > sliceStart) out += value.slice(sliceStart, i);
      sliceStart = i + 1;
    }
  }
  if (sliceStart < value.length) {
    out += value.slice(sliceStart);
  }
  return out;
}
