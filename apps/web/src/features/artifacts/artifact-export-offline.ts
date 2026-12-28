import { desktopPlatform } from "@/app/desktop-shell";
import { showToast } from "@/components/ui/toast";
import { triggerArtifactDownload } from "@/features/rooms/files/artifact-preview-loader";
import type { ArtifactRendererKind } from "@/features/rooms/files/artifact-renderer-policy";
import { translate } from "@/i18n/language";

import { artifactDiffExportMessages as m } from "./artifact-diff-export.messages";
import {
  MAX_OFFLINE_EXPORT_SOURCE_BYTES,
  OfflineExportLimitError,
  assertExportSourceWithinBounds,
  buildOfflineDocxBytes,
  buildOfflinePptxBytes,
  parseDocumentBlocks,
  runsToPlainText,
  type DocumentBlock,
  type InlineRun,
} from "./artifact-export-ooxml";
import {
  escapeXml,
  isSafeOfflineImageUrl,
  sanitizeExportFilename,
  sanitizeSvgForOfflineExport,
  sanitizedHtmlToMarkdown,
  stripInvalidXmlChars,
  stripLingerPreviewScriptsFromHtml,
  stripLingerPreviewScriptsFromMarkdown,
} from "./artifact-export-sanitize";

export { MAX_OFFLINE_EXPORT_SOURCE_BYTES, OfflineExportLimitError };

export type ArtifactExportFormat = "md" | "docx" | "pptx" | "pdf" | "png";

export interface ArtifactExportSource {
  readonly title: string;
  readonly filename: string;
  readonly kind: ArtifactRendererKind;
  readonly textContent?: string;
  readonly blob?: Blob;
  readonly objectUrl?: string;
}

export interface DesktopArtifactExportResult {
  readonly ok: boolean;
  readonly path?: string;
  readonly sizeBytes?: number;
  readonly code?: string;
  readonly message?: string;
}

export interface DesktopArtifactExportBridge {
  saveExportedFile?(request: {
    readonly filename: string;
    readonly bytes: Uint8Array;
    readonly format: ArtifactExportFormat;
  }): Promise<DesktopArtifactExportResult>;
  exportHtmlToPdf?(request: {
    readonly filename: string;
    readonly html: string;
  }): Promise<DesktopArtifactExportResult>;
  revealExportedFile?(savedPath: string): Promise<DesktopArtifactExportResult>;
}

interface WindowWithDesktopExportBridge {
  lingerDesktop?: {
    artifactFiles?: DesktopArtifactExportBridge;
  };
}

export interface OfflineExportOutcome {
  readonly ok: boolean;
  readonly filename: string;
  readonly format: ArtifactExportFormat;
  readonly mode: "desktop-file" | "web-download" | "web-print";
  readonly savedPath?: string;
  readonly bytes?: Uint8Array;
}

// Strict pixel bounds to prevent OOM when rasterizing tall artifacts to PNG.
export const MAX_OFFLINE_PNG_WIDTH = 1_600;
export const MAX_OFFLINE_PNG_HEIGHT = 8_192;
export const MAX_OFFLINE_PNG_PIXELS = 12_800_000;

function getDesktopExportBridge(): DesktopArtifactExportBridge | undefined {
  if (typeof window === "undefined") return undefined;
  return (window as WindowWithDesktopExportBridge).lingerDesktop?.artifactFiles;
}

function getRevealActionLabel(): string {
  const platform = desktopPlatform();
  if (platform === "darwin") return translate(m.exportShowInFinder);
  if (platform === "win32") return translate(m.exportShowInExplorer);
  return translate(m.exportShowInFileManager);
}

/**
 * Returns the contextual offline export formats appropriate for a given
 * artifact renderer kind.
 */
export function getAvailableExportFormats(
  kind: ArtifactRendererKind,
): readonly ArtifactExportFormat[] {
  switch (kind) {
    case "markdown":
      return ["md", "docx", "pptx", "pdf", "png"];
    case "html":
      return ["pdf", "png", "docx", "pptx", "md"];
    case "text":
      return ["md", "docx", "pdf", "png"];
    case "csv":
      return ["md", "docx", "pdf"];
    case "svg":
    case "image":
    case "mermaid":
      return ["png", "pdf"];
    default:
      return [];
  }
}

