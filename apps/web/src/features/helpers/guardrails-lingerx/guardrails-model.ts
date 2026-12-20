export const MAX_NEVER_REDLINES = 12;
export const MAX_NEVER_REDLINE_LENGTH = 160;
export const MAX_PERMANENT_RULES = 20;
export const MAX_PERMANENT_RULE_LENGTH = 200;

export const STYLE_PROFILE_PROVENANCE = "style-profile.md";
export const STYLE_PROFILE_DEFAULT_TITLE = "Personal Writing Style Profile";

export type GuardrailSectionKind = "never" | "permanent";
export type GuardrailRuleSource = "agent" | "global";

export interface ActivePermanentRuleItem {
  readonly id: string;
  readonly text: string;
  readonly source: GuardrailRuleSource;
  readonly globalRuleId?: string;
}

export interface MountedStyleProfileSummary {
  readonly id: string;
  readonly title: string;
  readonly provenanceLabel?: string;
}

export interface GuardrailKnowledgeSourceLike {
  readonly id?: string;
  readonly source_kind?: string;
  readonly title?: string;
  readonly provenance_label?: string | null;
}

export interface GuardrailGlobalRuleLike {
  readonly id?: string;
  readonly text?: string;
  readonly status?: string;
}

export interface ActiveGuardrailsSummary {
  readonly neverRedlines: readonly string[];
  readonly agentPermanentRules: readonly string[];
  readonly permanentRules: readonly ActivePermanentRuleItem[];
  readonly mountedStyle?: MountedStyleProfileSummary;
  readonly totalCount: number;
}

const MAX_GUARDRAIL_HEADING_LENGTH = 64;

// Canonical English + Unicode-escaped Simplified Chinese section headings.
const NEVER_HEADINGS = new Set<string>([
  "never",
  "never do",
  "hard redline",
  "hard redlines",
  "boundary",
  "boundaries",
  "\u7edd\u4e0d",
  "\u7edd\u5bf9\u4e0d\u80fd",
  "\u7ea2\u7ebf",
  "\u8fb9\u754c",
]);

const PERMANENT_HEADINGS = new Set<string>([
  "permanent rule",
  "permanent rules",
  "learned rule",
  "learned rules",
  "\u6c38\u4e45\u89c4\u5219",
  "\u5df2\u786e\u8ba4\u89c4\u5219",
]);

function isAsciiSpaceOrTab(code: number): boolean {
  return code === 32 || code === 9;
}

function isLineWhitespace(code: number): boolean {
  return (
    code === 32 ||
    code === 9 ||
    code === 10 ||
    code === 13 ||
    code === 11 ||
    code === 12 ||
    code === 0x00a0 ||
    code === 0x3000
  );
}

