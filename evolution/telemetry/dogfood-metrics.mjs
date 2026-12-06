import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

export const SCHEMA_VERSION = 1;
export const DEFAULT_WINDOW_HOURS = 24;

const ACCEPTED_PROACTIVE_OUTCOMES = new Set(["acted", "acknowledged"]);
const NOISE_PROACTIVE_OUTCOMES = new Set(["dismissed", "muted", "pushed_back"]);
const QUOTA_WAKE_SOURCES = new Set(["quota_reset", "quota"]);

function roundTo(value, decimals) {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

function roundRate(value) {
  return roundTo(value, 4);
}

function roundMetric(value) {
  return roundTo(value, 2);
}

function isFiniteNonNegative(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isFinitePositive(value) {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function parseWindowHours(windowHours) {
  const parsed =
    typeof windowHours === "string" ? Number(windowHours) : windowHours;
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new RangeError(
      `windowHours must be a positive finite number, got: ${String(windowHours)}`,
    );
  }
  return parsed;
}

function parseTimestampMs(value) {
  if (value === null || value === undefined || value === "") {
    return null;
  }
  const ms =
    value instanceof Date ? value.getTime() : Date.parse(String(value));
  if (!Number.isFinite(ms)) {
    return null;
  }
  return ms;
}

function resolveNowIso(now) {
  if (now === undefined || now === null || now === "") {
    return new Date().toISOString();
  }
  const ms = parseTimestampMs(now);
  if (ms === null) {
    throw new RangeError(`Invalid ISO8601 timestamp for now: ${String(now)}`);
  }
  return new Date(ms).toISOString();
}

function isWithinWindow(
  timestampValue,
  windowStartMs,
  windowEndMs,
  shouldFilter,
) {
  if (!shouldFilter) {
    return true;
  }
  const ms = parseTimestampMs(timestampValue);
  if (ms === null) {
    return true;
  }
  return ms >= windowStartMs && ms <= windowEndMs;
}

function computePercentile(values, percentile) {
  if (values.length === 0) {
    return null;
  }
  const sorted = [...values].sort((a, b) => a - b);
  if (sorted.length === 1) {
    return roundMetric(sorted[0]);
  }
  const rank = (percentile / 100) * (sorted.length - 1);
  const lowerIndex = Math.floor(rank);
  const upperIndex = Math.ceil(rank);
  if (lowerIndex === upperIndex) {
    return roundMetric(sorted[lowerIndex]);
  }
  const weight = rank - lowerIndex;
  const interpolated =
    sorted[lowerIndex] + (sorted[upperIndex] - sorted[lowerIndex]) * weight;
  return roundMetric(interpolated);
}

function normalizeTaskInputCause(cause) {
  if (cause === "human_message") {
    return "human";
  }
  if (cause === "meta_message") {
    return "meta";
  }
  return cause;
}

/**
 * Computes LingerX dogfooding telemetry metrics from structured operational events.
 *
 * Window filtering is applied when `opts.now` is explicitly anchored (or when
 * `opts.filterWindow === true`), while preserving samples without timestamps.
 */
export function computeDogfoodMetrics(events = {}, opts = {}) {
  if (events === null || typeof events !== "object" || Array.isArray(events)) {
    throw new TypeError("events must be a structured object");
  }

  const windowHours = parseWindowHours(
    opts.windowHours ?? DEFAULT_WINDOW_HOURS,
  );
  const hasExplicitNow =
    opts.now !== undefined && opts.now !== null && opts.now !== "";
  const measuredAt = resolveNowIso(opts.now);
  const windowEndMs = Date.parse(measuredAt);
  const windowStartMs = windowEndMs - windowHours * 3600 * 1000;
  const shouldFilterWindow =
    opts.filterWindow !== undefined
      ? Boolean(opts.filterWindow)
      : hasExplicitNow;

  const rawTasks = Array.isArray(events.tasks) ? events.tasks : [];
  const rawTaskInputs = Array.isArray(events.task_inputs)
    ? events.task_inputs
    : [];
  const rawApprovalCards = Array.isArray(events.approval_cards)
    ? events.approval_cards
    : [];
  const rawProactiveEvents = Array.isArray(events.proactive_events)
    ? events.proactive_events
    : [];
  const rawLatencySamples = Array.isArray(events.latency_samples)
    ? events.latency_samples
    : [];
  const rawLocalInferenceSamples = Array.isArray(events.local_inference_samples)
    ? events.local_inference_samples
    : [];

  const taskCounts = {
    completed: 0,
    failed: 0,
    canceled: 0,
    stalled: 0,
    quota_paused: 0,
  };

  for (const task of rawTasks) {
    if (!task || typeof task !== "object") {
      continue;
    }
    const taskTimestamp = task.finished_at ?? task.created_at;
    if (
      !isWithinWindow(
        taskTimestamp,
        windowStartMs,
        windowEndMs,
        shouldFilterWindow,
      )
    ) {
      continue;
    }

    switch (task.status) {
      case "completed":
        taskCounts.completed += 1;
        break;
      case "failed":
        taskCounts.failed += 1;
        break;
      case "canceled":
        taskCounts.canceled += 1;
        break;
      case "stalled":
        taskCounts.stalled += 1;
        break;
      case "running":
      case "waiting":
        break;
      default:
        break;
    }

    const explicitQuotaPauses = isFiniteNonNegative(task.quota_paused_count)
      ? Math.trunc(task.quota_paused_count)
      : 0;
    const isQuotaWaiting = QUOTA_WAKE_SOURCES.has(task.wake_source);
    taskCounts.quota_paused += Math.max(
      explicitQuotaPauses,
      isQuotaWaiting ? 1 : 0,
    );
  }

  let humanInterventions = 0;
  for (const input of rawTaskInputs) {
    if (!input || typeof input !== "object") {
      continue;
    }
    if (
      !isWithinWindow(
        input.created_at,
        windowStartMs,
        windowEndMs,
        shouldFilterWindow,
      )
    ) {
      continue;
    }
    const normalizedCause = normalizeTaskInputCause(input.cause);
    if (
      normalizedCause === "human" &&
      input.is_recovery_intervention !== false
    ) {
      humanInterventions += 1;
    }
  }

  const completedTasks = taskCounts.completed;
  const humanInterventionRate =
    completedTasks > 0
      ? roundRate(humanInterventions / completedTasks)
      : humanInterventions > 0
        ? roundRate(humanInterventions)
        : 0;

  // User-canceled and in-flight tasks are excluded from reliability failures.
  const reliabilityDenominator =
    taskCounts.completed + taskCounts.failed + taskCounts.stalled;
  const taskReliabilityRate =
    reliabilityDenominator > 0
      ? roundRate(taskCounts.completed / reliabilityDenominator)
      : 0;

  let approvalDecidedOrExpired = 0;
  let approvalExpired = 0;
  for (const card of rawApprovalCards) {
    if (!card || typeof card !== "object") {
      continue;
    }
    const cardTs = card.finished_at ?? card.decided_at ?? card.created_at;
    if (
      !isWithinWindow(cardTs, windowStartMs, windowEndMs, shouldFilterWindow)
    ) {
      continue;
    }
    if (card.outcome === "expired") {
      approvalExpired += 1;
      approvalDecidedOrExpired += 1;
    } else if (card.outcome === "approved" || card.outcome === "denied") {
      approvalDecidedOrExpired += 1;
    }
  }
  const approvalExpiryRate =
    approvalDecidedOrExpired > 0
      ? roundRate(approvalExpired / approvalDecidedOrExpired)
      : 0;

  let proactiveAccepted = 0;
  let proactiveNoise = 0;
  for (const event of rawProactiveEvents) {
    if (!event || typeof event !== "object") {
      continue;
    }
    const eventTs = event.updated_at ?? event.created_at;
    if (
      !isWithinWindow(eventTs, windowStartMs, windowEndMs, shouldFilterWindow)
    ) {
      continue;
    }
    if (ACCEPTED_PROACTIVE_OUTCOMES.has(event.outcome)) {
      proactiveAccepted += 1;
    } else if (NOISE_PROACTIVE_OUTCOMES.has(event.outcome)) {
      proactiveNoise += 1;
    }
  }
  const proactiveTotal = proactiveAccepted + proactiveNoise;
  const proactiveAcceptRate =
    proactiveTotal > 0 ? roundRate(proactiveAccepted / proactiveTotal) : 0;
  const proactiveNoiseRate =
    proactiveTotal > 0 ? roundRate(proactiveNoise / proactiveTotal) : 0;

  const providerReadyValues = [];
  for (const sample of rawLatencySamples) {
    if (!sample || typeof sample !== "object") {
      continue;
    }
    const sampleTs = sample.observed_at ?? sample.created_at;
    if (
      !isWithinWindow(sampleTs, windowStartMs, windowEndMs, shouldFilterWindow)
    ) {
      continue;
    }
    if (isFiniteNonNegative(sample.provider_ready_ms)) {
      providerReadyValues.push(sample.provider_ready_ms);
    }
  }

  const providerReadyP50Ms = computePercentile(providerReadyValues, 50);
  const providerReadyP95Ms = computePercentile(providerReadyValues, 95);

  const decodeThroughputValues = [];
  let totalPromptTokens = 0;
  let totalCachedTokens = 0;
  let memoryPeakGib = null;
  let oomCount = 0;

  for (const sample of rawLocalInferenceSamples) {
    if (!sample || typeof sample !== "object") {
      continue;
    }
    const sampleTs =
      sample.measured_at ?? sample.submitted_at ?? sample.created_at;
    if (
      !isWithinWindow(sampleTs, windowStartMs, windowEndMs, shouldFilterWindow)
    ) {
      continue;
    }
    if (isFinitePositive(sample.decode_tok_per_s)) {
      decodeThroughputValues.push(sample.decode_tok_per_s);
    }
    if (
      isFinitePositive(sample.prompt_tokens) &&
      isFiniteNonNegative(sample.cached_tokens)
    ) {
      totalPromptTokens += sample.prompt_tokens;
      totalCachedTokens += Math.min(sample.cached_tokens, sample.prompt_tokens);
    }
    if (isFiniteNonNegative(sample.memory_peak_gib)) {
      memoryPeakGib =
        memoryPeakGib === null
          ? sample.memory_peak_gib
          : Math.max(memoryPeakGib, sample.memory_peak_gib);
    }
    if (sample.oom === true) {
      oomCount += 1;
    }
  }

  const localModelTokPerS = computePercentile(decodeThroughputValues, 50);
  const kvCacheHitRate =
    totalPromptTokens > 0
      ? roundRate(totalCachedTokens / totalPromptTokens)
      : null;
  const roundedMemoryPeakGib =
    memoryPeakGib === null ? null : roundMetric(memoryPeakGib);

  return {
    schema_version: SCHEMA_VERSION,
    measured_at: measuredAt,
    window_hours: windowHours,
    human_interventions: humanInterventions,
    completed_tasks: completedTasks,
    human_intervention_rate: humanInterventionRate,
    task_reliability_rate: taskReliabilityRate,
    task_counts: taskCounts,
    approval_expiry_rate: approvalExpiryRate,
    proactive_accept_rate: proactiveAcceptRate,
    proactive_noise_rate: proactiveNoiseRate,
    provider_ready_p50_ms: providerReadyP50Ms,
    provider_ready_p95_ms: providerReadyP95Ms,
    local_model_tok_per_s: localModelTokPerS,
    kv_cache_hit_rate: kvCacheHitRate,
    memory_peak_gib: roundedMemoryPeakGib,
    oom_count: oomCount,
  };
}

/**
 * Builds a strictly read-only PostgreSQL query extracting structured dogfooding
 * telemetry JSON from TeamHub tables (`work_items`, `task_attempts`,
 * `task_input_revisions`, `decisions`, `agent_suggestions`,
 * `agent_local_runs`, and `local_benchmark_submissions`).
 */
export function buildReadOnlySql(windowHours = DEFAULT_WINDOW_HOURS) {
  const validatedHours = parseWindowHours(windowHours);
  const hoursLiteral = Number.isInteger(validatedHours)
    ? String(validatedHours)
    : validatedHours.toFixed(4);

  return [
    "BEGIN;",
    "SET TRANSACTION READ ONLY;",
    "SET LOCAL statement_timeout = '15000';",
    "WITH window_bounds AS (",
    `  SELECT clock_timestamp() - make_interval(secs => (${hoursLiteral}::double precision * 3600.0)) AS since_ts,`,
    "         clock_timestamp() AS until_ts",
    "),",
    "task_attempt_rollup AS (",
    "  SELECT ta.task_id,",
    "         ta.tenant_id,",
    "         ta.generation,",
    "         COUNT(*) FILTER (WHERE ta.stop_reason_code = 'quota_rate_limited')::integer AS quota_paused_count,",
    "         COUNT(*) FILTER (",
    "           WHERE ta.status = 'running'",
    "             AND ta.deadline_at IS NOT NULL",
    "             AND ta.deadline_at < wb.until_ts",
    "         )::integer AS stalled_attempt_count",
    "  FROM public.task_attempts ta",
    "  CROSS JOIN window_bounds wb",
    "  GROUP BY ta.task_id, ta.tenant_id, ta.generation",
    "),",
    "task_rows AS (",
    "  SELECT wi.id,",
    "         CASE",
    "           WHEN wi.state = 'resolved' AND wi.resolution = 'completed' THEN 'completed'",
    "           WHEN wi.task_execution_status = 'idle' AND wi.task_execution_reason_code = 'run_succeeded' THEN 'completed'",
    "           WHEN wi.task_execution_status = 'failed' OR (wi.state = 'resolved' AND wi.resolution = 'failed') THEN 'failed'",
    "           WHEN wi.task_execution_status = 'canceled' OR (wi.state = 'resolved' AND wi.resolution = 'not_planned') THEN 'canceled'",
    "           WHEN COALESCE(ar.stalled_attempt_count, 0) > 0 THEN 'stalled'",
    "           WHEN wi.state = 'waiting' OR wi.task_execution_status = 'waiting_for_approval' THEN 'waiting'",
    "           ELSE 'running'",
    "         END AS status,",
    "         wi.wake_source,",
    "         COALESCE(ar.quota_paused_count, 0) AS quota_paused_count,",
    "         wi.created_at,",
    "         CASE",
    "           WHEN wi.state = 'resolved' THEN wi.updated_at",
    "           WHEN wi.task_execution_status IN ('failed', 'canceled', 'idle') THEN wi.task_execution_updated_at",
    "           ELSE NULL",
    "         END AS finished_at",
    "  FROM public.work_items wi",
    "  CROSS JOIN window_bounds wb",
    "  LEFT JOIN task_attempt_rollup ar",
    "    ON ar.task_id = wi.id",
    "   AND ar.tenant_id = wi.tenant_id",
    "   AND ar.generation = wi.task_execution_generation",
    "  WHERE wi.kind = 'task'",
    "    AND wi.archived_at IS NULL",
    "    AND COALESCE(wi.task_execution_updated_at, wi.updated_at) >= wb.since_ts",
    "    AND wi.created_at <= wb.until_ts",
    "),",
    "task_input_rows AS (",
    "  SELECT tir.task_id,",
    "         CASE tir.cause",
    "           WHEN 'human_message' THEN 'human'",
    "           WHEN 'meta_message' THEN 'meta'",
    "           ELSE 'system'",
    "         END AS cause,",
    "         (tir.cause = 'human_message' AND tir.input_revision > 1) AS is_recovery_intervention,",
    "         tir.created_at",
    "  FROM public.task_input_revisions tir",
    "  CROSS JOIN window_bounds wb",
    "  WHERE tir.created_at >= wb.since_ts",
    "    AND tir.created_at <= wb.until_ts",
    "),",
    "approval_card_rows AS (",
    "  SELECT d.id,",
    "         CASE",
    "           WHEN d.status = 'expired' THEN 'expired'",
    "           WHEN d.status IN ('pending', 'authorizing') AND d.expires_at IS NOT NULL AND d.expires_at <= wb.until_ts THEN 'expired'",
    "           WHEN d.status = 'denied' THEN 'denied'",
    "           WHEN d.status IN ('approved', 'executing', 'succeeded', 'answered', 'consumed') THEN 'approved'",
    "           ELSE 'pending'",
    "         END AS outcome,",
    "         d.created_at,",
    "         d.finished_at",
    "  FROM public.decisions d",
    "  CROSS JOIN window_bounds wb",
    "  WHERE d.created_at >= wb.since_ts",
    "    AND d.created_at <= wb.until_ts",
    "),",
    "proactive_event_rows AS (",
    "  SELECT s.id,",
    "         CASE s.status",
    "           WHEN 'promoted' THEN 'acted'",
    "           WHEN 'dismissed' THEN 'dismissed'",
    "           WHEN 'snoozed' THEN 'pushed_back'",
    "           ELSE 'acknowledged'",
    "         END AS outcome,",
    "         s.updated_at AS created_at",
    "  FROM public.agent_suggestions s",
    "  CROSS JOIN window_bounds wb",
    "  WHERE s.status IN ('promoted', 'dismissed', 'snoozed')",
    "    AND s.updated_at >= wb.since_ts",
    "    AND s.updated_at <= wb.until_ts",
    "),",
    "latency_sample_rows AS (",
    "  SELECT ROUND((EXTRACT(EPOCH FROM (r.started_at - r.created_at)) * 1000.0)::numeric, 2)::double precision AS provider_ready_ms,",
    "         r.started_at AS observed_at",
    "  FROM public.agent_local_runs r",
    "  CROSS JOIN window_bounds wb",
    "  WHERE r.started_at IS NOT NULL",
    "    AND r.started_at >= r.created_at",
    "    AND r.created_at >= wb.since_ts",
    "    AND r.created_at <= wb.until_ts",
    "),",
    "local_inference_rows AS (",
    "  SELECT b.decode_tok_s AS decode_tok_per_s,",
    "         NULL::double precision AS prompt_tokens,",
    "         NULL::double precision AS cached_tokens,",
    "         CASE WHEN b.vram_total_gb > 0 THEN b.vram_total_gb::double precision ELSE b.memory_total_gb::double precision END AS memory_peak_gib,",
    "         false AS oom,",
    "         b.submitted_at AS measured_at",
    "  FROM public.local_benchmark_submissions b",
    "  CROSS JOIN window_bounds wb",
    "  WHERE b.submitted_at >= wb.since_ts",
    "    AND b.submitted_at <= wb.until_ts",
    ")",
    "SELECT json_build_object(",
    "  'tasks', COALESCE((SELECT json_agg(row_to_json(t)) FROM task_rows t), '[]'::json),",
    "  'task_inputs', COALESCE((SELECT json_agg(row_to_json(ti)) FROM task_input_rows ti), '[]'::json),",
    "  'approval_cards', COALESCE((SELECT json_agg(row_to_json(ac)) FROM approval_card_rows ac), '[]'::json),",
    "  'proactive_events', COALESCE((SELECT json_agg(row_to_json(pe)) FROM proactive_event_rows pe), '[]'::json),",
    "  'latency_samples', COALESCE((SELECT json_agg(row_to_json(ls)) FROM latency_sample_rows ls), '[]'::json),",
    "  'local_inference_samples', COALESCE((SELECT json_agg(row_to_json(li)) FROM local_inference_rows li), '[]'::json)",
    ")::text;",
    "COMMIT;",
  ].join("\n");
}

export function extractEventsFromPsql(
  psqlUrl,
  windowHours = DEFAULT_WINDOW_HOURS,
) {
  if (typeof psqlUrl !== "string" || psqlUrl.trim() === "") {
    throw new TypeError(
      "psqlUrl must be a non-empty PostgreSQL connection URL",
    );
  }
  const sql = buildReadOnlySql(windowHours);
  const stdout = execFileSync(
    "psql",
    [
      "--no-psqlrc",
      "--quiet",
      "--tuples-only",
      "--no-align",
      "-v",
      "ON_ERROR_STOP=1",
      psqlUrl,
    ],
    {
      input: sql,
      encoding: "utf8",
      maxBuffer: 32 * 1024 * 1024,
    },
  );

  const jsonLine = stdout
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .find((line) => line.startsWith("{") && line.endsWith("}"));

  if (!jsonLine) {
    throw new Error("psql read-only telemetry query returned no JSON payload");
  }
  return JSON.parse(jsonLine);
}

function printHelp() {
  const usage = [
    "Usage: node evolution/telemetry/dogfood-metrics.mjs [options]",
    "",
    "Options:",
    "  --input <events.json>   Read structured offline telemetry events from JSON",
    "  --psql-url <url>        Run read-only PostgreSQL extraction via psql",
    "  --window-hours <n>      Lookback window in hours (default: 24)",
    "  --now <ISO8601>         Reference timestamp for measurement and windowing",
    "  --out <path>            Write JSON telemetry output to file",
    "  --help                  Show this usage message",
  ].join("\n");
  process.stdout.write(`${usage}\n`);
}

export function runCli(argv = process.argv.slice(2)) {
  const { values } = parseArgs({
    args: argv,
    options: {
      input: { type: "string" },
      "psql-url": { type: "string" },
      "window-hours": { type: "string" },
      now: { type: "string" },
      out: { type: "string" },
      help: { type: "boolean", default: false },
    },
    allowPositionals: false,
    strict: true,
  });

  if (values.help) {
    printHelp();
    return null;
  }

  if (values.input && values["psql-url"]) {
    throw new Error("Specify only one of --input or --psql-url");
  }
  if (!values.input && !values["psql-url"]) {
    throw new Error(
      "Either --input <events.json> or --psql-url <url> is required",
    );
  }

  const windowHours =
    values["window-hours"] !== undefined
      ? parseWindowHours(values["window-hours"])
      : DEFAULT_WINDOW_HOURS;

  const events = values.input
    ? JSON.parse(readFileSync(values.input, "utf8"))
    : extractEventsFromPsql(values["psql-url"], windowHours);

  const metrics = computeDogfoodMetrics(events, {
    windowHours,
    now: values.now,
  });
  const serialized = `${JSON.stringify(metrics, null, 2)}\n`;

  if (values.out) {
    mkdirSync(path.dirname(path.resolve(values.out)), { recursive: true });
    writeFileSync(values.out, serialized, "utf8");
  }

  process.stdout.write(serialized);
  return metrics;
}

function isMainModule() {
  if (!process.argv[1]) {
    return false;
  }
  try {
    return (
      realpathSync(process.argv[1]) ===
      realpathSync(fileURLToPath(import.meta.url))
    );
  } catch {
    return false;
  }
}

if (isMainModule()) {
  try {
    runCli();
  } catch (error) {
    process.stderr.write(
      `dogfood-metrics error: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exitCode = 1;
  }
}
