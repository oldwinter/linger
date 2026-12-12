import {
  EMPTY_SECTION_TEXT,
  ENTITY_EMPTY_HIDEABLE_SECTIONS,
  ENTITY_SECTIONS,
  LEGACY_SESSION_SECTIONS,
  REPORT_SOURCES_SECTION,
  SESSION_ITEM_LABELS,
} from "@linger/knowledge-format/sections";

import { isWikiCitationHref } from "@/features/wiki/wiki-citation-links";

export type ReadOnlyMarkdownPresentation = "default" | "knowledge";

export const MAX_READ_ONLY_LINT_WARNINGS = 2;

export interface ReadOnlyKnowledgeSource {
  readonly id: string;
  readonly label: string;
  readonly href: string;
  readonly line?: number;
  readonly endLine?: number;
}

export interface ReadOnlyWikiLintWarning {
  readonly id: string;
  readonly claim: string;
  readonly concern: string;
  readonly sourceRef: string;
  readonly sourceLine?: number;
  readonly sourceEndLine?: number;
  readonly severity: "high" | "medium";
  readonly checkedBy: string;
}

export interface ReadOnlyKnowledgeMetadata {
  readonly sources: Readonly<Record<string, ReadOnlyKnowledgeSource>>;
  readonly lintWarnings: readonly ReadOnlyWikiLintWarning[];
  readonly pageResource?: string;
}

export interface PrepareReadOnlyMarkdownOptions {
  /**
   * When true in knowledge presentation, converts resolvable `[R1]` / `[R1, R2]`
   * citations and `^[page.md:L18-27]` anchors into clickable safe Markdown links.
   */
  readonly provenanceChips?: boolean;
}

export interface ProvenanceLineRange {
  readonly startLine: number;
  readonly endLine?: number;
}

const FORBIDDEN_PROVENANCE_SCHEMES = new Set([
  "javascript",
  "data",
  "vbscript",
  "file",
  "http",
  "https",
  "mailto",
  "ftp",
  "blob",
  "about",
  "tel",
  "ws",
  "wss",
]);

const MAX_PROVENANCE_REF_CHARS = 240;
const MAX_LINT_CLAIM_CHARS = 240;
const MAX_LINT_CONCERN_CHARS = 360;
const MAX_LINT_CHECKED_BY_CHARS = 120;