function isAsciiDigit(code: number): boolean {
  return code >= 48 && code <= 57;
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

/**
 * Removes any lone UTF-16 high or low surrogate code units in O(n) time so
 * downstream serialization and `encodeURIComponent()` never throw `URIError`.
 */
export function stripDanglingSurrogates(text: string): string {
  const len = text.length;
  let dirty = false;
  for (let i = 0; i < len; i += 1) {
    const code = text.charCodeAt(i);
    if (isHighSurrogate(code)) {
      if (i + 1 < len && isLowSurrogate(text.charCodeAt(i + 1))) {
        i += 1;
      } else {
        dirty = true;
        break;
      }
    } else if (isLowSurrogate(code)) {
      dirty = true;
      break;
    }
  }
  if (!dirty) return text;

  let out = "";
  for (let i = 0; i < len; i += 1) {
    const code = text.charCodeAt(i);
    if (isHighSurrogate(code)) {
      if (i + 1 < len && isLowSurrogate(text.charCodeAt(i + 1))) {
        out += text.slice(i, i + 2);
        i += 1;
      }
      continue;
    }
    if (isLowSurrogate(code)) {
      continue;
    }
    out += text[i];
  }
  return out;
}

/**
 * Clips text to `maxLength` UTF-16 code units without ending on half of a
 * surrogate pair or leaving lone surrogates anywhere in the result.
 */
export function limitUtf16Length(text: string, maxLength: number): string {
  if (maxLength <= 0) return "";
  if (text.length <= maxLength) {
    return stripDanglingSurrogates(text);
  }
  let clipped = text.slice(0, maxLength);
  if (
    clipped.length > 0 &&
    isHighSurrogate(clipped.charCodeAt(clipped.length - 1))
  ) {
    clipped = clipped.slice(0, -1);
  }
  return stripDanglingSurrogates(clipped);
}

/**
 * Code-point-safe display truncation that never splits non-BMP emojis or
 * produces lone UTF-16 surrogates.
 */
export function truncateDisplayCodePoints(
  text: string,
  maxCodePoints: number,
): string {
  const clean = stripDanglingSurrogates(text);
  if (maxCodePoints <= 0) return "";
  let count = 0;
  let result = "";
  for (const ch of clean) {
    if (count >= maxCodePoints) {
      return `${result}\u2026`;
    }
    result += ch;
    count += 1;
  }
  return result;
}

/**
 * Single-pass O(n) line splitter handling `\r\n`, `\n`, and `\r` without
 * allocating intermediate regex replacements.
 */
function splitLinesLinear(text: string): string[] {
  const lines: string[] = [];
  const len = text.length;
  let start = 0;
  for (let i = 0; i < len; i += 1) {
    const code = text.charCodeAt(i);
    if (code === 10 || code === 13) {
      lines.push(text.slice(start, i));
      if (code === 13 && i + 1 < len && text.charCodeAt(i + 1) === 10) {
        i += 1;
      }
      start = i + 1;
    }
  }
  lines.push(text.slice(start));
  return lines;
}

/**
 * Single-pass O(n) whitespace collapser for Never redlines.
 */
function collapseWhitespaceLinear(raw: string): string {
  const len = raw.length;
  let out = "";
  let pendingSpace = false;
  for (let i = 0; i < len; i += 1) {
    const code = raw.charCodeAt(i);
    if (isLineWhitespace(code)) {
      if (out.length > 0) pendingSpace = true;
      continue;
    }
    if (pendingSpace) {
      out += " ";
      pendingSpace = false;
    }
    out += raw[i];
  }
  return out;
}

/**
 * Single-pass O(n) line-break flattener for Permanent Rules.
 */
function flattenLineBreaksLinear(raw: string): string {
  const len = raw.length;
  let start = 0;
  let end = len;
  while (start < end && isLineWhitespace(raw.charCodeAt(start))) {
    start += 1;
  }
  while (end > start && isLineWhitespace(raw.charCodeAt(end - 1))) {
    end -= 1;
  }
  if (start >= end) return "";

  let out = "";
  let inNewlineRun = false;
  for (let i = start; i < end; i += 1) {
    const code = raw.charCodeAt(i);
    if (code === 10 || code === 13) {
      if (!inNewlineRun) {
        out += " ";
        inNewlineRun = true;
      }
      continue;
    }
    inNewlineRun = false;
    out += raw[i];
  }
  return out;
}

export function normalizeNeverRedline(raw: string): string {
  return limitUtf16Length(
    collapseWhitespaceLinear(raw),
    MAX_NEVER_REDLINE_LENGTH,
  );
}

export function normalizePermanentRuleText(raw: string): string {
  return limitUtf16Length(
    flattenLineBreaksLinear(raw),
    MAX_PERMANENT_RULE_LENGTH,
  );
}

/**
 * Strict O(n) Markdown ATX heading title parser (no backtracking regexes).
 */
export function parseMarkdownHeadingTitle(trimmedLine: string): string | null {
  const len = trimmedLine.length;
  let hashes = 0;
  while (hashes < len && hashes < 7 && trimmedLine.charCodeAt(hashes) === 35) {
    hashes += 1;
  }
  if (hashes === 0 || hashes > 6) return null;
  if (hashes >= len || !isAsciiSpaceOrTab(trimmedLine.charCodeAt(hashes))) {
    return null;
  }

  let start = hashes;
  while (start < len && isAsciiSpaceOrTab(trimmedLine.charCodeAt(start))) {
    start += 1;
  }

  let end = len;
  while (end > start && isAsciiSpaceOrTab(trimmedLine.charCodeAt(end - 1))) {
    end -= 1;
  }
  while (end > start && trimmedLine.charCodeAt(end - 1) === 35) {
    end -= 1;
  }
  while (end > start && isAsciiSpaceOrTab(trimmedLine.charCodeAt(end - 1))) {
    end -= 1;
  }

  return end > start ? trimmedLine.slice(start, end) : null;
}

function classifyHeading(title: string): GuardrailSectionKind | null {
  if (title.length === 0 || title.length > MAX_GUARDRAIL_HEADING_LENGTH) {
    return null;
  }
  const key = collapseWhitespaceLinear(title).toLowerCase();
  if (NEVER_HEADINGS.has(key)) return "never";
  if (PERMANENT_HEADINGS.has(key)) return "permanent";
  return null;
}

function isFenceToggleLine(trimmedLine: string): "`" | "~" | null {
  if (trimmedLine.startsWith("```")) return "`";
  if (trimmedLine.startsWith("~~~")) return "~";
  return null;
}

function isHtmlCommentLine(trimmedLine: string): boolean {
  return (
    trimmedLine.length >= 7 &&
    trimmedLine.startsWith("<!--") &&
    trimmedLine.endsWith("-->")
  );
}

/**
 * Strict O(n) list-prefix stripper handling `-`, `*`, `+` (with optional
 * `[ ]` / `[x]` / `[X]` task checkboxes) and ordered `1.` / `1)` markers.
 */
export function stripMarkdownListPrefix(trimmedLine: string): string {
  const len = trimmedLine.length;
  if (len === 0) return "";

  const first = trimmedLine.charCodeAt(0);
  // Unordered bullet: '-', '*', '+'
  if (first === 45 || first === 42 || first === 43) {
    let idx = 1;
    while (idx < len && isAsciiSpaceOrTab(trimmedLine.charCodeAt(idx))) {
      idx += 1;
    }
    // Only treat as a list bullet when followed by whitespace or a checkbox.
    if (idx === 1 && !(len >= 4 && trimmedLine.charCodeAt(1) === 91)) {
      return trimmedLine;
    }
    // Optional GitHub task list checkbox: `[ ]`, `[x]`, `[X]`
    if (
      idx + 2 < len &&
      trimmedLine.charCodeAt(idx) === 91 &&
      trimmedLine.charCodeAt(idx + 2) === 93
    ) {
      const box = trimmedLine.charCodeAt(idx + 1);
      if (box === 32 || box === 120 || box === 88) {
        let afterBox = idx + 3;
        while (
          afterBox < len &&
          isAsciiSpaceOrTab(trimmedLine.charCodeAt(afterBox))
        ) {
          afterBox += 1;
        }
        return trimmedLine.slice(afterBox).trim();
      }
    }
    return trimmedLine.slice(idx).trim();
  }

  // Ordered bullet: digits followed by '.' or ')' and at least one space/tab.
  if (isAsciiDigit(first)) {
    let idx = 0;
    while (idx < len && isAsciiDigit(trimmedLine.charCodeAt(idx))) {
      idx += 1;
    }
    if (
      idx > 0 &&
      idx + 1 < len &&
      (trimmedLine.charCodeAt(idx) === 46 ||
        trimmedLine.charCodeAt(idx) === 41) &&
      isAsciiSpaceOrTab(trimmedLine.charCodeAt(idx + 1))
    ) {
      let after = idx + 1;
      while (after < len && isAsciiSpaceOrTab(trimmedLine.charCodeAt(after))) {
        after += 1;
      }
      return trimmedLine.slice(after).trim();
    }
  }

  return trimmedLine;
}

function dedupeItems(
  items: readonly string[],
  limit: number,
  normalize: (raw: string) => string,
): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of items) {
    const clean = normalize(raw);
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(clean);
    if (result.length >= limit) break;
  }
  return result;
}

