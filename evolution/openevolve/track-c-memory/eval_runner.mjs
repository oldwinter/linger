#!/usr/bin/env node
/**
 * Isolated Node runner for OpenEvolve Track C (memory retrieval evaluation).
 *
 * Modes:
 *   node eval_runner.mjs stage1 <candidate.mjs>
 *   node eval_runner.mjs stage2 <candidate.mjs> <dataset.json> [--rounds 3]
 *
 * Outputs one JSON payload to stdout. Zero external dependencies.
 */

import { readFileSync } from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import process from "node:process";
import { pathToFileURL } from "node:url";

const STAGE1_P95_LIMIT_MS = 35.0;

function assertFiniteNumber(value, label) {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`${label} must be a finite number, got ${String(value)}`);
  }
}

function validateRankingOutput(results, allowedIds, limit, label) {
  if (!Array.isArray(results)) {
    throw new Error(`${label} must return an array`);
  }
  if (results.length > limit) {
    throw new Error(
      `${label} exceeded limit ${limit} (returned ${results.length})`,
    );
  }
  const seen = new Set();
  for (let i = 0; i < results.length; i += 1) {
    const item = results[i];
    if (!item || typeof item !== "object") {
      throw new Error(`${label}[${i}] must be an object`);
    }
    const id = String(item.id ?? "");
    if (!id || !allowedIds.has(id)) {
      throw new Error(`${label}[${i}] returned unknown document id "${id}"`);
    }
    if (seen.has(id)) {
      throw new Error(`${label}[${i}] returned duplicate document id "${id}"`);
    }
    seen.add(id);
    assertFiniteNumber(item.score, `${label}[${i}].score`);
    if (item.score < 0) {
      throw new Error(`${label}[${i}].score must be non-negative`);
    }
    if (item.coverage !== undefined) {
      assertFiniteNumber(item.coverage, `${label}[${i}].coverage`);
      if (item.coverage < 0 || item.coverage > 1.000001) {
        throw new Error(
          `${label}[${i}].coverage out of [0, 1]: ${item.coverage}`,
        );
      }
    }
  }
}

function percentile(sortedValues, p) {
  if (sortedValues.length === 0) return 0;
  const idx = Math.min(
    sortedValues.length - 1,
    Math.max(0, Math.ceil((p / 100) * sortedValues.length) - 1),
  );
  return sortedValues[idx];
}

function median(values) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? (sorted[mid - 1] + sorted[mid]) / 2
    : sorted[mid];
}

function computeDcg(relevances, k) {
  let dcg = 0;
  const end = Math.min(k, relevances.length);
  for (let i = 0; i < end; i += 1) {
    const rel = relevances[i];
    if (rel > 0) {
      dcg += (2 ** rel - 1) / Math.log2(i + 2);
    }
  }
  return dcg;
}

function computeNdcgAtK(rankedIds, relevanceMap, k) {
  const idealRels = Object.values(relevanceMap)
    .filter((rel) => rel > 0)
    .sort((a, b) => b - a);
  if (idealRels.length === 0) return 0;
  const idcg = computeDcg(idealRels, k);
  if (idcg <= 0) return 0;
  const actualRels = rankedIds.slice(0, k).map((id) => relevanceMap[id] ?? 0);
  return computeDcg(actualRels, k) / idcg;
}

function computeMrr(rankedIds, relevanceMap, k = 10) {
  const maxRel = Math.max(0, ...Object.values(relevanceMap));
  const primaryThreshold = maxRel >= 2 ? 2 : 1;
  const end = Math.min(k, rankedIds.length);
  for (let i = 0; i < end; i += 1) {
    if ((relevanceMap[rankedIds[i]] ?? 0) >= primaryThreshold) {
      return 1 / (i + 1);
    }
  }
  return 0;
}

function computeRecallAtK(rankedIds, relevanceMap, k) {
  const relevantIds = Object.entries(relevanceMap)
    .filter(([, rel]) => rel > 0)
    .map(([id]) => id);
  if (relevantIds.length === 0) return 0;
  const denom = Math.min(k, relevantIds.length);
  const topSet = new Set(rankedIds.slice(0, k));
  let hits = 0;
  for (const id of relevantIds) {
    if (topSet.has(id)) hits += 1;
  }
  return hits / denom;
}

