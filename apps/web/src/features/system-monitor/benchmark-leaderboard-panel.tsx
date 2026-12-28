import {
  Cancel01Icon,
  PlayIcon,
  Upload01Icon,
} from "@hugeicons/core-free-icons";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { FormFeedback } from "@/components/ui/form-feedback";
import { Icon } from "@/components/ui/icon";
import { Select, SelectItem } from "@/components/ui/select";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import { useTranslation } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import {
  asNonEmptyString,
  asRecord,
  asString,
  finiteNumber,
  formatInteger,
  formatMs,
  formatPercent,
  formatRate,
} from "./system-monitor-format";
import { systemMonitorMessages as m } from "./system-monitor.messages";
import {
  benchmarkLeaderboardQueryOptions,
  benchmarkRecommendationsQueryOptions,
  cancelLocalBenchmarkRun,
  localBenchmarkRunQueryKey,
  localBenchmarkRunQueryOptions,
  startLocalBenchmarkRun,
  submitLocalBenchmarkResult,
  type BenchmarkAxis,
  type BenchmarkHardwareClass,
  type LocalBenchmarkReport,
  type LocalBenchmarkRunStatus,
  type SystemTelemetryHardware,
  type SystemTelemetryInference,
} from "./system-monitor-queries";

function inferHardwareClass(
  hardware: SystemTelemetryHardware | null | undefined,
): BenchmarkHardwareClass {
  const combined =
    `${asString(hardware?.chip_name)} ${asString(hardware?.gpu_name)}`.toLowerCase();
  if (
    combined.includes("apple m") ||
    (hardware?.platform === "darwin" && hardware?.architecture === "uma")
  ) {
    return "apple_silicon_uma";
  }
  if (
    combined.includes("nvidia") ||
    combined.includes("rtx") ||
    combined.includes("geforce")
  ) {
    return "nvidia_discrete";
  }
  if (combined.includes("amd") || combined.includes("radeon")) {
    return "amd_discrete";
  }
  return "cpu_only";
}

function roundedGb(bytes: number | null | undefined): number {
  if (!bytes || !Number.isFinite(bytes) || bytes <= 0) return 0;
  return Math.max(1, Math.round(bytes / (1024 * 1024 * 1024)));
}

export interface BenchmarkLeaderboardPanelProps {
  readonly client: TeamHubClient;
  readonly tenantId: string;
  readonly computerId: string;
  readonly hardware: SystemTelemetryHardware | null | undefined;
  readonly inference: SystemTelemetryInference | null | undefined;
}

/**
 * 4-Axis Local Benchmark Runner, Visual Scorecard, Peer Hardware Recommendations,
 * and Silicon Hardware Leaderboard inside Settings > System (MagpieCockpit).
 */
