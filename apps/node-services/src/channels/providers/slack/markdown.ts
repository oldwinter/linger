import { channelPlainText } from "@linger/service-kit/channel-bridge";

import {
  graphemeSafeSliceLength,
  hasUnclosedCommonMarkFence,
  splitFenceSafeMarkdown,
} from "../../channel-resilience-lingerx.js";
import { SLACK_MAX_TEXT_CHARS } from "./protocol.js";

export function graphemeSafeCut(text: string, maxChars: number): number {
  return graphemeSafeSliceLength(text, maxChars);
}

/** Splits Slack mrkdwn without producing empty chunks, unclosed fences, or broken indentation. */
export function splitSlackPlainText(
  text: string,
  maxChars = SLACK_MAX_TEXT_CHARS,
): readonly string[] {
  const limit = Number.isFinite(maxChars)
    ? Math.max(1, Math.floor(maxChars))
    : SLACK_MAX_TEXT_CHARS;
  return splitFenceSafeMarkdown(text, limit, { trimChunks: true });
}

export function splitSlackText(
  markdown: string,
  maxChars = SLACK_MAX_TEXT_CHARS,
): readonly string[] {
  return splitSlackPlainText(
    channelPlainText(markdown, { includeLinkUrls: true }),
    maxChars,
  );
}

export function hasUnclosedSlackFence(text: string): boolean {
  return hasUnclosedCommonMarkFence(text);
}

export function extractSlackPairingCode(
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
