import type { components } from "@linger/wire-contracts/teamhub-public/types";

export const MAX_CUSTOM_VOCABULARY_TERMS = 200;
export const MAX_CUSTOM_VOCABULARY_TERM_RUNES = 64;
export const MAX_SPOKEN_LANGUAGES = 8;
export const DEFAULT_SUMMARY_OUTPUT_LANGUAGE = "auto_dominant";
export const VOCABULARY_COLLAPSE_THRESHOLD = 24;
export const VOCABULARY_WARNING_THRESHOLD = 180;

export const SPOKEN_LANGUAGE_PRESETS = [
  "zh",
  "en",
  "ja",
  "ko",
  "yue",
  "es",
  "fr",
  "de",
  "pt",
  "ru",
  "ar",
  "hi",
] as const;

export const SUMMARY_LANGUAGE_PRESETS = [
  "auto_dominant",
  "zh-CN",
  "zh-TW",
  "en",
  "ja",
  "ko",
  "es",
  "fr",
  "de",
  "pt",
  "ru",
  "ar",
  "hi",
] as const;

export type WikiSuggestionSourceKind =
  components["schemas"]["VoiceVocabularyWikiSuggestionSourceKind"];

export const WIKI_SOURCE_KINDS: readonly WikiSuggestionSourceKind[] = [
  "contact",
  "client",
  "project",
  "glossary",
  "topic",
  "entity",
] as const;

const WIKI_SOURCE_KIND_SET = new Set<string>(WIKI_SOURCE_KINDS);
const STRICT_LANGUAGE_CODE_REGEX = /^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/u;
const SINGLE_FORMAT_CHAR_REGEX = /^\p{Cf}$/u;
const BATCH_SEPARATOR_REGEX = /[,\uFF0C;\uFF1B\r\n]+/u;

export interface NormalizedWikiSuggestion {
  readonly alreadyInVocabulary: boolean;
  readonly key: string;
  readonly pageId: string;
  readonly pageTitle: string;
  readonly sourceKind: WikiSuggestionSourceKind;
  readonly term: string;
}

export type TermValidationResult =
  | { readonly ok: true; readonly value: string }
  | {
      readonly ok: false;
      readonly reason: "empty" | "invalid_chars" | "too_long";
    };

export type VocabularyAddPlan =
  | {
      readonly addedCount: number;
      readonly addedTerms: readonly string[];
      readonly next: string[];
      readonly ok: true;
    }
  | {
      readonly ok: false;
      readonly reason:
        | "duplicate_only"
        | "empty"
        | "exceeds_limit"
        | "invalid_chars"
        | "limit_reached"
        | "too_long";
      readonly remaining?: number;
    };

export type VocabularyBatchParseResult =
  | { readonly candidates: readonly string[]; readonly ok: true }
  | {
      readonly ok: false;
      readonly reason: "empty" | "invalid_chars" | "too_long";
    };

export type SpokenLanguageTogglePlan =
  | { readonly next: string[]; readonly ok: true }
  | { readonly ok: false; readonly reason: "invalid_code" | "limit_reached" };

export type SpokenLanguageChangePlan =
  | { readonly changed: boolean; readonly next: string[]; readonly ok: true }
  | { readonly ok: false; readonly reason: "invalid_code" | "limit_reached" };

/**
 * Mirrors Go's rune-by-rune `strings.ToLower` (Unicode Simple_Lowercase_Mapping)
 * for standard scripts and everyday vocabulary terms: maps U+0130 (Latin
 * Capital Letter I With Dot Above) to "i" instead of "i\u0307" and iterates per
 * code point so context-sensitive Greek final sigma stays distinct ("ΟΣ" ->
 * "οσ", distinct from "ος"). Rare scalars added between Unicode table versions
 * (e.g. Go Unicode 17.0 vs. JS Unicode 18.0) may differ by runtime version;
 * existing stored siblings remain preserved intact by exact-match removal.
 */
export function goSimpleLowercase(value: string): string {
  let out = "";
  for (const ch of value) {
    out += ch === "\u0130" ? "i" : ch.toLowerCase();
  }
  return out;
}

export function normalizeVocabularyKey(term: string): string {
  return goSimpleLowercase(term.trim());
}

export function unicodeCodePointLength(value: string): number {
  return [...value].length;
}

