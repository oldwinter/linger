/**
 * Bilingual and code-identifier tokenizer for BM25F memory retrieval.
 *
 * Uses a single-pass linear charCode scanner with a zero-regex ASCII fast path
 * and monomorphic token sink to avoid per-token RegExpExecArray and closure
 * allocations on hot search paths.
 */

export const HAN_BIGRAM_WEIGHT = 0.55;
export const HAN_UNIGRAM_WEIGHT = 0.3;
export const HAN_ISOLATED_UNIGRAM_WEIGHT = 0.85;
export const ALTERNATE_TERM_WEIGHT = 0.75;

export interface QueryTerm {
  term: string;
  weight: number;
  inPrimary: boolean;
}

/**
 * Single monomorphic token consumer avoiding per-call closure allocations on
 * the document-indexing hot path.
 */
export interface TokenSink {
  /** 0 = collect into `tokens`, 1 = ingest query, 2 = index document field. */
  mode: 0 | 1 | 2;
  tokens: string[];
  // Query-mode fields
  isPrimary: boolean;
  queryTerms: QueryTerm[];
  termIndex: Map<string, number>;
  primarySet: Set<number>;
  phrasePairs: Set<string>;
  childrenByParent: Map<number, Set<number>>;
  seenLocal: Set<number>;
  localIndices: number[];
  // Document-mode fields
  hasPhrasePairs: boolean;
  hasHanTerms: boolean;
  hasNonHanTerms: boolean;
  fieldSlot: 0 | 1 | 2 | 3 | 4;
  fieldLen: number;
  tfMap: Map<number, number> | undefined;
  fieldTfs: [
    Map<number, number> | undefined,
    Map<number, number> | undefined,
    Map<number, number> | undefined,
    Map<number, number> | undefined,
    Map<number, number> | undefined,
  ];
  scratchMatched: Uint8Array;
  scratchIndices: number[];
  matchedPairs: Set<string> | undefined;
  prevStreamTerm: string | undefined;
}

// Sticky matcher for rare non-ASCII, non-Han letters/numbers (accented Latin,
// Greek, etc.) without slicing the remaining string.
const NON_HAN_UNICODE_WORD_RE = /[\p{L}\p{N}_]+/uy;

// Purely grammatical English function words & interrogatives.
const ENGLISH_STOPWORDS = new Set(
  (
    "a an the is are was were be been being am do does did have has had " +
    "will would shall should can could may might must to of in on at by for " +
    "with about from into onto as that this these those it its we our us you " +
    "your they their them he him his she her i my me who what where when why " +
    "how which whom whose and or but if then than so not no nor both all any " +
    "each there here very just also still only"
  ).split(" "),
);

// Multi-character Chinese interrogative and filler phrases stripped as span
// boundaries before bigramming (Unicode escapes keep source English-only).
const HAN_STOP_PHRASES_RE =
  /\u4ec0\u4e48\u65f6\u5019|\u4e3a\u4ec0\u4e48|\u662f\u4e0d\u662f|\u6709\u6ca1\u6709|\u4ec0\u4e48|\u600e\u4e48|\u600e\u6837|\u5982\u4f55|\u54ea\u91cc|\u54ea\u4e9b|\u54ea\u4e2a|\u591a\u5c11|\u591a\u4e45|\u65f6\u5019|\u662f\u5426|\u8bf7\u95ee|\u5e73\u65f6|\u53ef\u4ee5|\u80fd\u5426|\u4e00\u4e0b|\u76ee\u524d|\u73b0\u5728/gu;

// Unambiguous single-character Han grammatical particles & interrogatives.
const HAN_SPLIT_PARTICLE_CODES = new Set([
  0x7684, 0x4e86, 0x5417, 0x5462, 0x5427, 0x554a, 0x5440, 0x5566, 0x561b,
  0x4e48, 0x5565, 0x8c01, 0x54ea, 0x600e, 0x4ec0,
]);

