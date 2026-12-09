import {
  createReadStream,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  classifyAutonomyTier,
  computeFindingId,
  validateFinding,
} from "../intake/finding-schema.mjs";
import { redactString } from "./redact.mjs";

export const SCHEMA_VERSION = 1;

const ISO_DATE_RE =
  /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))?$/;

function parseValidIsoTimestamp(raw) {
  if (raw === undefined || raw === null) {
    return new Date().toISOString();
  }
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (
    !trimmed ||
    !ISO_DATE_RE.test(trimmed) ||
    Number.isNaN(Date.parse(trimmed))
  ) {
    throw new Error(
      `Invalid --now timestamp (expected ISO-8601): ${String(raw)}`,
    );
  }
  return trimmed;
}

function readJsonObjectOrDefault(filePath, fallback) {
  if (!existsSync(filePath)) {
    return fallback;
  }
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8"));
    if (
      parsed !== null &&
      typeof parsed === "object" &&
      !Array.isArray(parsed)
    ) {
      return parsed;
    }
    return fallback;
  } catch {
    return fallback;
  }
}

function assertValidFinding(finding) {
  const result = validateFinding(finding);
  if (!result.valid) {
    throw new Error(
      `Invalid intake finding "${finding.title}": ${result.errors.join("; ")}`,
    );
  }
  return result.normalized;
}

const HARNESS_INV_SIGNATURES = new Set([
  "read_file:relative_path_rejected",
  "write_file:relative_path_rejected",
  "edit_file:relative_path_rejected",
  "edit_file:target_mismatch",
  "teamhub_cli:message_file_flag_misuse",
  "teamhub_cli:task_create_schema_error",
  "teamhub_cli:docs_get_output_write_failed",
  "gh_cli:unknown_json_field",
  "cli:arg_count_or_flag_error",
  "git:command_failed",
  "shell:unquoted_path_or_syntax_error",
  "manage_task:kill_non_running_task",
  "tool_call:unknown_tool_name",
]);

export function isOpaqueDiagnosticlessCluster(cluster) {
  const sig = String(cluster?.signature ?? "");
  if (!/:(failed|empty_failure)$/u.test(sig)) {
    return false;
  }
  const samples = Array.isArray(cluster?.samples) ? cluster.samples : [];
  return !samples.some((sample) => String(sample?.excerpt ?? "").trim());
}

const RUNTIME_INFRA_SIGNATURES = new Set([
  "computer_ui:browser_extension_disconnected",
  "connector:outcome_unknown",
]);

function roundTo(value, decimals = 4) {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

function percentile(values, p) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  if (sorted.length === 1) return roundTo(sorted[0], 2);
  const rank = (p / 100) * (sorted.length - 1);
  const lo = Math.floor(rank);
  const hi = Math.ceil(rank);
  if (lo === hi) return roundTo(sorted[lo], 2);
  return roundTo(sorted[lo] + (sorted[hi] - sorted[lo]) * (rank - lo), 2);
}

export function classifyLeverForSignature(signature) {
  if (HARNESS_INV_SIGNATURES.has(signature)) {
    return {
      lever: "harness_inv",
      recommended_component: signature.includes("relative_path")
        ? ".codex/hooks.json (PreToolUse path guard) + AGENTS.md tool rule"
        : signature.startsWith("teamhub_cli:")
          ? ".agents/skills/teamhub-cli-contract/SKILL.md + .codex/hooks.json"
          : "AGENTS.md tool guidance + scripts/ helper",
      owner_role: "evolver",
    };
  }
  if (RUNTIME_INFRA_SIGNATURES.has(signature)) {
    return {
      lever: "runtime_infra",
      recommended_component:
        "local-daemon / connector retry & diagnostic handling",
      owner_role: "perf-engineer",
    };
  }
  if (signature.includes(":exit_")) {
    return {
      lever: "harness_dom",
      recommended_component:
        "domain SKILL.md verification & pre-check procedure",
      owner_role: "evolver",
    };
  }
  return {
    lever: "harness_inv",
    recommended_component:
      "tool guidance / defensive PreToolUse or PostToolUse hook",
    owner_role: "evolver",
  };
}

