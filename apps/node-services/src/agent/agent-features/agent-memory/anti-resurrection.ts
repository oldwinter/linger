import { sha256Hex } from "@linger/service-kit/node";

const HEADING = /^## +(.*\S)\s*$/u;
const DOC_TITLE = /^# +\S/u;
const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})(.*)$/u;
const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/u;

/** 14-day (336h) window during which retired/forgotten lines resist resurrection. */
export const ANTI_RESURRECTION_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;

/** Similarity threshold at or above which a candidate matches a retired line. */
export const RETIRED_SIMILARITY_THRESHOLD = 0.8;

/** Fresh evidence grounding score required to allow re-adding a retired line. */
export const GROUNDING_EVIDENCE_THRESHOLD = 0.5;

const STOP_WORDS = new Set([
  "the",
  "and",
  "for",
  "with",
  "that",
  "this",
  "from",
  "into",
  "onto",
  "over",
  "under",
  "about",
  "after",
  "before",
  "when",
  "where",
  "what",
  "which",
  "while",
  "were",
  "was",
  "are",
  "has",
  "have",
  "had",
  "been",
  "being",
  "will",
  "would",
  "should",
  "could",
  "can",
  "not",
  "but",
  "all",
  "any",
  "our",
  "your",
  "their",
  "its",
  "they",
  "them",
  "then",
  "than",
  "also",
  "just",
  "only",
  "very",
  "user",
  "agent",
  "human",
  "note",
]);

/**
 * Tracks CommonMark fenced code block state across lines. Closing fences must
 * use the same fence character, be at least as long as the opening fence, and
 * carry no trailing info string; backtick opening fences forbid backticks in
 * their info string.
 */
export function nextFenceState(
  line: string,
  currentFence: string | undefined,
): { readonly fence: string | undefined; readonly isFenceLine: boolean } {
  if (currentFence !== undefined) {
    const closeMarker = FENCE_CLOSE.exec(line)?.[1];
    if (
      closeMarker &&
      closeMarker[0] === currentFence[0] &&
      closeMarker.length >= currentFence.length
    ) {
      return { fence: undefined, isFenceLine: true };
    }
    return { fence: currentFence, isFenceLine: false };
  }
  const openMatch = FENCE_OPEN.exec(line);
  if (!openMatch) return { fence: undefined, isFenceLine: false };
  const marker = openMatch[1]!;
  const info = openMatch[2] ?? "";
  if (marker[0] === "`" && info.includes("`")) {
    return { fence: undefined, isFenceLine: false };
  }
  return { fence: marker, isFenceLine: true };
}

/**
 * Exact line key preserving leading indentation, exact bullet marker, and all
 * internal whitespace (including consecutive spaces inside inline code). Only
 * strips trailing CR and trailing horizontal whitespace.
 */
export function exactPreservedLineKey(line: string): string {
  const withoutTrailing = line.replace(/\r$/u, "").replace(/[ \t]+$/u, "");
  return withoutTrailing.trim().length > 0 ? withoutTrailing : "";
}

/** Normalizes a durable memory line for resilient identity comparison. */
export function normalizeMemoryLine(line: string): string {
  return line.trim().replace(/\s+/gu, " ");
}

function isDurableLine(line: string, inFence: boolean): boolean {
  if (inFence) return false;
  const trimmed = line.trim();
  if (!trimmed) return false;
  if (HEADING.test(line) || DOC_TITLE.test(line)) return false;
  return true;
}

/** One active entry in the 14-day retired-line anti-resurrection ledger. */
export interface RetiredMemoryEntry {
  readonly normalized_text: string;
  readonly fingerprint: string;
  readonly reason: "retired" | "forgotten" | "salvaged";
  readonly retired_at: string;
  readonly expires_at: string;
}

