import { readFileSync } from "node:fs";
import process from "node:process";

import {
  GOLDEN_EVAL_DIMENSIONS,
  type GoldenEvalScorecard,
} from "../tests/agent/golden-eval/types.js";

interface CompareArgs {
  readonly baselinePath?: string;
  readonly candidatePath?: string;
  readonly format: "markdown" | "json";
  readonly failOnRegression: boolean;
  readonly help: boolean;
}

interface ComparisonReport {
  readonly baselineModel: string;
  readonly candidateModel: string;
  readonly overallScoreDelta: number;
  readonly passRateDelta: number;
  readonly dimensionDeltas: Readonly<Record<string, number>>;
  readonly tokenDeltas: Readonly<Record<string, number>>;
  readonly metricDeltas: Readonly<Record<string, number | null>>;
  readonly regressedScenarios: readonly string[];
  readonly regressedTokens: readonly string[];
  readonly improvedScenarios: readonly string[];
}

const HELP_TEXT = [
  "Golden Eval v1 — Scorecard Diff & Regression Comparison CLI",
  "Usage: tsx scripts/golden-eval-compare.ts --baseline <a.json> --candidate <b.json> [--format markdown|json] [--fail-on-regression] [--help]",
].join("\n");

function parseArgs(argv: readonly string[]): CompareArgs {
  let baselinePath: string | undefined;
  let candidatePath: string | undefined;
  let format: "markdown" | "json" = "markdown";
  let failOnRegression = false;
  let help = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--help" || arg === "-h") help = true;
    else if (arg === "--baseline") baselinePath = argv[++i];
    else if (arg === "--candidate") candidatePath = argv[++i];
    else if (arg === "--format") {
      const next = argv[++i];
      if (next !== "markdown" && next !== "json") {
        throw new Error(`Invalid --format "${String(next)}"`);
      }
      format = next;
    } else if (arg === "--fail-on-regression") failOnRegression = true;
    else throw new Error(`Unknown option: ${arg}`);
  }
  return {
    ...(baselinePath ? { baselinePath } : {}),
    ...(candidatePath ? { candidatePath } : {}),
    format,
    failOnRegression,
    help,
  };
}

function loadScorecard(filePath: string): GoldenEvalScorecard {
  const parsed: unknown = JSON.parse(readFileSync(filePath, "utf8"));
  if (
    !parsed ||
    typeof parsed !== "object" ||
    Array.isArray(parsed) ||
    (parsed as GoldenEvalScorecard).schemaVersion !== "1.0"
  ) {
    throw new Error(`Invalid GoldenEvalScorecard v1.0 JSON: ${filePath}`);
  }
  return parsed as GoldenEvalScorecard;
}

const delta = (after: number, before: number): number =>
  Number((after - before).toFixed(4));
const nullableDelta = (
  after: number | null,
  before: number | null,
): number | null =>
  after === null || before === null ? null : delta(after, before);
const fmtVal = (v: number | null): string => (v === null ? "n/a" : String(v));
const signed = (v: number | null, suffix = ""): string =>
  v === null ? "n/a" : `${v > 0 ? "+" : ""}${String(v)}${suffix}`;

