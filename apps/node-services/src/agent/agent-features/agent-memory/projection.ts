import { sha256Hex } from "@linger/service-kit/node";
import type { RuntimeViewMapping } from "../../executor/workspace.js";
import type { MemoryClient } from "./client.js";
import { nextFenceState } from "./anti-resurrection.js";
import type { RetiredMemoryEntry } from "./tidyup.js";

/** Hard Orca-aligned active index caps for projected workspace MEMORY.md. */
export const AGENT_MEMORY_INDEX_MAX_LINES = 200;
export const AGENT_MEMORY_INDEX_MAX_BYTES = 24_000;

const HEADING = /^## +(.*\S)\s*$/u;

export interface ProgressiveAgentMemoryProjection {
  readonly indexMarkdown: string;
  readonly topicFiles: Readonly<Record<string, string>>;
  readonly offloadedLineCount: number;
}

interface ParsedMemorySection {
  readonly heading: string;
  readonly lines: readonly string[];
}

function parseSections(markdown: string): {
  readonly preamble: readonly string[];
  readonly sections: readonly ParsedMemorySection[];
} {
  const preamble: string[] = [];
  const sections: { heading: string; lines: string[] }[] = [];
  let fence: string | undefined;
  for (const line of markdown.split("\n")) {
    const state = nextFenceState(line, fence);
    fence = state.fence;
    const match =
      !state.isFenceLine && fence === undefined ? HEADING.exec(line) : null;
    if (match?.[1]) {
      sections.push({ heading: match[1].trim(), lines: [line] });
    } else if (sections.length > 0) {
      sections.at(-1)!.lines.push(line);
    } else {
      preamble.push(line);
    }
  }
  return { preamble, sections };
}

function slugifyTopicHeading(heading: string, used: Set<string>): string {
  const ascii = heading
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 48);
  const base = ascii || `topic-${sha256Hex(heading).slice(0, 8)}`;
  let candidate = base;
  let suffix = 2;
  while (used.has(candidate)) {
    candidate = `${base}-${suffix}`;
    suffix += 1;
  }
  used.add(candidate);
  return candidate;
}

function clipLineToBytes(line: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (Buffer.byteLength(line, "utf8") <= maxBytes) return line;
  const suffix = "...";
  const suffixBytes = Buffer.byteLength(suffix, "utf8");
  if (maxBytes <= suffixBytes) return "";
  const budget = maxBytes - suffixBytes;
  let out = "";
  for (const ch of line) {
    if (Buffer.byteLength(out + ch, "utf8") > budget) break;
    out += ch;
  }
  return `${out}${suffix}`;
}

/**
 * Projects `MEMORY.md` with Orca-style progressive disclosure:
 * - When `markdown` fits within `maxLines` (200) and `maxBytes` (24 KB),
 *   returns it verbatim with no topic spill files.
 * - When larger, keeps `MEMORY.md` strictly within the active index budget and
 *   projects every overflowed section verbatim into `topics/<slug>.md` with
 *   explicit pointer lines so zero facts are lost while reading `MEMORY.md`
 *   never blasts 60KB-200KB into the model context window.
 */