/**
 * Single-pass O(n) check mirroring TeamHub `isDisallowedVocabularyRune`:
 * rejects ASCII controls (< 0x20, 0x7f), C1 controls (0x80..0x9f),
 * U+2028/U+2029 line/paragraph separators, and Unicode Cf format/bidi controls
 * tested one code point at a time with zero backtracking regex.
 */
export function hasDisallowedVocabularyChar(raw: string): boolean {
  for (const ch of raw) {
    const codePoint = ch.codePointAt(0);
    if (codePoint === undefined) return true;
    if (
      codePoint < 0x20 ||
      (codePoint >= 0x7f && codePoint <= 0x9f) ||
      codePoint === 0x2028 ||
      codePoint === 0x2029 ||
      SINGLE_FORMAT_CHAR_REGEX.test(ch)
    ) {
      return true;
    }
  }
  return false;
}

export function validateCustomVocabularyTerm(
  raw: string,
): TermValidationResult {
  if (hasDisallowedVocabularyChar(raw)) {
    return { ok: false, reason: "invalid_chars" };
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { ok: false, reason: "empty" };
  }
  if (unicodeCodePointLength(trimmed) > MAX_CUSTOM_VOCABULARY_TERM_RUNES) {
    return { ok: false, reason: "too_long" };
  }
  return { ok: true, value: trimmed };
}

export function isValidStrictLanguageCode(raw: string): boolean {
  const code = raw.trim();
  if (
    code.length < 2 ||
    code.length > 32 ||
    code === "auto" ||
    code === DEFAULT_SUMMARY_OUTPUT_LANGUAGE
  ) {
    return false;
  }
  return STRICT_LANGUAGE_CODE_REGEX.test(code);
}

export function isValidSummaryOutputLanguage(raw: string): boolean {
  const code = raw.trim();
  if (code === DEFAULT_SUMMARY_OUTPUT_LANGUAGE) {
    return true;
  }
  return isValidStrictLanguageCode(code);
}

/**
 * Sanitizes wire `custom_vocabulary` defensively while preserving distinct
 * server-stored entries verbatim (collapsing only exact string duplicates).
 * Never case-fold-deduplicates existing server entries against each other so
 * Unicode version drift between client and server can never silently drop
 * backend-valid vocabulary entries during unrelated edits.
 */
export function normalizeWireCustomVocabulary(raw: unknown): string[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const seenExact = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const checked = validateCustomVocabularyTerm(item);
    if (!checked.ok) continue;
    if (seenExact.has(checked.value)) continue;
    seenExact.add(checked.value);
    out.push(checked.value);
    if (out.length >= MAX_CUSTOM_VOCABULARY_TERMS) break;
  }
  return out;
}

export function normalizeWireSpokenLanguages(raw: unknown): string[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const code = item.trim();
    if (!isValidStrictLanguageCode(code)) continue;
    const key = code.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(code);
    if (out.length >= MAX_SPOKEN_LANGUAGES) break;
  }
  return out;
}

export function normalizeWireSummaryOutputLanguage(raw: unknown): string {
  if (typeof raw !== "string") {
    return DEFAULT_SUMMARY_OUTPUT_LANGUAGE;
  }
  const trimmed = raw.trim();
  return isValidSummaryOutputLanguage(trimmed)
    ? trimmed
    : DEFAULT_SUMMARY_OUTPUT_LANGUAGE;
}

export function normalizeWireWikiSuggestions(
  raw: unknown,
): NormalizedWikiSuggestion[] {
  if (typeof raw !== "object" || raw === null) {
    return [];
  }
  const list = (raw as { suggestions?: unknown }).suggestions;
  if (!Array.isArray(list)) {
    return [];
  }
  const seen = new Set<string>();
  const out: NormalizedWikiSuggestion[] = [];
  for (const entry of list) {
    if (typeof entry !== "object" || entry === null) continue;
    const record = entry as {
      already_in_vocabulary?: unknown;
      page_id?: unknown;
      page_title?: unknown;
      source_kind?: unknown;
      term?: unknown;
    };
    if (
      typeof record.term !== "string" ||
      typeof record.source_kind !== "string" ||
      !WIKI_SOURCE_KIND_SET.has(record.source_kind) ||
      typeof record.page_id !== "string" ||
      record.page_id.trim().length === 0
    ) {
      continue;
    }
    const checkedTerm = validateCustomVocabularyTerm(record.term);
    if (!checkedTerm.ok) continue;
    const key = normalizeVocabularyKey(checkedTerm.value);
    if (seen.has(key)) continue;
    seen.add(key);
    const pageTitle =
      typeof record.page_title === "string" &&
      record.page_title.trim().length > 0
        ? record.page_title.trim()
        : checkedTerm.value;
    out.push({
      alreadyInVocabulary: record.already_in_vocabulary === true,
      key,
      pageId: record.page_id.trim(),
      pageTitle,
      sourceKind: record.source_kind as WikiSuggestionSourceKind,
      term: checkedTerm.value,
    });
    if (out.length >= MAX_CUSTOM_VOCABULARY_TERMS) break;
  }
  return out;
}