export function BenchmarkLeaderboardPanel({
  client,
  computerId,
  hardware,
  inference,
  tenantId,
}: BenchmarkLeaderboardPanelProps) {
  const { language, t } = useTranslation();
  const queryClient = useQueryClient();

  const rawLoadedModels = inference?.loaded_models;
  const loadedModels = useMemo(
    () =>
      Array.isArray(rawLoadedModels)
        ? rawLoadedModels.filter(
            (model): model is NonNullable<typeof model> =>
              asRecord(model) !== null &&
              typeof model.id === "string" &&
              model.id.length > 0,
          )
        : [],
    [rawLoadedModels],
  );
  const [selectedModelId, setSelectedModelId] = useState<string>("");
  const [optInSubmit, setOptInSubmit] = useState<boolean>(true);
  const [leaderboardAxis, setLeaderboardAxis] =
    useState<BenchmarkAxis>("speed");
  const [hardwareFilter, setHardwareFilter] = useState<
    BenchmarkHardwareClass | "all"
  >("all");
  const [actionError, setActionError] = useState<string | null>(null);
  const [submittedOverall, setSubmittedOverall] = useState<number | null>(null);
  const startInFlightRef = useRef(false);
  const cancelInFlightRef = useRef(false);
  const submitInFlightRef = useRef(false);

  const effectiveModelId = useMemo(() => {
    if (
      selectedModelId &&
      loadedModels.some((model) => model.id === selectedModelId)
    ) {
      return selectedModelId;
    }
    return loadedModels[0]?.id ?? "";
  }, [loadedModels, selectedModelId]);

  const canControl = Boolean(tenantId && computerId);
  const runQuery = useQuery(
    localBenchmarkRunQueryOptions(client, tenantId, computerId),
  );

  const runStatus: LocalBenchmarkRunStatus | null = runQuery.data ?? null;
  const report: LocalBenchmarkReport | null = runStatus?.report ?? null;
  const reportSpeed = report?.speed ?? null;
  const reportEfficiency = report?.efficiency ?? null;
  const reportEndurance = report?.endurance ?? null;
  const reportAgentProbe = report?.agent_probe ?? null;
  const isRunning = runStatus?.state === "running";
  const isUnsupported = runStatus?.supported === false;
  const memoryCritical = hardware?.memory?.memory_pressure === "critical";

  const hostHardwareClass = inferHardwareClass(hardware);
  const hostMemoryGb = roundedGb(
    finiteNumber(hardware?.memory?.system_ram_total_bytes) ||
      finiteNumber(hardware?.memory?.total_bytes),
  );
  const hostGpuModel =
    asNonEmptyString(hardware?.gpu_name) ??
    asNonEmptyString(hardware?.chip_name) ??
    "";

  const leaderboardQuery = useQuery(
    benchmarkLeaderboardQueryOptions(client, {
      axis: leaderboardAxis,
      hardwareClass: hardwareFilter === "all" ? undefined : hardwareFilter,
      limit: 8,
    }),
  );

  const recommendationsQuery = useQuery(
    benchmarkRecommendationsQueryOptions(client, {
      gpuModel: hostGpuModel,
      memoryGb: hostMemoryGb,
      hardwareClass: hostHardwareClass,
      modelId: report?.model_id || effectiveModelId || undefined,
      decodeTokS: reportSpeed?.decode_tok_s ?? undefined,
      toksPerWatt: reportEfficiency?.tok_s_per_watt ?? undefined,
      stabilityScore: reportEndurance?.stability_score ?? undefined,
      agentCompositeScore: reportAgentProbe?.composite_score ?? undefined,
    }),
  );

  const startMutation = useMutation({
    mutationFn: async () => {
      if (!client || !tenantId || !computerId || !effectiveModelId) {
        throw new Error("No loaded model selected.");
      }
      return startLocalBenchmarkRun(client, tenantId, computerId, {
        model_id: effectiveModelId,
        opt_in_submission: optInSubmit,
      });
    },
    onError: (err) => {
      setActionError(
        err instanceof TeamHubError ? err.message : String(err.message || err),
      );
    },
    onSuccess: (next) => {
      setActionError(null);
      setSubmittedOverall(null);
      if (tenantId && computerId) {
        queryClient.setQueryData(
          localBenchmarkRunQueryKey(tenantId, computerId),
          next,
        );
      }
    },
    onSettled: () => {
      startInFlightRef.current = false;
    },
  });

  const cancelMutation = useMutation({
    mutationFn: async () => {
      if (!client || !tenantId || !computerId) {
        throw new Error("Benchmark control unavailable.");
      }
      return cancelLocalBenchmarkRun(
        client,
        tenantId,
        computerId,
        runStatus?.run_id ?? undefined,
      );
    },
    onError: (err) => {
      setActionError(
        err instanceof TeamHubError ? err.message : String(err.message || err),
      );
    },
    onSuccess: (next) => {
      setActionError(null);
      if (tenantId && computerId) {
        queryClient.setQueryData(
          localBenchmarkRunQueryKey(tenantId, computerId),
          next,
        );
      }
    },
    onSettled: () => {
      cancelInFlightRef.current = false;
    },
  });

  const submitMutation = useMutation({
    mutationFn: async () => {
      if (!client || !runStatus?.submission_payload) {
        throw new Error("No anonymized submission payload ready.");
      }
      return submitLocalBenchmarkResult(client, runStatus.submission_payload);
    },
    onError: (err) => {
      setActionError(
        err instanceof TeamHubError ? err.message : String(err.message || err),
      );
    },
    onSuccess: (res) => {
      setActionError(null);
      setSubmittedOverall(res?.percentiles?.overall ?? null);
      void queryClient.invalidateQueries({
        queryKey: ["teamhub", "local-benchmarks"],
      });
    },
    onSettled: () => {
      submitInFlightRef.current = false;
    },
  });

  function handleStartRun() {
    if (!canStart || startMutation.isPending || startInFlightRef.current) {
      return;
    }
    startInFlightRef.current = true;
    try {
      startMutation.mutate();
    } catch (err) {
      startInFlightRef.current = false;
      throw err;
    }
  }

  function handleCancelRun() {
    if (cancelMutation.isPending || cancelInFlightRef.current) {
      return;
    }
    cancelInFlightRef.current = true;
    try {
      cancelMutation.mutate();
    } catch (err) {
      cancelInFlightRef.current = false;
      throw err;
    }
  }

  function handleSubmitResult() {
    if (submitMutation.isPending || submitInFlightRef.current) {
      return;
    }
    submitInFlightRef.current = true;
    try {
      submitMutation.mutate();
    } catch (err) {
      submitInFlightRef.current = false;
      throw err;
    }
  }

  function badgeLabel(badge: string): string {
    switch (badge) {
      case "bandwidth_maximizer":
        return t(m.benchmarkBadgeBandwidthMaximizer);
      case "efficiency_king":
        return t(m.benchmarkBadgeEfficiencyKing);
      case "thermal_ironman":
        return t(m.benchmarkBadgeThermalIronman);
      case "tool_precision_ace":
        return t(m.benchmarkBadgeToolPrecisionAce);
      default: {
        const normalized = typeof badge === "string" ? badge.trim() : "";
        return normalized ? normalized.replace(/_/g, " ") : "";
      }
    }
  }

  function phaseLabel(phase: LocalBenchmarkRunStatus["phase"]): string {
    switch (phase) {
      case "starting":
        return t(m.benchmarkPhaseStarting);
      case "speed":
        return t(m.benchmarkPhaseSpeed);
      case "endurance":
        return t(m.benchmarkPhaseEndurance);
      case "efficiency":
        return t(m.benchmarkPhaseEfficiency);
      case "agent_probe":
        return t(m.benchmarkPhaseAgentProbe);
      case "completed":
        return t(m.benchmarkPhaseCompleted);
      case "cancelled":
        return t(m.benchmarkPhaseCancelled);
      case "failed":
        return t(m.benchmarkPhaseFailed);
      default:
        return t(m.benchmarkPhaseIdle);
    }
  }

  function formatAxisScore(
    axis: BenchmarkAxis,
    score: number | null | undefined,
  ): string {
    if (score == null || !Number.isFinite(score)) {
      return t(m.unavailableValue);
    }
    switch (axis) {
      case "speed":
        return `${formatRate(score, language)} ${t(m.tokPerSec)}`;
      case "efficiency":
        return `${score.toFixed(2)} tok/s/W`;
      case "endurance":
      case "agent":
        return formatPercent(score, language);
      default:
        return formatRate(score, language);
    }
  }

  const axisTabs: readonly {
    readonly id: BenchmarkAxis;
    readonly label: string;
  }[] = [
    { id: "speed", label: t(m.benchmarkAxisSpeed) },
    { id: "efficiency", label: t(m.benchmarkAxisEfficiency) },
    { id: "endurance", label: t(m.benchmarkAxisEndurance) },
    { id: "agent", label: t(m.benchmarkAxisAgent) },
  ];

  const hwFilters: readonly {
    readonly id: BenchmarkHardwareClass | "all";
    readonly label: string;
  }[] = [
    { id: "all", label: t(m.benchmarkLeaderboardFilterAll) },
    { id: "apple_silicon_uma", label: t(m.benchmarkLeaderboardFilterApple) },
    { id: "nvidia_discrete", label: t(m.benchmarkLeaderboardFilterNvidia) },
    { id: "amd_discrete", label: t(m.benchmarkLeaderboardFilterAmd) },
    { id: "cpu_only", label: t(m.benchmarkLeaderboardFilterCpu) },
  ];

  const canStart =
    canControl &&
    !isUnsupported &&
    !isRunning &&
    !memoryCritical &&
    Boolean(effectiveModelId);

  const rec = recommendationsQuery.data;
  const leaderboard = leaderboardQuery.data;
  const leaderboardEntries = Array.isArray(leaderboard?.entries)
    ? leaderboard.entries.filter((entry): entry is NonNullable<typeof entry> =>
        Boolean(entry && entry.submission),
      )
    : [];
  const reportBadges = (Array.isArray(report?.badges) ? report.badges : [])
    .map((badge) => ({
      badge: typeof badge === "string" ? badge : "",
      label: badgeLabel(badge),
    }))
    .filter((item) => item.label.length > 0);
  const progressPct =
    typeof runStatus?.progress_pct === "number" &&
    Number.isFinite(runStatus.progress_pct)
      ? runStatus.progress_pct
      : 0;
  const stabilityBarPct =
    typeof reportEndurance?.stability_score === "number" &&
    Number.isFinite(reportEndurance.stability_score)
      ? Math.min(100, Math.max(4, reportEndurance.stability_score))
      : 0;
  const agentBarPct =
    typeof reportAgentProbe?.composite_score === "number" &&
    Number.isFinite(reportAgentProbe.composite_score)
      ? Math.min(100, Math.max(4, reportAgentProbe.composite_score))
      : 0;

  return (
    <section
      aria-label={t(m.benchmarkRegion)}
      className="min-w-0 overflow-hidden rounded-xl border border-border bg-card p-4 shadow-2xs"
      data-benchmark-panel=""
    >
      {/* Header & Single-Flight Trigger Controls */}
      <div className="flex flex-col gap-3 lg:flex-row lg:items-start lg:justify-between">
        <div className="min-w-0">
          <h2 className="text-sm font-medium text-foreground">
            {t(m.benchmarkTitle)}
          </h2>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {t(m.benchmarkSubtitle)}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {loadedModels.length > 0 ? (
            <Select
              aria-label={t(m.benchmarkModelLabel)}
              className="max-w-full min-w-0 sm:min-w-[160px]"
              disabled={isRunning}
              onValueChange={setSelectedModelId}
              value={effectiveModelId}
              variant="pill"
            >
              {loadedModels.map((model) => {
                const modelName = asNonEmptyString(model.name) ?? model.id;
                const modelMeta =
                  asNonEmptyString(model.quant) ??
                  asNonEmptyString(model.engine) ??
                  "";
                return (
                  <SelectItem key={model.id} value={model.id}>
                    {modelName} ({modelMeta})
                  </SelectItem>
                );
              })}
            </Select>
          ) : null}

          {isRunning ? (
            <Button
              loading={cancelMutation.isPending}
              onClick={handleCancelRun}
              size="compact"
              tone="secondary"
            >
              <Icon icon={Cancel01Icon} size={13} />
              {t(m.benchmarkCancelAction)}
            </Button>
          ) : (
            <Button
              disabled={!canStart}
              loading={startMutation.isPending}
              onClick={handleStartRun}
              size="compact"
              tone="primary"
            >
              <Icon icon={PlayIcon} size={13} />
              {t(m.benchmarkRunAction)}
            </Button>
          )}
        </div>
      </div>

      {/* Safety / Opt-In / Error Notices */}
      <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 text-xs">
        <label className="inline-flex min-w-0 items-center gap-1.5 text-muted-foreground">
          <input
            checked={optInSubmit}
            className="size-3.5 shrink-0 rounded border-border accent-foreground"
            disabled={isRunning}
            onChange={(e) => setOptInSubmit(e.target.checked)}
            type="checkbox"
          />
          <span className="[overflow-wrap:anywhere]">
            {t(m.benchmarkOptInLabel)}
          </span>
        </label>

        {isUnsupported ? (
          <span className="text-muted-foreground">
            {t(m.benchmarkUnsupported)}
          </span>
        ) : memoryCritical ? (
          <span className="text-app-warning">
            {t(m.benchmarkCriticalMemoryGuard)}
          </span>
        ) : loadedModels.length === 0 ? (
          <span className="text-muted-foreground">
            {t(m.benchmarkNoLoadedModel)}
          </span>
        ) : null}
      </div>

      {actionError ? (
        <div className="mt-2.5">
          <FormFeedback tone="danger">{actionError}</FormFeedback>
        </div>
      ) : null}

      {runStatus?.state === "failed" &&
      asNonEmptyString(runStatus.error_message) ? (
        <div className="mt-2.5">
          <FormFeedback tone="danger">
            {asString(runStatus.error_message)}
          </FormFeedback>
        </div>
      ) : null}

      {/* Live Single-Flight Progress Strip */}
      {isRunning && runStatus ? (
        <div
          className="mt-3 rounded-lg border border-border bg-muted/35 p-3"
          data-benchmark-progress=""
        >
          <div className="flex items-center justify-between gap-2 text-xs tabular-nums">
            <span className="font-medium text-foreground">
              {phaseLabel(runStatus.phase)}
            </span>
            <span className="font-mono text-muted-foreground">
              {progressPct}%
            </span>
          </div>
          <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-muted">
            <div
              className="h-full rounded-full transition-[width] duration-300 motion-reduce:transition-none"
              style={{
                backgroundColor: "var(--telemetry-weights)",
                width: `${Math.max(4, Math.min(100, progressPct))}%`,
              }}
            />
          </div>
        </div>
      ) : null}

      {/* 4-Axis Visual Scorecard */}
      {report ? (
        <div className="mt-4 min-w-0 space-y-3" data-benchmark-scorecard="">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
            {/* Axis 1: Speed */}
            <div className="min-w-0 rounded-lg border border-border/80 bg-muted/25 p-3">
              <div className="text-[11px] font-medium text-muted-foreground">
                {t(m.benchmarkAxisSpeed)}
              </div>
              <div className="mt-1 flex items-baseline gap-1 tabular-nums">
                <span className="text-lg font-semibold text-foreground">
                  {formatRate(reportSpeed?.decode_tok_s, language)}
                </span>
                <span className="text-xs text-muted-foreground">
                  {t(m.tokPerSec)}
                </span>
              </div>
              <div className="mt-1 space-y-0.5 text-[11px] tabular-nums text-muted-foreground">
                <div>
                  {t(m.benchmarkPrefillLabel, {
                    val: formatRate(reportSpeed?.prefill_tok_s, language),
                  })}
                </div>
                <div>
                  {t(m.benchmarkTtftLabel, {
                    val: formatMs(reportSpeed?.ttft_ms, language),
                  })}
                </div>
                {reportSpeed?.bandwidth_efficiency_pct != null &&
                Number.isFinite(reportSpeed.bandwidth_efficiency_pct) ? (
                  <div>
                    {t(m.benchmarkBwEffLabel, {
                      pct: formatInteger(
                        reportSpeed.bandwidth_efficiency_pct,
                        language,
                      ),
                    })}
                  </div>
                ) : null}
              </div>
              {reportSpeed?.bandwidth_efficiency_pct != null &&
              Number.isFinite(reportSpeed.bandwidth_efficiency_pct) ? (
                <div className="mt-2 h-1 w-full overflow-hidden rounded-full bg-muted">
                  <div
                    className="h-full rounded-full"
                    style={{
                      backgroundColor: "var(--telemetry-weights)",
                      width: `${Math.min(100, Math.max(4, reportSpeed.bandwidth_efficiency_pct))}%`,
                    }}
                  />
                </div>
              ) : null}
            </div>

            {/* Axis 2: Efficiency */}
            <div className="min-w-0 rounded-lg border border-border/80 bg-muted/25 p-3">
              <div className="text-[11px] font-medium text-muted-foreground">
                {t(m.benchmarkAxisEfficiency)}
              </div>
              <div className="mt-1 flex items-baseline gap-1 tabular-nums">
                <span className="text-lg font-semibold text-foreground">
                  {reportEfficiency?.tok_s_per_watt != null &&
                  Number.isFinite(reportEfficiency.tok_s_per_watt)
                    ? reportEfficiency.tok_s_per_watt.toFixed(2)
                    : t(m.unavailableValue)}
                </span>
                {reportEfficiency?.tok_s_per_watt != null &&
                Number.isFinite(reportEfficiency.tok_s_per_watt) ? (
                  <span className="text-xs text-muted-foreground">tok/s/W</span>
                ) : null}
              </div>
              <div className="mt-1 text-[11px] tabular-nums text-muted-foreground">
                {reportEfficiency?.average_power_w != null &&
                Number.isFinite(reportEfficiency.average_power_w)
                  ? t(m.benchmarkAvgPowerLabel, {
                      power: reportEfficiency.average_power_w.toFixed(1),
                    })
                  : t(m.benchmarkPowerUnavailable)}
              </div>
            </div>

            {/* Axis 3: Endurance */}
            <div className="min-w-0 rounded-lg border border-border/80 bg-muted/25 p-3">
              <div className="text-[11px] font-medium text-muted-foreground">
                {t(m.benchmarkAxisEndurance)}
              </div>
              <div className="mt-1 flex items-baseline gap-1.5 tabular-nums">
                <span className="text-lg font-semibold text-foreground">
                  {formatPercent(reportEndurance?.stability_score, language)}
                </span>
                {reportEndurance?.thermal_throttled ? (
                  <span className="town-badge town-badge-warning">
                    {t(m.thermalThrottled)}
                  </span>
                ) : null}
              </div>
              <div className="mt-1 space-y-0.5 text-[11px] tabular-nums text-muted-foreground">
                <div>
                  {t(m.benchmarkRetentionLabel, {
                    pct: formatInteger(
                      reportEndurance?.throughput_retention_pct,
                      language,
                    ),
                  })}
                </div>
                {reportEndurance?.peak_temp_c != null &&
                Number.isFinite(reportEndurance.peak_temp_c) ? (
                  <div>
                    {t(m.benchmarkPeakTempLabel, {
                      temp: reportEndurance.peak_temp_c.toFixed(0),
                    })}
                  </div>
                ) : null}
              </div>
              <div className="mt-2 h-1 w-full overflow-hidden rounded-full bg-muted">
                <div
                  className="h-full rounded-full"
                  style={{
                    backgroundColor: reportEndurance?.thermal_throttled
                      ? "var(--telemetry-warn)"
                      : "var(--telemetry-ok)",
                    width: `${stabilityBarPct}%`,
                  }}
                />
              </div>
            </div>

            {/* Axis 4: Agent Probe */}
            <div className="min-w-0 rounded-lg border border-border/80 bg-muted/25 p-3">
              <div className="text-[11px] font-medium text-muted-foreground">
                {t(m.benchmarkAxisAgent)}
              </div>
              <div className="mt-1 flex items-baseline gap-1 tabular-nums">
                <span className="text-lg font-semibold text-foreground">
                  {formatPercent(reportAgentProbe?.composite_score, language)}
                </span>
              </div>
              <div className="mt-1 flex flex-wrap gap-x-2 gap-y-0.5 text-[11px] tabular-nums text-muted-foreground">
                <span>
                  {t(m.benchmarkSchemaLabel, {
                    pct: formatInteger(
                      reportAgentProbe?.json_schema_compliance_pct,
                      language,
                    ),
                  })}
                </span>
                <span>
                  {t(m.benchmarkToolLabel, {
                    pct: formatInteger(
                      reportAgentProbe?.tool_call_fidelity_pct,
                      language,
                    ),
                  })}
                </span>
                <span>
                  {t(m.benchmarkLongCtxLabel, {
                    pct: formatInteger(
                      reportAgentProbe?.long_context_accuracy_pct,
                      language,
                    ),
                  })}
                </span>
              </div>
              <div className="mt-2 h-1 w-full overflow-hidden rounded-full bg-muted">
                <div
                  className="h-full rounded-full"
                  style={{
                    backgroundColor: "var(--telemetry-kv)",
                    width: `${agentBarPct}%`,
                  }}
                />
              </div>
            </div>
          </div>

          {/* Badges + Opt-in Submit Action */}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1.5">
              {reportBadges.map(({ badge, label }, badgeIdx) => (
                <span
                  className="town-badge town-badge-success"
                  data-benchmark-badge={badge}
                  key={`${badge}-${badgeIdx}`}
                >
                  {label}
                </span>
              ))}
            </div>

            {runStatus?.submission_payload ? (
              submittedOverall != null ? (
                <span className="town-badge town-badge-success tabular-nums">
                  {t(m.benchmarkSubmitSuccess, {
                    overall: formatInteger(submittedOverall, language),
                  })}
                </span>
              ) : (
                <Button
                  data-voice-risk="confirm"
                  loading={submitMutation.isPending}
                  onClick={handleSubmitResult}
                  size="compact"
                  tone="secondary"
                >
                  <Icon icon={Upload01Icon} size={13} />
                  {t(m.benchmarkSubmitAction)}
                </Button>
              )
            ) : null}
          </div>
        </div>
      ) : null}

      {/* Peer Hardware Recommendation Strip */}
      {(() => {
        const recSampleCount = finiteNumber(rec?.sample_count) ?? 0;
        const recBestQuant = asNonEmptyString(rec?.best_quant);
        const recEngine = asNonEmptyString(rec?.recommended_engine);
        const recSlots = finiteNumber(rec?.recommended_slots) ?? 0;
        const recContextWindow =
          finiteNumber(rec?.recommended_context_window) ?? 0;
        const recKvQuant = asNonEmptyString(rec?.recommended_kv_quant);
        const hasSampledRec = Boolean(rec && recSampleCount > 0);
        const isHeuristicRec = Boolean(
          rec &&
          !hasSampledRec &&
          rec.match_scope === "fallback_heuristic" &&
          (recBestQuant || recEngine || recSlots > 0),
        );
        const showRecommendation = hasSampledRec || isHeuristicRec;
        return (
          <div
            className="mt-4 min-w-0 rounded-lg border border-border/70 bg-muted/20 p-3"
            data-benchmark-recommendations=""
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-xs font-medium text-foreground">
                {t(m.benchmarkRecTitle)}
              </h3>
              {hasSampledRec && rec ? (
                <span className="text-[11px] tabular-nums text-muted-foreground [overflow-wrap:anywhere]">
                  {t(m.benchmarkRecSamples, { count: recSampleCount })}{" "}
                  {"\u00b7"}{" "}
                  {t(m.benchmarkRecMedianP90, {
                    median: formatRate(rec.median_decode_tok_s, language),
                    p90: formatRate(rec.p90_decode_tok_s, language),
                  })}
                </span>
              ) : isHeuristicRec ? (
                <span
                  className="text-[11px] text-muted-foreground [overflow-wrap:anywhere]"
                  data-benchmark-rec-heuristic=""
                >
                  {t(m.benchmarkRecHeuristicBadge)}
                </span>
              ) : null}
            </div>
            {showRecommendation && rec ? (
              <div className="mt-2 grid grid-cols-2 gap-2 text-xs tabular-nums sm:grid-cols-5">
                <div className="min-w-0">
                  <div className="text-[10px] text-muted-foreground">
                    {t(m.benchmarkRecBestQuant)}
                  </div>
                  <div className="font-mono font-medium text-foreground [overflow-wrap:anywhere]">
                    {recBestQuant ?? t(m.unavailableValue)}
                  </div>
                </div>
                <div className="min-w-0">
                  <div className="text-[10px] text-muted-foreground">
                    {t(m.benchmarkRecEngine)}
                  </div>
                  <div className="font-mono font-medium text-foreground [overflow-wrap:anywhere]">
                    {recEngine ?? t(m.unavailableValue)}
                  </div>
                </div>
                <div className="min-w-0">
                  <div className="text-[10px] text-muted-foreground">
                    {t(m.benchmarkRecSlots)}
                  </div>
                  <div className="font-mono font-medium text-foreground">
                    {recSlots > 0 ? recSlots : t(m.unavailableValue)}
                  </div>
                </div>
                <div className="min-w-0">
                  <div className="text-[10px] text-muted-foreground">
                    {t(m.benchmarkRecContext)}
                  </div>
                  <div className="font-mono font-medium text-foreground">
                    {recContextWindow > 0
                      ? formatInteger(recContextWindow, language)
                      : t(m.unavailableValue)}
                  </div>
                </div>
                <div className="min-w-0">
                  <div className="text-[10px] text-muted-foreground">
                    {t(m.benchmarkRecKv)}
                  </div>
                  <div className="font-mono font-medium text-foreground [overflow-wrap:anywhere]">
                    {recKvQuant ?? t(m.unavailableValue)}
                  </div>
                </div>
              </div>
            ) : (
              <p className="mt-1 text-xs text-muted-foreground">
                {t(m.benchmarkRecEmpty)}
              </p>
            )}
          </div>
        );
      })()}

      {/* Hardware Leaderboard Table */}
      <div className="mt-4 min-w-0" data-benchmark-leaderboard="">
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
          <h3 className="text-xs font-medium text-foreground">
            {t(m.benchmarkLeaderboardTitle)}
          </h3>
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <div
              className="inline-flex max-w-full flex-wrap rounded-lg border border-border bg-muted/60 p-0.5 text-[11px]"
              role="group"
            >
              {axisTabs.map((tab) => (
                <button
                  aria-pressed={leaderboardAxis === tab.id}
                  className={cn(
                    "rounded-md px-2 py-0.5 font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none",
                    leaderboardAxis === tab.id
                      ? "bg-card text-foreground shadow-2xs"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                  data-leaderboard-axis={tab.id}
                  key={tab.id}
                  onClick={() => setLeaderboardAxis(tab.id)}
                  type="button"
                >
                  {tab.label}
                </button>
              ))}
            </div>

            <div className="flex flex-wrap items-center gap-1" role="group">
              {hwFilters.map((hw) => (
                <button
                  aria-pressed={hardwareFilter === hw.id}
                  className={cn(
                    "rounded-md border px-2 py-0.5 text-[11px] font-medium",
                    "transition-colors focus-visible:outline-none",
                    "focus-visible:ring-2 focus-visible:ring-ring",
                    "motion-reduce:transition-none",
                    hardwareFilter === hw.id
                      ? "border-border-hover bg-muted text-foreground"
                      : "border-transparent text-muted-foreground hover:bg-muted/50 hover:text-foreground",
                  )}
                  data-leaderboard-hw={hw.id}
                  key={hw.id}
                  onClick={() => setHardwareFilter(hw.id)}
                  type="button"
                >
                  {hw.label}
                </button>
              ))}
            </div>
          </div>
        </div>

        {leaderboardEntries.length > 0 ? (
          <div className="mt-2.5 max-w-full overflow-x-auto">
            <table className="w-full min-w-[520px] border-collapse text-left text-xs tabular-nums">
              <thead>
                <tr className="border-b border-border text-[11px] text-muted-foreground">
                  <th className="py-1.5 pr-2 font-medium">
                    {t(m.benchmarkColRank)}
                  </th>
                  <th className="py-1.5 pr-3 font-medium">
                    {t(m.benchmarkColHardware)}
                  </th>
                  <th className="py-1.5 pr-3 font-medium">
                    {t(m.benchmarkColModel)}
                  </th>
                  <th className="py-1.5 pr-3 text-right font-medium">
                    {t(m.benchmarkColScore)}
                  </th>
                  <th className="py-1.5 font-medium">
                    {t(m.benchmarkColBadges)}
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border/60">
                {leaderboardEntries.map((entry, idx) => {
                  const rowBadges = (
                    Array.isArray(entry.submission.badges)
                      ? entry.submission.badges
                      : []
                  )
                    .map((badge) => ({
                      badge: typeof badge === "string" ? badge : "",
                      label: badgeLabel(badge),
                    }))
                    .filter((item) => item.label.length > 0)
                    .slice(0, 2);
                  const entryId =
                    asNonEmptyString(entry.submission.id) ?? `entry-${idx}`;
                  const entryRank = finiteNumber(entry.rank) ?? idx + 1;
                  const entryGpu =
                    asNonEmptyString(entry.submission.gpu_model) ??
                    t(m.unavailableValue);
                  const entryMemGb =
                    finiteNumber(entry.submission.memory_total_gb) ?? 0;
                  const entryEngine =
                    asNonEmptyString(entry.submission.engine) ??
                    t(m.unavailableValue);
                  const entryModelId =
                    asNonEmptyString(entry.submission.model_id) ??
                    t(m.unavailableValue);
                  const entryQuant =
                    asNonEmptyString(entry.submission.quant) ??
                    t(m.unavailableValue);
                  const entrySlots = finiteNumber(entry.submission.slots) ?? 0;
                  return (
                    <tr key={entryId}>
                      <td className="py-2 pr-2 font-mono text-muted-foreground">
                        #{entryRank}
                      </td>
                      <td className="py-2 pr-3">
                        <div className="font-medium text-foreground">
                          {entryGpu}
                        </div>
                        <div className="text-[11px] text-muted-foreground">
                          {entryMemGb} GB {"\u00b7"} {entryEngine}
                        </div>
                      </td>
                      <td className="py-2 pr-3">
                        <div className="font-medium text-foreground">
                          {entryModelId}
                        </div>
                        <div className="font-mono text-[11px] text-muted-foreground">
                          {entryQuant} {"\u00b7"}{" "}
                          {t(m.benchmarkSlotsCount, {
                            count: entrySlots,
                          })}
                        </div>
                      </td>
                      <td className="py-2 pr-3 text-right font-mono font-medium text-foreground">
                        {formatAxisScore(leaderboardAxis, entry.axis_score)}
                      </td>
                      <td className="py-2">
                        <div className="flex flex-wrap gap-1">
                          {rowBadges.map(({ badge, label }, badgeIdx) => (
                            <span
                              className="town-badge town-badge-neutral"
                              key={`${badge}-${badgeIdx}`}
                            >
                              {label}
                            </span>
                          ))}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="mt-2.5 text-xs text-muted-foreground">
            {t(m.benchmarkLeaderboardEmpty)}
          </p>
        )}
      </div>
    </section>
  );
}
