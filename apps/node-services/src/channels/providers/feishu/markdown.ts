import { channelPlainText } from "@linger/service-kit/channel-bridge";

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
  const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
  let cut = 0;
  for (const segment of segmenter.segment(text)) {
    const end = segment.index + segment.segment.length;
    if (end > max) break;
    cut = end;
  }
  return cut || max;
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

/** Splits text with a strict progress guarantee while preserving URLs and fenced blocks. */
export function splitFeishuPlainText(
  text: string,
  maxChars = FEISHU_MAX_TEXT_CHARS,
): readonly string[] {
  const limit = Math.max(1, Math.floor(maxChars));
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
    const lineBreak = rest.lastIndexOf("\n", cut - 1);
    const line = rest.slice(0, Math.max(0, lineBreak));
    if (hasUnclosedFeishuFence(line)) {
      const fenceCut = line.lastIndexOf("\n");
      if (fenceCut > 0) cut = fenceCut;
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
      chunks.push(rest.slice(0, Math.max(1, graphemeCut(rest, limit))));
      rest = rest.slice(Math.max(1, graphemeCut(rest, limit))).trim();
    } else {
      rest = next;
    }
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