/**
 * Extracts normalized, deduplicated items from `## Never` or `## Permanent Rules`
 * in strict O(n) time while ignoring headings inside fenced code blocks.
 */
export function extractGuardrailSection(
  instructions: string | undefined,
  section: GuardrailSectionKind,
): string[] {
  if (!instructions) return [];
  const lines = splitLinesLinear(instructions);
  const collected: string[] = [];
  let inSection = false;
  let activeFence: "`" | "~" | null = null;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    const fence = isFenceToggleLine(trimmed);
    if (fence) {
      if (activeFence === null) {
        activeFence = fence;
      } else if (activeFence === fence) {
        activeFence = null;
      }
      continue;
    }
    if (activeFence !== null) continue;

    const headingTitle = parseMarkdownHeadingTitle(trimmed);
    if (headingTitle !== null) {
      inSection = classifyHeading(headingTitle) === section;
      continue;
    }
    if (!inSection || !trimmed || isHtmlCommentLine(trimmed)) continue;
    const item = stripMarkdownListPrefix(trimmed);
    if (item) collected.push(item);
  }

  return section === "never"
    ? dedupeItems(collected, MAX_NEVER_REDLINES, normalizeNeverRedline)
    : dedupeItems(collected, MAX_PERMANENT_RULES, normalizePermanentRuleText);
}

