import { channelPlainText } from "@linger/service-kit/channel-bridge";

import { graphemeSafeSliceLength } from "../../channel-resilience-lingerx.js";
import { FEISHU_MAX_TEXT_CHARS } from "./protocol.js";

const URL_RE = /https?:\/\/[^\s<>]+/gu;
const FENCE_LINE_RE = /^( {0,3})(`{3,}|~{3,})(.*)$/u;
const TRAILING_URL_PUNCTUATION_RE = /[.,;:!?"']+$/u;

function urlSpans(
  text: string,
): readonly { readonly start: number; readonly end: number }[] {
  const spans: { start: number; end: number }[] = [];
  for (const match of text.matchAll(URL_RE)) {
    if (match.index === undefined) continue;
    let value = match[0];
    value = value.replace(TRAILING_URL_PUNCTUATION_RE, "");
    let depth = 0;
    while (value.endsWith(")") && depth === 0) value = value.slice(0, -1);
    for (const char of value) {
      if (char === "(") depth += 1;
      if (char === ")") depth = Math.max(0, depth - 1);
    }
    if (value.length > 8)
      spans.push({ start: match.index, end: match.index + value.length });
  }
  return spans;
}

function graphemeCut(text: string, max: number): number {
  return graphemeSafeSliceLength(text, max);
}

function chooseBoundary(window: string): number {
  const half = Math.floor(window.length / 2);
  const paragraph = window.lastIndexOf("\n\n");
  if (paragraph >= half) return paragraph;
  const line = window.lastIndexOf("\n");
  if (line >= half) return line;
  const space = window.lastIndexOf(" ");
  return space >= half ? space : -1;
}

interface FenceBlock {
  readonly start: number;
  readonly openingLine: string;
  readonly openingEnd: number;
  readonly marker: string;
  readonly closeStart?: number;
  readonly end: number;
}

function findFenceBlock(text: string): FenceBlock | undefined {
  let offset = 0;
  let opening:
    | {
        readonly start: number;
        readonly line: string;
        readonly end: number;
        readonly marker: string;
      }
    | undefined;
  while (offset < text.length) {
    const newline = text.indexOf("\n", offset);
    const lineEnd = newline < 0 ? text.length : newline;
    const line = text.slice(offset, lineEnd).replace(/\r$/u, "");
    const nextOffset = newline < 0 ? text.length : newline + 1;
    const match = FENCE_LINE_RE.exec(line);
    if (match?.[2]) {
      const marker = match[2];
      const info = match[3] ?? "";
      const markerChar = marker[0];
      if (!opening) {
        if (!(markerChar === "`" && info.includes("`"))) {
          opening = {
            start: offset,
            line,
            end: nextOffset,
            marker,
          };
        }
      } else if (
        markerChar === opening.marker[0] &&
        marker.length >= opening.marker.length &&
        /^\s*$/u.test(info)
      ) {
        return {
          start: opening.start,
          openingLine: opening.line,
          openingEnd: opening.end,
          marker: opening.marker,
          closeStart: offset,
          end: nextOffset,
        };
      }
    }
    offset = nextOffset;
  }
  if (!opening) return undefined;
  return {
    start: opening.start,
    openingLine: opening.line,
    openingEnd: opening.end,
    marker: opening.marker,
    end: text.length,
  };
}

function splitPlainSegment(text: string, limit: number): string[] {
  const chunks: string[] = [];
  let rest = text.trim();
  while (rest.length > limit) {
    const window = rest.slice(0, limit);
    const boundary = chooseBoundary(window);
    let cut = boundary > 0 ? boundary : graphemeCut(rest, limit);
    const crossingUrl = urlSpans(rest).find(
      (span) => span.start < cut && span.end > cut,
    );
    if (
      crossingUrl &&
      crossingUrl.start > 0 &&
      crossingUrl.end - crossingUrl.start <= limit
    ) {
      cut = crossingUrl.start;
    }
    const candidate = rest.slice(0, cut).trim();
    if (!candidate || cut <= 0) {
      cut = graphemeCut(rest, limit);
    }
    const chunk = rest.slice(0, cut).trim();
    if (!chunk) {
      cut = Math.max(1, graphemeCut(rest, limit));
      chunks.push(rest.slice(0, cut));
    } else {
      chunks.push(chunk);
    }
    const next = rest.slice(cut).trim();
    if (next.length >= rest.length) {
      const forced = Math.max(1, graphemeCut(rest, limit));
      chunks.push(rest.slice(0, forced));
      rest = rest.slice(forced).trim();
    } else {
      rest = next;
    }
  }
  if (rest) chunks.push(rest);
  return chunks;
}

function splitFenceBlock(
  text: string,
  block: FenceBlock,
  limit: number,
): { readonly chunks: readonly string[]; readonly rest: string } {
  const closeLine = block.marker;
  const bodyEnd = block.closeStart ?? text.length;
  const body = text.slice(block.openingEnd, bodyEnd);
  const wrapperLength = block.openingLine.length + 1 + closeLine.length + 1;
  if (wrapperLength >= limit) {
    const language = block.openingLine.replace(block.marker, "").trim();
    const payload = language ? `${language}\n${body}` : body;
    return {
      chunks: splitPlainSegment(payload, limit),
      rest: text.slice(block.end),
    };
  }
  const bodyLimit = limit - wrapperLength;
  if (!body && block.closeStart !== undefined) {
    return {
      chunks: [text.slice(block.start, block.end)],
      rest: text.slice(block.end),
    };
  }
  const chunks: string[] = [];
  let remaining = body;
  while (remaining.length > bodyLimit) {
    const maxSlice = Math.max(1, graphemeCut(remaining, bodyLimit));
    const nl = remaining.slice(0, maxSlice).lastIndexOf("\n");
    if (nl > 0) {
      chunks.push(
        `${block.openingLine}\n${remaining.slice(0, nl)}\n${closeLine}`,
      );
      remaining = remaining.slice(nl + 1);
      continue;
    }
    chunks.push(
      `${block.openingLine}\n${remaining.slice(0, maxSlice)}\n${closeLine}`,
    );
    remaining = remaining.slice(maxSlice);
  }
  if (remaining.length > 0 || chunks.length === 0) {
    const tail = remaining.endsWith("\n") ? remaining.slice(0, -1) : remaining;
    chunks.push(`${block.openingLine}\n${tail}\n${closeLine}`);
  }
  return {
    chunks,
    rest: text.slice(block.end),
  };
}

/** Splits text with a strict progress guarantee while preserving URLs and fenced blocks. */
export function splitFeishuPlainText(
  text: string,
  maxChars = FEISHU_MAX_TEXT_CHARS,
): readonly string[] {
  const limit = Math.max(1, Math.floor(maxChars));
  const chunks: string[] = [];
  let rest = text.trim();
  while (rest.length > limit) {
    const fence = findFenceBlock(rest);
    if (fence) {
      if (fence.start > 0) {
        const prefixText = rest.slice(0, fence.start);
        chunks.push(...splitPlainSegment(prefixText, limit));
        rest = rest.slice(fence.start).trimStart();
        continue;
      }
      const fenceLength = fence.end - fence.start;
      if (fenceLength <= limit) {
        chunks.push(rest.slice(0, fence.end).trim());
        rest = rest.slice(fence.end).trimStart();
        continue;
      }
      const split = splitFenceBlock(rest, fence, limit);
      chunks.push(...split.chunks);
      rest = split.rest.trimStart();
      continue;
    }
    chunks.push(...splitPlainSegment(rest, limit));
    rest = "";
  }
  if (rest) chunks.push(rest);
  return chunks;
}

/** Converts markdown to readable text and splits it into Feishu-safe chunks. */
export function splitFeishuText(
  markdown: string,
  maxChars = FEISHU_MAX_TEXT_CHARS,
): readonly string[] {
  return splitFeishuPlainText(
    channelPlainText(markdown, { includeLinkUrls: true }),
    maxChars,
  );
}

/** Extracts a six-character owner pairing code from a plain Feishu DM. */
export function extractFeishuPairingCode(
  text: string | undefined,
): string | undefined {
  const value = text?.trim() ?? "";
  if (!value || value.length > 96) return undefined;
  const match =
    /^(?:pair\s+)?([A-Za-z0-9][A-Za-z0-9\s_-]{4,14}[A-Za-z0-9])$/iu.exec(value);
  if (!match?.[1]) return undefined;
  const code = match[1].replace(/[\s_-]+/gu, "").toUpperCase();
  return /^[A-Z0-9]{6}$/u.test(code) ? code : undefined;
}

export function hasUnclosedFeishuFence(text: string): boolean {
  let opening: { readonly char: string; readonly length: number } | undefined;
  for (const line of text.split("\n")) {
    const match = FENCE_LINE_RE.exec(line);
    if (!match) continue;
    const marker = match[2];
    const info = match[3] ?? "";
    if (!marker) continue;
    const markerChar = marker.slice(0, 1);
    if (!opening) {
      if (markerChar === "`" && info.includes("`")) continue;
      opening = { char: markerChar, length: marker.length };
      continue;
    }
    if (
      markerChar === opening.char &&
      marker.length >= opening.length &&
      /^\s*$/u.test(info)
    ) {
      opening = undefined;
    }
  }
  return opening !== undefined;
}