export function splitVocabularyDraft(rawInput: string): string[] {
  return rawInput
    .split(BATCH_SEPARATOR_REGEX)
    .filter((segment) => segment.length > 0);
}

/**
 * Validates candidate terms and deduplicates only within the batch itself so
 * render-time preflight never drops terms against a potentially stale cached
 * vocabulary list while an earlier removal is in flight.
 */
export function parseVocabularyCandidatesBatch(
  rawCandidates: readonly string[],
): VocabularyBatchParseResult {
  const seen = new Set<string>();
  const candidates: string[] = [];
  for (const rawCandidate of rawCandidates) {
    const checked = validateCustomVocabularyTerm(rawCandidate);
    if (!checked.ok) {
      if (checked.reason === "empty") continue;
      return { ok: false, reason: checked.reason };
    }
    const key = normalizeVocabularyKey(checked.value);
    if (seen.has(key)) continue;
    seen.add(key);
    candidates.push(checked.value);
  }
  if (candidates.length === 0) {
    return { ok: false, reason: "empty" };
  }
  return { candidates, ok: true };
}

export function parseVocabularyDraftBatch(
  rawInput: string,
): VocabularyBatchParseResult {
  if (rawInput.trim().length === 0) {
    if (hasDisallowedVocabularyChar(rawInput.replace(/[\r\n]/gu, ""))) {
      return { ok: false, reason: "invalid_chars" };
    }
    return { ok: false, reason: "empty" };
  }
  return parseVocabularyCandidatesBatch(splitVocabularyDraft(rawInput));
}

export function planVocabularyMerge(
  existing: readonly string[],
  candidates: readonly string[],
): VocabularyAddPlan {
  const normalizedExisting = normalizeWireCustomVocabulary(existing);
  const existingKeys = new Set(
    normalizedExisting.map((term) => normalizeVocabularyKey(term)),
  );
  const pendingKeys = new Set<string>();
  const validCandidates: string[] = [];
  let sawAnyNonBlank = false;

  for (const rawCandidate of candidates) {
    const checked = validateCustomVocabularyTerm(rawCandidate);
    if (!checked.ok) {
      if (checked.reason === "empty") {
        continue;
      }
      return { ok: false, reason: checked.reason };
    }
    sawAnyNonBlank = true;
    const key = normalizeVocabularyKey(checked.value);
    if (existingKeys.has(key) || pendingKeys.has(key)) {
      continue;
    }
    pendingKeys.add(key);
    validCandidates.push(checked.value);
  }

  if (!sawAnyNonBlank) {
    return { ok: false, reason: "empty" };
  }
  if (validCandidates.length === 0) {
    return { ok: false, reason: "duplicate_only" };
  }

  const remaining = Math.max(
    0,
    MAX_CUSTOM_VOCABULARY_TERMS - normalizedExisting.length,
  );
  if (remaining === 0) {
    return { ok: false, reason: "limit_reached", remaining: 0 };
  }
  if (validCandidates.length > remaining) {
    return { ok: false, reason: "exceeds_limit", remaining };
  }

  return {
    addedCount: validCandidates.length,
    addedTerms: validCandidates,
    next: [...normalizedExisting, ...validCandidates],
    ok: true,
  };
}

export function planVocabularyAddition(
  existing: readonly string[],
  rawInput: string,
): VocabularyAddPlan {
  if (rawInput.trim().length === 0) {
    if (hasDisallowedVocabularyChar(rawInput.replace(/[\r\n]/gu, ""))) {
      return { ok: false, reason: "invalid_chars" };
    }
    return { ok: false, reason: "empty" };
  }
  return planVocabularyMerge(existing, splitVocabularyDraft(rawInput));
}