/** Parses a `#L18`, `#L18-27`, `:L18`, `:L18-27`, or `L18-27` line anchor. */
export function parseProvenanceLineAnchor(
  reference: string,
): ProvenanceLineRange | null {
  const trimmed = reference.trim();
  const match = /(?:^|#|[:])L(\d+)(?:-(\d+))?$/u.exec(trimmed);
  if (!match) return null;
  const startLine = Number(match[1]);
  if (!Number.isInteger(startLine) || startLine < 1 || startLine > 1_000_000) {
    return null;
  }
  if (match[2] === undefined) {
    return { startLine };
  }
  const endLine = Number(match[2]);
  if (
    !Number.isInteger(endLine) ||
    endLine < startLine ||
    endLine > 1_000_000
  ) {
    return null;
  }
  return { startLine, endLine };
}

/** Validates whether an href is safe for inline provenance chips and lint jumps. */
export function isSafeProvenanceHref(reference: string): boolean {
  return normalizeSafeProvenanceHref(reference) !== null;
}

function normalizeSafeProvenanceHref(reference: unknown): {
  readonly href: string;
  readonly line?: number;
  readonly endLine?: number;
} | null {
  if (typeof reference !== "string") return null;
  // eslint-disable-next-line no-control-regex -- intentionally rejecting control characters
  if (/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u.test(reference)) return null;
  const trimmed = reference.trim();
  if (!trimmed || trimmed.length > MAX_PROVENANCE_REF_CHARS) return null;
  if (/[\s<>"'`\\]/u.test(trimmed)) return null;

  if (isWikiCitationHref(trimmed)) {
    return { href: trimmed };
  }

  // Same-page line anchor (`#L18`, `#L18-27`, `L18`, `L18-27`).
  const samePageMatch = /^#?L(\d+)(?:-(\d+))?$/u.exec(trimmed);
  if (samePageMatch) {
    const start = Number(samePageMatch[1]);
    const end =
      samePageMatch[2] !== undefined ? Number(samePageMatch[2]) : undefined;
    if (
      !Number.isInteger(start) ||
      start < 1 ||
      start > 1_000_000 ||
      (end !== undefined &&
        (!Number.isInteger(end) || end < start || end > 1_000_000))
    ) {
      return null;
    }
    return {
      href: end !== undefined ? `#L${start}-${end}` : `#L${start}`,
      line: start,
      ...(end !== undefined ? { endLine: end } : {}),
    };
  }

  if (/[?%]/u.test(trimmed)) return null;

  const lineSuffixMatch = /^(.*?)(?:(?::|#)L(\d+)(?:-(\d+))?)?$/u.exec(trimmed);
  if (!lineSuffixMatch) return null;
  const base = lineSuffixMatch[1] ?? "";
  const rawStart = lineSuffixMatch[2];
  const rawEnd = lineSuffixMatch[3];
  if (!base) return null;

  let line: number | undefined;
  let endLine: number | undefined;
  let hashSuffix = "";
  if (rawStart !== undefined) {
    const start = Number(rawStart);
    if (!Number.isInteger(start) || start < 1 || start > 1_000_000) {
      return null;
    }
    line = start;
    if (rawEnd !== undefined) {
      const end = Number(rawEnd);
      if (!Number.isInteger(end) || end < start || end > 1_000_000) {
        return null;
      }
      endLine = end;
      hashSuffix = `#L${start}-${end}`;
    } else {
      hashSuffix = `#L${start}`;
    }
  }

  if (base.includes(":") || base.includes("#")) return null;
  if (FORBIDDEN_PROVENANCE_SCHEMES.has(base.toLowerCase())) return null;
  if (
    base.startsWith("/") ||
    base.startsWith(".") ||
    base.startsWith("~") ||
    base.endsWith("/") ||
    base.endsWith(".")
  ) {
    return null;
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9._/-]*$/u.test(base)) return null;
  const segments = base.split("/");
  if (
    segments.some(
      (segment) =>
        segment.length === 0 ||
        segment === "." ||
        segment === ".." ||
        segment.includes(".."),
    )
  ) {
    return null;
  }
  if (!base.toLowerCase().endsWith(".md") && segments.length < 2) {
    return null;
  }

  return {
    href: `${base}${hashSuffix}`,
    ...(line !== undefined ? { line } : {}),
    ...(endLine !== undefined ? { endLine } : {}),
  };
}

function normalizeSafeLintSourceRef(reference: unknown): {
  readonly sourceRef: string;
  readonly sourceLine?: number;
  readonly sourceEndLine?: number;
} | null {
  if (typeof reference !== "string") return null;
  // eslint-disable-next-line no-control-regex -- intentionally rejecting control characters
  if (/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u.test(reference)) return null;
  const trimmed = reference.trim();
  if (!trimmed || trimmed.length > MAX_PROVENANCE_REF_CHARS) return null;
  if (/[\s<>"'`\\?%]/u.test(trimmed)) return null;

  const citationRefMatch = /^(R\d+)(?:(?::|#)L(\d+)(?:-(\d+))?)?$/u.exec(
    trimmed,
  );
  if (citationRefMatch) {
    const id = citationRefMatch[1]!;
    const rawStart = citationRefMatch[2];
    const rawEnd = citationRefMatch[3];
    if (rawStart === undefined) {
      return { sourceRef: id };
    }
    const start = Number(rawStart);
    const end = rawEnd !== undefined ? Number(rawEnd) : undefined;
    if (
      !Number.isInteger(start) ||
      start < 1 ||
      start > 1_000_000 ||
      (end !== undefined &&
        (!Number.isInteger(end) || end < start || end > 1_000_000))
    ) {
      return null;
    }
    return {
      sourceRef:
        end !== undefined ? `${id}:L${start}-${end}` : `${id}:L${start}`,
      sourceLine: start,
      ...(end !== undefined ? { sourceEndLine: end } : {}),
    };
  }

  const normalizedHref = normalizeSafeProvenanceHref(trimmed);
  if (!normalizedHref) return null;
  if (
    isWikiCitationHref(normalizedHref.href) ||
    normalizedHref.href.startsWith("#L")
  ) {
    return {
      sourceRef: normalizedHref.href,
      ...(normalizedHref.line !== undefined
        ? { sourceLine: normalizedHref.line }
        : {}),
      ...(normalizedHref.endLine !== undefined
        ? { sourceEndLine: normalizedHref.endLine }
        : {}),
    };
  }
  const sourceRef = normalizedHref.href.replace(/#L(\d+(?:-\d+)?)$/u, ":L$1");
  return {
    sourceRef,
    ...(normalizedHref.line !== undefined
      ? { sourceLine: normalizedHref.line }
      : {}),
    ...(normalizedHref.endLine !== undefined
      ? { sourceEndLine: normalizedHref.endLine }
      : {}),
  };
}

/**
 * Resolves a citation ID (`R1`, `R1:L18`), relative Wiki path (`page.md:L18-27`),
 * or line anchor (`#L18`) to a validated safe href suitable for links or jumps.
 */
export function resolveProvenanceTargetHref(
  reference: string,
  sources: Readonly<Record<string, ReadOnlyKnowledgeSource>>,
  fallbackLine?: number,
): string | null {
  const trimmed = reference.trim();
  if (!trimmed) return null;

  const citationMatch = /^(R\d+)(?:(?::|#)L(\d+)(?:-(\d+))?)?$/u.exec(trimmed);
  if (citationMatch) {
    const source = sources[citationMatch[1]!];
    if (!source) return null;
    const baseHref = normalizeSafeProvenanceHref(source.href)?.href;
    if (!baseHref) return null;
    if (isWikiCitationHref(baseHref)) return baseHref;
    const rawStart = citationMatch[2];
    const rawEnd = citationMatch[3];
    if (rawStart !== undefined && !baseHref.includes("#")) {
      const start = Number(rawStart);
      const end = rawEnd !== undefined ? Number(rawEnd) : undefined;
      if (
        Number.isInteger(start) &&
        start >= 1 &&
        start <= 1_000_000 &&
        (end === undefined ||
          (Number.isInteger(end) && end >= start && end <= 1_000_000))
      ) {
        return end !== undefined
          ? `${baseHref}#L${start}-${end}`
          : `${baseHref}#L${start}`;
      }
    }
    if (
      fallbackLine !== undefined &&
      Number.isInteger(fallbackLine) &&
      fallbackLine >= 1 &&
      !baseHref.includes("#")
    ) {
      return `${baseHref}#L${fallbackLine}`;
    }
    return baseHref;
  }

  const normalized = normalizeSafeProvenanceHref(trimmed);
  if (!normalized) return null;
  if (
    fallbackLine !== undefined &&
    Number.isInteger(fallbackLine) &&
    fallbackLine >= 1 &&
    fallbackLine <= 1_000_000 &&
    !isWikiCitationHref(normalized.href) &&
    !normalized.href.includes("#")
  ) {
    return `${normalized.href}#L${fallbackLine}`;
  }
  return normalized.href;
}

function sanitizeInlineText(value: unknown, maxLength: number): string {
  if (typeof value !== "string") return "";
  const cleaned = value
    .replace(/[\r\n\t\u2028\u2029]+/gu, " ")
    // eslint-disable-next-line no-control-regex -- intentionally stripping control characters
    .replace(/[\u0000-\u001f\u007f-\u009f]/gu, "")
    .replace(/\s+/gu, " ")
    .trim();
  if (!cleaned) return "";
  return Array.from(cleaned).slice(0, maxLength).join("").trim();
}

function parseYamlScalar(rawValue: string): unknown {
  const trimmed = rawValue.trim();
  if (!trimmed) return "";
  if (trimmed === "null" || trimmed === "~") return null;
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  if (/^-?\d+$/u.test(trimmed)) {
    const parsed = Number(trimmed);
    return Number.isSafeInteger(parsed) ? parsed : trimmed;
  }
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
    return trimmed.slice(1, -1).replaceAll("''", "'");
  }
  return trimmed;
}

const DANGEROUS_YAML_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function createSafeRecord(): Record<string, unknown> {
  return Object.create(null) as Record<string, unknown>;
}

function isDangerousYamlKey(key: string): boolean {
  return DANGEROUS_YAML_KEYS.has(key);
}

function sanitizeParsedJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sanitizeParsedJsonValue);
  }
  if (value && typeof value === "object") {
    const safe = createSafeRecord();
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (isDangerousYamlKey(k)) continue;
      safe[k] = sanitizeParsedJsonValue(v);
    }
    return safe;
  }
  return value;
}

function parseFrontmatterBlock(
  lines: readonly string[],
): Record<string, unknown> | null {
  const firstContentLine = lines.findIndex((line) => line.trim() !== "");
  if (firstContentLine < 0 || lines[firstContentLine]?.trim() !== "---") {
    return null;
  }
  let closeIndex = -1;
  for (let index = firstContentLine + 1; index < lines.length; index += 1) {
    if (/^(?:---|\.\.\.)\s*$/u.test(lines[index]?.trim() ?? "")) {
      closeIndex = index;
      break;
    }
  }
  if (closeIndex < 0) return null;

  const fmLines = lines.slice(firstContentLine + 1, closeIndex);
  const rawJoined = fmLines.join("\n").trim();
  if (!rawJoined) return null;

  if (rawJoined.startsWith("{")) {
    try {
      const parsed: unknown = JSON.parse(rawJoined);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return sanitizeParsedJsonValue(parsed) as Record<string, unknown>;
      }
      return null;
    } catch {
      return null;
    }
  }

  return parseSimpleYamlFrontmatter(fmLines);
}

/**
 * Lightweight, zero-dependency, fail-safe YAML frontmatter parser for top-level
 * `sources` and `lint_warnings` collections (sequences of mappings, scalar
 * sequences, or flat string maps), including Obsidian-style 0-indent lists.
 */
function parseSimpleYamlFrontmatter(
  fmLines: readonly string[],
): Record<string, unknown> {
  const result = createSafeRecord();
  let index = 0;

  while (index < fmLines.length) {
    const line = fmLines[index] ?? "";
    if (!line.trim() || line.trimStart().startsWith("#")) {
      index += 1;
      continue;
    }
    const topMatch = /^([A-Za-z_][A-Za-z0-9_-]*):(?:\s*(.*))?$/u.exec(line);
    if (!topMatch) {
      index += 1;
      continue;
    }
    const key = topMatch[1]!;
    const inlineValue = (topMatch[2] ?? "").trim();
    if (inlineValue) {
      if (!isDangerousYamlKey(key)) {
        if (inlineValue.startsWith("[") || inlineValue.startsWith("{")) {
          try {
            result[key] = sanitizeParsedJsonValue(JSON.parse(inlineValue));
          } catch {
            result[key] = parseYamlScalar(inlineValue);
          }
        } else {
          result[key] = parseYamlScalar(inlineValue);
        }
      }
      index += 1;
      continue;
    }

    // Collect indented block (or 0-indent Obsidian YAML sequence) belonging to this key.
    const blockLines: string[] = [];
    index += 1;
    while (index < fmLines.length) {
      const next = fmLines[index] ?? "";
      if (next.trim() === "") {
        blockLines.push(next);
        index += 1;
        continue;
      }
      if (!/^\s/u.test(next) && !/^-(?:\s|$)/u.test(next)) break;
      blockLines.push(next);
      index += 1;
    }

    if (
      !isDangerousYamlKey(key) &&
      (key === "sources" || key === "lint_warnings")
    ) {
      result[key] = parseIndentedYamlCollection(blockLines);
    }
  }

  return result;
}

function parseIndentedYamlCollection(blockLines: readonly string[]): unknown {
  const nonEmpty = blockLines.filter(
    (line) => line.trim() !== "" && !line.trimStart().startsWith("#"),
  );
  if (nonEmpty.length === 0) return [];

  const first = nonEmpty[0]!;
  const baseIndent = /^(\s*)/u.exec(first)![1]!.length;

  // Block sequence: `- ...`
  if (/^\s*-\s+/u.test(first) || /^\s*-$/u.test(first)) {
    const items: unknown[] = [];
    let currentObj: Record<string, unknown> | null = null;

    const flushCurrent = () => {
      if (currentObj !== null) {
        items.push(currentObj);
        currentObj = null;
      }
    };

    for (const line of nonEmpty) {
      const indent = /^(\s*)/u.exec(line)![1]!.length;
      const trimmed = line.trim();
      if (
        indent === baseIndent &&
        (trimmed === "-" || trimmed.startsWith("- "))
      ) {
        flushCurrent();
        const afterDash = trimmed === "-" ? "" : trimmed.slice(2).trim();
        if (!afterDash) {
          currentObj = createSafeRecord();
          continue;
        }
        if (afterDash.startsWith("{") && afterDash.endsWith("}")) {
          try {
            items.push(sanitizeParsedJsonValue(JSON.parse(afterDash)));
            continue;
          } catch {
            // Fall through to key: value check.
          }
        }
        const kv = /^([A-Za-z_][A-Za-z0-9_-]*):(?:\s+(.*))?$/u.exec(afterDash);
        if (kv) {
          currentObj = createSafeRecord();
          if (!isDangerousYamlKey(kv[1]!)) {
            currentObj[kv[1]!] = parseYamlScalar(kv[2] ?? "");
          }
        } else {
          items.push(parseYamlScalar(afterDash));
        }
      } else if (indent > baseIndent && currentObj !== null) {
        const kv = /^([A-Za-z_][A-Za-z0-9_-]*):(?:\s+(.*))?$/u.exec(trimmed);
        if (kv && !isDangerousYamlKey(kv[1]!)) {
          currentObj[kv[1]!] = parseYamlScalar(kv[2] ?? "");
        }
      }
    }
    flushCurrent();
    return items;
  }

  // Mapping: `R1: architecture-lessons.md:L18-27` or nested `R1:\n  href: ...`
  const mapping = createSafeRecord();
  let currentKey: string | null = null;
  let currentNested: Record<string, unknown> | null = null;
  for (const line of nonEmpty) {
    const indent = /^(\s*)/u.exec(line)![1]!.length;
    const trimmed = line.trim();
    const kv = /^([A-Za-z0-9_-]+):(?:\s+(.*))?$/u.exec(trimmed);
    if (!kv) continue;
    if (indent === baseIndent) {
      const key = kv[1]!;
      if (isDangerousYamlKey(key)) {
        currentKey = null;
        currentNested = null;
        continue;
      }
      const rawValue = (kv[2] ?? "").trim();
      if (rawValue) {
        mapping[key] = parseYamlScalar(rawValue);
        currentKey = null;
        currentNested = null;
      } else {
        currentKey = key;
        currentNested = createSafeRecord();
        mapping[key] = currentNested;
      }
    } else if (indent > baseIndent && currentKey && currentNested) {
      if (!isDangerousYamlKey(kv[1]!)) {
        currentNested[kv[1]!] = parseYamlScalar(kv[2] ?? "");
      }
    }
  }
  return mapping;
}

function addSourceEntry(
  target: Record<string, ReadOnlyKnowledgeSource>,
  idRaw: unknown,
  rawHref: unknown,
  rawLabel?: unknown,
  rawLine?: unknown,
): void {
  if (typeof idRaw !== "string") return;
  const id = idRaw.trim();
  if (!/^R\d+$/u.test(id)) return;
  const normalized = normalizeSafeProvenanceHref(rawHref);
  if (!normalized) return;

  let href = normalized.href;
  let line = normalized.line;
  const endLine = normalized.endLine;

  if (
    line === undefined &&
    typeof rawLine === "number" &&
    Number.isInteger(rawLine) &&
    rawLine >= 1 &&
    rawLine <= 1_000_000
  ) {
    line = rawLine;
    if (!isWikiCitationHref(href) && !href.includes("#")) {
      href = `${href}#L${rawLine}`;
    }
  }

  const label = sanitizeInlineText(rawLabel, 120) || id;
  target[id] = {
    id,
    label,
    href,
    ...(line !== undefined ? { line } : {}),
    ...(endLine !== undefined ? { endLine } : {}),
  };
}

function extractSourcesFromSection(
  lines: readonly string[],
  target: Record<string, ReadOnlyKnowledgeSource>,
): void {
  let sourcesHeadingLevel: number | null = null;
  let fence: string | undefined;

  for (const line of lines) {
    const marker = /^\s{0,3}(`{3,}|~{3,})/u.exec(line)?.[1];
    if (fence || marker) {
      if (!fence) fence = marker;
      else if (marker && marker[0] === fence[0] && line.trim() === marker) {
        fence = undefined;
      }
      continue;
    }

    const heading = /^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/u.exec(line);
    if (heading) {
      const level = heading[1]!.length;
      const title = heading[2] ?? "";
      if (sourcesHeadingLevel !== null && level <= sourcesHeadingLevel) {
        sourcesHeadingLevel = null;
      }
      if (sourcesHeadingLevel === null && isKnowledgeSourceHeading(title)) {
        sourcesHeadingLevel = level;
      }
      continue;
    }

    if (sourcesHeadingLevel === null) continue;

    // Match `- [R1] [Label](href)` or `- R1: [Label](href)` or `- [R1]: href`.
    const linkMatch =
      /^\s*(?:[-*+]|\d+[.)])\s+(?:\[?(R\d+)\]?[:\s-]+)\[([^\]\n]+)\]\(([^)\s]+)\)/u.exec(
        line,
      );
    if (linkMatch) {
      const id = linkMatch[1]!;
      if (!Object.hasOwn(target, id)) {
        addSourceEntry(target, id, linkMatch[3], linkMatch[2]);
      }
      continue;
    }

    const bareMatch =
      /^\s*(?:[-*+]|\d+[.)])\s+\[?(R\d+)\]?\s*[:\s-]\s*(\S+)/u.exec(line);
    if (bareMatch) {
      const id = bareMatch[1]!;
      if (!Object.hasOwn(target, id)) {
        addSourceEntry(target, id, bareMatch[2], id);
      }
    }
  }
}

function extractLintWarningsFromFrontmatter(
  rawWarnings: unknown,
): ReadOnlyWikiLintWarning[] {
  if (!Array.isArray(rawWarnings)) return [];
  const warnings: ReadOnlyWikiLintWarning[] = [];
  const seenIds = new Set<string>();

  for (let index = 0; index < rawWarnings.length; index += 1) {
    const raw = rawWarnings[index];
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const item = raw as Record<string, unknown>;
    const claim = sanitizeInlineText(item.claim, MAX_LINT_CLAIM_CHARS);
    const concern = sanitizeInlineText(item.concern, MAX_LINT_CONCERN_CHARS);
    if (!claim || !concern) continue;

    const severity =
      item.severity === "high" || item.severity === "medium"
        ? item.severity
        : undefined;
    if (!severity) continue;

    const parsedRef = normalizeSafeLintSourceRef(
      item.source_ref ?? item.sourceRef,
    );
    if (!parsedRef) continue;

    const explicitLine = item.source_line ?? item.sourceLine;
    const sourceLine =
      typeof explicitLine === "number" &&
      Number.isInteger(explicitLine) &&
      explicitLine >= 1 &&
      explicitLine <= 1_000_000
        ? explicitLine
        : parsedRef.sourceLine;

    const checkedBy =
      sanitizeInlineText(
        item.checked_by ?? item.checkedBy,
        MAX_LINT_CHECKED_BY_CHARS,
      ) || "unknown";

    const explicitId = sanitizeInlineText(item.id, 64);
    const id =
      explicitId ||
      `lint_${index}_${severity}_${parsedRef.sourceRef.slice(0, 24)}`;
    if (seenIds.has(id)) continue;
    seenIds.add(id);

    warnings.push({
      id,
      claim,
      concern,
      sourceRef: parsedRef.sourceRef,
      ...(sourceLine !== undefined ? { sourceLine } : {}),
      ...(parsedRef.sourceEndLine !== undefined
        ? { sourceEndLine: parsedRef.sourceEndLine }
        : {}),
      severity,
      checkedBy,
    });
  }

  return warnings
    .sort((left, right) => {
      if (left.severity === right.severity) return 0;
      return left.severity === "high" ? -1 : 1;
    })
    .slice(0, MAX_READ_ONLY_LINT_WARNINGS);
}

/**
 * Extracts validated `sources` and defensively capped (`<= 2`) `lintWarnings`
 * from YAML/JSON frontmatter (and optional `## Sources` section) without
 * crashing on malformed input or passing through unsafe URIs.
 */
export function extractReadOnlyKnowledgeMetadata(
  markdown: string,
): ReadOnlyKnowledgeMetadata {
  const lines = markdown.replace(/^\uFEFF/u, "").split(/\r?\n/u);
  const frontmatter = parseFrontmatterBlock(lines);
  const sources: Record<string, ReadOnlyKnowledgeSource> = {};

  const rawSources = frontmatter?.sources;
  if (Array.isArray(rawSources)) {
    for (const entry of rawSources) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const record = entry as Record<string, unknown>;
      addSourceEntry(
        sources,
        record.id,
        record.href ?? record.resource ?? record.path ?? record.url,
        record.label ?? record.title ?? record.name,
        record.line,
      );
    }
  } else if (rawSources && typeof rawSources === "object") {
    for (const [id, value] of Object.entries(
      rawSources as Record<string, unknown>,
    )) {
      if (typeof value === "string") {
        addSourceEntry(sources, id, value, id);
      } else if (value && typeof value === "object" && !Array.isArray(value)) {
        const record = value as Record<string, unknown>;
        addSourceEntry(
          sources,
          id,
          record.href ?? record.resource ?? record.path ?? record.url,
          record.label ?? record.title ?? record.name,
          record.line,
        );
      }
    }
  }

  extractSourcesFromSection(lines, sources);

  const lintWarnings = extractLintWarningsFromFrontmatter(
    frontmatter?.lint_warnings ?? frontmatter?.lintWarnings,
  );
  const rawResource = frontmatter?.resource;
  const normalizedResource =
    typeof rawResource === "string"
      ? normalizeSafeProvenanceHref(rawResource)?.href.split("#")[0]
      : undefined;
  const pageResource =
    normalizedResource && !isWikiCitationHref(normalizedResource)
      ? normalizedResource
      : undefined;

  return {
    sources,
    lintWarnings,
    ...(pageResource ? { pageResource } : {}),
  };
}

/** Shared by Markdown previews and the collaborative Wiki reading projection. */
export function isKnowledgeSourceHeading(title: string): boolean {
  return title.trim() === REPORT_SOURCES_SECTION;
}

let cachedEvidenceMarker: RegExp | undefined;

function getEvidenceMarker(): RegExp {
  cachedEvidenceMarker ??= new RegExp(
    String.raw`^\s*(?:[-*+]\s+)?${SESSION_ITEM_LABELS.evidence}: \[R\d+\](?:[\s,;]*\[R\d+\])*\s*$`,
    "u",
  );
  return cachedEvidenceMarker;
}

/** A rendered Evidence item that holds only citation labels. */
export function isKnowledgeEvidenceMarker(text: string): boolean {
  return getEvidenceMarker().test(text);
}

export function isKnowledgeChangeLogHeading(title: string): boolean {
  return title.trim() === ENTITY_SECTIONS.changeLog;
}

export function isKnowledgeBasicInfoHeading(title: string): boolean {
  return title.trim() === ENTITY_SECTIONS.basicInfo;
}

export function isKnowledgeProjectDirectionsHeading(title: string): boolean {
  return title.trim() === ENTITY_SECTIONS.projectDirections;
}

export function isKnowledgeOpenItemsHeading(title: string): boolean {
  return title.trim() === ENTITY_SECTIONS.openItems;
}

export function isKnowledgeClosedItemsHeading(title: string): boolean {
  return title.trim() === ENTITY_SECTIONS.closedItems;
}

const emptyHideableEntityHeadings = new Set<string>(
  ENTITY_EMPTY_HIDEABLE_SECTIONS,
);

export function isKnowledgeEmptyHideableHeading(title: string): boolean {
  return emptyHideableEntityHeadings.has(title.trim());
}

export function isKnowledgeEmptySectionText(text: string): boolean {
  return text.trim() === EMPTY_SECTION_TEXT;
}

/** Interaction History lists newest first and shows this many by default. */
export const KNOWLEDGE_HISTORY_VISIBLE_ENTRIES = 5;

export function isKnowledgeHistoryHeading(title: string): boolean {
  return title.trim() === ENTITY_SECTIONS.interactionHistory;
}

const citationLabelPart = String.raw`\s*R\d+(?:\s*(?:[-–—~,;，；、]|and|&)\s*R?\d+)*\s*`;
/**
 * Memory evidence that points at internal files rather than reader pages:
 * `[Daily 2026-10-13](memory://…)`, `[2026-08-25 Meeting](agent_<id>/…/x.md)`
 * and bare `[memory://timeline/daily/2026-09-09.md; memory://…]`.
 */
const memoryReference = String.raw`\[[^\]\n]*\]\((?:memory:\/\/|\.\.\/(?:daily|weekly)\/|agent_[0-9a-f]{32}\/)[^)\s]*\)|\[(?:memory|teamhub):\/\/[^\]\n]*\]`;
const memoryReferencePattern = new RegExp(memoryReference, "u");
/** A Room Session link, which readers never see, even leading a line. */
const roomReference = String.raw`\[[^\]\n]*\]\((?:[^)\s]*sessions\/(?:\d{4}-\d{2}-\d{2}\/)?room_[^)\s]*|teamhub:\/\/rooms\/[A-Za-z0-9_-]+\/messages(?:\/[A-Za-z0-9_-]+)?)\)`;
const roomReferencePattern = new RegExp(roomReference, "u");
const citationLabel = String.raw`(?:\\?\[${citationLabelPart}\\?\](?![(:])|[(（]${citationLabelPart}[)）]|${roomReference}|${memoryReference})`;
let cachedCitationPattern: RegExp | undefined;

function getCitationPattern(): RegExp {
  cachedCitationPattern ??= new RegExp(
    String.raw`([ \t\u3000]*)(${SESSION_ITEM_LABELS.evidence}: )?(${citationLabel}(?:\s*[,，、;；]?\s*${citationLabel})*)`,
    "gu",
  );
  return cachedCitationPattern;
}

/**
 * Text ranges of inline OpenWiki citation labels (`[R1]`, `[R1, R2]`,
 * `(R2)`, trailing `Evidence: [R1].`) and memory file references that
 * readers should not see. Removing
 * the ranges also removes the whitespace and punctuation that only belonged
 * to the citation.
 */
export function knowledgeCitationRanges(text: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  for (const match of text.matchAll(getCitationPattern())) {
    const [whole, lead = "", prefix = ""] = match;
    // A memory link standing alone is navigation; only one after prose cites.
    if (
      !text.slice(0, match.index).trim() &&
      memoryReferencePattern.test(whole) &&
      !roomReferencePattern.test(whole)
    )
      continue;
    let start = match.index;
    let end = start + whole.length;
    const rest = text.slice(end);
    if (prefix && /^\s*[\p{L}\p{N}]/u.test(rest)) {
      // "Evidence: [R1] confirms ..." keeps its prose; only the label goes.
      start += lead.length + prefix.length;
      end += /^[ \t\u3000]*/u.exec(rest)![0].length;
    } else if (prefix) {
      end += /^[.。;；]?/u.exec(rest)![0].length;
    }
    if (
      /[(（]/u.test(text[start - 1] ?? "") &&
      /[)）]/u.test(text[end] ?? "")
    ) {
      // "（[Meeting](…)）" leaves no empty brackets behind.
      end += 1;
      start -= 1;
      start -= /[ \t\u3000]*$/u.exec(text.slice(0, start))![0].length;
    }
    if (start === 0 && end < text.length) {
      // Do not leave the following text with leading whitespace.
      end += /^[ \t\u3000]*/u.exec(text.slice(end))![0].length;
    }
    ranges.push([start, end]);
  }
  return ranges;
}

/**
 * Ranges of Room Session links in a text block, given the link spans, widened
 * to the brackets, separators and whitespace that only belonged to them.
 */
export function roomSessionReferenceRanges(
  text: string,
  links: Array<[number, number]>,
): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  for (const link of links) {
    let [start, end] = link;
    const last = ranges.at(-1);
    if (last && /^[\s,，、;；]*$/u.test(text.slice(last[1], start))) {
      ranges.pop();
      start = last[0];
    }
    if (
      /[(（]/u.test(text[start - 1] ?? "") &&
      /[)）]/u.test(text[end] ?? "")
    ) {
      start -= 1;
      end += 1;
    }
    const before = /[\s]*[,，、;；]?[\s]*$/u.exec(text.slice(0, start))![0];
    if (before.length < start) start -= before.length;
    else {
      start = 0;
      end += /^[\s,，、;；]*/u.exec(text.slice(end))![0].length;
    }
    ranges.push([start, end]);
  }
  return ranges;
}

export function stripKnowledgeCitations(text: string): string {
  let result = "";
  let cursor = 0;
  for (const [start, end] of knowledgeCitationRanges(text)) {
    result += text.slice(cursor, start);
    cursor = end;
  }
  return result + text.slice(cursor);
}

/**
 * Removes machine-only Markdown metadata for human-facing knowledge previews.
 *
 * This is a presentation transform only. The stored/downloaded Markdown is
 * never changed, and the default renderer keeps the original content intact.
 */
export function prepareReadOnlyMarkdown(
  markdown: string,
  presentation: ReadOnlyMarkdownPresentation = "default",
  documentTitle?: string,
  hiddenSectionTitles: readonly string[] = [],
  options?: PrepareReadOnlyMarkdownOptions,
): string {
  if (presentation !== "knowledge") return markdown;

  const enableProvenanceChips = options?.provenanceChips === true;
  const sources = enableProvenanceChips
    ? extractReadOnlyKnowledgeMetadata(markdown).sources
    : undefined;

  let lines = markdown.replace(/^\uFEFF/u, "").split(/\r?\n/u);
  lines = stripFrontmatter(lines);
  lines = stripKnowledgeSections(lines, hiddenSectionTitles);
  lines = stripEmptyEntitySections(lines);
  lines = reverseAppendedItemSections(lines);
  lines = stripMainTopicTimes(lines);
  lines = stripDuplicateTitle(lines, documentTitle);
  lines = normalizeDirectoryLinks(lines);
  lines = stripRoomSessionReferences(lines);
  if (enableProvenanceChips && sources) {
    lines = convertProvenanceAnchors(lines, sources);
  }
  lines = stripCitationLabels(lines);

  return lines
    .join("\n")
    .replace(/\n{3,}/gu, "\n\n")
    .trim();
}

const explicitProvenanceAnchorPattern = /([ \t\u3000]*)\^\[([^\]\r\n]+)\]/gu;
const bracketCitationGroupPattern =
  /\\?\[(\s*R\d+(?:\s*(?:[,;，；、]|and|&)\s*R\d+)*\s*)\\?\](?![(:])/gu;

function convertProvenanceAnchorsInText(
  text: string,
  sources: Readonly<Record<string, ReadOnlyKnowledgeSource>>,
): string {
  let updated = text.replace(
    explicitProvenanceAnchorPattern,
    (_whole, lead: string, rawTarget: string) => {
      const trimmedTarget = rawTarget.trim();
      const safeHref = resolveProvenanceTargetHref(trimmedTarget, sources);
      if (!safeHref) return "";
      const label = trimmedTarget.startsWith("#")
        ? trimmedTarget.slice(1)
        : trimmedTarget;
      return `${lead}[${label}](${safeHref})`;
    },
  );

  if (Object.keys(sources).length > 0) {
    updated = updated.replace(
      bracketCitationGroupPattern,
      (whole, inner: string) => {
        const ids = [...inner.matchAll(/R\d+/gu)].map((match) => match[0]);
        const links: string[] = [];
        for (const id of ids) {
          const href = resolveProvenanceTargetHref(id, sources);
          if (href) {
            links.push(`[${id}](${href})`);
          }
        }
        return links.length > 0 ? links.join(" ") : whole;
      },
    );
  }

  return updated;
}

function convertProvenanceAnchors(
  lines: string[],
  sources: Readonly<Record<string, ReadOnlyKnowledgeSource>>,
): string[] {
  let fence: string | undefined;
  return lines.map((line) => {
    const marker = /^\s{0,3}(`{3,}|~{3,})/u.exec(line)?.[1];
    if (fence || marker) {
      if (!fence) fence = marker;
      else if (marker && marker[0] === fence[0] && line.trim() === marker)
        fence = undefined;
      return line;
    }
    const indent = /^\s*(?:(?:[-+*]|\d+[.)])\s+)?/u.exec(line)![0];
    return (
      indent +
      line
        .slice(indent.length)
        .split(/(`[^`]*`)/u)
        .map((part, index) =>
          index % 2 === 1
            ? part
            : convertProvenanceAnchorsInText(part, sources),
        )
        .join("")
    );
  });
}

/** A Wiki page for one Room conversation, hidden from readers like the graph
 * hides it; meeting and recording Sessions (`capture_session_…`) stay. */
const roomSessionTarget =
  /(?:(?:^|\/)sessions\/(?:\d{4}-\d{2}-\d{2}\/)?room_[A-Za-z0-9_-]+(?:\.md)?(?:#[^)\s]*)?|^teamhub:\/\/rooms\/[A-Za-z0-9_-]+\/messages(?:\/[A-Za-z0-9_-]+)?)$/u;
export function isRoomSessionLink(href: string): boolean {
  return roomSessionTarget.test(href.trim());
}
const leadingListLink = /^(\s*)(?:[-+*]|\d+[.)])\s+\[[^\]\n]+\]\(([^)\s]+)\)/u;

/**
 * The generator lists Room Sessions and appends a related entry on every
 * update. Readers see neither: list items that open a Room Session go (a
 * Room Session link in prose goes with the citations), a list keeps the first
 * item for each linked page, and a heading left with nothing under it goes.
 */
function stripRoomSessionReferences(lines: string[]): string[] {
  const kept: string[] = [];
  const emptied = new Set<number>();
  let heading = -1;
  let fence: string | undefined;
  let listTargets = new Set<string>();
  for (const line of lines) {
    const marker = /^\s{0,3}(`{3,}|~{3,})/u.exec(line)?.[1];
    if (fence || marker) {
      if (!fence) fence = marker;
      else if (marker && marker[0] === fence[0] && line.trim() === marker)
        fence = undefined;
      kept.push(line);
      continue;
    }
    if (/^\s{0,3}#{1,6}\s/u.test(line)) heading = kept.length;
    const item = leadingListLink.exec(line);
    if (!item) {
      // A blank line or prose ends the list whose repeats are tracked.
      if (!/^\s*(?:[-+*]|\d+[.)])\s/u.test(line)) listTargets = new Set();
      kept.push(line);
      continue;
    }
    const target = item[2]!.replace(/#.*$/u, "");
    // Nested items belong to the item above; only top-level repeats go.
    if (
      roomSessionTarget.test(target) ||
      (!item[1] && listTargets.has(target))
    ) {
      emptied.add(heading);
      continue;
    }
    if (!item[1]) listTargets.add(target);
    kept.push(line);
  }
  return stripEmptiedHeadings(kept, emptied);
}

/** Drops a heading whose items were all removed above; authored empty
 * sections stay as written. */
function stripEmptiedHeadings(lines: string[], emptied: Set<number>): string[] {
  const result: string[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    const heading = emptied.has(index)
      ? /^\s{0,3}(#{1,6})\s/u.exec(lines[index]!)
      : null;
    if (heading) {
      let next = index + 1;
      while (next < lines.length && lines[next]!.trim() === "") next += 1;
      const following = /^\s{0,3}(#{1,6})\s/u.exec(lines[next] ?? "");
      // Nothing before the next sibling or parent heading, or the end.
      if (
        next >= lines.length ||
        (following && following[1]!.length <= heading[1]!.length)
      )
        continue;
    }
    result.push(lines[index]!);
  }
  return result;
}

function stripDuplicateTitle(lines: string[], title?: string): string[] {
  const normalizedTitle = title?.trim().toLowerCase();
  if (!normalizedTitle) return lines;

  const index = lines.findIndex((line) => line.trim() !== "");
  const heading = /^\s{0,3}#\s+(.+?)\s*#*\s*$/u.exec(lines[index] ?? "");

  if (heading?.[1]?.trim().toLowerCase() !== normalizedTitle) return lines;
  return [...lines.slice(0, index), ...lines.slice(index + 1)];
}

function normalizeDirectoryLinks(lines: string[]): string[] {
  let fence: string | undefined;
  return lines.map((line) => {
    const marker = /^\s{0,3}(`{3,}|~{3,})/u.exec(line)?.[1];
    if (fence) {
      if (
        marker &&
        marker[0] === fence[0] &&
        marker.length >= fence.length &&
        line.trim() === marker
      ) {
        fence = undefined;
      }
      return line;
    }
    if (marker) {
      fence = marker;
      return line;
    }
    // Generated directories sometimes quote an entire anchor link as code.
    // Only unwrap that list-prefix shape; leave actual code/examples intact.
    return line.replace(
      /^(\s{0,3}(?:[-+*]|\d+[.)])\s+)`(\[[^\]`\n]+\]\(#[^\s()`]+\))`(?=\s*:)/u,
      "$1$2",
    );
  });
}

