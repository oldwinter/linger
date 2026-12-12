export type NegativePersonaLocale = "en" | "zh";

export interface SanitizeNegativePersonaOptions {
  readonly maxEnglishWords?: number;
  readonly maxChineseChars?: number;
  readonly locale?: NegativePersonaLocale;
}

export const DJ_EVENT_KINDS = [
  "idle",
  "working",
  "look_around",
  "needs_you",
  "error",
  "waiting_quota",
  "done",
  "milestone",
  "briefing_ack",
  "briefing_excerpt",
] as const;

export type BotFmDjEventKind = (typeof DJ_EVENT_KINDS)[number];

export interface ComposeBotFmDjDropInput {
  readonly eventKind: BotFmDjEventKind;
  readonly summary: string;
  readonly actorName?: string;
  readonly roomName?: string;
  readonly locale?: string;
}

export const BOT_FM_DJ_MAX_ENGLISH_WORDS = 18;
export const BOT_FM_DJ_MAX_CHINESE_CHARS = 28;

export const NEGATIVE_PERSONA_PROMPT_RULES = [
  "NEGATIVE PERSONA GUARDRAILS (STRICT -- APPLY TO ALL BRIEFINGS AND BOT FM DJ LINES):",
  '- Never use exclamation marks ("!" or "\\uFF01") anywhere in the output.',
  '- Never use help-desk or broadcast cliches ("Welcome to", "Great news", "Amazing", "Awesome", "Exciting", "Congratulations", "Let\'s dive in", "Have a great day", or Chinese equivalents).',
  "- Never read raw commit SHAs, file paths, JSON keys, HTTP status codes, or stack traces aloud.",
  '- Never announce intermediate mechanics ("reading file 3 of 9"). Report concrete outcomes, conflicts, or decisions only.',
  "- Sound like a sharp, calm colleague of three years: factual, dry wit drawn strictly from real data, zero hype.",
  "- Bot FM live DJ drops must stay within 10-18 English words or 15-28 Chinese characters (3-5s spoken).",
].join("\n");

