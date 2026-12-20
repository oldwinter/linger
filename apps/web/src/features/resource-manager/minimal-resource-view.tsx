import {
  Alert02Icon,
  ArrowDown01Icon,
  ArrowRight01Icon,
  CleanIcon,
  CpuIcon,
  Layers01Icon,
  SparklesIcon,
  StopCircleIcon,
} from "@hugeicons/core-free-icons";
import { useState } from "react";
import { Link } from "react-router";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { CalmStatusDot } from "@/features/rooms/calm-status-lingerx/calm-status-dot";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import {
  computeUsagePct,
  formatElapsedTime,
  formatResourceMemory,
  formatShortGigabytes,
  resourceStatusToneClass,
  type ResourceActionHandler,
  type ResourceFeedback,
  type ResourceModelEntry,
  type ResourceSnapshot,
} from "./resource-manager-client";
import { formatCoreServiceLabel } from "./resource-manager-format";
import { resourceManagerMessages as m } from "./resource-manager.messages";
import {
  extractSafeAvatarInitial,
  RESOURCE_ASSISTANT_AVATAR_CLASS,
  RESOURCE_ORPHAN_ICON_CONTAINER_CLASS,
  RESOURCE_SEGMENT_CLASSES,
  resolvePressureCalmTone,
  sanitizeAssistantDisplayLabel,
} from "./town-tokens-lingerx/resource-town-tokens";
import { systemTownPolishMessages as polish } from "./town-tokens-lingerx/system-town-polish.messages";

export interface MinimalResourceViewProps {
  readonly busyKey: string | null;
  readonly feedback: ResourceFeedback | null;
  readonly onExpandTechnical: () => void;
  readonly onRunAction: ResourceActionHandler;
  readonly snapshot: ResourceSnapshot;
  readonly tenantId: string;
}

