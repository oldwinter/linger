import {
  AiChipIcon,
  Award01Icon,
  CheckmarkCircle02Icon,
  Copy01Icon,
  CpuIcon,
  DashboardSpeed01Icon,
  FlashIcon,
  RefreshIcon,
  Share01Icon,
  Shield01Icon,
  SparklesIcon,
  ThermometerIcon,
} from "@hugeicons/core-free-icons";
import { useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon, type IconSvgElement } from "@/components/ui/icon";
import {
  SegmentedTabs,
  type SegmentedTab,
} from "@/components/ui/segmented-tabs";
import { Select, SelectItem } from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import { StatusPill } from "@/components/ui/status-pill";
import { formatLocale, type Language, type Translate } from "@/i18n/language";
import { useTranslation } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { localArenaStrings as m } from "./local-arena.messages";
import type {
  BenchmarkAxis,
  BottleneckKind,
  CyberRigSummary,
  HardwareBadge,
  HardwareClass,
  LeaderboardEntry,
  LeaderboardResponse,
  PeerRecommendationResponse,
} from "./types";

export interface SiliconLeaderboardFilters {
  readonly axis: BenchmarkAxis;
  readonly hardwareClass: HardwareClass | "";
  readonly modelId: string;
  readonly quant: string;
}

export interface SiliconLeaderboardPanelProps {
  readonly filters: SiliconLeaderboardFilters;
  readonly onFiltersChange: (next: SiliconLeaderboardFilters) => void;
  readonly leaderboard?: LeaderboardResponse;
  readonly leaderboardLoading?: boolean;
  readonly leaderboardError?: string | null;
  readonly onRefresh?: () => void;
  readonly onPageChange?: (nextOffset: number) => void;
  readonly recommendation?: PeerRecommendationResponse;
  readonly recommendationLoading?: boolean;
  readonly onApplyConfig?: (recommendation: PeerRecommendationResponse) => void;
  readonly rigSummary?: CyberRigSummary | null;
  readonly availableModels?: readonly string[];
  readonly availableQuants?: readonly string[];
}

function formatNumber(value: number, language: Language, digits = 1): string {
  return new Intl.NumberFormat(formatLocale(language), {
    maximumFractionDigits: digits,
    minimumFractionDigits: digits,
  }).format(value);
}

function isHardwareClass(value: string): value is HardwareClass {
  return (
    value === "apple_silicon_uma" ||
    value === "nvidia_discrete" ||
    value === "amd_discrete" ||
    value === "cpu_only"
  );
}

function formatContextCompact(tokens: number): string {
  if (tokens >= 1024) {
    return `${String(Math.round(tokens / 1024))}K`;
  }
  return String(tokens);
}

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(100, Math.max(0, value));
}

function badgePresentation(
  badge: HardwareBadge,
  t: Translate,
): {
  readonly label: string;
  readonly icon: IconSvgElement;
  readonly tone: "info" | "success" | "warning" | "neutral";
} {
  switch (badge) {
    case "bandwidth_maximizer":
      return {
        icon: DashboardSpeed01Icon,
        label: t(m.badgeBandwidthMaximizer),
        tone: "info",
      };
    case "efficiency_king":
      return {
        icon: FlashIcon,
        label: t(m.badgeEfficiencyKing),
        tone: "success",
      };
    case "thermal_ironman":
      return {
        icon: ThermometerIcon,
        label: t(m.badgeThermalIronman),
        tone: "warning",
      };
    case "tool_precision_ace":
      return {
        icon: Shield01Icon,
        label: t(m.badgeToolPrecisionAce),
        tone: "success",
      };
  }
}

function bottleneckPresentation(
  kind: BottleneckKind,
  t: Translate,
): {
  readonly label: string;
  readonly tone: "danger" | "info" | "neutral" | "success" | "warning";
} {
  switch (kind) {
    case "memory_bw_bound":
      return { label: t(m.bottleneckMemoryBw), tone: "info" };
    case "thermal_throttled":
      return { label: t(m.bottleneckThermal), tone: "danger" };
    case "vram_pressure":
      return { label: t(m.bottleneckVram), tone: "warning" };
    case "kv_cache_bound":
      return { label: t(m.bottleneckKvCache), tone: "warning" };
    case "prefill_compute_bound":
      return { label: t(m.bottleneckPrefill), tone: "info" };
    case "idle":
      return { label: t(m.bottleneckIdle), tone: "neutral" };
    default:
      return { label: t(m.bottleneckHealthy), tone: "success" };
  }
}