const HAN_CHAR_PATTERN = /[\u3400-\u9FFF]/u;
const MAX_SANITIZE_INPUT_CHARS = 32_768;
const MAX_CLICHE_STRIP_PASSES = 16;
const ZERO_WIDTH_AND_BIDI_PATTERN =
  /[\u00AD\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/gu;
const FULLWIDTH_ASCII_ALNUM_PATTERN =
  /[\uFF10-\uFF19\uFF21-\uFF3A\uFF41-\uFF5A]/gu;

function normalizeGuardrailInput(raw: string): string {
  const bounded =
    raw.length > MAX_SANITIZE_INPUT_CHARS
      ? raw.slice(0, MAX_SANITIZE_INPUT_CHARS)
      : raw;
  // Strip invisible zero-width/bidi/control characters and fold fullwidth
  // Latin letters/digits to ASCII without altering fullwidth CJK punctuation.
  let cleaned = "";
  for (let i = 0; i < bounded.length; i += 1) {
    const code = bounded.charCodeAt(i);
    if (code === 0x09 || code === 0x0a || code === 0x0d) {
      cleaned += " ";
    } else if (code <= 0x1f || code === 0x7f) {
      continue;
    } else {
      cleaned += bounded[i]!;
    }
  }
  return cleaned
    .replace(ZERO_WIDTH_AND_BIDI_PATTERN, "")
    .replace(FULLWIDTH_ASCII_ALNUM_PATTERN, (ch) =>
      String.fromCharCode(ch.charCodeAt(0) - 0xfee0),
    )
    .trim();
}

// Leading English help-desk and broadcast cliches.
const LEADING_EN_CLICHE_PATTERNS: readonly RegExp[] = [
  /^welcome\s+to\s+(?:your\s+)?(?:daily\s+)?(?:commute\s+)?briefing[\s,!.:;-]*/iu,
  /^welcome\s+to\b[\s,!.:;-]*/iu,
  /^welcome\s+back(?:\s+[A-Za-z0-9_-]+)?[\s,!.:;-]*/iu,
  /^(?:great|good|exciting|amazing|awesome|fantastic|wonderful)\s+news[\s,!.:;-]*/iu,
  /^(?:amazing|awesome|exciting|congratulations|congrats)[\s,!.:;-]*/iu,
  /^(?:let'?s|let\s+us)\s+dive\s+(?:right\s+)?in[\s,!.:;-]*/iu,
  /^have\s+a\s+(?:great|wonderful|awesome|fantastic)\s+day[\s,!.:;-]*/iu,
];

// Trailing sign-off cliches.
const TRAILING_CLICHE_PATTERNS: readonly RegExp[] = [
  /(?:^|\s+)have\s+a\s+(?:great|wonderful|awesome|fantastic)\s+day[.!\s]*$/iu,
  /(?<=^|[\s\u3002\uff0c.!])(?:\u795d\u60a8|\u795d\u4f60)(?:\u4eca\u5929)?(?:\u6109\u5feb|\u5de5\u4f5c\u987a\u5229)[\u3002\uff01!\s]*$/u,
];

// Leading Chinese help-desk and broadcast cliches (ASCII Unicode escapes).
const LEADING_ZH_CLICHE_PATTERNS: readonly RegExp[] = [
  /^(?:\u6b22\u8fce\u6536\u542c|\u6b22\u8fce\u6765\u5230|\u6b22\u8fce\u56de\u6765)[\s,\uff0c!.\uff01\u3002:\uff1a;-]*/u,
  /^(?:\u597d\u6d88\u606f|\u592a\u68d2\u4e86|\u771f\u68d2|\u592a\u8d5e\u4e86)[\s,\uff0c!.\uff01\u3002:\uff1a;-]*/u,
  /^(?:\u606d\u559c\u60a8|\u606d\u559c\u4f60|\u606d\u559c)[\s,\uff0c!.\uff01\u3002:\uff1a;-]*/u,
  /^(?:\u4ee4\u4eba\u5174\u594b|\u6fc0\u52a8\u4eba\u5fc3)[\s,\uff0c!.\uff01\u3002:\uff1a;-]*/u,
  /^(?:\u8ba9\u6211\u4eec\u5f00\u59cb\u5427|\u63a5\u4e0b\u6765\u8ba9\u6211\u4eec)[\s,\uff0c!.\uff01\u3002:\uff1a;-]*/u,
];

// Technical artifacts that should never be spoken aloud (linear-time patterns).
const STACK_TRACE_FRAME_PATTERN =
  /\bat\s+[A-Za-z0-9_$.<>]+\s+\([^()\r\n]{1,512}:\d+(?::\d+)?\)/gu;
const UNIX_ABSOLUTE_PATH_PATTERN =
  /(?<![A-Za-z0-9_])\/(?:Users|home|var|tmp|opt|etc|private|Applications|Library)(?:\/[^/\s,;'"()[\]]+)+/gu;
const WINDOWS_PATH_PATTERN = /\b[A-Za-z]:\\[^\s,;'"()[\]]+/gu;
const REPO_RELATIVE_PATH_CANDIDATE_PATTERN =
  /\b(?:apps|packages|src|internal|cmd|scripts|contracts|mobile)(?:\/[A-Za-z0-9._-]+)+(?::\d+(?::\d+)?)?\b/gu;
const FILE_EXTENSION_SUFFIX_PATTERN = /\.[A-Za-z0-9]{1,8}(?::\d+(?::\d+)?)?$/u;
// Matches 7-40 hex commit SHAs containing at least one digit, or 8-40 pure hex SHAs,
// avoiding 7-letter English words like "defaced" or "acceded".
const COMMIT_SHA_PATTERN =
  /(?:\b(?:commit|sha)\s+|#)?\b(?=[0-9a-f]{7,40}\b)(?:(?=[0-9a-f]*\d)[0-9a-f]{7,40}|[0-9a-f]{8,40})\b/gu;
const HTTP_STATUS_CODE_PATTERN =
  /\b(?:HTTP(?:\/\d(?:\.\d)?)?\s*[1-5]\d{2}|(?:status|error)\s+code\s*[1-5]\d{2})\b/giu;
const JSON_KEY_COLON_PATTERN = /"[a-z][a-z0-9]*(?:_[a-z0-9]+)+"\s*:\s*/gu;
const SNAKE_CASE_KEY_PATTERN = /\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b/gu;

/** Detects whether text should be treated as English or Chinese. */
export function detectTextLocale(
  text: string,
  hint?: string,
): NegativePersonaLocale {
  const normalizedHint = hint?.trim().toLowerCase();
  if (normalizedHint?.startsWith("zh")) return "zh";
  if (normalizedHint?.startsWith("en")) return "en";
  return HAN_CHAR_PATTERN.test(text) ? "zh" : "en";
}

function stripLeadingCliches(input: string): string {
  let text = input.trim();
  let changed = true;
  let passes = 0;
  while (changed && text.length > 0 && passes < MAX_CLICHE_STRIP_PASSES) {
    changed = false;
    passes += 1;
    for (const pattern of [
      ...LEADING_EN_CLICHE_PATTERNS,
      ...LEADING_ZH_CLICHE_PATTERNS,
    ]) {
      const next = text.replace(pattern, "").trimStart();
      if (next !== text) {
        text = next;
        changed = true;
      }
    }
  }
  return text;
}

function stripTrailingCliches(input: string): string {
  let text = input.trim();
  let changed = true;
  let passes = 0;
  while (changed && text.length > 0 && passes < 8) {
    changed = false;
    passes += 1;
    for (const pattern of TRAILING_CLICHE_PATTERNS) {
      const next = text.replace(pattern, "").trimEnd();
      if (next !== text) {
        text = next;
        changed = true;
      }
    }
  }
  return text;
}

function stripTechnicalArtifacts(input: string): string {
  return input
    .replace(STACK_TRACE_FRAME_PATTERN, " ")
    .replace(UNIX_ABSOLUTE_PATH_PATTERN, " ")
    .replace(WINDOWS_PATH_PATTERN, " ")
    .replace(REPO_RELATIVE_PATH_CANDIDATE_PATTERN, (match) =>
      FILE_EXTENSION_SUFFIX_PATTERN.test(match) ? " " : match,
    )
    .replace(COMMIT_SHA_PATTERN, " ")
    .replace(HTTP_STATUS_CODE_PATTERN, " ")
    .replace(JSON_KEY_COLON_PATTERN, " ")
    .replace(SNAKE_CASE_KEY_PATTERN, " ");
}

function normalizePunctuation(input: string): string {
  return (
    input
      // Replace every ASCII, fullwidth, and Unicode exclamation variant.
      .replace(/[!\u00A1\u203C\u2755\u2757\u2762\u2763\uFE57]/gu, ".")
      .replace(/[\u2048\u2049]/gu, "?")
      .replace(/\uFF01/gu, "\u3002")
      // Remove empty brackets left after stripping technical tokens.
      .replace(/\(\s*\)|\[\s*\]/gu, " ")
      // Collapse whitespace.
      .replace(/\s+/gu, " ")
      // Remove stray space before punctuation.
      .replace(/\s+([.,;:\u3002\uff0c\uff1b\uff1a])/gu, "$1")
      // Collapse repeated ASCII or CJK periods.
      .replace(/\.{2,}/gu, ".")
      .replace(/\u3002{2,}/gu, "\u3002")
      .replace(/([.\u3002])(?:\s*[.\u3002])+/gu, "$1")
      // Collapse punctuation directly before a terminal period (e.g. ", ." -> ".").
      .replace(/[,;:\uff0c\uff1b\uff1a]+\s*([.\u3002])/gu, "$1")
      // Strip leading dangling punctuation left by stripping.
      .replace(/^[.,;:\-\u3002\uff0c\uff1b\uff1a]+\s*/u, "")
      .trim()
  );
}

function trimEnglishWords(text: string, maxWords: number): string {
  if (maxWords < 1) return "";
  const words = text.split(/\s+/u).filter(Boolean);
  if (words.length <= maxWords) return text;

  const sliced = words.slice(0, maxWords);
  const minBoundary = Math.max(1, Math.floor(maxWords * 0.55));
  let cutIndex = sliced.length;
  for (let i = sliced.length - 1; i >= minBoundary; i -= 1) {
    const token = sliced[i] ?? "";
    if (/[.,;:]$/u.test(token)) {
      cutIndex = i + 1;
      break;
    }
  }
  const joined = sliced
    .slice(0, cutIndex)
    .join(" ")
    .replace(/[,;:\-\s]+$/u, "")
    .trim();
  if (!joined) return "";
  return /[.?\u3002]$/u.test(joined) ? joined : `${joined}.`;
}

function trimChineseChars(text: string, maxChars: number): string {
  if (maxChars < 1) return "";
  const chars = Array.from(text);
  if (chars.length <= maxChars) return text;

  const budget = Math.max(1, maxChars - 1);
  const minBoundary = Math.max(1, Math.floor(budget * 0.45));
  let cutIndex = budget;
  for (let i = budget - 1; i >= minBoundary; i -= 1) {
    const ch = chars[i] ?? "";
    if (/[\u3002\uff0c\uff1b.,;]/u.test(ch)) {
      cutIndex = i;
      break;
    }
  }
  let head = chars.slice(0, cutIndex).join("");
  // Avoid cutting in the middle of an embedded ASCII token.
  const nextChar = chars[cutIndex] ?? "";
  if (/[A-Za-z0-9]$/u.test(head) && /^[A-Za-z0-9]/u.test(nextChar)) {
    head = head.replace(/[A-Za-z0-9]+$/u, "");
  }
  const cleaned = head.replace(/[\u3002\uff0c\uff1b\uff1a.,;:\-\s]+$/u, "");
  if (!cleaned) return "";
  return `${cleaned}\u3002`;
}

/**
 * Enforces Linger's Negative-Persona guardrails on spoken briefing and Bot FM
 * DJ text: zero exclamation marks, no help-desk cliches, no raw SHAs/paths/
 * HTTP codes/JSON keys, and optional spoken-duration word/char capping.
 */
export function sanitizeNegativePersonaText(
  raw: string,
  options: SanitizeNegativePersonaOptions = {},
): string {
  const normalizedInput = normalizeGuardrailInput(raw);
  if (!normalizedInput) return "";

  const withoutTechnical = stripTechnicalArtifacts(normalizedInput);
  const withoutCliches = stripTrailingCliches(
    stripLeadingCliches(withoutTechnical),
  );
  let text = normalizePunctuation(withoutCliches);

  // Run one extra leading-cliche pass in case punctuation normalization exposed another phrase.
  text = normalizePunctuation(stripLeadingCliches(text));

  if (!text) return "";

  const locale = options.locale ?? detectTextLocale(text);
  if (locale === "zh" && options.maxChineseChars !== undefined) {
    text = trimChineseChars(text, options.maxChineseChars);
  } else if (locale === "en" && options.maxEnglishWords !== undefined) {
    text = trimEnglishWords(text, options.maxEnglishWords);
  }

  // Final hard invariant: never emit exclamation marks.
  return normalizePunctuation(text);
}

/**
 * Composes a concise, restrained Bot FM Track 3 DJ drop honoring the negative
 * persona and 3-5 second spoken length caps.
 */
export function composeBotFmDjDropText(input: ComposeBotFmDjDropInput): string {
  const actor = input.actorName?.trim();
  const room = input.roomName?.trim();
  const summary = input.summary.trim();
  const locale = detectTextLocale(
    `${summary} ${actor ?? ""} ${room ?? ""}`,
    input.locale,
  );

  if (input.eventKind === "briefing_excerpt") {
    return sanitizeNegativePersonaText(summary, {
      locale,
      maxChineseChars: 60,
      maxEnglishWords: 40,
    });
  }

  // Pre-composed briefing barge-in acknowledgements stay intact aside from guardrail sanitization.
  if (input.eventKind === "briefing_ack") {
    const sanitized = sanitizeNegativePersonaText(summary, { locale });
    if (sanitized) return sanitized;
    return locale === "zh"
      ? "\u6536\u5230\uff0c\u5df2\u7ecf\u4ea4\u7ed9 Another Me \u53bb\u529e\u3002"
      : "Got it. Handed to Another Me.";
  }

  const cleanSummary = sanitizeNegativePersonaText(summary, { locale });
  const summaryStartsWithActor =
    Boolean(actor) &&
    cleanSummary.toLowerCase().startsWith(actor!.toLowerCase());
  const subject = actor || room || "";

  let rawLine: string;
  if (locale === "zh") {
    const prefix = subject && !summaryStartsWithActor ? subject : "";
    switch (input.eventKind) {
      case "needs_you":
        rawLine = prefix
          ? `${prefix}\u9700\u8981\u4f60\u505a\u51b3\u5b9a\uff1a${cleanSummary}`
          : `\u9700\u8981\u4f60\u505a\u51b3\u5b9a\uff1a${cleanSummary}`;
        break;
      case "error":
        rawLine = prefix
          ? `${prefix}\u9047\u5230\u5f02\u5e38\uff1a${cleanSummary}`
          : `\u9047\u5230\u5f02\u5e38\uff1a${cleanSummary}`;
        break;
      case "waiting_quota":
        rawLine = prefix
          ? `${prefix}\u6b63\u5728\u7b49\u5f85\u914d\u989d\u6062\u590d\uff1a${cleanSummary}`
          : `\u6b63\u5728\u7b49\u5f85\u914d\u989d\u6062\u590d\uff1a${cleanSummary}`;
        break;
      case "done":
        rawLine = prefix
          ? `${prefix}\u5df2\u5b8c\u6210\uff1a${cleanSummary}`
          : cleanSummary || "\u4efb\u52a1\u5df2\u5b8c\u6210\u3002";
        break;
      case "look_around":
        rawLine = prefix
          ? `${prefix}\u5de1\u68c0\u53d1\u73b0\uff1a${cleanSummary}`
          : `\u5de1\u68c0\u53d1\u73b0\uff1a${cleanSummary}`;
        break;
      case "milestone":
        rawLine = prefix
          ? `${prefix}\u8fdb\u5c55\u66f4\u65b0\uff1a${cleanSummary}`
          : `\u8fdb\u5c55\u66f4\u65b0\uff1a${cleanSummary}`;
        break;
      case "working":
        rawLine = prefix
          ? `${prefix}\u6b63\u5728\u5904\u7406\uff1a${cleanSummary}`
          : cleanSummary;
        break;
      case "idle":
        rawLine = prefix
          ? `${prefix}\u5df2\u7a7a\u95f2\uff1a${cleanSummary}`
          : cleanSummary;
        break;
    }
    const capped = sanitizeNegativePersonaText(rawLine, {
      locale: "zh",
      maxChineseChars: BOT_FM_DJ_MAX_CHINESE_CHARS,
    });
    if (!capped) {
      return "\u72b6\u6001\u5df2\u66f4\u65b0\u3002";
    }
    return /[\u3002.?]$/u.test(capped) ? capped : `${capped}\u3002`;
  }

  // English DJ line
  const lead = subject && !summaryStartsWithActor ? subject : "";
  switch (input.eventKind) {
    case "needs_you":
      rawLine = lead
        ? `${lead} needs your call: ${cleanSummary}`
        : `Needs your call: ${cleanSummary}`;
      break;
    case "error":
      rawLine = lead
        ? `${lead} hit a snag: ${cleanSummary}`
        : `Hit a snag: ${cleanSummary}`;
      break;
    case "waiting_quota":
      rawLine = lead
        ? `${lead} paused for quota: ${cleanSummary}`
        : `Paused for quota: ${cleanSummary}`;
      break;
    case "done":
      rawLine = lead ? `${lead} wrapped up: ${cleanSummary}` : cleanSummary;
      break;
    case "look_around":
      rawLine = lead
        ? `${lead} spotted something: ${cleanSummary}`
        : `Spotted on sweep: ${cleanSummary}`;
      break;
    case "milestone":
      rawLine = lead ? `${lead}: ${cleanSummary}` : cleanSummary;
      break;
    case "working":
      rawLine = lead ? `${lead} is on ${cleanSummary}` : cleanSummary;
      break;
    case "idle":
      rawLine = lead ? `${lead} is clear: ${cleanSummary}` : cleanSummary;
      break;
  }

  const capped = sanitizeNegativePersonaText(rawLine, {
    locale: "en",
    maxEnglishWords: BOT_FM_DJ_MAX_ENGLISH_WORDS,
  });
  if (!capped) {
    return "Status updated.";
  }
  return /[.?\u3002]$/u.test(capped) ? capped : `${capped}.`;
}
