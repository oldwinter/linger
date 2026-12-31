import type { components } from "@linger/wire-contracts/teamhub-public/types";

type Schemas = components["schemas"];

type LocalHealthActionKind = Schemas["LocalHealthActionKind"];
type LocalHealthApplyPolicy = Schemas["LocalHealthApplyPolicy"];
type LocalHealthAutoRollbackGuard = Schemas["LocalHealthAutoRollbackGuard"];
type LocalHealthComputerSummary = Schemas["LocalHealthComputerSummary"];
type LocalHealthConfidence = Schemas["LocalHealthConfidence"];
type LocalHealthDeltaDirection = Schemas["LocalHealthDeltaDirection"];
type LocalHealthEngineKind = Schemas["LocalHealthEngineKind"];
type LocalHealthEvidenceMetric = Schemas["LocalHealthEvidenceMetric"];
type LocalHealthExternalHolder = Schemas["LocalHealthExternalHolder"];
type LocalHealthFinding = Schemas["LocalHealthFinding"];
type LocalHealthFindingSeverity = Schemas["LocalHealthFindingSeverity"];
type LocalHealthImpactCategory = Schemas["LocalHealthImpactCategory"];
type LocalHealthManualCommand = Schemas["LocalHealthManualCommand"];
type LocalHealthMetricDelta = Schemas["LocalHealthMetricDelta"];
type LocalHealthOverviewResponse = Schemas["LocalHealthOverviewResponse"];
type LocalHealthParamDiff = Schemas["LocalHealthParamDiff"];
type LocalHealthParamLayer = Schemas["LocalHealthParamLayer"];
type LocalHealthPolicy = Schemas["LocalHealthPolicy"];
type LocalHealthReport = Schemas["LocalHealthReport"];
type LocalHealthReportSummary = Schemas["LocalHealthReportSummary"];
type LocalHealthRiskLevel = Schemas["LocalHealthRiskLevel"];
type LocalHealthRuleId = Schemas["LocalHealthRuleId"];
type LocalHealthSamplingProgress = Schemas["LocalHealthSamplingProgress"];
type LocalHealthSnapshotStatus = Schemas["LocalHealthSnapshotStatus"];
type LocalHealthStatus = Schemas["LocalHealthStatus"];
type LocalHealthTemplateParams = Schemas["LocalHealthTemplateParams"];
type LocalHealthTuningSnapshot = Schemas["LocalHealthTuningSnapshot"];
type LocalHealthVerification = Schemas["LocalHealthVerification"];
type LocalHealthVerificationVerdict = Schemas["LocalHealthVerificationVerdict"];
type LocalHealthWindowMetrics = Schemas["LocalHealthWindowMetrics"];
type TenantLocalHealthSummaryResponse =
  Schemas["TenantLocalHealthSummaryResponse"];

const VALID_ENGINE_KINDS = new Set<LocalHealthEngineKind>([
  "llamacpp",
  "omlx_managed",
  "omlx_attached",
  "ollama",
  "lmstudio",
  "byok_other",
]);

const VALID_HEALTH_STATUSES = new Set<LocalHealthStatus>([
  "hidden_cloud_only",
  "collecting",
  "healthy",
  "advisory",
  "critical",
  "regressed",
]);

const VALID_SNAPSHOT_STATUSES = new Set<LocalHealthSnapshotStatus>([
  "pending_apply",
  "applying",
  "applied",
  "rolling_back",
  "rolled_back",
  "rolled_back_on_error",
  "failed_needs_reconcile",
]);