export function normalizeRunErrorBucket(errorMessage) {
  const msg = String(errorMessage ?? "").trim();
  if (!msg) return "unknown_failure";
  if (/antigravity execution failed \(execution_failed\)/i.test(msg)) {
    return "antigravity:execution_failed";
  }
  if (/antigravity execution failed \(authentication_required\)/i.test(msg)) {
    return "antigravity:authentication_required";
  }
  if (/antigravity execution failed \(model_not_offered\)/i.test(msg)) {
    return "antigravity:model_not_offered";
  }
  if (/pi execution failed/i.test(msg)) {
    return "pi:execution_failed";
  }
  if (/Local Computer is offline/i.test(msg)) {
    return "runner:local_computer_offline";
  }
  if (/no longer runs on this Computer/i.test(msg)) {
    return "runner:agent_not_on_computer";
  }
  if (/Runner connection is no longer current/i.test(msg)) {
    return "runner:connection_superseded";
  }
  if (/aborted due to timeout/i.test(msg)) {
    return "runner:timeout";
  }
  if (/no space left on device/i.test(msg)) {
    return "host:disk_full";
  }
  if (/model is unavailable/i.test(msg)) {
    return "runner:model_unavailable";
  }
  if (/context_identity_invalid/i.test(msg)) {
    return "mcp:context_identity_invalid";
  }
  if (/canceled/i.test(msg)) {
    return "run:canceled";
  }
  return `other:${msg.slice(0, 64).replace(/\s+/g, "_")}`;
}

async function readJsonlStream(filePath, onRecord) {
  if (!existsSync(filePath)) {
    return 0;
  }
  const rl = readline.createInterface({
    input: createReadStream(filePath, { encoding: "utf8" }),
    crlfDelay: Infinity,
  });
  let count = 0;
  for await (const rawLine of rl) {
    const trimmed = rawLine.trim();
    if (!trimmed.startsWith("{")) continue;
    let obj;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      continue;
    }
    count += 1;
    await onRecord(obj);
  }
  return count;
}