function stripCitationLabels(lines: string[]): string[] {
  let fence: string | undefined;
  return lines.map((line) => {
    const marker = /^\s{0,3}(`{3,}|~{3,})/u.exec(line)?.[1];
    if (fence || marker) {
      if (!fence) fence = marker;
      else if (marker && marker[0] === fence[0] && line.trim() === marker)
        fence = undefined;
      return line;
    }
    // Inline code keeps its literal text; only prose segments lose labels.
    const indent = /^\s*(?:(?:[-+*]|\d+[.)])\s+)?/u.exec(line)![0];
    return (
      indent +
      line
        .slice(indent.length)
        .split(/(`[^`]*`)/u)
        .map((part, index) =>
          index % 2 === 1 ? part : stripKnowledgeCitations(part),
        )
        .join("")
    );
  });
}

function stripFrontmatter(lines: string[]): string[] {
  const firstContentLine = lines.findIndex((line) => line.trim() !== "");
  if (firstContentLine < 0 || lines[firstContentLine]?.trim() !== "---") {
    return lines;
  }

  for (let index = firstContentLine + 1; index < lines.length; index += 1) {
    if (/^(?:---|\.\.\.)\s*$/u.test(lines[index]?.trim() ?? "")) {
      return [...lines.slice(0, firstContentLine), ...lines.slice(index + 1)];
    }
  }

  return lines;
}

