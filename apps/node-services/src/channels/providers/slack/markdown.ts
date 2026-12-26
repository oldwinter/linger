import { channelPlainText } from "@linger/service-kit/channel-bridge";

import { graphemeSafeSliceLength } from "../../channel-resilience-lingerx.js";
import { SLACK_MAX_TEXT_CHARS } from "./protocol.js";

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

function hasFenceAtStart(text: string): boolean {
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
    const marker = fenceMarker(line);
    if (marker && !opening) {
      opening = {
        start: offset,
        line,
        end: nextOffset,
        marker: line.trimStart().slice(0, marker.size),
      };
    } else if (
      marker &&
      opening &&
      marker.char === opening.marker[0] &&
      marker.size >= opening.marker.length &&
      /^\s*$/u.test(line.replace(/^ {0,3}/u, "").slice(marker.size))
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

function splitRaw(text: string, limit: number): readonly string[] {
  const chunks: string[] = [];
  let rest = text.trim();
  while (rest.length > limit) {
    const window = rest.slice(0, limit);
    const boundary = chooseBoundary(window);
    const cut = boundary > 0 ? boundary : graphemeSafeCut(rest, limit);
    const chunk = rest.slice(0, cut).trim();
    const used = Math.max(1, cut);
    chunks.push(chunk || rest.slice(0, used));
    rest = rest.slice(used).trimStart();
  }
  if (rest) chunks.push(rest);
  return chunks;
}

function splitFenceBlock(
  text: string,
  block: FenceBlock,
  limit: number,
): { readonly chunks: readonly string[]; readonly rest: string } {
  const closing = block.marker;
  const bodyEnd = block.closeStart ?? text.length;
  const body = text.slice(block.openingEnd, bodyEnd);
  const wrapperLength = block.openingLine.length + closing.length + 2;
  if (wrapperLength >= limit) {
    const language = block.openingLine.replace(block.marker, "").trim();
    const payload = language ? `${language}\n${body}` : body;
    return {
      chunks: splitRaw(payload, limit),
      rest: text.slice(block.end),
    };
  }
  const bodyLimit = limit - wrapperLength;
  const chunks: string[] = [];
  let remaining = body;
  while (remaining.length > bodyLimit) {
    const maxSlice = Math.max(1, graphemeSafeCut(remaining, bodyLimit));
    const nl = remaining.slice(0, maxSlice).lastIndexOf("\n");
    if (nl > 0) {
      chunks.push(
        `${block.openingLine}\n${remaining.slice(0, nl)}\n${closing}`,
      );
      remaining = remaining.slice(nl + 1);
      continue;
    }
    chunks.push(
      `${block.openingLine}\n${remaining.slice(0, maxSlice)}\n${closing}`,
    );
    remaining = remaining.slice(maxSlice);
  }
  if (remaining || !chunks.length) {
    const tail = remaining.endsWith("\n") ? remaining.slice(0, -1) : remaining;
    chunks.push(`${block.openingLine}\n${tail}\n${closing}`);
  }
  return { chunks, rest: text.slice(block.end) };
}

/** Splits Slack mrkdwn without producing empty chunks or dropping fenced content. */
export function splitSlackPlainText(
  text: string,
  maxChars = SLACK_MAX_TEXT_CHARS,
): readonly string[] {
  const limit = Math.max(1, Math.floor(maxChars));
  let rest = text.trim();
  const chunks: string[] = [];
  while (rest.length > limit) {
    const fence = findFenceBlock(rest);
    if (fence) {
      if (fence.start > 0) {
        const cut = Math.min(fence.start, limit);
        chunks.push(...splitRaw(rest.slice(0, cut), limit));
        rest = rest.slice(cut).trimStart();
        continue;
      }
      if (fence.end - fence.start <= limit) {
        chunks.push(rest.slice(0, fence.end).trim());
        rest = rest.slice(fence.end).trimStart();
        continue;
      }
      const split = splitFenceBlock(rest, fence, limit);
      chunks.push(...split.chunks.filter((chunk) => chunk.length <= limit));
      rest = split.rest.trimStart();
      continue;
    }
    const window = rest.slice(0, limit);
    const boundary = chooseBoundary(window);
    const cut = boundary > 0 ? boundary : graphemeSafeCut(rest, limit);
    const used = Math.max(1, cut);
    const chunk = rest.slice(0, used).trim();
    chunks.push(chunk || rest.slice(0, used));
    rest = rest.slice(used).trimStart();
  }
  if (rest) chunks.push(rest);
  return chunks;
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
  return hasFenceAtStart(text);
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