function recommendationScopeLabel(
  rec: PeerRecommendationResponse,
  t: Translate,
): string {
  switch (rec.match_scope) {
    case "exact_gpu":
      return t(m.recommenderScopeExact, { count: rec.sample_count });
    case "hardware_tier":
      return t(m.recommenderScopeTier, { count: rec.sample_count });
    case "hardware_class":
      return t(m.recommenderScopeClass, { count: rec.sample_count });
    case "fallback_heuristic":
      return t(m.recommenderScopeHeuristic);
  }
}

function formatAxisScore(
  entry: LeaderboardEntry,
  axis: BenchmarkAxis,
  language: Language,
  t: Translate,
): string {
  switch (axis) {
    case "speed":
      return `${formatNumber(entry.axis_score, language, 1)} ${t(m.tokPerSecUnit)}`;
    case "efficiency":
      return `${formatNumber(entry.axis_score, language, 2)} ${t(m.tokPerWattUnit)}`;
    case "endurance":
    case "agent":
      return `${formatNumber(entry.axis_score, language, 1)}%`;
  }
}

function buildCopyableConfigText(rec: PeerRecommendationResponse): string {
  return JSON.stringify(
    {
      engine: rec.recommended_engine,
      quant: rec.best_quant,
      slots: rec.recommended_slots,
      context_window: rec.recommended_context_window,
      kv_quant: rec.recommended_kv_quant,
    },
    null,
    2,
  );
}

function buildShareableRigCardText(
  rig: CyberRigSummary,
  bottleneckLabel: string,
  badgeLabels: readonly string[],
): string {
  const lines = [
    `LingerX Cyber Rig Benchmark Card`,
    `Silicon: ${rig.gpuModel} (${String(rig.memoryGb)} GB)`,
    `Model: ${rig.modelId} (${rig.quant} · ${rig.engine})`,
    `Decode: ${rig.decodeTokS.toFixed(1)} tok/s · Stability: ${rig.stabilityScore.toFixed(1)}% · Agent Probe: ${rig.agentCompositeScore.toFixed(1)}%`,
    `Standing: ${String(Math.round(rig.percentile))}th percentile · Bottleneck: ${bottleneckLabel}`,
  ];
  if (badgeLabels.length > 0) {
    lines.push(`Badges: ${badgeLabels.join(", ")}`);
  }
  return lines.join("\n");
}