/** One candidate line blocked by the 14-day anti-resurrection guard. */
export interface BlockedResurrection {
  readonly section: string;
  readonly line: string;
  readonly matchedRetiredText: string;
  readonly similarity: number;
  readonly groundingScore: number;
  readonly reason: RetiredMemoryEntry["reason"];
}

/** Outcome of filtering newly added lines against the 14-day retired ledger. */
export interface AntiResurrectionResult {
  readonly markdown: string;
  readonly blocked: readonly BlockedResurrection[];
}

/**
 * Strips structural Markdown list markers, date stamps, and source suffixes so
 * similarity comparison focuses on the factual payload of a memory line.
 */
export function canonicalSimilarityText(raw: string): string {
  return raw
    .normalize("NFKC")
    .trim()
    .replace(/^[-*•]\s+/u, "")
    .replace(/^\d{4}-\d{2}-\d{2}\s+/u, "")
    .replace(/\s*·\s*from:\s*.*$/iu, "")
    .replace(/\s*\[\d{4}-\d{2}-\d{2}[^\]]*\]\s*$/u, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
}

/**
 * Computes a stable 64-char SHA-256 persistence fingerprint for a durable
 * memory line, preserving punctuation, symbols, bullet markers, indentation,
 * and internal whitespace so distinct facts (e.g. `C` vs `C++`) never collide.
 */
export function memoryLineFingerprint(line: string): string {
  const exact = exactPreservedLineKey(line);
  return sha256Hex(exact || line);
}

/**
 * Computes the legacy pre-exact semantic fingerprint (`origin/main` formula:
 * punctuation-stripped NFKC canonical text SHA-256) for read-side
 * compatibility with persisted retired entries written by older versions.
 */
export function legacyMemoryLineFingerprint(line: string): string {
  return sha256Hex(canonicalSimilarityText(line) || normalizeMemoryLine(line));
}

const LEADING_BULLET = /^([ \t]*)(?:([-*•])([ \t]+))?(.*)$/u;

function candidateMatchFingerprints(line: string): Set<string> {
  const exact = exactPreservedLineKey(line);
  const base = exact || line;
  const fps = new Set<string>([
    memoryLineFingerprint(base),
    legacyMemoryLineFingerprint(line),
  ]);
  const match = LEADING_BULLET.exec(base);
  if (match) {
    const indent = match[1] ?? "";
    const sep = match[3] ?? " ";
    const body = match[4] ?? "";
    if (body.length > 0) {
      const prefixes = indent ? [indent, ""] : [""];
      const seps = sep === " " ? [" "] : [sep, " "];
      for (const prefix of prefixes) {
        fps.add(memoryLineFingerprint(`${prefix}${body}`));
        for (const s of seps) {
          fps.add(memoryLineFingerprint(`${prefix}-${s}${body}`));
          fps.add(memoryLineFingerprint(`${prefix}*${s}${body}`));
          fps.add(memoryLineFingerprint(`${prefix}•${s}${body}`));
        }
      }
    }
  }
  return fps;
}

/**
 * Evaluates a single newly introduced durable line against active retired
 * entries. Returns a `BlockedResurrection` when the candidate matches an
 * active retired entry (via exact, bullet-marker-equivalent, legacy semantic
 * fingerprint, or token similarity) without sufficient fresh grounding.
 */
