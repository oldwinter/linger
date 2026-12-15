export type LocalStyleSourceKind =
  | "obsidian_vault"
  | "local_notes"
  | "sent_samples";

export interface LocalStyleSample {
  readonly sourceKind: LocalStyleSourceKind;
  readonly label: string;
  readonly text: string;
}

export interface LocalStyleAnalysis {
  readonly sampleCount: number;
  readonly sourceLabels: readonly string[];
  readonly dominantLanguage: "zh" | "en" | "mixed";
  readonly openingHabits: readonly string[];
  readonly requestFraming: readonly string[];
  readonly rhythmNotes: readonly string[];
  readonly frequentPhrases: readonly string[];
  readonly bannedAiCliches: readonly string[];
  readonly signOffHabits: readonly string[];
}

export const STYLE_PROFILE_PROVENANCE = "style-profile.md";
export const STYLE_PROFILE_DEFAULT_TITLE = "Personal Writing Style Profile";

// Common AI-sounding filler phrases (English + Chinese via Unicode escapes).
const DEFAULT_EN_AI_CLICHES = [
  "Certainly!",
  "I'd be happy to",
  "Great question!",
  "Delve into",
  "In conclusion",
  "Hope this helps!",
  "It is worth noting that",
  "Tapestry of",
] as const;

const DEFAULT_ZH_AI_CLICHES = [
  "\u603b\u800c\u8a00\u4e4b",
  "\u7efc\u4e0a\u6240\u8ff0",
  "\u503c\u5f97\u6ce8\u610f\u7684\u662f",
  "\u5f88\u9ad8\u5174\u4e3a\u60a8\u89e3\u7b54",
  "\u5e0c\u671b\u4ee5\u4e0a\u5185\u5bb9\u5bf9\u60a8\u6709\u6240\u5e2e\u52a9",
  "\u8d4b\u80fd",
  "\u6293\u624b",
] as const;

const EN_STOPWORDS = new Set([
  "the",
  "and",
  "for",
  "that",
  "this",
  "with",
  "from",
  "your",
  "have",
  "will",
  "would",
  "could",
  "should",
  "about",
  "there",
  "their",
  "what",
  "when",
  "where",
  "which",
  "just",
  "into",
  "also",
  "more",
  "some",
  "only",
  "very",
  "been",
  "were",
  "they",
  "them",
  "then",
  "than",
]);

const GREETING_OPENING_PATTERN =
  /^(?:hi|hey|hello|dear|morning|afternoon|good\s+morning|good\s+afternoon|\u4f60\u597d|\u5927\u5bb6\u597d|\u54c8\u55bd|\u65e9|\u65e9\u5b89|hi\s+all)/iu;