async function copyTextToClipboard(text: string): Promise<boolean> {
  if (typeof navigator === "undefined" || !navigator.clipboard?.writeText) {
    return false;
  }
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

export function SiliconLeaderboardPanel({
  availableModels = [],
  availableQuants = [],
  filters,
  leaderboard,
  leaderboardError,
  leaderboardLoading = false,
  onApplyConfig,
  onFiltersChange,
  onPageChange,
  onRefresh,
  recommendation,
  recommendationLoading = false,
  rigSummary,
}: SiliconLeaderboardPanelProps) {
  const { language, t } = useTranslation();
  const [configCopied, setConfigCopied] = useState(false);
  const [rigCardCopied, setRigCardCopied] = useState(false);

  const axisTabs: readonly SegmentedTab<BenchmarkAxis>[] = [
    {
      id: "speed",
      label: (
        <>
          <Icon icon={DashboardSpeed01Icon} size={14} />
          <span>{t(m.axisSpeed)}</span>
        </>
      ),
    },
    {
      id: "efficiency",
      label: (
        <>
          <Icon icon={FlashIcon} size={14} />
          <span>{t(m.axisEfficiency)}</span>
        </>
      ),
    },
    {
      id: "endurance",
      label: (
        <>
          <Icon icon={ThermometerIcon} size={14} />
          <span>{t(m.axisEndurance)}</span>
        </>
      ),
    },
    {
      id: "agent",
      label: (
        <>
          <Icon icon={Shield01Icon} size={14} />
          <span>{t(m.axisAgent)}</span>
        </>
      ),
    },
  ];

  const derivedModels =
    availableModels.length > 0
      ? availableModels
      : Array.from(
          new Set(
            (leaderboard?.entries ?? []).map(
              (entry) => entry.submission.model_id,
            ),
          ),
        ).sort();

  const derivedQuants =
    availableQuants.length > 0
      ? availableQuants
      : Array.from(
          new Set(
            (leaderboard?.entries ?? []).map((entry) => entry.submission.quant),
          ),
        ).sort();

  const hasActiveFilters = Boolean(
    filters.hardwareClass || filters.modelId || filters.quant,
  );

  async function handleCopyConfig() {
    if (!recommendation) return;
    await copyTextToClipboard(buildCopyableConfigText(recommendation));
    setConfigCopied(true);
  }

  async function handleCopyRigCard() {
    if (!rigSummary) return;
    const bottleneck = bottleneckPresentation(rigSummary.bottleneckKind, t);
    const badgeLabels = rigSummary.badges.map(
      (b) => badgePresentation(b, t).label,
    );
    await copyTextToClipboard(
      buildShareableRigCardText(rigSummary, bottleneck.label, badgeLabels),
    );
    setRigCardCopied(true);
  }

  return (
    <div className="space-y-4" data-local-arena="silicon-leaderboard">
      {/* Top Grid: Peer Recommender ("Copy My Config") + Shareable Cyber Rig Card */}
      {recommendation || recommendationLoading || rigSummary ? (
        <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
          {/* Copy My Config Peer Recommender Card */}
          <section
            aria-label={t(m.recommenderTitle)}
            className="rounded-xl border border-border bg-card p-4 shadow-2xs"
            data-local-arena-card="copy-my-config"
          >
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div className="min-w-0">
                <div className="flex items-center gap-1.5">
                  <Icon
                    className="text-app-info"
                    icon={SparklesIcon}
                    size={16}
                  />
                  <h3 className="text-sm font-semibold text-foreground">
                    {t(m.recommenderTitle)}
                  </h3>
                </div>
                {recommendation ? (
                  <p className="mt-0.5 text-xs text-muted-foreground">
                    {t(m.recommenderSubtitle, {
                      gpu: recommendation.gpu_model,
                      memoryGb: recommendation.memory_gb,
                    })}
                  </p>
                ) : null}
              </div>
              {recommendation ? (
                <StatusPill tone="info">
                  {recommendationScopeLabel(recommendation, t)}
                </StatusPill>
              ) : null}
            </div>

            {recommendationLoading ? (
              <div className="flex items-center justify-center py-8">
                <Spinner size={18} />
              </div>
            ) : recommendation ? (
              <div className="mt-4 space-y-3">
                <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3">
                  <MetricTile
                    label={t(m.recommenderMedianDecode)}
                    value={`${formatNumber(recommendation.median_decode_tok_s, language, 1)} ${t(m.tokPerSecUnit)}`}
                  />
                  <MetricTile
                    label={t(m.recommenderP90Decode)}
                    value={`${formatNumber(recommendation.p90_decode_tok_s, language, 1)} ${t(m.tokPerSecUnit)}`}
                  />
                  <MetricTile
                    label={t(m.recommenderBestQuant)}
                    mono
                    value={recommendation.best_quant}
                  />
                  <MetricTile
                    label={t(m.recommenderSlots)}
                    mono
                    value={String(recommendation.recommended_slots)}
                  />
                  <MetricTile
                    label={t(m.recommenderContext)}
                    mono
                    value={formatContextCompact(
                      recommendation.recommended_context_window,
                    )}
                  />
                  <MetricTile
                    label={t(m.recommenderKvQuant)}
                    mono
                    value={`${recommendation.recommended_kv_quant} · ${recommendation.recommended_engine}`}
                  />
                </div>

                {recommendation.badges.length > 0 ? (
                  <div className="flex flex-wrap gap-1.5">
                    {recommendation.badges.map((badge) => {
                      const info = badgePresentation(badge, t);
                      return (
                        <StatusPill key={badge} tone={info.tone}>
                          {info.label}
                        </StatusPill>
                      );
                    })}
                  </div>
                ) : null}

                <div className="flex flex-wrap items-center gap-2 pt-1">
                  <Button
                    data-action="copy-peer-config"
                    onClick={() => {
                      void handleCopyConfig();
                    }}
                    size="compact"
                    tone="primary"
                  >
                    <Icon
                      icon={configCopied ? CheckmarkCircle02Icon : Copy01Icon}
                      size={14}
                    />
                    <span>
                      {configCopied
                        ? t(m.configCopiedButton)
                        : t(m.copyConfigButton)}
                    </span>
                  </Button>
                  {onApplyConfig ? (
                    <Button
                      data-action="apply-peer-config"
                      onClick={() => onApplyConfig(recommendation)}
                      size="compact"
                      tone="secondary"
                    >
                      <Icon icon={AiChipIcon} size={14} />
                      <span>{t(m.applyConfigButton)}</span>
                    </Button>
                  ) : null}
                </div>
              </div>
            ) : null}
          </section>

          {/* Shareable Cyber Rig Benchmark Card */}
          {rigSummary ? (
            <CyberRigBenchmarkCard
              copied={rigCardCopied}
              language={language}
              onCopy={() => {
                void handleCopyRigCard();
              }}
              rig={rigSummary}
              t={t}
            />
          ) : null}
        </div>
      ) : (
        <section
          aria-label={t(m.localRigEmptyTitle)}
          className="flex items-start gap-3 rounded-xl border border-border bg-card p-4 shadow-2xs"
          data-local-arena-card="local-rig-empty"
        >
          <span className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground">
            <Icon icon={CpuIcon} size={16} />
          </span>
          <div className="min-w-0">
            <h3 className="text-sm font-semibold text-foreground">
              {t(m.localRigEmptyTitle)}
            </h3>
            <p className="mt-0.5 text-xs text-muted-foreground">
              {t(m.localRigEmptyHint)}
            </p>
          </div>
        </section>
      )}

      {/* Main 4-Axis Silicon Leaderboard Card */}
      <section
        aria-label={t(m.leaderboardTitle)}
        className="rounded-xl border border-border bg-card shadow-2xs"
        data-local-arena-card="leaderboard-table"
      >
        <div className="flex flex-col gap-3 border-b border-border p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="text-sm font-semibold text-foreground">
                {t(m.leaderboardTitle)}
              </h3>
              {leaderboard ? (
                <p className="text-xs tabular-nums text-muted-foreground">
                  {t(m.leaderboardCount, { count: leaderboard.total })}
                </p>
              ) : null}
            </div>
            <div className="flex items-center gap-2">
              {hasActiveFilters ? (
                <Button
                  data-action="reset-filters"
                  data-voice-risk="confirm"
                  onClick={() =>
                    onFiltersChange({
                      ...filters,
                      hardwareClass: "",
                      modelId: "",
                      quant: "",
                    })
                  }
                  size="compact"
                  tone="ghost"
                >
                  {t(m.resetFilters)}
                </Button>
              ) : null}
              {onRefresh ? (
                <Button
                  data-action="refresh-leaderboard"
                  loading={leaderboardLoading}
                  onClick={onRefresh}
                  size="compact"
                  tone="secondary"
                >
                  <Icon icon={RefreshIcon} size={14} />
                  <span>{t(m.refreshButton)}</span>
                </Button>
              ) : null}
            </div>
          </div>

          <div className="flex flex-col gap-2.5 lg:flex-row lg:items-center lg:justify-between">
            <SegmentedTabs
              items={axisTabs}
              label={t(m.axisTabsLabel)}
              onChange={(axis) => onFiltersChange({ ...filters, axis })}
              value={filters.axis}
            />

            <div className="flex flex-wrap items-center gap-2">
              <div className="min-w-[155px]">
                <Select
                  aria-label={t(m.filterHardwareLabel)}
                  onValueChange={(value) =>
                    onFiltersChange({
                      ...filters,
                      hardwareClass: isHardwareClass(value) ? value : "",
                    })
                  }
                  value={filters.hardwareClass || "__all__"}
                  variant="pill"
                >
                  <SelectItem value="__all__">
                    {t(m.filterHardwareAll)}
                  </SelectItem>
                  <SelectItem value="apple_silicon_uma">
                    {t(m.filterHardwareApple)}
                  </SelectItem>
                  <SelectItem value="nvidia_discrete">
                    {t(m.filterHardwareNvidia)}
                  </SelectItem>
                  <SelectItem value="amd_discrete">
                    {t(m.filterHardwareAmd)}
                  </SelectItem>
                  <SelectItem value="cpu_only">
                    {t(m.filterHardwareCpu)}
                  </SelectItem>
                </Select>
              </div>

              <div className="min-w-[155px]">
                <Select
                  aria-label={t(m.filterModelLabel)}
                  onValueChange={(value) =>
                    onFiltersChange({
                      ...filters,
                      modelId: value === "__all__" ? "" : value,
                    })
                  }
                  value={filters.modelId || "__all__"}
                  variant="pill"
                >
                  <SelectItem value="__all__">{t(m.filterModelAll)}</SelectItem>
                  {derivedModels.map((model) => (
                    <SelectItem key={model} value={model}>
                      {model}
                    </SelectItem>
                  ))}
                </Select>
              </div>

              <div className="min-w-[130px]">
                <Select
                  aria-label={t(m.filterQuantLabel)}
                  onValueChange={(value) =>
                    onFiltersChange({
                      ...filters,
                      quant: value === "__all__" ? "" : value,
                    })
                  }
                  value={filters.quant || "__all__"}
                  variant="pill"
                >
                  <SelectItem value="__all__">{t(m.filterQuantAll)}</SelectItem>
                  {derivedQuants.map((quant) => (
                    <SelectItem key={quant} value={quant}>
                      {quant}
                    </SelectItem>
                  ))}
                </Select>
              </div>
            </div>
          </div>
        </div>

        {/* Rows */}
        {leaderboardError ? (
          <div
            className="flex flex-col items-center gap-3 p-6 text-center text-xs text-app-danger"
            role="alert"
          >
            <span>{leaderboardError || t(m.leaderboardLoadError)}</span>
            {onRefresh ? (
              <Button onClick={onRefresh} size="compact" tone="secondary">
                {t(m.retryButton)}
              </Button>
            ) : null}
          </div>
        ) : leaderboardLoading && !leaderboard ? (
          <div className="flex items-center justify-center py-10">
            <Spinner size={20} />
          </div>
        ) : !leaderboard || leaderboard.entries.length === 0 ? (
          <div className="p-8 text-center">
            <p className="text-sm font-medium text-foreground">
              {t(m.leaderboardEmptyTitle)}
            </p>
            <p className="mt-1 text-xs text-muted-foreground">
              {t(m.leaderboardEmptyHint)}
            </p>
          </div>
        ) : (
          <>
            <div className="divide-y divide-border" role="list">
              {leaderboard.entries.map((entry) => (
                <LeaderboardRow
                  axis={filters.axis}
                  entry={entry}
                  key={entry.submission.id}
                  language={language}
                  t={t}
                />
              ))}
            </div>

            {onPageChange &&
            (leaderboard.offset > 0 || leaderboard.has_more) ? (
              <div className="flex items-center justify-between border-t border-border px-4 py-2.5 text-xs text-muted-foreground">
                <span className="tabular-nums">
                  {t(m.pageSummary, {
                    shown: leaderboard.entries.length,
                    total: leaderboard.total,
                  })}
                </span>
                <div className="flex items-center gap-1.5">
                  <Button
                    disabled={leaderboard.offset <= 0}
                    onClick={() =>
                      onPageChange(
                        Math.max(0, leaderboard.offset - leaderboard.limit),
                      )
                    }
                    size="compact"
                    tone="secondary"
                  >
                    {t(m.prevPage)}
                  </Button>
                  <Button
                    disabled={!leaderboard.has_more}
                    onClick={() =>
                      onPageChange(
                        leaderboard.next_offset ??
                          leaderboard.offset + leaderboard.limit,
                      )
                    }
                    size="compact"
                    tone="secondary"
                  >
                    {t(m.nextPage)}
                  </Button>
                </div>
              </div>
            ) : null}
          </>
        )}
      </section>
    </div>
  );
}

function MetricTile({
  label,
  mono = false,
  value,
}: {
  readonly label: string;
  readonly mono?: boolean;
  readonly value: string;
}) {
  return (
    <div className="rounded-lg border border-border bg-muted/40 px-2.5 py-2">
      <div className="truncate text-[11px] text-muted-foreground">{label}</div>
      <div
        className={cn(
          "mt-0.5 truncate text-sm font-semibold tabular-nums text-foreground",
          mono && "font-mono text-xs",
        )}
      >
        {value}
      </div>
    </div>
  );
}

function LeaderboardRow({
  axis,
  entry,
  language,
  t,
}: {
  readonly axis: BenchmarkAxis;
  readonly entry: LeaderboardEntry;
  readonly language: Language;
  readonly t: Translate;
}) {
  const { submission } = entry;
  return (
    <div
      className="flex flex-col gap-2.5 px-4 py-3 transition-colors hover:bg-muted/30 sm:flex-row sm:items-center sm:justify-between"
      data-leaderboard-rank={entry.rank}
      role="listitem"
    >
      <div className="flex min-w-0 items-center gap-3">
        <span
          className={cn(
            "flex h-7 w-7 shrink-0 items-center justify-center rounded-lg font-mono text-xs font-semibold tabular-nums",
            entry.rank === 1
              ? "bg-app-warning/20 text-app-warning"
              : entry.rank <= 3
                ? "bg-app-info/15 text-app-info"
                : "bg-muted text-muted-foreground",
          )}
        >
          #{entry.rank}
        </span>

        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="truncate text-sm font-semibold text-foreground">
              {submission.gpu_model}
            </span>
            <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground">
              {submission.memory_total_gb} GB
            </span>
            <span className="rounded bg-secondary px-1.5 py-0.5 font-mono text-[11px] text-secondary-foreground">
              {submission.quant}
            </span>
          </div>
          <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
            <span className="font-mono text-foreground/80">
              {submission.model_id}
            </span>
            <span>·</span>
            <span>{submission.engine}</span>
            <span>·</span>
            <span>
              {t(m.slotsContextSummary, {
                ctx: formatContextCompact(submission.context_window),
                slots: submission.slots,
              })}
            </span>
          </div>
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3 sm:justify-end">
        <div className="flex flex-wrap items-center gap-1.5">
          {submission.thermal_throttled ? (
            <StatusPill tone="danger">{t(m.throttledPill)}</StatusPill>
          ) : (
            <StatusPill tone="success">{t(m.steadyPill)}</StatusPill>
          )}
          {submission.badges.map((badge) => {
            const info = badgePresentation(badge, t);
            return (
              <StatusPill key={badge} tone={info.tone}>
                {info.label}
              </StatusPill>
            );
          })}
        </div>

        <div className="text-right tabular-nums">
          <div className="text-sm font-semibold text-foreground">
            {formatAxisScore(entry, axis, language, t)}
          </div>
          <div className="text-[11px] text-muted-foreground">
            {t(m.stabilityLabel, {
              score: formatNumber(submission.stability_score, language, 0),
            })}{" "}
            ·{" "}
            {t(m.agentScoreLabel, {
              score: formatNumber(
                submission.agent_composite_score,
                language,
                0,
              ),
            })}
          </div>
        </div>
      </div>
    </div>
  );
}

function CyberRigBenchmarkCard({
  copied,
  language,
  onCopy,
  rig,
  t,
}: {
  readonly copied: boolean;
  readonly language: Language;
  readonly onCopy: () => void;
  readonly rig: CyberRigSummary;
  readonly t: Translate;
}) {
  const bottleneck = bottleneckPresentation(rig.bottleneckKind, t);
  const topPct = Math.max(1, Math.round(100 - rig.percentile));
  const speedBarPct = clampPercent((rig.decodeTokS / 150) * 100);
  const effBarPct =
    rig.toksPerWatt != null ? clampPercent((rig.toksPerWatt / 3.0) * 100) : 0;

  return (
    <section
      aria-label={t(m.rigCardTitle)}
      className="rounded-xl border border-border bg-card p-4 shadow-2xs"
      data-local-arena-card="cyber-rig-card"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex items-center gap-1.5">
            <Icon className="text-app-warning" icon={Award01Icon} size={16} />
            <h3 className="text-sm font-semibold text-foreground">
              {t(m.rigCardTitle)}
            </h3>
          </div>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {t(m.rigCardSubtitle)}
          </p>
        </div>

        <div className="flex items-center gap-1.5">
          <StatusPill tone="success">
            {t(m.rigCardTopBadge, { top: topPct })}
          </StatusPill>
          <StatusPill tone="info">
            {t(m.rigCardPercentileBadge, {
              percentile: Math.round(rig.percentile),
            })}
          </StatusPill>
        </div>
      </div>

      <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-muted/40 px-3 py-2">
        <div className="flex items-center gap-2">
          <Icon className="text-muted-foreground" icon={CpuIcon} size={16} />
          <div>
            <div className="text-sm font-semibold text-foreground">
              {rig.gpuModel} · {rig.memoryGb} GB
            </div>
            <div className="font-mono text-[11px] text-muted-foreground">
              {rig.modelId} · {rig.quant} · {rig.engine}
            </div>
          </div>
        </div>
        <div className="text-right">
          <div className="text-[11px] text-muted-foreground">
            {t(m.rigCardBottleneckLabel)}
          </div>
          <div className="mt-0.5" data-rig-bottleneck={rig.bottleneckKind}>
            <StatusPill tone={bottleneck.tone}>{bottleneck.label}</StatusPill>
          </div>
        </div>
      </div>

      <div className="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-2">
        <AxisScoreBar
          barClass="bg-telemetry-weights"
          label={t(m.rigCardSpeedBar)}
          pct={speedBarPct}
          value={`${formatNumber(rig.decodeTokS, language, 1)} ${t(m.tokPerSecUnit)}`}
        />
        <AxisScoreBar
          barClass="bg-telemetry-ok"
          label={t(m.rigCardEfficiencyBar)}
          pct={effBarPct}
          value={
            rig.toksPerWatt != null
              ? `${formatNumber(rig.toksPerWatt, language, 2)} ${t(m.tokPerWattUnit)}`
              : "—"
          }
        />
        <AxisScoreBar
          barClass="bg-telemetry-kv"
          label={t(m.rigCardEnduranceBar)}
          pct={clampPercent(rig.stabilityScore)}
          value={`${formatNumber(rig.stabilityScore, language, 1)}%`}
        />
        <AxisScoreBar
          barClass="bg-telemetry-compute"
          label={t(m.rigCardAgentBar)}
          pct={clampPercent(rig.agentCompositeScore)}
          value={`${formatNumber(rig.agentCompositeScore, language, 1)}%`}
        />
      </div>

      <div className="mt-3 flex flex-wrap items-center justify-between gap-2 pt-1">
        <div className="flex flex-wrap gap-1.5">
          {rig.badges.map((badge) => {
            const info = badgePresentation(badge, t);
            return (
              <StatusPill key={badge} tone={info.tone}>
                {info.label}
              </StatusPill>
            );
          })}
        </div>
        <Button
          data-action="copy-rig-card"
          onClick={onCopy}
          size="compact"
          tone="secondary"
        >
          <Icon icon={copied ? CheckmarkCircle02Icon : Share01Icon} size={14} />
          <span>
            {copied ? t(m.rigCardCopiedButton) : t(m.rigCardCopyButton)}
          </span>
        </Button>
      </div>
    </section>
  );
}

function AxisScoreBar({
  barClass,
  label,
  pct,
  value,
}: {
  readonly barClass: string;
  readonly label: string;
  readonly pct: number;
  readonly value: string;
}) {
  return (
    <div className="space-y-1">
      <div className="flex items-center justify-between text-[11px]">
        <span className="text-muted-foreground">{label}</span>
        <span className="font-mono font-medium tabular-nums text-foreground">
          {value}
        </span>
      </div>
      <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
        <div
          className={cn("h-full rounded-full transition-all", barClass)}
          style={{ width: `${String(clampPercent(pct))}%` }}
        />
      </div>
    </div>
  );
}
