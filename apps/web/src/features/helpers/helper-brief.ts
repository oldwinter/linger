import { sliceUnicodeCodePoints } from "@/lib/unicode-slice";

export type NeverRedlinePresetId =
  | "no_external_send"
  | "no_fabricate_data"
  | "no_delete_original"
  | "no_leak_private";

export const NEVER_REDLINE_PRESET_IDS: readonly NeverRedlinePresetId[] = [
  "no_external_send",
  "no_fabricate_data",
  "no_delete_original",
  "no_leak_private",
] as const;

export const MAX_NEVER_REDLINES = 12;
export const MAX_NEVER_REDLINE_LENGTH = 160;
export const MAX_PERMANENT_RULES = 20;
export const MAX_PERMANENT_RULE_LENGTH = 200;

export interface ParsedDictatedBrief {
  readonly name?: string;
  readonly job: string;
  readonly deliverable?: string;
  readonly neverRules: readonly string[];
}

const HEADING_PATTERN = /^(#{1,6})\s+(.+?)\s*#*$/u;
const NEVER_HEADING_PATTERN =
  /^(?:never(?:\s+do)?|hard\s+redlines?|boundaries|\u7edd\u4e0d|\u7edd\u5bf9\u4e0d\u80fd|\u7ea2\u7ebf|\u8fb9\u754c)$/iu;
const PERMANENT_RULES_HEADING_PATTERN =
  /^(?:permanent\s+rules?|learned\s+rules?|\u6c38\u4e45\u89c4\u5219|\u5df2\u786e\u8ba4\u89c4\u5219)$/iu;
const BULLET_PREFIX_PATTERN = /^(?:[-*+]\s*(?:\[[ xX]\]\s*)?|\d+[.)]\s+)/u;

function limitRuleLength(text: string, maxLength: number): string {
  // HTML maxLength counts UTF-16 units. Never end on half of a surrogate pair.
  const clipped = text.slice(0, maxLength);
  const last = clipped.charCodeAt(clipped.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? clipped.slice(0, -1) : clipped;
}

function normalizeNeverRule(raw: string): string {
  return limitRuleLength(
    raw.replace(/\s+/g, " ").trim(),
    MAX_NEVER_REDLINE_LENGTH,
  );
}

export function normalizePermanentRule(raw: string): string {
  return limitRuleLength(
    raw.replace(/[\r\n]+/g, " ").trim(),
    MAX_PERMANENT_RULE_LENGTH,
  );
}

export function dedupeRuleLines(
  lines: readonly string[],
  limit = MAX_NEVER_REDLINES,
  normalize = normalizeNeverRule,
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of lines) {
    const clean = normalize(raw);
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
    if (out.length >= limit) break;
  }
  return out;
}

function extractMarkdownSection(
  instructions: string | undefined,
  headingPattern: RegExp,
): string[] {
  if (!instructions?.trim()) return [];
  const lines = instructions.replace(/\r\n?/g, "\n").split("\n");
  const collected: string[] = [];
  let inSection = false;
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    const headingMatch = HEADING_PATTERN.exec(trimmed);
    if (headingMatch) {
      inSection = headingPattern.test((headingMatch[2] ?? "").trim());
      continue;
    }
    if (!inSection || !trimmed) continue;
    if (/^<!--[\s\S]*-->$/u.test(trimmed)) continue;
    const item = trimmed.replace(BULLET_PREFIX_PATTERN, "").trim();
    if (item) collected.push(item);
  }
  return collected;
}

/** Extracts structured `## Never` hard redlines from helper instructions. */
export function extractNeverRedlinesFromInstructions(
  instructions?: string,
): string[] {
  return dedupeRuleLines(
    extractMarkdownSection(instructions, NEVER_HEADING_PATTERN),
  );
}

/** Extracts confirmed `## Permanent Rules` entries from helper instructions. */
export function extractPermanentRulesFromInstructions(
  instructions?: string,
): string[] {
  return dedupeRuleLines(
    extractMarkdownSection(instructions, PERMANENT_RULES_HEADING_PATTERN),
    MAX_PERMANENT_RULES,
    normalizePermanentRule,
  );
}