// Function Han unigrams omitted as standalone tokens (still permitted inside
// domain bigrams such as \u4e0a\u7ebf, \u5728\u7ebf, \u8d85\u65f6).
const HAN_STOP_UNIGRAM_CODES = new Set([
  ...HAN_SPLIT_PARTICLE_CODES,
  0x662f,
  0x5728,
  0x6709,
  0x548c,
  0x4e0e,
  0x6216,
  0x4e5f,
  0x90fd,
  0x5c31,
  0x628a,
  0x88ab,
  0x7ed9,
  0x8ba9,
  0x4ece,
  0x5bf9,
  0x4e3a,
  0x4ee5,
  0x53ca,
  0x4e2a,
  0x8fd9,
  0x90a3,
  0x6211,
  0x4f60,
  0x4ed6,
  0x5979,
  0x5b83,
  0x4eec,
  0x53eb,
  0x51e0,
  0x591a,
  0x5c11,
  0x4e0a,
  0x4e0b,
  0x4e2d,
  0x91cc,
  0x7740,
  0x4e4b,
  0x53ef,
  0x80fd,
  0x4f1a,
  0x8981,
  0x4e0d,
  0x6ca1,
  0x5f88,
  0x6700,
  0x66f4,
  0x5df2,
  0x5c06,
  0x5e76,
  0x4f46,
  0x800c,
  0x5982,
  0x56e0,
  0x6240,
  0x6bcf,
  0x8be5,
  0x6b64,
  0x5176,
]);

const HAN_STOP_BIGRAMS = new Set([
  "\u662f\u4e0d",
  "\u4e0d\u662f",
  "\u6709\u6ca1",
  "\u6ca1\u6709",
  "\u8fd8\u662f",
  "\u5c31\u662f",
  "\u8fd9\u4e2a",
  "\u90a3\u4e2a",
  "\u8fd9\u4e9b",
  "\u90a3\u4e9b",
  "\u6211\u4eec",
  "\u4f60\u4eec",
  "\u4ed6\u4eec",
  "\u81ea\u5df1",
  "\u5df2\u7ecf",
  "\u6b63\u5728",
  "\u4ee5\u540e",
  "\u4e4b\u524d",
  "\u4e4b\u540e",
]);

const DOUBLE_CONSONANT_CODES = new Set([98, 100, 103, 109, 110, 112, 114, 116]);

export const EMPTY_TERM_INDEX = new Map<string, number>();
export const EMPTY_STRING_SET = new Set<string>();
export const EMPTY_NUMBER_SET = new Set<number>();
export const EMPTY_CHILDREN = new Map<number, Set<number>>();
export const EMPTY_SCRATCH = new Uint8Array(0);

function hasNonAsciiChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    if (value.charCodeAt(i) > 127) return true;
  }
  return false;
}

export function isHanCode(code: number): boolean {
  return (
    (code >= 0x3400 && code <= 0x4dbf) ||
    (code >= 0x4e00 && code <= 0x9fff) ||
    (code >= 0xf900 && code <= 0xfaff)
  );
}

function isNonAsciiPunctOrSymbol(code: number): boolean {
  return (
    (code >= 0x2000 && code <= 0x206f) ||
    (code >= 0x3000 && code <= 0x303f) ||
    (code >= 0xff00 && code <= 0xff0f) ||
    (code >= 0xff1a && code <= 0xff20) ||
    (code >= 0xff3b && code <= 0xff40) ||
    (code >= 0xff5b && code <= 0xff65)
  );
}

function isAsciiLower(code: number): boolean {
  return code >= 97 && code <= 122;
}

function isAsciiUpper(code: number): boolean {
  return code >= 65 && code <= 90;
}

function isAsciiDigit(code: number): boolean {
  return code >= 48 && code <= 57;
}

function isAsciiLetter(code: number): boolean {
  return isAsciiLower(code) || isAsciiUpper(code);
}

function isAsciiWordChar(code: number): boolean {
  return (
    isAsciiLower(code) ||
    isAsciiUpper(code) ||
    isAsciiDigit(code) ||
    code === 95
  );
}