/**
 * Strips the target guardrail section while preserving all other prose,
 * sections, and fenced code blocks in O(n) time.
 */
function stripGuardrailSection(
  instructions: string,
  section: GuardrailSectionKind,
): string {
  const lines = splitLinesLinear(instructions);
  const kept: string[] = [];
  let skipping = false;
  let activeFence: "`" | "~" | null = null;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    const fence = isFenceToggleLine(trimmed);
    if (fence) {
      if (activeFence === null) {
        activeFence = fence;
      } else if (activeFence === fence) {
        activeFence = null;
      }
      if (!skipping) kept.push(rawLine);
      continue;
    }

    if (activeFence === null) {
      const headingTitle = parseMarkdownHeadingTitle(trimmed);
      if (headingTitle !== null) {
        skipping = classifyHeading(headingTitle) === section;
        if (skipping) continue;
      }
    }

    if (!skipping) {
      kept.push(rawLine);
    }
  }

  // Collapse 3+ consecutive empty lines to at most 1 blank line (2 newlines) in O(n).
  const compacted: string[] = [];
  let consecutiveEmpty = 0;
  for (const line of kept) {
    if (line.trim().length === 0) {
      consecutiveEmpty += 1;
      if (consecutiveEmpty <= 1) {
        compacted.push("");
      }
    } else {
      consecutiveEmpty = 0;
      compacted.push(line);
    }
  }

  while (compacted.length > 0 && compacted[0] === "") {
    compacted.shift();
  }
  while (compacted.length > 0 && compacted[compacted.length - 1] === "") {
    compacted.pop();
  }

  return compacted.join("\n").trim();
}

/**
 * Replaces `## Never` or `## Permanent Rules` with `items`, cleanly removing
 * the section header when `items` is empty.
 */
export function replaceGuardrailSection(
  instructions: string,
  section: GuardrailSectionKind,
  items: readonly string[],
): string {
  const base = stripGuardrailSection(instructions, section);
  const clean =
    section === "never"
      ? dedupeItems(items, MAX_NEVER_REDLINES, normalizeNeverRedline)
      : dedupeItems(items, MAX_PERMANENT_RULES, normalizePermanentRuleText);

  if (clean.length === 0) return base;
  const heading = section === "never" ? "## Never" : "## Permanent Rules";
  const block = [heading, ...clean.map((entry) => `- ${entry}`)].join("\n");
  return base ? `${base}\n\n${block}` : block;
}

export type AddNeverRedlineResult =
  | { readonly status: "empty"; readonly instructions: string }
  | {
      readonly status: "duplicate";
      readonly instructions: string;
      readonly normalized: string;
    }
  | {
      readonly status: "full";
      readonly instructions: string;
      readonly normalized: string;
    }
  | {
      readonly status: "added";
      readonly instructions: string;
      readonly normalized: string;
    };

/**
 * Validates and appends one Never redline into instructions with case-insensitive
 * deduplication and the `MAX_NEVER_REDLINES` cap.
 */
export function addNeverRedlineToInstructions(
  instructions: string,
  candidate: string,
): AddNeverRedlineResult {
  const normalized = normalizeNeverRedline(candidate);
  if (!normalized) {
    return { status: "empty", instructions };
  }
  const existing = extractGuardrailSection(instructions, "never");
  const lower = normalized.toLowerCase();
  if (existing.some((entry) => entry.toLowerCase() === lower)) {
    return { status: "duplicate", instructions, normalized };
  }
  if (existing.length >= MAX_NEVER_REDLINES) {
    return { status: "full", instructions, normalized };
  }
  const next = replaceGuardrailSection(instructions, "never", [
    ...existing,
    normalized,
  ]);
  return { status: "added", instructions: next, normalized };
}

