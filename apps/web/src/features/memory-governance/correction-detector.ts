import { normalizePermanentRule } from "@/features/helpers/helper-brief";

export type PreferenceBucketId =
  | "concise_replies"
  | "no_bullets"
  | "lead_with_conclusion"
  | "confirm_before_external"
  | "no_fabricate_data"
  | "no_ai_tone"
  | "no_emoji"
  | "use_chinese"
  | "use_english"
  | "use_table"
  | "cite_sources"
  | "casual_tone"
  | "formal_tone"
  | "no_delete_files";

export interface ConversationMessageSample {
  readonly id: string;
  readonly authorId: string;
  readonly body: string;
  readonly kind?: string;
}

export interface CorrectionRuleSuggestion {
  readonly fingerprint: string;
  readonly count: number;
  readonly bucketId?: PreferenceBucketId;
  readonly suggestedRule: string;
  readonly matchedExcerpts: readonly string[];
  readonly latestMessageId: string;
}

export interface DetectRepeatedCorrectionsInput {
  readonly messages: readonly ConversationMessageSample[];
  readonly currentActorId: string;
  readonly existingRules?: readonly string[];
  readonly dismissedFingerprints?: ReadonlySet<string>;
  readonly minOccurrences?: number;
  /** Optional localized text resolver for semantic preference buckets. */
  readonly formatBucketRule?: (bucketId: PreferenceBucketId) => string;
}

const DEFAULT_BUCKET_RULES: Record<PreferenceBucketId, string> = {
  concise_replies: "Keep replies concise and skip long walls of text.",
  no_bullets: "Write in short natural paragraphs instead of bullet lists.",
  lead_with_conclusion:
    "Lead with the direct conclusion first before giving details.",
  confirm_before_external:
    "Never send or publish anything externally without my explicit confirmation.",
  no_fabricate_data:
    "Never fabricate numbers, facts, or sources; state clearly when uncertain.",
  no_ai_tone:
    "Write naturally without stiff AI filler phrases or robotic transitions.",
  no_emoji: "Avoid using emoji in replies.",
  use_chinese: "Reply in Simplified Chinese unless asked otherwise.",
  use_english: "Reply in English unless asked otherwise.",
  use_table: "Present comparisons as a compact Markdown table.",
  cite_sources: "Always cite the exact source when referencing notes or data.",
  casual_tone: "Use a direct, casual tone instead of stiff formal wording.",
  formal_tone: "Use a clear, formal professional tone.",
  no_delete_files: "Never delete or overwrite original files without approval.",
};