function isPureAsciiDigits(raw: string): boolean {
  const len = raw.length;
  if (len === 0) return false;
  for (let i = 0; i < len; i += 1) {
    if (!isAsciiDigit(raw.charCodeAt(i))) return false;
  }
  return true;
}

function collapseDoubleConsonant(word: string): string {
  const len = word.length;
  if (len < 3) return word;
  const last = word.charCodeAt(len - 1);
  if (last === word.charCodeAt(len - 2) && DOUBLE_CONSONANT_CODES.has(last)) {
    return word.slice(0, -1);
  }
  return word;
}

/**
 * Light, deterministic English inflectional stemmer for pure lowercase ASCII
 * words. Fast-exits on the final character code when no suffix rule applies.
 */
function stemAsciiLower(word: string): string {
  const len = word.length;
  if (len < 4) return word;
  const last = word.charCodeAt(len - 1);
  // Only words ending in s(115), y(121), n(110), g(103), d(100), e(101) stem.
  if (
    last !== 115 &&
    last !== 121 &&
    last !== 110 &&
    last !== 103 &&
    last !== 100 &&
    last !== 101
  ) {
    return word;
  }

  let w = word;
  if (last === 115) {
    if (w.length > 4 && w.endsWith("ies")) {
      w = `${w.slice(0, -3)}y`;
    } else if (w.length > 5 && w.endsWith("sses")) {
      w = w.slice(0, -2);
    } else if (
      w.length > 4 &&
      (w.endsWith("ches") ||
        w.endsWith("shes") ||
        w.endsWith("xes") ||
        w.endsWith("zes"))
    ) {
      w = w.slice(0, -2);
    } else if (
      !w.endsWith("ss") &&
      !w.endsWith("us") &&
      !w.endsWith("is") &&
      !w.endsWith("os") &&
      !w.endsWith("as")
    ) {
      w = w.slice(0, -1);
    }
  }

  const tailAfterPlural = w.charCodeAt(w.length - 1);
  if (tailAfterPlural === 121) {
    if (w.length > 6 && w.endsWith("ally")) {
      w = w.slice(0, -4);
    } else if (w.length > 5 && w.endsWith("ily")) {
      w = `${w.slice(0, -3)}y`;
    } else if (w.length > 5 && w.endsWith("ly") && !w.endsWith("bly")) {
      w = w.slice(0, -2);
    }
  } else if (tailAfterPlural === 110) {
    if (w.length > 6 && w.endsWith("ation")) {
      w = `${w.slice(0, -5)}at`;
    } else if (w.length > 6 && w.endsWith("ition")) {
      w = `${w.slice(0, -5)}it`;
    } else if (w.length > 6 && w.endsWith("ision")) {
      w = `${w.slice(0, -5)}id`;
    }
  } else if (tailAfterPlural === 103) {
    if (w.length > 5 && w.endsWith("ing")) {
      w = collapseDoubleConsonant(w.slice(0, -3));
    }
  } else if (tailAfterPlural === 100) {
    if (w.length > 4 && w.endsWith("ied")) {
      w = `${w.slice(0, -3)}y`;
    } else if (w.length > 4 && w.endsWith("ed")) {
      w = collapseDoubleConsonant(w.slice(0, -2));
    }
  }

  if (
    w.length >= 5 &&
    w.charCodeAt(w.length - 1) === 101 &&
    !w.endsWith("ee") &&
    !w.endsWith("ye") &&
    !w.endsWith("oe")
  ) {
    w = w.slice(0, -1);
  }
  return w;
}

function stemEnglish(word: string): string {
  const len = word.length;
  if (len < 4) return word;
  for (let i = 0; i < len; i += 1) {
    if (!isAsciiLower(word.charCodeAt(i))) return word;
  }
  return stemAsciiLower(word);
}

