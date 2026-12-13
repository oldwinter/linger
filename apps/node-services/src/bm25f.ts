/**
 * Deterministic, zero-dependency bilingual BM25F ranker with continuous as-of
 * recency weighting and union-top-2 IDF-weighted coverage abstention.
 *
 * Designed for production memory retrieval without modifying legacy Okapi BM25
 * (`searchBm25`) or persisted PostgreSQL `search_tsv` tokenization
 * (`tokenizeSearchText`).
 */

import {
  EMPTY_CHILDREN,
  EMPTY_NUMBER_SET,
  EMPTY_SCRATCH,
  isHanCode,
  scanTokens,
  tokenizeBm25f,
  type QueryTerm,
  type TokenSink,
} from "./bm25f-tokenizer.js";

export { tokenizeBm25f };

export interface Bm25fDocument<T> {
  value: T;
  text: string;
  title?: string;
  heading?: string;
  entities?: readonly string[];
  tags?: readonly string[];
  date?: string;
  kind?: string;
}

export interface Bm25fFieldWeights {
  title?: number;
  entities?: number;
  tags?: number;
  heading?: number;
  text?: number;
}

export interface Bm25fSearchOptions {
  limit?: number;
  asOf?: string;
  alternates?: readonly string[];
  fieldWeights?: Bm25fFieldWeights;
  /**
   * Minimum union-top-2 IDF-weighted query coverage required to accept a
   * result set (default 0.38). Set to 0 to disable negative-query abstention.
   */
  minUnionCoverage?: number;
}

export interface Bm25fResult<T> {
  value: T;
  score: number;
  coverage: number;
}

const DEFAULT_WEIGHTS = {
  title: 3.0,
  entities: 2.5,
  tags: 2.5,
  heading: 2.0,
  text: 1.0,
} as const;

const FIELD_B = {
  title: 0.4,
  entities: 0.3,
  tags: 0.3,
  heading: 0.4,
  text: 0.75,
} as const;

// Standard BM25F uses a slightly higher k1 than single-field BM25 so weighted
// title/entity matches retain headroom above repeated body mentions.
const BM25F_K1 = 1.8;
const DEFAULT_MIN_UNION_COVERAGE = 0.38;
const COVERAGE_CORPUS_FLOOR = 10;
const HAN_CROSS_BIGRAM_PARTIAL_CREDIT = 0.5;
const PHRASE_BOOST_WEIGHT = 0.15;
const RECENCY_ALPHA = 0.5;
const RECENCY_DECAY_DAYS = 60;
const FUTURE_DATE_PENALTY = 0.35;
const DAY_MS = 86_400_000;
const PARTNER_WINDOW = 2;
const PARTNER_MIN_COVERAGE = 0.18;
const PARTNER_SINGLE_TERM_MIN_COVERAGE = 0.25;

interface CompoundGroup {
  parentIndex: number;
  childIndices: number[];
}

interface HanBigramConstituents {
  bigramIndex: number;
  firstUniIndex: number;
  secondUniIndex: number;
}

interface QueryPlan {
  terms: QueryTerm[];
  termIndex: Map<string, number>;
  primaryIndices: number[];
  alternateIndexLists: number[][];
  compoundGroups: CompoundGroup[];
  compoundParents: Set<number>;
  hanBigramConstituents: HanBigramConstituents[];
  phrasePairs: Set<string>;
  hasHanTerms: boolean;
  hasNonHanTerms: boolean;
  filterStopwords: boolean;
}

interface MatchedDoc<T> {
  value: T;
  index: number;
  date: string | undefined;
  lengths: [number, number, number, number, number];
  fieldTfs: [
    Map<number, number> | undefined,
    Map<number, number> | undefined,
    Map<number, number> | undefined,
    Map<number, number> | undefined,
    Map<number, number> | undefined,
  ];
  matchedTerms: Uint8Array;
  matchedIndices: number[];
  phraseHits: number;
}