export function MinimalResourceView({
  busyKey,
  feedback,
  onExpandTechnical,
  onRunAction,
  snapshot,
  tenantId,
}: MinimalResourceViewProps) {
  const t = useT();
  const [coreExpanded, setCoreExpanded] = useState(false);

  const { host, models, summary, tasks, coreServices } = snapshot;
  const usedPct = computeUsagePct(host.ramUsedBytes, host.ramTotalBytes);
  const pressure = host.memoryPressure;
  const hasOrphans = summary.orphanCount > 0;
  const hasReclaimable =
    summary.reclaimableEstimateBytes > 0 ||
    hasOrphans ||
    summary.parkedResidentsCount > 0 ||
    models.some((item) => item.canUnload);

  const healthBadge =
    pressure === "critical"
      ? {
          label: t(m.statusCritical),
          toneClass: resourceStatusToneClass("danger"),
        }
      : pressure === "warning" || hasOrphans
        ? {
            label: t(m.statusBusy),
            toneClass: resourceStatusToneClass("warning"),
          }
        : {
            label: t(m.statusHealthy),
            toneClass: resourceStatusToneClass("success"),
          };

  const segmentDenominator = Math.max(summary.totalLingerXMemoryBytes, 1);
  const segments = [
    {
      id: "active",
      label: t(m.segActiveTasks),
      bytes: summary.activeTasksBytes,
      colorClass: RESOURCE_SEGMENT_CLASSES.active,
    },
    {
      id: "models",
      label: t(m.segLocalModels),
      bytes: summary.localModelsBytes,
      colorClass: RESOURCE_SEGMENT_CLASSES.models,
    },
    {
      id: "cache",
      label: t(m.segStandbyCache),
      bytes: summary.parkedResidentsBytes,
      colorClass: RESOURCE_SEGMENT_CLASSES.cache,
    },
    {
      id: "core",
      label: t(m.segCoreEngine),
      bytes: summary.coreEngineBytes,
      colorClass: RESOURCE_SEGMENT_CLASSES.core,
    },
    ...(summary.orphanBytes > 0
      ? [
          {
            id: "leftovers",
            label: t(m.segLeftovers),
            bytes: summary.orphanBytes,
            colorClass: RESOURCE_SEGMENT_CLASSES.leftovers,
          },
        ]
      : []),
  ].filter((seg) => seg.bytes > 0);

  const runningCoreCount = coreServices.filter((svc) => svc.running).length;

  function modelKindLabel(kind: ResourceModelEntry["kind"]): string {
    switch (kind) {
      case "stt":
        return t(m.modelKindStt);
      case "tts":
        return t(m.modelKindTts);
      case "multimodal":
        return t(m.modelKindMultimodal);
      default:
        return t(m.modelKindLlm);
    }
  }

  return (
    <div
      className="flex flex-col gap-4"
      data-testid="resource-manager-minimal-view"
    >
      {/* Top Health Hero Card */}
      <section className="rounded-xl border border-border/80 bg-app-surface p-5 shadow-xs">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="flex min-w-0 flex-col gap-1.5">
            <div className="flex flex-wrap items-center gap-2.5">
              <span
                className={cn(
                  "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-medium",
                  healthBadge.toneClass,
                )}
                data-testid="minimal-health-badge"
              >
                <CalmStatusDot
                  halo={pressure !== "normal" || hasOrphans}
                  size="xs"
                  tone={resolvePressureCalmTone(pressure, hasOrphans)}
                />
                {healthBadge.label}
              </span>
              <span className="text-sm font-medium text-foreground tabular-nums">
                {t(m.hostUsageLine, {
                  used: formatShortGigabytes(host.ramUsedBytes),
                  total: formatShortGigabytes(host.ramTotalBytes),
                })}
              </span>
              <span className="text-xs text-muted-foreground tabular-nums">
                ({usedPct}%)
              </span>
            </div>
            <p className="text-xs text-muted-foreground tabular-nums">
              {t(m.lingerXUsingLine, {
                size: formatResourceMemory(summary.totalLingerXMemoryBytes),
              })}{" "}
              ·{" "}
              {summary.reclaimableEstimateBytes > 0
                ? t(m.reclaimablePreview, {
                    size: formatResourceMemory(
                      summary.reclaimableEstimateBytes,
                    ),
                  })
                : t(m.reclaimableZero)}
            </p>
          </div>

          <div className="flex shrink-0 flex-wrap items-center gap-2">
            <Button
              data-testid="minimal-one-click-relief"
              data-voice-risk="never"
              disabled={busyKey !== null || !hasReclaimable}
              loading={busyKey === "one_click_relief"}
              onClick={() =>
                void onRunAction(
                  { action: "one_click_relief" },
                  "one_click_relief",
                )
              }
              size="compact"
              tone="primary"
            >
              <Icon icon={CleanIcon} size={14} />
              {busyKey === "one_click_relief"
                ? t(m.oneClickReliefRunning)
                : summary.reclaimableEstimateBytes > 0
                  ? t(m.oneClickReliefWithSize, {
                      size: formatResourceMemory(
                        summary.reclaimableEstimateBytes,
                      ),
                    })
                  : t(m.oneClickRelief)}
            </Button>
            <Button
              data-testid="toggle-technical-details"
              onClick={onExpandTechnical}
              size="compact"
              tone="ghost"
            >
              {t(m.showTechnicalDetails)}
            </Button>
          </div>
        </div>

        {/* Segmented Memory Bar */}
        <div className="mt-4 flex flex-col gap-2">
          <div
            aria-label={t(polish.telemetryBreakdownLabel)}
            className="flex h-2.5 w-full overflow-hidden rounded-full bg-muted/70"
            role="img"
          >
            {segments.map((seg) => {
              const widthPct = Math.max(
                2,
                Math.round((seg.bytes / segmentDenominator) * 100),
              );
              return (
                <div
                  className={cn(
                    "h-full transition-all duration-300",
                    seg.colorClass,
                  )}
                  key={seg.id}
                  style={{ width: `${widthPct}%` }}
                  title={`${seg.label}: ${formatResourceMemory(seg.bytes)}`}
                />
              );
            })}
          </div>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
            {segments.map((seg) => (
              <span
                className="inline-flex items-center gap-1.5 tabular-nums"
                key={seg.id}
              >
                <span
                  aria-hidden="true"
                  className={cn("h-2 w-2 rounded-full", seg.colorClass)}
                />
                <span>{seg.label}</span>
                <span className="font-medium text-foreground">
                  {formatResourceMemory(seg.bytes)}
                </span>
              </span>
            ))}
          </div>
        </div>

        {feedback ? (
          <div
            className={cn(
              "mt-3 rounded-lg border px-3 py-2 text-xs",
              resourceStatusToneClass(feedback.tone),
            )}
            role="status"
          >
            {feedback.text}
          </div>
        ) : null}
      </section>

      {/* Card 1: Background Leftovers (pinned on top ONLY when detected) */}
      {hasOrphans ? (
        <section
          className="rounded-xl border border-[var(--app-status-warning-border)] bg-[var(--app-status-warning-surface)] p-4"
          data-testid="minimal-orphans-card"
        >
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex min-w-0 items-start gap-3">
              <div
                className={cn(
                  "mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg",
                  RESOURCE_ORPHAN_ICON_CONTAINER_CLASS,
                )}
              >
                <Icon icon={Alert02Icon} size={16} />
              </div>
              <div className="min-w-0">
                <h3 className="text-sm font-semibold text-foreground">
                  {t(m.orphansCardTitle)}
                </h3>
                <p className="mt-0.5 text-xs text-muted-foreground tabular-nums">
                  {t(m.orphansCardSubtitle, {
                    count: summary.orphanCount,
                    size: formatResourceMemory(summary.orphanBytes),
                  })}
                </p>
              </div>
            </div>
            <Button
              data-testid="minimal-clean-orphans"
              data-voice-risk="never"
              disabled={busyKey !== null}
              loading={busyKey === "reap_orphans"}
              onClick={() =>
                void onRunAction({ action: "reap_orphans" }, "reap_orphans")
              }
              size="compact"
              tone="primary"
            >
              {busyKey === "reap_orphans"
                ? t(m.orphansCleaning)
                : t(m.orphansCleanNow)}
            </Button>
          </div>
        </section>
      ) : null}

      {/* Card 2: Active Assistants & Tasks */}
      <section
        className="rounded-xl border border-border/80 bg-app-surface p-4"
        data-testid="minimal-active-tasks-card"
      >
        <div className="mb-3 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Icon
              className="text-muted-foreground"
              icon={SparklesIcon}
              size={16}
            />
            <h3 className="text-sm font-semibold text-foreground">
              {t(m.activeTasksTitle)}
            </h3>
          </div>
          <span className="text-xs font-medium text-muted-foreground tabular-nums">
            {formatResourceMemory(summary.activeTasksBytes)}
          </span>
        </div>

        {tasks.length === 0 ? (
          <p className="rounded-lg bg-muted/40 px-3 py-4 text-center text-xs text-muted-foreground">
            {t(m.activeTasksEmpty)}
          </p>
        ) : (
          <div className="flex flex-col divide-y divide-border/60">
            {tasks.map((task) => {
              const displayName = sanitizeAssistantDisplayLabel(
                task.agentId,
                t(m.activeTaskHelperFallback),
              );
              const stopKey = `stop:${task.operationId}`;
              return (
                <div
                  className="flex flex-wrap items-center justify-between gap-3 py-3 first:pt-1 last:pb-1"
                  key={task.operationId}
                >
                  <div className="flex min-w-0 items-center gap-3">
                    <div
                      aria-hidden="true"
                      className={cn(
                        "flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-xs font-semibold",
                        RESOURCE_ASSISTANT_AVATAR_CLASS,
                      )}
                    >
                      {extractSafeAvatarInitial(displayName)}
                    </div>
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="truncate text-sm font-medium text-foreground">
                          {displayName}
                        </span>
                        {task.staggered ? (
                          <span className="rounded-full border border-[var(--app-status-warning-border)] bg-[var(--app-status-warning-surface)] px-2 py-0.5 text-[11px] text-[var(--app-status-warning-text)]">
                            {t(m.activeTaskStaggeredHint)}
                          </span>
                        ) : null}
                      </div>
                      <p className="text-xs text-muted-foreground tabular-nums">
                        {t(m.activeTaskProcessSummary, {
                          count: Math.max(1, task.processCount),
                          elapsed: formatElapsedTime(task.elapsedMs),
                        })}
                      </p>
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    <span className="text-sm font-semibold text-foreground tabular-nums">
                      {formatResourceMemory(task.subtreeMemoryBytes)}
                    </span>
                    <Link
                      className="inline-flex h-7 items-center rounded-md border border-border/80 px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-app-hover"
                      to={`/t/${encodeURIComponent(tenantId)}/dashboard`}
                    >
                      {t(m.goToTasks)}
                    </Link>
                    <Button
                      data-voice-risk="never"
                      disabled={busyKey !== null}
                      loading={busyKey === stopKey}
                      onClick={() =>
                        void onRunAction(
                          {
                            action: "stop_operation",
                            operationId: task.operationId,
                          },
                          stopKey,
                        )
                      }
                      size="compact"
                      tone="secondary"
                    >
                      <Icon icon={StopCircleIcon} size={13} />
                      {busyKey === stopKey ? t(m.stoppingTask) : t(m.stopTask)}
                    </Button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* Card 3: Local Models & Voice Engines */}
      <section
        className="rounded-xl border border-border/80 bg-app-surface p-4"
        data-testid="minimal-models-card"
      >
        <div className="mb-3 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Icon className="text-muted-foreground" icon={CpuIcon} size={16} />
            <h3 className="text-sm font-semibold text-foreground">
              {t(m.modelsTitle)}
            </h3>
          </div>
          <span className="text-xs font-medium text-muted-foreground tabular-nums">
            {formatResourceMemory(summary.localModelsBytes)}
          </span>
        </div>

        {models.length === 0 ? (
          <p className="rounded-lg bg-muted/40 px-3 py-4 text-center text-xs text-muted-foreground">
            {t(m.modelsEmpty)}
          </p>
        ) : (
          <div className="flex flex-col divide-y divide-border/60">
            {models.map((model) => {
              const unloadKey = `unload:${model.modelId}`;
              return (
                <div
                  className="flex flex-wrap items-center justify-between gap-3 py-2.5 first:pt-1 last:pb-1"
                  key={model.modelId}
                >
                  <div className="min-w-0">
                    <div className="truncate text-sm font-medium text-foreground">
                      {model.name}
                    </div>
                    <div className="text-xs text-muted-foreground">
                      {modelKindLabel(model.kind)}
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-2.5">
                    <span className="text-sm font-semibold text-foreground tabular-nums">
                      {formatResourceMemory(model.memoryBytes)}
                    </span>
                    {model.canUnload ? (
                      <Button
                        data-voice-risk="never"
                        disabled={busyKey !== null}
                        loading={busyKey === unloadKey}
                        onClick={() =>
                          void onRunAction(
                            {
                              action: "unload_idle_models",
                              modelId: model.modelId,
                            },
                            unloadKey,
                          )
                        }
                        size="compact"
                        tone="secondary"
                      >
                        {busyKey === unloadKey
                          ? t(m.unloadingModel)
                          : t(m.unloadModel)}
                      </Button>
                    ) : null}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* Card 4: LingerX Core Engine (collapsed single row by default) */}
      <section
        className="rounded-xl border border-border/80 bg-app-surface px-4 py-3"
        data-testid="minimal-core-engine-card"
      >
        <button
          aria-expanded={coreExpanded}
          className="flex w-full cursor-pointer items-center justify-between gap-2 text-left"
          data-voice-close
          onClick={() => setCoreExpanded((prev) => !prev)}
          type="button"
        >
          <div className="flex min-w-0 items-center gap-2">
            <Icon
              className="text-muted-foreground"
              icon={Layers01Icon}
              size={15}
            />
            <span className="text-sm font-medium text-foreground">
              {t(m.coreEngineTitle)}
            </span>
            <span className="truncate text-xs text-muted-foreground tabular-nums">
              ·{" "}
              {t(m.coreEngineSummary, {
                count: runningCoreCount,
                size: formatResourceMemory(summary.coreEngineBytes),
              })}
            </span>
          </div>
          <span className="inline-flex shrink-0 items-center gap-1 text-xs text-muted-foreground">
            {coreExpanded ? t(m.coreEngineCollapse) : t(m.coreEngineExpand)}
            <Icon
              icon={coreExpanded ? ArrowDown01Icon : ArrowRight01Icon}
              size={14}
            />
          </span>
        </button>

        {coreExpanded ? (
          <div className="mt-3 flex flex-col divide-y divide-border/50 border-t border-border/60 pt-2">
            {coreServices.map((svc) => (
              <div
                className="flex items-center justify-between gap-2 py-2 text-xs"
                key={svc.id}
              >
                <span className="flex min-w-0 items-center gap-1.5">
                  <CalmStatusDot
                    halo={false}
                    size="xs"
                    srLabel={
                      svc.running
                        ? t(polish.serviceOnlineLabel)
                        : t(polish.serviceOfflineLabel)
                    }
                    tone={svc.running ? "online" : "error"}
                  />
                  <span className="truncate text-foreground">
                    {formatCoreServiceLabel(svc, t)}
                  </span>
                </span>
                <span className="shrink-0 font-medium text-muted-foreground tabular-nums">
                  {svc.memoryBytes === null
                    ? t(m.metricUnavailable)
                    : formatResourceMemory(svc.memoryBytes)}
                </span>
              </div>
            ))}
          </div>
        ) : null}
      </section>
    </div>
  );
}
