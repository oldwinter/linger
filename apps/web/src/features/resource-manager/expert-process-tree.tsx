import {
  ArrowDown01Icon,
  ArrowRight01Icon,
  CleanIcon,
  Delete02Icon,
  Download01Icon,
  PauseIcon,
  PlayIcon,
  RefreshIcon,
  Search01Icon,
  SlidersHorizontalIcon,
  StopCircleIcon,
} from "@hugeicons/core-free-icons";
import { useEffect, useMemo, useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Select, SelectItem } from "@/components/ui/select";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import {
  computeUsagePct,
  formatElapsedTime,
  formatResourceMemory,
  formatShortGigabytes,
  isValidStartTimeNs,
  resourceStatusToneClass,
  type ResourceActionHandler,
  type ResourceCategory,
  type ResourceFeedback,
  type ResourceProcessNode,
  type ResourceSnapshot,
} from "./resource-manager-client";
import {
  formatCoreServiceLabel,
  formatGuardModeLabel,
  formatPressureLabel,
  formatProcessNodeLabel,
  formatProcessRoleLabel,
} from "./resource-manager-format";
import { resourceManagerMessages as m } from "./resource-manager.messages";

type FilterCategory = "all" | ResourceCategory;
type SortKey = "memory" | "cpu" | "elapsed" | "pid";

interface FlattenedRow {
  readonly depth: number;
  readonly hasChildren: boolean;
  readonly node: ResourceProcessNode;
}

function matchesSearch(
  node: ResourceProcessNode,
  query: string,
  displayName: string,
  roleLabel: string,
): boolean {
  if (!query) return true;
  const hay = [
    displayName,
    node.name,
    String(node.pid),
    String(node.ppid),
    String(node.pgid),
    roleLabel,
    node.role,
    node.agentId ?? "",
    node.operationId ?? "",
    node.workitemId ?? "",
    node.commandSummary,
  ]
    .join(" ")
    .toLowerCase();
  return hay.includes(query);
}

function matchesCategory(
  node: ResourceProcessNode,
  filter: FilterCategory,
): boolean {
  if (filter === "all") return true;
  if (filter === "orphans") return node.isOrphan || node.category === "orphans";
  return node.category === filter;
}

function filterTree(
  nodes: readonly ResourceProcessNode[],
  filter: FilterCategory,
  query: string,
  resolveDisplay: (node: ResourceProcessNode) => {
    readonly displayName: string;
    readonly roleLabel: string;
  },
): ResourceProcessNode[] {
  const out: ResourceProcessNode[] = [];
  for (const node of nodes) {
    const filteredChildren = node.children
      ? filterTree(node.children, filter, query, resolveDisplay)
      : [];
    const { displayName, roleLabel } = resolveDisplay(node);
    const selfMatches =
      matchesCategory(node, filter) &&
      matchesSearch(node, query, displayName, roleLabel);
    if (selfMatches || filteredChildren.length > 0) {
      out.push({
        ...node,
        children: filteredChildren,
      });
    }
  }
  return out;
}

function sortTree(
  nodes: readonly ResourceProcessNode[],
  sortBy: SortKey,
): ResourceProcessNode[] {
  const sorted = [...nodes].sort((a, b) => {
    if (a.isOrphan !== b.isOrphan) return a.isOrphan ? -1 : 1;
    switch (sortBy) {
      case "cpu":
        return (
          b.cpuPct - a.cpuPct || b.subtreeMemoryBytes - a.subtreeMemoryBytes
        );
      case "elapsed":
        return (
          b.elapsedMs - a.elapsedMs ||
          b.subtreeMemoryBytes - a.subtreeMemoryBytes
        );
      case "pid":
        return a.pid - b.pid;
      default:
        return b.subtreeMemoryBytes - a.subtreeMemoryBytes || a.pid - b.pid;
    }
  });
  return sorted.map((node) => ({
    ...node,
    children: node.children ? sortTree(node.children, sortBy) : [],
  }));
}