function buildQueryPlan(
  query: string,
  alternates?: readonly string[],
): QueryPlan {
  const terms: QueryTerm[] = [];
  const termIndex = new Map<string, number>();
  const primarySet = new Set<number>();
  const phrasePairs = new Set<string>();
  const childrenByParent = new Map<number, Set<number>>();
  const seenLocal = new Set<number>();

  const sink: TokenSink = {
    mode: 1,
    tokens: [],
    isPrimary: true,
    queryTerms: terms,
    termIndex,
    primarySet,
    phrasePairs,
    childrenByParent,
    seenLocal,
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

  let filterStopwords = true;
  scanTokens(query, true, sink);
  if (primarySet.size === 0 && query.trim().length > 0) {
    // Graceful fallback when a non-empty query consists solely of stopwords.
    filterStopwords = false;
    seenLocal.clear();
    sink.localIndices = [];
    sink.prevStreamTerm = undefined;
    scanTokens(query, false, sink);
  }

  const alternateIndexLists: number[][] = [];
  if (alternates) {
    sink.isPrimary = false;
    for (const alt of alternates) {
      if (!alt) continue;
      seenLocal.clear();
      sink.localIndices = [];
      sink.prevStreamTerm = undefined;
      scanTokens(alt, true, sink);
      if (sink.localIndices.length > 0) {
        alternateIndexLists.push(sink.localIndices);
      }
    }
  }

  const compoundGroups: CompoundGroup[] = [];
  const compoundParents = new Set<number>();
  for (const [parentIndex, childSet] of childrenByParent.entries()) {
    if (childSet.size > 0) {
      compoundGroups.push({ parentIndex, childIndices: [...childSet] });
      // When a compound token expanded into >= 2 sub-tokens, avoid double-
      // counting both parent and children in coverage denominators.
      if (childSet.size >= 2) {
        compoundParents.add(parentIndex);
      }
    }
  }

  const hanBigramConstituents: HanBigramConstituents[] = [];
  let hasHanTerms = false;
  let hasNonHanTerms = false;
  for (let i = 0; i < terms.length; i += 1) {
    const t = terms[i]!.term;
    if (t.length > 0 && isHanCode(t.charCodeAt(0))) {
      hasHanTerms = true;
    } else {
      hasNonHanTerms = true;
    }
    if (
      t.length === 2 &&
      isHanCode(t.charCodeAt(0)) &&
      isHanCode(t.charCodeAt(1))
    ) {
      const firstUniIndex = termIndex.get(t[0]!);
      const secondUniIndex = termIndex.get(t[1]!);
      if (firstUniIndex !== undefined && secondUniIndex !== undefined) {
        hanBigramConstituents.push({
          bigramIndex: i,
          firstUniIndex,
          secondUniIndex,
        });
      }
    }
  }

  return {
    terms,
    termIndex,
    primaryIndices: [...primarySet],
    alternateIndexLists,
    compoundGroups,
    compoundParents,
    hanBigramConstituents,
    phrasePairs,
    hasHanTerms,
    hasNonHanTerms,
    filterStopwords,
  };
}

function parseIsoDayMs(value: string | undefined): number {
  if (!value) return Number.NaN;
  const trimmed = value.trim();
  if (!trimmed) return Number.NaN;
  return Date.parse(trimmed);
}

function computeAsOfRecency(
  docDate: string | undefined,
  asOfMs: number,
): number {
  if (!Number.isFinite(asOfMs)) return 1.0;
  const docMs = parseIsoDayMs(docDate);
  if (!Number.isFinite(docMs)) return 1.0;
  const ageDays = (asOfMs - docMs) / DAY_MS;
  if (ageDays < 0) return FUTURE_DATE_PENALTY;
  return 1.0 + RECENCY_ALPHA / (1.0 + ageDays / RECENCY_DECAY_DAYS);
}

function computeCoverageCredit(
  matched: Uint8Array,
  plan: QueryPlan,
): Float64Array {
  const credit = new Float64Array(matched.length);
  for (let i = 0; i < matched.length; i += 1) {
    credit[i] = matched[i]!;
  }
  for (const group of plan.compoundGroups) {
    if (matched[group.parentIndex]) {
      for (const childIdx of group.childIndices) {
        credit[childIdx] = 1;
      }
    } else if (
      group.childIndices.every((childIdx) => matched[childIdx] === 1)
    ) {
      credit[group.parentIndex] = 1;
    }
  }
  for (const link of plan.hanBigramConstituents) {
    if (
      credit[link.bigramIndex] === 0 &&
      matched[link.firstUniIndex] === 1 &&
      matched[link.secondUniIndex] === 1
    ) {
      credit[link.bigramIndex] = HAN_CROSS_BIGRAM_PARTIAL_CREDIT;
    }
  }
  return credit;
}

function scoreIndexListCoverage(
  indices: readonly number[],
  plan: QueryPlan,
  covIdfs: Float64Array,
  credit: Float64Array,
): number {
  const compoundParents = plan.compoundParents;
  let matchedMass = 0;
  let totalMass = 0;
  for (let i = 0; i < indices.length; i += 1) {
    const idx = indices[i]!;
    if (compoundParents.has(idx)) continue;
    const mass = plan.terms[idx]!.weight * covIdfs[idx]!;
    totalMass += mass;
    const c = credit[idx]!;
    if (c > 0) matchedMass += mass * c;
  }
  return totalMass > 0 ? matchedMass / totalMass : 0;
}

function computeIdfCoverage(
  matched: Uint8Array,
  plan: QueryPlan,
  covIdfs: Float64Array,
): number {
  const credit = computeCoverageCredit(matched, plan);
  let best = scoreIndexListCoverage(plan.primaryIndices, plan, covIdfs, credit);
  for (let i = 0; i < plan.alternateIndexLists.length; i += 1) {
    const altCov = scoreIndexListCoverage(
      plan.alternateIndexLists[i]!,
      plan,
      covIdfs,
      credit,
    );
    if (altCov > best) best = altCov;
  }
  return Math.min(1, Math.max(0, best));
}

function unionMatches(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length);
  for (let i = 0; i < a.length; i += 1) {
    out[i] = a[i]! | b[i]!;
  }
  return out;
}