function stripMarkdownSection(
  instructions: string,
  headingPattern: RegExp,
): string {
  const lines = instructions.replace(/\r\n?/g, "\n").split("\n");
  const kept: string[] = [];
  let skipping = false;
  for (const line of lines) {
    const headingMatch = HEADING_PATTERN.exec(line.trim());
    if (headingMatch) {
      skipping = headingPattern.test((headingMatch[2] ?? "").trim());
      if (skipping) continue;
    }
    if (!skipping) kept.push(line);
  }
  return kept
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * Replaces or appends the structured `## Never` section inside instructions
 * while preserving all other sections (including `## Permanent Rules`).
 */
export function mergeNeverRedlinesIntoInstructions(
  instructions: string,
  neverRules: readonly string[],
): string {
  const base = stripMarkdownSection(instructions, NEVER_HEADING_PATTERN);
  const clean = dedupeRuleLines(neverRules, MAX_NEVER_REDLINES);
  if (clean.length === 0) return base;
  const block = ["## Never", ...clean.map((rule) => `- ${rule}`)].join("\n");
  return base ? `${base}\n\n${block}` : block;
}

export function permanentRuleStatus(existing: readonly string[], rule: string) {
  const key = rule.toLowerCase();
  if (existing.some((entry) => entry.toLowerCase() === key)) return "present";
  return existing.length >= MAX_PERMANENT_RULES ? "full" : "available";
}

/**
 * Appends one confirmed permanent rule to the `## Permanent Rules` section of
 * a helper's instructions without touching `## Never` or earlier prose.
 */
export function appendPermanentRuleToInstructions(
  instructions: string,
  ruleText: string,
): string {
  const cleanNew = normalizePermanentRule(ruleText);
  if (!cleanNew) return instructions.trim();
  const existing = extractPermanentRulesFromInstructions(instructions);
  if (permanentRuleStatus(existing, cleanNew) !== "available")
    return instructions;
  const base = stripMarkdownSection(
    instructions,
    PERMANENT_RULES_HEADING_PATTERN,
  );
  const block = [
    "## Permanent Rules",
    ...existing.map((rule) => `- ${rule}`),
    `- ${cleanNew}`,
  ].join("\n");
  return base ? `${base}\n\n${block}` : block;
}

/**
 * Strips structured `## Never` and `## Permanent Rules` sections for clean
 * display when those sections are already rendered as dedicated cards.
 */
export function stripStructuredRuleSections(instructions: string): string {
  const withoutNever = stripMarkdownSection(
    instructions,
    NEVER_HEADING_PATTERN,
  );
  return stripMarkdownSection(withoutNever, PERMANENT_RULES_HEADING_PATTERN);
}

/**
 * Local deterministic parser for one-sentence or 4-line spoken/typed helper
 * onboarding briefs (supports English and Chinese via Unicode escapes so the
 * source stays strictly ASCII/English-only and runs 100% locally offline).
 */
export function parseDictatedHelperBrief(raw: string): ParsedDictatedBrief {
  const normalized = raw.replace(/\r\n?/g, "\n").trim();
  if (!normalized) {
    return { job: "", neverRules: [] };
  }

  let name: string | undefined;
  let deliverable: string | undefined;
  const neverRules: string[] = [];
  const jobSegments: string[] = [];

  // Split by line breaks or strong clause boundaries (semicolon / Chinese semicolon / period).
  const clauses = normalized
    .split(/[\n;\uFF1B\u3002]+/u)
    .map((part) => part.trim())
    .filter(Boolean);

  for (const clause of clauses) {
    // 1. Explicit Never / boundary clause (English or Chinese)
    const neverMatch =
      /^(?:never(?:\s+do)?|do\s+not|don't|must\s+not|\u7edd\u5bf9\u4e0d\u80fd|\u7edd\u5bf9\u4e0d\u8981|\u7edd\u4e0d|\u7ea2\u7ebf|\u4e0d\u8981)\s*[:\uFF1A]?\s*(.+)$/iu.exec(
        clause,
      );
    if (neverMatch?.[1]) {
      const extracted = splitNeverItems(clause, neverMatch[1]);
      neverRules.push(...extracted);
      continue;
    }

    // 2. Explicit Name clause
    const namePrefixMatch =
      /^(?:name|call\s+it|called|named|\u53eb\u4ec0\u4e48|\u53eb|\u540d\u5b57|\u540d\u79f0)\s*[:\uFF1A]?\s*["'\u201C\u300C]?([^\n,;\uFF0C\uFF1B"'\u201D\u300D]{1,40})["'\u201D\u300D]?(?:[,\uFF0C]\s*(.*))?$/iu.exec(
        clause,
      );
    if (namePrefixMatch?.[1] && !name) {
      name = namePrefixMatch[1].trim();
      if (namePrefixMatch[2]?.trim()) {
        extractInlineFields(namePrefixMatch[2].trim(), {
          onDeliverable: (value) => {
            if (!deliverable) deliverable = value;
          },
          onJob: (value) => jobSegments.push(value),
          onNever: (values) => neverRules.push(...values),
        });
      }
      continue;
    }

    // 3. Explicit Scope / Deliverable clause
    const scopeMatch =
      /^(?:scope|deliverable|deliver|output|check|\u770b\u4ec0\u4e48|\u4ea4\u4ec0\u4e48|\u770b\u4ec0\u4e48[\u3001/\s]*\u4ea4\u4ec0\u4e48|\u8f93\u51fa|\u4ea4\u4ed8)\s*[:\uFF1A]?\s*(.+)$/iu.exec(
        clause,
      );
    if (scopeMatch?.[1] && !deliverable) {
      deliverable = sliceUnicodeCodePoints(scopeMatch[1].trim(), 140);
      continue;
    }

    // 4. Explicit Job label prefix
    const jobLabelMatch =
      /^(?:job|role|task|\u7ba1\u4ec0\u4e48|\u8d1f\u8d23)\s*[:\uFF1A]\s*(.+)$/iu.exec(
        clause,
      );
    const body = jobLabelMatch?.[1]?.trim() ?? clause;

    // Inspect inline "named X", "deliver Y", and "never Z" phrases inside one sentence.
    extractInlineFields(body, {
      onDeliverable: (value) => {
        if (!deliverable) deliverable = value;
      },
      onJob: (value) => jobSegments.push(value),
      onName: (value) => {
        if (!name) name = value;
      },
      onNever: (values) => neverRules.push(...values),
    });
  }

  const job = sliceUnicodeCodePoints(
    (jobSegments.join("; ") || normalized).trim(),
    240,
  );
  return {
    ...(name ? { name: sliceUnicodeCodePoints(name, 40) } : {}),
    job,
    ...(deliverable
      ? { deliverable: sliceUnicodeCodePoints(deliverable, 140) }
      : {}),
    neverRules: dedupeRuleLines(neverRules, MAX_NEVER_REDLINES),
  };
}

function splitNeverItems(originalClause: string, tail: string): string[] {
  const keepsPrefix =
    /^(?:never|do\s+not|don't|must\s+not|\u7edd\u5bf9\u4e0d\u80fd|\u7edd\u5bf9\u4e0d\u8981|\u7edd\u4e0d|\u4e0d\u8981)/iu.test(
      originalClause,
    ) && !/[:\uFF1A]/u.test(sliceUnicodeCodePoints(originalClause, 16));
  const rawList = (keepsPrefix ? originalClause : tail)
    .split(/[\u3001,\uFF0C]+|\s+(?:and|or)\s+/iu)
    .map((item) => item.trim())
    .filter(Boolean);
  return rawList.map((item) => {
    if (
      /^(?:never|do\s+not|don't|must\s+not|\u7edd|\u4e0d|\u672a\u7ecf)/iu.test(
        item,
      )
    ) {
      return item;
    }
    return /^[\x20-\x7E]+$/u.test(item)
      ? `Never ${item}`
      : `\u7edd\u4e0d${item}`;
  });
}

function extractInlineFields(
  segment: string,
  callbacks: {
    onName?: (value: string) => void;
    onDeliverable: (value: string) => void;
    onNever: (values: string[]) => void;
    onJob: (value: string) => void;
  },
) {
  let remaining = segment;

  // Extract inline "never ..." or Chinese redline tail
  const inlineNever =
    /(?:^|[,\uFF0C]\s*)((?:never|do\s+not|don't|must\s+not|\u7edd\u5bf9\u4e0d\u80fd|\u7edd\u5bf9\u4e0d\u8981|\u7edd\u4e0d|\u672a\u7ecf\u786e\u8ba4\u7edd\u4e0d|\u672a\u7ecf\u540c\u610f\u4e0d\u8981)[^;\uFF1B\n]+)$/iu.exec(
      remaining,
    );
  if (inlineNever?.[1]) {
    callbacks.onNever(splitNeverItems(inlineNever[1], inlineNever[1]));
    remaining = remaining
      .slice(0, inlineNever.index)
      .replace(/[,\uFF0C\s]+$/u, "")
      .trim();
  }

  // Extract inline "called/named X" or Chinese "\u53ebX"
  if (callbacks.onName) {
    const inlineName =
      /(?:^|[,\uFF0C\s])(?:called|named|\u53eb)\s*["'\u201C\u300C]?([^\n,;\uFF0C\uFF1B"'\u201D\u300D]{2,24})["'\u201D\u300D]?/iu.exec(
        remaining,
      );
    if (inlineName?.[1]) {
      const candidate = inlineName[1].trim();
      if (candidate.length >= 2) {
        callbacks.onName(candidate);
      }
    }
  }

  // Extract inline deliverable hint ("deliver ...", "\u4ea4...", "\u8f93\u51fa...")
  const inlineDeliver =
    /(?:[,\uFF0C]\s*)((?:deliver|output|produce|\u4ea4\u4ed8|\u8f93\u51fa|\u6bcf(?:\u5468|\u5929)[\u4e00\u4e8c\u4e09\u56db\u4e94\u516d\u65e5\u5929]?\u4ea4)\s*[:\uFF1A]?\s*[^,\uFF0C;\uFF1B\n]{2,120})/iu.exec(
      remaining,
    );
  if (inlineDeliver?.[1]) {
    callbacks.onDeliverable(inlineDeliver[1].trim());
    remaining = (
      remaining.slice(0, inlineDeliver.index) +
      remaining.slice(inlineDeliver.index + inlineDeliver[0].length)
    )
      .replace(/^[,\uFF0C\s]+|[,\uFF0C\s]+$/gu, "")
      .trim();
  }

  if (remaining) {
    callbacks.onJob(remaining);
  }
}
