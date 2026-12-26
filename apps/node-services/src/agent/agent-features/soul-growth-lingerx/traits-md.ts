// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone, commit b2511c5411ecae7a0f8262b4f86868805a6c8c7c)

import { sha256Hex } from "@linger/service-kit/node";

export const EVOLVED_TRAITS_HEADING = "## Evolved Traits";
export const MAX_EVOLVED_TRAITS = 15;
export const MAX_TRAIT_RUNES = 200;
export const RECOMMENDED_TRAIT_RUNES = 120;

const FORBIDDEN_AGENT_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const SAFE_AGENT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const WINDOWS_RESERVED_BASENAME_PATTERN =
  /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\..*)?$/iu;

const DATE_PREFIX_PATTERN = /^\[(\d{4}-\d{2}-\d{2})\]\s*/u;
const LOCKED_PREFIX_PATTERN = /^\[LOCKED\]\s*/iu;
const TRAIT_LINE_PATTERN =
  /^-\s+\[(\d{4}-\d{2}-\d{2})\]\s+(?:(\[LOCKED\])\s+)?(.+)$/iu;
const DISALLOWED_TRAIT_SYNTAX_PATTERN = /[#`<>]|\{|\}|\$\{|(?::\/\/)/u;
const TRAILING_DEDUP_PUNCTUATION_PATTERN =
  /[.!?,;:\u3002\uff01\uff1f\uff0c\uff1b\uff1a]+$/gu;

function hasControlOrBidiChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (
      code <= 0x1f ||
      (code >= 0x7f && code <= 0x9f) ||
      code === 0x2028 ||
      code === 0x2029 ||
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2066 && code <= 0x2069)
    ) {
      return true;
    }
  }
  return false;
}

export interface EvolvedTraitEntry {
  readonly id: string;
  readonly date: string;
  readonly text: string;
  readonly locked: boolean;
}

export interface ParsedTraitsDocument {
  /** Byte-exact content before the `## Evolved Traits` heading. */
  readonly prefixBeforeSection: string;
  /** Exact `## Evolved Traits` heading line when present in source. */
  readonly headingLine: string | null;
  /** Parsed entries inside `## Evolved Traits` in chronological order. */
  readonly traits: readonly EvolvedTraitEntry[];
  /** Byte-exact content starting at the next `## ` heading after Evolved Traits, if any. */
  readonly suffixAfterSection: string;
  /** SHA-256 hash of the exact source markdown used for concurrent-edit detection. */
  readonly contentHash: string;
}

export interface ApplyTraitUpdateInput {
  readonly trait: string;
  readonly date: string;
  readonly replaces?: number | null;
  /**
   * Hash of the markdown read before invoking the reflection model. If the
   * current document hash differs (external user edit), `replaces` is forced
   * to 0 (pure append) so a stale 1-based index never overwrites user edits.
   */
  readonly expectedHash?: string;
}

export type ApplyTraitUpdateResult =
  | {
      readonly status: "added";
      readonly doc: ParsedTraitsDocument;
      readonly trait: EvolvedTraitEntry;
      readonly evictedTrait?: EvolvedTraitEntry;
      readonly downgradedReplace: boolean;
    }
  | {
      readonly status: "replaced";
      readonly doc: ParsedTraitsDocument;
      readonly trait: EvolvedTraitEntry;
      readonly replacedTrait: EvolvedTraitEntry;
    }
  | {
      readonly status: "unchanged";
      readonly doc: ParsedTraitsDocument;
    }
  | {
      readonly status: "all_locked";
      readonly doc: ParsedTraitsDocument;
    };

export interface DeleteTraitResult {
  readonly removed?: EvolvedTraitEntry;
  readonly doc: ParsedTraitsDocument;
}

export interface ToggleLockTraitResult {
  readonly trait?: EvolvedTraitEntry;
  readonly doc: ParsedTraitsDocument;
}

export interface RestoreReplacedTraitInput {
  readonly trait: string;
  readonly date: string;
  readonly currentTraitText?: string;
}

export type RestoreReplacedTraitResult =
  | {
      readonly status: "restored";
      readonly doc: ParsedTraitsDocument;
      readonly trait: EvolvedTraitEntry;
    }
  | {
      readonly status: "unchanged";
      readonly doc: ParsedTraitsDocument;
    }
  | {
      readonly status: "all_locked";
      readonly doc: ParsedTraitsDocument;
    };