function buildIntakeFindings({
  toolClusters,
  runFailureClusters,
  daemonSignals,
  measuredAt,
}) {
  const findings = [];
  const relativeEvidencePath = "diagnostics.json";

  const actionableClusters = toolClusters.filter(
    (cluster) =>
      cluster.occurrences >= 10 && !isOpaqueDiagnosticlessCluster(cluster),
  );
  for (const cluster of actionableClusters.slice(0, 5)) {
    const isHarnessFixable = cluster.lever !== "runtime_infra";
    const severity = cluster.occurrences >= 100 ? "p1" : "p2";
    const bestSample =
      cluster.samples.find((s) => String(s?.excerpt ?? "").trim()) ?? null;
    const sampleExcerpt = bestSample
      ? redactString(String(bestSample.excerpt ?? "")).trim()
      : "";
    const base = {
      schema_version: 1,
      source: "dogfood-probe",
      severity,
      owner_role: cluster.owner_role,
      change_kind: isHarnessFixable ? "bugfix" : "bugfix",
      title: `[RSI Trajectory] Recurring tool failure "${cluster.signature}"`,
      summary: [
        `Observed ${cluster.occurrences} failed tool calls across ${cluster.affected_runs} LingerX runs in ${cluster.affected_domains.length} domain(s).`,
        `Recommended RSI lever: ${cluster.lever} -> ${cluster.recommended_component}.`,
        bestSample && sampleExcerpt
          ? `Sample error (run ${bestSample.run_id}): ${sampleExcerpt}`
          : "",
      ]
        .filter(Boolean)
        .join(" "),
      repro_command: `node evolution/rsi/analyze-trajectories.mjs --raw-dir <raw-export-dir> --out <analysis-dir> # cluster=${cluster.signature}`,
      evidence_paths: [relativeEvidencePath],
      estimated_score_impact: Number(
        Math.min(
          5,
          Math.max(0.5, Math.log10(cluster.occurrences + 1) * 1.4),
        ).toFixed(2),
      ),
      upstream_touch_risk: "low",
      created_at: measuredAt,
    };
    const tier = classifyAutonomyTier(base);
    const id = computeFindingId(base);
    const full = { ...base, autonomy_tier: tier, id };
    findings.push(assertValidFinding(full));
  }

  for (const cluster of runFailureClusters.slice(0, 4)) {
    if (cluster.bucket === "run:canceled" || cluster.count < 5) continue;
    const severity = cluster.count >= 25 ? "p1" : "p2";
    const sampleMessage = redactString(
      String(cluster.sample_message || cluster.bucket),
    );
    const base = {
      schema_version: 1,
      source: "perf-audit",
      severity,
      owner_role: "perf-engineer",
      change_kind: "bugfix",
      title: `[RSI Trajectory] Recurring run termination "${cluster.bucket}"`,
      summary: `Observed ${cluster.count} failed LingerX runs terminating with ${cluster.bucket} across ${cluster.affected_domains.length} specialist domain(s). Sample: ${sampleMessage}`,
      repro_command: `node evolution/rsi/analyze-trajectories.mjs --raw-dir <raw-export-dir> --out <analysis-dir> # run_error=${cluster.bucket}`,
      evidence_paths: [relativeEvidencePath],
      estimated_score_impact: Number(
        Math.min(5, Math.max(0.5, Math.log10(cluster.count + 1) * 1.6)).toFixed(
          2,
        ),
      ),
      upstream_touch_risk: "medium",
      created_at: measuredAt,
    };
    const tier = classifyAutonomyTier(base);
    const id = computeFindingId(base);
    const full = { ...base, autonomy_tier: tier, id };
    findings.push(assertValidFinding(full));
  }

  const hookUnmatched =
    Number(daemonSignals?.signals?.hook_unmatched ?? 0) || 0;
  if (hookUnmatched >= 20) {
    const filesScanned = Number(daemonSignals?.files_scanned ?? 0) || 0;
    const base = {
      schema_version: 1,
      source: "dogfood-probe",
      severity: "p2",
      owner_role: "perf-engineer",
      change_kind: "bugfix",
      title: "[RSI Daemon] High-frequency hook.unmatched warnings",
      summary: `Scanned ${filesScanned} local daemon log files and detected ${hookUnmatched} hook.unmatched warnings.`,
      repro_command:
        "node evolution/rsi/analyze-trajectories.mjs --raw-dir <raw-export-dir> --out <analysis-dir> # daemon=hook_unmatched",
      evidence_paths: [relativeEvidencePath],
      estimated_score_impact: 1.0,
      upstream_touch_risk: "low",
      created_at: measuredAt,
    };
    const tier = classifyAutonomyTier(base);
    const id = computeFindingId(base);
    const full = { ...base, autonomy_tier: tier, id };
    findings.push(assertValidFinding(full));
  }

  return findings;
}