const VALID_VERDICTS = new Set<LocalHealthVerificationVerdict>([
  "collecting",
  "improved",
  "neutral",
  "regressed",
  "inconclusive_low_sample",
  "inconclusive_config_drifted",
  "rolled_back",
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function asTrimmedString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function asScalarString(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (typeof value === "boolean") return String(value);
  return "";
}

function asFiniteNumber(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function asOptionalFiniteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

function normalizeEngineKind(value: unknown): LocalHealthEngineKind {
  return typeof value === "string" &&
    VALID_ENGINE_KINDS.has(value as LocalHealthEngineKind)
    ? (value as LocalHealthEngineKind)
    : "byok_other";
}

function normalizeHealthStatus(value: unknown): LocalHealthStatus {
  return typeof value === "string" &&
    VALID_HEALTH_STATUSES.has(value as LocalHealthStatus)
    ? (value as LocalHealthStatus)
    : "healthy";
}

export function buildUniqueCheckupKeys(
  rawKeys: readonly string[],
  prefix: string,
): string[] {
  const counts = new Map<string, number>();
  return rawKeys.map((raw, index) => {
    const base =
      raw.length > 0 ? `${prefix}:${raw}` : `${prefix}:anon-${index}`;
    const seen = counts.get(base) ?? 0;
    counts.set(base, seen + 1);
    return seen === 0 ? base : `${base}#${seen}`;
  });
}

export function normalizeLocalHealthManualCommands(
  raw: unknown,
): LocalHealthManualCommand[] {
  if (!Array.isArray(raw)) return [];
  const result: LocalHealthManualCommand[] = [];
  for (const entry of raw) {
    if (!isPlainObject(entry)) continue;
    const command = asString(entry.command);
    const labelCode = asString(entry.label_code);
    if (!command.trim() && !labelCode.trim()) continue;
    const kind =
      entry.kind === "ui_instruction" || entry.kind === "shell_command"
        ? entry.kind
        : undefined;
    result.push({
      command,
      engine: normalizeEngineKind(entry.engine),
      label_code: labelCode,
      ...(kind ? { kind } : {}),
    });
  }
  return result;
}

export function normalizeLocalHealthEvidenceMetrics(
  raw: unknown,
): LocalHealthEvidenceMetric[] {
  if (!Array.isArray(raw)) return [];
  const result: LocalHealthEvidenceMetric[] = [];
  for (const entry of raw) {
    if (!isPlainObject(entry)) continue;
    const key = asTrimmedString(entry.key);
    const value = asOptionalFiniteNumber(entry.value);
    if (!key || value === undefined) continue;
    const threshold = asOptionalFiniteNumber(entry.threshold);
    result.push({
      key,
      unit: asString(entry.unit),
      value,
      ...(threshold !== undefined ? { threshold } : {}),
    });
  }
  return result;
}

export function normalizeLocalHealthExternalHolders(
  raw: unknown,
): LocalHealthExternalHolder[] {
  if (!Array.isArray(raw)) return [];
  const result: LocalHealthExternalHolder[] = [];
  for (const entry of raw) {
    if (!isPlainObject(entry)) continue;
    const name = asTrimmedString(entry.name);
    if (!name) continue;
    const memoryGb = Math.max(0, asFiniteNumber(entry.memory_gb, 0));
    const pid = asOptionalFiniteNumber(entry.pid);
    result.push({
      memory_gb: memoryGb,
      name,
      ...(pid !== undefined ? { pid } : {}),
    });
  }
  return result;
}

export function normalizeLocalHealthParamDiffs(
  raw: unknown,
): LocalHealthParamDiff[] {
  if (!Array.isArray(raw)) return [];
  const result: LocalHealthParamDiff[] = [];
  for (const entry of raw) {
    if (!isPlainObject(entry)) continue;
    const knobKey = asTrimmedString(entry.knob_key);
    if (!knobKey) continue;
    const layer: LocalHealthParamLayer =
      entry.layer === "daemon" ||
      entry.layer === "teamhub" ||
      entry.layer === "external"
        ? entry.layer
        : "external";
    const targetId = asTrimmedString(entry.target_id);
    const unit =
      entry.unit === null
        ? null
        : typeof entry.unit === "string"
          ? entry.unit
          : undefined;
    result.push({
      after_value: asScalarString(entry.after_value),
      before_value: asScalarString(entry.before_value),
      knob_key: knobKey,
      layer,
      ...(targetId !== undefined ? { target_id: targetId } : {}),
      ...(unit !== undefined ? { unit } : {}),
    });
  }
  return result;
}

export function normalizeSparklinePoints(raw: unknown): number[] {
  if (!Array.isArray(raw)) return [];
  const points: number[] = [];
  for (const item of raw) {
    if (typeof item === "number" && Number.isFinite(item)) {
      points.push(item);
    }
  }
  return points;
}

function normalizeTemplateParams(raw: unknown): LocalHealthTemplateParams {
  if (!isPlainObject(raw)) return {};
  const out: LocalHealthTemplateParams = {};
  for (const [key, val] of Object.entries(raw)) {
    if (typeof val === "string") {
      out[key] = val;
    } else if (typeof val === "number" && Number.isFinite(val)) {
      out[key] = val;
    }
  }
  return out;
}

function normalizeAutoRollbackGuard(
  raw: unknown,
): LocalHealthAutoRollbackGuard {
  const obj = isPlainObject(raw) ? raw : {};
  return {
    max_decode_tok_s_drop_pct: asFiniteNumber(
      obj.max_decode_tok_s_drop_pct,
      15,
    ),
    max_error_rate_delta_pct: asFiniteNumber(obj.max_error_rate_delta_pct, 3),
    max_new_oom_stepdowns: asFiniteNumber(obj.max_new_oom_stepdowns, 1),
    max_ttft_ms_increase_pct: asFiniteNumber(obj.max_ttft_ms_increase_pct, 25),
    max_user_cancel_rate_delta_pct: asFiniteNumber(
      obj.max_user_cancel_rate_delta_pct,
      5,
    ),
    min_turns: asFiniteNumber(obj.min_turns, 20),
    window_sec: asFiniteNumber(obj.window_sec, 172_800),
  };
}

function normalizeWindowMetrics(raw: unknown): LocalHealthWindowMetrics {
  const obj = isPlainObject(raw) ? raw : {};
  return {
    cache_hit_rate_pct: asFiniteNumber(obj.cache_hit_rate_pct),
    cold_load_rate_pct: asFiniteNumber(obj.cold_load_rate_pct),
    decode_tok_s_avg: asFiniteNumber(obj.decode_tok_s_avg),
    decode_tok_s_p50: asFiniteNumber(obj.decode_tok_s_p50),
    decode_tok_s_p95: asFiniteNumber(obj.decode_tok_s_p95),
    error_rate_pct: asFiniteNumber(obj.error_rate_pct),
    omlx_stall_count: asFiniteNumber(obj.omlx_stall_count),
    oom_stepdown_count: asFiniteNumber(obj.oom_stepdown_count),
    queued_ms_p95: asFiniteNumber(obj.queued_ms_p95),
    reasoning_token_ratio_pct: asFiniteNumber(obj.reasoning_token_ratio_pct),
    standby_reject_count: asFiniteNumber(obj.standby_reject_count),
    thermal_throttle_count: asFiniteNumber(obj.thermal_throttle_count),
    ttft_ms_p50: asFiniteNumber(obj.ttft_ms_p50),
    ttft_ms_p95: asFiniteNumber(obj.ttft_ms_p95),
    user_cancel_rate_pct: asFiniteNumber(obj.user_cancel_rate_pct),
    valid_turns: asFiniteNumber(obj.valid_turns),
  };
}

export function normalizeLocalHealthFindings(
  raw: unknown,
): LocalHealthFinding[] {
  if (!Array.isArray(raw)) return [];
  const seenIds = new Map<string, number>();
  const result: LocalHealthFinding[] = [];

  for (let i = 0; i < raw.length; i += 1) {
    const entry = raw[i];
    if (!isPlainObject(entry)) continue;
    const rawId = asTrimmedString(entry.finding_id) ?? `finding-anon-${i}`;
    const idCount = seenIds.get(rawId) ?? 0;
    seenIds.set(rawId, idCount + 1);
    const findingId = idCount === 0 ? rawId : `${rawId}#${idCount}`;
    const ruleId = (asTrimmedString(entry.rule_id) ??
      "R04_KV_CACHE_THRASH") as LocalHealthRuleId;
    const severity: LocalHealthFindingSeverity =
      entry.severity === "critical" ? "critical" : "advisory";
    const confidence: LocalHealthConfidence =
      entry.confidence === "medium" ? "medium" : "high";
    const impactCategory: LocalHealthImpactCategory =
      entry.impact_category === "latency" ||
      entry.impact_category === "memory" ||
      entry.impact_category === "quality_upgrade" ||
      entry.impact_category === "reliability" ||
      entry.impact_category === "stability"
        ? entry.impact_category
        : "stability";
    const actionKind: LocalHealthActionKind =
      entry.action_kind === "manual_guide" ? "manual_guide" : "apply_tuning";
    const riskLevel: LocalHealthRiskLevel =
      entry.risk_level === "high" || entry.risk_level === "medium"
        ? entry.risk_level
        : "low";
    const applyPolicy: LocalHealthApplyPolicy =
      entry.apply_policy === "auto_eligible"
        ? "auto_eligible"
        : "confirm_required";
    const evidenceRuleIds = Array.isArray(entry.evidence_rule_ids)
      ? entry.evidence_rule_ids.filter(
          (id): id is LocalHealthRuleId =>
            typeof id === "string" && id.trim().length > 0,
        )
      : [];
    const threshold = asOptionalFiniteNumber(entry.sparkline_threshold);

    result.push({
      action_kind: actionKind,
      applied: entry.applied === true,
      apply_policy: applyPolicy,
      auto_rollback_guard: normalizeAutoRollbackGuard(
        entry.auto_rollback_guard,
      ),
      benefit_code: asString(entry.benefit_code),
      benefit_params: normalizeTemplateParams(entry.benefit_params),
      bottleneck_code: asString(entry.bottleneck_code),
      confidence,
      cost_code: asString(entry.cost_code),
      cost_params: normalizeTemplateParams(entry.cost_params),
      dedup_fingerprint: asString(entry.dedup_fingerprint, findingId),
      dismissed: entry.dismissed === true,
      engine: asString(entry.engine),
      estimated_reload_sec: Math.max(
        0,
        asFiniteNumber(entry.estimated_reload_sec, 0),
      ),
      evidence_metrics: normalizeLocalHealthEvidenceMetrics(
        entry.evidence_metrics,
      ),
      evidence_rule_ids: evidenceRuleIds,
      external_holders: normalizeLocalHealthExternalHolders(
        entry.external_holders,
      ),
      finding_id: findingId,
      impact_category: impactCategory,
      manual_commands: normalizeLocalHealthManualCommands(
        entry.manual_commands,
      ),
      model_id: asString(entry.model_id),
      param_diffs: normalizeLocalHealthParamDiffs(entry.param_diffs),
      requires_reload: entry.requires_reload === true,
      risk_level: riskLevel,
      rule_id: ruleId,
      severity,
      sparkline_points: normalizeSparklinePoints(entry.sparkline_points),
      ...(entry.sparkline_threshold === null
        ? { sparkline_threshold: null }
        : threshold !== undefined
          ? { sparkline_threshold: threshold }
          : {}),
      writable:
        entry.writable === true &&
        asTrimmedString(entry.finding_id) !== undefined,
    });
  }
  return result;
}

export function normalizeLocalHealthReport(
  raw: unknown,
): LocalHealthReport | null {
  if (!isPlainObject(raw)) return null;
  const severity =
    raw.severity === "critical" ||
    raw.severity === "advisory" ||
    raw.severity === "healthy"
      ? raw.severity
      : "healthy";
  const status =
    raw.status === "ready" ||
    raw.status === "viewed" ||
    raw.status === "snoozed" ||
    raw.status === "dismissed" ||
    raw.status === "superseded"
      ? raw.status
      : "ready";
  const triggerMode =
    raw.trigger_mode === "manual" ||
    raw.trigger_mode === "periodic" ||
    raw.trigger_mode === "critical_event"
      ? raw.trigger_mode
      : "periodic";

  return {
    computer_id: asString(raw.computer_id),
    created_at_ms: asFiniteNumber(raw.created_at_ms),
    ...(raw.dismissed_at_ms === null || typeof raw.dismissed_at_ms === "number"
      ? { dismissed_at_ms: asOptionalFiniteNumber(raw.dismissed_at_ms) ?? null }
      : {}),
    findings: normalizeLocalHealthFindings(raw.findings),
    hardware_fingerprint: asString(raw.hardware_fingerprint),
    health_score: asFiniteNumber(raw.health_score, 100),
    low_sample_warning: raw.low_sample_warning === true,
    metrics: normalizeWindowMetrics(raw.metrics),
    ...(raw.notified_at_ms === null || typeof raw.notified_at_ms === "number"
      ? { notified_at_ms: asOptionalFiniteNumber(raw.notified_at_ms) ?? null }
      : {}),
    primary_bottleneck_code: asString(raw.primary_bottleneck_code),
    report_id: asString(raw.report_id),
    sample_turns: Math.max(0, asFiniteNumber(raw.sample_turns)),
    secondary_findings: normalizeLocalHealthFindings(raw.secondary_findings),
    severity,
    ...(raw.snoozed_until_ms === null ||
    typeof raw.snoozed_until_ms === "number"
      ? {
          snoozed_until_ms:
            asOptionalFiniteNumber(raw.snoozed_until_ms) ?? null,
        }
      : {}),
    status,
    trigger_mode: triggerMode,
    window_end_ms: asFiniteNumber(raw.window_end_ms),
    window_start_ms: asFiniteNumber(raw.window_start_ms),
  };
}

export function normalizeLocalHealthMetricDeltas(
  raw: unknown,
): LocalHealthMetricDelta[] {
  if (!Array.isArray(raw)) return [];
  const result: LocalHealthMetricDelta[] = [];
  for (const entry of raw) {
    if (!isPlainObject(entry)) continue;
    const metricKey = asTrimmedString(entry.metric_key);
    const beforeValue = asOptionalFiniteNumber(entry.before_value);
    const afterValue = asOptionalFiniteNumber(entry.after_value);
    if (!metricKey || beforeValue === undefined || afterValue === undefined) {
      continue;
    }
    const direction: LocalHealthDeltaDirection =
      entry.direction === "improved" || entry.direction === "regressed"
        ? entry.direction
        : "neutral";
    result.push({
      after_value: afterValue,
      before_value: beforeValue,
      delta_pct: asFiniteNumber(entry.delta_pct, 0),
      direction,
      metric_key: metricKey,
      unit: asString(entry.unit),
    });
  }
  return result;
}

export function normalizeLocalHealthVerification(
  raw: unknown,
): LocalHealthVerification | null {
  if (!isPlainObject(raw)) return null;
  const verdict: LocalHealthVerificationVerdict =
    typeof raw.verdict === "string" &&
    VALID_VERDICTS.has(raw.verdict as LocalHealthVerificationVerdict)
      ? (raw.verdict as LocalHealthVerificationVerdict)
      : "neutral";

  return {
    auto_rollback_triggered: raw.auto_rollback_triggered === true,
    baseline_end_ms: asFiniteNumber(raw.baseline_end_ms),
    baseline_metrics: normalizeWindowMetrics(raw.baseline_metrics),
    baseline_start_ms: asFiniteNumber(raw.baseline_start_ms),
    computer_id: asString(raw.computer_id),
    deltas: normalizeLocalHealthMetricDeltas(raw.deltas),
    eval_start_ms: asFiniteNumber(raw.eval_start_ms),
    eval_target_end_ms: asFiniteNumber(raw.eval_target_end_ms),
    ...(raw.evaluated_at_ms === null || typeof raw.evaluated_at_ms === "number"
      ? { evaluated_at_ms: asOptionalFiniteNumber(raw.evaluated_at_ms) ?? null }
      : {}),
    min_post_turns: Math.max(1, asFiniteNumber(raw.min_post_turns, 20)),
    post_metrics: normalizeWindowMetrics(raw.post_metrics),
    post_valid_turns: Math.max(0, asFiniteNumber(raw.post_valid_turns, 0)),
    report_id: asString(raw.report_id),
    rollback_recommended: raw.rollback_recommended === true,
    snapshot_id: asString(raw.snapshot_id),
    updated_at_ms: asFiniteNumber(raw.updated_at_ms),
    verdict,
    verification_id: asString(raw.verification_id),
  };
}

export function normalizeLocalHealthSnapshots(
  raw: unknown,
): LocalHealthTuningSnapshot[] {
  if (!Array.isArray(raw)) return [];
  const seenIds = new Map<string, number>();
  const result: LocalHealthTuningSnapshot[] = [];

  for (let i = 0; i < raw.length; i += 1) {
    const entry = raw[i];
    if (!isPlainObject(entry)) continue;
    const explicitId = asTrimmedString(entry.snapshot_id);
    const baseId = explicitId ?? `snapshot-anon-${i}`;
    const count = seenIds.get(baseId) ?? 0;
    seenIds.set(baseId, count + 1);
    const snapshotId = count === 0 ? baseId : `${baseId}#${count}`;
    const status: LocalHealthSnapshotStatus =
      typeof entry.status === "string" &&
      VALID_SNAPSHOT_STATUSES.has(entry.status as LocalHealthSnapshotStatus)
        ? (entry.status as LocalHealthSnapshotStatus)
        : "applied";
    const executionMode =
      entry.execution_mode === "auto_safe" ? "auto_safe" : "user_confirmed";
    const findingIds = Array.isArray(entry.finding_ids)
      ? entry.finding_ids.filter(
          (id): id is string => typeof id === "string" && id.trim().length > 0,
        )
      : [];
    const appliedAtMs = asOptionalFiniteNumber(entry.applied_at_ms);
    const rolledBackAtMs = asOptionalFiniteNumber(entry.rolled_back_at_ms);

    result.push({
      ...(entry.applied_at_ms === null
        ? { applied_at_ms: null }
        : appliedAtMs !== undefined
          ? { applied_at_ms: appliedAtMs }
          : {}),
      can_rollback: explicitId !== undefined && entry.can_rollback === true,
      computer_id: asString(entry.computer_id),
      created_at_ms: asFiniteNumber(entry.created_at_ms),
      ...(typeof entry.error_detail === "string" || entry.error_detail === null
        ? { error_detail: entry.error_detail }
        : {}),
      execution_mode: executionMode,
      finding_ids: findingIds,
      idempotency_key: asString(entry.idempotency_key),
      param_diffs: normalizeLocalHealthParamDiffs(entry.param_diffs),
      report_id: asString(entry.report_id),
      ...(typeof entry.rollback_reason === "string" ||
      entry.rollback_reason === null
        ? { rollback_reason: entry.rollback_reason }
        : {}),
      ...(entry.rolled_back_at_ms === null
        ? { rolled_back_at_ms: null }
        : rolledBackAtMs !== undefined
          ? { rolled_back_at_ms: rolledBackAtMs }
          : {}),
      snapshot_id: snapshotId,
      status,
    });
  }
  return result;
}

function normalizeRecentReportSummaries(
  raw: unknown,
): LocalHealthReportSummary[] {
  if (!Array.isArray(raw)) return [];
  const result: LocalHealthReportSummary[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const entry = raw[i];
    if (!isPlainObject(entry)) continue;
    const severity =
      entry.severity === "critical" ||
      entry.severity === "advisory" ||
      entry.severity === "healthy"
        ? entry.severity
        : "healthy";
    const status =
      entry.status === "ready" ||
      entry.status === "viewed" ||
      entry.status === "snoozed" ||
      entry.status === "dismissed" ||
      entry.status === "superseded"
        ? entry.status
        : "ready";
    const triggerMode =
      entry.trigger_mode === "manual" ||
      entry.trigger_mode === "periodic" ||
      entry.trigger_mode === "critical_event"
        ? entry.trigger_mode
        : "periodic";
    result.push({
      created_at_ms: asFiniteNumber(entry.created_at_ms),
      finding_count: Math.max(0, asFiniteNumber(entry.finding_count)),
      health_score: asFiniteNumber(entry.health_score, 100),
      low_sample_warning: entry.low_sample_warning === true,
      primary_bottleneck_code: asString(entry.primary_bottleneck_code),
      report_id: asTrimmedString(entry.report_id) ?? `rep-anon-${i}`,
      sample_turns: Math.max(0, asFiniteNumber(entry.sample_turns)),
      severity,
      status,
      trigger_mode: triggerMode,
    });
  }
  return result;
}

function normalizeSamplingProgress(raw: unknown): LocalHealthSamplingProgress {
  const obj = isPlainObject(raw) ? raw : {};
  return {
    active_hours: Math.max(0, asFiniteNumber(obj.active_hours, 0)),
    min_active_hours: Math.max(1, asFiniteNumber(obj.min_active_hours, 24)),
    min_sample_turns: Math.max(1, asFiniteNumber(obj.min_sample_turns, 20)),
    ready: obj.ready === true,
    valid_turns: Math.max(0, asFiniteNumber(obj.valid_turns, 0)),
    window_days: Math.max(1, asFiniteNumber(obj.window_days, 7)),
  };
}

function normalizePolicy(raw: unknown): LocalHealthPolicy {
  const obj = isPlainObject(raw) ? raw : {};
  const mode =
    obj.mode === "auto_safe" || obj.mode === "disabled"
      ? obj.mode
      : "recommend_only";
  const maxAutoRiskLevel =
    obj.max_auto_risk_level === "medium" ? "medium" : "low";
  return {
    auto_rollback_enabled: obj.auto_rollback_enabled !== false,
    max_auto_risk_level: maxAutoRiskLevel,
    min_sample_turns: Math.max(1, asFiniteNumber(obj.min_sample_turns, 20)),
    mode,
    periodic_interval_hours: Math.max(
      1,
      asFiniteNumber(obj.periodic_interval_hours, 168),
    ),
    updated_at_ms: asFiniteNumber(obj.updated_at_ms),
    verification_hours: Math.max(1, asFiniteNumber(obj.verification_hours, 48)),
  };
}

export function normalizeLocalHealthOverview(
  raw: unknown,
): LocalHealthOverviewResponse | null {
  if (!isPlainObject(raw)) return null;
  return {
    active_verification: normalizeLocalHealthVerification(
      raw.active_verification,
    ),
    computer_id: asString(raw.computer_id),
    current_metrics: isPlainObject(raw.current_metrics)
      ? normalizeWindowMetrics(raw.current_metrics)
      : (null as unknown as LocalHealthWindowMetrics),
    daemon_config_gen: asFiniteNumber(raw.daemon_config_gen),
    engine_kind: normalizeEngineKind(raw.engine_kind),
    health_score: asFiniteNumber(raw.health_score, 100),
    latest_report: normalizeLocalHealthReport(raw.latest_report),
    online: raw.online === true,
    policy: isPlainObject(raw.policy)
      ? normalizePolicy(raw.policy)
      : (null as unknown as LocalHealthPolicy),
    recent_reports: normalizeRecentReportSummaries(raw.recent_reports),
    sampling_progress: isPlainObject(raw.sampling_progress)
      ? normalizeSamplingProgress(raw.sampling_progress)
      : (null as unknown as LocalHealthSamplingProgress),
    snapshots: normalizeLocalHealthSnapshots(raw.snapshots),
    status: normalizeHealthStatus(raw.status),
    supported: raw.supported === true,
    viewer_is_owner: raw.viewer_is_owner === true,
    writable: raw.writable === true,
  };
}

export function normalizeTenantLocalHealthSummary(
  raw: unknown,
): TenantLocalHealthSummaryResponse | null {
  if (!isPlainObject(raw)) return null;
  const computers: LocalHealthComputerSummary[] = [];
  if (Array.isArray(raw.computers)) {
    for (const item of raw.computers) {
      if (!isPlainObject(item)) continue;
      const computerId = asTrimmedString(item.computer_id);
      if (!computerId) continue;
      const snoozed = asOptionalFiniteNumber(item.snoozed_until_ms);
      const topRuleId = asTrimmedString(item.top_rule_id) as
        | LocalHealthRuleId
        | undefined;
      const verdict =
        typeof item.verification_verdict === "string" &&
        VALID_VERDICTS.has(
          item.verification_verdict as LocalHealthVerificationVerdict,
        )
          ? (item.verification_verdict as LocalHealthVerificationVerdict)
          : null;
      computers.push({
        actionable_finding_count: Math.max(
          0,
          asFiniteNumber(item.actionable_finding_count, 0),
        ),
        active_report_fingerprint:
          typeof item.active_report_fingerprint === "string"
            ? item.active_report_fingerprint
            : null,
        active_report_id:
          typeof item.active_report_id === "string"
            ? item.active_report_id
            : null,
        computer_id: computerId,
        computer_name: asString(item.computer_name, computerId),
        engine_kind: normalizeEngineKind(item.engine_kind),
        health_score: asFiniteNumber(item.health_score, 100),
        min_sample_turns: Math.max(
          1,
          asFiniteNumber(item.min_sample_turns, 20),
        ),
        online: item.online === true,
        rollback_recommended: item.rollback_recommended === true,
        sample_turns: Math.max(0, asFiniteNumber(item.sample_turns, 0)),
        snoozed_until_ms: snoozed ?? null,
        status: normalizeHealthStatus(item.status),
        supported: item.supported === true,
        top_bottleneck_code:
          typeof item.top_bottleneck_code === "string"
            ? item.top_bottleneck_code
            : null,
        top_rule_id: topRuleId ?? null,
        updated_at_ms: asFiniteNumber(item.updated_at_ms),
        verification_verdict: verdict,
        viewer_is_owner: item.viewer_is_owner === true,
        writable: item.writable === true,
      });
    }
  }
  const highestSeverity =
    raw.highest_severity === "regressed" ||
    raw.highest_severity === "critical" ||
    raw.highest_severity === "advisory" ||
    raw.highest_severity === "healthy"
      ? raw.highest_severity
      : "none";
  return {
    actionable_count: Math.max(0, asFiniteNumber(raw.actionable_count, 0)),
    computers,
    highest_severity: highestSeverity,
    regressed_count: Math.max(0, asFiniteNumber(raw.regressed_count, 0)),
  };
}