async function loadCandidate(candidatePath) {
  const absPath = path.resolve(candidatePath);
  const url = `${pathToFileURL(absPath).href}?t=${Date.now()}`;
  const mod = await import(url);
  for (const fnName of [
    "tokenizeSearchText",
    "searchBm25",
    "rankMemoryDocuments",
  ]) {
    if (typeof mod[fnName] !== "function") {
      throw new Error(`Missing required export function: ${fnName}`);
    }
  }
  return mod;
}

async function runStage1(candidatePath) {
  const mod = await loadCandidate(candidatePath);
  const { tokenizeSearchText, searchBm25, rankMemoryDocuments } = mod;

  // 1. Tokenizer edge cases (Unicode Han via \uXXXX escapes, symbols, empty, long).
  const hanProbe = "\u786c\u4ef6\u67b6\u6784\u8bbe\u8ba1";
  const mixedProbe = `\uFF2A\uFF45\uFF46\uFF46\u8d1f\u8d23\u786c\u4ef6`;
  const edgeInputs = [
    "",
    "   \n\t  ",
    "?!@#$%^&*()_+-=[]{}|;:'\",.<>/\\",
    "\uD83D\uDE80 \u2705 --- ///",
    hanProbe,
    mixedProbe,
    "alphaBetaGamma snake_case_token ".repeat(80),
  ];
  for (const input of edgeInputs) {
    const tokens = tokenizeSearchText(input);
    if (!Array.isArray(tokens)) {
      throw new Error("tokenizeSearchText must return an array");
    }
    for (const token of tokens) {
      if (typeof token !== "string") {
        throw new Error("tokenizeSearchText must return string elements");
      }
    }
  }
  if (tokenizeSearchText(mixedProbe).length === 0) {
    throw new Error("tokenizeSearchText returned empty array on mixed input");
  }

  // 2. searchBm25 basic contract check.
  const basicDocs = [
    { value: "a", text: "apple apple banana" },
    { value: "b", text: "banana carrot" },
    { value: "c", text: "carrot" },
  ];
  const bm25Hit = searchBm25(basicDocs, "apple");
  if (!Array.isArray(bm25Hit) || bm25Hit.length === 0) {
    throw new Error("searchBm25 failed to match basic query 'apple'");
  }
  if (bm25Hit[0].value !== "a") {
    throw new Error("searchBm25 failed to rank exact match first");
  }
  assertFiniteNumber(bm25Hit[0].score, "searchBm25[0].score");
  assertFiniteNumber(bm25Hit[0].coverage, "searchBm25[0].coverage");
  if (searchBm25(basicDocs, "").length !== 0) {
    throw new Error("searchBm25 must return [] for empty query");
  }
  if (searchBm25(basicDocs, "?!").length !== 0) {
    throw new Error("searchBm25 must return [] for punctuation-only query");
  }
  if (searchBm25([], "apple").length !== 0) {
    throw new Error("searchBm25 must return [] for empty documents");
  }

  // 3. rankMemoryDocuments edge-case safety, sanity, and determinism.
  const probeDocs = [
    {
      id: "probe_1",
      title: "BLE Firmware Pairing Protocol",
      heading: "Retry Policy",
      text: "When BLE pairing times out, retry with exponential backoff up to 3 attempts.",
      entities: ["BLE", "firmware"],
      date: "2026-10-01",
      kind: "wiki",
    },
    {
      id: "probe_2",
      title: "\u786c\u4ef6\u67b6\u6784\u8bc4\u5ba1",
      heading: "\u8d1f\u8d23\u4eba",
      text: "Jeff\u8d1f\u8d23\u786c\u4ef6\u67b6\u6784\u4e0e\u7535\u6e90\u7ba1\u7406\u6a21\u5757\u3002",
      entities: ["Jeff", "\u786c\u4ef6\u67b6\u6784"],
      date: "2026-10-02",
      kind: "room",
    },
    {
      id: "probe_3",
      title: "Office Catering Menu",
      heading: "Lunch",
      text: "Tuesday lunch includes salads, noodles, and seasonal fruit.",
      entities: ["lunch"],
      date: "2026-09-15",
      kind: "pocket_note",
    },
    {
      id: "probe_empty",
      title: "",
      heading: "",
      text: "",
      entities: [],
      date: "",
      kind: "room",
    },
  ];
  const probeIds = new Set(probeDocs.map((d) => d.id));

  for (const emptyQuery of ["", "   ", "?!@#", "\uD83D\uDE80"]) {
    const out = rankMemoryDocuments(probeDocs, emptyQuery, { limit: 5 });
    validateRankingOutput(out, probeIds, 5, `empty(${emptyQuery})`);
    if (out.length !== 0) {
      throw new Error(
        `rankMemoryDocuments returned non-empty result for empty/symbol query "${emptyQuery}"`,
      );
    }
  }
  if (rankMemoryDocuments([], "BLE pairing", { limit: 5 }).length !== 0) {
    throw new Error("rankMemoryDocuments must return [] for empty documents");
  }

  const longQuery =
    "BLE pairing retry backoff policy ".repeat(65) +
    "\u786c\u4ef6\u67b6\u6784".repeat(40);
  const longOut = rankMemoryDocuments(probeDocs, longQuery, { limit: 3 });
  validateRankingOutput(longOut, probeIds, 3, "longQuery");

  const enRun1 = rankMemoryDocuments(probeDocs, "BLE pairing retry backoff", {
    limit: 2,
  });
  const enRun2 = rankMemoryDocuments(probeDocs, "BLE pairing retry backoff", {
    limit: 2,
  });
  validateRankingOutput(enRun1, probeIds, 2, "enSanity");
  if (enRun1.length === 0 || enRun1[0].id !== "probe_1") {
    throw new Error("rankMemoryDocuments failed basic English sanity probe");
  }
  if (JSON.stringify(enRun1) !== JSON.stringify(enRun2)) {
    throw new Error("rankMemoryDocuments is non-deterministic");
  }

  const zhOut = rankMemoryDocuments(
    probeDocs,
    `Jeff\u8d1f\u8d23\u786c\u4ef6\u67b6\u6784`,
    { limit: 2 },
  );
  validateRankingOutput(zhOut, probeIds, 2, "zhSanity");
  if (zhOut.length === 0 || zhOut[0].id !== "probe_2") {
    throw new Error("rankMemoryDocuments failed basic mixed-Han sanity probe");
  }

  // 4. Microbenchmark P95 single-query latency gate (50 synthetic docs x 20 queries).
  const synthDocs = Array.from({ length: 50 }, (_, idx) => ({
    id: `synth_${idx}`,
    title: `Service Module ${idx} Architecture & Telemetry`,
    heading: `Section ${idx % 5}`,
    text:
      `Component serviceModule${idx} handles event_stream_${idx} with retry window ${idx + 1}s ` +
      `and checkpoint flush interval ${(idx + 1) * 10}ms. ` +
      `\u7cfb\u7edf\u6a21\u5757\u65e5\u5fd7\u76d1\u63a7\u544a\u8b66\u9608\u503c\u914d\u7f6e\u8bf4\u660e\u3002 ` +
      `Additional notes about deployment pipeline and latency budget verification.`,
    entities: [`serviceModule${idx}`, `event_stream_${idx}`],
    date: `2026-${String((idx % 10) + 1).padStart(2, "0")}-15`,
    kind: idx % 2 === 0 ? "wiki" : "room",
  }));
  const synthIds = new Set(synthDocs.map((d) => d.id));
  const synthQueries = Array.from({ length: 20 }, (_, idx) =>
    idx % 2 === 0
      ? `serviceModule${idx} event_stream_${idx} checkpoint retry`
      : `\u6a21\u5757\u76d1\u63a7\u544a\u8b66\u9608\u503c serviceModule${idx}`,
  );
  // Warmup (3 calls so V8 JIT stabilizes before P95 timing).
  for (let w = 0; w < 3; w += 1) {
    rankMemoryDocuments(synthDocs, synthQueries[w], { limit: 5 });
  }

  const queryLatencies = [];
  for (const q of synthQueries) {
    const t0 = performance.now();
    const res = rankMemoryDocuments(synthDocs, q, { limit: 5 });
    const dt = performance.now() - t0;
    validateRankingOutput(res, synthIds, 5, "stage1Bench");
    queryLatencies.push(dt);
    // Early-fail runaway slow candidates after 5 queries so Stage 1 stays < 1s.
    if (queryLatencies.length >= 5) {
      const sortedSoFar = [...queryLatencies].sort((a, b) => a - b);
      if (percentile(sortedSoFar, 95) > STAGE1_P95_LIMIT_MS * 1.25) {
        throw new Error(
          `Stage 1 P95 latency ${percentile(sortedSoFar, 95).toFixed(2)}ms exceeded gate ${STAGE1_P95_LIMIT_MS}ms`,
        );
      }
    }
  }
  queryLatencies.sort((a, b) => a - b);
  const p95Ms = percentile(queryLatencies, 95);
  if (p95Ms > STAGE1_P95_LIMIT_MS) {
    throw new Error(
      `Stage 1 P95 latency ${p95Ms.toFixed(2)}ms exceeded gate ${STAGE1_P95_LIMIT_MS}ms`,
    );
  }

  return {
    ok: true,
    stage1_p95_ms: Number(p95Ms.toFixed(4)),
    stage1_median_ms: Number(median(queryLatencies).toFixed(4)),
  };
}

