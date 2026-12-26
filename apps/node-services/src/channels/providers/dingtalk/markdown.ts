import { channelPlainText } from "@linger/service-kit/channel-bridge";

import {
  graphemeSafeSliceLength,
  hasUnclosedCommonMarkFence,
  splitFenceSafeMarkdown,
} from "../../channel-resilience-lingerx.js";
import { DINGTALK_MAX_TEXT_CHARS } from "./protocol.js";

export function graphemeSafeCut(text: string, maxChars: number): number {
  return graphemeSafeSliceLength(text, maxChars);
}

/** Splits DingTalk text without producing unclosed fences or broken indentation. */
export function splitDingTalkPlainText(
  text: string,
  maxChars = DINGTALK_MAX_TEXT_CHARS,
): readonly string[] {
  const limit = Number.isFinite(maxChars)
    ? Math.max(1, Math.floor(maxChars))
    : DINGTALK_MAX_TEXT_CHARS;
  return splitFenceSafeMarkdown(text, limit, { trimChunks: true });
}

export function splitDingTalkText(
  markdown: string,
  maxChars = DINGTALK_MAX_TEXT_CHARS,
): readonly string[] {
  return splitDingTalkPlainText(
    channelPlainText(markdown, { includeLinkUrls: true }),
    maxChars,
  );
}

export function hasUnclosedDingTalkFence(text: string): boolean {
  return hasUnclosedCommonMarkFence(text);
}

export function extractDingTalkPairingCode(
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