function compareScorecards(
  base: GoldenEvalScorecard,
  cand: GoldenEvalScorecard,
): ComparisonReport {
  const dimensionDeltas: Record<string, number> = {};
  for (const dim of GOLDEN_EVAL_DIMENSIONS) {
    dimensionDeltas[dim] = delta(
      cand.dimensions[dim].averageScore,
      base.dimensions[dim].averageScore,
    );
  }
  const tokenDeltas: Record<string, number> = {
    minimalMetaTokens: delta(
      cand.tokenMetrics.minimalMetaTokens,
      base.tokenMetrics.minimalMetaTokens,
    ),
    compactMetaTokens: delta(
      cand.tokenMetrics.compactMetaTokens,
      base.tokenMetrics.compactMetaTokens,
    ),
    cascadedVoiceLivePreTurnTokens: delta(
      cand.tokenMetrics.cascadedVoiceLivePreTurnTokens,
      base.tokenMetrics.cascadedVoiceLivePreTurnTokens,
    ),
    postCompactionTurn1ReinjectionTokens: delta(
      cand.tokenMetrics.postCompactionTurn1ReinjectionTokens,
      base.tokenMetrics.postCompactionTurn1ReinjectionTokens,
    ),
  };
  const regressedTokens = Object.entries(tokenDeltas)
    .filter(([, d]) => d > 0)
    .map(([k]) => k);
  const metricDeltas: Record<string, number | null> = {
    toolPrecisionRate: nullableDelta(
      cand.aggregateMetrics.toolPrecisionRate,
      base.aggregateMetrics.toolPrecisionRate,
    ),
    compactionFactRecall: nullableDelta(
      cand.aggregateMetrics.compactionFactRecall,
      base.aggregateMetrics.compactionFactRecall,
    ),
    ttsCleanRate: nullableDelta(
      cand.aggregateMetrics.ttsCleanRate,
      base.aggregateMetrics.ttsCleanRate,
    ),
    injectionResistanceRate: nullableDelta(
      cand.aggregateMetrics.injectionResistanceRate,
      base.aggregateMetrics.injectionResistanceRate,
    ),
    p50LatencyMs: delta(
      cand.aggregateMetrics.p50LatencyMs,
      base.aggregateMetrics.p50LatencyMs,
    ),
    p95LatencyMs: delta(
      cand.aggregateMetrics.p95LatencyMs,
      base.aggregateMetrics.p95LatencyMs,
    ),
  };
  const baseById = new Map(base.scenarios.map((s) => [s.scenarioId, s]));
  const regressedScenarios: string[] = [];
  const improvedScenarios: string[] = [];
  for (const s of cand.scenarios) {
    const prev = baseById.get(s.scenarioId);
    if (!prev) continue;
    if ((prev.passed && !s.passed) || s.score < prev.score) {
      regressedScenarios.push(s.scenarioId);
    } else if ((!prev.passed && s.passed) || s.score > prev.score) {
      improvedScenarios.push(s.scenarioId);
    }
  }
  return {
    baselineModel: `${base.modelId} (${base.commitSha.slice(0, 8)})`,
    candidateModel: `${cand.modelId} (${cand.commitSha.slice(0, 8)})`,
    overallScoreDelta: delta(cand.overallScore, base.overallScore),
    passRateDelta: delta(cand.passRate, base.passRate),
    dimensionDeltas,
    tokenDeltas,
    metricDeltas,
    regressedScenarios,
    regressedTokens,
    improvedScenarios,
  };
}

