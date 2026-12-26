import {
  Alert02Icon,
  CleanIcon,
  Download01Icon,
  RefreshIcon,
  SlidersHorizontalIcon,
} from "@hugeicons/core-free-icons";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { CalmStatusDot } from "@/features/rooms/calm-status-lingerx/calm-status-dot";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { ProcessIcon } from "./process-icon";
import { resolveProcessIcon } from "./process-icon-resolver";
import {
  computeUsagePct,
  formatCompactMemory,
  formatElapsedTime,
  formatResourceMemory,
  formatShortGigabytes,
  isValidStartTimeNs,
  type ResourceActionHandler,
  type ResourceModelEntry,
  type ResourceSnapshot,
} from "./resource-manager-client";
import {
  formatCoreServiceLabel,
  formatGuardModeLabel,
  formatPressureLabel,
} from "./resource-manager-format";
import { resourceManagerMessages as m } from "./resource-manager.messages";
import { flattenAllProcesses } from "./resource-tree-model";
import {
  RESOURCE_SWAP_BAR_FILL_CLASS,
  resolveHostBarFillClass,
} from "./town-tokens-lingerx/resource-town-tokens";
import { systemTownPolishMessages as polish } from "./town-tokens-lingerx/system-town-polish.messages";

export interface ResourceCleanupViewProps {
  readonly busyKey: string | null;
  readonly onExportSnapshot: () => Promise<void>;
  readonly onOpenPolicy: () => void;
  readonly onRunAction: ResourceActionHandler;
  readonly snapshot: ResourceSnapshot;
}

/**
 * Flush Cleanup & Governance tab: safe memory reclamation (orphans, idle
 * residents, local models), allowlisted core service restarts with protected
 * service guards, and quiet host telemetry summary.
 */