/** Splits snake_case, camelCase, PascalCase, acronyms, and letter-digit runs. */
function splitCompoundIdentifier(raw: string): string[] {
  const parts: string[] = [];
  let start = 0;
  const len = raw.length;
  for (let i = 0; i < len; i += 1) {
    const code = raw.charCodeAt(i);
    if (code === 95) {
      if (i > start) parts.push(raw.slice(start, i));
      start = i + 1;
      continue;
    }
    if (i <= start) continue;
    const prev = raw.charCodeAt(i - 1);
    const next = i + 1 < len ? raw.charCodeAt(i + 1) : 0;
    const lowerOrDigitToUpper =
      (isAsciiLower(prev) || isAsciiDigit(prev)) && isAsciiUpper(code);
    const acronymToWord =
      isAsciiUpper(prev) && isAsciiUpper(code) && isAsciiLower(next);
    const letterDigitTransition =
      (isAsciiLetter(prev) && isAsciiDigit(code)) ||
      (isAsciiDigit(prev) && isAsciiLetter(code));
    if (lowerOrDigitToUpper || acronymToWord || letterDigitTransition) {
      parts.push(raw.slice(start, i));
      start = i;
    }
  }
  if (start < len) parts.push(raw.slice(start));
  return parts;
}

function pushToken(
  sink: TokenSink,
  term: string,
  baseWeight: number,
  isStreamToken: boolean,
  parentTerm?: string,
): void {
  if (sink.mode === 2) {
    sink.fieldLen += 1;
    const tIdx = sink.termIndex.get(term);
    if (tIdx !== undefined) {
      let tfMap = sink.tfMap;
      if (!tfMap) {
        tfMap = new Map<number, number>();
        sink.tfMap = tfMap;
        sink.fieldTfs[sink.fieldSlot] = tfMap;
      }
      tfMap.set(tIdx, (tfMap.get(tIdx) ?? 0) + 1);
      if (sink.scratchMatched[tIdx] === 0) {
        sink.scratchMatched[tIdx] = 1;
        sink.scratchIndices.push(tIdx);
      }
      if (sink.hasPhrasePairs && isStreamToken) {
        if (sink.prevStreamTerm) {
          const pairKey = `${sink.prevStreamTerm}\0${term}`;
          if (sink.phrasePairs.has(pairKey)) {
            sink.matchedPairs ??= new Set<string>();
            sink.matchedPairs.add(pairKey);
          }
        }
        sink.prevStreamTerm = term;
      }
    } else if (sink.hasPhrasePairs && isStreamToken) {
      sink.prevStreamTerm = undefined;
    }
    return;
  }

  if (sink.mode === 0) {
    sink.tokens.push(term);
    return;
  }

  // mode === 1: query ingestion
  const weight = sink.isPrimary
    ? baseWeight
    : baseWeight * ALTERNATE_TERM_WEIGHT;
  let idx = sink.termIndex.get(term);
  if (idx !== undefined) {
    const entry = sink.queryTerms[idx]!;
    if (sink.isPrimary) {
      entry.inPrimary = true;
      if (weight > entry.weight) entry.weight = weight;
    }
  } else {
    idx = sink.queryTerms.length;
    sink.queryTerms.push({ term, weight, inPrimary: sink.isPrimary });
    sink.termIndex.set(term, idx);
  }
  if (sink.isPrimary) sink.primarySet.add(idx);
  if (!sink.seenLocal.has(idx)) {
    sink.seenLocal.add(idx);
    sink.localIndices.push(idx);
  }
  if (parentTerm) {
    const parentIdx = sink.termIndex.get(parentTerm);
    if (parentIdx !== undefined && parentIdx !== idx) {
      let children = sink.childrenByParent.get(parentIdx);
      if (!children) {
        children = new Set<number>();
        sink.childrenByParent.set(parentIdx, children);
      }
      children.add(idx);
    }
  }
  if (sink.isPrimary && isStreamToken) {
    if (sink.prevStreamTerm && sink.prevStreamTerm !== term) {
      sink.phrasePairs.add(`${sink.prevStreamTerm}\0${term}`);
    }
    sink.prevStreamTerm = term;
  }
}

