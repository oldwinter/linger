export type UnifiedDiffLineKind =
  | "meta"
  | "hunk"
  | "context"
  | "add"
  | "remove";

export interface UnifiedDiffLine {
  readonly id: string;
  readonly kind: UnifiedDiffLineKind;
  readonly raw: string;
  readonly oldLine: number | null;
  readonly newLine: number | null;
}

export interface UnifiedDiffFile {
  readonly filePath: string;
  readonly lines: readonly UnifiedDiffLine[];
  readonly additions: number;
  readonly deletions: number;
}

export interface DiffAnnotationFormatInput {
  readonly filePath: string;
  readonly lineNumber: number | null;
  readonly side?: "old" | "new";
  readonly branch?: string;
  readonly snippet: readonly string[];
  readonly comment: string;
}

const HUNK_HEADER_RE = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/u;

function extractFilePathFromDiffHeader(line: string): string {
  const withoutPrefix = line.slice("diff --git ".length).trim();
  const quotedRight = /"b\/([^"]+)"$/u.exec(withoutPrefix);
  if (quotedRight?.[1]) {
    return quotedRight[1];
  }
  const bMarker = withoutPrefix.lastIndexOf(" b/");
  if (bMarker !== -1) {
    return withoutPrefix.slice(bMarker + 3).trim();
  }
  return withoutPrefix;
}

/**
 * Parses a unified Git diff string into per-file sections with accurate old and
 * new line numbers on every context, added, and removed line.
 */
export function parseUnifiedDiff(
  rawDiff: string,
  fallbackFilePath = "",
): readonly UnifiedDiffFile[] {
  if (!rawDiff.trim()) return [];

  const rawLines = rawDiff.split("\n");
  const files: {
    filePath: string;
    lines: UnifiedDiffLine[];
    additions: number;
    deletions: number;
  }[] = [];

  let current: (typeof files)[number] | null = null;
  let oldLine = 0;
  let newLine = 0;
  let inHunk = false;

  const ensureCurrent = (filePath: string): (typeof files)[number] => {
    if (!current) {
      current = {
        filePath: filePath || fallbackFilePath || "changes.diff",
        lines: [],
        additions: 0,
        deletions: 0,
      };
      files.push(current);
    }
    return current;
  };

  for (let idx = 0; idx < rawLines.length; idx += 1) {
    const line = rawLines[idx]!;
    if (line.startsWith("diff --git ")) {
      const filePath =
        extractFilePathFromDiffHeader(line) || fallbackFilePath || "file";
      current = {
        filePath,
        lines: [],
        additions: 0,
        deletions: 0,
      };
      files.push(current);
      oldLine = 0;
      newLine = 0;
      inHunk = false;
      current.lines.push({
        id: `${files.length - 1}:${idx}`,
        kind: "meta",
        raw: line,
        oldLine: null,
        newLine: null,
      });
      continue;
    }

    const section = ensureCurrent(fallbackFilePath);
    if (line.startsWith("+++ b/")) {
      const nextPath = line.slice("+++ b/".length).trim();
      if (nextPath && nextPath !== "/dev/null") {
        section.filePath = nextPath;
      }
      section.lines.push({
        id: `${files.length - 1}:${idx}`,
        kind: "meta",
        raw: line,
        oldLine: null,
        newLine: null,
      });
      continue;
    }

    if (
      line.startsWith("--- ") ||
      line.startsWith("+++ ") ||
      line.startsWith("index ") ||
      line.startsWith("new file") ||
      line.startsWith("deleted file") ||
      line.startsWith("rename ") ||
      line.startsWith("similarity ") ||
      line.startsWith("Binary ")
    ) {
      section.lines.push({
        id: `${files.length - 1}:${idx}`,
        kind: "meta",
        raw: line,
        oldLine: null,
        newLine: null,
      });
      continue;
    }

    const hunkMatch = HUNK_HEADER_RE.exec(line);
    if (hunkMatch) {
      oldLine = Number.parseInt(hunkMatch[1]!, 10);
      newLine = Number.parseInt(hunkMatch[2]!, 10);
      inHunk = true;
      section.lines.push({
        id: `${files.length - 1}:${idx}`,
        kind: "hunk",
        raw: line,
        oldLine: null,
        newLine: null,
      });
      continue;
    }

    if (!inHunk) {
      section.lines.push({
        id: `${files.length - 1}:${idx}`,
        kind: "meta",
        raw: line,
        oldLine: null,
        newLine: null,
      });
      continue;
    }

    if (line.startsWith("+")) {
      section.additions += 1;
      section.lines.push({
        id: `${files.length - 1}:${idx}`,
        kind: "add",
        raw: line,
        oldLine: null,
        newLine,
      });
      newLine += 1;
    } else if (line.startsWith("-")) {
      section.deletions += 1;
      section.lines.push({
        id: `${files.length - 1}:${idx}`,
        kind: "remove",
        raw: line,
        oldLine,
        newLine: null,
      });
      oldLine += 1;
    } else if (line.startsWith("\\ No newline")) {
      section.lines.push({
        id: `${files.length - 1}:${idx}`,
        kind: "meta",
        raw: line,
        oldLine: null,
        newLine: null,
      });
    } else {
      section.lines.push({
        id: `${files.length - 1}:${idx}`,
        kind: "context",
        raw: line,
        oldLine,
        newLine,
      });
      oldLine += 1;
      newLine += 1;
    }
  }

  return files;
}