export function matchResurrectedMemoryLine(
  line: string,
  section: string,
  activeEntries: readonly RetiredMemoryEntry[],
  freshEvidenceTexts: readonly string[],
  options: {
    readonly similarityThreshold?: number;
    readonly groundingThreshold?: number;
  } = {},
): BlockedResurrection | undefined {
  if (activeEntries.length === 0) return undefined;
  const simThreshold =
    options.similarityThreshold ?? RETIRED_SIMILARITY_THRESHOLD;
  const groundThreshold =
    options.groundingThreshold ?? GROUNDING_EVIDENCE_THRESHOLD;

  const candidateFps = candidateMatchFingerprints(line);
  let bestMatch:
    | { readonly entry: RetiredMemoryEntry; readonly similarity: number }
    | undefined;
  for (const entry of activeEntries) {
    const similarity = candidateFps.has(entry.fingerprint)
      ? 1
      : memoryLineSimilarity(line, entry.normalized_text);
    if (similarity >= simThreshold) {
      if (!bestMatch || similarity > bestMatch.similarity) {
        bestMatch = { entry, similarity };
      }
    }
  }
  if (!bestMatch) return undefined;
  const groundingScore = evidenceGroundingScore(line, freshEvidenceTexts);
  if (groundingScore >= groundThreshold) return undefined;
  return {
    section,
    line,
    matchedRetiredText: bestMatch.entry.normalized_text,
    similarity: bestMatch.similarity,
    groundingScore,
    reason: bestMatch.entry.reason,
  };
}

function similarityTokens(raw: string): Set<string> {
  const canonical = canonicalSimilarityText(raw);
  const tokens = new Set<string>();
  if (!canonical) return tokens;
  for (const part of canonical.split(" ")) {
    if (!part) continue;
    if (/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(part)) {
      const chars = [...part];
      if (chars.length === 1) {
        tokens.add(chars[0]!);
      } else {
        for (let i = 0; i < chars.length - 1; i += 1) {
          tokens.add(`${chars[i]!}${chars[i + 1]!}`);
        }
      }
    } else if (part.length >= 2) {
      tokens.add(part);
    }
  }
  return tokens;
}

/**
 * Computes deterministic Sørensen-Dice token similarity in `[0, 1]` between
 * two memory lines after stripping bullets, date prefixes, and source tags.
 */
export function memoryLineSimilarity(a: string, b: string): number {
  const normA = canonicalSimilarityText(a);
  const normB = canonicalSimilarityText(b);
  if (!normA || !normB) return 0;
  if (normA === normB) return 1;
  const tokensA = similarityTokens(normA);
  const tokensB = similarityTokens(normB);
  if (tokensA.size === 0 || tokensB.size === 0) return 0;
  let overlap = 0;
  for (const token of tokensA) {
    if (tokensB.has(token)) overlap += 1;
  }
  return (2 * overlap) / (tokensA.size + tokensB.size);
}

/**
 * Computes how strongly `freshEvidenceTexts` grounds `candidateLine` on `[0, 1]`
 * as the fraction of the candidate's distinctive content tokens present in the
 * fresh evidence corpus.
 */
export function evidenceGroundingScore(
  candidateLine: string,
  freshEvidenceTexts: readonly string[],
): number {
  if (freshEvidenceTexts.length === 0) return 0;
  const rawTokens = [...similarityTokens(candidateLine)];
  if (rawTokens.length === 0) return 0;
  const distinctive = rawTokens.filter((token) => !STOP_WORDS.has(token));
  const targetTokens = distinctive.length > 0 ? distinctive : rawTokens;

  const evidenceTokenSet = new Set<string>();
  for (const text of freshEvidenceTexts) {
    for (const token of similarityTokens(text)) {
      evidenceTokenSet.add(token);
    }
  }
  if (evidenceTokenSet.size === 0) return 0;

  let matched = 0;
  for (const token of targetTokens) {
    if (evidenceTokenSet.has(token)) matched += 1;
  }
  return matched / targetTokens.length;
}

/** Filters active non-expired retired entries within the 14-day window. */
export function activeRetiredEntries(
  entries: readonly RetiredMemoryEntry[] | undefined,
  nowMs = Date.now(),
): RetiredMemoryEntry[] {
  if (!entries || entries.length === 0) return [];
  const cutoffMs = nowMs - ANTI_RESURRECTION_WINDOW_MS;
  return entries.filter((entry) => {
    const expiresMs = Date.parse(entry.expires_at);
    const retiredMs = Date.parse(entry.retired_at);
    if (Number.isFinite(expiresMs) && expiresMs <= nowMs) return false;
    if (Number.isFinite(retiredMs) && retiredMs < cutoffMs) return false;
    return entry.normalized_text.trim().length > 0;
  });
}