function flattenTree(
  nodes: readonly ResourceProcessNode[],
  collapsed: ReadonlySet<number>,
  depth = 0,
): FlattenedRow[] {
  const rows: FlattenedRow[] = [];
  for (const node of nodes) {
    const children = node.children ?? [];
    const hasChildren = children.length > 0;
    rows.push({ depth, hasChildren, node });
    if (hasChildren && !collapsed.has(node.pid)) {
      rows.push(...flattenTree(children, collapsed, depth + 1));
    }
  }
  return rows;
}

function roleBadgeStyle(
  role: ResourceProcessNode["role"],
  isOrphan: boolean,
): string {
  if (isOrphan || role === "orphan") {
    return resourceStatusToneClass("danger");
  }
  switch (role) {
    case "agent":
    case "harness":
      return "border-sky-500/30 bg-sky-500/10 text-sky-700 dark:text-sky-300";
    case "model":
      return "border-indigo-500/30 bg-indigo-500/10 text-indigo-700 dark:text-indigo-300";
    case "resident":
      return "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300";
    case "build":
    case "browser":
      return "border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300";
    default:
      return "border-border bg-muted/60 text-muted-foreground";
  }
}

function findProcessNodeByPid(
  nodes: readonly ResourceProcessNode[],
  pid: number,
): ResourceProcessNode | undefined {
  for (const node of nodes) {
    if (node.pid === pid) return node;
    if (node.children && node.children.length > 0) {
      const found = findProcessNodeByPid(node.children, pid);
      if (found) return found;
    }
  }
  return undefined;
}

interface ConfirmKillTarget {
  readonly pid: number;
  readonly startTimeNs: string;
}

export interface ExpertProcessTreeProps {
  readonly busyKey: string | null;
  readonly feedback: ResourceFeedback | null;
  readonly onExportSnapshot: () => Promise<void>;
  readonly onOpenPolicy: () => void;
  readonly onRefresh: () => Promise<void>;
  readonly onReturnSimple?: () => void;
  readonly onRunAction: ResourceActionHandler;
  readonly onTogglePaused: () => void;
  readonly paused: boolean;
  readonly snapshot: ResourceSnapshot;
}