export interface CollectedDiffSnippet {
  readonly lines: readonly string[];
  readonly startLine: number | null;
  readonly endLine: number | null;
}

/**
 * Collects a bounded slice of diff lines centered on `lineIndex` within the
 * same hunk along with the exact min/max line numbers of the collected slice.
 */
export function collectDiffSnippetRange(
  lines: readonly UnifiedDiffLine[],
  lineIndex: number,
  radius = 2,
): CollectedDiffSnippet {
  if (lineIndex < 0 || lineIndex >= lines.length) {
    return { lines: [], startLine: null, endLine: null };
  }
  let start = Math.max(0, lineIndex - radius);
  let end = Math.min(lines.length - 1, lineIndex + radius);

  for (let i = lineIndex - 1; i >= start; i -= 1) {
    if (lines[i]!.kind === "meta" || lines[i]!.kind === "hunk") {
      start = i + 1;
      break;
    }
  }
  for (let i = lineIndex + 1; i <= end; i += 1) {
    if (lines[i]!.kind === "meta" || lines[i]!.kind === "hunk") {
      end = i - 1;
      break;
    }
  }

  const slice = lines.slice(start, end + 1);
  const lineNumbers = slice
    .map((entry) => entry.newLine ?? entry.oldLine)
    .filter((num): num is number => typeof num === "number" && num > 0);
  return {
    lines: slice.map((entry) => entry.raw),
    startLine: lineNumbers.length > 0 ? Math.min(...lineNumbers) : null,
    endLine: lineNumbers.length > 0 ? Math.max(...lineNumbers) : null,
  };
}

/**
 * Collects a bounded slice of diff lines centered on `lineIndex` within the
 * same hunk so line-level review annotations carry enough surrounding context.
 */
export function collectDiffSnippet(
  lines: readonly UnifiedDiffLine[],
  lineIndex: number,
  radius = 2,
): readonly string[] {
  return collectDiffSnippetRange(lines, lineIndex, radius).lines;
}

/**
 * Formats a line-level diff review annotation as compact Markdown combining
 * `file:line`, the surrounding unified diff snippet, and the reviewer's note.
 */
export function formatDiffLineAnnotation(
  input: DiffAnnotationFormatInput,
): string {
  const location =
    input.lineNumber !== null
      ? `${input.filePath}:${input.lineNumber}${input.side === "old" ? " (removed)" : ""}`
      : input.filePath;
  const header = input.branch
    ? `Review note on \`${location}\` (${input.branch}):`
    : `Review note on \`${location}\`:`;

  const snippetText = input.snippet.join("\n").trimEnd();
  // Use a dynamic backtick fence longer than any run inside the snippet.
  const longestTicks =
    snippetText
      .match(/`+/gu)
      ?.reduce((max, run) => Math.max(max, run.length), 0) ?? 0;
  const fence = "`".repeat(Math.max(3, longestTicks + 1));

  const parts = [header];
  if (snippetText) {
    parts.push(`${fence}diff\n${snippetText}\n${fence}`);
  }
  parts.push(input.comment.trim());
  return parts.join("\n");
}