function resetDocSink(sink: TokenSink): void {
  sink.fieldTfs = [undefined, undefined, undefined, undefined, undefined];
  sink.matchedPairs = undefined;
  sink.scratchIndices.length = 0;
}

function indexDocField(
  sink: TokenSink,
  lengths: [number, number, number, number, number],
  slot: 0 | 1 | 2 | 3 | 4,
  content: string,
  filterStopwords: boolean,
): void {
  sink.fieldSlot = slot;
  sink.fieldLen = 0;
  sink.tfMap = sink.fieldTfs[slot];
  sink.prevStreamTerm = undefined;
  scanTokens(content, filterStopwords, sink);
  if (sink.fieldLen > 0) lengths[slot] += sink.fieldLen;
}

/**
 * Field-weighted BM25F search with bilingual/identifier tokenization,
 * deterministic as-of recency weighting, lightweight phrase bonus, and
 * union-top-2 IDF-weighted coverage abstention.
 *
 * Gracefully degrades to standard single-field BM25 when documents provide
 * only `text`.
 */
export function searchBm25f<T>(
  documents: readonly Bm25fDocument<T>[],
  query: string,
  options: Bm25fSearchOptions = {},
): Bm25fResult<T>[] {
  if (documents.length === 0) return [];
  const plan = buildQueryPlan(query, options.alternates);
  const termCount = plan.terms.length;
  if (termCount === 0) return [];

  const weights: [number, number, number, number, number] = [
    options.fieldWeights?.title ?? DEFAULT_WEIGHTS.title,
    options.fieldWeights?.entities ?? DEFAULT_WEIGHTS.entities,
    options.fieldWeights?.tags ?? DEFAULT_WEIGHTS.tags,
    options.fieldWeights?.heading ?? DEFAULT_WEIGHTS.heading,
    options.fieldWeights?.text ?? DEFAULT_WEIGHTS.text,
  ];
  const bs: [number, number, number, number, number] = [
    FIELD_B.title,
    FIELD_B.entities,
    FIELD_B.tags,
    FIELD_B.heading,
    FIELD_B.text,
  ];

  const docFreqs = new Int32Array(termCount);
  const totalLengths = new Float64Array(5);
  const nonEmptyFieldCounts = new Int32Array(5);
  const matchedDocs: MatchedDoc<T>[] = [];
  const scratchMatched = new Uint8Array(termCount);
  const scratchIndices: number[] = [];

  const sink: TokenSink = {
    mode: 2,
    tokens: [],
    isPrimary: true,
    queryTerms: plan.terms,
    termIndex: plan.termIndex,
    primarySet: EMPTY_NUMBER_SET,
    phrasePairs: plan.phrasePairs,
    childrenByParent: EMPTY_CHILDREN,
    seenLocal: EMPTY_NUMBER_SET,
    localIndices: [],
    hasPhrasePairs: plan.phrasePairs.size > 0,
    hasHanTerms: plan.hasHanTerms,
    hasNonHanTerms: plan.hasNonHanTerms,
    fieldSlot: 4,
    fieldLen: 0,
    tfMap: undefined,
    fieldTfs: [undefined, undefined, undefined, undefined, undefined],
    scratchMatched,
    scratchIndices,
    matchedPairs: undefined,
    prevStreamTerm: undefined,
  };

  // Single pass over all documents and fields: only record TFs for query terms.
  for (let docIdx = 0; docIdx < documents.length; docIdx += 1) {
    const doc = documents[docIdx]!;
    const lengths: [number, number, number, number, number] = [0, 0, 0, 0, 0];
    resetDocSink(sink);

    const filterDocs = plan.filterStopwords;
    if (doc.title) indexDocField(sink, lengths, 0, doc.title, filterDocs);
    if (doc.entities && doc.entities.length > 0) {
      for (let e = 0; e < doc.entities.length; e += 1) {
        const entity = doc.entities[e];
        if (entity) indexDocField(sink, lengths, 1, entity, filterDocs);
      }
    }
    if (doc.tags && doc.tags.length > 0) {
      for (let tg = 0; tg < doc.tags.length; tg += 1) {
        const tag = doc.tags[tg];
        if (tag) indexDocField(sink, lengths, 2, tag, filterDocs);
      }
    }
    if (doc.heading) indexDocField(sink, lengths, 3, doc.heading, filterDocs);
    if (doc.text) indexDocField(sink, lengths, 4, doc.text, filterDocs);

    for (let f = 0; f < 5; f += 1) {
      if (lengths[f]! > 0) {
        totalLengths[f] = totalLengths[f]! + lengths[f]!;
        nonEmptyFieldCounts[f] = nonEmptyFieldCounts[f]! + 1;
      }
    }

    if (scratchIndices.length > 0) {
      const matchedTerms = new Uint8Array(termCount);
      const matchedIndices = scratchIndices.slice();
      for (let k = 0; k < matchedIndices.length; k += 1) {
        const t = matchedIndices[k]!;
        matchedTerms[t] = 1;
        docFreqs[t] = docFreqs[t]! + 1;
        scratchMatched[t] = 0;
      }
      matchedDocs.push({
        value: doc.value,
        index: docIdx,
        date: doc.date,
        lengths,
        fieldTfs: sink.fieldTfs,
        matchedTerms,
        matchedIndices,
        phraseHits: sink.matchedPairs ? sink.matchedPairs.size : 0,
      });
    }
  }

  if (matchedDocs.length === 0) return [];

  const avgLengths = new Float64Array(5);
  let anyContent = false;
  for (let f = 0; f < 5; f += 1) {
    if (nonEmptyFieldCounts[f]! > 0) {
      avgLengths[f] =
        f === 4
          ? totalLengths[f]! / documents.length
          : totalLengths[f]! / nonEmptyFieldCounts[f]!;
      if (avgLengths[f]! > 0) anyContent = true;
    }
  }
  if (!anyContent) return [];

  const n = documents.length;
  const nCov = Math.max(n, COVERAGE_CORPUS_FLOOR);
  const idfs = new Float64Array(termCount);
  const covIdfs = new Float64Array(termCount);
  for (let t = 0; t < termCount; t += 1) {
    const df = docFreqs[t]!;
    idfs[t] = Math.log(1 + (n - df + 0.5) / (df + 0.5));
    covIdfs[t] = Math.log(1 + (nCov - df + 0.5) / (df + 0.5));
  }

  const asOfMs = parseIsoDayMs(options.asOf);
  const totalPhrasePairs = plan.phrasePairs.size;
  const scored: Array<{
    value: T;
    index: number;
    score: number;
    coverage: number;
    matchedTerms: Uint8Array;
    matchedCount: number;
  }> = [];

  for (let d = 0; d < matchedDocs.length; d += 1) {
    const doc = matchedDocs[d]!;
    let bm25fScore = 0;
    for (let k = 0; k < doc.matchedIndices.length; k += 1) {
      const t = doc.matchedIndices[k]!;
      let pseudoTf = 0;
      for (let f = 0; f < 5; f += 1) {
        const tfMap = doc.fieldTfs[f];
        if (!tfMap) continue;
        const tf = tfMap.get(t);
        if (!tf) continue;
        const avgLen = avgLengths[f]!;
        const norm =
          avgLen > 0 ? 1 - bs[f]! + (bs[f]! * doc.lengths[f]!) / avgLen : 1;
        pseudoTf += (weights[f]! * tf) / norm;
      }
      if (pseudoTf <= 0) continue;
      bm25fScore +=
        (plan.terms[t]!.weight * idfs[t]! * (pseudoTf * (BM25F_K1 + 1))) /
        (pseudoTf + BM25F_K1);
    }
    if (bm25fScore <= 0) continue;

    const coverage = computeIdfCoverage(doc.matchedTerms, plan, covIdfs);
    const coverageMultiplier = 0.65 + 0.35 * coverage;
    const phraseMultiplier =
      totalPhrasePairs > 0
        ? 1 + PHRASE_BOOST_WEIGHT * (doc.phraseHits / totalPhrasePairs)
        : 1;
    const recencyMultiplier = computeAsOfRecency(doc.date, asOfMs);
    const score =
      bm25fScore * coverageMultiplier * phraseMultiplier * recencyMultiplier;

    if (score > 0 && Number.isFinite(score)) {
      scored.push({
        value: doc.value,
        index: doc.index,
        score,
        coverage,
        matchedTerms: doc.matchedTerms,
        matchedCount: doc.matchedIndices.length,
      });
    }
  }

  if (scored.length === 0) return [];
  scored.sort((a, b) => b.score - a.score || a.index - b.index);

  // Union-top-2 IDF-weighted coverage abstention:
  // Combines top-1 with its strongest qualifying partner in the immediate top
  // window so 2-hop queries whose evidence splits across two documents are
  // preserved with zero Recall@5 loss while unanswerable queries abstain.
  const minUnionCoverage =
    options.minUnionCoverage ?? DEFAULT_MIN_UNION_COVERAGE;
  if (minUnionCoverage > 0) {
    const top0 = scored[0]!;
    let bestUnionCoverage = top0.coverage;
    const partnerLimit = Math.min(scored.length, 1 + PARTNER_WINDOW);
    for (let i = 1; i < partnerLimit; i += 1) {
      const partner = scored[i]!;
      const qualifies =
        (partner.matchedCount >= 2 &&
          partner.coverage >= PARTNER_MIN_COVERAGE) ||
        partner.coverage >= PARTNER_SINGLE_TERM_MIN_COVERAGE;
      if (!qualifies) continue;
      const combined = computeIdfCoverage(
        unionMatches(top0.matchedTerms, partner.matchedTerms),
        plan,
        covIdfs,
      );
      if (combined > bestUnionCoverage) {
        bestUnionCoverage = combined;
      }
    }
    if (bestUnionCoverage < minUnionCoverage) {
      return [];
    }
  }

  const limit =
    options.limit !== undefined
      ? Math.max(0, Math.trunc(options.limit))
      : scored.length;
  return scored.slice(0, limit).map(({ value, score, coverage }) => ({
    value,
    score,
    coverage,
  }));
}