const COLLABORATIVE_ASK_PATTERN =
  /(?:\b(?:could\s+you|can\s+you|would\s+you|let'?s|please\s+help|mind\s+checking)\b|\u9ebb\u70e6|\u5e2e\u6211|\u5e2e\u5fd9|\u770b\u4e0b|\u770b\u4e00\u4e0b|\u80fd\u4e0d\u80fd|\u65b9\u4fbf)/iu;

const DIRECT_ASK_PATTERN =
  /(?:\b(?:need|please\s+(?:send|update|fix|check|share|review)|action\s+needed|let\s+me\s+know)\b|\u8bf7\u5728|\u786e\u8ba4\u4e00\u4e0b|\u540c\u6b65\u4e00\u4e0b|\u5b89\u6392|\u8ddf\u8fdb|\u76f4\u63a5)/iu;

const SIGN_OFF_PATTERN =
  /^(?:thanks|thank\s+you|best|regards|cheers|tx|thx|best\s+regards|\u8c22\u8c22|\u611f\u8c22|\u8f9b\u82e6|\u8f9b\u82e6\u4e86|\u591a\u8c22|br)[,!.\uFF0C\uFF01\u3002\s]*$/iu;

/**
 * Strips frontmatter, code blocks, email headers, URLs, emails, and potential
 * secrets so local style stats reflect authentic prose without leaking PII.
 */
export function sanitizeSampleText(raw: string): string {
  let text = raw.replace(/\r\n?/g, "\n").trim();
  // Strip YAML frontmatter
  if (text.startsWith("---\n")) {
    const endIdx = text.indexOf("\n---\n", 4);
    if (endIdx >= 0) {
      text = text.slice(endIdx + 5);
    }
  }
  // Strip fenced code blocks and email headers
  text = text.replace(/```[\s\S]*?```/gu, " ");
  text = text.replace(
    /^(?:From|To|Cc|Bcc|Date|Subject|Message-ID|MIME-Version|Content-Type):.*$/gimu,
    "",
  );
  // Scrub URLs, emails, long hex/API-key-like tokens, and phone-like digit runs
  text = text.replace(/https?:\/\/\S+/gu, "");
  text = text.replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/giu, "");
  text = text.replace(
    /\b(?:sk|pk|ghp|gho|xoxb|xoxp|AKIA)[-_A-Za-z0-9]{10,}\b/gu,
    "",
  );
  text = text.replace(/\b\d{7,}\b/gu, "");
  // Strip Markdown formatting markers while keeping readable text
  text = text
    .replace(/^#{1,6}\s+/gmu, "")
    .replace(/!\[[^\]]*\]\([^)]*\)/gu, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/gu, "$1")
    .replace(/[*_`~>]/gu, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return text;
}

/** Splits pasted sent-message blocks separated by `---` or blank lines while preserving trailing sign-offs. */
export function splitPastedSamples(raw: string): string[] {
  const normalized = raw.replace(/\r\n?/g, "\n").trim();
  if (!normalized) return [];
  const dividerPattern = /\n\s*(?:---+|===+)\s*\n/u;
  if (dividerPattern.test(normalized)) {
    return normalized
      .split(dividerPattern)
      .map((chunk) => chunk.trim())
      .filter((chunk) => chunk.length >= 12);
  }
  const paragraphs = normalized
    .split(/\n{2,}/u)
    .map((chunk) => chunk.trim())
    .filter(Boolean);
  const merged: string[] = [];
  for (const para of paragraphs) {
    if (merged.length > 0 && SIGN_OFF_PATTERN.test(para)) {
      merged[merged.length - 1] = `${merged[merged.length - 1]}\n\n${para}`;
    } else {
      merged.push(para);
    }
  }
  return merged.filter((chunk) => chunk.length >= 12);
}

function splitSentences(text: string): string[] {
  return text
    .split(/[\n.!?\u3002\uFF01\uFF1F]+/u)
    .map((s) => s.trim())
    .filter((s) => s.length >= 2);
}

function countCjkChars(text: string): number {
  return (text.match(/[\u4E00-\u9FFF]/gu) ?? []).length;
}

function countLatinWords(text: string): number {
  return (text.match(/[A-Za-z0-9']+/gu) ?? []).length;
}

function sentenceUnitLength(sentence: string): number {
  const cjk = countCjkChars(sentence);
  const words = countLatinWords(sentence);
  // Normalize ~1.5 CJK chars to ~1 English word for mixed rhythm stats.
  return Math.round(words + cjk / 1.5);
}

function extractFrequentPhrases(
  cleanedSamples: readonly string[],
  dominantLanguage: "zh" | "en" | "mixed",
): string[] {
  const counts = new Map<string, number>();

  for (const sample of cleanedSamples) {
    const seenInSample = new Set<string>();

    // English 2-word phrases
    if (dominantLanguage !== "zh") {
      const words = (sample.toLowerCase().match(/[a-z']{2,}/gu) ?? []).filter(
        (w) => w.length >= 2,
      );
      for (let i = 0; i < words.length - 1; i += 1) {
        const a = words[i]!;
        const b = words[i + 1]!;
        if (EN_STOPWORDS.has(a) && EN_STOPWORDS.has(b)) continue;
        if (a.length < 3 && b.length < 3) continue;
        const phrase = `${a} ${b}`;
        if (seenInSample.has(phrase)) continue;
        seenInSample.add(phrase);
        counts.set(phrase, (counts.get(phrase) ?? 0) + 1);
      }
    }

    // Chinese 2-to-4-char recurring discourse phrases (e.g. connectors / expressions)
    if (dominantLanguage !== "en") {
      const cjkRuns = sample.match(/[\u4E00-\u9FFF]{2,}/gu) ?? [];
      for (const run of cjkRuns) {
        const maxLen = Math.min(4, run.length);
        for (let len = 2; len <= maxLen; len += 1) {
          for (let i = 0; i <= run.length - len; i += 1) {
            const gram = run.slice(i, i + len);
            if (seenInSample.has(gram)) continue;
            seenInSample.add(gram);
            counts.set(gram, (counts.get(gram) ?? 0) + 1);
          }
        }
      }
    }
  }

  const minCount = cleanedSamples.length >= 3 ? 2 : 1;
  const ranked = [...counts.entries()]
    .filter(([, count]) => count >= minCount)
    .sort((a, b) => b[1] - a[1] || b[0].length - a[0].length)
    .map(([phrase]) => phrase);

  // Drop substrings of already-selected higher-ranked phrases.
  const deduped: string[] = [];
  for (const phrase of ranked) {
    if (
      deduped.some((kept) => kept.includes(phrase) || phrase.includes(kept))
    ) {
      continue;
    }
    deduped.push(phrase);
    if (deduped.length >= 8) break;
  }
  return deduped;
}

/**
 * Runs 100% locally on user-authorized samples (0 bytes sent externally) and
 * extracts concrete personal writing style signals.
 */
export function analyzeLocalWritingStyle(
  samples: readonly LocalStyleSample[],
): LocalStyleAnalysis {
  const cleaned = samples
    .map((sample) => ({
      ...sample,
      text: sanitizeSampleText(sample.text),
    }))
    .filter((sample) => sample.text.length >= 8);

  if (cleaned.length === 0) {
    return {
      bannedAiCliches: [...DEFAULT_EN_AI_CLICHES.slice(0, 5)],
      dominantLanguage: "en",
      frequentPhrases: [],
      openingHabits: ["Lead directly with the main point in plain language."],
      requestFraming: ["State what is needed clearly in 1-2 short sentences."],
      rhythmNotes: ["Prefer short, direct sentences and compact paragraphs."],
      sampleCount: 0,
      signOffHabits: ["End crisply without boilerplate filler."],
      sourceLabels: [],
    };
  }

  const combined = cleaned.map((s) => s.text).join("\n");
  const totalCjk = countCjkChars(combined);
  const totalWords = countLatinWords(combined);
  const dominantLanguage: "zh" | "en" | "mixed" =
    totalCjk > totalWords * 1.4
      ? "zh"
      : totalWords > totalCjk * 2
        ? "en"
        : "mixed";

  const sentences = cleaned.flatMap((s) => splitSentences(s.text));
  const unitLengths = sentences.map(sentenceUnitLength).filter((n) => n > 0);
  const avgUnits =
    unitLengths.length > 0
      ? Math.round(
          unitLengths.reduce((acc, n) => acc + n, 0) / unitLengths.length,
        )
      : 12;
  const shortRatio =
    unitLengths.length > 0
      ? Math.round(
          (unitLengths.filter((n) => n <= 14).length / unitLengths.length) *
            100,
        )
      : 60;

  // Opening habits
  let greetingCount = 0;
  let questionOpeningCount = 0;
  const exampleOpeners: string[] = [];
  for (const sample of cleaned) {
    const firstLine = sample.text.split("\n")[0]?.trim() ?? "";
    if (!firstLine) continue;
    if (GREETING_OPENING_PATTERN.test(firstLine)) {
      greetingCount += 1;
    }
    if (/[?\uFF1F]/u.test(firstLine.slice(0, 80))) {
      questionOpeningCount += 1;
    }
    const snippet = firstLine.slice(0, 48).trim();
    if (snippet && exampleOpeners.length < 3) {
      exampleOpeners.push(snippet);
    }
  }
  const greetingShare = greetingCount / cleaned.length;
  const openingHabits: string[] = [];
  if (greetingShare >= 0.5) {
    openingHabits.push(
      "Opens with a brief, warm greeting before jumping into the point.",
    );
  } else if (greetingShare > 0) {
    openingHabits.push(
      "Usually jumps straight to the topic; uses brief greetings only when context calls for it.",
    );
  } else {
    openingHabits.push(
      "Skips small-talk greetings and leads directly with the core point or update.",
    );
  }
  if (questionOpeningCount / cleaned.length >= 0.35) {
    openingHabits.push(
      "Frequently opens with a concrete question to align quickly.",
    );
  }

  // Request framing
  let collaborativeAsks = 0;
  let directAsks = 0;
  let numberedStepsCount = 0;
  for (const sample of cleaned) {
    if (COLLABORATIVE_ASK_PATTERN.test(sample.text)) collaborativeAsks += 1;
    if (DIRECT_ASK_PATTERN.test(sample.text)) directAsks += 1;
    if (/^\s*(?:1\.|1\)|- )/mu.test(sample.text)) numberedStepsCount += 1;
  }
  const requestFraming: string[] = [];
  if (collaborativeAsks >= directAsks && collaborativeAsks > 0) {
    requestFraming.push(
      "Frames requests collaboratively and politely without stiff corporate wording.",
    );
  } else if (directAsks > 0) {
    requestFraming.push(
      "Frames requests directly with clear ownership and expected next steps.",
    );
  } else {
    requestFraming.push(
      "Keeps asks concise, concrete, and focused on decisions rather than background.",
    );
  }
  if (numberedStepsCount / cleaned.length >= 0.3) {
    requestFraming.push(
      "Uses brief numbered items when listing multiple deliverables or checkpoints.",
    );
  } else {
    requestFraming.push(
      "Prefers flowing short paragraphs over heavy nested outlines.",
    );
  }

  // Sentence length & rhythm
  const rhythmNotes: string[] = [];
  if (avgUnits <= 11) {
    rhythmNotes.push(
      `Crisp, punchy cadence (avg ~${avgUnits} words/units per sentence; ${shortRatio}% short sentences).`,
    );
  } else if (avgUnits <= 18) {
    rhythmNotes.push(
      `Balanced conversational rhythm (avg ~${avgUnits} words/units per sentence; ${shortRatio}% short sentences).`,
    );
  } else {
    rhythmNotes.push(
      `Detailed, explanatory sentences (avg ~${avgUnits} words/units per sentence; mix in short anchor lines for clarity).`,
    );
  }
  const exclamations = (combined.match(/[!\uFF01]/gu) ?? []).length;
  if (exclamations <= Math.max(1, Math.floor(cleaned.length / 2))) {
    rhythmNotes.push("Restrained punctuation; rarely uses exclamation marks.");
  } else {
    rhythmNotes.push("Occasional exclamation marks to convey genuine warmth.");
  }

  // Frequent authentic phrases
  const frequentPhrases = extractFrequentPhrases(
    cleaned.map((s) => s.text),
    dominantLanguage,
  );

  // Banned AI clichés (only ban phrases the user does not naturally use)
  const lowerCombined = combined.toLowerCase();
  const clichePool =
    dominantLanguage === "zh"
      ? [...DEFAULT_ZH_AI_CLICHES, ...DEFAULT_EN_AI_CLICHES.slice(0, 3)]
      : dominantLanguage === "en"
        ? [...DEFAULT_EN_AI_CLICHES]
        : [
            ...DEFAULT_EN_AI_CLICHES.slice(0, 5),
            ...DEFAULT_ZH_AI_CLICHES.slice(0, 5),
          ];
  const bannedAiCliches = clichePool.filter(
    (phrase) => !lowerCombined.includes(phrase.toLowerCase()),
  );

  // Sign-off habits
  const detectedSignOffs: string[] = [];
  let signOffHits = 0;
  for (const sample of cleaned) {
    const lines = sample.text
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
    const tailLines = lines.slice(-2);
    const matched = tailLines.find((line) => SIGN_OFF_PATTERN.test(line));
    if (matched) {
      signOffHits += 1;
      if (
        !detectedSignOffs.some(
          (item) => item.toLowerCase() === matched.toLowerCase(),
        )
      ) {
        detectedSignOffs.push(matched);
      }
    }
  }
  const signOffHabits: string[] = [];
  if (signOffHits / cleaned.length >= 0.4) {
    signOffHabits.push(
      detectedSignOffs.length > 0
        ? `Closes concisely with short sign-offs such as: ${detectedSignOffs.slice(0, 3).join(" / ")}.`
        : "Closes with a brief, polite sign-off.",
    );
  } else {
    signOffHabits.push(
      "Ends cleanly once the point is made; skips redundant sign-offs and 'let me know if you need anything else' tails.",
    );
  }

  const uniqueSources = [...new Set(cleaned.map((s) => s.label))].slice(0, 6);

  return {
    bannedAiCliches,
    dominantLanguage,
    frequentPhrases,
    openingHabits,
    requestFraming,
    rhythmNotes,
    sampleCount: cleaned.length,
    signOffHabits,
    sourceLabels: uniqueSources,
  };
}

/**
 * Renders a human-readable, Obsidian-friendly `style-profile.md` covering all
 * five writing dimensions, staying compact for direct runtime prompt mounting.
 */
export function renderStyleProfileMarkdown(
  analysis: LocalStyleAnalysis,
): string {
  const lines: string[] = [
    "# Personal Writing Style Profile",
    "",
    `_Generated 100% locally on-device from ${analysis.sampleCount} authorized sample${analysis.sampleCount === 1 ? "" : "s"} (0 bytes uploaded). Edit freely to refine your voice._`,
    "",
    "## Opening Habits",
    ...analysis.openingHabits.map((item) => `- ${item}`),
    "",
    "## Request Framing",
    ...analysis.requestFraming.map((item) => `- ${item}`),
    "",
    "## Sentence Length & Rhythm",
    ...analysis.rhythmNotes.map((item) => `- ${item}`),
    "",
    "## Frequent Phrases & Vocabulary",
    ...(analysis.frequentPhrases.length > 0
      ? [
          `- Natural expressions seen in my writing: ${analysis.frequentPhrases.join(", ")}`,
        ]
      : ["- Keep vocabulary plain, direct, and everyday."]),
    "",
    "## Banned AI-Cliche Phrases",
    ...analysis.bannedAiCliches.map((phrase) => `- Avoid "${phrase}"`),
    "",
    "## Sign-Off & Closing",
    ...analysis.signOffHabits.map((item) => `- ${item}`),
  ];

  return lines.join("\n").slice(0, 3400).trim();
}
