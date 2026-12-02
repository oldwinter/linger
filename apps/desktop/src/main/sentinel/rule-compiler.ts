import type {
  CandidateMatch,
  CompiledRule,
  CompiledRulePredicates,
  FrequencyPredicate,
  SentinelEvent,
  SentinelRuleInput,
  SentinelSourceKind,
} from "./types.js";

const ALL_SOURCES: readonly SentinelSourceKind[] = [
  "clipboard",
  "downloads",
  "terminal",
  "browser",
];

const STOPWORDS = new Set([
  "a",
  "about",
  "after",
  "alert",
  "all",
  "ambient",
  "an",
  "and",
  "another",
  "any",
  "archive",
  "are",
  "as",
  "at",
  "be",
  "been",
  "before",
  "browser",
  "by",
  "capture",
  "check",
  "clipboard",
  "contains",
  "containing",
  "copied",
  "copy",
  "detect",
  "detected",
  "does",
  "download",
  "downloaded",
  "downloads",
  "during",
  "each",
  "every",
  "file",
  "files",
  "flag",
  "for",
  "from",
  "gets",
  "getting",
  "handle",
  "has",
  "have",
  "if",
  "in",
  "inspect",
  "into",
  "is",
  "it",
  "keep",
  "keeps",
  "like",
  "local",
  "log",
  "match",
  "matches",
  "matching",
  "me",
  "mention",
  "mentions",
  "more",
  "multiple",
  "new",
  "note",
  "notes",
  "notify",
  "of",
  "on",
  "open",
  "opened",
  "or",
  "page",
  "pages",
  "paste",
  "process",
  "prompt",
  "quick",
  "record",
  "reject",
  "remind",
  "repeated",
  "repeatedly",
  "review",
  "save",
  "see",
  "seen",
  "sentinel",
  "several",
  "show",
  "site",
  "something",
  "summarize",
  "summary",
  "tab",
  "tabs",
  "terminal",
  "that",
  "the",
  "then",
  "this",
  "times",
  "to",
  "track",
  "trigger",
  "wake",
  "watch",
  "website",
  "when",
  "whenever",
  "where",
  "window",
  "with",
  "within",
]);

const TERMINAL_ERROR_WORDS = new Set([
  "error",
  "errors",
  "fail",
  "fails",
  "failed",
  "failing",
  "failure",
  "crash",
  "crashes",
  "crashed",
  "crashing",
  "panic",
  "panics",
]);