// All CJK literals use Unicode escapes to comply with repository English-only lint.
const CORRECTION_CUE_PATTERN =
  /(?:\b(?:don'?t|do\s+not|stop|never|always|remember\s+to|from\s+now\s+on|next\s+time|instead\s+of|too\s+long|too\s+wordy|too\s+verbose|too\s+formal|shorter|more\s+concise|keep\s+it\s+short|avoid|no\s+more|again|i\s+told\s+you|i\s+already\s+said|please\s+use|switch\s+to|reply\s+in|respond\s+in)\b|\u4e0d\u8981|\u522b\u518d|\u522b\u7528|\u522b\u53d1|\u522b\u5220|\u522b\u5199|\u7edd\u4e0d|\u7edd\u5bf9\u4e0d|\u8bb0\u4f4f|\u4ee5\u540e|\u4e0b\u6b21|\u4e0b\u56de|\u592a\u957f|\u592a\u5570\u55e6|\u7b80\u6d01|\u77ed\u4e00\u70b9|\u6539\u6210|\u6362\u6210|\u6211\u8bf4\u8fc7|\u518d\u8bf4\u4e00\u904d|\u53c8\u6765|\u53c8\u7528|\u7edf\u4e00\u7528|\u5148\u8bf4\u7ed3\u8bba|\u76f4\u63a5\u8bf4\u7ed3\u8bba|\u5148\u786e\u8ba4|\u5148\u95ee\u6211|\u5c11\u7528|\u7528\u4e2d\u6587|\u7528\u82f1\u6587)/iu;

const BUCKET_PATTERNS: readonly (readonly [PreferenceBucketId, RegExp])[] = [
  [
    "concise_replies",
    /(?:\b(?:too\s+long|too\s+wordy|too\s+verbose|keep\s+(?:it|replies?)\s+short|more\s+concise|be\s+concise|shorter\s+repl|trim\s+it\s+down)\b|\u592a\u957f|\u592a\u5570\u55e6|\u7b80\u6d01|\u77ed\u4e00\u70b9|\u7cbe\u7b80|\u5c11\u5199\u4e00\u70b9|\u4e0d\u8981\u5199\u90a3\u4e48\u957f)/iu,
  ],
  [
    "no_bullets",
    /(?:\b(?:no\s+bullet|stop\s+using\s+bullet|don'?t\s+use\s+bullet|without\s+bullet|avoid\s+bullet|plain\s+paragraphs?\s+instead)\b|\u4e0d\u8981\u7528\u5217\u8868|\u522b\u7528\u5217\u8868|\u4e0d\u8981\u5206\u70b9|\u522b\u5206\u70b9|\u7528\u81ea\u7136\u6bb5\u843d)/iu,
  ],
  [
    "lead_with_conclusion",
    /(?:\b(?:lead\s+with\s+(?:the\s+)?(?:conclusion|answer|decision)|conclusion\s+first|bottom\s+line\s+first|tl;?dr\s+first)\b|\u5148\u8bf4\u7ed3\u8bba|\u76f4\u63a5\u8bf4\u7ed3\u8bba|\u7ed3\u8bba\u653e\u6700\u524d\u9762|\u5148\u7ed9\u7ed3\u8bba)/iu,
  ],
  [
    "confirm_before_external",
    /(?:\b(?:confirm\s+before\s+send|ask\s+(?:me\s+)?before\s+send|don'?t\s+send\s+without|never\s+send\s+without|approval\s+before\s+(?:send|publish))\b|\u672a\u7ecf\u786e\u8ba4\u7edd\u4e0d\u5916\u53d1|\u53d1\u9001\u524d\u5148\u786e\u8ba4|\u5916\u53d1\u524d\u5148\u95ee\u6211|\u522b\u76f4\u63a5\u53d1|\u4e0d\u8981\u76f4\u63a5\u53d1\u9001)/iu,
  ],
  [
    "no_fabricate_data",
    /(?:\b(?:don'?t\s+(?:make\s+up|fabricate|hallucinate|invent)|never\s+(?:make\s+up|fabricate|invent)\s+(?:data|numbers|stats|sources))\b|\u4e0d\u8981\u7f16\u9020|\u522b\u7f16\u9020|\u7edd\u4e0d\u865a\u6784|\u4e0d\u8981\u865a\u6784|\u522b\u778e\u7f16)/iu,
  ],
  [
    "no_ai_tone",
    /(?:\b(?:ai\s+(?:tone|slop|cliche|sound)|stop\s+sounding\s+like\s+(?:an?\s+)?ai|less\s+robotic|too\s+robotic|no\s+filler)\b|ai\u8154|ai\u5473|\u592a\u50cfai|\u522b\u50cf\u673a\u5668\u4eba|\u8bf4\u4eba\u8bdd|\u53bb\u9664ai\u8154)/iu,
  ],
  [
    "no_emoji",
    /(?:\b(?:no\s+emoji|don'?t\s+use\s+emoji|stop\s+using\s+emoji|without\s+emoji|avoid\s+emoji)\b|\u4e0d\u8981\u7528\u8868\u60c5|\u522b\u7528\u8868\u60c5|\u4e0d\u8981\u52a0emoji|\u522b\u52a0emoji|\u4e0d\u8981emoji)/iu,
  ],
  [
    "use_chinese",
    /(?:\b(?:reply|respond|write|answer|speak)\s+in\s+chinese\b|\u7528\u4e2d\u6587(?:\u56de\u590d|\u5199|\u8bf4|\u56de\u7b54)?|\u8bf7\u8bf4\u4e2d\u6587|\u6539\u6210\u4e2d\u6587)/iu,
  ],
  [
    "use_english",
    /(?:\b(?:reply|respond|write|answer|speak)\s+in\s+english\b|\u7528\u82f1\u6587(?:\u56de\u590d|\u5199|\u8bf4|\u56de\u7b54)?|\u6539\u6210\u82f1\u6587)/iu,
  ],
  [
    "use_table",
    /(?:\b(?:use\s+a\s+table|format\s+as\s+a\s+table|in\s+a\s+table|markdown\s+table)\b|\u7528\u8868\u683c|\u6539\u6210\u8868\u683c|\u5217\u6210\u8868\u683c)/iu,
  ],
  [
    "cite_sources",
    /(?:\b(?:cite\s+(?:your\s+)?sources?|include\s+sources?|link\s+(?:the\s+)?source|always\s+cite)\b|\u6807\u6ce8\u6765\u6e90|\u9644\u4e0a\u6765\u6e90|\u5199\u6e05\u6765\u6e90|\u5f15\u7528\u539f\u6587)/iu,
  ],
  [
    "casual_tone",
    /(?:\b(?:too\s+formal|more\s+casual|less\s+formal|casual\s+tone|relaxed\s+tone)\b|\u592a\u6b63\u5f0f|\u53e3\u8bed\u5316\u4e00\u70b9|\u968f\u610f\u4e00\u70b9|\u522b\u90a3\u4e48\u5ba2\u5957|\u4e0d\u8981\u592a\u5ba2\u6c14)/iu,
  ],
  [
    "formal_tone",
    /(?:\b(?:more\s+formal|formal\s+tone|professional\s+tone|less\s+casual)\b|\u6b63\u5f0f\u4e00\u70b9|\u4e13\u4e1a\u4e00\u70b9|\u4e66\u9762\u4e00\u70b9)/iu,
  ],
  [
    "no_delete_files",
    /(?:\b(?:don'?t\s+delete|never\s+delete|do\s+not\s+overwrite)\s+(?:original\s+)?files?\b|\u4e0d\u8981\u5220\u539f\u6587\u4ef6|\u7edd\u4e0d\u5220\u9664\u539f\u6587\u4ef6|\u522b\u8986\u76d6\u539f\u6587\u4ef6)/iu,
  ],
];

const LEAD_IN_FILLER_PATTERN =
  /^(?:(?:hey|hi|again|please|pls|remember|i\s+told\s+you|i\s+already\s+said|as\s+i\s+said|one\s+more\s+time|\u518d\u8bf4\u4e00\u904d|\u6211\u8bf4\u8fc7\u4e86?|\u6211\u521a\u624d\u8bf4\u4e86?|\u53c8\u6765\u4e86?|\u9ebb\u70e6|\u8bf7|\u8bb0\u4f4f|\u4ee5\u540e|\u4e0b\u6b21)[,\uFF0C:\uFF1A!\uFF01\s]*)+/iu;

const EN_STOPWORDS = new Set([
  "the",
  "and",
  "for",
  "that",
  "this",
  "with",
  "from",
  "your",
  "you",
  "please",
  "again",
  "just",
  "make",
  "sure",
  "told",
  "said",
  "already",
  "when",
  "into",
  "have",
  "will",
  "about",
  "they",
  "them",
  "next",
  "time",
  "remember",
  "always",
]);

function stripCorrectionLeadIn(text: string): string {
  const cleaned = text
    .replace(/\r\n?/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(LEAD_IN_FILLER_PATTERN, "")
    .trim();
  return cleaned || text.trim();
}

export function classifyPreferenceBuckets(text: string): PreferenceBucketId[] {
  const hits: PreferenceBucketId[] = [];
  for (const [bucketId, pattern] of BUCKET_PATTERNS) {
    if (pattern.test(text)) {
      hits.push(bucketId);
    }
  }
  return hits;
}

function extractFeatureShingles(text: string): Set<string> {
  const core = stripCorrectionLeadIn(text).toLowerCase();
  const features = new Set<string>();

  // Latin words (>= 3 chars, excluding generic filler stopwords)
  for (const match of core.matchAll(/[a-z0-9]{3,}/gu)) {
    const token = match[0];
    if (!EN_STOPWORDS.has(token)) {
      features.add(`w:${token}`);
    }
  }

  // CJK character bigrams (robust for Chinese preferences without an external segmenter)
  const cjkRuns = core.match(/[\u4E00-\u9FFF]+/gu) ?? [];
  for (const run of cjkRuns) {
    if (run.length === 1) {
      features.add(`c:${run}`);
      continue;
    }
    for (let i = 0; i < run.length - 1; i += 1) {
      features.add(`b:${run.slice(i, i + 2)}`);
    }
  }
  return features;
}

export function shingleSimilarity(
  a: ReadonlySet<string>,
  b: ReadonlySet<string>,
): number {
  if (a.size === 0 || b.size === 0) return 0;
  let intersection = 0;
  for (const item of a) {
    if (b.has(item)) intersection += 1;
  }
  if (intersection === 0) return 0;
  const union = a.size + b.size - intersection;
  return intersection / union;
}

function isRuleAlreadyCovered(
  candidateRule: string,
  bucketId: PreferenceBucketId | undefined,
  candidateShingles: ReadonlySet<string>,
  existingRules: readonly string[],
): boolean {
  const normCandidate = candidateRule.trim().toLowerCase();
  for (const rawExisting of existingRules) {
    const existing = rawExisting.trim();
    if (!existing) continue;
    const normExisting = existing.toLowerCase();
    if (
      normExisting === normCandidate ||
      normExisting.includes(normCandidate) ||
      normCandidate.includes(normExisting)
    ) {
      return true;
    }
    if (bucketId && classifyPreferenceBuckets(existing).includes(bucketId)) {
      return true;
    }
    const existingShingles = extractFeatureShingles(existing);
    if (shingleSimilarity(candidateShingles, existingShingles) >= 0.45) {
      return true;
    }
  }
  return false;
}

function stableHash(input: string): string {
  let hash = 2166136261;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

function buildCustomRuleText(rawMessage: string): string {
  const core = stripCorrectionLeadIn(rawMessage);
  const trimmed = normalizePermanentRule(core);
  if (!trimmed) return normalizePermanentRule(rawMessage);
  return /^[a-z]/u.test(trimmed)
    ? trimmed[0]!.toUpperCase() + trimmed.slice(1)
    : trimmed;
}

/**
 * Detects repeated user corrections (>= 2 times) on a similar preference,
 * tone, format, or boundary inside one assistant conversation.
 */
export function detectRepeatedCorrections(
  input: DetectRepeatedCorrectionsInput,
): CorrectionRuleSuggestion | null {
  const minOccurrences = Math.max(2, input.minOccurrences ?? 2);
  const existingRules = input.existingRules ?? [];
  const dismissed = input.dismissedFingerprints ?? new Set<string>();
  const resolveBucketRule = (bucketId: PreferenceBucketId) =>
    input.formatBucketRule?.(bucketId) ?? DEFAULT_BUCKET_RULES[bucketId];

  // Inspect recent user messages in chronological order.
  const userCorrections: Array<{
    readonly id: string;
    readonly body: string;
    readonly buckets: readonly PreferenceBucketId[];
    readonly shingles: ReadonlySet<string>;
  }> = [];

  const recent = input.messages.slice(-60);
  for (const msg of recent) {
    if (msg.authorId !== input.currentActorId) continue;
    if (msg.kind && msg.kind !== "conversation") continue;
    const body = msg.body.trim();
    if (body.length < 4 || body.length > 320) continue;
    if (body.startsWith("/")) continue;

    const buckets = classifyPreferenceBuckets(body);
    if (buckets.length === 0 && !CORRECTION_CUE_PATTERN.test(body)) {
      continue;
    }
    userCorrections.push({
      id: msg.id,
      body,
      buckets,
      shingles: extractFeatureShingles(body),
    });
  }

  if (userCorrections.length < minOccurrences) {
    return null;
  }

  const candidates: CorrectionRuleSuggestion[] = [];

  // 1. Semantic preference bucket clustering (catches paraphrased reminders).
  const byBucket = new Map<PreferenceBucketId, typeof userCorrections>();
  for (const item of userCorrections) {
    for (const bucketId of item.buckets) {
      const group = byBucket.get(bucketId) ?? [];
      group.push(item);
      byBucket.set(bucketId, group);
    }
  }
  for (const [bucketId, items] of byBucket.entries()) {
    if (items.length < minOccurrences) continue;
    const fingerprint = `bucket:${bucketId}`;
    if (dismissed.has(fingerprint)) continue;
    const suggestedRule = normalizePermanentRule(resolveBucketRule(bucketId));
    const mergedShingles = new Set<string>();
    for (const item of items) {
      for (const s of item.shingles) mergedShingles.add(s);
    }
    if (
      isRuleAlreadyCovered(
        suggestedRule,
        bucketId,
        mergedShingles,
        existingRules,
      )
    ) {
      continue;
    }
    candidates.push({
      bucketId,
      count: items.length,
      fingerprint,
      latestMessageId: items[items.length - 1]!.id,
      matchedExcerpts: items.slice(-3).map((item) => item.body),
      suggestedRule,
    });
  }

  // 2. Arbitrary custom correction clustering by token/bigram shingle similarity.
  const customItems = userCorrections.filter(
    (item) => item.buckets.length === 0,
  );
  const visited = new Set<number>();
  for (let i = 0; i < customItems.length; i += 1) {
    if (visited.has(i)) continue;
    const seed = customItems[i]!;
    if (seed.shingles.size < 2) continue;
    const cluster = [seed];
    visited.add(i);
    for (let j = i + 1; j < customItems.length; j += 1) {
      if (visited.has(j)) continue;
      const other = customItems[j]!;
      if (shingleSimilarity(seed.shingles, other.shingles) >= 0.36) {
        cluster.push(other);
        visited.add(j);
      }
    }
    if (cluster.length < minOccurrences) continue;
    const latest = cluster[cluster.length - 1]!;
    const suggestedRule = buildCustomRuleText(latest.body);
    const sharedTokens = [...seed.shingles]
      .filter((token) => cluster.every((entry) => entry.shingles.has(token)))
      .sort();
    const fingerprint = `custom:${stableHash(
      (sharedTokens.length > 0
        ? sharedTokens
        : [...latest.shingles].sort()
      ).join("|"),
    )}`;
    if (dismissed.has(fingerprint)) continue;
    if (
      isRuleAlreadyCovered(
        suggestedRule,
        undefined,
        latest.shingles,
        existingRules,
      )
    ) {
      continue;
    }
    candidates.push({
      count: cluster.length,
      fingerprint,
      latestMessageId: latest.id,
      matchedExcerpts: cluster.slice(-3).map((item) => item.body),
      suggestedRule,
    });
  }

  if (candidates.length === 0) return null;

  // Prefer the cluster touched most recently in the conversation, breaking ties by higher count.
  const indexById = new Map(recent.map((msg, idx) => [msg.id, idx]));
  candidates.sort((a, b) => {
    const idxDiff =
      (indexById.get(b.latestMessageId) ?? -1) -
      (indexById.get(a.latestMessageId) ?? -1);
    if (idxDiff !== 0) return idxDiff;
    return b.count - a.count;
  });

  return candidates[0] ?? null;
}