/**
 * Validates and normalizes an `agentId` for safe use as a sidecar filename and
 * object key, blocking path traversal, null bytes, Windows device names, and
 * prototype pollution keys.
 */
export function assertValidSoulGrowthAgentId(rawAgentId: string): string {
  if (typeof rawAgentId !== "string") {
    throw new TypeError("Invalid soul-growth agentId");
  }
  const trimmed = rawAgentId.trim();
  if (
    !trimmed ||
    trimmed !== rawAgentId ||
    FORBIDDEN_AGENT_KEYS.has(trimmed) ||
    trimmed.includes("..") ||
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    trimmed.includes("\0") ||
    !SAFE_AGENT_ID_PATTERN.test(trimmed) ||
    WINDOWS_RESERVED_BASENAME_PATTERN.test(trimmed)
  ) {
    throw new RangeError("Invalid soul-growth agentId");
  }
  return trimmed;
}

export function isValidSoulGrowthAgentId(
  rawAgentId: unknown,
): rawAgentId is string {
  if (typeof rawAgentId !== "string") return false;
  try {
    assertValidSoulGrowthAgentId(rawAgentId);
    return true;
  } catch {
    return false;
  }
}

/**
 * Validates and normalizes a `tenantId` for safe use as a tenant directory and
 * authorization scope key, blocking path traversal, null bytes, Windows device
 * names, and prototype pollution keys.
 */
export function assertValidSoulGrowthTenantId(rawTenantId: string): string {
  if (typeof rawTenantId !== "string") {
    throw new TypeError("Invalid soul-growth tenantId");
  }
  const trimmed = rawTenantId.trim();
  if (
    !trimmed ||
    trimmed !== rawTenantId ||
    FORBIDDEN_AGENT_KEYS.has(trimmed) ||
    trimmed.includes("..") ||
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    trimmed.includes("\0") ||
    !SAFE_AGENT_ID_PATTERN.test(trimmed) ||
    WINDOWS_RESERVED_BASENAME_PATTERN.test(trimmed)
  ) {
    throw new RangeError("Invalid soul-growth tenantId");
  }
  return trimmed;
}

export function isValidSoulGrowthTenantId(
  rawTenantId: unknown,
): rawTenantId is string {
  if (typeof rawTenantId !== "string") return false;
  try {
    assertValidSoulGrowthTenantId(rawTenantId);
    return true;
  } catch {
    return false;
  }
}

