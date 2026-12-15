import { createHash } from "node:crypto";

import {
  channelPlainText,
  type PendingCardState,
} from "@linger/service-kit/channel-bridge";

import {
  TELEGRAM_MAX_CALLBACK_DATA_BYTES,
  TELEGRAM_MAX_TEXT_CHARS,
  type TelegramInlineKeyboardButton,
  type TelegramInlineKeyboardMarkup,
} from "./protocol.js";

const URL_START_RE = /https?:\/\/[^\s<>]+/g;
const TRAILING_URL_PUNCT_RE = /[.,;:!?'"`]+$/;
const SENTENCE_END_RE = /[.!?\u3002\uff01\uff1f]\s/g;
const PAIRING_CODE_COMMAND_RE =
  /^(?:\/(?:pair|start)(?:@[A-Za-z0-9_]{1,64})?\s+)?([A-Za-z0-9][A-Za-z0-9\s_-]{4,14}[A-Za-z0-9])$/i;
const NORMALIZED_PAIRING_CODE_RE = /^[A-Z0-9]{6}$/;
const MAX_BUTTON_LABEL_CHARS = 48;

const graphemeSegmenter = new Intl.Segmenter(undefined, {
  granularity: "grapheme",
});
const textEncoder = new TextEncoder();

interface TextSpan {
  readonly start: number;
  readonly end: number;
}

function collectUrlSpans(text: string): TextSpan[] {
  const spans: TextSpan[] = [];
  for (const match of text.matchAll(URL_START_RE)) {
    const start = match.index;
    const raw = match[0];
    // Walk characters tracking balanced parentheses so URLs such as
    // https://en.wikipedia.org/wiki/Rust_(programming_language) stay intact,
    // while an enclosing outer ")" like "(https://example.com/a)" is excluded.
    let endOffset = raw.length;
    let parenDepth = 0;
    for (let i = 0; i < raw.length; i += 1) {
      const ch = raw[i];
      if (ch === "(") {
        parenDepth += 1;
      } else if (ch === ")") {
        if (parenDepth === 0) {
          endOffset = i;
          break;
        }
        parenDepth -= 1;
      }
    }
    let trimmed = raw.slice(0, endOffset).replace(TRAILING_URL_PUNCT_RE, "");
    while (trimmed.endsWith("(")) {
      trimmed = trimmed.slice(0, -1);
    }
    const schemeLen = trimmed.startsWith("https://") ? 8 : 7;
    if (trimmed.length > schemeLen) {
      spans.push({ start, end: start + trimmed.length });
    }
  }
  return spans;
}

function graphemeCut(text: string, maxChars: number): number {
  let cut = 0;
  for (const { index, segment } of graphemeSegmenter.segment(text)) {
    const end = index + segment.length;
    if (end > maxChars) break;
    cut = end;
  }
  if (cut > 0) return cut;
  if (maxChars > 1) {
    const lastUnit = text.charCodeAt(maxChars - 1);
    if (lastUnit >= 0xd800 && lastUnit <= 0xdbff) {
      return maxChars - 1;
    }
  }
  return maxChars;
}

function findSafeBoundary(window: string): number {
  const half = Math.floor(window.length / 2);
  const paragraph = window.lastIndexOf("\n\n");
  if (paragraph >= half) return paragraph;
  const line = window.lastIndexOf("\n");
  if (line >= half) return line;
  let sentence = -1;
  for (const match of window.matchAll(SENTENCE_END_RE)) {
    sentence = match.index;
  }
  if (sentence >= half) return sentence + 1;
  const space = window.lastIndexOf(" ");
  if (space >= half) return space;
  return -1;
}

/**
 * Splits plain text into Telegram-safe chunks (<= 4096 UTF-16 code units)
 * without breaking grapheme clusters or slicing URLs across message boundaries.
 */
export function splitTelegramPlainText(
  text: string,
  maxChars = TELEGRAM_MAX_TEXT_CHARS,
): string[] {
  const limit = Math.max(1, Math.floor(maxChars));
  const chunks: string[] = [];
  let rest = text.trim();

  while (rest.length > limit) {
    const window = rest.slice(0, limit);
    const urls = collectUrlSpans(rest);

    let cut = findSafeBoundary(window);
    if (cut <= 0) {
      cut = graphemeCut(rest, limit);
    }

    // Never slice inside a URL that can fit intact in the next chunk.
    const splitUrl = urls.find((span) => span.start < cut && span.end > cut);
    if (splitUrl) {
      const urlLen = splitUrl.end - splitUrl.start;
      if (splitUrl.start > 0 && urlLen <= limit) {
        cut = splitUrl.start;
      }
    }

    const chunk = rest.slice(0, cut).trim();
    if (chunk) {
      chunks.push(chunk);
      rest = rest.slice(cut).trim();
    } else {
      // Degenerate case (e.g., URL starts at 0 and exceeds limit): fall back to grapheme cut.
      const forcedCut = graphemeCut(rest, limit);
      const forcedChunk = rest.slice(0, forcedCut).trim();
      if (forcedChunk) chunks.push(forcedChunk);
      rest = rest.slice(forcedCut).trim();
    }
  }

  if (rest) {
    chunks.push(rest);
  }
  return chunks;
}

/** Converts Markdown to readable Telegram plain text with URLs preserved and split safely <= 4096 chars. */
export function splitTelegramText(
  markdown: string,
  maxChars = TELEGRAM_MAX_TEXT_CHARS,
): string[] {
  const plain = channelPlainText(markdown, { includeLinkUrls: true });
  return splitTelegramPlainText(plain, maxChars);
}

/**
 * Extracts a normalized 6-character pairing code candidate from a private Telegram DM.
 * Accepts raw `ABC234`, `ABC-234`, `/pair ABC234`, `/start ABC234`, or `/start@bot ABC234`.
 * Bare `/start` or ordinary sentences return undefined.
 */
export function extractTelegramPairingCode(
  rawText: string | undefined,
): string | undefined {
  if (!rawText) return undefined;
  const trimmed = rawText.trim();
  if (!trimmed || trimmed.length > 96) return undefined;
  const match = PAIRING_CODE_COMMAND_RE.exec(trimmed);
  if (!match?.[1]) return undefined;
  const normalized = match[1].replace(/[\s_-]+/g, "").toUpperCase();
  if (!NORMALIZED_PAIRING_CODE_RE.test(normalized)) return undefined;
  return normalized;
}

/** Produces a compact, deterministic 16-hex-char tag for a decisionId to fit Telegram's 64-byte callback_data limit. */
export function telegramCardDecisionTag(decisionId: string): string {
  return createHash("sha256").update(decisionId).digest("hex").slice(0, 16);
}

function truncateButtonLabel(label: string): string {
  const trimmed = label.trim() || "Option";
  if (trimmed.length <= MAX_BUTTON_LABEL_CHARS) return trimmed;
  const cut = graphemeCut(trimmed, MAX_BUTTON_LABEL_CHARS - 1);
  return `${trimmed.slice(0, cut)}…`;
}

function makeCallbackData(parts: readonly string[]): string {
  const data = parts.join(":");
  if (textEncoder.encode(data).byteLength > TELEGRAM_MAX_CALLBACK_DATA_BYTES) {
    throw new Error("Telegram callback_data exceeded 64-byte limit");
  }
  return data;
}

/** Builds a Telegram InlineKeyboardMarkup for a pending approval or question card. */
export function buildTelegramCardReplyMarkup(
  state: PendingCardState,
  selectedOptionIndices?: ReadonlySet<number>,
): TelegramInlineKeyboardMarkup | undefined {
  const tag = telegramCardDecisionTag(state.decisionId);
  if (state.kind === "approval") {
    return {
      inline_keyboard: [
        [
          {
            text: "Approve",
            callback_data: makeCallbackData([
              "ap",
              tag,
              String(state.version),
              "1",
            ]),
          },
          {
            text: "Deny",
            callback_data: makeCallbackData([
              "ap",
              tag,
              String(state.version),
              "0",
            ]),
          },
        ],
      ],
    };
  }

  const question = state.questions[state.currentIndex];
  if (!question || question.options.length === 0) return undefined;

  const rows: TelegramInlineKeyboardButton[][] = [];
  if (question.input === "radio") {
    for (let idx = 0; idx < question.options.length; idx += 1) {
      const opt = question.options[idx]!;
      rows.push([
        {
          text: truncateButtonLabel(`${String(idx + 1)}. ${opt.label}`),
          callback_data: makeCallbackData([
            "qr",
            tag,
            String(state.version),
            String(state.currentIndex),
            String(idx),
          ]),
        },
      ]);
    }
    return { inline_keyboard: rows };
  }

  // Checkbox question: toggle buttons + confirm submit button.
  const selected = selectedOptionIndices ?? new Set<number>();
  for (let idx = 0; idx < question.options.length; idx += 1) {
    const opt = question.options[idx]!;
    const prefix = selected.has(idx) ? "✓ " : "";
    rows.push([
      {
        text: truncateButtonLabel(`${prefix}${String(idx + 1)}. ${opt.label}`),
        callback_data: makeCallbackData([
          "qt",
          tag,
          String(state.version),
          String(state.currentIndex),
          String(idx),
        ]),
      },
    ]);
  }
  const count = selected.size;
  rows.push([
    {
      text: count > 0 ? `Submit (${String(count)} selected)` : "Submit",
      callback_data: makeCallbackData([
        "qs",
        tag,
        String(state.version),
        String(state.currentIndex),
      ]),
    },
  ]);
  return { inline_keyboard: rows };
}

export type ParsedTelegramCallback =
  | {
      readonly kind: "approval";
      readonly tag: string;
      readonly version: number;
      readonly approve: boolean;
    }
  | {
      readonly kind: "radio";
      readonly tag: string;
      readonly version: number;
      readonly stepIndex: number;
      readonly optionIndex: number;
    }
  | {
      readonly kind: "checkbox_toggle";
      readonly tag: string;
      readonly version: number;
      readonly stepIndex: number;
      readonly optionIndex: number;
    }
  | {
      readonly kind: "checkbox_submit";
      readonly tag: string;
      readonly version: number;
      readonly stepIndex: number;
    };

/** Parses and validates Telegram inline keyboard callback_data generated by buildTelegramCardReplyMarkup. */
export function parseTelegramCallbackData(
  raw: string | undefined,
): ParsedTelegramCallback | undefined {
  if (!raw || raw.length > TELEGRAM_MAX_CALLBACK_DATA_BYTES) return undefined;
  const parts = raw.split(":");
  const kind = parts[0];
  const tag = parts[1];
  if (!tag || !/^[a-f0-9]{16}$/.test(tag)) return undefined;

  if (kind === "ap" && parts.length === 4) {
    const version = Number(parts[2]);
    if (!Number.isInteger(version) || version < 1) return undefined;
    if (parts[3] !== "1" && parts[3] !== "0") return undefined;
    return { kind: "approval", tag, version, approve: parts[3] === "1" };
  }

  if ((kind === "qr" || kind === "qt") && parts.length === 5) {
    const version = Number(parts[2]);
    const stepIndex = Number(parts[3]);
    const optionIndex = Number(parts[4]);
    if (
      !Number.isInteger(version) ||
      version < 1 ||
      !Number.isInteger(stepIndex) ||
      stepIndex < 0 ||
      !Number.isInteger(optionIndex) ||
      optionIndex < 0
    ) {
      return undefined;
    }
    return {
      kind: kind === "qr" ? "radio" : "checkbox_toggle",
      tag,
      version,
      stepIndex,
      optionIndex,
    };
  }

  if (kind === "qs" && parts.length === 4) {
    const version = Number(parts[2]);
    const stepIndex = Number(parts[3]);
    if (
      !Number.isInteger(version) ||
      version < 1 ||
      !Number.isInteger(stepIndex) ||
      stepIndex < 0
    ) {
      return undefined;
    }
    return { kind: "checkbox_submit", tag, version, stepIndex };
  }

  return undefined;
}