const MAX_REGEX_LENGTH = 120;
const UNSAFE_NESTED_QUANTIFIER_RE = /\([^)]*[+*][^)]*\)[+*?{]/;
const EXPLICIT_REGEX_RE = /\/([^/\n]{1,120})\/([gimsuy]*)/g;
const DOMAIN_RE =
  /\b([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.(?:com|org|net|io|dev|ai|edu|gov|co|app|gg|sh|rs|me))\b/gi;
const EXTENSION_RE =
  /(?:^|[\s,(])(\.(?:pdf|csv|xlsx|xls|docx|doc|pptx|txt|md|json|log|zip|tar|gz|tgz|dmg|pkg|exe|msi|deb|rpm|png|jpg|jpeg|webp))\b/gi;
const FREQUENCY_NUMERIC_RE =
  /\b(?:at\s+least\s+)?(\d{1,2})\s*(?:x|times?|occurrences?|errors?|events?)\s+(?:in|within|per)\s+(\d{1,3})\s*(s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours)\b/i;
const FREQUENCY_WORD_RE =
  /\b(twice|thrice|repeatedly)\s+(?:in|within)\s+(\d{1,3})\s*(s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours)\b/i;

const KNOWN_EXTENSION_WORDS = new Set([
  "pdf",
  "csv",
  "xlsx",
  "docx",
  "zip",
  "tar",
  "dmg",
]);

const SOURCE_HINTS: Readonly<Record<SentinelSourceKind, readonly string[]>> = {
  clipboard: ["clipboard", "copied", "copy", "paste", "snippet", "quote"],
  downloads: [
    "download",
    "downloads",
    "downloaded",
    "pdf",
    "invoice",
    "receipt",
    "paper",
    "archive",
    "zip",
    "file",
  ],
  terminal: [
    "terminal",
    "shell",
    "herdr",
    "command",
    "build",
    "compile",
    "exit",
    "crash",
    "traceback",
    "panic",
    "stderr",
    "test",
  ],
  browser: [
    "browser",
    "tab",
    "tabs",
    "website",
    "webpage",
    "url",
    "domain",
    "browsing",
    "docs",
    "article",
  ],
};

function unitToMs(unit: string): number {
  const lower = unit.toLowerCase();
  if (lower.startsWith("h")) return 60 * 60_000;
  if (lower.startsWith("m")) return 60_000;
  return 1_000;
}

function parseFrequency(condition: string): FrequencyPredicate | undefined {
  const numeric = FREQUENCY_NUMERIC_RE.exec(condition);
  if (numeric) {
    const count = Number(numeric[1]);
    const amount = Number(numeric[2]);
    const unit = numeric[3] ?? "m";
    if (count >= 2 && amount >= 1) {
      return {
        minOccurrences: Math.min(count, 50),
        windowMs: Math.min(amount * unitToMs(unit), 24 * 60 * 60_000),
      };
    }
  }
  const word = FREQUENCY_WORD_RE.exec(condition);
  if (word) {
    const label = (word[1] ?? "").toLowerCase();
    const minOccurrences = label === "twice" ? 2 : 3;
    const amount = Number(word[2]);
    const unit = word[3] ?? "m";
    if (amount >= 1) {
      return {
        minOccurrences,
        windowMs: Math.min(amount * unitToMs(unit), 24 * 60 * 60_000),
      };
    }
  }
  return undefined;
}

function extractSafeRegexSources(condition: string): string[] {
  const found: string[] = [];
  for (const match of condition.matchAll(EXPLICIT_REGEX_RE)) {
    const pattern = match[1];
    if (!pattern || pattern.length > MAX_REGEX_LENGTH) continue;
    if (UNSAFE_NESTED_QUANTIFIER_RE.test(pattern)) continue;
    try {
      new RegExp(pattern, "i");
      if (!found.includes(pattern)) {
        found.push(pattern);
      }
    } catch {
      // Skip invalid regular expressions rather than failing compilation.
    }
  }
  return found;
}

function extractFileExtensions(condition: string): string[] {
  const extensions = new Set<string>();
  for (const match of condition.matchAll(EXTENSION_RE)) {
    const ext = match[1]?.toLowerCase();
    if (ext) extensions.add(ext);
  }
  const words = condition.toLowerCase().match(/[a-z0-9]+/g) ?? [];
  for (const word of words) {
    if (KNOWN_EXTENSION_WORDS.has(word)) {
      extensions.add(`.${word}`);
    }
  }
  return [...extensions];
}

function extractDomains(condition: string): string[] {
  const domains = new Set<string>();
  for (const match of condition.matchAll(DOMAIN_RE)) {
    const domain = match[1]?.toLowerCase();
    if (domain) domains.add(domain);
  }
  return [...domains];
}

function inferSources(
  condition: string,
  explicit?: readonly SentinelSourceKind[],
): readonly SentinelSourceKind[] {
  if (explicit && explicit.length > 0) {
    return [...new Set(explicit)];
  }
  const lower = condition.toLowerCase();
  const tokens = new Set(lower.match(/[a-z0-9_-]+/g) ?? []);
  const matched: SentinelSourceKind[] = [];
  for (const source of ALL_SOURCES) {
    if (SOURCE_HINTS[source].some((hint) => tokens.has(hint))) {
      matched.push(source);
    }
  }
  return matched.length > 0 ? matched : [...ALL_SOURCES];
}

function extractKeywordGroups(
  condition: string,
  domains: readonly string[],
  extensions: readonly string[],
  hasExplicitRegex: boolean,
  requireTerminalError: boolean,
): { keywords: string[]; keywordGroups: string[][] } {
  const stripped = condition
    .replace(EXPLICIT_REGEX_RE, " ")
    .replace(FREQUENCY_NUMERIC_RE, " ")
    .replace(FREQUENCY_WORD_RE, " ");
  const domainSet = new Set(domains.flatMap((d) => d.split(".")));
  const extWordSet = new Set(extensions.map((e) => e.slice(1)));

  const clauses = stripped
    .split(/\s+\bor\b\s+|[,;|]+/i)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);

  const keywordGroups: string[][] = [];
  const allKeywords = new Set<string>();

  for (const clause of clauses) {
    const quotedPhrases = [...clause.matchAll(/["']([^"']{2,64})["']/g)]
      .map((m) => m[1]!.trim().toLowerCase())
      .filter((phrase) => phrase.length >= 2);
    const words = hasExplicitRegex
      ? null
      : clause
          .replace(/["'][^"']*["']/g, " ")
          .toLowerCase()
          .match(/[a-z0-9][a-z0-9_+-]{1,31}/g);

    const groupTokens = new Set<string>(quotedPhrases);
    for (const word of words ?? []) {
      if (STOPWORDS.has(word)) continue;
      if (/^\d+$/.test(word)) continue;
      if (domainSet.has(word) || extWordSet.has(word)) continue;
      if (requireTerminalError && TERMINAL_ERROR_WORDS.has(word)) continue;
      groupTokens.add(word);
    }
    const group = [...groupTokens].slice(0, 6);
    if (group.length > 0) {
      keywordGroups.push(group);
      for (const token of group) {
        allKeywords.add(token);
      }
    }
  }

  return {
    keywords: [...allKeywords],
    keywordGroups,
  };
}

function buildCompactSystemPrompt(
  rule: Pick<
    SentinelRuleInput,
    "name" | "naturalCondition" | "preferredAction"
  >,
): string {
  return [
    "You are Linger Ambient Sentinel, an ultra-fast local event classifier.",
    `Rule: ${rule.name}`,
    `Condition: ${rule.naturalCondition}`,
    `Preferred action when triggered: ${rule.preferredAction}`,
    'Respond with ONLY a compact JSON object: {"decision":"ignore"|"quick_note_prompt"|"wake_another_me","confidence":0.0,"suggestedAction":"short imperative","reason":"brief reason"}.',
    'Return "ignore" unless the event genuinely satisfies the rule.',
  ].join("\n");
}

/**
 * Compiles a natural-language `My Rules` entry into deterministic Stage-1
 * predicates plus a compact Stage-2 prompt template for a 0.5B-1.5B local model.
 */
export function compileRule(
  input: SentinelRuleInput,
  defaultCooldownMs: number,
  now: Date = new Date(),
): CompiledRule {
  const domains = extractDomains(input.naturalCondition);
  const fileExtensions = extractFileExtensions(input.naturalCondition);
  const regexSources = extractSafeRegexSources(input.naturalCondition);
  const frequency = parseFrequency(input.naturalCondition);
  const sources = inferSources(input.naturalCondition, input.sources);
  const lower = input.naturalCondition.toLowerCase();
  const requireTerminalError =
    sources.includes("terminal") &&
    /\b(error|errors|fail|fails|failed|failing|failure|crash|crashes|crashed|crashing|panic|panics|non-zero|exit)\b/.test(
      lower,
    );
  const { keywords, keywordGroups } = extractKeywordGroups(
    input.naturalCondition,
    domains,
    fileExtensions,
    regexSources.length > 0,
    requireTerminalError,
  );

  const predicates: CompiledRulePredicates = {
    sources,
    keywords,
    keywordGroups,
    regexSources,
    fileExtensions,
    urlDomains: domains,
    requireTerminalError,
    ...(frequency ? { frequency } : {}),
  };

  return {
    id: input.id,
    name: input.name,
    naturalCondition: input.naturalCondition,
    preferredAction: input.preferredAction,
    enabled: input.enabled,
    cooldownMs: input.cooldownMs ?? defaultCooldownMs,
    predicates,
    systemPrompt: buildCompactSystemPrompt(input),
    compiledAt: now.toISOString(),
  };
}

/** Renders a bounded compact user prompt for Stage-2 local model inference. */
export function renderCandidatePrompt(
  event: SentinelEvent,
  match: CandidateMatch,
): string {
  const details: string[] = [
    `source=${event.source}`,
    `summary=${event.summary.slice(0, 240)}`,
    `matched=${match.matchedSignals.join(",")}`,
  ];
  if (match.recentOccurrences > 1) {
    details.push(`recent_occurrences=${match.recentOccurrences}`);
  }
  switch (event.source) {
    case "clipboard":
      details.push(
        `chars=${event.payload.length}`,
        `excerpt=${event.payload.text.slice(0, 320)}`,
      );
      break;
    case "downloads":
      details.push(
        `file=${event.payload.fileName}`,
        `category=${event.payload.category}`,
        `bytes=${event.payload.sizeBytes}`,
      );
      if (event.payload.snippet) {
        details.push(`snippet=${event.payload.snippet.slice(0, 240)}`);
      }
      break;
    case "terminal":
      details.push(
        `status=${event.payload.statusWord}`,
        `cwd=${event.payload.cwd}`,
      );
      if (event.payload.command) {
        details.push(`cmd=${event.payload.command.slice(0, 120)}`);
      }
      if (
        event.payload.exitCode !== undefined &&
        event.payload.exitCode !== null
      ) {
        details.push(`exit_code=${event.payload.exitCode}`);
      }
      if (event.payload.message) {
        details.push(`msg=${event.payload.message.slice(0, 200)}`);
      }
      break;
    case "browser":
      details.push(
        `domain=${event.payload.domain}`,
        `title=${event.payload.title.slice(0, 160)}`,
        `tabs=${event.payload.tabCount}`,
      );
      if (event.payload.clusterLabel) {
        details.push(`cluster=${event.payload.clusterLabel}`);
      }
      break;
  }
  return details.join("\n");
}

function searchableEventText(event: SentinelEvent): string {
  switch (event.source) {
    case "clipboard":
      return `${event.summary} ${event.payload.sourceApp ?? ""} ${event.payload.text}`.toLowerCase();
    case "downloads":
      return `${event.summary} ${event.payload.fileName} ${event.payload.category} ${event.payload.extension} ${event.payload.snippet ?? ""}`.toLowerCase();
    case "terminal":
      return `${event.summary} ${event.payload.terminalName ?? ""} ${event.payload.cwd} ${event.payload.command ?? ""} ${event.payload.statusWord} ${event.payload.message ?? ""}`.toLowerCase();
    case "browser":
      return `${event.summary} ${event.payload.title} ${event.payload.domain} ${event.payload.url} ${event.payload.clusterLabel ?? ""}`.toLowerCase();
  }
}

const MAX_TRACKER_KEYS = 512;

/**
 * Bounded sliding-window occurrence counter used by frequency predicates
 * (for example, "3 terminal failures within 10 minutes").
 */
export class FrequencyWindowTracker {
  readonly #buckets = new Map<string, number[]>();

  recordAndCount(key: string, nowMs: number, windowMs: number): number {
    const cutoff = nowMs - windowMs;
    const existing = this.#buckets.get(key) ?? [];
    const pruned = existing.filter((ts) => ts >= cutoff);
    pruned.push(nowMs);
    this.#buckets.set(key, pruned);
    if (this.#buckets.size > MAX_TRACKER_KEYS) {
      const oldestKey = this.#buckets.keys().next().value;
      if (oldestKey !== undefined) {
        this.#buckets.delete(oldestKey);
      }
    }
    return pruned.length;
  }

  clear(): void {
    this.#buckets.clear();
  }
}

function matchSingleRule(
  event: SentinelEvent,
  text: string,
  rule: CompiledRule,
  tracker: FrequencyWindowTracker,
  nowMs: number,
): CandidateMatch | null {
  if (!rule.enabled) return null;
  const p = rule.predicates;
  if (!p.sources.includes(event.source)) return null;

  const signals: string[] = [];

  if (p.fileExtensions.length > 0) {
    if (event.source !== "downloads") return null;
    const ext = event.payload.extension.toLowerCase();
    if (!p.fileExtensions.includes(ext)) return null;
    signals.push(`ext:${ext}`);
  }

  if (p.urlDomains.length > 0) {
    if (event.source === "browser") {
      const domain = event.payload.domain.toLowerCase();
      const matchedDomain = p.urlDomains.find(
        (target) => domain === target || domain.endsWith(`.${target}`),
      );
      if (!matchedDomain) return null;
      signals.push(`domain:${matchedDomain}`);
    } else if (event.source === "clipboard") {
      const matchedDomain = p.urlDomains.find((target) =>
        text.includes(target),
      );
      if (!matchedDomain) return null;
      signals.push(`domain:${matchedDomain}`);
    } else {
      return null;
    }
  }

  if (p.requireTerminalError && event.source === "terminal") {
    const isErrorStatus =
      event.payload.statusWord === "error" ||
      event.payload.statusWord === "failed" ||
      event.payload.statusWord === "crashed" ||
      (event.payload.exitCode !== undefined &&
        event.payload.exitCode !== null &&
        event.payload.exitCode !== 0) ||
      (event.payload.signal !== undefined && event.payload.signal !== null);
    if (!isErrorStatus) return null;
    signals.push(`terminal:${event.payload.statusWord}`);
  }

  if (p.regexSources.length > 0) {
    let matchedAnyRegex = false;
    for (const pattern of p.regexSources) {
      const regex = new RegExp(pattern, "i");
      if (regex.test(text)) {
        matchedAnyRegex = true;
        signals.push(`regex:/${pattern}/`);
      }
    }
    if (!matchedAnyRegex) return null;
  }

  if (p.keywordGroups.length > 0) {
    const matchedGroup = p.keywordGroups.find((group) =>
      group.every((token) => text.includes(token)),
    );
    if (!matchedGroup) return null;
    for (const token of matchedGroup) {
      signals.push(`kw:${token}`);
    }
  }

  // Require at least one concrete positive signal so vague rules cannot match everything.
  if (signals.length === 0) return null;

  let recentOccurrences = 1;
  if (p.frequency) {
    const bucketKey = `${rule.id}:${event.source}:${event.fingerprint}`;
    recentOccurrences = tracker.recordAndCount(
      bucketKey,
      nowMs,
      p.frequency.windowMs,
    );
    if (recentOccurrences < p.frequency.minOccurrences) {
      return null;
    }
    signals.push(`freq:${recentOccurrences}/${p.frequency.minOccurrences}`);
  }

  return {
    rule,
    matchedSignals: signals,
    recentOccurrences,
  };
}

/**
 * Deterministic Stage-1 pre-filter designed to discard >95% of ambient noise
 * in sub-millisecond time before invoking the local small language model.
 */
export function evaluateDeterministicFilter(
  event: SentinelEvent,
  rules: readonly CompiledRule[],
  tracker: FrequencyWindowTracker,
  nowMs: number = event.timestampMs,
): CandidateMatch[] {
  if (rules.length === 0) return [];
  const text = searchableEventText(event);
  const matches: CandidateMatch[] = [];
  for (const rule of rules) {
    const matched = matchSingleRule(event, text, rule, tracker, nowMs);
    if (matched) {
      matches.push(matched);
    }
  }
  matches.sort((a, b) => b.matchedSignals.length - a.matchedSignals.length);
  return matches;
}