export function ResourceCleanupView({
  busyKey,
  onExportSnapshot,
  onOpenPolicy,
  onRunAction,
  snapshot,
}: ResourceCleanupViewProps) {
  const t = useT();
  const { host, summary, models, coreServices, processes } = snapshot;

  const allProcs = flattenAllProcesses(processes);
  const orphanProcs = allProcs.filter(
    (node) => node.isOrphan || node.category === "orphans",
  );
  const residentProcs = allProcs.filter(
    (node) => !node.isOrphan && node.category === "parked_residents",
  );

  const unloadableModelsCount = models.filter((item) => item.canUnload).length;

  const hasReclaimable =
    summary.reclaimableEstimateBytes > 0 ||
    summary.orphanCount > 0 ||
    summary.parkedResidentsCount > 0 ||
    unloadableModelsCount > 0;

  const ramPct = computeUsagePct(host.ramUsedBytes, host.ramTotalBytes);
  const swapPct = computeUsagePct(host.swapUsedBytes, host.swapTotalBytes);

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
      className="flex flex-col divide-y divide-border/60"
      data-testid="resource-panel-cleanup"
    >
      {/* Top Safe Reclaim Action Strip */}
      <section className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <h2 className="text-[14px] font-semibold text-foreground">
              {t(m.cleanupReclaimTitle)}
            </h2>
            {summary.reclaimableEstimateBytes > 0 ? (
              <span className="text-xs font-medium text-muted-foreground tabular-nums">
                ~{formatCompactMemory(summary.reclaimableEstimateBytes)}
              </span>
            ) : null}
          </div>
          <p className="mt-0.5 text-xs text-muted-foreground tabular-nums">
            {hasReclaimable
              ? t(m.reclaimablePreview, {
                  size: formatResourceMemory(summary.reclaimableEstimateBytes),
                })
              : t(m.cleanupAllClear)}
          </p>
        </div>

        <Button
          data-testid="cleanup-one-click-relief"
          data-voice-risk="never"
          disabled={busyKey !== null || !hasReclaimable}
          loading={busyKey === "one_click_relief"}
          onClick={() =>
            void onRunAction({ action: "one_click_relief" }, "one_click_relief")
          }
          size="compact"
          tone="primary"
        >
          <Icon icon={CleanIcon} size={13} />
          {busyKey === "one_click_relief"
            ? t(m.oneClickReliefRunning)
            : summary.reclaimableEstimateBytes > 0
              ? t(m.oneClickReliefWithSize, {
                  size: formatResourceMemory(summary.reclaimableEstimateBytes),
                })
              : t(m.oneClickRelief)}
        </Button>
      </section>

      {/* Section 1: Background Leftovers / Orphans */}
      <section className="px-4 py-3">
        <div className="mb-2 flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
            {summary.orphanCount > 0 ? (
              <Icon
                className="text-[var(--app-status-warning-text)]"
                icon={Alert02Icon}
                size={13}
              />
            ) : null}
            <span>{t(m.cleanupOrphansSection)}</span>
            <span className="tabular-nums opacity-75">
              ({summary.orphanCount})
            </span>
          </div>
          {summary.orphanCount > 0 ? (
            <Button
              data-testid="cleanup-reap-orphans"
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
          ) : null}
        </div>

        {orphanProcs.length === 0 ? (
          <p className="py-1.5 text-xs text-muted-foreground">
            {t(m.cleanupNoneOrphans)}
          </p>
        ) : (
          <div className="divide-y divide-border/30">
            {orphanProcs.map((node) => {
              const iconKind = resolveProcessIcon(node);
              return (
                <div
                  className="flex items-center justify-between gap-3 py-2 text-[13px]"
                  key={`${node.source}-${node.pid}-${node.startTimeNs}`}
                >
                  <div className="flex min-w-0 items-center gap-2">
                    <ProcessIcon kind={iconKind} size={16} />
                    <span className="truncate text-foreground">
                      {node.commandSummary || node.name}
                    </span>
                    <span className="shrink-0 font-mono text-[11px] text-muted-foreground tabular-nums">
                      PID {node.pid}
                    </span>
                  </div>
                  <div className="flex shrink-0 items-center gap-3">
                    <span className="text-xs text-muted-foreground tabular-nums">
                      {formatElapsedTime(node.elapsedMs)}
                    </span>
                    <span className="w-16 text-right font-medium text-foreground tabular-nums">
                      {formatCompactMemory(node.memoryBytes)}
                    </span>
                    {node.canKill && isValidStartTimeNs(node.startTimeNs) ? (
                      <Button
                        data-voice-risk="never"
                        disabled={busyKey !== null}
                        onClick={() =>
                          void onRunAction(
                            {
                              action: "terminate_tree",
                              pid: node.pid,
                              startTimeNs: node.startTimeNs,
                            },
                            `term:${node.pid}`,
                          )
                        }
                        size="compact"
                        tone="ghost"
                      >
                        SIGTERM
                      </Button>
                    ) : null}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* Section 2: Idle Standby Residents */}
      <section className="px-4 py-3">
        <div className="mb-2 flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
            <span>{t(m.cleanupResidentsSection)}</span>
            <span className="tabular-nums opacity-75">
              ({summary.parkedResidentsCount})
            </span>
          </div>
          {summary.parkedResidentsCount > 0 ? (
            <Button
              data-testid="cleanup-evict-residents"
              data-voice-risk="never"
              disabled={busyKey !== null}
              loading={busyKey === "evict_idle_residents"}
              onClick={() =>
                void onRunAction(
                  { action: "evict_idle_residents" },
                  "evict_idle_residents",
                )
              }
              size="compact"
              tone="secondary"
            >
              {t(m.expertEvictResidents)} ({summary.parkedResidentsCount})
            </Button>
          ) : null}
        </div>

        {residentProcs.length === 0 ? (
          <p className="py-1.5 text-xs text-muted-foreground">
            {t(m.cleanupNoneResidents)}
          </p>
        ) : (
          <div className="divide-y divide-border/30">
            {residentProcs.map((node) => (
              <div
                className="flex items-center justify-between gap-3 py-2 text-[13px]"
                key={`${node.source}-${node.pid}-${node.startTimeNs}`}
              >
                <div className="flex min-w-0 items-center gap-2">
                  <ProcessIcon kind={resolveProcessIcon(node)} size={16} />
                  <span className="truncate text-foreground">
                    {node.commandSummary || node.name}
                  </span>
                </div>
                <div className="flex shrink-0 items-center gap-3 tabular-nums">
                  <span className="text-xs text-muted-foreground">
                    {formatElapsedTime(node.elapsedMs)}
                  </span>
                  <span className="w-16 text-right font-medium text-foreground">
                    {formatCompactMemory(node.memoryBytes)}
                  </span>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Section 3: Loaded Local Models & Voice Engines */}
      <section className="px-4 py-3">
        <div className="mb-2 flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
            <span>{t(m.cleanupModelsSection)}</span>
            <span className="tabular-nums opacity-75">({models.length})</span>
          </div>
          {models.length > 0 ? (
            <Button
              data-testid="cleanup-unload-models"
              data-voice-risk="never"
              disabled={busyKey !== null || unloadableModelsCount === 0}
              loading={busyKey === "unload_idle_models"}
              onClick={() =>
                void onRunAction(
                  { action: "unload_idle_models" },
                  "unload_idle_models",
                )
              }
              size="compact"
              tone="secondary"
            >
              {t(m.expertUnloadAllModels)} ({unloadableModelsCount})
            </Button>
          ) : null}
        </div>

        {models.length === 0 ? (
          <p className="py-1.5 text-xs text-muted-foreground">
            {t(m.modelsEmpty)}
          </p>
        ) : (
          <div className="divide-y divide-border/30">
            {models.map((model) => {
              const unloadKey = `unload:${model.modelId}`;
              const iconKind = resolveProcessIcon({
                engine: model.engine,
                modelKind: model.kind,
                name: model.name,
              });
              return (
                <div
                  className="flex items-center justify-between gap-3 py-2 text-[13px]"
                  key={model.modelId}
                >
                  <div className="flex min-w-0 items-center gap-2">
                    <ProcessIcon kind={iconKind} size={16} />
                    <span className="truncate text-foreground">
                      {model.name}
                    </span>
                    <span className="hidden text-xs text-muted-foreground sm:inline">
                      {modelKindLabel(model.kind)}
                    </span>
                  </div>
                  <div className="flex shrink-0 items-center gap-2.5">
                    <span className="font-medium text-foreground tabular-nums">
                      {formatCompactMemory(model.memoryBytes)}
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
                        tone="ghost"
                      >
                        {busyKey === unloadKey
                          ? t(m.unloadingModel)
                          : t(m.unloadModel)}
                      </Button>
                    ) : (
                      <span className="text-[11px] text-muted-foreground">
                        {t(m.cleanupProtectedService)}
                      </span>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* Section 4: Core Services & Allowlisted Safe Restarts */}
      {coreServices.length > 0 ? (
        <section className="px-4 py-3">
          <div className="mb-2 flex items-center justify-between gap-2">
            <span className="text-xs font-medium text-muted-foreground">
              {t(m.cleanupCoreSection)} ({coreServices.length})
            </span>
          </div>
          <div className="divide-y divide-border/30">
            {coreServices.map((svc) => {
              const restartKey = `restart:${svc.id}`;
              const iconKind = resolveProcessIcon({
                labelKey: svc.labelKey,
                name: svc.id,
                source: svc.source,
              });
              return (
                <div
                  className="flex items-center justify-between gap-3 py-2 text-[13px]"
                  key={svc.id}
                >
                  <div className="flex min-w-0 items-center gap-2">
                    <ProcessIcon kind={iconKind} size={16} />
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
                    {svc.pid ? (
                      <span className="hidden font-mono text-[11px] text-muted-foreground tabular-nums sm:inline">
                        PID {svc.pid}
                      </span>
                    ) : null}
                  </div>
                  <div className="flex shrink-0 items-center gap-2.5">
                    <span className="text-xs text-muted-foreground tabular-nums">
                      {svc.memoryBytes === null
                        ? t(m.metricUnavailable)
                        : formatCompactMemory(svc.memoryBytes)}
                    </span>
                    {svc.canRestart && svc.restartServiceId ? (
                      <Button
                        data-testid={`restart-service-${svc.restartServiceId}`}
                        data-voice-risk="never"
                        disabled={busyKey !== null}
                        loading={busyKey === restartKey}
                        onClick={() =>
                          void onRunAction(
                            {
                              action: "restart_core_service",
                              serviceId: svc.restartServiceId!,
                            },
                            restartKey,
                          )
                        }
                        size="compact"
                        tone="ghost"
                      >
                        <Icon icon={RefreshIcon} size={12} />
                        {busyKey === restartKey
                          ? t(m.expertRestartingService)
                          : t(m.expertRestartService)}
                      </Button>
                    ) : (
                      <span className="px-2 text-[11px] text-muted-foreground">
                        {t(m.cleanupProtectedService)}
                      </span>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      ) : null}

      {/* Section 5: Quiet Host Telemetry & Governance */}
      <section className="px-4 py-3">
        <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-xs font-medium text-muted-foreground">
            <span>{t(m.cleanupHostSection)}</span>
            <span className="tabular-nums opacity-75">
              · {formatPressureLabel(host.memoryPressure, t)} · {host.platform}{" "}
              · {host.cpuCores}c
            </span>
          </div>
          <div className="flex items-center gap-1.5">
            <Button
              data-testid="cleanup-open-policy"
              onClick={onOpenPolicy}
              size="compact"
              tone="ghost"
            >
              <Icon icon={SlidersHorizontalIcon} size={13} />
              {t(m.expertPolicyButton)}
            </Button>
            <Button
              data-testid="cleanup-export-snapshot"
              data-voice-risk="never"
              disabled={busyKey !== null}
              loading={busyKey === "export"}
              onClick={() => void onExportSnapshot()}
              size="compact"
              tone="ghost"
            >
              <Icon icon={Download01Icon} size={13} />
              {busyKey === "export"
                ? t(m.expertExporting)
                : t(m.expertExportButton)}
            </Button>
          </div>
        </div>

        <div className="grid grid-cols-2 gap-x-5 gap-y-2.5 text-xs sm:grid-cols-3 lg:grid-cols-5">
          <div>
            <div className="text-[11px] text-muted-foreground">
              {t(m.expertHostPhysical)}
            </div>
            <div className="mt-0.5 font-medium text-foreground tabular-nums">
              {formatShortGigabytes(host.ramUsedBytes)} /{" "}
              {formatShortGigabytes(host.ramTotalBytes)}
            </div>
            <div className="mt-1 h-1 w-full overflow-hidden rounded-full bg-muted/70">
              <div
                className={cn(
                  "h-full rounded-full",
                  resolveHostBarFillClass(host.memoryPressure),
                )}
                style={{ width: `${ramPct}%` }}
              />
            </div>
          </div>

          <div>
            <div className="text-[11px] text-muted-foreground">
              {t(m.expertHostCompressed)}
            </div>
            <div className="mt-0.5 font-medium text-foreground tabular-nums">
              {formatCompactMemory(host.compressedBytes)}
            </div>
            <div className="mt-0.5 text-[11px] text-muted-foreground tabular-nums">
              {t(m.expertHostAvail, {
                size: formatShortGigabytes(host.ramAvailableBytes),
              })}
            </div>
          </div>

          <div>
            <div className="text-[11px] text-muted-foreground">
              {t(m.expertHostSwap)}
            </div>
            <div className="mt-0.5 font-medium text-foreground tabular-nums">
              {formatCompactMemory(host.swapUsedBytes)}
              {host.swapTotalBytes > 0
                ? ` / ${formatShortGigabytes(host.swapTotalBytes)}`
                : ""}
            </div>
            <div className="mt-1 h-1 w-full overflow-hidden rounded-full bg-muted/70">
              <div
                className={cn(
                  "h-full rounded-full",
                  RESOURCE_SWAP_BAR_FILL_CLASS,
                )}
                style={{ width: `${swapPct}%` }}
              />
            </div>
          </div>

          <div>
            <div className="text-[11px] text-muted-foreground">
              {t(m.expertHostLoadAvg)}
            </div>
            <div className="mt-0.5 font-medium text-foreground tabular-nums">
              {host.loadAvg.map((v) => v.toFixed(2)).join(" · ")}
            </div>
            <div className="mt-0.5 text-[11px] text-muted-foreground">
              {t(m.expertHostGuard, {
                mode: formatGuardModeLabel(
                  snapshot.policy.childResourceGuard,
                  t,
                ),
              })}
            </div>
          </div>

          <div>
            <div className="text-[11px] text-muted-foreground">
              {t(m.expertHostBackpressure)}
            </div>
            <div className="mt-0.5 font-medium text-foreground">
              {host.backpressureActive
                ? t(m.expertBackpressureActive)
                : t(m.expertBackpressureIdle)}
            </div>
            <div className="mt-0.5 text-[11px] text-muted-foreground tabular-nums">
              {t(m.expertHostIdleCap, {
                cap: snapshot.policy.sharedResidentIdleCap ?? 6,
                minutes: snapshot.policy.residentIdleTtlMinutes ?? 15,
              })}
            </div>
          </div>
        </div>
      </section>
    </div>
  );
}
