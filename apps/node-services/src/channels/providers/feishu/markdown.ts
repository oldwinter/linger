import { channelPlainText } from "@linger/service-kit/channel-bridge";

import {
  hasUnclosedCommonMarkFence,
  splitFenceSafeMarkdown,
} from "../../channel-resilience-lingerx.js";
import { FEISHU_MAX_TEXT_CHARS } from "./protocol.js";

const URL_RE = /https?:\/\/[^\s<>]+/gu;
const TRAILING_URL_PUNCTUATION_RE = /[.,;:!?"']+$/u;

function urlSpans(
  text: string,
): readonly { readonly start: number; readonly end: number }[] {
  if (!text.includes("http://") && !text.includes("https://")) return [];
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

/** Splits text with a strict progress guarantee while preserving URLs, indentation, and fenced blocks. */
export function splitFeishuPlainText(
  text: string,
  maxChars = FEISHU_MAX_TEXT_CHARS,
): readonly string[] {
  const limit = Number.isFinite(maxChars)
    ? Math.max(1, Math.floor(maxChars))
    : FEISHU_MAX_TEXT_CHARS;
  return splitFenceSafeMarkdown(text, limit, {
    trimChunks: true,
    avoidSplitRanges: urlSpans,
  });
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
  return hasUnclosedCommonMarkFence(text);
}
