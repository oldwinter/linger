export type FrontmatterPropertyType = "text" | "list" | "date" | "boolean";

export type FrontmatterComplexReason =
  | "nested-object"
  | "multiline-block"
  | "complex-list"
  | "unsupported-syntax";

export interface FrontmatterTriviaEntry {
  readonly kind: "trivia";
  readonly id: string;
  readonly rawLines: readonly string[];
}

export interface FrontmatterPropertyEntry {
  readonly kind: "property";
  readonly id: string;
  readonly key: string;
  readonly valueType: FrontmatterPropertyType;
  readonly value: string | readonly string[] | boolean;
  readonly rawLines: readonly string[];
  readonly trailingComment: string;
  readonly listStyle?: "block" | "inline";
  readonly blockIndent?: string;
  readonly dirty: boolean;
}

export interface FrontmatterComplexEntry {
  readonly kind: "complex";
  readonly id: string;
  readonly key: string;
  readonly summary: string;
  readonly rawLines: readonly string[];
  readonly reason: FrontmatterComplexReason;
}

export type FrontmatterEntry =
  | FrontmatterTriviaEntry
  | FrontmatterPropertyEntry
  | FrontmatterComplexEntry;

export type FrontmatterStatus =
  | "none"
  | "editable"
  | "partial-complex"
  | "malformed";

export interface ParsedFrontmatterDocument {
  readonly status: FrontmatterStatus;
  readonly hasBom: boolean;
  readonly lineEnding: "\n" | "\r\n";
  readonly openDelimiter: string;
  readonly closeDelimiter: string;
  readonly trailingBodySeparator: string;
  readonly rawFrontmatterBlock: string;
  readonly entries: readonly FrontmatterEntry[];
  readonly body: string;
  readonly malformedReason?: string;
}