export function ExpertProcessTree({
  busyKey,
  feedback,
  onExportSnapshot,
  onOpenPolicy,
  onRefresh,
  onReturnSimple,
  onRunAction,
  onTogglePaused,
  paused,
  snapshot,
}: ExpertProcessTreeProps) {
  const t = useT();
  const [filter, setFilter] = useState<FilterCategory>("all");
  const [search, setSearch] = useState("");
  const [sortBy, setSortBy] = useState<SortKey>("memory");
  const [collapsed, setCollapsed] = useState<Set<number>>(() => new Set());
  const [confirmKillTarget, setConfirmKillTarget] =
    useState<ConfirmKillTarget | null>(null);
  const [confirmResetNotice, setConfirmResetNotice] = useState<string | null>(
    null,
  );

  const { host, summary, coreServices, processes } = snapshot;

  // Bind SIGKILL confirmation strictly to (pid, startTimeNs). If the process
  // exits or its PID is reused with a new startTimeNs across 2s polls, cancel
  // confirmation immediately and warn the user.
  useEffect(() => {
    if (!confirmKillTarget) return;
    const current = findProcessNodeByPid(processes, confirmKillTarget.pid);
    if (
      !current ||
      current.startTimeNs !== confirmKillTarget.startTimeNs ||
      !current.canKill
    ) {
      const changedPid = confirmKillTarget.pid;
      setConfirmKillTarget(null);
      setConfirmResetNotice(
        t(m.expertConfirmProcessChanged, { pid: changedPid }),
      );
    }
  }, [confirmKillTarget, processes, t]);
  const ramPct = computeUsagePct(host.ramUsedBytes, host.ramTotalBytes);
  const swapPct = computeUsagePct(host.swapUsedBytes, host.swapTotalBytes);

  const rows = useMemo(() => {
    const query = search.trim().toLowerCase();
    const filtered = filterTree(processes, filter, query, (node) => ({
      displayName: formatProcessNodeLabel(node, t),
      roleLabel: formatProcessRoleLabel(
        node.role,
        node.roleKey,
        node.isOrphan,
        t,
      ),
    }));
    const sorted = sortTree(filtered, sortBy);
    return flattenTree(sorted, collapsed);
  }, [collapsed, filter, processes, search, sortBy, t]);

  function toggleExpand(pid: number) {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(pid)) next.delete(pid);
      else next.add(pid);
      return next;
    });
  }

  const filterChips: readonly {
    readonly id: FilterCategory;
    readonly label: string;
    readonly count?: number;
    readonly danger?: boolean;
  }[] = [
    {
      id: "all",
      label: t(m.expertFilterAll),
      count: summary.totalProcessCount,
    },
    {
      id: "orphans",
      label: t(m.expertFilterOrphans),
      count: summary.orphanCount,
      danger: summary.orphanCount > 0,
    },
    {
      id: "active_tasks",
      label: t(m.expertFilterTasks),
      count: summary.activeOperationsCount,
    },
    {
      id: "local_models",
      label: t(m.expertFilterModels),
      count: summary.loadedModelsCount,
    },
    {
      id: "parked_residents",
      label: t(m.expertFilterResidents),
      count: summary.parkedResidentsCount,
    },
    { id: "core_engine", label: t(m.expertFilterCore) },
  ];

  const pressureBadgeClass = resourceStatusToneClass(
    host.memoryPressure === "critical"
      ? "danger"
      : host.memoryPressure === "warning"
        ? "warning"
        : "success",
  );

  return (
    <div
      className="flex flex-col gap-4"
      data-testid="resource-manager-expert-view"
    >
      {/* Host Telemetry Meter Bar */}
      <section className="rounded-xl border border-border/80 bg-app-surface p-4">
        <div className="flex flex-wrap items-center justify-between gap-2 pb-3">
          <div className="flex flex-wrap items-center gap-2">
            <span
              className={cn(
                "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-medium uppercase tracking-wide",
                pressureBadgeClass,
              )}
            >
              {formatPressureLabel(host.memoryPressure, t)}
            </span>
            <span className="text-xs text-muted-foreground tabular-nums">
              {t(m.expertHostMeta, {
                platform: host.platform,
                cores: host.cpuCores,
              })}{" "}
              <strong className="font-semibold text-foreground">
                {formatResourceMemory(summary.totalLingerXMemoryBytes)}
              </strong>
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            {onReturnSimple ? (
              <Button onClick={onReturnSimple} size="compact" tone="ghost">
                {t(m.returnToSimpleView)}
              </Button>
            ) : null}
            <Button
              data-testid="expert-pause-toggle"
              onClick={onTogglePaused}
              size="compact"
              tone="secondary"
            >
              <Icon icon={paused ? PlayIcon : PauseIcon} size={13} />
              {paused ? t(m.expertResumeLive) : t(m.expertPauseLive)}
            </Button>
            <Button
              disabled={busyKey !== null}
              onClick={() => void onRefresh()}
              size="compact"
              tone="secondary"
            >
              <Icon icon={RefreshIcon} size={13} />
              {t(m.expertRefresh)}
            </Button>
            <Button
              data-testid="expert-open-policy"
              onClick={onOpenPolicy}
              size="compact"
              tone="secondary"
            >
              <Icon icon={SlidersHorizontalIcon} size={13} />
              {t(m.expertPolicyButton)}
            </Button>
            <Button
              data-testid="expert-export-snapshot"
              disabled={busyKey !== null}
              loading={busyKey === "export"}
              onClick={() => void onExportSnapshot()}
              size="compact"
              tone="secondary"
            >
              <Icon icon={Download01Icon} size={13} />
              {busyKey === "export"
                ? t(m.expertExporting)
                : t(m.expertExportButton)}
            </Button>
            <Button
              data-testid="expert-one-click-relief"
              disabled={busyKey !== null}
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
              {t(m.oneClickRelief)}
            </Button>
          </div>
        </div>

        {/* 5-Column Host Telemetry Strip */}
        <div className="grid grid-cols-2 gap-2.5 border-t border-border/60 pt-3 sm:grid-cols-3 lg:grid-cols-5">
          <div className="rounded-lg border border-border/60 bg-muted/25 px-3 py-2">
            <div className="text-[11px] text-muted-foreground">
              {t(m.expertHostPhysical)}
            </div>
            <div className="mt-0.5 font-mono text-sm font-semibold text-foreground tabular-nums">
              {formatShortGigabytes(host.ramUsedBytes)} /{" "}
              {formatShortGigabytes(host.ramTotalBytes)}
            </div>
            <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-muted">
              <div
                className={cn(
                  "h-full rounded-full",
                  host.memoryPressure === "critical"
                    ? "bg-red-500"
                    : host.memoryPressure === "warning"
                      ? "bg-amber-500"
                      : "bg-sky-500",
                )}
                style={{ width: `${ramPct}%` }}
              />
            </div>
          </div>

          <div className="rounded-lg border border-border/60 bg-muted/25 px-3 py-2">
            <div className="text-[11px] text-muted-foreground">
              {t(m.expertHostCompressed)}
            </div>
            <div className="mt-0.5 font-mono text-sm font-semibold text-foreground tabular-nums">
              {formatResourceMemory(host.compressedBytes)}
            </div>
            <div className="mt-1 text-[11px] text-muted-foreground tabular-nums">
              {t(m.expertHostAvail, {
                size: formatShortGigabytes(host.ramAvailableBytes),
              })}
            </div>
          </div>

          <div className="rounded-lg border border-border/60 bg-muted/25 px-3 py-2">
            <div className="text-[11px] text-muted-foreground">
              {t(m.expertHostSwap)}
            </div>
            <div className="mt-0.5 font-mono text-sm font-semibold text-foreground tabular-nums">
              {formatResourceMemory(host.swapUsedBytes)}
              {host.swapTotalBytes > 0
                ? ` / ${formatShortGigabytes(host.swapTotalBytes)}`
                : ""}
            </div>
            <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-muted">
              <div
                className="h-full rounded-full bg-amber-500/80"
                style={{ width: `${swapPct}%` }}
              />
            </div>
          </div>

          <div className="rounded-lg border border-border/60 bg-muted/25 px-3 py-2">
            <div className="text-[11px] text-muted-foreground">
              {t(m.expertHostLoadAvg)}
            </div>
            <div className="mt-0.5 font-mono text-sm font-semibold text-foreground tabular-nums">
              {host.loadAvg.map((v) => v.toFixed(2)).join(" · ")}
            </div>
            <div className="mt-1 text-[11px] text-muted-foreground tabular-nums">
              {t(m.expertHostGuard, {
                mode: formatGuardModeLabel(
                  snapshot.policy.childResourceGuard,
                  t,
                ),
              })}
            </div>
          </div>

          <div className="rounded-lg border border-border/60 bg-muted/25 px-3 py-2">
            <div className="text-[11px] text-muted-foreground">
              {t(m.expertHostBackpressure)}
            </div>
            <div className="mt-0.5 text-sm font-semibold text-foreground">
              {host.backpressureActive
                ? t(m.expertBackpressureActive)
                : t(m.expertBackpressureIdle)}
            </div>
            <div className="mt-1 text-[11px] text-muted-foreground tabular-nums">
              {t(m.expertHostIdleCap, {
                cap: snapshot.policy.sharedResidentIdleCap ?? 6,
                minutes: snapshot.policy.residentIdleTtlMinutes ?? 15,
              })}
            </div>
          </div>
        </div>

        {confirmResetNotice ? (
          <div
            className={cn(
              "mt-3 rounded-lg border px-3 py-2 text-xs",
              resourceStatusToneClass("warning"),
            )}
            data-testid="confirm-kill-reset-notice"
            role="status"
          >
            {confirmResetNotice}
          </div>
        ) : null}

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

      {/* Core Services Strip with Whitelisted Safe Restarts */}
      {coreServices.length > 0 ? (
        <section className="rounded-xl border border-border/80 bg-app-surface p-4">
          <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
              {t(m.expertCoreServicesTitle)}
            </h3>
            <div className="flex flex-wrap items-center gap-1.5">
              {summary.orphanCount > 0 ? (
                <Button
                  disabled={busyKey !== null}
                  onClick={() =>
                    void onRunAction({ action: "reap_orphans" }, "reap_orphans")
                  }
                  size="compact"
                  tone="secondary"
                >
                  {t(m.orphansCleanNow)} ({summary.orphanCount})
                </Button>
              ) : null}
              {summary.parkedResidentsCount > 0 ? (
                <Button
                  disabled={busyKey !== null}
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
              {summary.loadedModelsCount > 0 ? (
                <Button
                  disabled={busyKey !== null}
                  onClick={() =>
                    void onRunAction(
                      { action: "unload_idle_models" },
                      "unload_idle_models",
                    )
                  }
                  size="compact"
                  tone="secondary"
                >
                  {t(m.expertUnloadAllModels)} ({summary.loadedModelsCount})
                </Button>
              ) : null}
            </div>
          </div>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
            {coreServices.map((svc) => {
              const restartKey = `restart:${svc.id}`;
              return (
                <div
                  className="flex items-center justify-between gap-2 rounded-lg border border-border/60 bg-muted/20 px-3 py-2"
                  key={svc.id}
                >
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5">
                      <span
                        aria-hidden="true"
                        className={cn(
                          "h-1.5 w-1.5 shrink-0 rounded-full",
                          svc.running ? "bg-emerald-500" : "bg-red-500",
                        )}
                      />
                      <span className="truncate text-xs font-medium text-foreground">
                        {formatCoreServiceLabel(svc, t)}
                      </span>
                    </div>
                    <div className="mt-0.5 font-mono text-[11px] text-muted-foreground tabular-nums">
                      {svc.pid ? `PID ${svc.pid} · ` : ""}
                      {svc.memoryBytes === null
                        ? t(m.metricUnavailable)
                        : formatResourceMemory(svc.memoryBytes)}{" "}
                      ·{" "}
                      {svc.running
                        ? t(m.expertServiceRunning)
                        : t(m.expertServiceStopped)}
                    </div>
                  </div>
                  {svc.canRestart && svc.restartServiceId ? (
                    <Button
                      data-testid={`restart-service-${svc.restartServiceId}`}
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
                      {busyKey === restartKey
                        ? t(m.expertRestartingService)
                        : t(m.expertRestartService)}
                    </Button>
                  ) : null}
                </div>
              );
            })}
          </div>
        </section>
      ) : null}

      {/* Filter, Search, Sort + Expandable Process Tree Table */}
      <section className="overflow-hidden rounded-xl border border-border/80 bg-app-surface">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/70 p-3">
          <div className="flex flex-wrap items-center gap-1.5">
            {filterChips.map((chip) => {
              const active = filter === chip.id;
              return (
                <button
                  className={cn(
                    "inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-full border px-2.5 text-xs font-medium transition-colors",
                    active
                      ? "border-foreground/30 bg-foreground text-background"
                      : chip.danger
                        ? resourceStatusToneClass("danger")
                        : "border-border/80 bg-muted/30 text-muted-foreground hover:bg-app-hover hover:text-foreground",
                  )}
                  data-testid={`expert-filter-${chip.id}`}
                  key={chip.id}
                  onClick={() => setFilter(chip.id)}
                  type="button"
                >
                  <span>{chip.label}</span>
                  {typeof chip.count === "number" ? (
                    <span className="font-mono text-[11px] opacity-80 tabular-nums">
                      {chip.count}
                    </span>
                  ) : null}
                </button>
              );
            })}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <div className="relative flex items-center">
              <Icon
                className="pointer-events-none absolute left-2.5 text-muted-foreground"
                icon={Search01Icon}
                size={13}
              />
              <input
                aria-label={t(m.expertSearchPlaceholder)}
                className="h-8 w-56 rounded-lg border border-border bg-app-canvas pr-2.5 pl-8 text-xs text-foreground placeholder:text-app-placeholder focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                data-testid="expert-process-search"
                onChange={(event) => setSearch(event.target.value)}
                placeholder={t(m.expertSearchPlaceholder)}
                type="search"
                value={search}
              />
            </div>

            <Select
              aria-label={t(m.expertSortLabel)}
              className="h-8 text-xs"
              onValueChange={(value) => setSortBy(value as SortKey)}
              value={sortBy}
              variant="pill"
            >
              <SelectItem value="memory">{t(m.expertSortMemory)}</SelectItem>
              <SelectItem value="cpu">{t(m.expertSortCpu)}</SelectItem>
              <SelectItem value="elapsed">{t(m.expertSortElapsed)}</SelectItem>
              <SelectItem value="pid">{t(m.expertSortPid)}</SelectItem>
            </Select>
          </div>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full min-w-[760px] border-collapse text-left text-xs">
            <thead>
              <tr className="border-b border-border/70 bg-muted/25 text-[11px] font-medium text-muted-foreground">
                <th className="px-3 py-2">{t(m.expertColProcess)}</th>
                <th className="px-3 py-2 font-mono">{t(m.expertColIds)}</th>
                <th className="px-3 py-2 text-right font-mono">
                  {t(m.expertColMemory)}
                </th>
                <th className="px-3 py-2 text-right font-mono">
                  {t(m.expertColCpu)}
                </th>
                <th className="px-3 py-2 text-right font-mono">
                  {t(m.expertColElapsed)}
                </th>
                <th className="px-3 py-2 text-right">
                  {t(m.expertColActions)}
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border/50">
              {rows.length === 0 ? (
                <tr>
                  <td
                    className="px-4 py-8 text-center text-xs text-muted-foreground"
                    colSpan={6}
                  >
                    {t(m.expertEmptyFiltered)}
                  </td>
                </tr>
              ) : (
                rows.map(({ depth, hasChildren, node }) => {
                  const isCollapsed = collapsed.has(node.pid);
                  const confirmingKill =
                    confirmKillTarget !== null &&
                    confirmKillTarget.pid === node.pid &&
                    confirmKillTarget.startTimeNs === node.startTimeNs;
                  return (
                    <tr
                      className={cn(
                        "transition-colors hover:bg-app-hover/60",
                        node.isOrphan
                          ? "bg-[var(--app-status-danger-surface)]/40"
                          : "",
                      )}
                      data-testid={`process-row-${node.pid}`}
                      key={`${node.source}-${node.pid}-${node.startTimeNs}`}
                    >
                      <td className="max-w-[340px] px-3 py-2">
                        <div
                          className="flex items-start gap-1.5"
                          style={{
                            paddingLeft: `${Math.min(depth, 5) * 16}px`,
                          }}
                        >
                          {hasChildren ? (
                            <button
                              aria-expanded={!isCollapsed}
                              aria-label={formatProcessNodeLabel(node, t)}
                              className="mt-0.5 flex h-4 w-4 shrink-0 cursor-pointer items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground"
                              onClick={() => toggleExpand(node.pid)}
                              type="button"
                            >
                              <Icon
                                icon={
                                  isCollapsed
                                    ? ArrowRight01Icon
                                    : ArrowDown01Icon
                                }
                                size={12}
                              />
                            </button>
                          ) : (
                            <span className="inline-block h-4 w-4 shrink-0" />
                          )}
                          <div className="min-w-0">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="truncate font-medium text-foreground">
                                {formatProcessNodeLabel(node, t)}
                              </span>
                              <span
                                className={cn(
                                  "rounded border px-1.5 py-0.5 font-mono text-[10px] font-medium uppercase",
                                  roleBadgeStyle(node.role, node.isOrphan),
                                )}
                              >
                                {formatProcessRoleLabel(
                                  node.role,
                                  node.roleKey,
                                  node.isOrphan,
                                  t,
                                )}
                              </span>
                              {node.workitemId ? (
                                <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
                                  {node.workitemId}
                                </span>
                              ) : null}
                            </div>
                            {node.commandSummary ? (
                              <div
                                className="mt-0.5 truncate font-mono text-[11px] text-muted-foreground"
                                title={node.commandSummary}
                              >
                                {node.commandSummary}
                              </div>
                            ) : null}
                          </div>
                        </div>
                      </td>

                      <td className="whitespace-nowrap px-3 py-2 font-mono text-[11px] text-muted-foreground tabular-nums">
                        {node.pid} / {node.ppid} / {node.pgid}
                      </td>

                      <td className="whitespace-nowrap px-3 py-2 text-right font-mono tabular-nums">
                        {node.metricsAvailable === false ? (
                          <div className="text-muted-foreground">
                            {t(m.metricUnavailable)}
                          </div>
                        ) : (
                          <>
                            <div className="font-semibold text-foreground">
                              {formatResourceMemory(node.subtreeMemoryBytes)}
                            </div>
                            {node.subtreeMemoryBytes !== node.memoryBytes ? (
                              <div className="text-[10px] text-muted-foreground">
                                {formatResourceMemory(node.memoryBytes)}
                              </div>
                            ) : null}
                          </>
                        )}
                      </td>

                      <td className="whitespace-nowrap px-3 py-2 text-right font-mono text-foreground tabular-nums">
                        {node.metricsAvailable === false
                          ? t(m.metricUnavailable)
                          : `${node.cpuPct.toFixed(1)}%`}
                      </td>

                      <td className="whitespace-nowrap px-3 py-2 text-right font-mono text-muted-foreground tabular-nums">
                        {formatElapsedTime(node.elapsedMs)}
                      </td>

                      <td className="whitespace-nowrap px-3 py-2 text-right">
                        <div className="inline-flex items-center justify-end gap-1">
                          {node.killScope === "operation" &&
                          node.operationId ? (
                            <Button
                              disabled={busyKey !== null}
                              onClick={() =>
                                void onRunAction(
                                  {
                                    action: "stop_operation",
                                    operationId: node.operationId!,
                                  },
                                  `stop:${node.operationId}`,
                                )
                              }
                              size="compact"
                              tone="secondary"
                            >
                              <Icon icon={StopCircleIcon} size={12} />
                              {t(m.expertActionStopTask)}
                            </Button>
                          ) : null}

                          {node.canKill &&
                          isValidStartTimeNs(node.startTimeNs) ? (
                            confirmingKill ? (
                              <>
                                <Button
                                  data-testid={`confirm-kill-${node.pid}`}
                                  disabled={busyKey !== null}
                                  onClick={() => {
                                    const locked = confirmKillTarget;
                                    setConfirmKillTarget(null);
                                    if (!locked) return;
                                    void onRunAction(
                                      {
                                        action: "kill_tree",
                                        pid: locked.pid,
                                        startTimeNs: locked.startTimeNs,
                                      },
                                      `kill:${locked.pid}`,
                                    );
                                  }}
                                  size="compact"
                                  tone="danger"
                                >
                                  {t(m.expertConfirmForceKill)}
                                </Button>
                                <Button
                                  onClick={() => setConfirmKillTarget(null)}
                                  size="compact"
                                  tone="ghost"
                                >
                                  {t(m.expertCancel)}
                                </Button>
                              </>
                            ) : (
                              <>
                                <Button
                                  data-testid={`terminate-${node.pid}`}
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
                                  title={t(m.expertActionTerminate)}
                                >
                                  SIGTERM
                                </Button>
                                <Button
                                  data-testid={`force-kill-${node.pid}`}
                                  disabled={busyKey !== null}
                                  onClick={() => {
                                    setConfirmResetNotice(null);
                                    setConfirmKillTarget({
                                      pid: node.pid,
                                      startTimeNs: node.startTimeNs,
                                    });
                                  }}
                                  size="compact"
                                  tone="ghost"
                                  title={t(m.expertActionForceKill)}
                                >
                                  <Icon icon={Delete02Icon} size={13} />
                                </Button>
                              </>
                            )
                          ) : null}
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