function stripKnowledgeSections(
  lines: string[],
  hiddenSectionTitles: readonly string[],
): string[] {
  const result: string[] = [];
  const hiddenTitles = new Set(hiddenSectionTitles.map(normalizeHeadingTitle));
  let hiddenHeadingLevel: number | null = null;
  let fence: string | undefined;

  for (const line of lines) {
    const marker = /^\s{0,3}(`{3,}|~{3,})/u.exec(line)?.[1];
    if (fence || marker) {
      if (!fence) {
        fence = marker;
      } else if (
        marker &&
        marker[0] === fence[0] &&
        marker.length >= fence.length &&
        line.trim() === marker
      ) {
        fence = undefined;
      }
      if (hiddenHeadingLevel === null) result.push(line);
      continue;
    }

    const heading = /^(\s{0,3})(#{1,6})\s+(.+?)\s*#*\s*$/u.exec(line);
    if (heading) {
      const level = (heading[2] ?? "").length;
      const title = heading[3] ?? "";

      if (hiddenHeadingLevel !== null && level <= hiddenHeadingLevel) {
        hiddenHeadingLevel = null;
      }

      if (
        hiddenHeadingLevel === null &&
        (isKnowledgeSourceHeading(title) ||
          (level >= 2 && isKnowledgeChangeLogHeading(title)) ||
          hiddenTitles.has(normalizeHeadingTitle(title)))
      ) {
        hiddenHeadingLevel = level;
        continue;
      }
    }

    if (
      hiddenHeadingLevel === null &&
      !/^\s{0,3}(?:#{1,6}\s+)?generated\s*:/iu.test(line) &&
      !isKnowledgeEvidenceMarker(line)
    )
      result.push(line);
  }

  return result;
}

/**
 * Drops empty entity sections whose only body is the generator's placeholder
 * (`None observed.`). Record sections such as Meeting `Pattern` stay intact.
 */
function stripEmptyEntitySections(lines: string[]): string[] {
  const result: string[] = [];
  let fence: string | undefined;

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    const marker = /^\s{0,3}(`{3,}|~{3,})/u.exec(line)?.[1];
    if (fence || marker) {
      if (!fence) fence = marker;
      else if (
        marker &&
        marker[0] === fence[0] &&
        marker.length >= fence.length &&
        line.trim() === marker
      ) {
        fence = undefined;
      }
      result.push(line);
      continue;
    }

    const heading = /^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/u.exec(line);
    if (
      heading &&
      heading[1]!.length >= 2 &&
      isKnowledgeEmptyHideableHeading(heading[2] ?? "")
    ) {
      const level = heading[1]!.length;
      let next = index + 1;
      const bodyLines: string[] = [];
      let innerFence: string | undefined;
      for (; next < lines.length; next += 1) {
        const candidate = lines[next]!;
        const innerMarker = /^\s{0,3}(`{3,}|~{3,})/u.exec(candidate)?.[1];
        if (innerFence || innerMarker) {
          if (!innerFence) innerFence = innerMarker;
          else if (
            innerMarker &&
            innerMarker[0] === innerFence[0] &&
            innerMarker.length >= innerFence.length &&
            candidate.trim() === innerMarker
          ) {
            innerFence = undefined;
          }
          bodyLines.push(candidate.trim());
          continue;
        }
        const nextHeading = /^\s{0,3}(#{1,6})\s/u.exec(candidate);
        if (nextHeading && nextHeading[1]!.length <= level) break;
        const trimmed = candidate.trim();
        if (trimmed) bodyLines.push(trimmed);
      }
      if (
        bodyLines.length === 1 &&
        isKnowledgeEmptySectionText(stripKnowledgeCitations(bodyLines[0]!))
      ) {
        index = next - 1;
        continue;
      }
    }

    result.push(line);
  }

  return result;
}

const leadingIsoDate = /^\s*(?:[-+*]|\d+[.)])\s+(\d{4}-\d{2}(?:-\d{2})?)/u;

/**
 * The generator appends new `Open Items` and `Closed Items` entries to the
 * bottom, while readers expect newest entries first (matching Interaction
 * History). Reverses top-level list items in those sections unless their
 * leading dates are already strictly newest-first.
 */
function reverseAppendedItemSections(lines: string[]): string[] {
  const result: string[] = [];
  let fence: string | undefined;

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    const marker = /^\s{0,3}(`{3,}|~{3,})/u.exec(line)?.[1];
    if (fence || marker) {
      if (!fence) fence = marker;
      else if (
        marker &&
        marker[0] === fence[0] &&
        marker.length >= fence.length &&
        line.trim() === marker
      ) {
        fence = undefined;
      }
      result.push(line);
      continue;
    }

    const heading = /^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/u.exec(line);
    if (
      heading &&
      heading[1]!.length >= 2 &&
      (isKnowledgeOpenItemsHeading(heading[2] ?? "") ||
        isKnowledgeClosedItemsHeading(heading[2] ?? ""))
    ) {
      const level = heading[1]!.length;
      result.push(line);
      let next = index + 1;
      const body: string[] = [];
      let innerFence: string | undefined;
      for (; next < lines.length; next += 1) {
        const candidate = lines[next]!;
        const innerMarker = /^\s{0,3}(`{3,}|~{3,})/u.exec(candidate)?.[1];
        if (innerFence || innerMarker) {
          if (!innerFence) innerFence = innerMarker;
          else if (
            innerMarker &&
            innerMarker[0] === innerFence[0] &&
            innerMarker.length >= innerFence.length &&
            candidate.trim() === innerMarker
          ) {
            innerFence = undefined;
          }
          body.push(candidate);
          continue;
        }
        const nextHeading = /^\s{0,3}(#{1,6})\s/u.exec(candidate);
        if (nextHeading && nextHeading[1]!.length <= level) break;
        body.push(candidate);
      }
      result.push(...reverseTopLevelListItems(body));
      index = next - 1;
      continue;
    }

    result.push(line);
  }

  return result;
}

function reverseTopLevelListItems(lines: string[]): string[] {
  const leadingBlanks: string[] = [];
  const trailingBlanks: string[] = [];
  let start = 0;
  let end = lines.length;
  while (start < end && lines[start]!.trim() === "") {
    leadingBlanks.push(lines[start]!);
    start += 1;
  }
  while (end > start && lines[end - 1]!.trim() === "") {
    trailingBlanks.unshift(lines[end - 1]!);
    end -= 1;
  }

  const items: string[][] = [];
  for (let index = start; index < end; index += 1) {
    const line = lines[index]!;
    if (/^(?:[-+*]|\d+[.)])\s+/u.test(line)) {
      items.push([line]);
    } else if (items.length > 0 && (line.trim() === "" || /^\s+/u.test(line))) {
      items.at(-1)!.push(line);
    } else {
      // Non-list prose present: keep original order untouched.
      return lines;
    }
  }
  if (items.length <= 1) return lines;

  const firstDate = leadingIsoDate.exec(items[0]![0]!)?.[1];
  const lastDate = leadingIsoDate.exec(items.at(-1)![0]!)?.[1];
  if (firstDate && lastDate && firstDate > lastDate) {
    return lines;
  }

  return [...leadingBlanks, ...items.reverse().flat(), ...trailingBlanks];
}

const mainTopicTime =
  /\s*[[(（【]\s*\d{1,2}:\d{2}(?::\d{2})?(?:\s*[-–—~～]\s*\d{1,2}:\d{2}(?::\d{2})?)?\s*[\])）】]\s*$/u;

/**
 * Meeting notes give each Main Topic heading a representative time range;
 * readers see the topic only. Text and other sections keep their times.
 */
function stripMainTopicTimes(lines: string[]): string[] {
  let mainTopicsLevel: number | null = null;
  let fence: string | undefined;
  return lines.map((line) => {
    const marker = /^\s{0,3}(`{3,}|~{3,})/u.exec(line)?.[1];
    if (fence || marker) {
      if (!fence) fence = marker;
      else if (marker && marker[0] === fence[0] && line.trim() === marker)
        fence = undefined;
      return line;
    }
    const heading = /^(\s{0,3}#{1,6})\s+(.+?)\s*#*\s*$/u.exec(line);
    if (!heading) return line;
    const level = (heading[1] ?? "").trim().length;
    const title = heading[2] ?? "";
    if (mainTopicsLevel !== null && level <= mainTopicsLevel)
      mainTopicsLevel = null;
    if (mainTopicsLevel === null) {
      if (title.trim() === LEGACY_SESSION_SECTIONS.mainTopics)
        mainTopicsLevel = level;
      return line;
    }
    const topic = title.replace(mainTopicTime, "").trim();
    return topic ? `${heading[1]} ${topic}` : line;
  });
}

function normalizeHeadingTitle(title: string): string {
  return title
    .replace(/[*_`]/gu, "")
    .trim()
    .replace(/[:：]\s*$/u, "")
    .trim()
    .toLowerCase();
}