const KNOWN_LIST_KEYS = new Set(["tags", "aliases", "cssclasses", "keywords"]);
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/u;
const TOP_KEY_RE = /^([^:\s#][^:]*?):(?:([ \t]+)(.*))?$/u;
const BLOCK_SCALAR_RE = /^[|>](?:[+-]|\d+[+-]?|[+-]\d+)?(?:\s+#.*)?$/u;
const YAML_RESERVED_LITERAL_RE =
  /^(?:true|false|yes|no|on|off|null|~|[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?|0x[0-9a-fA-F]+|0o[0-7]+|\.inf|-\.inf|\.nan)$/iu;
const YAML_LEADING_SPECIAL_RE = /^[-?:,[\]{}#&*!|>'"%@`]/u;

/**
 * Validates that an ISO YYYY-MM-DD string represents an actual calendar date.
 */
export function isValidIsoDate(value: string): boolean {
  const match = ISO_DATE_RE.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

/**
 * Validates a property key name for editing/adding in the Properties table.
 */
export function isValidPropertyKey(key: string): boolean {
  const trimmed = key.trim();
  if (!trimmed || trimmed.length > 120) return false;
  if (/[\r\n\t:]/u.test(trimmed)) return false;
  if (trimmed.startsWith("#") || trimmed.startsWith("-")) return false;
  if (/^[[\]{}"'&*!|>%@`]/u.test(trimmed)) return false;
  return true;
}

function detectLineEnding(source: string): "\n" | "\r\n" {
  const crlf = source.indexOf("\r\n");
  if (crlf === -1) return "\n";
  const lf = source.indexOf("\n");
  return lf === crlf + 1 ? "\r\n" : "\n";
}

function splitTrailingComment(raw: string): {
  readonly valuePart: string;
  readonly trailingComment: string;
} {
  let quote: '"' | "'" | null = null;
  let bracketDepth = 0;
  let braceDepth = 0;

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (quote === '"') {
      if (ch === "\\") {
        i += 1;
        continue;
      }
      if (ch === '"') quote = null;
      continue;
    }
    if (quote === "'") {
      if (ch === "'") {
        if (raw[i + 1] === "'") {
          i += 1;
          continue;
        }
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "[") {
      bracketDepth += 1;
    } else if (ch === "]") {
      bracketDepth = Math.max(0, bracketDepth - 1);
    } else if (ch === "{") {
      braceDepth += 1;
    } else if (ch === "}") {
      braceDepth = Math.max(0, braceDepth - 1);
    } else if (
      ch === "#" &&
      bracketDepth === 0 &&
      braceDepth === 0 &&
      i > 0 &&
      /[ \t]/u.test(raw[i - 1]!)
    ) {
      let wsStart = i - 1;
      while (wsStart > 0 && /[ \t]/u.test(raw[wsStart - 1]!)) {
        wsStart -= 1;
      }
      return {
        valuePart: raw.slice(0, wsStart),
        trailingComment: raw.slice(wsStart),
      };
    }
  }
  return { valuePart: raw.trimEnd(), trailingComment: "" };
}

function parseQuotedScalar(raw: string): {
  readonly ok: boolean;
  readonly value: string;
  readonly quoted: boolean;
} {
  const trimmed = raw.trim();
  if (trimmed.startsWith('"')) {
    if (trimmed.length < 2 || !trimmed.endsWith('"')) {
      return { ok: false, value: "", quoted: true };
    }
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (typeof parsed === "string") {
        return { ok: true, value: parsed, quoted: true };
      }
      return { ok: false, value: "", quoted: true };
    } catch {
      return { ok: false, value: "", quoted: true };
    }
  }
  if (trimmed.startsWith("'")) {
    if (trimmed.length < 2 || !trimmed.endsWith("'")) {
      return { ok: false, value: "", quoted: true };
    }
    const inner = trimmed.slice(1, -1);
    // Reject unescaped stray single quotes inside single-quoted YAML string.
    let i = 0;
    let out = "";
    while (i < inner.length) {
      if (inner[i] === "'") {
        if (inner[i + 1] === "'") {
          out += "'";
          i += 2;
          continue;
        }
        return { ok: false, value: "", quoted: true };
      }
      out += inner[i]!;
      i += 1;
    }
    return { ok: true, value: out, quoted: true };
  }
  return { ok: true, value: trimmed, quoted: false };
}

function parseFlowList(
  raw: string,
):
  | { readonly kind: "list"; readonly items: readonly string[] }
  | { readonly kind: "complex" }
  | { readonly kind: "malformed" } {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) {
    return { kind: "malformed" };
  }
  const inner = trimmed.slice(1, -1);
  if (!inner.trim()) {
    return { kind: "list", items: [] };
  }

  const items: string[] = [];
  let token = "";
  let quote: '"' | "'" | null = null;
  let i = 0;

  while (i < inner.length) {
    const ch = inner[i]!;
    if (quote === '"') {
      token += ch;
      if (ch === "\\") {
        if (i + 1 >= inner.length) return { kind: "malformed" };
        token += inner[i + 1]!;
        i += 2;
        continue;
      }
      if (ch === '"') quote = null;
      i += 1;
      continue;
    }
    if (quote === "'") {
      token += ch;
      if (ch === "'") {
        if (inner[i + 1] === "'") {
          token += "'";
          i += 2;
          continue;
        }
        quote = null;
      }
      i += 1;
      continue;
    }
    if (ch === "[" || ch === "{") {
      return { kind: "complex" };
    }
    if (ch === "]" || ch === "}") {
      return { kind: "malformed" };
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      token += ch;
      i += 1;
      continue;
    }
    if (ch === ",") {
      const piece = token.trim();
      if (piece.length > 0) {
        const parsed = parseQuotedScalar(piece);
        if (!parsed.ok) return { kind: "malformed" };
        items.push(parsed.value);
      }
      token = "";
      i += 1;
      continue;
    }
    token += ch;
    i += 1;
  }

  if (quote !== null) return { kind: "malformed" };
  const last = token.trim();
  if (last.length > 0) {
    const parsed = parseQuotedScalar(last);
    if (!parsed.ok) return { kind: "malformed" };
    items.push(parsed.value);
  }
  return { kind: "list", items };
}

function looksLikeNestedMappingLine(text: string): boolean {
  return /^[^:\s#][^:]*:(?:\s|$)/u.test(text);
}

function summarizeComplexLines(lines: readonly string[]): string {
  const nonEmpty = lines
    .slice(1)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("#"));
  if (nonEmpty.length === 0) {
    const first = lines[0]?.trim() ?? "";
    const colonIdx = first.indexOf(":");
    const tail = colonIdx >= 0 ? first.slice(colonIdx + 1).trim() : first;
    return tail.length > 64 ? `${tail.slice(0, 64)}\u2026` : tail;
  }
  const preview = nonEmpty.slice(0, 2).join(" \u00b7 ");
  return preview.length > 72 ? `${preview.slice(0, 72)}\u2026` : preview;
}

/**
 * Parses a local Markdown document into an editable, lossless Front-matter
 * representation and body while preserving unknown fields, key order, comments,
 * line endings, and complex/malformed YAML without destructive rewriting.
 */
export function parseFrontmatterDocument(
  markdown: string,
): ParsedFrontmatterDocument {
  const hasBom = markdown.startsWith("\uFEFF");
  const normalizedInput = hasBom ? markdown.slice(1) : markdown;
  const lineEnding = detectLineEnding(normalizedInput);
  const rawLines = normalizedInput.split(/\r?\n/u);

  const firstLine = rawLines[0] ?? "";
  if (!/^---[ \t]*$/u.test(firstLine)) {
    return {
      status: "none",
      hasBom,
      lineEnding,
      openDelimiter: "---",
      closeDelimiter: "---",
      trailingBodySeparator: "",
      rawFrontmatterBlock: "",
      entries: [],
      body: normalizedInput,
    };
  }

  let closeIndex = -1;
  for (let i = 1; i < rawLines.length; i += 1) {
    if (/^(?:---|\.\.\.)[ \t]*$/u.test(rawLines[i] ?? "")) {
      closeIndex = i;
      break;
    }
  }

  if (closeIndex === -1) {
    return {
      status: "malformed",
      hasBom,
      lineEnding,
      openDelimiter: firstLine,
      closeDelimiter: "---",
      trailingBodySeparator: "",
      rawFrontmatterBlock: normalizedInput,
      entries: [],
      body: "",
      malformedReason: "unclosed-frontmatter",
    };
  }

  const closeDelimiter = rawLines[closeIndex]!;
  const fmLines = rawLines.slice(1, closeIndex);
  const bodyLines = rawLines.slice(closeIndex + 1);
  const rawFrontmatterBlock = rawLines
    .slice(0, closeIndex + 1)
    .join(lineEnding);

  let trailingBodySeparator = "";
  let body = "";
  if (bodyLines.length > 0) {
    trailingBodySeparator = lineEnding;
    body = bodyLines.join(lineEnding);
  }

  const trimmedFm = fmLines.join("\n").trim();
  if (trimmedFm.startsWith("{") || trimmedFm.startsWith("[")) {
    return {
      status: "malformed",
      hasBom,
      lineEnding,
      openDelimiter: firstLine,
      closeDelimiter,
      trailingBodySeparator,
      rawFrontmatterBlock,
      entries: [],
      body,
      malformedReason: "non-yaml-block",
    };
  }

  const entries: FrontmatterEntry[] = [];
  let hasComplex = false;
  let index = 0;
  let entryCounter = 0;

  const makeId = (prefix: string) => `${prefix}-${entryCounter++}`;

  while (index < fmLines.length) {
    const line = fmLines[index]!;
    if (line.trim() === "" || line.trimStart().startsWith("#")) {
      const triviaStart = index;
      while (
        index < fmLines.length &&
        (fmLines[index]!.trim() === "" ||
          fmLines[index]!.trimStart().startsWith("#"))
      ) {
        index += 1;
      }
      entries.push({
        kind: "trivia",
        id: makeId("trivia"),
        rawLines: fmLines.slice(triviaStart, index),
      });
      continue;
    }

    // Unexpected indented or list line at top level -> malformed YAML.
    if (/^[ \t]/u.test(line) || /^-(?:\s|$)/u.test(line)) {
      return {
        status: "malformed",
        hasBom,
        lineEnding,
        openDelimiter: firstLine,
        closeDelimiter,
        trailingBodySeparator,
        rawFrontmatterBlock,
        entries: [],
        body,
        malformedReason: "invalid-top-level-line",
      };
    }

    const topMatch = TOP_KEY_RE.exec(line);
    if (!topMatch) {
      return {
        status: "malformed",
        hasBom,
        lineEnding,
        openDelimiter: firstLine,
        closeDelimiter,
        trailingBodySeparator,
        rawFrontmatterBlock,
        entries: [],
        body,
        malformedReason: "invalid-mapping-line",
      };
    }

    const key = topMatch[1]!.trim();
    const rawValueAfterColon = topMatch[3] ?? "";
    const { valuePart, trailingComment } =
      splitTrailingComment(rawValueAfterColon);
    const trimmedValue = valuePart.trim();

    // Collect any continuation block lines belonging to this key (indented
    // lines, or 0-indent Obsidian sequence items `- ...` when value is empty).
    const startIndex = index;
    index += 1;
    const childLines: string[] = [];
    while (index < fmLines.length) {
      const next = fmLines[index]!;
      if (next.trim() === "") {
        // Look ahead to see if another indented/list line belongs to this block.
        let lookahead = index + 1;
        while (
          lookahead < fmLines.length &&
          fmLines[lookahead]!.trim() === ""
        ) {
          lookahead += 1;
        }
        const resume = fmLines[lookahead];
        const resumesBlock =
          resume !== undefined &&
          (/^[ \t]/u.test(resume) ||
            (trimmedValue === "" && /^-(?:\s|$)/u.test(resume)));
        if (!resumesBlock) break;
        childLines.push(next);
        index += 1;
        continue;
      }
      if (/^[ \t]/u.test(next)) {
        childLines.push(next);
        index += 1;
        continue;
      }
      if (trimmedValue === "" && /^-(?:\s|$)/u.test(next)) {
        childLines.push(next);
        index += 1;
        continue;
      }
      break;
    }

    const entryRawLines = fmLines.slice(startIndex, index);

    // Reject tab-indented YAML continuation blocks as malformed.
    if (childLines.some((child) => child.startsWith("\t"))) {
      return {
        status: "malformed",
        hasBom,
        lineEnding,
        openDelimiter: firstLine,
        closeDelimiter,
        trailingBodySeparator,
        rawFrontmatterBlock,
        entries: [],
        body,
        malformedReason: "tab-indentation",
      };
    }

    // YAML merge keys / anchors / aliases / explicit tags -> safe complex row.
    if (key === "<<" || /^(?:&|\*|!)/u.test(trimmedValue)) {
      hasComplex = true;
      entries.push({
        kind: "complex",
        id: makeId("complex"),
        key,
        summary: summarizeComplexLines(entryRawLines),
        rawLines: entryRawLines,
        reason: "unsupported-syntax",
      });
      continue;
    }

    // Multiline block scalars (`|`, `>`, `|-`, `>-`).
    if (BLOCK_SCALAR_RE.test(trimmedValue)) {
      hasComplex = true;
      entries.push({
        kind: "complex",
        id: makeId("complex"),
        key,
        summary: summarizeComplexLines(entryRawLines),
        rawLines: entryRawLines,
        reason: "multiline-block",
      });
      continue;
    }

    // Inline flow object `{ ... }`.
    if (trimmedValue.startsWith("{")) {
      if (!trimmedValue.endsWith("}")) {
        return {
          status: "malformed",
          hasBom,
          lineEnding,
          openDelimiter: firstLine,
          closeDelimiter,
          trailingBodySeparator,
          rawFrontmatterBlock,
          entries: [],
          body,
          malformedReason: "unclosed-flow-object",
        };
      }
      hasComplex = true;
      entries.push({
        kind: "complex",
        id: makeId("complex"),
        key,
        summary: summarizeComplexLines(entryRawLines),
        rawLines: entryRawLines,
        reason: "nested-object",
      });
      continue;
    }

    // Inline flow list `[a, b, c]`.
    if (trimmedValue.startsWith("[")) {
      const flow = parseFlowList(trimmedValue);
      if (flow.kind === "malformed") {
        return {
          status: "malformed",
          hasBom,
          lineEnding,
          openDelimiter: firstLine,
          closeDelimiter,
          trailingBodySeparator,
          rawFrontmatterBlock,
          entries: [],
          body,
          malformedReason: "malformed-flow-list",
        };
      }
      if (flow.kind === "complex") {
        hasComplex = true;
        entries.push({
          kind: "complex",
          id: makeId("complex"),
          key,
          summary: summarizeComplexLines(entryRawLines),
          rawLines: entryRawLines,
          reason: "complex-list",
        });
        continue;
      }
      entries.push({
        kind: "property",
        id: makeId("prop"),
        key,
        valueType: "list",
        value: flow.items,
        rawLines: entryRawLines,
        trailingComment,
        listStyle: "inline",
        dirty: false,
      });
      continue;
    }

    // Block value (`key:` with indented or 0-indent child lines).
    if (trimmedValue === "" && childLines.length > 0) {
      const meaningfulChildren = childLines.filter(
        (child) => child.trim() !== "" && !child.trimStart().startsWith("#"),
      );
      if (meaningfulChildren.length === 0) {
        entries.push({
          kind: "property",
          id: makeId("prop"),
          key,
          valueType: KNOWN_LIST_KEYS.has(key.toLowerCase()) ? "list" : "text",
          value: KNOWN_LIST_KEYS.has(key.toLowerCase()) ? [] : "",
          rawLines: entryRawLines,
          trailingComment,
          ...(KNOWN_LIST_KEYS.has(key.toLowerCase())
            ? { listStyle: "block" as const, blockIndent: "  " }
            : {}),
          dirty: false,
        });
        continue;
      }

      const firstIndentMatch = /^([ ]*)/u.exec(meaningfulChildren[0]!);
      const baseIndent = firstIndentMatch ? firstIndentMatch[1]! : "";
      const allSimpleSequenceItems = meaningfulChildren.every((child) => {
        if (!child.startsWith(baseIndent)) return false;
        const rest = child.slice(baseIndent.length);
        return /^-(?:[ \t]+.*)?$/u.test(rest);
      });

      if (!allSimpleSequenceItems) {
        hasComplex = true;
        entries.push({
          kind: "complex",
          id: makeId("complex"),
          key,
          summary: summarizeComplexLines(entryRawLines),
          rawLines: entryRawLines,
          reason: "nested-object",
        });
        continue;
      }

      const parsedItems: string[] = [];
      let complexList = false;
      let malformedList = false;

      for (const child of meaningfulChildren) {
        const rest = child.slice(baseIndent.length);
        const rawItem = rest.length > 1 ? rest.slice(1).trim() : "";
        const { valuePart: itemValPart } = splitTrailingComment(rawItem);
        const itemTrimmed = itemValPart.trim();
        if (
          itemTrimmed.startsWith("{") ||
          itemTrimmed.startsWith("[") ||
          BLOCK_SCALAR_RE.test(itemTrimmed) ||
          looksLikeNestedMappingLine(itemTrimmed)
        ) {
          complexList = true;
          break;
        }
        const scalar = parseQuotedScalar(itemTrimmed);
        if (!scalar.ok) {
          malformedList = true;
          break;
        }
        parsedItems.push(scalar.value);
      }

      if (malformedList) {
        return {
          status: "malformed",
          hasBom,
          lineEnding,
          openDelimiter: firstLine,
          closeDelimiter,
          trailingBodySeparator,
          rawFrontmatterBlock,
          entries: [],
          body,
          malformedReason: "malformed-list-item",
        };
      }

      if (complexList) {
        hasComplex = true;
        entries.push({
          kind: "complex",
          id: makeId("complex"),
          key,
          summary: summarizeComplexLines(entryRawLines),
          rawLines: entryRawLines,
          reason: "complex-list",
        });
        continue;
      }

      entries.push({
        kind: "property",
        id: makeId("prop"),
        key,
        valueType: "list",
        value: parsedItems,
        rawLines: entryRawLines,
        trailingComment,
        listStyle: "block",
        blockIndent: baseIndent,
        dirty: false,
      });
      continue;
    }

    // Inline scalar value with unexpected indented continuation lines -> multiline scalar.
    if (trimmedValue !== "" && childLines.length > 0) {
      hasComplex = true;
      entries.push({
        kind: "complex",
        id: makeId("complex"),
        key,
        summary: summarizeComplexLines(entryRawLines),
        rawLines: entryRawLines,
        reason: "multiline-block",
      });
      continue;
    }

    // Empty scalar value (`key:`).
    if (trimmedValue === "") {
      const isKnownList = KNOWN_LIST_KEYS.has(key.toLowerCase());
      entries.push({
        kind: "property",
        id: makeId("prop"),
        key,
        valueType: isKnownList ? "list" : "text",
        value: isKnownList ? [] : "",
        rawLines: entryRawLines,
        trailingComment,
        ...(isKnownList
          ? { listStyle: "block" as const, blockIndent: "  " }
          : {}),
        dirty: false,
      });
      continue;
    }

    // Scalar value: boolean, ISO date, or text.
    const scalar = parseQuotedScalar(trimmedValue);
    if (!scalar.ok) {
      return {
        status: "malformed",
        hasBom,
        lineEnding,
        openDelimiter: firstLine,
        closeDelimiter,
        trailingBodySeparator,
        rawFrontmatterBlock,
        entries: [],
        body,
        malformedReason: "malformed-scalar",
      };
    }

    if (
      !scalar.quoted &&
      (scalar.value === "true" || scalar.value === "false")
    ) {
      entries.push({
        kind: "property",
        id: makeId("prop"),
        key,
        valueType: "boolean",
        value: scalar.value === "true",
        rawLines: entryRawLines,
        trailingComment,
        dirty: false,
      });
      continue;
    }

    if (isValidIsoDate(scalar.value)) {
      entries.push({
        kind: "property",
        id: makeId("prop"),
        key,
        valueType: "date",
        value: scalar.value,
        rawLines: entryRawLines,
        trailingComment,
        dirty: false,
      });
      continue;
    }

    entries.push({
      kind: "property",
      id: makeId("prop"),
      key,
      valueType: "text",
      value: scalar.value,
      rawLines: entryRawLines,
      trailingComment,
      dirty: false,
    });
  }

  return {
    status: hasComplex ? "partial-complex" : "editable",
    hasBom,
    lineEnding,
    openDelimiter: firstLine,
    closeDelimiter,
    trailingBodySeparator,
    rawFrontmatterBlock,
    entries,
    body,
  };
}

/**
 * Formats a YAML string scalar safely without unnecessary quoting for clean
 * Chinese, English, or emoji text, while quoting special YAML characters.
 */
export function formatYamlScalar(value: string): string {
  if (value.length === 0) return '""';
  const needsQuotes =
    value !== value.trim() ||
    YAML_LEADING_SPECIAL_RE.test(value) ||
    YAML_RESERVED_LITERAL_RE.test(value) ||
    /[\r\n\t]/u.test(value) ||
    // eslint-disable-next-line no-control-regex -- quote ASCII control chars safely
    /[\u0000-\u001f\u007f]/u.test(value) ||
    value.includes(": ") ||
    value.endsWith(":") ||
    value.includes(" #") ||
    value.includes("\t#");
  if (needsQuotes) {
    return JSON.stringify(value);
  }
  return value;
}

function formatFlowListItem(value: string): string {
  if (
    value.includes(",") ||
    value.includes("[") ||
    value.includes("]") ||
    value.includes("{") ||
    value.includes("}")
  ) {
    return JSON.stringify(value);
  }
  return formatYamlScalar(value);
}

function serializePropertyEntry(entry: FrontmatterPropertyEntry): string[] {
  if (!entry.dirty && entry.rawLines.length > 0) {
    return [...entry.rawLines];
  }
  const comment = entry.trailingComment;
  if (entry.valueType === "boolean") {
    const literal = entry.value === true ? "true" : "false";
    return [`${entry.key}: ${literal}${comment}`];
  }
  if (entry.valueType === "date") {
    const raw = typeof entry.value === "string" ? entry.value.trim() : "";
    if (!raw) {
      return [`${entry.key}: ""${comment}`];
    }
    return [
      `${entry.key}: ${isValidIsoDate(raw) ? raw : formatYamlScalar(raw)}${comment}`,
    ];
  }
  if (entry.valueType === "list") {
    const items = Array.isArray(entry.value) ? entry.value : [];
    if (items.length === 0) {
      return [`${entry.key}: []${comment}`];
    }
    if (entry.listStyle === "inline") {
      const serializedItems = items.map(formatFlowListItem).join(", ");
      return [`${entry.key}: [${serializedItems}]${comment}`];
    }
    const indent = entry.blockIndent ?? "  ";
    return [
      `${entry.key}:${comment}`,
      ...items.map((item) => `${indent}- ${formatYamlScalar(item)}`),
    ];
  }
  const textValue =
    typeof entry.value === "string" ? entry.value : String(entry.value);
  return [`${entry.key}: ${formatYamlScalar(textValue)}${comment}`];
}

/**
 * Serializes a ParsedFrontmatterDocument back to Markdown.
 * Untouched properties, comments, blank lines, complex entries, and malformed
 * frontmatter blocks are emitted verbatim byte-for-byte.
 */
export function serializeFrontmatterDocument(
  doc: ParsedFrontmatterDocument,
): string {
  const bom = doc.hasBom ? "\uFEFF" : "";
  const eol = doc.lineEnding;

  if (doc.status === "malformed") {
    if (!doc.trailingBodySeparator && !doc.body) {
      return `${bom}${doc.rawFrontmatterBlock}`;
    }
    return `${bom}${doc.rawFrontmatterBlock}${doc.trailingBodySeparator}${doc.body}`;
  }

  const hasAnyStructuredEntry = doc.entries.some(
    (entry) => entry.kind === "property" || entry.kind === "complex",
  );

  if (doc.status === "none") {
    return `${bom}${doc.body}`;
  }

  if (!hasAnyStructuredEntry) {
    const cleanedBody = doc.body.startsWith(eol)
      ? doc.body.slice(eol.length)
      : doc.body;
    return `${bom}${cleanedBody}`;
  }

  const serializedLines: string[] = [];
  for (const entry of doc.entries) {
    if (entry.kind === "trivia" || entry.kind === "complex") {
      serializedLines.push(...entry.rawLines);
    } else {
      serializedLines.push(...serializePropertyEntry(entry));
    }
  }

  const frontmatterBlock = [
    doc.openDelimiter,
    ...serializedLines,
    doc.closeDelimiter,
  ].join(eol);

  if (!doc.body) {
    return `${bom}${frontmatterBlock}${doc.trailingBodySeparator}`;
  }

  const separator =
    doc.trailingBodySeparator ||
    (doc.body.startsWith(eol) ? eol : `${eol}${eol}`);
  return `${bom}${frontmatterBlock}${separator}${doc.body}`;
}

function defaultValueForType(
  valueType: FrontmatterPropertyType,
): string | readonly string[] | boolean {
  switch (valueType) {
    case "boolean":
      return false;
    case "date":
      return new Date().toISOString().slice(0, 10);
    case "list":
      return [];
    case "text":
      return "";
  }
}

export function coercePropertyValue(
  current: string | readonly string[] | boolean,
  targetType: FrontmatterPropertyType,
): string | readonly string[] | boolean {
  switch (targetType) {
    case "boolean": {
      if (typeof current === "boolean") return current;
      if (typeof current === "string") {
        return current.trim().toLowerCase() === "true";
      }
      return current.length > 0;
    }
    case "date": {
      if (typeof current === "string" && isValidIsoDate(current.trim())) {
        return current.trim();
      }
      return new Date().toISOString().slice(0, 10);
    }
    case "list": {
      if (Array.isArray(current)) return [...current];
      if (typeof current === "string") {
        const trimmed = current.trim();
        return trimmed ? [trimmed] : [];
      }
      return [current ? "true" : "false"];
    }
    case "text": {
      if (typeof current === "string") return current;
      if (Array.isArray(current)) return current.join(", ");
      return current ? "true" : "false";
    }
  }
}

export function updateFrontmatterPropertyValue(
  markdown: string,
  entryId: string,
  value: string | readonly string[] | boolean,
): string {
  const parsed = parseFrontmatterDocument(markdown);
  if (parsed.status === "malformed" || parsed.status === "none") {
    return markdown;
  }
  const nextEntries = parsed.entries.map((entry) =>
    entry.kind === "property" && entry.id === entryId
      ? { ...entry, value, dirty: true }
      : entry,
  );
  return serializeFrontmatterDocument({ ...parsed, entries: nextEntries });
}

export function updateFrontmatterPropertyType(
  markdown: string,
  entryId: string,
  valueType: FrontmatterPropertyType,
): string {
  const parsed = parseFrontmatterDocument(markdown);
  if (parsed.status === "malformed" || parsed.status === "none") {
    return markdown;
  }
  const nextEntries = parsed.entries.map((entry) => {
    if (entry.kind !== "property" || entry.id !== entryId) return entry;
    return {
      ...entry,
      valueType,
      value: coercePropertyValue(entry.value, valueType),
      ...(valueType === "list"
        ? {
            listStyle: entry.listStyle ?? "block",
            blockIndent: entry.blockIndent ?? "  ",
          }
        : {}),
      dirty: true,
    };
  });
  return serializeFrontmatterDocument({ ...parsed, entries: nextEntries });
}

export function renameFrontmatterProperty(
  markdown: string,
  entryId: string,
  nextKey: string,
): string {
  const trimmedKey = nextKey.trim();
  if (!isValidPropertyKey(trimmedKey)) return markdown;
  const parsed = parseFrontmatterDocument(markdown);
  if (parsed.status === "malformed" || parsed.status === "none") {
    return markdown;
  }
  const duplicate = parsed.entries.some(
    (entry) =>
      (entry.kind === "property" || entry.kind === "complex") &&
      entry.id !== entryId &&
      entry.key.toLowerCase() === trimmedKey.toLowerCase(),
  );
  if (duplicate) return markdown;
  const nextEntries = parsed.entries.map((entry) =>
    entry.kind === "property" && entry.id === entryId
      ? { ...entry, key: trimmedKey, dirty: true }
      : entry,
  );
  return serializeFrontmatterDocument({ ...parsed, entries: nextEntries });
}

export function deleteFrontmatterProperty(
  markdown: string,
  entryId: string,
): string {
  const parsed = parseFrontmatterDocument(markdown);
  if (parsed.status === "malformed" || parsed.status === "none") {
    return markdown;
  }
  const nextEntries = parsed.entries.filter((entry) => entry.id !== entryId);
  return serializeFrontmatterDocument({ ...parsed, entries: nextEntries });
}

export function addFrontmatterProperty(
  markdown: string,
  key: string,
  valueType: FrontmatterPropertyType,
  initialValue?: string | readonly string[] | boolean,
): string {
  const trimmedKey = key.trim();
  if (!isValidPropertyKey(trimmedKey)) return markdown;
  const parsed = parseFrontmatterDocument(markdown);
  if (parsed.status === "malformed") return markdown;

  const duplicate = parsed.entries.some(
    (entry) =>
      (entry.kind === "property" || entry.kind === "complex") &&
      entry.key.toLowerCase() === trimmedKey.toLowerCase(),
  );
  if (duplicate) return markdown;

  const newEntry: FrontmatterPropertyEntry = {
    kind: "property",
    id: `prop-added-${parsed.entries.length}`,
    key: trimmedKey,
    valueType,
    value: initialValue ?? defaultValueForType(valueType),
    rawLines: [],
    trailingComment: "",
    ...(valueType === "list"
      ? { listStyle: "block" as const, blockIndent: "  " }
      : {}),
    dirty: true,
  };

  if (parsed.status === "none") {
    return serializeFrontmatterDocument({
      ...parsed,
      status: "editable",
      trailingBodySeparator: parsed.body
        ? `${parsed.lineEnding}${parsed.lineEnding}`
        : parsed.lineEnding,
      entries: [newEntry],
    });
  }

  return serializeFrontmatterDocument({
    ...parsed,
    entries: [...parsed.entries, newEntry],
  });
}

export function replaceFrontmatterBody(
  markdown: string,
  nextBody: string,
): string {
  const parsed = parseFrontmatterDocument(markdown);
  if (parsed.status === "none") {
    return `${parsed.hasBom ? "\uFEFF" : ""}${nextBody}`;
  }
  if (parsed.status === "malformed") {
    if (!parsed.trailingBodySeparator && !parsed.body) {
      return markdown;
    }
    return serializeFrontmatterDocument({
      ...parsed,
      body: nextBody,
    });
  }
  return serializeFrontmatterDocument({
    ...parsed,
    body: nextBody,
  });
}
