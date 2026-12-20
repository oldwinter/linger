import { startsMentionToken } from "./mention-boundary";

export const EVERYONE_MENTION_TOKEN = "@everyone";
// Unicode escapes keep the repository English-only while supporting Chinese aliases.
export const EVERYONE_ZH_KEYWORD = "\u6240\u6709\u4eba";
const EVERYONE_PICKER_ALIASES = [
  "everyone",
  "all",
  EVERYONE_ZH_KEYWORD,
  "\u5168\u4f53",
  "\u5168\u90e8",
] as const;

export interface EveryoneMentionMatch {
  readonly start: number;
  readonly end: number;
  readonly token: string;
}

const UNSPACED_SCRIPT =
  /[\p{scx=Han}\p{scx=Hira}\p{scx=Kana}\p{scx=Hang}\p{scx=Thai}\u30fc\uff70]/u;
const LETTER_MARK_OR_NUMBER = /[\p{L}\p{M}\p{N}]/u;
const LETTER_OR_DIGIT = /[\p{L}\p{N}]/u;

function codePointAt(
  text: string,
  index: number,
): { char: string; size: number } {
  const cp = text.codePointAt(index);
  if (cp === undefined) return { char: "", size: 0 };
  return { char: String.fromCodePoint(cp), size: cp > 0xffff ? 2 : 1 };
}

function endsASCIIEveryoneToken(text: string, after: number): boolean {
  if (after >= text.length) return true;
  const { char: next, size } = codePointAt(text, after);
  if (!next) return true;
  if (next === "@" || next === "/" || next === "_") return false;
  if (next === "." || next === "-") {
    const following = codePointAt(text, after + size).char;
    if (following && LETTER_OR_DIGIT.test(following)) return false;
    return true;
  }
  if (UNSPACED_SCRIPT.test(next)) return true;
  if (LETTER_MARK_OR_NUMBER.test(next)) return false;
  return true;
}

function endsZHEveryoneToken(text: string, after: number): boolean {
  if (after >= text.length) return true;
  const { char: next, size } = codePointAt(text, after);
  if (!next) return true;
  if (next === "@" || next === "/" || next === "_") return false;
  if (next === ".") {
    const following = codePointAt(text, after + size).char;
    if (following && LETTER_OR_DIGIT.test(following)) return false;
  }
  return true;
}

function matchEveryoneTokenAt(text: string, index: number): number {
  if (text[index] !== "@" || !startsMentionToken(text, index)) return 0;
  const rest = text.slice(index + 1);
  if (rest.slice(0, 8).toLowerCase() === "everyone") {
    const after = index + 9;
    if (endsASCIIEveryoneToken(text, after)) {
      return 9;
    }
  }
  if (rest.startsWith(EVERYONE_ZH_KEYWORD)) {
    const after = index + 1 + EVERYONE_ZH_KEYWORD.length;
    if (endsZHEveryoneToken(text, after)) {
      return 1 + EVERYONE_ZH_KEYWORD.length;
    }
  }
  return 0;
}

function consumeInlineCodeSpan(text: string, start: number): number {
  let tickLen = 0;
  while (start + tickLen < text.length && text[start + tickLen] === "`") {
    tickLen += 1;
  }
  let cursor = start + tickLen;
  while (cursor < text.length) {
    if (text[cursor] !== "`") {
      cursor += 1;
      continue;
    }
    let closeLen = 0;
    while (cursor + closeLen < text.length && text[cursor + closeLen] === "`") {
      closeLen += 1;
    }
    if (closeLen === tickLen) {
      return cursor + closeLen;
    }
    cursor += closeLen;
  }
  return start + tickLen;
}

function skipToNextLine(text: string, start: number): number {
  const nl = text.indexOf("\n", start);
  return nl < 0 ? text.length : nl + 1;
}