function countHanRunLength(value: string, start: number, end: number): number {
  let count = 0;
  let runLen = 0;
  for (let i = start; i < end; i += 1) {
    const code = value.charCodeAt(i);
    if (HAN_SPLIT_PARTICLE_CODES.has(code)) {
      if (runLen > 1) count += runLen - 1;
      runLen = 0;
    } else {
      runLen += 1;
      if (!HAN_STOP_UNIGRAM_CODES.has(code)) count += 1;
    }
  }
  if (runLen > 1) count += runLen - 1;
  return count;
}

function emitHanSpan(
  segment: string,
  spanStart: number,
  end: number,
  filterStopwords: boolean,
  sink: TokenSink,
): void {
  const spanLen = end - spanStart;
  if (spanLen <= 0) return;
  if (spanLen === 1) {
    const code = segment.charCodeAt(spanStart);
    if (!filterStopwords || !HAN_STOP_UNIGRAM_CODES.has(code)) {
      pushToken(sink, segment[spanStart]!, HAN_ISOLATED_UNIGRAM_WEIGHT, true);
    }
    return;
  }
  let emittedBigram = false;
  for (let i = spanStart; i + 1 < end; i += 1) {
    const bg = segment.slice(i, i + 2);
    if (!filterStopwords || !HAN_STOP_BIGRAMS.has(bg)) {
      pushToken(sink, bg, HAN_BIGRAM_WEIGHT, true);
      emittedBigram = true;
    }
  }
  const uniWeight = emittedBigram
    ? HAN_UNIGRAM_WEIGHT
    : HAN_ISOLATED_UNIGRAM_WEIGHT;
  for (let i = spanStart; i < end; i += 1) {
    const code = segment.charCodeAt(i);
    if (!filterStopwords || !HAN_STOP_UNIGRAM_CODES.has(code)) {
      pushToken(sink, segment[i]!, uniWeight, false);
    }
  }
}

function emitHanSegment(
  segment: string,
  filterStopwords: boolean,
  sink: TokenSink,
): void {
  const segLen = segment.length;
  if (segLen === 0) return;
  let spanStart = 0;
  for (let i = 0; i < segLen; i += 1) {
    if (
      filterStopwords &&
      HAN_SPLIT_PARTICLE_CODES.has(segment.charCodeAt(i))
    ) {
      emitHanSpan(segment, spanStart, i, true, sink);
      spanStart = i + 1;
    }
  }
  emitHanSpan(segment, spanStart, segLen, filterStopwords, sink);
}

function emitHanRun(
  raw: string,
  filterStopwords: boolean,
  sink: TokenSink,
): void {
  if (!filterStopwords || raw.length < 2) {
    emitHanSpan(raw, 0, raw.length, filterStopwords, sink);
    return;
  }
  HAN_STOP_PHRASES_RE.lastIndex = 0;
  if (!HAN_STOP_PHRASES_RE.test(raw)) {
    emitHanSegment(raw, true, sink);
    return;
  }
  const segments = raw.split(HAN_STOP_PHRASES_RE);
  for (let s = 0; s < segments.length; s += 1) {
    emitHanSegment(segments[s]!, true, sink);
  }
}

function emitDottedVersion(raw: string, sink: TokenSink): void {
  const lower = raw.toLowerCase();
  pushToken(sink, lower, 1.0, true);
  const stripped =
    lower.startsWith("v") && lower.length > 2 ? lower.slice(1) : lower;
  if (stripped !== lower) {
    pushToken(sink, stripped, 1.0, false, lower);
  }
  for (const segment of stripped.split(".")) {
    if (!segment) continue;
    pushToken(sink, segment, 1.0, false, lower);
    if (!isPureAsciiDigits(segment)) {
      const digits = segment.replace(/[a-z]+$/u, "");
      if (digits && digits !== segment) {
        pushToken(sink, digits, 1.0, false, lower);
      }
    }
  }
}