export function projectProgressiveAgentMemory(
  markdown: string,
  options: {
    readonly maxLines?: number;
    readonly maxBytes?: number;
  } = {},
): ProgressiveAgentMemoryProjection {
  const maxLines = options.maxLines ?? AGENT_MEMORY_INDEX_MAX_LINES;
  const maxBytes = options.maxBytes ?? AGENT_MEMORY_INDEX_MAX_BYTES;
  const normalized = markdown.replace(/\r\n/gu, "\n");
  const allLines = normalized === "" ? [] : normalized.split("\n");
  if (
    allLines.length <= maxLines &&
    Buffer.byteLength(markdown, "utf8") <= maxBytes
  ) {
    return {
      indexMarkdown: markdown,
      topicFiles: {},
      offloadedLineCount: 0,
    };
  }

  const { preamble, sections } = parseSections(normalized);
  const topicFiles: Record<string, string> = {};
  const usedSlugs = new Set<string>();
  const footerReserveBytes = 140;
  const footerReserveLines = 2;
  const targetBytes = Math.max(512, maxBytes - footerReserveBytes);
  const targetLines = Math.max(10, maxLines - footerReserveLines);

  // Fallback when there are no ## sections (flat unstructured monolith).
  if (sections.length === 0) {
    const slug = slugifyTopicHeading("details", usedSlugs);
    topicFiles[`topics/${slug}.md`] = `# Details\n\n${normalized}`;
    const kept: string[] = [];
    let usedBytes = 0;
    for (const line of allLines) {
      if (kept.length >= targetLines) break;
      const pieceBytes =
        Buffer.byteLength(line, "utf8") + (kept.length > 0 ? 1 : 0);
      if (usedBytes + pieceBytes > targetBytes) break;
      kept.push(line);
      usedBytes += pieceBytes;
    }
    const omitted = Math.max(0, allLines.length - kept.length);
    const footer = `(${omitted} more ${omitted === 1 ? "line" : "lines"} in MEMORY.md offloaded to topics/${slug}.md; read on demand)`;
    return {
      indexMarkdown:
        kept.length > 0 ? `${kept.join("\n")}\n\n${footer}` : footer,
      topicFiles,
      offloadedLineCount: omitted,
    };
  }

  const outLines: string[] = [];
  let usedBytes = 0;
  let offloadedLineCount = 0;

  const pushLine = (line: string): boolean => {
    const nextBytes =
      usedBytes +
      Buffer.byteLength(line, "utf8") +
      (outLines.length > 0 ? 1 : 0);
    if (outLines.length >= targetLines || nextBytes > targetBytes) {
      return false;
    }
    outLines.push(line);
    usedBytes = nextBytes;
    return true;
  };

  // Keep a concise preamble (up to 6 lines / 1 KB).
  const preambleLineCap = Math.min(
    6,
    Math.max(1, targetLines - sections.length * 2),
  );
  let preambleBytes = 0;
  let preambleKept = 0;
  for (const line of preamble) {
    const lineBytes = Buffer.byteLength(line, "utf8");
    if (preambleKept >= preambleLineCap || preambleBytes + lineBytes > 1_024) {
      if (line.trim()) offloadedLineCount += 1;
      continue;
    }
    if (!pushLine(line)) break;
    preambleBytes += lineBytes + 1;
    preambleKept += 1;
  }

  const sectionCount = sections.length;
  for (let i = 0; i < sectionCount; i += 1) {
    const section = sections[i]!;
    const remainingSections = sectionCount - i;
    const remainingLines = Math.max(0, targetLines - outLines.length);
    const remainingBytes = Math.max(0, targetBytes - usedBytes);
    if (remainingLines < 2 || remainingBytes < 64) {
      const slug = slugifyTopicHeading(section.heading, usedSlugs);
      topicFiles[`topics/${slug}.md`] =
        section.lines.join("\n").trimEnd() + "\n";
      offloadedLineCount += Math.max(1, section.lines.length - 1);
      continue;
    }

    const sectionFullText = section.lines.join("\n");
    const sectionBytes = Buffer.byteLength(sectionFullText, "utf8");
    const fairLineShare = Math.max(
      3,
      Math.floor(remainingLines / remainingSections),
    );
    const fairByteShare = Math.max(
      240,
      Math.floor(remainingBytes / remainingSections),
    );

    const fitsWhole =
      section.lines.length <= fairLineShare &&
      sectionBytes <= fairByteShare &&
      outLines.length + section.lines.length <= targetLines &&
      usedBytes + sectionBytes + 1 <= targetBytes;

    if (fitsWhole) {
      for (const line of section.lines) {
        pushLine(line);
      }
      continue;
    }

    // Spill full section verbatim to topics/<slug>.md and render a bounded index preview.
    const slug = slugifyTopicHeading(section.heading, usedSlugs);
    topicFiles[`topics/${slug}.md`] = sectionFullText.trimEnd() + "\n";

    const headingLine = section.lines[0]!;
    const bodyLines = section.lines.slice(1);
    const nonEmptyBodyCount = bodyLines.filter((line) => line.trim()).length;
    const pointerLine = (omitted: number) =>
      `- (${omitted} more ${omitted === 1 ? "line" : "lines"} in this section; read topics/${slug}.md on demand)`;
    const pointerReserveBytes =
      Buffer.byteLength(pointerLine(Math.max(1, nonEmptyBodyCount)), "utf8") +
      2;

    if (!pushLine(headingLine)) {
      offloadedLineCount += Math.max(1, nonEmptyBodyCount);
      continue;
    }
    const maxPreviewLines = Math.max(0, fairLineShare - 2);
    const maxPreviewBytes = Math.max(
      0,
      fairByteShare -
        Buffer.byteLength(headingLine, "utf8") -
        pointerReserveBytes,
    );
    let previewLines = 0;
    let previewBytes = 0;
    let keptNonEmpty = 0;
    for (const line of bodyLines) {
      const state = nextFenceState(line, undefined);
      // Never start an unclosed fenced block in a truncated index preview.
      if (state.isFenceLine || state.fence !== undefined) {
        break;
      }
      if (!line.trim()) continue;
      if (previewLines >= maxPreviewLines) break;
      const clipped = clipLineToBytes(
        line,
        Math.min(280, maxPreviewBytes - previewBytes),
      );
      if (!clipped) break;
      const clippedBytes = Buffer.byteLength(clipped, "utf8") + 1;
      if (previewBytes + clippedBytes > maxPreviewBytes) break;
      if (!pushLine(clipped)) break;
      previewLines += 1;
      previewBytes += clippedBytes;
      keptNonEmpty += 1;
    }
    const omittedInSection = Math.max(0, nonEmptyBodyCount - keptNonEmpty);
    const effectiveOmitted = Math.max(1, omittedInSection);
    offloadedLineCount += effectiveOmitted;
    pushLine(pointerLine(effectiveOmitted));
  }

  const footer = `(${offloadedLineCount} more ${offloadedLineCount === 1 ? "line" : "lines"} in MEMORY.md offloaded to topics/*.md; read topic files on demand)`;
  const indexMarkdown =
    offloadedLineCount > 0
      ? `${outLines.join("\n").trimEnd()}\n\n${footer}\n`
      : outLines.join("\n");

  return {
    indexMarkdown,
    topicFiles,
    offloadedLineCount,
  };
}