async function runStage2(candidatePath, datasetPath, rounds) {
  const mod = await loadCandidate(candidatePath);
  const { rankMemoryDocuments } = mod;

  const dataset = JSON.parse(readFileSync(path.resolve(datasetPath), "utf8"));
  const documents = dataset.documents;
  const queries = dataset.queries;
  const docById = new Map(documents.map((doc) => [doc.id, doc]));
  const allowedIds = new Set(documents.map((doc) => doc.id));

  // Warmup pass (also captures exact rankings & diagnostic details once).
  const queryDetails = [];
  for (const q of queries) {
    const limit = q.limit ?? 10;
    const options = {
      limit,
      ...(q.as_of ? { asOf: q.as_of } : {}),
      ...(Array.isArray(q.alternates) && q.alternates.length
        ? { alternates: q.alternates }
        : {}),
    };
    const results = rankMemoryDocuments(documents, q.query, options);
    validateRankingOutput(results, allowedIds, limit, `query(${q.id})`);
    const rankedIds = results.map((r) => r.id);
    const isNegative = Boolean(q.is_negative);
    const relevanceMap = q.relevant ?? {};

    if (isNegative) {
      const rejected = results.length === 0 ? 1 : 0;
      queryDetails.push({
        id: q.id,
        category: q.category,
        query: q.query,
        is_negative: true,
        rejected,
        top_results: results.slice(0, 3).map((r) => ({
          id: r.id,
          title: docById.get(r.id)?.title ?? "",
          score: Number(r.score.toFixed(4)),
          coverage: Number((r.coverage ?? 0).toFixed(3)),
        })),
      });
    } else {
      const ndcg5 = computeNdcgAtK(rankedIds, relevanceMap, 5);
      const mrr = computeMrr(rankedIds, relevanceMap, 10);
      const recall5 = computeRecallAtK(rankedIds, relevanceMap, 5);

      const expectedSorted = Object.entries(relevanceMap)
        .filter(([, rel]) => rel > 0)
        .sort((a, b) => b[1] - a[1]);
      const expectedRanks = expectedSorted.map(([docId, rel]) => {
        const idx = rankedIds.indexOf(docId);
        return {
          id: docId,
          rel,
          rank: idx >= 0 ? idx + 1 : null,
          title: docById.get(docId)?.title ?? "",
          date: docById.get(docId)?.date ?? "",
        };
      });
      const distractors = results
        .slice(0, 3)
        .filter((r) => !(relevanceMap[r.id] > 0))
        .map((r) => ({
          id: r.id,
          title: docById.get(r.id)?.title ?? "",
          date: docById.get(r.id)?.date ?? "",
          score: Number(r.score.toFixed(4)),
          coverage: Number((r.coverage ?? 0).toFixed(3)),
        }));

      queryDetails.push({
        id: q.id,
        category: q.category,
        query: q.query,
        as_of: q.as_of ?? null,
        is_negative: false,
        ndcg_at_5: ndcg5,
        mrr,
        recall_at_5: recall5,
        expected: expectedRanks,
        top_distractors: distractors,
      });
    }
  }

  // Extra warmup pass so V8 JIT tier-up stabilizes before timed measurement.
  for (const q of queries) {
    const limit = q.limit ?? 10;
    const options = {
      limit,
      ...(q.as_of ? { asOf: q.as_of } : {}),
      ...(Array.isArray(q.alternates) && q.alternates.length
        ? { alternates: q.alternates }
        : {}),
    };
    rankMemoryDocuments(documents, q.query, options);
  }

  // Timed rounds after warmup for low-noise median latency & P95 single-query ms.
  const roundTotals = [];
  const allQueryLatencies = [];
  for (let round = 0; round < rounds; round += 1) {
    const tRound0 = performance.now();
    for (const q of queries) {
      const limit = q.limit ?? 10;
      const options = {
        limit,
        ...(q.as_of ? { asOf: q.as_of } : {}),
        ...(Array.isArray(q.alternates) && q.alternates.length
          ? { alternates: q.alternates }
          : {}),
      };
      const t0 = performance.now();
      rankMemoryDocuments(documents, q.query, options);
      allQueryLatencies.push(performance.now() - t0);
    }
    roundTotals.push(performance.now() - tRound0);
  }
  allQueryLatencies.sort((a, b) => a - b);

  // Aggregate overall and per-category metrics.
  const positive = queryDetails.filter((item) => !item.is_negative);
  const negative = queryDetails.filter((item) => item.is_negative);

  const avg = (items, key) =>
    items.length === 0
      ? 0
      : items.reduce((sum, item) => sum + item[key], 0) / items.length;

  const ndcgAt5 = avg(positive, "ndcg_at_5");
  const mrr = avg(positive, "mrr");
  const recallAt5 = avg(positive, "recall_at_5");
  const negRejectionRate = avg(negative, "rejected");

  const categories = {};
  for (const item of queryDetails) {
    const bucket = (categories[item.category] ??= []);
    bucket.push(item);
  }
  const categoryMetrics = {};
  for (const [cat, items] of Object.entries(categories).sort()) {
    if (items[0].is_negative) {
      categoryMetrics[cat] = {
        count: items.length,
        neg_rejection_rate: Number(avg(items, "rejected").toFixed(4)),
      };
    } else {
      categoryMetrics[cat] = {
        count: items.length,
        ndcg_at_5: Number(avg(items, "ndcg_at_5").toFixed(4)),
        mrr: Number(avg(items, "mrr").toFixed(4)),
        recall_at_5: Number(avg(items, "recall_at_5").toFixed(4)),
      };
    }
  }

  // Identify worst bad cases for diagnostic artifact feedback.
  const badPositive = positive
    .filter((item) => item.ndcg_at_5 < 0.98)
    .sort((a, b) => a.ndcg_at_5 - b.ndcg_at_5 || a.mrr - b.mrr)
    .slice(0, 6);
  const badNegative = negative
    .filter((item) => item.rejected === 0)
    .slice(0, 4);

  return {
    ok: true,
    dataset_split: dataset.split ?? path.basename(datasetPath),
    num_documents: documents.length,
    num_positive_queries: positive.length,
    num_negative_queries: negative.length,
    metrics: {
      ndcg_at_5: Number(ndcgAt5.toFixed(6)),
      mrr: Number(mrr.toFixed(6)),
      recall_at_5: Number(recallAt5.toFixed(6)),
      neg_rejection_rate: Number(negRejectionRate.toFixed(6)),
      latency_ms: Number(median(roundTotals).toFixed(4)),
      p95_query_ms: Number(percentile(allQueryLatencies, 95).toFixed(4)),
    },
    categories: categoryMetrics,
    bad_cases: {
      positive: badPositive,
      negative: badNegative,
    },
  };
}