function emitJoinedCompound(
  prefixRaw: string,
  suffixRaw: string,
  sink: TokenSink,
): void {
  const prefix = prefixRaw.toLowerCase();
  const suffix = suffixRaw.toLowerCase();
  const joined = `${prefix}${suffix}`;
  if (!joined) return;
  pushToken(sink, joined, 1.0, true);
  if (prefix.length >= 2 && !ENGLISH_STOPWORDS.has(prefix)) {
    pushToken(sink, prefix, 1.0, false, joined);
  }
  if (suffix && (isPureAsciiDigits(suffix) || suffix.length >= 2)) {
    pushToken(sink, suffix, 1.0, false, joined);
  }
}

function emitCompoundToken(
  raw: string,
  filterStopwords: boolean,
  sink: TokenSink,
): void {
  const parts = splitCompoundIdentifier(raw);
  const compact = raw.includes("_")
    ? raw.replaceAll("_", "").toLowerCase()
    : raw.toLowerCase();
  if (!compact) return;
  if (parts.length <= 1) {
    if (
      filterStopwords &&
      ((compact.length < 2 && !isPureAsciiDigits(compact)) ||
        ENGLISH_STOPWORDS.has(compact))
    ) {
      return;
    }
    pushToken(sink, stemEnglish(compact), 1.0, true);
    return;
  }

  pushToken(sink, compact, 1.0, true);
  // Keep compact codes like "Q4" or "v3" atomic (avoid emitting bare single
  // digit "4" or "3" that collides with unrelated numbers).
  if (
    parts.length === 2 &&
    parts[0]!.length === 1 &&
    isPureAsciiDigits(parts[1]!) &&
    parts[1]!.length <= 1
  ) {
    return;
  }

  for (const part of parts) {
    const lowerPart = part.toLowerCase();
    if (!lowerPart) continue;
    if (isPureAsciiDigits(lowerPart)) {
      if (
        lowerPart !== compact &&
        (lowerPart.length >= 2 || parts[0]!.length >= 2)
      ) {
        pushToken(sink, lowerPart, 1.0, false, compact);
      }
      continue;
    }
    if (lowerPart.length < 2) continue;
    if (filterStopwords && ENGLISH_STOPWORDS.has(lowerPart)) continue;
    const stemmed = stemEnglish(lowerPart);
    if (stemmed && stemmed !== compact) {
      pushToken(sink, stemmed, 1.0, true, compact);
    }
  }
}

/**
 * Single-pass linear charCode scanner for pure-ASCII and bilingual text.
 * Avoids per-token RegExpExecArray and closure allocations while skipping
 * Unicode NFKC normalization on pure-ASCII inputs.
 */