export interface AgentMemoryProjection {
  /** Both are absent before the first publication. */
  prepare(
    agentId: string,
    signal: AbortSignal,
    roomId?: string,
  ): Promise<{
    mapping?: RuntimeViewMapping;
    summary?: string;
    authoritativeMemory?: string;
    retiredEntries?: readonly RetiredMemoryEntry[];
  }>;
}

export function createMemoryProjection(
  client: MemoryClient,
  onActivation?: (agentId: string) => void,
  onObserveMemory?: (agentId: string, memory: string) => void,
): AgentMemoryProjection {
  return {
    async prepare(agentId, signal, roomId) {
      const document = await client.read(
        agentId,
        signal,
        roomId ? { roomId } : {},
      );
      onActivation?.(agentId);
      onObserveMemory?.(agentId, document.memory);
      const journals = document.journals ?? {};
      const journalEntries = Object.entries(journals);
      const retiredEntries = document.retired_entries;
      // Before the first publication or work journal there is nothing to read or describe.
      if (!document.summary && !document.memory && journalEntries.length === 0)
        return retiredEntries?.length ? { retiredEntries } : {};
      const progressive = projectProgressiveAgentMemory(document.memory);
      const files: Record<string, string> = {
        "summary.md": document.summary,
        "MEMORY.md": progressive.indexMarkdown,
        ...progressive.topicFiles,
      };
      for (const [key, session] of Object.entries(document.sessions)) {
        if (!/^[a-f0-9]{64}$/u.test(key))
          throw new Error("Invalid memory session key");
        files[`session_summaries/${key}.md`] = session.summary;
      }
      for (const [month, markdown] of journalEntries) {
        if (!/^\d{4}-\d{2}$/u.test(month))
          throw new Error("Invalid memory journal month key");
        files[`journal/${month}.md`] = markdown;
      }
      signal.throwIfAborted();
      return {
        mapping: {
          kind: "memory",
          inlineFiles: Object.freeze(files),
          targetPath: "/workspace/agent-memory",
          access: "read_only",
        },
        ...(document.summary ? { summary: document.summary } : {}),
        ...(progressive.offloadedLineCount > 0
          ? { authoritativeMemory: document.memory }
          : {}),
        ...(retiredEntries?.length ? { retiredEntries } : {}),
      };
    },
  };
}