/** Maximum UTF-8 byte length accepted by TeamHub for retired_entries[].normalized_text. */
export const MAX_RETIRED_ENTRY_TEXT_BYTES = 2_000;

function truncateUtf8Bytes(value: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (Buffer.byteLength(value, "utf8") <= maxBytes) return value;
  let low = 0;
  let high = value.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (Buffer.byteLength(value.slice(0, mid), "utf8") <= maxBytes) low = mid;
    else high = mid - 1;
  }
  let end = low;
  if (end > 0) {
    const lastCode = value.charCodeAt(end - 1);
    if (lastCode >= 0xd800 && lastCode <= 0xdbff) end -= 1;
  }
  return value.slice(0, end);
}

/** Builds a 14-day retired-entry record for persistence in TeamHub. */
export function makeRetiredMemoryEntry(
  line: string,
  reason: RetiredMemoryEntry["reason"],
  nowMs = Date.now(),
): RetiredMemoryEntry {
  const exact = exactPreservedLineKey(line);
  const storedText = exact.trim() || line.trim();
  return {
    normalized_text: truncateUtf8Bytes(
      storedText,
      MAX_RETIRED_ENTRY_TEXT_BYTES,
    ),
    fingerprint: memoryLineFingerprint(exact || storedText),
    reason,
    retired_at: new Date(nowMs).toISOString(),
    expires_at: new Date(nowMs + ANTI_RESURRECTION_WINDOW_MS).toISOString(),
  };
}

/**
 * 14-day Anti-Resurrection Guard:
 * Inspects durable lines newly added in `candidateMarkdown` (absent from
 * `baselineMarkdown`). Uses a two-phase exact-key reservation pass first so
 * unchanged (or guardrail-restored) baseline lines always keep their 1-for-1
 * slot and can never be stolen by an earlier modified or resurrected variant.
 * Any remaining unreserved line that closely matches (`similarity >= 0.8`) a
 * line retired, forgotten, or salvaged within the last 14 days AND lacks
 * strong fresh grounding (`grounding < 0.5`) in `freshEvidenceTexts` is
 * automatically stripped so retired memory never creeps back in.
 */
