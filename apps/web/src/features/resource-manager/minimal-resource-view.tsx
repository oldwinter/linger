import {
  Alert02Icon,
  ArrowDown01Icon,
  ArrowRight01Icon,
  CleanIcon,
  StopCircleIcon,
} from "@hugeicons/core-free-icons";
import { useState } from "react";
import { Link } from "react-router";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { CalmStatusDot } from "@/features/rooms/calm-status-lingerx/calm-status-dot";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { ProcessIcon } from "./process-icon";
import { resolveProcessIcon } from "./process-icon-resolver";
import {
  formatCompactMemory,
  formatElapsedTime,
  formatResourceMemory,
  resourceStatusToneClass,
  type ResourceActionHandler,
  type ResourceFeedback,
  type ResourceModelEntry,
  type ResourceSnapshot,
} from "./resource-manager-client";
import { formatCoreServiceLabel } from "./resource-manager-format";
import { resourceManagerMessages as m } from "./resource-manager.messages";
import { ResourceMemoryHeader } from "./resource-memory-header";
import {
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

/**
 * Serene, flush Orca-inspired Simple Mode resource overview with strictly zero
 * developer jargon and crisp 16×16 runtime/assistant/model icons.
 */
export function MinimalResourceView({
  busyKey,
  feedback,
  onExpandTechnical,
  onRunAction,
  snapshot,
  tenantId,
}: MinimalResourceViewProps) {
  const t = useT();
  const [tasksExpanded, setTasksExpanded] = useState(true);
  const [modelsExpanded, setModelsExpanded] = useState(true);
  const [coreExpanded, setCoreExpanded] = useState(false);

  const { host, models, summary, tasks, coreServices } = snapshot;
  const pressure = host.memoryPressure;
  const hasOrphans = summary.orphanCount > 0;
  const hasReclaimable =
    summary.reclaimableEstimateBytes > 0 ||
    hasOrphans ||
    summary.parkedResidentsCount > 0 ||
    models.some((item) => item.canUnload);

  const healthLabel =
    pressure === "critical"
      ? t(m.statusCritical)
      : pressure === "warning" || hasOrphans
        ? t(m.statusBusy)
        : t(m.statusHealthy);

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
      className="overflow-hidden rounded-xl border border-border/65 bg-app-surface"
      data-testid="resource-manager-minimal-view"
    >
      {/* Flush Top Bar */}
      <header className="flex flex-wrap items-center justify-between gap-2 border-b border-border/60 px-4 py-2.5">
        <div className="flex min-w-0 items-center gap-2">
          <span
            className="inline-flex items-center gap-1.5 text-[13px] font-medium text-foreground"
            data-testid="minimal-health-badge"
          >
            <CalmStatusDot
              halo={pressure !== "normal" || hasOrphans}
              size="xs"
              tone={resolvePressureCalmTone(pressure, hasOrphans)}
            />
            <span>{healthLabel}</span>
          </span>
          <span className="hidden text-xs text-muted-foreground tabular-nums sm:inline">
            ·{" "}
            {summary.reclaimableEstimateBytes > 0
              ? t(m.reclaimablePreview, {
                  size: formatResourceMemory(summary.reclaimableEstimateBytes),
                })
              : t(m.reclaimableZero)}
          </span>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          <Button
            className="tabular-nums"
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
            <Icon icon={CleanIcon} size={13} />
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
      </header>

      {/* Flush Memory Summary & Thin Segmented Bar */}
      <ResourceMemoryHeader mode="simple" snapshot={snapshot} />

      {feedback ? (
        <div
          className={cn(
            "border-b px-4 py-2 text-xs tabular-nums",
            resourceStatusToneClass(feedback.tone),
          )}
          role="status"
        >
          {feedback.text}
        </div>
      ) : null}

      {/* Background Leftovers Notice Strip (only when detected) */}
      {hasOrphans ? (
        <section
          className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--app-status-warning-border)] bg-[var(--app-status-warning-surface)] px-4 py-2.5"
          data-testid="minimal-orphans-card"
        >
          <div className="flex min-w-0 items-center gap-2 text-xs">
            <Icon
              className="shrink-0 text-[var(--app-status-warning-text)]"
              icon={Alert02Icon}
              size={15}
            />
            <span className="font-medium text-foreground">
              {t(m.orphansCardTitle)}
            </span>
            <span className="truncate text-muted-foreground tabular-nums">
              {t(m.orphansCardSubtitle, {
                count: summary.orphanCount,
                size: formatResourceMemory(summary.orphanBytes),
              })}
            </span>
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
            tone="secondary"
          >
            {busyKey === "reap_orphans"
              ? t(m.orphansCleaning)
              : t(m.orphansCleanNow)}
          </Button>
        </section>
      ) : null}

      {/* Collapsible Group 1: Active Assistants & Tasks */}
      <section
        className="border-b border-border/50"
        data-testid="minimal-active-tasks-card"
      >
        <button
          aria-expanded={tasksExpanded}
          className="flex h-9 w-full cursor-pointer items-center justify-between gap-2 px-4 text-left text-[13px] transition-colors hover:bg-app-hover/70"
          onClick={() => setTasksExpanded((prev) => !prev)}
          type="button"
        >
          <span className="flex min-w-0 items-center gap-2">
            <Icon
              className="shrink-0 text-muted-foreground"
              icon={tasksExpanded ? ArrowDown01Icon : ArrowRight01Icon}
              size={13}
            />
            <span className="truncate font-medium text-foreground">
              {t(m.activeTasksTitle)}
            </span>
          </span>
          <span className="shrink-0 font-medium text-foreground tabular-nums">
            {formatCompactMemory(summary.activeTasksBytes)}
          </span>
        </button>

        {tasksExpanded ? (
          tasks.length === 0 ? (
            <p className="px-4 pb-3 pl-9 text-xs text-muted-foreground">
              {t(m.activeTasksEmpty)}
            </p>
          ) : (
            <div className="pb-1">
              {tasks.map((task) => {
                const displayName = sanitizeAssistantDisplayLabel(
                  task.agentId,
                  t(m.activeTaskHelperFallback),
                );
                const stopKey = `stop:${task.operationId}`;
                const iconKind = resolveProcessIcon({
                  agentId: task.agentId,
                  name: task.runtimeType,
                  role: "agent",
                  runtimeType: task.runtimeType,
                });
                return (
                  <div
                    className="group flex flex-wrap items-center justify-between gap-2 px-4 py-1.5 pl-9 text-[13px] transition-colors hover:bg-app-hover/70"
                    key={task.operationId}
                  >
                    <div className="flex min-w-0 items-center gap-2">
                      <ProcessIcon kind={iconKind} size={16} />
                      <span className="truncate text-foreground">
                        {displayName}
                      </span>
                      <span className="hidden text-xs text-muted-foreground tabular-nums sm:inline">
                        ·{" "}
                        {t(m.activeTaskProcessSummary, {
                          count: Math.max(1, task.processCount),
                          elapsed: formatElapsedTime(task.elapsedMs),
                        })}
                      </span>
                      {task.staggered ? (
                        <span className="rounded-full border border-[var(--app-status-warning-border)] bg-[var(--app-status-warning-surface)] px-1.5 py-0.5 text-[10px] text-[var(--app-status-warning-text)]">
                          {t(m.activeTaskStaggeredHint)}
                        </span>
                      ) : null}
                    </div>
                    <div className="flex shrink-0 items-center gap-2">
                      <Link
                        className="inline-flex h-6 items-center rounded-md px-2 text-xs text-muted-foreground transition-colors hover:bg-app-hover hover:text-foreground"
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
                        tone="ghost"
                      >
                        <Icon icon={StopCircleIcon} size={12} />
                        {busyKey === stopKey
                          ? t(m.stoppingTask)
                          : t(m.stopTask)}
                      </Button>
                      <span className="w-16 text-right font-medium text-foreground tabular-nums">
                        {formatCompactMemory(task.subtreeMemoryBytes)}
                      </span>
                    </div>
                  </div>
                );
              })}
            </div>
          )
        ) : null}
      </section>

      {/* Collapsible Group 2: Local Models & Voice Engines */}
      <section
        className="border-b border-border/50"
        data-testid="minimal-models-card"
      >
        <button
          aria-expanded={modelsExpanded}
          className="flex h-9 w-full cursor-pointer items-center justify-between gap-2 px-4 text-left text-[13px] transition-colors hover:bg-app-hover/70"
          onClick={() => setModelsExpanded((prev) => !prev)}
          type="button"
        >
          <span className="flex min-w-0 items-center gap-2">
            <Icon
              className="shrink-0 text-muted-foreground"
              icon={modelsExpanded ? ArrowDown01Icon : ArrowRight01Icon}
              size={13}
            />
            <span className="truncate font-medium text-foreground">
              {t(m.modelsTitle)}
            </span>
          </span>
          <span className="shrink-0 font-medium text-foreground tabular-nums">
            {formatCompactMemory(summary.localModelsBytes)}
          </span>
        </button>

        {modelsExpanded ? (
          models.length === 0 ? (
            <p className="px-4 pb-3 pl-9 text-xs text-muted-foreground">
              {t(m.modelsEmpty)}
            </p>
          ) : (
            <div className="pb-1">
              {models.map((model) => {
                const unloadKey = `unload:${model.modelId}`;
                const iconKind = resolveProcessIcon({
                  engine: model.engine,
                  modelKind: model.kind,
                  name: model.name,
                });
                return (
                  <div
                    className="flex flex-wrap items-center justify-between gap-2 px-4 py-1.5 pl-9 text-[13px] transition-colors hover:bg-app-hover/70"
                    key={model.modelId}
                  >
                    <div className="flex min-w-0 items-center gap-2">
                      <ProcessIcon kind={iconKind} size={16} />
                      <span className="truncate text-foreground">
                        {model.name}
                      </span>
                      <span className="hidden text-xs text-muted-foreground sm:inline">
                        · {modelKindLabel(model.kind)}
                      </span>
                    </div>
                    <div className="flex shrink-0 items-center gap-2">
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
                          tone="ghost"
                        >
                          {busyKey === unloadKey
                            ? t(m.unloadingModel)
                            : t(m.unloadModel)}
                        </Button>
                      ) : null}
                      <span className="w-16 text-right font-medium text-foreground tabular-nums">
                        {formatCompactMemory(model.memoryBytes)}
                      </span>
                    </div>
                  </div>
                );
              })}
            </div>
          )
        ) : null}
      </section>

      {/* Collapsible Group 3: LingerX Core Engine (collapsed by default) */}
      <section data-testid="minimal-core-engine-card">
        <button
          aria-expanded={coreExpanded}
          className="flex h-9 w-full cursor-pointer items-center justify-between gap-2 px-4 text-left text-[13px] transition-colors hover:bg-app-hover/70"
          onClick={() => setCoreExpanded((prev) => !prev)}
          type="button"
        >
          <span className="flex min-w-0 items-center gap-2">
            <Icon
              className="shrink-0 text-muted-foreground"
              icon={coreExpanded ? ArrowDown01Icon : ArrowRight01Icon}
              size={13}
            />
            <span className="font-medium text-foreground">
              {t(m.coreEngineTitle)}
            </span>
            <span className="truncate text-xs text-muted-foreground tabular-nums">
              ·{" "}
              {t(m.coreEngineSummary, {
                count: runningCoreCount,
                size: formatCompactMemory(summary.coreEngineBytes),
              })}
            </span>
          </span>
          <span className="shrink-0 text-xs text-muted-foreground">
            {coreExpanded ? t(m.coreEngineCollapse) : t(m.coreEngineExpand)}
          </span>
        </button>

        {coreExpanded ? (
          <div className="pb-1.5">
            {coreServices.map((svc) => {
              const iconKind = resolveProcessIcon({
                labelKey: svc.labelKey,
                name: svc.id,
                source: svc.source,
              });
              return (
                <div
                  className="flex items-center justify-between gap-2 px-4 py-1.5 pl-9 text-xs transition-colors hover:bg-app-hover/70"
                  key={svc.id}
                >
                  <span className="flex min-w-0 items-center gap-2">
                    <ProcessIcon kind={iconKind} size={15} />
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
                      : formatCompactMemory(svc.memoryBytes)}
                  </span>
                </div>
              );
            })}
          </div>
        ) : null}
      </section>
    </div>
  );
}
