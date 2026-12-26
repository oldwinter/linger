import { channelPlainText } from "@linger/service-kit/channel-bridge";

import { graphemeSafeSliceLength } from "../../channel-resilience-lingerx.js";
import { DINGTALK_MAX_TEXT_CHARS } from "./protocol.js";

const FENCE_LINE_RE = /^( {0,3})(`{3,}|~{3,})(.*)$/u;

export function graphemeSafeCut(text: string, maxChars: number): number {
  return graphemeSafeSliceLength(text, maxChars);
}

function fenceMarker(
  line: string,
): { readonly char: string; readonly size: number } | undefined {
  const match = FENCE_LINE_RE.exec(line.replace(/\r$/u, ""));
  if (!match?.[2]) return undefined;
  if (match[2][0] === "`" && match[3]?.includes("`")) return undefined;
  return { char: match[2][0]!, size: match[2].length };
}

function hasFence(text: string): boolean {
  let active: { readonly char: string; readonly size: number } | undefined;
  for (const line of text.split("\n")) {
    const marker = fenceMarker(line);
    if (!marker) continue;
    if (!active) {
      active = marker;
      continue;
    }
    if (
      marker.char === active.char &&
      marker.size >= active.size &&
      /^\s*$/u.test(line.replace(/^ {0,3}/u, "").slice(marker.size))
    )
      active = undefined;
  }
  return active !== undefined;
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
    const end = newline < 0 ? text.length : newline;
    const line = text.slice(offset, end).replace(/\r$/u, "");
    const next = newline < 0 ? text.length : newline + 1;
    const marker = fenceMarker(line);
    if (marker && !opening)
      opening = {
        start: offset,
        line,
        end: next,
        marker: line.trimStart().slice(0, marker.size),
      };
    else if (
      marker &&
      opening &&
      marker.char === opening.marker[0] &&
      marker.size >= opening.marker.length &&
      /^\s*$/u.test(line.replace(/^ {0,3}/u, "").slice(marker.size))
    )
      return {
        start: opening.start,
        openingLine: opening.line,
        openingEnd: opening.end,
        marker: opening.marker,
        closeStart: offset,
        end: next,
      };
    offset = next;
  }
  return opening
    ? {
        start: opening.start,
        openingLine: opening.line,
        openingEnd: opening.end,
        marker: opening.marker,
        end: text.length,
      }
    : undefined;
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

function splitRaw(value: string, limit: number): string[] {
  const chunks: string[] = [];
  let rest = value.trim();
  while (rest.length > limit) {
    const window = rest.slice(0, limit);
    const boundary = chooseBoundary(window);
    const cut = boundary > 0 ? boundary : graphemeSafeCut(rest, limit);
    const used = Math.max(1, cut);
    chunks.push(rest.slice(0, used).trim() || rest.slice(0, used));
    rest = rest.slice(used).trimStart();
  }
  if (rest) chunks.push(rest);
  return chunks;
}

function splitFence(
  text: string,
  block: FenceBlock,
  limit: number,
): { readonly chunks: string[]; readonly rest: string } {
  const close = block.marker;
  const bodyEnd = block.closeStart ?? text.length;
  const body = text.slice(block.openingEnd, bodyEnd);
  const wrapper = block.openingLine.length + close.length + 2;
  if (wrapper >= limit) {
    // A pair of fences cannot fit in one provider chunk. Remove only the
    // syntax and preserve the code payload as ordinary text, so no chunk has
    // an unclosed fence and the splitter still consumes the whole block.
    const language = block.openingLine.replace(block.marker, "").trim();
    const payload = language ? `${language}\n${body}` : body;
    return {
      chunks: splitRaw(payload, limit),
      rest: text.slice(block.end).trimStart(),
    };
  }
  const bodyLimit = limit - wrapper;
  const chunks: string[] = [];
  let remaining = body;
  while (remaining.length > bodyLimit) {
    const maxSlice = Math.max(1, graphemeSafeCut(remaining, bodyLimit));
    const nl = remaining.slice(0, maxSlice).lastIndexOf("\n");
    if (nl > 0) {
      chunks.push(`${block.openingLine}\n${remaining.slice(0, nl)}\n${close}`);
      remaining = remaining.slice(nl + 1);
      continue;
    }
    chunks.push(
      `${block.openingLine}\n${remaining.slice(0, maxSlice)}\n${close}`,
    );
    remaining = remaining.slice(maxSlice);
  }
  if (remaining || chunks.length === 0) {
    const tail = remaining.endsWith("\n") ? remaining.slice(0, -1) : remaining;
    chunks.push(`${block.openingLine}\n${tail}\n${close}`);
  }
  return { chunks, rest: text.slice(block.end).trimStart() };
}

export function splitDingTalkPlainText(
  text: string,
  maxChars = DINGTALK_MAX_TEXT_CHARS,
): readonly string[] {
  const limit = Math.max(1, Math.floor(maxChars));
  let rest = text.trim();
  const chunks: string[] = [];
  while (rest.length > limit) {
    const fence = findFenceBlock(rest);
    if (!fence) {
      const window = rest.slice(0, limit);
      const boundary = chooseBoundary(window);
      const cut = boundary > 0 ? boundary : graphemeSafeCut(rest, limit);
      const used = Math.max(1, cut);
      chunks.push(rest.slice(0, used).trim() || rest.slice(0, used));
      rest = rest.slice(used).trimStart();
      continue;
    }
    if (fence.start > 0) {
      chunks.push(...splitRaw(rest.slice(0, fence.start), limit));
      rest = rest.slice(fence.start).trimStart();
      continue;
    }
    if (fence.end - fence.start <= limit) {
      chunks.push(rest.slice(0, fence.end).trim());
      rest = rest.slice(fence.end).trimStart();
      continue;
    }
    const split = splitFence(rest, fence, limit);
    chunks.push(...split.chunks.filter((chunk) => chunk.length <= limit));
    rest = split.rest;
  }
  if (rest) chunks.push(rest);
  return chunks;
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
  return hasFence(text);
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