async function main() {
  const args = process.argv.slice(2);
  const mode = args[0];
  try {
    if (mode === "stage1") {
      const candidatePath = args[1];
      if (!candidatePath)
        throw new Error("Usage: eval_runner.mjs stage1 <file>");
      const result = await runStage1(candidatePath);
      process.stdout.write(`${JSON.stringify(result)}\n`);
      return;
    }
    if (mode === "stage2") {
      const candidatePath = args[1];
      const datasetPath = args[2];
      let rounds = 3;
      const roundsIdx = args.indexOf("--rounds");
      if (roundsIdx >= 0 && args[roundsIdx + 1]) {
        rounds = Math.max(1, Math.min(20, Number(args[roundsIdx + 1]) || 3));
      }
      if (!candidatePath || !datasetPath) {
        throw new Error(
          "Usage: eval_runner.mjs stage2 <file> <dataset.json> [--rounds N]",
        );
      }
      const result = await runStage2(candidatePath, datasetPath, rounds);
      process.stdout.write(`${JSON.stringify(result)}\n`);
      return;
    }
    throw new Error(`Unknown mode "${mode ?? ""}"; expected stage1 or stage2`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stdout.write(`${JSON.stringify({ ok: false, error: message })}\n`);
    process.exitCode = 1;
  }
}

main();