export function renderDiagnosticsMarkdown(report) {
  const s = report.summary;
  const lines = [
    "# LingerX Execution Trajectory Diagnostics & RSI Backlog",
    "",
    `- Generated at: \`${report.measured_at}\``,
    `- Raw snapshot: \`${report.raw_dir}\``,
    `- Total TeamHub runs analyzed: **${s.total_runs}** (succeeded: ${s.status_counts.succeeded}, failed: ${s.status_counts.failed}, canceled: ${s.status_counts.canceled}, running: ${s.status_counts.running})`,
    `- Run reliability (succeeded / (succeeded + failed)): **${(s.run_reliability_rate * 100).toFixed(2)}%**`,
    `- Tool calls: **${s.total_tool_calls}** (${s.total_failed_tool_calls} failed, failure rate **${(s.tool_failure_rate * 100).toFixed(2)}%**)`,
    `- Provider-ready latency: P50 = **${s.provider_ready_p50_ms ?? "n/a"} ms**, P95 = **${s.provider_ready_p95_ms ?? "n/a"} ms**`,
    `- Token telemetry: input=${s.tokens.input_tokens.toLocaleString("en-US")}, cache_read=${s.tokens.cache_read_tokens.toLocaleString("en-US")} (cache hit ratio **${(s.tokens.cache_hit_ratio * 100).toFixed(2)}%**), output=${s.tokens.output_tokens.toLocaleString("en-US")}, reasoning=${s.tokens.reasoning_tokens.toLocaleString("en-US")}`,
    `- Work items: **${s.tasks.total}** (completed: ${s.tasks.completed}, multi-revision interventions: **${s.tasks.interventions_total}**, quota-paused attempts: **${s.tasks.quota_paused_attempts}**)`,
    `- Native runtime transcripts: **${s.runtime_transcripts.total}** (Antigravity: ${s.runtime_transcripts.by_runtime.antigravity ?? 0}, Pi: ${s.runtime_transcripts.by_runtime.pi ?? 0}, Codex: ${s.runtime_transcripts.by_runtime.codex ?? 0})`,
    "",
    "## Top Harness-Actionable Tool Failure Clusters (Harness2 INV/DOM Targets)",
    "",
    "| Signature | Lever | Occurrences | Affected Runs | Domains | Recommended Harness Component |",
    "| --- | --- | ---: | ---: | ---: | --- |",
  ];

  for (const c of report.tool_failure_clusters.slice(0, 15)) {
    lines.push(
      `| \`${c.signature}\` | \`${c.lever}\` | ${c.occurrences} | ${c.affected_runs} | ${c.affected_domains.length} | ${c.recommended_component} |`,
    );
  }

  lines.push(
    "",
    "## Top Run-Level Terminal Failures",
    "",
    "| Bucket | Failed Runs | Domains | Sample Message |",
    "| --- | ---: | ---: | --- |",
  );
  for (const r of report.run_failure_clusters.slice(0, 12)) {
    const sample = redactString(String(r.sample_message || ""))
      .replace(/\|/g, "\\|")
      .slice(0, 110);
    lines.push(
      `| \`${r.bucket}\` | ${r.count} | ${r.affected_domains.length} | ${sample} |`,
    );
  }

  lines.push(
    "",
    "## Per-Domain Performance Breakdown",
    "",
    "| Domain | Runs | Reliability | Tool Calls | Tool Fail Rate | Cache Hit | Top Failure Signature |",
    "| --- | ---: | ---: | ---: | ---: | ---: | --- |",
  );
  for (const d of report.domains) {
    lines.push(
      `| \`${d.domain}\` | ${d.runs} | ${(d.reliability_rate * 100).toFixed(1)}% | ${d.tool_calls} | ${(d.tool_failure_rate * 100).toFixed(2)}% | ${(d.cache_hit_ratio * 100).toFixed(1)}% | \`${d.top_failure_signature || "none"}\` |`,
    );
  }

  lines.push(
    "",
    "## Behavioral Contrast Pairs Selected for Harness2 Propose-Probe-Compose",
    "",
  );
  for (const pair of report.contrast_pairs.slice(0, 10)) {
    lines.push(
      `- **${pair.domain}**: friction run \`${pair.friction_run.run_id}\` (${pair.friction_run.status}, ${pair.friction_run.failed_tool_calls} failed tools) vs clean baseline \`${pair.clean_run.run_id}\` (${pair.clean_run.tool_calls} tools, 0 errors)`,
    );
  }

  lines.push("");
  return lines.join("\n");
}