export function scanTokens(
  rawInput: string,
  filterStopwords: boolean,
  sink: TokenSink,
): void {
  if (!rawInput) return;
  const value = hasNonAsciiChar(rawInput)
    ? rawInput.normalize("NFKC")
    : rawInput;
  const len = value.length;
  let i = 0;

  while (i < len) {
    let code = value.charCodeAt(i);

    // 1. ASCII letters, digits, and underscores (hot path for English & code).
    if (isAsciiWordChar(code)) {
      const start = i;
      if (sink.mode === 2 && !sink.hasNonHanTerms) {
        i += 1;
        while (i < len && isAsciiWordChar(value.charCodeAt(i))) {
          i += 1;
        }
        sink.fieldLen += 1;
        sink.prevStreamTerm = undefined;
        continue;
      }
      let hasUpper = false;
      let hasLower = false;
      let hasDigit = false;
      let hasUnderscore = false;
      let complexCase = false;

      while (i < len) {
        code = value.charCodeAt(i);
        if (isAsciiLower(code)) {
          if (hasUpper && i - start > 1 && !hasLower) {
            complexCase = true;
          }
          hasLower = true;
        } else if (isAsciiUpper(code)) {
          if (hasLower || hasDigit) {
            complexCase = true;
          }
          hasUpper = true;
        } else if (isAsciiDigit(code)) {
          hasDigit = true;
        } else if (code === 95) {
          hasUnderscore = true;
        } else {
          break;
        }
        i += 1;
      }

      // Extend through immediately following accented Latin letters (e.g., "Caf\u00e9").
      if (i < len) {
        const nextCode = value.charCodeAt(i);
        if (
          nextCode > 127 &&
          !isHanCode(nextCode) &&
          !isNonAsciiPunctOrSymbol(nextCode)
        ) {
          NON_HAN_UNICODE_WORD_RE.lastIndex = i;
          const tailMatch = NON_HAN_UNICODE_WORD_RE.exec(value);
          if (tailMatch) {
            const tail = tailMatch[0];
            let extra = 0;
            while (extra < tail.length && !isHanCode(tail.charCodeAt(extra))) {
              extra += 1;
            }
            if (extra > 0) {
              i += extra;
              const lower = value.slice(start, i).toLowerCase();
              if (!filterStopwords || !ENGLISH_STOPWORDS.has(lower)) {
                pushToken(sink, lower, 1.0, true);
              }
              continue;
            }
          }
        }
      }

      const runLen = i - start;

      // Dotted version / decimal continuation (e.g., v3.4.2, 14.2, 37.5k).
      if (
        i + 1 < len &&
        value.charCodeAt(i) === 46 &&
        hasDigit &&
        !hasUnderscore &&
        isAsciiDigit(value.charCodeAt(i + 1))
      ) {
        let end = i;
        while (
          end + 1 < len &&
          value.charCodeAt(end) === 46 &&
          isAsciiDigit(value.charCodeAt(end + 1))
        ) {
          end += 1;
          while (end < len && isAsciiDigit(value.charCodeAt(end))) {
            end += 1;
          }
        }
        if (
          end < len &&
          isAsciiLetter(value.charCodeAt(end)) &&
          (end + 1 >= len || !isAsciiWordChar(value.charCodeAt(end + 1)))
        ) {
          end += 1;
        }
        if (end >= len || !isAsciiWordChar(value.charCodeAt(end))) {
          emitDottedVersion(value.slice(start, end), sink);
          i = end;
          continue;
        }
      }

      // Hyphen or hash ticket/code compound (INC-209, PR#731, PR #999, USB-C).
      if (!hasDigit && !hasUnderscore && runLen <= 10 && i < len) {
        const sep = value.charCodeAt(i);
        if (sep === 45 && i + 1 < len) {
          const next = value.charCodeAt(i + 1);
          if (isAsciiDigit(next)) {
            let end = i + 1;
            while (
              end < len &&
              end - (i + 1) < 8 &&
              isAsciiDigit(value.charCodeAt(end))
            ) {
              end += 1;
            }
            if (end >= len || !isAsciiWordChar(value.charCodeAt(end))) {
              emitJoinedCompound(
                value.slice(start, i),
                value.slice(i + 1, end),
                sink,
              );
              i = end;
              continue;
            }
          } else if (
            isAsciiLetter(next) &&
            (i + 2 >= len || !isAsciiWordChar(value.charCodeAt(i + 2)))
          ) {
            emitJoinedCompound(
              value.slice(start, i),
              value.slice(i + 1, i + 2),
              sink,
            );
            i = i + 2;
            continue;
          }
        } else if (
          sep === 35 ||
          (sep === 32 && i + 1 < len && value.charCodeAt(i + 1) === 35)
        ) {
          let p = sep === 35 ? i + 1 : i + 2;
          if (p < len && value.charCodeAt(p) === 32) p += 1;
          const digitStart = p;
          while (
            p < len &&
            p - digitStart < 8 &&
            isAsciiDigit(value.charCodeAt(p))
          ) {
            p += 1;
          }
          if (
            p > digitStart &&
            (p >= len || !isAsciiWordChar(value.charCodeAt(p)))
          ) {
            emitJoinedCompound(
              value.slice(start, i),
              value.slice(digitStart, p),
              sink,
            );
            i = p;
            continue;
          }
        }
      }

      // Fast path 1: pure lowercase ASCII word.
      if (!hasUpper && !hasDigit && !hasUnderscore) {
        if (filterStopwords && runLen < 2) continue;
        const word = value.slice(start, i);
        if (filterStopwords && ENGLISH_STOPWORDS.has(word)) continue;
        pushToken(sink, stemAsciiLower(word), 1.0, true);
        continue;
      }

      // Fast path 2: Titlecase or ALLCAPS simple word.
      if (!hasDigit && !hasUnderscore && !complexCase) {
        if (filterStopwords && runLen < 2) continue;
        const lower = value.slice(start, i).toLowerCase();
        if (filterStopwords && ENGLISH_STOPWORDS.has(lower)) continue;
        pushToken(sink, stemAsciiLower(lower), 1.0, true);
        continue;
      }

      // Fast path 3: pure digits.
      if (hasDigit && !hasUpper && !hasLower && !hasUnderscore) {
        pushToken(sink, value.slice(start, i), 1.0, true);
        continue;
      }

      // Compound identifier (camelCase, PascalCase, snake_case, letter-digit).
      emitCompoundToken(value.slice(start, i), filterStopwords, sink);
      continue;
    }

    // 2. Skip ASCII whitespace & punctuation in one branch.
    if (code <= 127) {
      i += 1;
      continue;
    }

    // 3. Han ideograph runs (BMP Han).
    if (isHanCode(code)) {
      const start = i;
      i += 1;
      while (i < len && isHanCode(value.charCodeAt(i))) {
        i += 1;
      }
      if (sink.mode === 2 && !sink.hasHanTerms) {
        sink.fieldLen += countHanRunLength(value, start, i);
        sink.prevStreamTerm = undefined;
        continue;
      }
      emitHanRun(value.slice(start, i), filterStopwords, sink);
      continue;
    }

    // 4. Skip common non-ASCII punctuation (CJK commas, periods, dashes, quotes).
    if (isNonAsciiPunctOrSymbol(code)) {
      i += 1;
      continue;
    }

    // 5. Rare non-ASCII, non-Han letter/digit runs (accented Latin, Greek, etc.).
    NON_HAN_UNICODE_WORD_RE.lastIndex = i;
    const m = NON_HAN_UNICODE_WORD_RE.exec(value);
    if (m) {
      const matched = m[0];
      let end = 0;
      while (end < matched.length && !isHanCode(matched.charCodeAt(end))) {
        end += 1;
      }
      if (end > 0) {
        const lower = matched.slice(0, end).toLowerCase();
        if (
          !filterStopwords ||
          (lower.length >= 2 && !ENGLISH_STOPWORDS.has(lower))
        ) {
          pushToken(sink, lower, 1.0, true);
        }
        i += end;
        continue;
      }
    }

    i += 1;
  }
}

/**
 * Bilingual and code-identifier aware tokenizer for BM25F retrieval.
 * Preserves case transitions before lowercasing, splits identifiers, emits Han
 * bigrams and content unigrams, filters grammatical stopwords, and applies
 * light English inflectional stemming.
 */
export function tokenizeBm25f(value: string): string[] {
  const tokens: string[] = [];
  const sink: TokenSink = {
    mode: 0,
    tokens,
    isPrimary: true,
    queryTerms: [],
    termIndex: EMPTY_TERM_INDEX,
    primarySet: EMPTY_NUMBER_SET,
    phrasePairs: EMPTY_STRING_SET,
    childrenByParent: EMPTY_CHILDREN,
    seenLocal: EMPTY_NUMBER_SET,
    localIndices: [],
    hasPhrasePairs: false,
    hasHanTerms: true,
    hasNonHanTerms: true,
    fieldSlot: 4,
    fieldLen: 0,
    tfMap: undefined,
    fieldTfs: [undefined, undefined, undefined, undefined, undefined],
    scratchMatched: EMPTY_SCRATCH,
    scratchIndices: [],
    matchedPairs: undefined,
    prevStreamTerm: undefined,
  };
  scanTokens(value, true, sink);
  return tokens;
}