/**
 * Removes ONLY the exact targeted vocabulary entry (no normalized-key fallback)
 * so repeated removals of an already-deleted term never delete a distinct
 * server-valid sibling that collides under local Unicode case-folding.
 */
export function removeVocabularyTerm(
  existing: readonly string[],
  termToRemove: string,
): string[] {
  return normalizeWireCustomVocabulary(existing).filter(
    (term) => term !== termToRemove,
  );
}

/**
 * Checks whether two normalized vocabulary lists contain the exact same set of
 * string entries (used to verify Clear All against the snapshot confirmed by
 * the user).
 */
export function haveSameVocabularyTerms(
  left: readonly string[],
  right: readonly string[],
): boolean {
  const normalizedLeft = normalizeWireCustomVocabulary(left);
  const normalizedRight = normalizeWireCustomVocabulary(right);
  if (normalizedLeft.length !== normalizedRight.length) {
    return false;
  }
  const rightSet = new Set(normalizedRight);
  for (const term of normalizedLeft) {
    if (!rightSet.has(term)) {
      return false;
    }
  }
  return true;
}

export function planSpokenLanguageChange(
  current: readonly string[],
  code: string,
  desiredSelected: boolean,
): SpokenLanguageChangePlan {
  const trimmed = code.trim();
  if (!isValidStrictLanguageCode(trimmed)) {
    return { ok: false, reason: "invalid_code" };
  }
  const normalizedCurrent = normalizeWireSpokenLanguages(current);
  const targetKey = trimmed.toLowerCase();
  const existingIndex = normalizedCurrent.findIndex(
    (item) => item.toLowerCase() === targetKey,
  );
  if (desiredSelected) {
    if (existingIndex >= 0) {
      return { changed: false, next: normalizedCurrent, ok: true };
    }
    if (normalizedCurrent.length >= MAX_SPOKEN_LANGUAGES) {
      return { ok: false, reason: "limit_reached" };
    }
    return {
      changed: true,
      next: [...normalizedCurrent, trimmed],
      ok: true,
    };
  }
  if (existingIndex < 0) {
    return { changed: false, next: normalizedCurrent, ok: true };
  }
  return {
    changed: true,
    next: normalizedCurrent.filter((_, index) => index !== existingIndex),
    ok: true,
  };
}

export function planSpokenLanguageToggle(
  current: readonly string[],
  code: string,
): SpokenLanguageTogglePlan {
  const trimmed = code.trim();
  if (!isValidStrictLanguageCode(trimmed)) {
    return { ok: false, reason: "invalid_code" };
  }
  const normalizedCurrent = normalizeWireSpokenLanguages(current);
  const targetKey = trimmed.toLowerCase();
  const currentlySelected = normalizedCurrent.some(
    (item) => item.toLowerCase() === targetKey,
  );
  const plan = planSpokenLanguageChange(
    normalizedCurrent,
    trimmed,
    !currentlySelected,
  );
  if (!plan.ok) {
    return plan;
  }
  return { next: plan.next, ok: true };
}

export function availableWikiSourceKinds(
  suggestions: readonly NormalizedWikiSuggestion[],
): WikiSuggestionSourceKind[] {
  const present = new Set<WikiSuggestionSourceKind>();
  for (const item of suggestions) {
    present.add(item.sourceKind);
  }
  return WIKI_SOURCE_KINDS.filter((kind) => present.has(kind));
}

function matchesWikiNeedle(
  item: NormalizedWikiSuggestion,
  needle: string,
): boolean {
  return (
    goSimpleLowercase(item.term).includes(needle) ||
    goSimpleLowercase(item.pageTitle).includes(needle)
  );
}

export function filterWikiSuggestions(
  suggestions: readonly NormalizedWikiSuggestion[],
  filter: {
    readonly query: string;
    readonly sourceKind: "all" | WikiSuggestionSourceKind;
  },
): NormalizedWikiSuggestion[] {
  const needle = goSimpleLowercase(filter.query.trim());
  const out: NormalizedWikiSuggestion[] = [];
  for (const item of suggestions) {
    if (filter.sourceKind !== "all" && item.sourceKind !== filter.sourceKind) {
      continue;
    }
    if (needle.length > 0 && !matchesWikiNeedle(item, needle)) {
      continue;
    }
    out.push(item);
  }
  return out;
}

export function remainingVocabularySlots(existingCount: number): number {
  return Math.max(0, MAX_CUSTOM_VOCABULARY_TERMS - Math.max(0, existingCount));
}
