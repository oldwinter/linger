/**
 * Track C seed ranker for LingerX offline memory retrieval evolution.
 *
 * Baseline faithfully mirrors:
 * - apps/node-services/src/bm25.ts (searchBm25, tokenizeSearchText)
 * - apps/node-services/src/memory/search/lexical-rerank.ts (rerankLexicalCandidates)
 * - apps/node-services/src/memory/search/raw-query.ts (flat concatenation + lexical rerank)
 *
 * Public contract (preserved across all evolved candidates):
 * - tokenizeSearchText(value: string): string[]
 * - searchBm25(documents: readonly { value, text }[], query: string): Array<{ value, score, coverage }>
 * - rankMemoryDocuments(documents, query, options?): Array<{ id, score, coverage }>
 */

// EVOLVE-BLOCK-START
/** Okapi BM25 with Lucene's non-negative Robertson IDF. Baseline has no field boosts. */
export function searchBm25(documents, query) {
  const terms = [...new Set(tokenizeSearchText(String(query ?? "")))];
  if (
    terms.length === 0 ||
    !Array.isArray(documents) ||
    documents.length === 0
  ) {
    return [];
  }
  const prepared = documents.map((document) => {
    const tokens = tokenizeSearchText(String(document?.text ?? ""));
    const frequencies = new Map();
    for (const token of tokens) {
      frequencies.set(token, (frequencies.get(token) ?? 0) + 1);
    }
    return { ...document, frequencies, length: tokens.length };
  });
  const averageLength =
    prepared.reduce((sum, document) => sum + document.length, 0) /
    prepared.length;
  if (averageLength === 0) return [];
  const idfs = new Map(
    terms.map((term) => {
      const frequency = prepared.filter(({ frequencies }) =>
        frequencies.has(term),
      ).length;
      return [
        term,
        Math.log(1 + (prepared.length - frequency + 0.5) / (frequency + 0.5)),
      ];
    }),
  );
  return prepared
    .map(({ value, frequencies, length }) => {
      let score = 0;
      let matches = 0;
      for (const term of terms) {
        const frequency = frequencies.get(term) ?? 0;
        if (frequency === 0) continue;
        matches += 1;
        score +=
          (idfs.get(term) * (frequency * 2.2)) /
          (frequency + 1.2 * (1 - 0.75 + (0.75 * length) / averageLength));
      }
      return { value, score, coverage: matches / terms.length };
    })
    .filter(({ score }) => score > 0)
    .sort((a, b) => b.score - a.score);
}

/** One analyzer for query and corpus; baseline mixed Han/Latin behavior from bm25.ts. */
export function tokenizeSearchText(value) {
  const normalized = String(value ?? "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/([\p{Script=Han}])([\p{Script=Latin}\p{N}_])/gu, "$1 $2")
    .replace(/([\p{Script=Latin}\p{N}_])([\p{Script=Han}])/gu, "$1 $2");
  const tokens = normalized.split(/[^\p{L}\p{N}_]+/u).filter(Boolean);
  for (const sequence of normalized.match(/[\p{Script=Han}]+/gu) ?? []) {
    const characters = [...sequence];
    for (let i = 0; i + 1 < characters.length; i += 1) {
      tokens.push(`${characters[i]}${characters[i + 1]}`);
    }
  }
  return tokens;
}

/** Quarter-bucket coverage reranker mirroring lexical-rerank.ts. */
function rerankLexicalCandidates(rows, terms, fields, limit) {
  const unique = new Set(terms);
  if (unique.size === 0) return rows.slice(0, limit);
  const keyed = rows.map((row) => {
    const coverage = Math.min(1, fields.matchedTerms(row) / unique.size);
    const titleHits = new Set(
      fields.titleTerms(row).filter((term) => unique.has(term)),
    ).size;
    return {
      row,
      bucket: Math.floor(coverage * 4),
      score: fields.score(row) * (1 + titleHits / unique.size),
    };
  });
  keyed.sort((a, b) => b.bucket - a.bucket || b.score - a.score);
  return keyed.slice(0, limit).map(({ row }) => row);
}

/**
 * Ranks LingerX memory documents for a query.
 *
 * Each document has:
 *   { id, title, heading, text, entities?, date?, kind? }
 * Options:
 *   { limit?: number, asOf?: string, alternates?: string[] }
 */
export function rankMemoryDocuments(documents, query, options = {}) {
  if (!Array.isArray(documents) || documents.length === 0) return [];
  const limit = Math.max(
    1,
    Math.min(100, Math.trunc(Number(options?.limit ?? 10) || 10)),
  );
  const alternates = Array.isArray(options?.alternates)
    ? options.alternates.map((item) => String(item ?? ""))
    : [];
  const scanQuery = [String(query ?? ""), ...alternates].join(" ").trim();
  const terms = [...new Set(tokenizeSearchText(scanQuery))];
  if (terms.length === 0) return [];

  const flatDocuments = documents.map((doc) => {
    const entities = Array.isArray(doc?.entities) ? doc.entities.join(" ") : "";
    return {
      value: doc,
      text: `${doc?.title ?? ""}\n${doc?.heading ?? ""}\n${doc?.text ?? ""}\n${entities}`,
    };
  });

  const ranked = searchBm25(flatDocuments, scanQuery);
  const reranked = rerankLexicalCandidates(
    ranked,
    terms,
    {
      matchedTerms: ({ coverage }) => coverage * terms.length,
      titleTerms: ({ value }) => tokenizeSearchText(String(value?.title ?? "")),
      score: ({ score }) => score,
    },
    limit,
  );

  return reranked.map(({ value, score, coverage }) => ({
    id: String(value.id),
    score,
    coverage,
  }));
}
// EVOLVE-BLOCK-END