/**
 * Removes one item from `## Never` or `## Permanent Rules` while preserving
 * all unrelated sections and prose.
 */
export function removeGuardrailFromInstructions(
  instructions: string,
  section: GuardrailSectionKind,
  targetText: string,
): { readonly removed: boolean; readonly instructions: string } {
  const normalizedTarget =
    section === "never"
      ? normalizeNeverRedline(targetText)
      : normalizePermanentRuleText(targetText);
  if (!normalizedTarget) {
    return { removed: false, instructions };
  }
  const existing = extractGuardrailSection(instructions, section);
  const lower = normalizedTarget.toLowerCase();
  const nextItems = existing.filter((entry) => entry.toLowerCase() !== lower);
  if (nextItems.length === existing.length) {
    return { removed: false, instructions };
  }
  return {
    removed: true,
    instructions: replaceGuardrailSection(instructions, section, nextItems),
  };
}

/**
 * Identifies whether a mounted writing-style profile note is active on a Helper
 * without pulling heavy style-analyzer code into the Room Chat static closure.
 */
export function findMountedStyleSource(
  sources:
    | readonly (GuardrailKnowledgeSourceLike | null | undefined)[]
    | undefined,
): MountedStyleProfileSummary | undefined {
  if (!Array.isArray(sources)) return undefined;
  for (const source of sources) {
    if (!source || typeof source !== "object" || !source.id) continue;
    if (source.source_kind !== "note") continue;
    const provenance =
      typeof source.provenance_label === "string"
        ? source.provenance_label.trim()
        : "";
    const title = typeof source.title === "string" ? source.title.trim() : "";
    if (
      provenance.toLowerCase() === STYLE_PROFILE_PROVENANCE ||
      title.toLowerCase() === STYLE_PROFILE_DEFAULT_TITLE.toLowerCase()
    ) {
      return {
        id: source.id,
        title: title || STYLE_PROFILE_DEFAULT_TITLE,
        ...(provenance ? { provenanceLabel: provenance } : {}),
      };
    }
  }
  return undefined;
}

/**
 * Aggregates synchronous Agent instruction sections, cached/loaded active
 * global permanent rules, and mounted writing-style status into one summary.
 */
export function summarizeActiveGuardrails({
  globalRules,
  instructions,
  knowledgeSources,
}: {
  readonly instructions?: string;
  readonly globalRules?: readonly (
    | GuardrailGlobalRuleLike
    | null
    | undefined
  )[];
  readonly knowledgeSources?: readonly (
    | GuardrailKnowledgeSourceLike
    | null
    | undefined
  )[];
}): ActiveGuardrailsSummary {
  const neverRedlines = extractGuardrailSection(instructions, "never");
  const agentPermanentRules = extractGuardrailSection(
    instructions,
    "permanent",
  );

  const permanentRules: ActivePermanentRuleItem[] = [];
  const seenRuleKeys = new Set<string>();

  for (const ruleText of agentPermanentRules) {
    const key = ruleText.toLowerCase();
    if (seenRuleKeys.has(key)) continue;
    seenRuleKeys.add(key);
    permanentRules.push({
      id: `agent:${key}`,
      source: "agent",
      text: ruleText,
    });
  }

  if (Array.isArray(globalRules)) {
    for (const rule of globalRules) {
      if (!rule || typeof rule !== "object") continue;
      if (rule.status !== "active") continue;
      if (typeof rule.id !== "string" || typeof rule.text !== "string") {
        continue;
      }
      const clean = normalizePermanentRuleText(rule.text);
      if (!clean) continue;
      const key = clean.toLowerCase();
      if (seenRuleKeys.has(key)) continue;
      seenRuleKeys.add(key);
      permanentRules.push({
        globalRuleId: rule.id,
        id: `global:${rule.id}`,
        source: "global",
        text: clean,
      });
    }
  }

  const mountedStyle = findMountedStyleSource(knowledgeSources);
  const totalCount =
    neverRedlines.length + permanentRules.length + (mountedStyle ? 1 : 0);

  return {
    agentPermanentRules,
    mountedStyle,
    neverRedlines,
    permanentRules,
    totalCount,
  };
}