async function resolveSourceText(
  source: ArtifactExportSource,
  maxBytes: number = MAX_OFFLINE_EXPORT_SOURCE_BYTES,
): Promise<string> {
  if (typeof source.textContent === "string") {
    assertExportSourceWithinBounds(source.textContent, maxBytes);
    return source.textContent;
  }
  if (source.blob) {
    if (source.blob.size > maxBytes) {
      throw new OfflineExportLimitError(
        "SOURCE_TOO_LARGE",
        `Artifact blob (${source.blob.size} bytes) exceeds offline export limit of ${maxBytes} bytes.`,
      );
    }
    const text = await source.blob.text();
    assertExportSourceWithinBounds(text, maxBytes);
    return text;
  }
  return "";
}

/**
 * Builds clean UTF-8 Markdown stripped of LingerX preview wrappers, scripts,
 * event handlers, and dangerous URLs.
 */
export function buildOfflineMarkdownString(input: {
  readonly content: string;
  readonly kind: ArtifactRendererKind;
  readonly maxSourceBytes?: number;
}): string {
  assertExportSourceWithinBounds(input.content, input.maxSourceBytes);
  if (input.kind === "html") {
    return sanitizedHtmlToMarkdown(input.content);
  }
  if (input.kind === "markdown") {
    return stripLingerPreviewScriptsFromMarkdown(input.content);
  }
  return stripInvalidXmlChars(input.content);
}

function renderRunsAsSafeHtml(runs: readonly InlineRun[]): string {
  return runs
    .map((run) => {
      let html = escapeXml(run.text);
      if (run.code) html = `<code>${html}</code>`;
      if (run.bold) html = `<strong>${html}</strong>`;
      if (run.italic) html = `<em>${html}</em>`;
      if (run.strike) html = `<del>${html}</del>`;
      return html;
    })
    .join("");
}

function renderBlocksAsSafeHtml(blocks: readonly DocumentBlock[]): string {
  return blocks
    .map((block) => {
      switch (block.kind) {
        case "heading":
          return `<h${block.level}>${renderRunsAsSafeHtml(block.runs)}</h${block.level}>`;
        case "paragraph":
          return `<p>${renderRunsAsSafeHtml(block.runs)}</p>`;
        case "blockquote":
          return `<blockquote>${renderRunsAsSafeHtml(block.runs)}</blockquote>`;
        case "code":
          return `<pre><code>${escapeXml(block.code)}</code></pre>`;
        case "hr":
          return "<hr />";
        case "list": {
          const tag = block.ordered ? "ol" : "ul";
          const items = block.items
            .map((item) => `<li>${renderRunsAsSafeHtml(item)}</li>`)
            .join("");
          return `<${tag}>${items}</${tag}>`;
        }
        case "table": {
          const thead = block.headers
            .map((h) => `<th>${escapeXml(h)}</th>`)
            .join("");
          const tbody = block.rows
            .map(
              (row) =>
                `<tr>${row.map((cell) => `<td>${escapeXml(cell)}</td>`).join("")}</tr>`,
            )
            .join("");
          return `<table><thead><tr>${thead}</tr></thead><tbody>${tbody}</tbody></table>`;
        }
      }
    })
    .join("\n");
}

/**
 * Builds a 100% self-contained offline printable HTML document with strict CSP,
 * zero external network fetches, and all LingerX preview scripts stripped.
 */