export function filterResurrectedMemoryLines(
  baselineMarkdown: string,
  candidateMarkdown: string,
  retiredEntries: readonly RetiredMemoryEntry[] | undefined,
  freshEvidenceTexts: readonly string[],
  options: {
    readonly nowMs?: number;
    readonly similarityThreshold?: number;
    readonly groundingThreshold?: number;
  } = {},
): AntiResurrectionResult {
  const active = activeRetiredEntries(retiredEntries, options.nowMs);
  if (active.length === 0 || !candidateMarkdown.trim()) {
    return { markdown: candidateMarkdown, blocked: [] };
  }
  const simThreshold =
    options.similarityThreshold ?? RETIRED_SIMILARITY_THRESHOLD;
  const groundThreshold =
    options.groundingThreshold ?? GROUNDING_EVIDENCE_THRESHOLD;

  // Count exact baseline durable lines per section (preserving indentation,
  // bullet marker, and internal whitespace).
  const baselineBySection = new Map<string, Map<string, number>>();
  {
    let fence: string | undefined;
    let section = "";
    for (const line of baselineMarkdown.split("\n")) {
      const state = nextFenceState(line, fence);
      fence = state.fence;
      if (state.isFenceLine || fence !== undefined) continue;
      const headingMatch = HEADING.exec(line);
      if (headingMatch?.[1]) {
        section = headingMatch[1].trim();
        continue;
      }
      if (!isDurableLine(line, false)) continue;
      const key = exactPreservedLineKey(line);
      if (!key) continue;
      let bucket = baselineBySection.get(section);
      if (!bucket) {
        bucket = new Map<string, number>();
        baselineBySection.set(section, bucket);
      }
      bucket.set(key, (bucket.get(key) ?? 0) + 1);
    }
  }

  interface CandidateLineInfo {
    readonly index: number;
    readonly line: string;
    readonly section: string;
    readonly durable: boolean;
    readonly exactKey: string;
  }
  const candidateLines = candidateMarkdown.split("\n");
  const parsedCandidate: CandidateLineInfo[] = [];
  {
    let fence: string | undefined;
    let section = "";
    for (let i = 0; i < candidateLines.length; i += 1) {
      const line = candidateLines[i]!;
      const state = nextFenceState(line, fence);
      fence = state.fence;
      if (state.isFenceLine || fence !== undefined) {
        parsedCandidate.push({
          index: i,
          line,
          section,
          durable: false,
          exactKey: "",
        });
        continue;
      }
      const headingMatch = HEADING.exec(line);
      if (headingMatch?.[1]) {
        section = headingMatch[1].trim();
        parsedCandidate.push({
          index: i,
          line,
          section,
          durable: false,
          exactKey: "",
        });
        continue;
      }
      if (!isDurableLine(line, false)) {
        parsedCandidate.push({
          index: i,
          line,
          section,
          durable: false,
          exactKey: "",
        });
        continue;
      }
      parsedCandidate.push({
        index: i,
        line,
        section,
        durable: true,
        exactKey: exactPreservedLineKey(line),
      });
    }
  }

  // Phase 1A: reserve exact same-section baseline lines 1-for-1 before
  // inspecting any modified or resurrected variants.
  const reservedAsBaseline = new Set<number>();
  for (const item of parsedCandidate) {
    if (!item.durable || !item.exactKey) continue;
    const bucket = baselineBySection.get(item.section);
    const remaining = bucket?.get(item.exactKey) ?? 0;
    if (remaining > 0) {
      bucket!.set(item.exactKey, remaining - 1);
      reservedAsBaseline.add(item.index);
    }
  }

  // Phase 1B: reserve exact cross-section moves from any unconsumed baseline slots.
  const remainingBaselineGlobal = new Map<string, number>();
  for (const bucket of baselineBySection.values()) {
    for (const [key, count] of bucket.entries()) {
      if (count > 0) {
        remainingBaselineGlobal.set(
          key,
          (remainingBaselineGlobal.get(key) ?? 0) + count,
        );
      }
    }
  }
  if (remainingBaselineGlobal.size > 0) {
    for (const item of parsedCandidate) {
      if (
        !item.durable ||
        !item.exactKey ||
        reservedAsBaseline.has(item.index)
      ) {
        continue;
      }
      const remaining = remainingBaselineGlobal.get(item.exactKey) ?? 0;
      if (remaining > 0) {
        remainingBaselineGlobal.set(item.exactKey, remaining - 1);
        reservedAsBaseline.add(item.index);
      }
    }
  }

  // Phase 2: evaluate ONLY unreserved lines against the retired ledger.
  const kept: string[] = [];
  const blocked: BlockedResurrection[] = [];

  for (const item of parsedCandidate) {
    if (!item.durable || reservedAsBaseline.has(item.index)) {
      kept.push(item.line);
      continue;
    }

    const blockedEntry = matchResurrectedMemoryLine(
      item.line,
      item.section,
      active,
      freshEvidenceTexts,
      {
        similarityThreshold: simThreshold,
        groundingThreshold: groundThreshold,
      },
    );
    if (blockedEntry) {
      blocked.push(blockedEntry);
      continue;
    }
    kept.push(item.line);
  }

  if (blocked.length === 0) {
    return { markdown: candidateMarkdown, blocked: [] };
  }
  return {
    markdown: kept.join("\n"),
    blocked,
  };
}