export async function analyzeTrajectories(options = {}) {
  const rawDir = path.resolve(options.rawDir);
  const outDir = path.resolve(options.outDir || path.join(rawDir, "analysis"));
  const measuredAt = parseValidIsoTimestamp(options.now);
  mkdirSync(outDir, { recursive: true });

  const statusCounts = {
    succeeded: 0,
    failed: 0,
    canceled: 0,
    running: 0,
    other: 0,
  };
  const providerReadyValues = [];
  const tokenTotals = {
    input_tokens: 0,
    cache_read_tokens: 0,
    output_tokens: 0,
    reasoning_tokens: 0,
  };
  let totalRuns = 0;
  let totalToolCalls = 0;
  let totalFailedToolCalls = 0;

  const domainStats = new Map();
  const toolClustersMap = new Map();
  const runErrorMap = new Map();

  function getDomainBucket(domain) {
    let bucket = domainStats.get(domain);
    if (!bucket) {
      bucket = {
        domain,
        runs: 0,
        succeeded: 0,
        failed: 0,
        canceled: 0,
        tool_calls: 0,
        failed_tool_calls: 0,
        input_tokens: 0,
        cache_read_tokens: 0,
        output_tokens: 0,
        signature_counts: new Map(),
        friction_candidates: [],
        clean_candidates: [],
      };
      domainStats.set(domain, bucket);
    }
    return bucket;
  }

  await readJsonlStream(path.join(rawDir, "raw", "runs.jsonl"), (run) => {
    if (!run || typeof run !== "object") return;
    totalRuns += 1;
    const st =
      typeof run.status === "string" && run.status ? run.status : "other";
    if (Object.hasOwn(statusCounts, st)) {
      statusCounts[st] += 1;
    } else {
      statusCounts.other += 1;
    }

    if (
      typeof run.provider_ready_ms === "number" &&
      Number.isFinite(run.provider_ready_ms)
    ) {
      providerReadyValues.push(run.provider_ready_ms);
    }

    const usage = run.usage_summary ?? {};
    const inTok = Number(usage.input_tokens ?? 0) || 0;
    const crTok = Number(usage.cache_read_tokens ?? 0) || 0;
    const outTok = Number(usage.output_tokens ?? 0) || 0;
    const reasTok = Number(usage.reasoning_tokens ?? 0) || 0;
    tokenTotals.input_tokens += inTok;
    tokenTotals.cache_read_tokens += crTok;
    tokenTotals.output_tokens += outTok;
    tokenTotals.reasoning_tokens += reasTok;

    const toolCalls = Number(run.tool_call_count ?? 0) || 0;
    const failedTools = Number(run.failed_tool_call_count ?? 0) || 0;
    totalToolCalls += toolCalls;
    totalFailedToolCalls += failedTools;

    const domain =
      typeof run.domain === "string" && run.domain.trim()
        ? run.domain.trim()
        : "general";
    const db = getDomainBucket(domain);
    db.runs += 1;
    if (st === "succeeded") db.succeeded += 1;
    if (st === "failed") db.failed += 1;
    if (st === "canceled") db.canceled += 1;
    db.tool_calls += toolCalls;
    db.failed_tool_calls += failedTools;
    db.input_tokens += inTok;
    db.cache_read_tokens += crTok;
    db.output_tokens += outTok;

    const sigs = Array.isArray(run.failure_signatures)
      ? run.failure_signatures
      : [];
    const seenInRun = new Set();
    for (const sigObj of sigs) {
      if (!sigObj || typeof sigObj !== "object") continue;
      const sig =
        typeof sigObj.signature === "string" && sigObj.signature.trim()
          ? sigObj.signature.trim()
          : "unknown";
      db.signature_counts.set(sig, (db.signature_counts.get(sig) ?? 0) + 1);

      let cluster = toolClustersMap.get(sig);
      if (!cluster) {
        const leverInfo = classifyLeverForSignature(sig);
        cluster = {
          signature: sig,
          ...leverInfo,
          occurrences: 0,
          affected_runs_set: new Set(),
          affected_domains_set: new Set(),
          samples: [],
        };
        toolClustersMap.set(sig, cluster);
      }
      cluster.occurrences += 1;
      if (!seenInRun.has(sig)) {
        seenInRun.add(sig);
        cluster.affected_runs_set.add(run.run_id);
      }
      cluster.affected_domains_set.add(domain);
      const sample = {
        run_id: run.run_id,
        domain,
        event_ordinal: sigObj.event_ordinal ?? null,
        tool_title: sigObj.tool_title ?? null,
        excerpt: redactString(String(sigObj.excerpt ?? "")).trim(),
      };
      if (cluster.samples.length < 3) {
        cluster.samples.push(sample);
      } else if (sample.excerpt) {
        const emptyIdx = cluster.samples.findIndex((s) => !s.excerpt);
        if (emptyIdx !== -1) {
          cluster.samples[emptyIdx] = sample;
        }
      }
    }

    if (st === "failed" || st === "canceled") {
      const bucketKey = normalizeRunErrorBucket(run.error_message || st);
      let errBucket = runErrorMap.get(bucketKey);
      if (!errBucket) {
        errBucket = {
          bucket: bucketKey,
          count: 0,
          affected_domains_set: new Set(),
          sample_run_ids: [],
          sample_message: redactString(String(run.error_message || st)),
        };
        runErrorMap.set(bucketKey, errBucket);
      }
      errBucket.count += 1;
      errBucket.affected_domains_set.add(domain);
      if (errBucket.sample_run_ids.length < 5) {
        errBucket.sample_run_ids.push(run.run_id);
      }
    }

    // Track behavioral contrast candidates per domain
    const frictionScore = (st === "failed" ? 50 : 0) + failedTools * 8;
    if (frictionScore > 0 && (toolCalls >= 2 || st === "failed")) {
      db.friction_candidates.push({
        run_id: run.run_id,
        task_id: run.task_id || run.run_id,
        status: st,
        tool_calls: toolCalls,
        failed_tool_calls: failedTools,
        friction_score: frictionScore,
        signatures: [...seenInRun],
      });
    } else if (st === "succeeded" && failedTools === 0 && toolCalls >= 4) {
      db.clean_candidates.push({
        run_id: run.run_id,
        task_id: run.task_id || run.run_id,
        status: st,
        tool_calls: toolCalls,
        failed_tool_calls: 0,
      });
    }
  });

  // Read tasks.jsonl summary
  const taskSummary = {
    total: 0,
    completed: 0,
    failed: 0,
    canceled: 0,
    waiting_quota: 0,
    interventions_total: 0,
    quota_paused_attempts: 0,
  };
  await readJsonlStream(path.join(rawDir, "raw", "tasks.jsonl"), (task) => {
    if (!task || typeof task !== "object") return;
    taskSummary.total += 1;
    if (
      task.resolution === "completed" ||
      task.task_execution_reason_code === "run_succeeded"
    ) {
      taskSummary.completed += 1;
    } else if (task.task_execution_status === "failed") {
      taskSummary.failed += 1;
    } else if (task.task_execution_status === "canceled") {
      taskSummary.canceled += 1;
    }
    if (task.task_execution_reason_code === "quota_rate_limited") {
      taskSummary.waiting_quota += 1;
    }
    taskSummary.interventions_total +=
      Number(task.human_or_meta_interventions ?? 0) || 0;
    const attempts = Array.isArray(task.attempts) ? task.attempts : [];
    for (const att of attempts) {
      if (!att || typeof att !== "object") continue;
      if (att.stop_reason_code === "quota_rate_limited") {
        taskSummary.quota_paused_attempts += 1;
      }
    }
  });

  // Read runtime-transcripts.jsonl summary
  const runtimeCounts = Object.create(null);
  const runtimeTranscriptSummary = {
    total: 0,
    by_runtime: runtimeCounts,
    total_steps: 0,
    total_tool_calls: 0,
    total_error_steps: 0,
  };
  await readJsonlStream(
    path.join(rawDir, "raw", "runtime-transcripts.jsonl"),
    (tr) => {
      if (!tr || typeof tr !== "object") return;
      runtimeTranscriptSummary.total += 1;
      const rt =
        typeof tr.runtime === "string" && tr.runtime.trim()
          ? tr.runtime.trim()
          : "unknown";
      runtimeCounts[rt] = (runtimeCounts[rt] ?? 0) + 1;
      runtimeTranscriptSummary.total_steps += Number(tr.step_count ?? 0) || 0;
      runtimeTranscriptSummary.total_tool_calls +=
        Number(tr.tool_call_count ?? 0) || 0;
      runtimeTranscriptSummary.total_error_steps +=
        Number(tr.error_step_count ?? 0) || 0;
    },
  );

  const daemonSignalsPath = path.join(rawDir, "raw", "daemon-signals.json");
  const daemonSignals = readJsonObjectOrDefault(daemonSignalsPath, {
    files_scanned: 0,
    warn_lines: 0,
    error_lines: 0,
    signals: {},
  });

  const toolFailureClusters = [...toolClustersMap.values()]
    .map((c) => ({
      signature: c.signature,
      lever: c.lever,
      recommended_component: c.recommended_component,
      owner_role: c.owner_role,
      occurrences: c.occurrences,
      affected_runs: c.affected_runs_set.size,
      affected_domains: [...c.affected_domains_set].sort(),
      impact_score: roundTo(
        c.occurrences * Math.log2(c.affected_runs_set.size + 1),
        2,
      ),
      samples: c.samples,
    }))
    .sort(
      (a, b) =>
        b.impact_score - a.impact_score || b.occurrences - a.occurrences,
    );

  const runFailureClusters = [...runErrorMap.values()]
    .map((e) => ({
      bucket: e.bucket,
      count: e.count,
      affected_domains: [...e.affected_domains_set].sort(),
      sample_run_ids: e.sample_run_ids,
      sample_message: e.sample_message,
    }))
    .sort((a, b) => b.count - a.count);

  const domains = [];
  const contrastPairs = [];
  for (const db of [...domainStats.values()].sort((a, b) => b.runs - a.runs)) {
    const relDenom = db.succeeded + db.failed;
    const topSig =
      [...db.signature_counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ??
      null;
    const tokDenom = db.input_tokens + db.cache_read_tokens;
    domains.push({
      domain: db.domain,
      runs: db.runs,
      succeeded: db.succeeded,
      failed: db.failed,
      canceled: db.canceled,
      reliability_rate: relDenom > 0 ? roundTo(db.succeeded / relDenom) : 1,
      tool_calls: db.tool_calls,
      failed_tool_calls: db.failed_tool_calls,
      tool_failure_rate:
        db.tool_calls > 0 ? roundTo(db.failed_tool_calls / db.tool_calls) : 0,
      cache_hit_ratio:
        tokDenom > 0 ? roundTo(db.cache_read_tokens / tokDenom) : 0,
      top_failure_signature: topSig,
    });

    if (db.friction_candidates.length > 0 && db.clean_candidates.length > 0) {
      db.friction_candidates.sort(
        (a, b) => b.friction_score - a.friction_score,
      );
      db.clean_candidates.sort((a, b) => b.tool_calls - a.tool_calls);
      contrastPairs.push({
        domain: db.domain,
        friction_run: db.friction_candidates[0],
        clean_run: db.clean_candidates[0],
      });
    }
  }

  contrastPairs.sort(
    (a, b) => b.friction_run.friction_score - a.friction_run.friction_score,
  );

  // Select top Harness2 RSI candidates from exported corpus index
  const corpusIndexPath = path.join(rawDir, "harness2-corpus", "index.json");
  const corpusIndex = readJsonObjectOrDefault(corpusIndexPath, { tasks: [] });
  const rawCorpusTasks = Array.isArray(corpusIndex.tasks)
    ? corpusIndex.tasks
    : [];

  const rsiCandidates = rawCorpusTasks
    .filter(
      (t) =>
        t !== null &&
        typeof t === "object" &&
        (t.has_failure || t.failed_tool_call_count > 0),
    )
    .sort((a, b) => (b.signal_score ?? 0) - (a.signal_score ?? 0))
    .slice(0, 30);

  const relDenom = statusCounts.succeeded + statusCounts.failed;
  const tokDenom = tokenTotals.input_tokens + tokenTotals.cache_read_tokens;

  const report = {
    schema_version: SCHEMA_VERSION,
    measured_at: measuredAt,
    raw_dir: rawDir,
    summary: {
      total_runs: totalRuns,
      status_counts: statusCounts,
      run_reliability_rate:
        relDenom > 0 ? roundTo(statusCounts.succeeded / relDenom) : 1,
      total_tool_calls: totalToolCalls,
      total_failed_tool_calls: totalFailedToolCalls,
      tool_failure_rate:
        totalToolCalls > 0 ? roundTo(totalFailedToolCalls / totalToolCalls) : 0,
      provider_ready_p50_ms: percentile(providerReadyValues, 50),
      provider_ready_p95_ms: percentile(providerReadyValues, 95),
      tokens: {
        ...tokenTotals,
        cache_hit_ratio:
          tokDenom > 0 ? roundTo(tokenTotals.cache_read_tokens / tokDenom) : 0,
      },
      tasks: taskSummary,
      runtime_transcripts: runtimeTranscriptSummary,
    },
    tool_failure_clusters: toolFailureClusters,
    run_failure_clusters: runFailureClusters,
    daemon_signals: daemonSignals,
    domains,
    contrast_pairs: contrastPairs,
    rsi_candidates_count: rsiCandidates.length,
  };

  const intakeFindings = buildIntakeFindings({
    toolClusters: toolFailureClusters,
    runFailureClusters,
    daemonSignals,
    measuredAt,
  });

  writeFileSync(
    path.join(outDir, "diagnostics.json"),
    `${JSON.stringify(report, null, 2)}\n`,
    "utf8",
  );
  writeFileSync(
    path.join(outDir, "diagnostics.md"),
    renderDiagnosticsMarkdown(report),
    "utf8",
  );
  writeFileSync(
    path.join(outDir, "rsi-candidates.json"),
    `${JSON.stringify(
      {
        schema_version: SCHEMA_VERSION,
        measured_at: measuredAt,
        raw_dir: rawDir,
        base_harness_dir: corpusIndex.base_harness_dir ?? null,
        candidates: rsiCandidates,
        contrast_pairs: contrastPairs,
      },
      null,
      2,
    )}\n`,
    "utf8",
  );
  writeFileSync(
    path.join(outDir, "intake-findings.jsonl"),
    intakeFindings.map((f) => JSON.stringify(f)).join("\n") +
      (intakeFindings.length > 0 ? "\n" : ""),
    "utf8",
  );

  return {
    report,
    intake_findings_count: intakeFindings.length,
    out_dir: outDir,
  };
}

function printHelp() {
  const usage = [
    "Usage: node evolution/rsi/analyze-trajectories.mjs --raw-dir <dir> [options]",
    "",
    "Analyzes extracted LingerX trajectories to cluster recurring failure signatures,",
    "build same-domain behavioral contrast pairs for Harness2, and emit Stage-2 intake",
    "findings (schema_version: 1).",
    "",
    "Options:",
    "  --raw-dir <dir>    Directory produced by extract-trajectories.mjs (required)",
    "  --out <dir>        Output analysis directory (default: <raw-dir>/analysis)",
    "  --now <ISO8601>    Optional anchor timestamp",
    "  --help             Show this usage message",
  ].join("\n");
  process.stdout.write(`${usage}\n`);
}

export async function runCli(argv = process.argv.slice(2)) {
  const { values } = parseArgs({
    args: argv,
    options: {
      "raw-dir": { type: "string" },
      out: { type: "string" },
      now: { type: "string" },
      help: { type: "boolean", default: false },
    },
    allowPositionals: false,
    strict: true,
  });

  if (values.help) {
    printHelp();
    return null;
  }
  if (!values["raw-dir"]) {
    throw new Error("--raw-dir <dir> is required");
  }

  const result = await analyzeTrajectories({
    rawDir: values["raw-dir"],
    outDir: values.out,
    now: values.now,
  });

  process.stdout.write(
    `${JSON.stringify(
      {
        out_dir: result.out_dir,
        summary: result.report.summary,
        top_tool_failures: result.report.tool_failure_clusters.slice(0, 8),
        intake_findings_count: result.intake_findings_count,
        contrast_pairs_count: result.report.contrast_pairs.length,
      },
      null,
      2,
    )}\n`,
  );
  return result;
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
  runCli().catch((error) => {
    process.stderr.write(
      `analyze-trajectories error: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exitCode = 1;
  });
}