export function formatUtcDate(nowMs: number = Date.now()): string {
  const date = new Date(nowMs);
  const year = String(date.getUTCFullYear()).padStart(4, "0");
  const month = String(date.getUTCMonth() + 1).padStart(2, "0");
  const day = String(date.getUTCDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export function normalizeTraitForDedup(text: string): string {
  return text
    .trim()
    .replace(/[ \t]+/gu, " ")
    .toLowerCase()
    .replace(TRAILING_DEDUP_PUNCTUATION_PATTERN, "")
    .trim();
}

export function sameTrait(left: string, right: string): boolean {
  const normalizedLeft = normalizeTraitForDedup(left);
  const normalizedRight = normalizeTraitForDedup(right);
  return normalizedLeft.length > 0 && normalizedLeft === normalizedRight;
}

export function computeTraitId(date: string, text: string): string {
  return `tr_${sha256Hex(`${date}\0${normalizeTraitForDedup(text)}`).slice(0, 12)}`;
}

/**
 * Alma-derived sanitizer for one candidate evolved trait. Rejects any control
 * characters, line separators, Markdown headings, backticks, angle brackets,
 * braces, template interpolation, or URI schemes, and enforces a 200-rune cap.
 */
export function cleanTrait(raw: string): string | null {
  if (typeof raw !== "string") return null;
  // Reject newlines and control / BiDi characters before trimming so multi-line
  // payloads or hidden direction overrides are never silently stripped.
  if (hasControlOrBidiChar(raw)) {
    return null;
  }

  let candidate = raw.trim();
  candidate = candidate.replace(/^[-*+]\s+/u, "").trim();
  candidate = candidate.replace(DATE_PREFIX_PATTERN, "").trim();
  candidate = candidate.replace(LOCKED_PREFIX_PATTERN, "").trim();
  candidate = candidate.replace(/[ \t]+/gu, " ").trim();

  if (!candidate) return null;
  if (Array.from(candidate).length > MAX_TRAIT_RUNES) return null;
  if (
    DISALLOWED_TRAIT_SYNTAX_PATTERN.test(candidate) ||
    hasControlOrBidiChar(candidate)
  ) {
    return null;
  }
  return candidate;
}

interface MarkdownFenceState {
  readonly char: "`" | "~";
  readonly length: number;
}

function matchFenceOpening(trimmed: string): MarkdownFenceState | null {
  const match = /^(`{3,}|~{3,})(.*)$/u.exec(trimmed);
  if (!match) return null;
  const marker = match[1] ?? "";
  const info = match[2] ?? "";
  const char = marker[0] as "`" | "~";
  if (char === "`" && info.includes("`")) return null;
  return { char, length: marker.length };
}

function isFenceClosing(trimmed: string, fence: MarkdownFenceState): boolean {
  if (trimmed.length < fence.length) return false;
  for (let i = 0; i < trimmed.length; i += 1) {
    if (trimmed[i] !== fence.char) return false;
  }
  return true;
}

interface LineSpan {
  readonly raw: string;
  readonly start: number;
  readonly end: number;
}

function splitPreservingLineEndings(source: string): LineSpan[] {
  const spans: LineSpan[] = [];
  let index = 0;
  while (index < source.length) {
    const lf = source.indexOf("\n", index);
    const end = lf === -1 ? source.length : lf + 1;
    spans.push({ raw: source.slice(index, end), start: index, end });
    index = end;
  }
  return spans;
}

function assignUniqueTraitIds(
  entries: readonly {
    readonly date: string;
    readonly text: string;
    readonly locked: boolean;
  }[],
): EvolvedTraitEntry[] {
  const counts = new Map<string, number>();
  return entries.map((entry) => {
    const baseId = computeTraitId(entry.date, entry.text);
    const seen = counts.get(baseId) ?? 0;
    counts.set(baseId, seen + 1);
    const id = seen === 0 ? baseId : `${baseId}_${seen + 1}`;
    return {
      id,
      date: entry.date,
      text: entry.text,
      locked: entry.locked,
    };
  });
}

/**
 * Parses `<agentId>.md` while retaining everything above `## Evolved Traits`
 * and any subsequent `## ` sections byte-for-byte untouched.
 */
export function parseTraitsMarkdown(markdown: string): ParsedTraitsDocument {
  const contentHash = sha256Hex(markdown);
  if (!markdown) {
    return {
      prefixBeforeSection: "",
      headingLine: null,
      traits: [],
      suffixAfterSection: "",
      contentHash,
    };
  }

  const lines = splitPreservingLineEndings(markdown);
  let activeFence: MarkdownFenceState | null = null;
  let sectionHeadingIndex = -1;
  let nextSectionIndex = -1;

  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i]!.raw.replace(/\r?\n$/u, "").trim();
    if (activeFence !== null) {
      if (isFenceClosing(trimmed, activeFence)) {
        activeFence = null;
      }
      continue;
    }
    const opening = matchFenceOpening(trimmed);
    if (opening !== null) {
      activeFence = opening;
      continue;
    }
    if (sectionHeadingIndex === -1) {
      if (/^##\s+Evolved\s+Traits\s*#*$/iu.test(trimmed)) {
        sectionHeadingIndex = i;
      }
      continue;
    }
    if (/^#{1,2}\s+/u.test(trimmed)) {
      nextSectionIndex = i;
      break;
    }
  }

  if (sectionHeadingIndex === -1) {
    return {
      prefixBeforeSection: markdown,
      headingLine: null,
      traits: [],
      suffixAfterSection: "",
      contentHash,
    };
  }

  const headingSpan = lines[sectionHeadingIndex]!;
  const prefixBeforeSection = markdown.slice(0, headingSpan.start);
  const headingLine = headingSpan.raw.replace(/\r?\n$/u, "");
  const sectionEndIndex =
    nextSectionIndex === -1 ? lines.length : nextSectionIndex;
  const suffixAfterSection =
    nextSectionIndex === -1
      ? ""
      : markdown.slice(lines[nextSectionIndex]!.start);

  const parsedEntries: {
    readonly date: string;
    readonly text: string;
    readonly locked: boolean;
  }[] = [];

  for (let i = sectionHeadingIndex + 1; i < sectionEndIndex; i += 1) {
    const trimmed = lines[i]!.raw.replace(/\r?\n$/u, "").trim();
    if (!trimmed) continue;
    const match = TRAIT_LINE_PATTERN.exec(trimmed);
    if (!match) continue;
    const date = match[1]!;
    const locked = Boolean(match[2]);
    const cleaned = cleanTrait(match[3]!);
    if (!cleaned) continue;
    parsedEntries.push({ date, text: cleaned, locked });
  }

  return {
    prefixBeforeSection,
    headingLine,
    traits: assignUniqueTraitIds(parsedEntries),
    suffixAfterSection,
    contentHash,
  };
}

export function renderTraitsMarkdown(doc: ParsedTraitsDocument): string {
  const prefix = doc.prefixBeforeSection;
  const heading = doc.headingLine ?? EVOLVED_TRAITS_HEADING;
  const suffix = doc.suffixAfterSection;

  const bulletLines = doc.traits.map((entry) =>
    entry.locked
      ? `- [${entry.date}] [LOCKED] ${entry.text}`
      : `- [${entry.date}] ${entry.text}`,
  );

  // If there are no traits and no heading existed originally, keep user content byte-exact.
  if (bulletLines.length === 0 && doc.headingLine === null && !suffix) {
    return prefix;
  }

  let leadingGap = "";
  if (prefix.length > 0 && doc.headingLine === null) {
    if (prefix.endsWith("\n\n")) leadingGap = "";
    else if (prefix.endsWith("\n")) leadingGap = "\n";
    else leadingGap = "\n\n";
  }

  const body =
    bulletLines.length > 0
      ? `${heading}\n\n${bulletLines.join("\n")}\n`
      : `${heading}\n`;

  const trailingGap = suffix.length > 0 && !body.endsWith("\n\n") ? "\n" : "";
  return `${prefix}${leadingGap}${body}${trailingGap}${suffix}`;
}

function rebuildDocument(
  doc: ParsedTraitsDocument,
  nextTraits: readonly EvolvedTraitEntry[],
): ParsedTraitsDocument {
  const normalizedTraits = assignUniqueTraitIds(nextTraits);
  const draft: ParsedTraitsDocument = {
    prefixBeforeSection: doc.prefixBeforeSection,
    headingLine: doc.headingLine ?? EVOLVED_TRAITS_HEADING,
    traits: normalizedTraits,
    suffixAfterSection: doc.suffixAfterSection,
    contentHash: "",
  };
  const rendered = renderTraitsMarkdown(draft);
  return {
    ...draft,
    contentHash: sha256Hex(rendered),
  };
}

/**
 * Applies a reflection candidate to the parsed traits document, enforcing:
 * - Concurrent-edit protection: stale `expectedHash` downgrades `replaces` to 0
 * - Locked-trait immutability: model cannot replace or FIFO-evict `[LOCKED]` entries
 * - Deduplication via `sameTrait`
 * - Hard cap of 15 traits with FIFO eviction of the oldest unlocked trait
 */
export function applyTraitUpdate(
  doc: ParsedTraitsDocument,
  input: ApplyTraitUpdateInput,
): ApplyTraitUpdateResult {
  const cleaned = cleanTrait(input.trait);
  if (!cleaned) {
    return { status: "unchanged", doc };
  }

  if (doc.traits.some((existing) => sameTrait(existing.text, cleaned))) {
    return { status: "unchanged", doc };
  }

  let effectiveReplaces =
    typeof input.replaces === "number" &&
    Number.isInteger(input.replaces) &&
    input.replaces >= 1 &&
    input.replaces <= doc.traits.length
      ? input.replaces
      : 0;

  let downgradedReplace = false;
  if (
    effectiveReplaces > 0 &&
    input.expectedHash !== undefined &&
    doc.contentHash !== input.expectedHash
  ) {
    effectiveReplaces = 0;
    downgradedReplace = true;
  }

  if (effectiveReplaces > 0) {
    const targetIndex = effectiveReplaces - 1;
    const target = doc.traits[targetIndex];
    if (target && !target.locked) {
      const nextTraits = doc.traits.slice();
      const replacement: EvolvedTraitEntry = {
        id: computeTraitId(input.date, cleaned),
        date: input.date,
        text: cleaned,
        locked: false,
      };
      nextTraits[targetIndex] = replacement;
      const nextDoc = rebuildDocument(doc, nextTraits);
      const saved = nextDoc.traits[targetIndex] ?? replacement;
      return {
        status: "replaced",
        doc: nextDoc,
        trait: saved,
        replacedTrait: target,
      };
    }
    // Never replace a locked trait; downgrade to append mode.
    downgradedReplace = true;
  }

  const nextTraits = doc.traits.slice();
  let evictedTrait: EvolvedTraitEntry | undefined;
  if (nextTraits.length >= MAX_EVOLVED_TRAITS) {
    const oldestUnlockedIndex = nextTraits.findIndex((entry) => !entry.locked);
    if (oldestUnlockedIndex === -1) {
      return { status: "all_locked", doc };
    }
    evictedTrait = nextTraits.splice(oldestUnlockedIndex, 1)[0];
  }

  const added: EvolvedTraitEntry = {
    id: computeTraitId(input.date, cleaned),
    date: input.date,
    text: cleaned,
    locked: false,
  };
  nextTraits.push(added);
  const nextDoc = rebuildDocument(doc, nextTraits);
  const saved = nextDoc.traits[nextDoc.traits.length - 1] ?? added;
  return {
    status: "added",
    doc: nextDoc,
    trait: saved,
    ...(evictedTrait ? { evictedTrait } : {}),
    downgradedReplace,
  };
}

export function deleteTraitById(
  doc: ParsedTraitsDocument,
  traitId: string,
): DeleteTraitResult {
  const index = doc.traits.findIndex((entry) => entry.id === traitId);
  if (index === -1) {
    return { doc };
  }
  const nextTraits = doc.traits.slice();
  const [removed] = nextTraits.splice(index, 1);
  return {
    ...(removed ? { removed } : {}),
    doc: rebuildDocument(doc, nextTraits),
  };
}

export function toggleLockTraitById(
  doc: ParsedTraitsDocument,
  traitId: string,
): ToggleLockTraitResult {
  const index = doc.traits.findIndex((entry) => entry.id === traitId);
  if (index === -1) {
    return { doc };
  }
  const nextTraits = doc.traits.slice();
  const existing = nextTraits[index]!;
  nextTraits[index] = {
    ...existing,
    locked: !existing.locked,
  };
  const nextDoc = rebuildDocument(doc, nextTraits);
  return {
    trait: nextDoc.traits[index],
    doc: nextDoc,
  };
}

export function restoreReplacedTraitInDoc(
  doc: ParsedTraitsDocument,
  input: RestoreReplacedTraitInput,
): RestoreReplacedTraitResult {
  const cleaned = cleanTrait(input.trait);
  if (!cleaned) {
    return { status: "unchanged", doc };
  }
  if (doc.traits.some((entry) => sameTrait(entry.text, cleaned))) {
    return { status: "unchanged", doc };
  }

  const nextTraits = doc.traits.slice();
  const replacementIndex = input.currentTraitText
    ? nextTraits.findIndex(
        (entry) =>
          !entry.locked && sameTrait(entry.text, input.currentTraitText!),
      )
    : -1;

  const restoredEntry: EvolvedTraitEntry = {
    id: computeTraitId(input.date, cleaned),
    date: input.date,
    text: cleaned,
    locked: false,
  };

  if (replacementIndex !== -1) {
    nextTraits[replacementIndex] = restoredEntry;
    const nextDoc = rebuildDocument(doc, nextTraits);
    return {
      status: "restored",
      doc: nextDoc,
      trait: nextDoc.traits[replacementIndex] ?? restoredEntry,
    };
  }

  if (nextTraits.length >= MAX_EVOLVED_TRAITS) {
    const oldestUnlockedIndex = nextTraits.findIndex((entry) => !entry.locked);
    if (oldestUnlockedIndex === -1) {
      return { status: "all_locked", doc };
    }
    nextTraits.splice(oldestUnlockedIndex, 1);
  }
  nextTraits.push(restoredEntry);
  const nextDoc = rebuildDocument(doc, nextTraits);
  return {
    status: "restored",
    doc: nextDoc,
    trait: nextDoc.traits[nextDoc.traits.length - 1] ?? restoredEntry,
  };
}

export function latestTraitTimestampMs(
  doc: ParsedTraitsDocument,
): number | undefined {
  let latest: number | undefined;
  for (const entry of doc.traits) {
    const parsed = Date.parse(`${entry.date}T00:00:00.000Z`);
    if (!Number.isFinite(parsed)) continue;
    if (latest === undefined || parsed > latest) {
      latest = parsed;
    }
  }
  return latest;
}