function parseFenceLine(
  text: string,
  lineStart: number,
  inFence: boolean,
  fenceChar: string,
  fenceLen: number,
):
  | { handled: false }
  | {
      handled: true;
      next: number;
      inFence: boolean;
      fenceChar: string;
      fenceLen: number;
    } {
  let pos = lineStart;
  for (;;) {
    let spaces = 0;
    while (pos < text.length && text[pos] === " " && spaces < 3) {
      pos += 1;
      spaces += 1;
    }
    if (pos < text.length && text[pos] === ">") {
      pos += 1;
      if (pos < text.length && text[pos] === " ") pos += 1;
      continue;
    }
    break;
  }
  const ch = text[pos];
  if (ch !== "`" && ch !== "~") return { handled: false };
  let run = 0;
  while (pos + run < text.length && text[pos + run] === ch) {
    run += 1;
  }
  if (run < 3) return { handled: false };
  let lineEnd = pos + run;
  while (lineEnd < text.length && text[lineEnd] !== "\n") {
    lineEnd += 1;
  }
  const rest = text.slice(pos + run, lineEnd);
  const next = lineEnd < text.length ? lineEnd + 1 : lineEnd;
  if (inFence) {
    if (ch === fenceChar && run >= fenceLen && /^[ \t\r]*$/.test(rest)) {
      return {
        handled: true,
        next,
        inFence: false,
        fenceChar: "",
        fenceLen: 0,
      };
    }
    return { handled: false };
  }
  if (ch === "`" && rest.includes("`")) return { handled: false };
  return { handled: true, next, inFence: true, fenceChar: ch, fenceLen: run };
}

/**
 * Finds all boundary-valid `@everyone` and Chinese all-members mentions outside
 * Markdown fenced code blocks and inline code spans. Mirrors TeamHub's backend
 * detector (`apps/teamhub/internal/collaboration/everyone_mention.go`).
 */
export function findEveryoneMentionMatches(
  text: string,
): EveryoneMentionMatch[] {
  const matches: EveryoneMentionMatch[] = [];
  if (!text.includes("@")) return matches;

  let atLineStart = true;
  let inFence = false;
  let fenceChar = "";
  let fenceLen = 0;
  let i = 0;

  while (i < text.length) {
    if (atLineStart) {
      const fence = parseFenceLine(text, i, inFence, fenceChar, fenceLen);
      if (fence.handled) {
        i = fence.next;
        inFence = fence.inFence;
        fenceChar = fence.fenceChar;
        fenceLen = fence.fenceLen;
        atLineStart = true;
        continue;
      }
      if (inFence) {
        i = skipToNextLine(text, i);
        atLineStart = true;
        continue;
      }
      atLineStart = false;
    }
    if (inFence) {
      i = skipToNextLine(text, i);
      atLineStart = true;
      continue;
    }
    const ch = text[i];
    if (ch === "\n") {
      i += 1;
      atLineStart = true;
    } else if (ch === "`") {
      i = consumeInlineCodeSpan(text, i);
    } else if (ch === "@") {
      const len = matchEveryoneTokenAt(text, i);
      if (len > 0) {
        matches.push({ start: i, end: i + len, token: text.slice(i, i + len) });
        i += len;
      } else {
        i += 1;
      }
    } else {
      i += 1;
    }
  }
  return matches;
}

/**
 * Finds boundary-valid `@everyone` and Chinese all-members mentions inside an
 * already-parsed Markdown plain-text AST node (where code blocks, inline code,
 * and links are excluded by the AST).
 */
export function findEveryoneMentionMatchesInPlainText(
  text: string,
): EveryoneMentionMatch[] {
  const matches: EveryoneMentionMatch[] = [];
  if (!text.includes("@")) return matches;
  let i = 0;
  while (i < text.length) {
    if (text[i] === "@") {
      const len = matchEveryoneTokenAt(text, i);
      if (len > 0) {
        matches.push({ start: i, end: i + len, token: text.slice(i, i + len) });
        i += len;
        continue;
      }
    }
    i += 1;
  }
  return matches;
}

export function hasEveryoneMentionToken(text: string): boolean {
  return findEveryoneMentionMatches(text).length > 0;
}

/** Matches `@` picker queries for the `@everyone` broadcast option. */
export function matchesEveryonePickerQuery(query: string): boolean {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return true;
  return EVERYONE_PICKER_ALIASES.some((alias) => alias.includes(normalized));
}