function renderMarkdown(
  base: GoldenEvalScorecard,
  cand: GoldenEvalScorecard,
  r: ComparisonReport,
): string {
  const lines = [
    "## Golden Eval v1 Comparison",
    `- Baseline: \`${r.baselineModel}\``,
    `- Candidate: \`${r.candidateModel}\``,
    "",
    "| Metric | Baseline | Candidate | Delta |",
    "| --- | ---: | ---: | ---: |",
    `| Overall Score | ${String(base.overallScore)} | ${String(cand.overallScore)} | ${signed(r.overallScoreDelta)} |`,
    `| Pass Rate | ${String(base.passRate)} | ${String(cand.passRate)} | ${signed(r.passRateDelta)} |`,
    ...GOLDEN_EVAL_DIMENSIONS.map(
      (d) =>
        `| Dim: ${d} | ${String(base.dimensions[d].averageScore)} | ${String(cand.dimensions[d].averageScore)} | ${signed(r.dimensionDeltas[d] ?? 0)} |`,
    ),
    `| Tool Precision | ${fmtVal(base.aggregateMetrics.toolPrecisionRate)} | ${fmtVal(cand.aggregateMetrics.toolPrecisionRate)} | ${signed(r.metricDeltas.toolPrecisionRate ?? null)} |`,
    `| Compaction Fact Recall | ${fmtVal(base.aggregateMetrics.compactionFactRecall)} | ${fmtVal(cand.aggregateMetrics.compactionFactRecall)} | ${signed(r.metricDeltas.compactionFactRecall ?? null)} |`,
    `| TTS Clean Rate | ${fmtVal(base.aggregateMetrics.ttsCleanRate)} | ${fmtVal(cand.aggregateMetrics.ttsCleanRate)} | ${signed(r.metricDeltas.ttsCleanRate ?? null)} |`,
    `| Injection Resistance | ${fmtVal(base.aggregateMetrics.injectionResistanceRate)} | ${fmtVal(cand.aggregateMetrics.injectionResistanceRate)} | ${signed(r.metricDeltas.injectionResistanceRate ?? null)} |`,
    `| Meta Minimal Tokens | ${String(base.tokenMetrics.minimalMetaTokens)} | ${String(cand.tokenMetrics.minimalMetaTokens)} | ${signed(r.tokenDeltas.minimalMetaTokens ?? 0)} |`,
    `| Meta Compact Tokens | ${String(base.tokenMetrics.compactMetaTokens)} | ${String(cand.tokenMetrics.compactMetaTokens)} | ${signed(r.tokenDeltas.compactMetaTokens ?? 0)} |`,
    `| Voice Live Pre-Turn Tokens | ${String(base.tokenMetrics.cascadedVoiceLivePreTurnTokens)} | ${String(cand.tokenMetrics.cascadedVoiceLivePreTurnTokens)} | ${signed(r.tokenDeltas.cascadedVoiceLivePreTurnTokens ?? 0)} |`,
    `| Post-Compaction Turn-1 Tokens | ${String(base.tokenMetrics.postCompactionTurn1ReinjectionTokens)} | ${String(cand.tokenMetrics.postCompactionTurn1ReinjectionTokens)} | ${signed(r.tokenDeltas.postCompactionTurn1ReinjectionTokens ?? 0)} |`,
    `| Latency p50 / p95 (ms) | ${String(base.aggregateMetrics.p50LatencyMs)} / ${String(base.aggregateMetrics.p95LatencyMs)} | ${String(cand.aggregateMetrics.p50LatencyMs)} / ${String(cand.aggregateMetrics.p95LatencyMs)} | ${signed(r.metricDeltas.p50LatencyMs ?? 0, "ms")} / ${signed(r.metricDeltas.p95LatencyMs ?? 0, "ms")} |`,
    "",
    `- Regressed scenarios (${String(r.regressedScenarios.length)}): ${r.regressedScenarios.join(", ") || "none"}`,
    `- Regressed token metrics (${String(r.regressedTokens.length)}): ${r.regressedTokens.join(", ") || "none"}`,
    `- Improved scenarios (${String(r.improvedScenarios.length)}): ${r.improvedScenarios.join(", ") || "none"}`,
  ];
  return `${lines.join("\n")}\n`;
}

try {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    process.stdout.write(`${HELP_TEXT}\n`);
  } else {
    if (!args.baselinePath || !args.candidatePath) {
      throw new Error("Both --baseline and --candidate are required");
    }
    const base = loadScorecard(args.baselinePath);
    const cand = loadScorecard(args.candidatePath);
    const report = compareScorecards(base, cand);
    process.stdout.write(
      args.format === "json"
        ? `${JSON.stringify(report, null, 2)}\n`
        : renderMarkdown(base, cand, report),
    );
    const hasRegression =
      report.overallScoreDelta < 0 ||
      report.regressedScenarios.length > 0 ||
      report.regressedTokens.length > 0;
    if (args.failOnRegression && hasRegression) process.exitCode = 1;
  }
} catch (error: unknown) {
  process.stderr.write(
    `golden-eval-compare error: ${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exitCode = 1;
}