export function buildOfflinePrintableHtml(input: {
  readonly title: string;
  readonly content: string;
  readonly kind: ArtifactRendererKind;
  readonly inlineImageDataUrl?: string;
}): string {
  const safeTitle = escapeXml(stripInvalidXmlChars(input.title || "Artifact"));
  const csp =
    "default-src 'none'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:;";

  let bodyInner: string;
  if (input.kind === "html") {
    const cleaned = stripLingerPreviewScriptsFromHtml(input.content, {
      stripExternalUrls: true,
    });
    const bodyMatch = /<body\b[^>]*>([\s\S]*?)<\/body>/iu.exec(cleaned);
    bodyInner = bodyMatch ? bodyMatch[1]! : cleaned;
  } else if (input.inlineImageDataUrl) {
    const trimmedImageUrl = input.inlineImageDataUrl.trim();
    bodyInner = isSafeOfflineImageUrl(trimmedImageUrl)
      ? `<figure style="margin:0;text-align:center;"><img src="${escapeXml(trimmedImageUrl)}" alt="${safeTitle}" style="max-width:100%;height:auto;" /></figure>`
      : "";
  } else {
    const sourceKind =
      input.kind === "csv"
        ? "csv"
        : input.kind === "text"
          ? "text"
          : "markdown";
    const blocks = parseDocumentBlocks(input.content, sourceKind);
    bodyInner = renderBlocksAsSafeHtml(blocks);
  }

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta http-equiv="Content-Security-Policy" content="${csp}" />
  <title>${safeTitle}</title>
  <style>
    @page { size: A4; margin: 18mm; }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 24px 28px;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Helvetica Neue", Arial, sans-serif;
      font-size: 13.5px;
      line-height: 1.65;
      color: #0f172a;
      background: #ffffff;
    }
    h1, h2, h3, h4 { color: #0f172a; margin: 1.1em 0 0.45em; line-height: 1.25; }
    h1 { font-size: 22px; border-bottom: 1px solid #e2e8f0; padding-bottom: 6px; }
    h2 { font-size: 18px; }
    h3 { font-size: 15px; }
    p { margin: 0 0 0.75em; }
    ul, ol { margin: 0 0 0.8em; padding-left: 1.5em; }
    li { margin: 0.25em 0; }
    blockquote {
      margin: 0.8em 0;
      padding: 8px 14px;
      border-left: 3px solid #94a3b8;
      background: #f8fafc;
      color: #334155;
    }
    code {
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 0.9em;
      background: #f1f5f9;
      padding: 1px 4px;
      border-radius: 3px;
    }
    pre {
      margin: 0.8em 0;
      padding: 12px 14px;
      background: #f1f5f9;
      border-radius: 6px;
      overflow-x: auto;
    }
    pre code { background: transparent; padding: 0; }
    table { width: 100%; border-collapse: collapse; margin: 0.9em 0; font-size: 12.5px; }
    th, td { border: 1px solid #cbd5e1; padding: 6px 10px; text-align: left; }
    th { background: #f1f5f9; font-weight: 600; }
    hr { border: 0; border-top: 1px solid #cbd5e1; margin: 1.2em 0; }
  </style>
</head>
<body>${bodyInner}</body>
</html>`;
}

// ============================================================================
// Pure-JS Bounded Offline PNG Encoder Fallback (for headless/non-canvas envs)
// ============================================================================

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    crc ^= bytes[i]!;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function adler32(bytes: Uint8Array): number {
  let a = 1;
  let b = 0;
  for (let i = 0; i < bytes.length; i += 1) {
    a = (a + bytes[i]!) % 65521;
    b = (b + a) % 65521;
  }
  return ((b << 16) | a) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const chunk = new Uint8Array(12 + data.length);
  const view = new DataView(chunk.buffer);
  view.setUint32(0, data.length, false);
  for (let i = 0; i < 4; i += 1) {
    chunk[4 + i] = type.charCodeAt(i);
  }
  chunk.set(data, 8);
  const crcInput = chunk.subarray(4, 8 + data.length);
  view.setUint32(8 + data.length, crc32(crcInput), false);
  return chunk;
}

/**
 * Encodes an RGBA pixel buffer into a valid uncompressed PNG byte array
 * (zero external libraries or network calls; used as fallback if canvas.toBlob
 * is unavailable in a headless environment).
 */
function encodeFallbackPng(
  width: number,
  height: number,
  r = 255,
  g = 255,
  b = 255,
): Uint8Array {
  const safeW = Math.max(1, Math.min(width, 256));
  const safeH = Math.max(1, Math.min(height, 256));
  const stride = 1 + safeW * 4;
  const raw = new Uint8Array(stride * safeH);
  for (let y = 0; y < safeH; y += 1) {
    const rowStart = y * stride;
    raw[rowStart] = 0; // filter None
    for (let x = 0; x < safeW; x += 1) {
      const px = rowStart + 1 + x * 4;
      raw[px] = r;
      raw[px + 1] = g;
      raw[px + 2] = b;
      raw[px + 3] = 255;
    }
  }

  // Wrap raw scanlines in stored zlib stream blocks (<= 65535 bytes each).
  const blocks: Uint8Array[] = [new Uint8Array([0x78, 0x01])];
  let offset = 0;
  while (offset < raw.length) {
    const chunkLen = Math.min(65535, raw.length - offset);
    const isFinal = offset + chunkLen >= raw.length ? 1 : 0;
    const header = new Uint8Array(5);
    header[0] = isFinal;
    header[1] = chunkLen & 0xff;
    header[2] = (chunkLen >>> 8) & 0xff;
    const nlen = ~chunkLen & 0xffff;
    header[3] = nlen & 0xff;
    header[4] = (nlen >>> 8) & 0xff;
    blocks.push(header, raw.subarray(offset, offset + chunkLen));
    offset += chunkLen;
  }
  const adler = new Uint8Array(4);
  new DataView(adler.buffer).setUint32(0, adler32(raw), false);
  blocks.push(adler);

  const zlibLen = blocks.reduce((sum, part) => sum + part.length, 0);
  const zlibData = new Uint8Array(zlibLen);
  let pos = 0;
  for (const part of blocks) {
    zlibData.set(part, pos);
    pos += part.length;
  }

  const ihdr = new Uint8Array(13);
  const ihdrView = new DataView(ihdr.buffer);
  ihdrView.setUint32(0, safeW, false);
  ihdrView.setUint32(4, safeH, false);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const signature = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdrChunk = pngChunk("IHDR", ihdr);
  const idatChunk = pngChunk("IDAT", zlibData);
  const iendChunk = pngChunk("IEND", new Uint8Array(0));

  const out = new Uint8Array(
    signature.length + ihdrChunk.length + idatChunk.length + iendChunk.length,
  );
  let cursor = 0;
  for (const part of [signature, ihdrChunk, idatChunk, iendChunk]) {
    out.set(part, cursor);
    cursor += part.length;
  }
  return out;
}

function wrapCanvasText(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number,
): string[] {
  if (!text) return [""];
  const lines: string[] = [];
  let current = "";
  for (const ch of text) {
    const candidate = current + ch;
    if (ctx.measureText(candidate).width > maxWidth && current.length > 0) {
      lines.push(current);
      current = ch === " " ? "" : ch;
    } else {
      current = candidate;
    }
  }
  if (current) lines.push(current);
  return lines;
}

interface CanvasDrawOp {
  readonly y: number;
  readonly height: number;
  readonly draw: (ctx: CanvasRenderingContext2D) => void;
}

async function rasterizeImageUrlToPngBytes(
  imageUrl: string,
): Promise<Uint8Array | null> {
  // Strictly allow only local blob: or safe raster data:image/* base64 URLs
  // so PNG export can never trigger external network requests.
  if (!isSafeOfflineImageUrl(imageUrl)) {
    return null;
  }
  const img = await new Promise<HTMLImageElement>((resolve, reject) => {
    const el = new Image();
    el.onload = () => resolve(el);
    el.onerror = () => reject(new Error("Image decode failed"));
    el.src = imageUrl;
  });
  const naturalW = Math.max(1, img.naturalWidth || 800);
  const naturalH = Math.max(1, img.naturalHeight || 600);
  const scale = Math.min(
    1,
    MAX_OFFLINE_PNG_WIDTH / naturalW,
    MAX_OFFLINE_PNG_HEIGHT / naturalH,
    Math.sqrt(MAX_OFFLINE_PNG_PIXELS / (naturalW * naturalH)),
  );
  const targetW = Math.max(1, Math.round(naturalW * scale));
  const targetH = Math.max(1, Math.round(naturalH * scale));
  const canvas = document.createElement("canvas");
  canvas.width = targetW;
  canvas.height = targetH;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, targetW, targetH);
  ctx.drawImage(img, 0, 0, targetW, targetH);
  const pngBlob = await new Promise<Blob | null>((resolve) =>
    canvas.toBlob(resolve, "image/png"),
  );
  return pngBlob ? new Uint8Array(await pngBlob.arrayBuffer()) : null;
}

async function withScopedObjectUrl<T>(
  blob: Blob,
  run: (url: string) => Promise<T>,
): Promise<T> {
  const objectUrl = URL.createObjectURL(blob);
  try {
    return await run(objectUrl);
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

/**
 * Generates a 100% local offline bounded full-page PNG raster of the artifact
 * without loading any external images, fonts, or preview scripts.
 */
export async function buildOfflinePngBytes(
  source: ArtifactExportSource,
): Promise<Uint8Array> {
  if (typeof document === "undefined") {
    return encodeFallbackPng(64, 64);
  }

  // Image / SVG raster path: draw sanitized local blob directly onto a bounded canvas.
  if (
    (source.kind === "image" || source.kind === "svg") &&
    (source.blob || source.objectUrl)
  ) {
    try {
      let rasterized: Uint8Array | null = null;
      if (source.kind === "svg" && source.blob) {
        if (source.blob.size > MAX_OFFLINE_EXPORT_SOURCE_BYTES) {
          throw new OfflineExportLimitError(
            "SOURCE_TOO_LARGE",
            `SVG artifact exceeds offline export limit of ${MAX_OFFLINE_EXPORT_SOURCE_BYTES} bytes.`,
          );
        }
        const rawSvg = await source.blob.text();
        const sanitizedSvg = sanitizeSvgForOfflineExport(rawSvg);
        rasterized = await withScopedObjectUrl(
          new Blob([sanitizedSvg], { type: "image/svg+xml" }),
          rasterizeImageUrlToPngBytes,
        );
      } else if (source.objectUrl && isSafeOfflineImageUrl(source.objectUrl)) {
        rasterized = await rasterizeImageUrlToPngBytes(source.objectUrl);
      } else if (source.blob) {
        rasterized = await withScopedObjectUrl(
          source.blob,
          rasterizeImageUrlToPngBytes,
        );
      }
      if (rasterized) {
        return rasterized;
      }
    } catch (error) {
      if (error instanceof OfflineExportLimitError) {
        throw error;
      }
      // Fall through to structured document/fallback canvas rendering.
    }
  }

  const rawText = await resolveSourceText(source);
  const blocks = parseDocumentBlocks(
    rawText,
    source.kind === "html"
      ? "html"
      : source.kind === "csv"
        ? "csv"
        : source.kind === "text"
          ? "text"
          : "markdown",
  );

  const canvasWidth = 1040;
  const padX = 56;
  const contentWidth = canvasWidth - padX * 2;
  const measureCanvas = document.createElement("canvas");
  const measureCtx = measureCanvas.getContext("2d");
  if (!measureCtx) {
    return encodeFallbackPng(160, 120);
  }

  const ops: CanvasDrawOp[] = [];
  let cursorY = 48;

  const pushWrapped = (
    text: string,
    font: string,
    color: string,
    lineHeight: number,
    indentX = 0,
    gapAfter = 10,
    prefix?: string,
  ) => {
    measureCtx.font = font;
    const wrapped = wrapCanvasText(measureCtx, text, contentWidth - indentX);
    const blockHeight = wrapped.length * lineHeight;
    const startY = cursorY;
    ops.push({
      draw: (ctx) => {
        ctx.font = font;
        ctx.fillStyle = color;
        ctx.textBaseline = "top";
        wrapped.forEach((line, idx) => {
          if (idx === 0 && prefix) {
            ctx.fillText(prefix, padX + Math.max(0, indentX - 18), startY);
          }
          ctx.fillText(line, padX + indentX, startY + idx * lineHeight);
        });
      },
      height: blockHeight,
      y: startY,
    });
    cursorY += blockHeight + gapAfter;
  };

  // Document header if no leading H1.
  const hasLeadingH1 =
    blocks.length > 0 &&
    blocks[0]!.kind === "heading" &&
    blocks[0]!.level === 1;
  if (!hasLeadingH1 && source.title) {
    pushWrapped(
      stripInvalidXmlChars(source.title),
      '700 28px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
      "#0f172a",
      36,
      0,
      18,
    );
  }

  for (const block of blocks) {
    if (cursorY > MAX_OFFLINE_PNG_HEIGHT - 160) break;
    switch (block.kind) {
      case "heading": {
        const size = block.level === 1 ? 26 : block.level === 2 ? 21 : 17;
        pushWrapped(
          runsToPlainText(block.runs),
          `700 ${size}px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif`,
          "#0f172a",
          Math.round(size * 1.35),
          0,
          12,
        );
        break;
      }
      case "paragraph": {
        pushWrapped(
          runsToPlainText(block.runs),
          '400 15px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
          "#1e293b",
          24,
          0,
          12,
        );
        break;
      }
      case "blockquote": {
        const startY = cursorY;
        pushWrapped(
          runsToPlainText(block.runs),
          'italic 15px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
          "#475569",
          24,
          20,
          14,
        );
        const barH = Math.max(20, cursorY - startY - 14);
        ops.push({
          draw: (ctx) => {
            ctx.fillStyle = "#94a3b8";
            ctx.fillRect(padX + 4, startY, 3, barH);
          },
          height: barH,
          y: startY,
        });
        break;
      }
      case "list": {
        block.items.forEach((item, idx) => {
          if (cursorY > MAX_OFFLINE_PNG_HEIGHT - 120) return;
          pushWrapped(
            runsToPlainText(item),
            '400 15px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
            "#1e293b",
            24,
            24,
            6,
            block.ordered ? `${idx + 1}.` : "•",
          );
        });
        cursorY += 6;
        break;
      }
      case "code": {
        const codeLines = stripInvalidXmlChars(block.code)
          .split("\n")
          .slice(0, 40);
        const startY = cursorY;
        const boxHeight = codeLines.length * 20 + 20;
        ops.push({
          draw: (ctx) => {
            ctx.fillStyle = "#f1f5f9";
            ctx.fillRect(padX, startY, contentWidth, boxHeight);
            ctx.font =
              "400 13px ui-monospace, SFMono-Regular, Menlo, monospace";
            ctx.fillStyle = "#0f172a";
            ctx.textBaseline = "top";
            codeLines.forEach((line, idx) => {
              ctx.fillText(
                line.slice(0, 120),
                padX + 14,
                startY + 10 + idx * 20,
              );
            });
          },
          height: boxHeight,
          y: startY,
        });
        cursorY += boxHeight + 14;
        break;
      }
      case "table": {
        const rows = [block.headers, ...block.rows.slice(0, 20)];
        const colCount = Math.max(1, block.headers.length);
        const colW = contentWidth / colCount;
        const rowH = 30;
        const startY = cursorY;
        const tableH = rows.length * rowH;
        ops.push({
          draw: (ctx) => {
            rows.forEach((row, rIdx) => {
              const y = startY + rIdx * rowH;
              ctx.fillStyle = rIdx === 0 ? "#f1f5f9" : "#ffffff";
              ctx.fillRect(padX, y, contentWidth, rowH);
              ctx.strokeStyle = "#cbd5e1";
              ctx.strokeRect(padX, y, contentWidth, rowH);
              ctx.font =
                rIdx === 0
                  ? '600 13px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif'
                  : '400 13px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
              ctx.fillStyle = "#0f172a";
              ctx.textBaseline = "middle";
              row.forEach((cell, cIdx) => {
                ctx.fillText(
                  cell.slice(0, 42),
                  padX + cIdx * colW + 10,
                  y + rowH / 2,
                );
              });
            });
          },
          height: tableH,
          y: startY,
        });
        cursorY += tableH + 14;
        break;
      }
      case "hr": {
        const lineY = cursorY + 8;
        ops.push({
          draw: (ctx) => {
            ctx.fillStyle = "#e2e8f0";
            ctx.fillRect(padX, lineY, contentWidth, 1);
          },
          height: 16,
          y: cursorY,
        });
        cursorY += 20;
        break;
      }
    }
  }

  const finalHeight = Math.max(
    240,
    Math.min(MAX_OFFLINE_PNG_HEIGHT, cursorY + 48),
  );
  const pixelScale = Math.min(
    2,
    MAX_OFFLINE_PNG_WIDTH / canvasWidth,
    Math.sqrt(MAX_OFFLINE_PNG_PIXELS / (canvasWidth * finalHeight)),
  );
  const outWidth = Math.max(1, Math.round(canvasWidth * pixelScale));
  const outHeight = Math.max(1, Math.round(finalHeight * pixelScale));

  const renderCanvas = document.createElement("canvas");
  renderCanvas.width = outWidth;
  renderCanvas.height = outHeight;
  const ctx = renderCanvas.getContext("2d");
  if (!ctx) {
    return encodeFallbackPng(160, 120);
  }
  ctx.scale(pixelScale, pixelScale);
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, canvasWidth, finalHeight);
  for (const op of ops) {
    op.draw(ctx);
  }

  const pngBlob = await new Promise<Blob | null>((resolve) => {
    if (typeof renderCanvas.toBlob !== "function") {
      resolve(null);
      return;
    }
    renderCanvas.toBlob(resolve, "image/png");
  });
  if (!pngBlob) {
    return encodeFallbackPng(160, 120);
  }
  return new Uint8Array(await pngBlob.arrayBuffer());
}

export const OFFLINE_PRINT_IFRAME_TIMEOUT_MS = 15_000;

/**
 * Mounts a hidden sandboxed offline print iframe and guarantees once-only
 * cleanup across `afterprint`, `error`, synchronous `print()` failures, and
 * a bounded fallback timeout so no iframe ever leaks in `document.body`.
 */
export function triggerOfflinePrintFrame(
  printableHtml: string,
  options?: { readonly cleanupTimeoutMs?: number },
): () => void {
  if (typeof document === "undefined") {
    return () => undefined;
  }
  const cleanupTimeoutMs =
    options?.cleanupTimeoutMs ?? OFFLINE_PRINT_IFRAME_TIMEOUT_MS;
  const iframe = document.createElement("iframe");
  iframe.setAttribute("aria-hidden", "true");
  iframe.setAttribute("data-linger-offline-print-frame", "1");
  iframe.style.position = "fixed";
  iframe.style.width = "0";
  iframe.style.height = "0";
  iframe.style.border = "0";
  iframe.style.opacity = "0";
  iframe.style.pointerEvents = "none";
  // Zero scripts inside the print iframe; only allow-modals so print() opens safely.
  iframe.setAttribute("sandbox", "allow-same-origin allow-modals");

  let cleanedUp = false;
  let fallbackTimer: number | null = null;
  let attachedWin: Window | null = null;

  const cleanup = () => {
    if (cleanedUp) return;
    cleanedUp = true;
    if (fallbackTimer !== null) {
      window.clearTimeout(fallbackTimer);
      fallbackTimer = null;
    }
    if (attachedWin) {
      try {
        attachedWin.removeEventListener("afterprint", cleanup);
      } catch {
        // Ignore detached frame access errors.
      }
      attachedWin = null;
    }
    iframe.removeEventListener("error", cleanup);
    iframe.onload = null;
    iframe.remove();
  };

  iframe.addEventListener("error", cleanup, { once: true });
  fallbackTimer = window.setTimeout(cleanup, cleanupTimeoutMs);

  iframe.onload = () => {
    if (cleanedUp) return;
    const frameWin = iframe.contentWindow;
    if (!frameWin) {
      cleanup();
      return;
    }
    attachedWin = frameWin;
    try {
      frameWin.addEventListener("afterprint", cleanup, { once: true });
    } catch {
      // Fallback timeout still guarantees removal.
    }
    try {
      frameWin.focus();
      frameWin.print();
    } catch {
      cleanup();
    }
  };

  iframe.srcdoc = printableHtml;
  document.body.appendChild(iframe);
  return cleanup;
}

function notifyExportSuccess(input: {
  readonly filename: string;
  readonly savedPath?: string;
  readonly desktopBridge?: DesktopArtifactExportBridge;
  readonly isPrintView?: boolean;
}): void {
  const { desktopBridge, filename, isPrintView, savedPath } = input;
  const message = isPrintView
    ? translate(m.exportPdfPrintOpened, { filename })
    : translate(m.exportSuccess, { filename });

  if (savedPath && desktopBridge?.revealExportedFile) {
    showToast({
      action: {
        label: getRevealActionLabel(),
        onClick: () => {
          void desktopBridge
            .revealExportedFile?.(savedPath)
            .then((result) => {
              if (!result?.ok) {
                showToast({
                  message: translate(m.exportRevealFailed),
                  tone: "danger",
                });
              }
            })
            .catch(() => {
              showToast({
                message: translate(m.exportRevealFailed),
                tone: "danger",
              });
            });
        },
      },
      durationMs: 6_000,
      message,
      tone: "success",
    });
    return;
  }

  showToast({
    message,
    tone: "success",
  });
}

/**
 * Executes a 100% local offline multi-format export with preview scripts
 * stripped, saving through Desktop IPC with a "Show in Finder / Explorer"
 * toast action when running in LingerX Desktop, or triggering a clean local
 * browser download / offline print frame in Web mode.
 */
export async function exportArtifactOffline(
  source: ArtifactExportSource,
  format: ArtifactExportFormat,
): Promise<OfflineExportOutcome> {
  const filename = sanitizeExportFilename(
    source.title || source.filename,
    format,
  );
  const desktopBridge = getDesktopExportBridge();
  const isTextBackedSource = source.kind !== "image" && source.kind !== "svg";
  const rawText = isTextBackedSource ? await resolveSourceText(source) : "";
  const ooxmlSourceKind =
    source.kind === "html"
      ? "html"
      : source.kind === "csv"
        ? "csv"
        : source.kind === "text"
          ? "text"
          : "markdown";

  if (format === "pdf") {
    let inlineImageDataUrl: string | undefined;
    if (source.kind === "image" || source.kind === "svg") {
      const pngBytes = await buildOfflinePngBytes(source);
      const binary = Array.from(pngBytes, (b) => String.fromCharCode(b)).join(
        "",
      );
      inlineImageDataUrl = `data:image/png;base64,${btoa(binary)}`;
    }
    const printableHtml = buildOfflinePrintableHtml({
      content: rawText,
      inlineImageDataUrl,
      kind: source.kind,
      title: source.title || source.filename,
    });

    if (desktopBridge?.exportHtmlToPdf) {
      const result = await desktopBridge.exportHtmlToPdf({
        filename,
        html: printableHtml,
      });
      if (!result.ok || !result.path) {
        throw new Error(result.message ?? translate(m.exportFailed));
      }
      notifyExportSuccess({
        desktopBridge,
        filename,
        savedPath: result.path,
      });
      return {
        filename,
        format,
        mode: "desktop-file",
        ok: true,
        savedPath: result.path,
      };
    }

    triggerOfflinePrintFrame(printableHtml);
    notifyExportSuccess({ filename, isPrintView: true });
    return {
      filename,
      format,
      mode: "web-print",
      ok: true,
    };
  }

  let bytes: Uint8Array;
  let mimeType: string;

  switch (format) {
    case "md": {
      const markdown = buildOfflineMarkdownString({
        content: rawText,
        kind: source.kind,
      });
      bytes = new TextEncoder().encode(markdown);
      mimeType = "text/markdown;charset=utf-8";
      break;
    }
    case "docx": {
      bytes = await buildOfflineDocxBytes({
        content: rawText,
        sourceKind: ooxmlSourceKind,
        title: source.title || source.filename,
      });
      mimeType =
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
      break;
    }
    case "pptx": {
      bytes = await buildOfflinePptxBytes({
        content: rawText,
        sourceKind: ooxmlSourceKind,
        title: source.title || source.filename,
      });
      mimeType =
        "application/vnd.openxmlformats-officedocument.presentationml.presentation";
      break;
    }
    case "png": {
      bytes = await buildOfflinePngBytes(source);
      mimeType = "image/png";
      break;
    }
  }

  if (desktopBridge?.saveExportedFile) {
    const result = await desktopBridge.saveExportedFile({
      bytes,
      filename,
      format,
    });
    if (!result.ok || !result.path) {
      throw new Error(result.message ?? translate(m.exportFailed));
    }
    notifyExportSuccess({
      desktopBridge,
      filename,
      savedPath: result.path,
    });
    return {
      bytes,
      filename,
      format,
      mode: "desktop-file",
      ok: true,
      savedPath: result.path,
    };
  }

  const copyBuffer = new Uint8Array(bytes.byteLength);
  copyBuffer.set(bytes);
  const blob = new Blob([copyBuffer], { type: mimeType });
  triggerArtifactDownload(blob, filename);
  notifyExportSuccess({ filename });
  return {
    bytes,
    filename,
    format,
    mode: "web-download",
    ok: true,
  };
}
