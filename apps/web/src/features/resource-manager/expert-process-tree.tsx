import {
  Activity01Icon,
  ArrowDown01Icon,
  ArrowDown02Icon,
  ArrowRight01Icon,
  ArrowUp02Icon,
  Cancel01Icon,
  CheckmarkCircle01Icon,
  CleanIcon,
  ComputerTerminal01Icon,
  Copy01Icon,
  Delete02Icon,
  Download01Icon,
  InformationCircleIcon,
  Layers01Icon,
  MoreHorizontalIcon,
  PauseIcon,
  PlayIcon,
  RefreshIcon,
  Search01Icon,
  SlidersHorizontalIcon,
  SparklesIcon,
  StopCircleIcon,
} from "@hugeicons/core-free-icons";
import {
  Fragment,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from "react";

import { ActionMenu, type MenuSection } from "@/components/ui/action-menu";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";
import { uxA11yW1Messages as a11y } from "@/i18n/ux-a11y-w1.messages";
import { cn } from "@/lib/cn";

import { ProcessIcon } from "./process-icon";
import { PROCESS_ICON_DISPLAY_NAMES } from "./process-icon-resolver";
import { ResourceCleanupView } from "./resource-cleanup-view";
import {
  formatCompactCpu,
  formatCompactMemory,
  formatElapsedTime,
  formatResourceMemory,
  isValidStartTimeNs,
  resourceStatusToneClass,
  type ResourceActionHandler,
  type ResourceFeedback,
  type ResourceSnapshot,
} from "./resource-manager-client";
import { resourceManagerMessages as m } from "./resource-manager.messages";
import { ResourceMemoryHeader } from "./resource-memory-header";
import {
  buildPtyProcessRows,
  buildResourceTreeRows,
  findProcessNodeByPid,
  type ResourceFilterCategory,
  type ResourceGroupMode,
  type ResourceProcessRow,
  type ResourceSortColumn,
  type ResourceSortDirection,
} from "./resource-tree-model";

type ResourceSubTab = "resources" | "ptys" | "cleanup";

const SUB_TABS: readonly ResourceSubTab[] = ["resources", "ptys", "cleanup"];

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
  const [activeTab, setActiveTab] = useState<ResourceSubTab>("resources");
  const [groupMode, setGroupMode] = useState<ResourceGroupMode>("hierarchy");
  const [filter, setFilter] = useState<ResourceFilterCategory>("all");
  const [searchOpen, setSearchOpen] = useState(false);
  const [search, setSearch] = useState("");
  const [sortCol, setSortCol] = useState<ResourceSortColumn>("rss");
  const [sortDir, setSortDir] = useState<ResourceSortDirection>("desc");
  const [collapsedIds, setCollapsedIds] = useState<Set<string>>(
    () => new Set(),
  );
  const [inspectedRowId, setInspectedRowId] = useState<string | null>(null);
  const [copiedPid, setCopiedPid] = useState<number | null>(null);
  const [confirmKillTarget, setConfirmKillTarget] =
    useState<ConfirmKillTarget | null>(null);
  const [confirmResetNotice, setConfirmResetNotice] = useState<string | null>(
    null,
  );
  const searchInputRef = useRef<HTMLInputElement>(null);
  const tabButtonRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const { summary, processes } = snapshot;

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

  useEffect(() => {
    if (searchOpen) {
      searchInputRef.current?.focus();
    }
  }, [searchOpen]);

  useEffect(() => {
    if (copiedPid === null) return;
    const timer = window.setTimeout(() => setCopiedPid(null), 1500);
    return () => window.clearTimeout(timer);
  }, [copiedPid]);

  const treeRows = useMemo(
    () =>
      buildResourceTreeRows({
        collapsedIds,
        filter,
        groupMode,
        processes,
        search,
        sortCol,
        sortDir,
        t,
      }),
    [collapsedIds, filter, groupMode, processes, search, sortCol, sortDir, t],
  );

  const ptyRows = useMemo(
    () =>
      buildPtyProcessRows({
        processes,
        search,
        sortCol,
        sortDir,
        t,
      }),
    [processes, search, sortCol, sortDir, t],
  );

  const ptyTotalBytes = useMemo(
    () =>
      ptyRows.reduce(
        (sum, row) =>
          sum +
          (row.node.metricsAvailable === false ? 0 : row.displayMemoryBytes),
        0,
      ),
    [ptyRows],
  );

  function toggleCollapse(id: string) {
    setCollapsedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function toggleSort(column: ResourceSortColumn) {
    if (sortCol === column) {
      setSortDir((prev) => (prev === "desc" ? "asc" : "desc"));
    } else {
      setSortCol(column);
      setSortDir("desc");
    }
  }

  function handleTabKeyDown(
    event: KeyboardEvent<HTMLButtonElement>,
    index: number,
  ) {
    let nextIdx: number | undefined;
    if (event.key === "ArrowRight") nextIdx = (index + 1) % SUB_TABS.length;
    else if (event.key === "ArrowLeft")
      nextIdx = (index - 1 + SUB_TABS.length) % SUB_TABS.length;
    else if (event.key === "Home") nextIdx = 0;
    else if (event.key === "End") nextIdx = SUB_TABS.length - 1;
    if (nextIdx === undefined) return;
    event.preventDefault();
    const target = SUB_TABS[nextIdx]!;
    setActiveTab(target);
    tabButtonRefs.current[nextIdx]?.focus();
  }

  function handleCopyPid(pid: number) {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(String(pid)).catch(() => undefined);
    }
    setCopiedPid(pid);
  }

  const groupMenuSections: MenuSection[] = [
    {
      label: t(m.groupSectionView),
      items: [
        {
          id: "group-hierarchy",
          label: t(m.groupByHierarchy),
          checked: groupMode === "hierarchy",
          testId: "group-mode-hierarchy",
          onSelect: () => {
            setGroupMode("hierarchy");
            setActiveTab("resources");
          },
        },
        {
          id: "group-tree",
          label: t(m.groupByTree),
          checked: groupMode === "tree",
          testId: "group-mode-tree",
          onSelect: () => {
            setGroupMode("tree");
            setActiveTab("resources");
          },
        },
        {
          id: "group-flat",
          label: t(m.groupByFlat),
          checked: groupMode === "flat",
          testId: "group-mode-flat",
          onSelect: () => {
            setGroupMode("flat");
            setActiveTab("resources");
          },
        },
      ],
    },
    {
      label: t(m.groupSectionFilter),
      items: [
        {
          id: "filter-all",
          label: `${t(m.expertFilterAll)} (${summary.totalProcessCount})`,
          checked: filter === "all",
          testId: "expert-filter-all",
          onSelect: () => {
            setFilter("all");
            setActiveTab("resources");
          },
        },
        {
          id: "filter-orphans",
          label: `${t(m.expertFilterOrphans)} (${summary.orphanCount})`,
          checked: filter === "orphans",
          testId: "expert-filter-orphans",
          onSelect: () => {
            setFilter("orphans");
            setActiveTab("resources");
          },
        },
        {
          id: "filter-tasks",
          label: `${t(m.expertFilterTasks)} (${summary.activeOperationsCount})`,
          checked: filter === "active_tasks",
          testId: "expert-filter-active_tasks",
          onSelect: () => {
            setFilter("active_tasks");
            setActiveTab("resources");
          },
        },
        {
          id: "filter-models",
          label: `${t(m.expertFilterModels)} (${summary.loadedModelsCount})`,
          checked: filter === "local_models",
          testId: "expert-filter-local_models",
          onSelect: () => {
            setFilter("local_models");
            setActiveTab("resources");
          },
        },
        {
          id: "filter-residents",
          label: `${t(m.expertFilterResidents)} (${summary.parkedResidentsCount})`,
          checked: filter === "parked_residents",
          testId: "expert-filter-parked_residents",
          onSelect: () => {
            setFilter("parked_residents");
            setActiveTab("resources");
          },
        },
        {
          id: "filter-core",
          label: t(m.expertFilterCore),
          checked: filter === "core_engine",
          testId: "expert-filter-core_engine",
          onSelect: () => {
            setFilter("core_engine");
            setActiveTab("resources");
          },
        },
      ],
    },
  ];

  const overflowMenuSections: MenuSection[] = [
    {
      items: [
        {
          id: "relief",
          icon: <Icon icon={CleanIcon} size={14} />,
          label:
            summary.reclaimableEstimateBytes > 0
              ? t(m.oneClickReliefWithSize, {
                  size: formatCompactMemory(summary.reclaimableEstimateBytes),
                })
              : t(m.oneClickRelief),
          disabled: busyKey !== null,
          testId: "expert-one-click-relief",
          voiceRisk: "never",
          onSelect: () => {
            void onRunAction(
              { action: "one_click_relief" },
              "one_click_relief",
            );
          },
        },
        {
          id: "pause-toggle",
          icon: <Icon icon={paused ? PlayIcon : PauseIcon} size={14} />,
          label: paused ? t(m.expertResumeLive) : t(m.expertPauseLive),
          testId: "expert-pause-toggle",
          onSelect: () => onTogglePaused(),
        },
      ],
    },
    {
      items: [
        {
          id: "policy",
          icon: <Icon icon={SlidersHorizontalIcon} size={14} />,
          label: t(m.expertPolicyButton),
          testId: "expert-open-policy",
          onSelect: () => onOpenPolicy(),
        },
        {
          id: "export",
          icon: <Icon icon={Download01Icon} size={14} />,
          label:
            busyKey === "export"
              ? t(m.expertExporting)
              : t(m.expertExportButton),
          disabled: busyKey !== null,
          testId: "expert-export-snapshot",
          voiceRisk: "never",
          onSelect: () => {
            void onExportSnapshot();
          },
        },
        ...(onReturnSimple
          ? [
              {
                id: "return-simple",
                label: t(m.returnToSimpleView),
                separatorBefore: true,
                onSelect: () => onReturnSimple(),
              },
            ]
          : []),
      ],
    },
  ];

  const filterChips: readonly {
    readonly id: ResourceFilterCategory;
    readonly label: string;
    readonly count?: number;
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

  function renderProcessRow(row: ResourceProcessRow) {
    const {
      depth,
      displayLabel,
      displayMemoryBytes,
      hasChildren,
      iconKind,
      node,
      roleLabel,
    } = row;
    const isCollapsed = collapsedIds.has(row.id);
    const isInspected = inspectedRowId === row.id;
    const confirmingKill =
      confirmKillTarget !== null &&
      confirmKillTarget.pid === node.pid &&
      confirmKillTarget.startTimeNs === node.startTimeNs;
    const canTerminateOrKill =
      node.canKill && isValidStartTimeNs(node.startTimeNs);
    const canStopOp =
      node.killScope === "operation" && Boolean(node.operationId);

    return (
      <Fragment key={row.id}>
        <div
          className={cn(
            "group relative grid h-9 grid-cols-[minmax(0,1fr)_52px_74px] items-center px-4 text-[13px] transition-colors hover:bg-app-hover/70",
            isInspected && "bg-app-hover/55",
            node.isOrphan && "bg-[var(--app-status-danger-surface)]/30",
          )}
          data-testid={`process-row-${node.pid}`}
          role="row"
        >
          {/* Name cell: indentation + optional chevron + 16px ProcessIcon + single-line label + hover actions */}
          <div
            className="relative flex min-w-0 items-center gap-2 pr-2"
            role="gridcell"
            style={{ paddingLeft: `${Math.min(depth, 5) * 18}px` }}
          >
            {hasChildren ? (
              <button
                aria-expanded={!isCollapsed}
                aria-label={displayLabel}
                className="-ml-1 flex size-4 shrink-0 cursor-pointer items-center justify-center rounded text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                onClick={(event) => {
                  event.stopPropagation();
                  toggleCollapse(row.id);
                }}
                type="button"
              >
                <Icon
                  icon={isCollapsed ? ArrowRight01Icon : ArrowDown01Icon}
                  size={12}
                />
              </button>
            ) : null}

            <ProcessIcon kind={iconKind} size={16} />

            <button
              aria-expanded={isInspected}
              className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring rounded-sm"
              onClick={() =>
                setInspectedRowId((prev) => (prev === row.id ? null : row.id))
              }
              title={`${displayLabel}${node.commandSummary ? ` — ${node.commandSummary}` : ""} (PID ${node.pid} · ${roleLabel})`}
              type="button"
            >
              <span className="truncate text-foreground">{displayLabel}</span>
              {node.isOrphan ? (
                <span
                  aria-label={roleLabel}
                  className="size-1.5 shrink-0 rounded-full bg-telemetry-bad"
                  title={roleLabel}
                />
              ) : null}
            </button>

            {/* Hover / Focus-Within Row Actions (absolute overlay: zero column shift & zero resting truncation) */}
            <div
              className={cn(
                "pointer-events-none absolute top-1/2 right-1 flex -translate-y-1/2 items-center gap-0.5 rounded-md bg-app-surface/95 px-1 py-0.5 opacity-0 shadow-xs backdrop-blur-xs transition-opacity group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100 focus-within:pointer-events-auto focus-within:opacity-100 [@media(hover:none)]:pointer-events-auto [@media(hover:none)]:opacity-100",
                confirmingKill && "pointer-events-auto opacity-100",
              )}
            >
              {confirmingKill ? (
                <>
                  <Button
                    aria-label={t(a11y.confirmForceKillTarget, {
                      name: displayLabel,
                      pid: node.pid,
                    })}
                    data-testid={`confirm-kill-${node.pid}`}
                    data-voice-risk="never"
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
                    data-voice-close=""
                    onClick={() => setConfirmKillTarget(null)}
                    size="compact"
                    tone="ghost"
                  >
                    {t(m.expertCancel)}
                  </Button>
                </>
              ) : (
                <>
                  {canStopOp ? (
                    <button
                      aria-label={t(a11y.stopTaskTarget, {
                        name: displayLabel,
                      })}
                      className="inline-flex size-8 min-h-8 min-w-8 cursor-pointer items-center justify-center rounded text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40"
                      data-testid={`stop-op-${node.pid}`}
                      data-voice-risk="never"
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
                      title={t(a11y.stopTaskTarget, { name: displayLabel })}
                      type="button"
                    >
                      <Icon icon={StopCircleIcon} size={13} />
                    </button>
                  ) : null}
                  {canTerminateOrKill ? (
                    <>
                      <button
                        aria-label={t(a11y.terminateProcessTarget, {
                          name: displayLabel,
                          pid: node.pid,
                        })}
                        className="inline-flex h-8 min-h-8 min-w-8 cursor-pointer items-center justify-center rounded px-1.5 font-mono text-[10px] font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40"
                        data-testid={`terminate-${node.pid}`}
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
                        title={t(a11y.terminateProcessTarget, {
                          name: displayLabel,
                          pid: node.pid,
                        })}
                        type="button"
                      >
                        TERM
                      </button>
                      <button
                        aria-label={t(a11y.forceKillProcessTarget, {
                          name: displayLabel,
                          pid: node.pid,
                        })}
                        className="inline-flex size-8 min-h-8 min-w-8 cursor-pointer items-center justify-center rounded text-muted-foreground transition-colors hover:bg-[var(--app-status-danger-surface)] hover:text-[var(--app-status-danger-text)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40"
                        data-testid={`force-kill-${node.pid}`}
                        data-voice-risk="never"
                        disabled={busyKey !== null}
                        onClick={() => {
                          setConfirmResetNotice(null);
                          setConfirmKillTarget({
                            pid: node.pid,
                            startTimeNs: node.startTimeNs,
                          });
                        }}
                        title={t(a11y.forceKillProcessTarget, {
                          name: displayLabel,
                          pid: node.pid,
                        })}
                        type="button"
                      >
                        <Icon icon={Delete02Icon} size={13} />
                      </button>
                    </>
                  ) : null}
                  <button
                    aria-label={t(a11y.inspectProcessTarget, {
                      name: displayLabel,
                      pid: node.pid,
                    })}
                    className="inline-flex size-8 min-h-8 min-w-8 cursor-pointer items-center justify-center rounded text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    onClick={() =>
                      setInspectedRowId((prev) =>
                        prev === row.id ? null : row.id,
                      )
                    }
                    title={t(a11y.inspectProcessTarget, {
                      name: displayLabel,
                      pid: node.pid,
                    })}
                    type="button"
                  >
                    <Icon icon={InformationCircleIcon} size={13} />
                  </button>
                </>
              )}
            </div>
          </div>

          {/* CPU column */}
          <div
            className="text-right text-[13px] text-muted-foreground tabular-nums"
            role="gridcell"
          >
            {formatCompactCpu(node.cpuPct, node.metricsAvailable)}
          </div>

          {/* RSS column */}
          <div
            className="text-right text-[13px] font-medium text-foreground tabular-nums"
            role="gridcell"
          >
            {formatCompactMemory(displayMemoryBytes, node.metricsAvailable)}
          </div>
        </div>

        {/* Flush inline detail inspector when row is clicked */}
        {isInspected ? (
          <div
            className="border-y border-border/40 bg-muted/20 px-4 py-2.5 text-xs"
            data-testid={`process-detail-${node.pid}`}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-muted-foreground tabular-nums">
                <span className="inline-flex items-center gap-1.5 text-foreground">
                  <ProcessIcon kind={iconKind} size={14} />
                  <span className="font-medium">
                    {PROCESS_ICON_DISPLAY_NAMES[iconKind]}
                  </span>
                </span>
                <span>
                  {t(m.detailRole)}:{" "}
                  <strong className="font-medium text-foreground">
                    {roleLabel}
                  </strong>
                </span>
                <span className="font-mono text-[11px]">
                  PID {node.pid} · PPID {node.ppid} · PGID {node.pgid}
                </span>
                <span>
                  {t(m.detailSelfMemory)}:{" "}
                  <strong className="font-medium text-foreground">
                    {node.metricsAvailable === false
                      ? t(m.metricUnavailable)
                      : formatResourceMemory(node.memoryBytes)}
                  </strong>
                  {node.subtreeMemoryBytes !== node.memoryBytes
                    ? ` · ${t(m.detailSubtreeMemory)}: ${formatResourceMemory(node.subtreeMemoryBytes)}`
                    : ""}
                </span>
                <span>{formatElapsedTime(node.elapsedMs)}</span>
              </div>

              <div className="flex items-center gap-1.5">
                <Button
                  aria-label={t(a11y.copyPidTarget, {
                    name: displayLabel,
                    pid: node.pid,
                  })}
                  onClick={() => handleCopyPid(node.pid)}
                  size="compact"
                  tone="ghost"
                >
                  <Icon
                    icon={
                      copiedPid === node.pid
                        ? CheckmarkCircle01Icon
                        : Copy01Icon
                    }
                    size={12}
                  />
                  {copiedPid === node.pid ? t(m.copiedPid) : t(m.copyPid)}
                </Button>
                {!canTerminateOrKill && !canStopOp ? (
                  <span className="px-1.5 text-[11px] text-muted-foreground">
                    {t(m.detailProtected)}
                  </span>
                ) : null}
              </div>
            </div>

            {node.commandSummary ? (
              <div className="mt-1.5 break-all rounded-md bg-app-canvas/70 px-2.5 py-1.5 font-mono text-[11px] text-muted-foreground">
                {node.commandSummary}
              </div>
            ) : null}
          </div>
        ) : null}
      </Fragment>
    );
  }

  function renderTableHeader() {
    const cpuActive = sortCol === "cpu";
    const rssActive = sortCol === "rss";
    const arrowIcon = sortDir === "desc" ? ArrowDown02Icon : ArrowUp02Icon;

    return (
      <div
        className="grid grid-cols-[minmax(0,1fr)_52px_74px] items-center border-b border-border/60 px-4 py-2 text-xs font-medium text-muted-foreground select-none"
        role="row"
      >
        <div role="columnheader">{t(m.colName)}</div>
        <div className="flex justify-end" role="columnheader">
          <button
            className={cn(
              "inline-flex cursor-pointer items-center gap-0.5 transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring rounded-sm",
              cpuActive && "text-foreground",
            )}
            data-testid="sort-col-cpu"
            onClick={() => toggleSort("cpu")}
            type="button"
          >
            {cpuActive ? <Icon icon={arrowIcon} size={12} /> : null}
            <span>{t(m.colCpu)}</span>
          </button>
        </div>
        <div className="flex justify-end" role="columnheader">
          <button
            className={cn(
              "inline-flex cursor-pointer items-center gap-0.5 transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring rounded-sm",
              rssActive && "text-foreground",
            )}
            data-testid="sort-col-rss"
            onClick={() => toggleSort("rss")}
            type="button"
          >
            {rssActive ? <Icon icon={arrowIcon} size={12} /> : null}
            <span>{t(m.colRss)}</span>
          </button>
        </div>
      </div>
    );
  }

  const tabsMeta: readonly {
    readonly id: ResourceSubTab;
    readonly icon: typeof Activity01Icon;
    readonly label: string;
    readonly count?: number;
    readonly alertDot?: boolean;
  }[] = [
    { id: "resources", icon: Activity01Icon, label: t(m.subTabResources) },
    {
      id: "ptys",
      icon: ComputerTerminal01Icon,
      label: t(m.subTabPtys),
      count: ptyRows.length > 0 ? ptyRows.length : undefined,
    },
    {
      id: "cleanup",
      icon: SparklesIcon,
      label: t(m.subTabCleanup),
      alertDot: summary.orphanCount > 0,
    },
  ];

  const showFilterStrip =
    activeTab !== "cleanup" &&
    (searchOpen || search.length > 0 || filter !== "all");

  return (
    <div
      className="overflow-hidden rounded-xl border border-border/65 bg-app-surface"
      data-testid="resource-manager-expert-view"
    >
      {/* Flush Top Navigation Bar (Orca Resources aesthetic) */}
      <header className="flex h-11 items-center justify-between gap-1.5 border-b border-border/60 px-2.5 sm:gap-2 sm:px-4">
        <div
          aria-label={t(m.subTabsAria)}
          className="flex h-full min-w-0 items-center gap-0.5 overflow-x-auto sm:gap-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
          role="tablist"
        >
          {tabsMeta.map((tab, index) => {
            const selected = activeTab === tab.id;
            return (
              <button
                aria-selected={selected}
                className={cn(
                  "relative inline-flex h-full shrink-0 cursor-pointer items-center gap-1 px-2 text-[13px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring sm:gap-1.5 sm:px-2.5",
                  selected
                    ? "text-foreground after:absolute after:inset-x-0 after:bottom-0 after:h-[2px] after:bg-foreground"
                    : "text-muted-foreground hover:text-foreground",
                )}
                data-testid={`resource-tab-${tab.id}`}
                key={tab.id}
                onClick={() => setActiveTab(tab.id)}
                onKeyDown={(event) => handleTabKeyDown(event, index)}
                ref={(el) => {
                  tabButtonRefs.current[index] = el;
                }}
                role="tab"
                tabIndex={selected ? 0 : -1}
                type="button"
              >
                <Icon icon={tab.icon} size={15} />
                <span>{tab.label}</span>
                {typeof tab.count === "number" ? (
                  <span className="text-[11px] text-muted-foreground tabular-nums">
                    {tab.count}
                  </span>
                ) : null}
                {tab.alertDot ? (
                  <span
                    aria-hidden="true"
                    className="size-1.5 rounded-full bg-telemetry-warn"
                  />
                ) : null}
              </button>
            );
          })}
        </div>

        {/* Right: Minimal borderless icon buttons */}
        <div className="flex shrink-0 items-center gap-0.5">
          {activeTab !== "cleanup" ? (
            <button
              aria-expanded={searchOpen}
              aria-label={t(m.searchToggleLabel)}
              className={cn(
                "relative inline-flex size-7 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-app-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                (searchOpen || search.length > 0 || filter !== "all") &&
                  "bg-app-hover text-foreground",
              )}
              data-testid="expert-search-toggle"
              onClick={() => setSearchOpen((prev) => !prev)}
              title={t(m.searchToggleLabel)}
              type="button"
            >
              <Icon icon={Search01Icon} size={15} />
            </button>
          ) : null}

          <button
            aria-label={t(m.expertRefresh)}
            className="inline-flex size-7 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-app-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40"
            data-testid="expert-refresh"
            disabled={busyKey !== null}
            onClick={() => void onRefresh()}
            title={t(m.expertRefresh)}
            type="button"
          >
            <Icon icon={RefreshIcon} size={15} />
          </button>

          <ActionMenu
            buttonClassName="inline-flex h-7 cursor-pointer items-center gap-0.5 rounded-md px-1.5 text-muted-foreground transition-colors hover:bg-app-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            buttonTitle={t(m.groupMenuLabel)}
            label={t(m.groupMenuLabel)}
            menuTestId="expert-group-menu-popup"
            sections={groupMenuSections}
            trigger={
              <>
                <Icon icon={Layers01Icon} size={15} />
                <Icon icon={ArrowDown01Icon} size={11} />
              </>
            }
            triggerTestId="expert-group-menu"
          />

          <ActionMenu
            buttonClassName="inline-flex size-7 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-app-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            buttonTitle={t(m.moreOptionsLabel)}
            label={t(m.moreOptionsLabel)}
            menuTestId="expert-more-menu-popup"
            sections={overflowMenuSections}
            trigger={<Icon icon={MoreHorizontalIcon} size={16} />}
            triggerTestId="expert-more-menu"
          />
        </div>
      </header>

      {/* Optional collapsible hairline search & category filter bar */}
      {showFilterStrip ? (
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/60 bg-muted/15 px-4 py-2">
          <div className="relative flex min-w-0 flex-1 items-center sm:max-w-xs">
            <Icon
              className="pointer-events-none absolute left-2 text-muted-foreground"
              icon={Search01Icon}
              size={13}
            />
            <input
              aria-label={t(m.expertSearchPlaceholder)}
              className="h-7 w-full rounded-md border border-border/70 bg-app-canvas pr-7 pl-7 text-xs text-foreground placeholder:text-app-placeholder focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              data-testid="expert-process-search"
              onChange={(event) => setSearch(event.target.value)}
              placeholder={t(m.expertSearchPlaceholder)}
              ref={searchInputRef}
              type="search"
              value={search}
            />
            {search ? (
              <button
                aria-label={t(m.clearSearchLabel)}
                className="absolute right-1.5 inline-flex size-5 cursor-pointer items-center justify-center rounded text-muted-foreground hover:text-foreground"
                onClick={() => setSearch("")}
                type="button"
              >
                <Icon icon={Cancel01Icon} size={12} />
              </button>
            ) : null}
          </div>

          {activeTab === "resources" ? (
            <div className="flex flex-wrap items-center gap-1">
              {filterChips.map((chip) => {
                const active = filter === chip.id;
                return (
                  <button
                    className={cn(
                      "inline-flex h-6 cursor-pointer items-center gap-1 rounded-md px-2 text-[11px] font-medium transition-colors",
                      active
                        ? "bg-foreground text-background"
                        : "text-muted-foreground hover:bg-app-hover hover:text-foreground",
                    )}
                    data-testid={`expert-filter-chip-${chip.id}`}
                    key={chip.id}
                    onClick={() => setFilter(chip.id)}
                    type="button"
                  >
                    <span>{chip.label}</span>
                    {typeof chip.count === "number" ? (
                      <span className="opacity-70 tabular-nums">
                        {chip.count}
                      </span>
                    ) : null}
                  </button>
                );
              })}
            </div>
          ) : null}
        </div>
      ) : null}

      {/* Inline non-intrusive notices */}
      {confirmResetNotice ? (
        <div
          className={cn(
            "border-b px-4 py-2 text-xs tabular-nums",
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
            "border-b px-4 py-2 text-xs tabular-nums",
            resourceStatusToneClass(feedback.tone),
          )}
          role="status"
        >
          {feedback.text}
        </div>
      ) : null}

      {/* TAB 1: RESOURCES */}
      {activeTab === "resources" ? (
        <div data-testid="resource-panel-resources">
          <ResourceMemoryHeader mode="expert" snapshot={snapshot} />

          <div role="treegrid">
            {renderTableHeader()}

            <div className="py-1" role="rowgroup">
              {treeRows.length === 0 ? (
                <div className="px-4 py-10 text-center text-xs text-muted-foreground">
                  {t(m.expertEmptyFiltered)}
                </div>
              ) : (
                treeRows.map((row) => {
                  if (row.kind === "group") {
                    const isCollapsed = collapsedIds.has(row.id);
                    return (
                      <div
                        className="grid h-9 grid-cols-[minmax(0,1fr)_52px_74px] items-center px-4 text-[13px] transition-colors select-none hover:bg-app-hover/70"
                        key={row.id}
                        role="row"
                      >
                        <div
                          className="flex min-w-0 items-center pr-2"
                          role="gridcell"
                          style={{ paddingLeft: `${row.depth * 18}px` }}
                        >
                          <button
                            aria-expanded={!isCollapsed}
                            className="-ml-1 flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-sm py-1 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                            data-testid={`tree-group-${row.id}`}
                            onClick={() => toggleCollapse(row.id)}
                            type="button"
                          >
                            <span className="flex size-4 shrink-0 items-center justify-center text-muted-foreground">
                              <Icon
                                icon={
                                  isCollapsed
                                    ? ArrowRight01Icon
                                    : ArrowDown01Icon
                                }
                                size={13}
                              />
                            </span>
                            <span className="truncate font-medium text-foreground">
                              {row.label}
                            </span>
                            {row.isWarning ? (
                              <span
                                aria-hidden="true"
                                className="size-1.5 shrink-0 rounded-full bg-telemetry-warn"
                              />
                            ) : null}
                          </button>
                        </div>
                        <div
                          className="text-right text-[13px] text-muted-foreground tabular-nums"
                          role="gridcell"
                        >
                          {formatCompactCpu(row.cpuPct)}
                        </div>
                        <div
                          className="text-right text-[13px] font-medium text-foreground tabular-nums"
                          role="gridcell"
                        >
                          {formatCompactMemory(row.memoryBytes)}
                        </div>
                      </div>
                    );
                  }
                  return renderProcessRow(row);
                })
              )}
            </div>
          </div>
        </div>
      ) : null}

      {/* TAB 2: PTYs */}
      {activeTab === "ptys" ? (
        <div data-testid="resource-panel-ptys">
          <div className="flex items-center justify-between gap-3 border-b border-border/60 px-4 py-3">
            <h2 className="text-[14px] font-semibold text-foreground">
              {t(m.ptysHeading)}
            </h2>
            <span className="text-xs text-muted-foreground tabular-nums">
              {t(m.ptysSummary, {
                count: ptyRows.length,
                memory: formatCompactMemory(ptyTotalBytes),
              })}
            </span>
          </div>

          {ptyRows.length === 0 ? (
            <div className="flex flex-col items-center gap-1.5 px-6 py-12 text-center">
              <div className="flex size-9 items-center justify-center rounded-lg bg-muted/60 text-muted-foreground">
                <Icon icon={ComputerTerminal01Icon} size={18} />
              </div>
              <p className="mt-1 text-sm font-medium text-foreground">
                {t(m.ptysEmptyTitle)}
              </p>
              <p className="max-w-sm text-xs leading-relaxed text-muted-foreground">
                {t(m.ptysEmptyBody)}
              </p>
            </div>
          ) : (
            <div role="treegrid">
              {renderTableHeader()}
              <div className="py-1" role="rowgroup">
                {ptyRows.map((row) => renderProcessRow(row))}
              </div>
            </div>
          )}
        </div>
      ) : null}

      {/* TAB 3: CLEANUP */}
      {activeTab === "cleanup" ? (
        <ResourceCleanupView
          busyKey={busyKey}
          onExportSnapshot={onExportSnapshot}
          onOpenPolicy={onOpenPolicy}
          onRunAction={onRunAction}
          snapshot={snapshot}
        />
      ) : null}
    </div>
  );
}
