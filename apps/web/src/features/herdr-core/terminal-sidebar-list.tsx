import {
  Alert01Icon,
  Archive02Icon,
  BellIcon,
  BellOffIcon,
  Cancel01Icon,
  ClipboardCopyIcon,
  CloudServerIcon,
  ComputerTerminal01Icon,
  FilterHorizontalIcon,
  Folder01Icon,
  LaptopIcon,
  Layers01Icon,
  PinIcon,
  PinOffIcon,
  Search01Icon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import {
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
} from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";
import { uxA11yW2Messages as uxa } from "@/i18n/ux-a11y-w2.messages";
import { compactAriaTarget } from "@/lib/aria-target";
import { cn } from "@/lib/cn";

import {
  CrossSessionSearchResults,
  useCrossSessionSearch,
} from "./alma-ux-lingerx/cross-session-search";
import { herdrCoreUxMessages as ux } from "./alma-ux-lingerx/herdr-core-ux.messages";
import { SidebarHealthBadge } from "./alma-ux-lingerx/pane-health-banner";
import {
  PaneMutePinBadges,
  SleepingPaneBadge,
} from "./alma-ux-lingerx/sleep-settings-panel";
import {
  hasArchiveFeature,
  hasSearchFeature,
  sortNodesPinnedFirst,
} from "./alma-ux-lingerx/wave-3a-capabilities";
import type { HerdrCoreClient } from "./api";
import { herdrCoreMessages as m } from "./herdr-core.messages";
import { HerdrCoreStatusPill } from "./status-pill";
import {
  buildTerminalTree,
  extractMachineName,
  flattenTerminalTree,
  formatSpaceDisplayLabel,
  groupTerminalsBySpace,
  isMachineConnected,
  isMachineNeedsLogin,
  isOpaqueSpaceId,
  terminalCurrentCwd,
  terminalDisplayName,
  terminalStatusWord,
  type FormattedSpaceDisplay,
  type TerminalFilterCriteria,
  type TerminalTreeNode,
} from "./tree";
import type {
  HerdrAppParsedDoc,
  HerdrCoreMachine,
  HerdrCoreSearchHit,
  HerdrCoreStatusResponse,
  HerdrCoreTerminal,
} from "./types";
import { useHerdrClipboard } from "./use-herdr-clipboard";

interface TerminalSidebarListProps {
  readonly terminals: readonly HerdrCoreTerminal[];
  readonly allTerminals?: readonly HerdrCoreTerminal[];
  readonly machines: readonly HerdrCoreMachine[];
  readonly herdrAppDoc: HerdrAppParsedDoc;
  readonly filters: TerminalFilterCriteria;
  readonly groupBySpace: boolean;
  readonly selectedAddress: string | null;
  readonly roomId?: string;
  readonly client?: HerdrCoreClient;
  readonly status?: HerdrCoreStatusResponse | null;
  readonly simple?: boolean;
  readonly syncingAddress?: string | null;
  readonly quickKeyBusyAddress?: string | null;
  readonly mutatingMuteAddress?: string | null;
  readonly mutatingPinAddress?: string | null;
  readonly archivingAddress?: string | null;
  readonly onFiltersChange: (patch: Partial<TerminalFilterCriteria>) => void;
  readonly onGroupBySpaceChange: (value: boolean) => void;
  readonly onSelect: (address: string) => void;
  readonly writableAddress?: string;
  readonly onQuickKeys?: (
    terminal: HerdrCoreTerminal,
    keys: readonly string[],
  ) => Promise<void> | void;
  readonly onSyncToSpace: (
    terminal: HerdrCoreTerminal,
    spaceName: string,
  ) => Promise<void> | void;
  readonly onToggleMute?: (terminal: HerdrCoreTerminal) => Promise<void> | void;
  readonly onTogglePin?: (terminal: HerdrCoreTerminal) => Promise<void> | void;
  readonly onArchiveTerminal?: (
    terminal: HerdrCoreTerminal,
  ) => Promise<void> | void;
  readonly onOpenArchiveDrawer?: (
    triggerEl?: HTMLElement | null,
    entryId?: string | null,
  ) => void;
}

type SidebarGroupMode = "tree" | "status" | "time" | "space";

interface SidebarBucket {
  readonly id: string;
  readonly label: string;
  readonly nodes: readonly TerminalTreeNode[];
}

function classifyStatusBucket(
  terminal: HerdrCoreTerminal,
): "needs_you" | "working" | "done" {
  if (terminal.state !== "live") return "done";
  const word = terminalStatusWord(terminal);
  if (word === "blocked" || word === "error") return "needs_you";
  if (word === "working" || word === "running") return "working";
  return "done";
}

function classifyTimeBucket(
  terminal: HerdrCoreTerminal,
  nowMs: number,
): "today" | "yesterday" | "previous_7_days" | "earlier" {
  const ts =
    typeof terminal.status_ms === "number" && terminal.status_ms > 0
      ? terminal.status_ms
      : terminal.created_ms;
  const now = new Date(nowMs);
  const startOfToday = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate(),
  ).getTime();
  const startOfYesterday = startOfToday - 86_400_000;
  const startOf7Days = startOfToday - 7 * 86_400_000;
  if (ts >= startOfToday) return "today";
  if (ts >= startOfYesterday) return "yesterday";
  if (ts >= startOf7Days) return "previous_7_days";
  return "earlier";
}

function resolveSpaceDisplay(
  terminal: HerdrCoreTerminal,
  doc: HerdrAppParsedDoc,
): FormattedSpaceDisplay | null {
  const labelSpace =
    typeof terminal.labels?.["herdr.space"] === "string"
      ? terminal.labels["herdr.space"].trim()
      : "";
  if (labelSpace) {
    const matched = doc.spaces.find((s) => s.id === labelSpace);
    return formatSpaceDisplayLabel(matched?.name ?? labelSpace, terminal);
  }
  for (const space of doc.spaces) {
    if (space.tabs.some((tab) => tab.terminal === terminal.address)) {
      return formatSpaceDisplayLabel(space.name, terminal);
    }
  }
  return null;
}

export function TerminalSidebarList({
  terminals,
  allTerminals,
  machines,
  herdrAppDoc,
  filters,
  groupBySpace,
  selectedAddress,
  roomId,
  client,
  status = null,
  simple = false,
  syncingAddress,
  quickKeyBusyAddress,
  mutatingMuteAddress,
  mutatingPinAddress,
  archivingAddress,
  onFiltersChange,
  onGroupBySpaceChange,
  onSelect,
  onQuickKeys,
  writableAddress,
  onSyncToSpace,
  onToggleMute,
  onTogglePin,
  onArchiveTerminal,
  onOpenArchiveDrawer,
}: TerminalSidebarListProps) {
  const t = useT();
  const [adoptingAddress, setAdoptingAddress] = useState<string | null>(null);
  const [spaceInput, setSpaceInput] = useState("");
  const searchRef = useRef<HTMLInputElement>(null);
  const [searchScope, setSearchScope] = useState<"full_text" | "names">(
    "full_text",
  );
  const canSearchFullText = Boolean(
    hasSearchFeature(status) && typeof client?.searchSessions === "function",
  );
  const canArchive = hasArchiveFeature(status);
  const canMutePin = hasSearchFeature(status);
  const crossSearch = useCrossSessionSearch({
    client,
    enabled: canSearchFullText && searchScope === "full_text",
    query: filters.search,
    simple,
  });
  const [showExtraFilters, setShowExtraFilters] = useState(
    Boolean(filters.workItemId.trim()),
  );
  const [viewMode, setViewMode] = useState<SidebarGroupMode>(() =>
    groupBySpace ? "space" : "tree",
  );
  const effectiveViewMode: SidebarGroupMode = groupBySpace
    ? "space"
    : viewMode === "space"
      ? "tree"
      : viewMode;
  const addressCopy = useHerdrClipboard();

  const sourceList = allTerminals ?? terminals;
  const statusCounts = useMemo(() => {
    let blocked = 0;
    let working = 0;
    let error = 0;
    let liveTotal = 0;
    for (const term of sourceList) {
      if (term.state !== "live") continue;
      liveTotal += 1;
      const word = terminalStatusWord(term);
      if (word === "blocked") blocked += 1;
      else if (word === "working") working += 1;
      else if (word === "error") error += 1;
    }
    return { blocked, working, error, liveTotal };
  }, [sourceList]);

  const blockedVisible = useMemo(
    () =>
      terminals.filter(
        (term) =>
          term.state === "live" && terminalStatusWord(term) === "blocked",
      ),
    [terminals],
  );

  const treeNodes = useMemo(() => buildTerminalTree(terminals), [terminals]);
  const flatNodes = useMemo(
    () => sortNodesPinnedFirst(flattenTerminalTree(treeNodes)),
    [treeNodes],
  );
  const spaceGroups = useMemo(
    () =>
      effectiveViewMode === "space"
        ? groupTerminalsBySpace(terminals, herdrAppDoc)
        : null,
    [effectiveViewMode, herdrAppDoc, terminals],
  );
  const statusBuckets = useMemo<readonly SidebarBucket[] | null>(() => {
    if (effectiveViewMode !== "status") return null;
    const needsYou: TerminalTreeNode[] = [];
    const working: TerminalTreeNode[] = [];
    const done: TerminalTreeNode[] = [];
    for (const node of flatNodes) {
      const bucket = classifyStatusBucket(node.terminal);
      if (bucket === "needs_you") needsYou.push(node);
      else if (bucket === "working") working.push(node);
      else done.push(node);
    }
    const ordered: SidebarBucket[] = [];
    if (needsYou.length > 0) {
      const rankedNeedsYou = sortNodesPinnedFirst(
        [...needsYou].sort((a, b) => {
          const aBlocked = terminalStatusWord(a.terminal) === "blocked" ? 0 : 1;
          const bBlocked = terminalStatusWord(b.terminal) === "blocked" ? 0 : 1;
          return aBlocked - bBlocked;
        }),
      );
      ordered.push({
        id: "needs_you",
        label: t(ux.sidebarStatusNeedsYou),
        nodes: rankedNeedsYou,
      });
    }
    if (working.length > 0) {
      ordered.push({
        id: "working",
        label: t(ux.sidebarStatusWorking),
        nodes: sortNodesPinnedFirst(working),
      });
    }
    if (done.length > 0) {
      ordered.push({
        id: "done",
        label: t(ux.sidebarStatusDone),
        nodes: sortNodesPinnedFirst(done),
      });
    }
    return ordered;
  }, [effectiveViewMode, flatNodes, t]);

  const timeBuckets = useMemo<readonly SidebarBucket[] | null>(() => {
    if (effectiveViewMode !== "time") return null;
    const nowMs = Date.now();
    const sorted = [...flatNodes].sort((a, b) => {
      const tsA =
        typeof a.terminal.status_ms === "number" && a.terminal.status_ms > 0
          ? a.terminal.status_ms
          : a.terminal.created_ms;
      const tsB =
        typeof b.terminal.status_ms === "number" && b.terminal.status_ms > 0
          ? b.terminal.status_ms
          : b.terminal.created_ms;
      return tsB - tsA;
    });
    const today: TerminalTreeNode[] = [];
    const yesterday: TerminalTreeNode[] = [];
    const prev7: TerminalTreeNode[] = [];
    const earlier: TerminalTreeNode[] = [];
    for (const node of sorted) {
      const bucket = classifyTimeBucket(node.terminal, nowMs);
      if (bucket === "today") today.push(node);
      else if (bucket === "yesterday") yesterday.push(node);
      else if (bucket === "previous_7_days") prev7.push(node);
      else earlier.push(node);
    }
    const ordered: SidebarBucket[] = [];
    if (today.length > 0) {
      ordered.push({
        id: "today",
        label: t(ux.sidebarTimeToday),
        nodes: today,
      });
    }
    if (yesterday.length > 0) {
      ordered.push({
        id: "yesterday",
        label: t(ux.sidebarTimeYesterday),
        nodes: yesterday,
      });
    }
    if (prev7.length > 0) {
      ordered.push({
        id: "previous_7_days",
        label: t(ux.sidebarTimePrevious7Days),
        nodes: prev7,
      });
    }
    if (earlier.length > 0) {
      ordered.push({
        id: "earlier",
        label: t(ux.sidebarTimeEarlier),
        nodes: earlier,
      });
    }
    return ordered;
  }, [effectiveViewMode, flatNodes, t]);

  function selectGroupMode(next: SidebarGroupMode) {
    setViewMode(next);
    if (next === "space") {
      if (!groupBySpace) onGroupBySpaceChange(true);
    } else if (groupBySpace) {
      onGroupBySpaceChange(false);
    }
  }

  function openAdopt(terminal: HerdrCoreTerminal) {
    setAdoptingAddress(terminal.address);
    const resolved = resolveSpaceDisplay(terminal, herdrAppDoc);
    setSpaceInput(
      (resolved && !resolved.title ? resolved.label : null) ??
        herdrAppDoc.spaces.find((s) => !isOpaqueSpaceId(s.name))?.name ??
        "",
    );
  }

  function submitAdopt(
    event: FormEvent<HTMLFormElement>,
    terminal: HerdrCoreTerminal,
  ) {
    event.preventDefault();
    const target = spaceInput.trim();
    if (!target) return;
    void Promise.resolve(onSyncToSpace(terminal, target)).finally(() => {
      setAdoptingAddress(null);
      setSpaceInput("");
    });
  }

  function handleCopyAddress(address: string) {
    addressCopy.copy(address);
  }

  function handleOpenSearchHit(hit: HerdrCoreSearchHit) {
    if (hit.archive_id && onOpenArchiveDrawer) {
      onOpenArchiveDrawer(searchRef.current, hit.archive_id);
      return;
    }
    if (hit.address) {
      onFiltersChange({
        search: "",
        status: "all",
        machine: "all",
        roomOnly: false,
      });
      crossSearch.clear();
      onSelect(hit.address);
    }
  }

  function handleSearchKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    const showHits =
      canSearchFullText &&
      searchScope === "full_text" &&
      filters.search.trim().length > 0;
    if (event.key === "ArrowDown" && showHits && crossSearch.hits.length > 0) {
      event.preventDefault();
      crossSearch.setActiveIndex(
        (prev) => (prev + 1) % crossSearch.hits.length,
      );
      return;
    }
    if (event.key === "ArrowUp" && showHits && crossSearch.hits.length > 0) {
      event.preventDefault();
      crossSearch.setActiveIndex(
        (prev) =>
          (prev - 1 + crossSearch.hits.length) % crossSearch.hits.length,
      );
      return;
    }
    if (event.key === "Enter" && showHits && crossSearch.hits.length > 0) {
      const selectedHit = crossSearch.hits[crossSearch.activeIndex];
      if (selectedHit) {
        event.preventDefault();
        handleOpenSearchHit(selectedHit);
      }
      return;
    }
    if (event.key === "Escape" && filters.search) {
      event.preventDefault();
      event.stopPropagation();
      onFiltersChange({ search: "" });
      crossSearch.clear();
    }
  }

  const onlyFinished = sourceList.length > 0 && statusCounts.liveTotal === 0;
  const hasFilters =
    (onlyFinished && !filters.showFinished) ||
    filters.search !== "" ||
    filters.workItemId !== "" ||
    filters.machine !== "all" ||
    filters.status !== "all";
  const hasRoomHiddenLive =
    !hasFilters &&
    Boolean(roomId) &&
    filters.roomOnly &&
    flatNodes.length === 0 &&
    statusCounts.liveTotal > 0;

  return (
    <div
      className="flex min-h-0 flex-1 flex-col gap-2"
      data-testid="herdr-terminal-list"
    >
      {/* Machine filter bar (shown when remote machines exist or a remote filter is active) */}
      {machines.length > 0 || filters.machine !== "all" ? (
        <div
          aria-label={t(m.launchMachineLabel)}
          className="flex flex-wrap items-center gap-1"
          role="group"
        >
          <MachineFilterChip
            active={filters.machine === "all"}
            label={t(m.allMachines)}
            onClick={() => onFiltersChange({ machine: "all" })}
          />
          <MachineFilterChip
            active={filters.machine === "local"}
            icon={LaptopIcon}
            label={t(m.localMachine)}
            onClick={() => onFiltersChange({ machine: "local" })}
          />
          {machines.map((machine) => (
            <MachineFilterChip
              active={filters.machine === machine.name}
              icon={CloudServerIcon}
              key={machine.name}
              label={machine.name}
              needsLogin={isMachineNeedsLogin(machine)}
              offline={!isMachineConnected(machine)}
              onClick={() => onFiltersChange({ machine: machine.name })}
            />
          ))}
        </div>
      ) : null}

      {/* Search + status + scope filters */}
      <div className="flex flex-col gap-1.5">
        <div className="flex items-center gap-1.5">
          <div className="relative min-w-0 flex-1">
            <Icon
              className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-muted-foreground"
              icon={Search01Icon}
              size={13}
            />
            <input
              aria-label={
                canSearchFullText && searchScope === "full_text"
                  ? t(ux.searchFullTextPlaceholder)
                  : t(m.searchPlaceholder)
              }
              className="h-8 w-full rounded-lg border border-border bg-card pl-7 pr-8 text-xs text-foreground placeholder:text-app-placeholder focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [&::-webkit-search-cancel-button]:hidden"
              onChange={(event) =>
                onFiltersChange({ search: event.target.value })
              }
              onKeyDown={handleSearchKeyDown}
              placeholder={
                canSearchFullText && searchScope === "full_text"
                  ? t(ux.searchFullTextPlaceholder)
                  : t(m.searchPlaceholder)
              }
              ref={searchRef}
              type="search"
              value={filters.search}
            />
            {filters.search ? (
              <button
                aria-label={t(m.clearSearch)}
                className="absolute inset-y-0 right-0 inline-flex w-8 items-center justify-center rounded-lg text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                onClick={() => {
                  onFiltersChange({ search: "" });
                  crossSearch.clear();
                  searchRef.current?.focus();
                }}
                type="button"
              >
                <Icon icon={Cancel01Icon} size={14} />
              </button>
            ) : null}
          </div>
          <button
            aria-expanded={showExtraFilters}
            aria-label={t(m.moreFilters)}
            className={cn(
              "inline-flex h-8 shrink-0 items-center gap-1 rounded-lg border px-2 text-[11px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
              showExtraFilters || filters.workItemId.trim()
                ? "border-foreground bg-foreground text-background"
                : "border-border bg-card text-muted-foreground hover:text-foreground",
            )}
            onClick={() => setShowExtraFilters((v) => !v)}
            title={t(m.moreFilters)}
            type="button"
          >
            <Icon icon={FilterHorizontalIcon} size={13} />
          </button>
        </div>

        {canSearchFullText ? (
          <div className="flex flex-col gap-1.5">
            <div
              aria-label={t(ux.searchModeToggleLabel)}
              className="inline-flex w-fit items-center rounded-md border border-border bg-muted/40 p-0.5"
              data-testid="herdr-search-mode-switcher"
              role="group"
            >
              {(
                [
                  { id: "full_text", label: t(ux.searchModeFullText) },
                  { id: "names", label: t(ux.searchModeNames) },
                ] as const
              ).map((opt) => (
                <button
                  aria-pressed={searchScope === opt.id}
                  className={cn(
                    "rounded px-1.5 py-0.5 text-[10px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    searchScope === opt.id
                      ? "bg-card text-foreground shadow-outline"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                  data-testid={`herdr-search-mode-${opt.id}`}
                  key={opt.id}
                  onClick={() => setSearchScope(opt.id)}
                  type="button"
                >
                  {opt.label}
                </button>
              ))}
            </div>
            {searchScope === "full_text" && filters.search.trim().length > 0 ? (
              <CrossSessionSearchResults
                activeIndex={crossSearch.activeIndex}
                error={crossSearch.error}
                hits={crossSearch.hits}
                loading={crossSearch.loading}
                onHoverIndex={crossSearch.setActiveIndex}
                onOpenHit={handleOpenSearchHit}
                query={filters.search}
              />
            ) : null}
          </div>
        ) : null}

        {/* Status filter chips */}
        <div className="flex flex-wrap items-center gap-1" role="group">
          <StatusFilterChip
            active={filters.status === "all"}
            label={t(m.filterStatusAll)}
            onClick={() => onFiltersChange({ status: "all" })}
          />
          <StatusFilterChip
            active={filters.status === "blocked"}
            count={statusCounts.blocked}
            label={t(m.filterStatusBlocked)}
            onClick={() =>
              onFiltersChange({
                status: filters.status === "blocked" ? "all" : "blocked",
              })
            }
            tone={statusCounts.blocked > 0 ? "warning" : "neutral"}
          />
          <StatusFilterChip
            active={filters.status === "working"}
            count={statusCounts.working}
            label={t(m.filterStatusWorking)}
            onClick={() =>
              onFiltersChange({
                status: filters.status === "working" ? "all" : "working",
              })
            }
            tone={statusCounts.working > 0 ? "info" : "neutral"}
          />
          {statusCounts.error > 0 || filters.status === "error" ? (
            <StatusFilterChip
              active={filters.status === "error"}
              count={statusCounts.error}
              label={t(m.filterStatusError)}
              onClick={() =>
                onFiltersChange({
                  status: filters.status === "error" ? "all" : "error",
                })
              }
              tone="danger"
            />
          ) : null}
        </div>

        {/* Scope row */}
        <div className="flex flex-wrap items-center gap-1.5">
          {roomId ? (
            <button
              aria-pressed={filters.roomOnly}
              className={cn(
                "rounded-md border px-2 py-0.5 text-[11px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                filters.roomOnly
                  ? "border-foreground bg-foreground text-background"
                  : "border-border bg-card text-muted-foreground hover:text-foreground",
              )}
              onClick={() => onFiltersChange({ roomOnly: !filters.roomOnly })}
              type="button"
            >
              {filters.roomOnly ? t(m.filterRoomOnly) : t(m.filterAllRooms)}
            </button>
          ) : null}

          <div
            aria-label={t(ux.sidebarGroupModeLabel)}
            className="inline-flex items-center rounded-md border border-border bg-muted/40 p-0.5"
            data-testid="herdr-sidebar-group-switcher"
            role="group"
          >
            {(
              [
                { id: "tree", label: t(ux.sidebarGroupFlat) },
                { id: "status", label: t(ux.sidebarGroupStatus) },
                { id: "time", label: t(ux.sidebarGroupTime) },
              ] as const
            ).map((option) => (
              <button
                aria-pressed={effectiveViewMode === option.id}
                className={cn(
                  "rounded px-1.5 py-0.5 text-[10px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  effectiveViewMode === option.id
                    ? "bg-card text-foreground shadow-outline"
                    : "text-muted-foreground hover:text-foreground",
                )}
                data-testid={`herdr-sidebar-group-${option.id}`}
                key={option.id}
                onClick={() => selectGroupMode(option.id)}
                type="button"
              >
                {option.label}
              </button>
            ))}
          </div>

          <button
            aria-pressed={effectiveViewMode === "space"}
            className={cn(
              "inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
              effectiveViewMode === "space"
                ? "border-foreground bg-foreground text-background"
                : "border-border bg-card text-muted-foreground hover:text-foreground",
            )}
            onClick={() =>
              selectGroupMode(effectiveViewMode === "space" ? "tree" : "space")
            }
            type="button"
          >
            <Icon icon={Layers01Icon} size={11} />
            <span>{t(m.groupBySpace)}</span>
          </button>

          <label className="ml-auto flex cursor-pointer items-center gap-1 text-[11px] text-muted-foreground">
            <input
              checked={filters.showFinished}
              className="size-3 rounded border-border"
              onChange={(event) =>
                onFiltersChange({ showFinished: event.target.checked })
              }
              type="checkbox"
            />
            <span>{t(m.showFinished)}</span>
          </label>
        </div>

        {showExtraFilters ? (
          <input
            aria-label={t(m.filterWorkItemPlaceholder)}
            className="h-7 w-full rounded-lg border border-border bg-card px-2.5 text-xs text-foreground placeholder:text-app-placeholder focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            onChange={(event) =>
              onFiltersChange({ workItemId: event.target.value })
            }
            placeholder={t(m.filterWorkItemPlaceholder)}
            type="text"
            value={filters.workItemId}
          />
        ) : null}
      </div>

      {/* Pinned Blocked Attention Strip for immediate 1-click approval */}
      {blockedVisible.length > 0 && effectiveViewMode !== "status" ? (
        <div
          className="flex flex-col gap-1.5 rounded-xl border border-[var(--app-status-warning-border)] bg-[var(--app-status-warning-surface)]/75 p-2"
          data-testid="herdr-pinned-blocked"
        >
          <div className="flex items-center gap-1 text-[11px] font-semibold text-[var(--app-status-warning-text)]">
            <Icon icon={Alert01Icon} size={12} />
            <span>{t(m.pinnedAttention)}</span>
            <span className="ml-auto tabular-nums">
              {blockedVisible.length}
            </span>
          </div>
          <div className="flex flex-col gap-1.5">
            {blockedVisible.map((term) => {
              const busy = quickKeyBusyAddress === term.address;
              return (
                <div
                  className="flex flex-col gap-1 rounded-lg border border-[var(--app-status-warning-border)] bg-card/90 p-1.5"
                  key={`pinned:${term.address}`}
                >
                  <button
                    className="flex min-w-0 items-center justify-between gap-1.5 text-left text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    onClick={() => onSelect(term.address)}
                    type="button"
                  >
                    <span className="truncate font-semibold text-foreground">
                      {terminalDisplayName(term)}
                    </span>
                    <span className="shrink-0 font-mono text-[10px] text-muted-foreground">
                      {term.address}
                    </span>
                  </button>
                  {term.status?.msg ? (
                    <p className="line-clamp-2 text-[11px] leading-snug text-muted-foreground">
                      {term.status.msg}
                    </p>
                  ) : null}
                  {onQuickKeys && writableAddress === term.address ? (
                    <div className="flex flex-wrap items-center gap-1 pt-0.5">
                      <Button
                        aria-label={`${t(m.approveYes)} — ${terminalDisplayName(term)}`}
                        data-voice-risk="never"
                        disabled={busy}
                        onClick={() => void onQuickKeys(term, ["y", "enter"])}
                        size="compact"
                        tone="primary"
                      >
                        <span>{t(m.approveYes)}</span>
                      </Button>
                      <Button
                        aria-label={`Enter — ${terminalDisplayName(term)}`}
                        data-voice-risk="never"
                        disabled={busy}
                        onClick={() => void onQuickKeys(term, ["enter"])}
                        size="compact"
                        tone="secondary"
                      >
                        <span className="font-mono">Enter</span>
                      </Button>
                      <Button
                        aria-label={`Esc — ${terminalDisplayName(term)}`}
                        data-voice-risk="never"
                        disabled={busy}
                        onClick={() => void onQuickKeys(term, ["esc"])}
                        size="compact"
                        tone="ghost"
                      >
                        <span className="font-mono">Esc</span>
                      </Button>
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
        </div>
      ) : null}

      {/* Terminal tree / space groups */}
      <div className="workspace-scrollbar min-h-0 flex-1 overflow-y-auto pr-0.5">
        {flatNodes.length === 0 ? (
          <div className="flex flex-col items-center gap-2 rounded-xl border border-dashed border-border px-3 py-6 text-center">
            <p className="text-xs font-medium text-foreground">
              {t(m.emptyListTitle)}
            </p>
            <p className="text-[11px] text-muted-foreground">
              {hasRoomHiddenLive
                ? t(m.outsideRoomHint, { count: statusCounts.liveTotal })
                : t(m.emptyListBody)}
            </p>
            {hasFilters || filters.roomOnly ? (
              <Button
                onClick={() => {
                  onFiltersChange({
                    search: "",
                    workItemId: "",
                    machine: "all",
                    status: "all",
                    roomOnly: false,
                    showFinished: onlyFinished || filters.showFinished,
                  });
                  searchRef.current?.focus();
                }}
                size="compact"
                tone="secondary"
              >
                {t(hasRoomHiddenLive ? m.showAllTerminals : m.clearFilters)}
              </Button>
            ) : null}
          </div>
        ) : statusBuckets || timeBuckets ? (
          <div
            className="flex flex-col gap-3"
            data-testid={
              statusBuckets
                ? "herdr-sidebar-status-groups"
                : "herdr-sidebar-time-groups"
            }
          >
            {(statusBuckets ?? timeBuckets ?? []).map((bucket) => (
              <section
                aria-label={bucket.label}
                className="flex flex-col gap-1"
                data-group-bucket={bucket.id}
                key={bucket.id}
              >
                <div className="flex items-center justify-between gap-1.5 px-1 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                  <span
                    className={cn(
                      "truncate",
                      bucket.id === "needs_you" &&
                        "text-[var(--app-status-warning-text)]",
                    )}
                  >
                    {bucket.label}
                  </span>
                  <span className="tabular-nums opacity-75">
                    {bucket.nodes.length}
                  </span>
                </div>
                <ul className="m-0 flex list-none flex-col gap-1.5 p-0">
                  {bucket.nodes.map((node) => (
                    <TerminalRowItem
                      adopting={adoptingAddress === node.terminal.address}
                      archiving={archivingAddress === node.terminal.address}
                      canArchive={Boolean(canArchive && onArchiveTerminal)}
                      canMutePin={Boolean(
                        canMutePin && (onToggleMute || onTogglePin),
                      )}
                      copied={
                        addressCopy.state.status === "copied" &&
                        addressCopy.state.target === node.terminal.address
                      }
                      copyFailed={
                        addressCopy.state.status === "failed" &&
                        addressCopy.state.target === node.terminal.address
                      }
                      herdrAppDoc={herdrAppDoc}
                      key={node.terminal.address}
                      mutatingMute={
                        mutatingMuteAddress === node.terminal.address
                      }
                      mutatingPin={mutatingPinAddress === node.terminal.address}
                      node={node}
                      onArchive={
                        onArchiveTerminal
                          ? () => void onArchiveTerminal(node.terminal)
                          : undefined
                      }
                      onCancelAdopt={() => setAdoptingAddress(null)}
                      onCopyAddress={() =>
                        handleCopyAddress(node.terminal.address)
                      }
                      onOpenAdopt={() => openAdopt(node.terminal)}
                      onSelect={() => onSelect(node.terminal.address)}
                      onSpaceInputChange={setSpaceInput}
                      onSubmitAdopt={(event) =>
                        submitAdopt(event, node.terminal)
                      }
                      onToggleMute={
                        onToggleMute
                          ? () => void onToggleMute(node.terminal)
                          : undefined
                      }
                      onTogglePin={
                        onTogglePin
                          ? () => void onTogglePin(node.terminal)
                          : undefined
                      }
                      roomId={roomId}
                      selected={selectedAddress === node.terminal.address}
                      spaceInput={spaceInput}
                      syncing={syncingAddress === node.terminal.address}
                    />
                  ))}
                </ul>
              </section>
            ))}
          </div>
        ) : spaceGroups ? (
          <div className="flex flex-col gap-3">
            {spaceGroups.map((group) => (
              <section
                aria-label={group.spaceName ?? t(m.unassignedSpace)}
                className="flex flex-col gap-1"
                key={group.spaceId ?? "__unassigned__"}
              >
                <div className="flex items-center gap-1.5 px-1 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                  <Icon icon={Layers01Icon} size={12} />
                  <span className="truncate" title={group.spaceTitle}>
                    {group.spaceName ?? t(m.unassignedSpace)}
                  </span>
                  <span className="tabular-nums opacity-70">
                    {flattenTerminalTree(group.nodes).length}
                  </span>
                </div>
                <ul className="m-0 flex list-none flex-col gap-1.5 p-0">
                  {sortNodesPinnedFirst(flattenTerminalTree(group.nodes)).map(
                    (node) => (
                      <TerminalRowItem
                        adopting={adoptingAddress === node.terminal.address}
                        archiving={archivingAddress === node.terminal.address}
                        canArchive={Boolean(canArchive && onArchiveTerminal)}
                        canMutePin={Boolean(
                          canMutePin && (onToggleMute || onTogglePin),
                        )}
                        copied={
                          addressCopy.state.status === "copied" &&
                          addressCopy.state.target === node.terminal.address
                        }
                        copyFailed={
                          addressCopy.state.status === "failed" &&
                          addressCopy.state.target === node.terminal.address
                        }
                        herdrAppDoc={herdrAppDoc}
                        key={node.terminal.address}
                        mutatingMute={
                          mutatingMuteAddress === node.terminal.address
                        }
                        mutatingPin={
                          mutatingPinAddress === node.terminal.address
                        }
                        node={node}
                        onArchive={
                          onArchiveTerminal
                            ? () => void onArchiveTerminal(node.terminal)
                            : undefined
                        }
                        onCancelAdopt={() => setAdoptingAddress(null)}
                        onCopyAddress={() =>
                          handleCopyAddress(node.terminal.address)
                        }
                        onOpenAdopt={() => openAdopt(node.terminal)}
                        onSelect={() => onSelect(node.terminal.address)}
                        onSpaceInputChange={setSpaceInput}
                        onSubmitAdopt={(event) =>
                          submitAdopt(event, node.terminal)
                        }
                        onToggleMute={
                          onToggleMute
                            ? () => void onToggleMute(node.terminal)
                            : undefined
                        }
                        onTogglePin={
                          onTogglePin
                            ? () => void onTogglePin(node.terminal)
                            : undefined
                        }
                        roomId={roomId}
                        selected={selectedAddress === node.terminal.address}
                        spaceInput={spaceInput}
                        syncing={syncingAddress === node.terminal.address}
                      />
                    ),
                  )}
                </ul>
              </section>
            ))}
          </div>
        ) : (
          <ul className="m-0 flex list-none flex-col gap-1.5 p-0">
            {flatNodes.map((node) => (
              <TerminalRowItem
                adopting={adoptingAddress === node.terminal.address}
                archiving={archivingAddress === node.terminal.address}
                canArchive={Boolean(canArchive && onArchiveTerminal)}
                canMutePin={Boolean(
                  canMutePin && (onToggleMute || onTogglePin),
                )}
                copied={
                  addressCopy.state.status === "copied" &&
                  addressCopy.state.target === node.terminal.address
                }
                copyFailed={
                  addressCopy.state.status === "failed" &&
                  addressCopy.state.target === node.terminal.address
                }
                herdrAppDoc={herdrAppDoc}
                key={node.terminal.address}
                mutatingMute={mutatingMuteAddress === node.terminal.address}
                mutatingPin={mutatingPinAddress === node.terminal.address}
                node={node}
                onArchive={
                  onArchiveTerminal
                    ? () => void onArchiveTerminal(node.terminal)
                    : undefined
                }
                onCancelAdopt={() => setAdoptingAddress(null)}
                onCopyAddress={() => handleCopyAddress(node.terminal.address)}
                onOpenAdopt={() => openAdopt(node.terminal)}
                onSelect={() => onSelect(node.terminal.address)}
                onSpaceInputChange={setSpaceInput}
                onSubmitAdopt={(event) => submitAdopt(event, node.terminal)}
                onToggleMute={
                  onToggleMute
                    ? () => void onToggleMute(node.terminal)
                    : undefined
                }
                onTogglePin={
                  onTogglePin
                    ? () => void onTogglePin(node.terminal)
                    : undefined
                }
                roomId={roomId}
                selected={selectedAddress === node.terminal.address}
                spaceInput={spaceInput}
                syncing={syncingAddress === node.terminal.address}
              />
            ))}
          </ul>
        )}
      </div>

      {canArchive && onOpenArchiveDrawer ? (
        <div className="shrink-0 border-t border-border pt-2">
          <button
            className="flex w-full items-center justify-between gap-2 rounded-lg border border-border bg-card px-2.5 py-1.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-muted/50 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            data-testid="herdr-archive-drawer-trigger"
            onClick={(event) => onOpenArchiveDrawer(event.currentTarget, null)}
            type="button"
          >
            <span className="inline-flex min-w-0 items-center gap-1.5">
              <Icon className="shrink-0" icon={Archive02Icon} size={13} />
              <span className="truncate">{t(ux.archiveDrawerTrigger)}</span>
            </span>
          </button>
        </div>
      ) : null}
    </div>
  );
}

function StatusFilterChip({
  active,
  count,
  label,
  tone = "neutral",
  onClick,
}: {
  readonly active: boolean;
  readonly count?: number;
  readonly label: string;
  readonly tone?: "neutral" | "info" | "warning" | "danger";
  readonly onClick: () => void;
}) {
  const inactiveTone =
    tone === "warning"
      ? "border-[var(--app-status-warning-border)] bg-[var(--app-status-warning-surface)]/50 text-[var(--app-status-warning-text)]"
      : tone === "danger"
        ? "border-[var(--app-status-danger-border)] bg-[var(--app-status-danger-surface)]/50 text-[var(--app-status-danger-text)]"
        : tone === "info"
          ? "border-[var(--app-card-info-border)] bg-[var(--app-card-info-surface)]/50 text-[var(--app-card-info-text)]"
          : "border-border bg-card text-muted-foreground hover:text-foreground";
  return (
    <button
      aria-pressed={active}
      className={cn(
        "inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
        active
          ? "border-foreground bg-foreground text-background"
          : inactiveTone,
      )}
      onClick={onClick}
      type="button"
    >
      <span>{label}</span>
      {typeof count === "number" && count > 0 ? (
        <span className="tabular-nums opacity-80">{count}</span>
      ) : null}
    </button>
  );
}

function MachineFilterChip({
  active,
  icon,
  label,
  offline = false,
  needsLogin = false,
  onClick,
}: {
  readonly active: boolean;
  readonly icon?: typeof LaptopIcon;
  readonly label: string;
  readonly offline?: boolean;
  readonly needsLogin?: boolean;
  readonly onClick: () => void;
}) {
  const t = useT();
  return (
    <button
      aria-pressed={active}
      className={cn(
        "inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
        active
          ? "border-foreground bg-foreground text-background"
          : "border-border bg-card text-muted-foreground hover:text-foreground",
      )}
      onClick={onClick}
      type="button"
    >
      {icon ? <Icon icon={icon} size={12} /> : null}
      <span>{label}</span>
      {needsLogin ? (
        <span className="text-[10px] text-[var(--app-status-warning-text)]">
          ({t(m.machineNeedsLogin)})
        </span>
      ) : offline ? (
        <span className="text-[10px] opacity-60">({t(m.machineOffline)})</span>
      ) : null}
    </button>
  );
}

function TerminalRowItem({
  node,
  herdrAppDoc,
  roomId,
  selected,
  copied,
  copyFailed,
  adopting,
  spaceInput,
  syncing,
  canMutePin,
  canArchive,
  mutatingMute,
  mutatingPin,
  archiving,
  onSelect,
  onCopyAddress,
  onOpenAdopt,
  onCancelAdopt,
  onSpaceInputChange,
  onSubmitAdopt,
  onToggleMute,
  onTogglePin,
  onArchive,
}: {
  readonly node: TerminalTreeNode;
  readonly herdrAppDoc: HerdrAppParsedDoc;
  readonly roomId?: string;
  readonly selected: boolean;
  readonly copied: boolean;
  readonly copyFailed: boolean;
  readonly adopting: boolean;
  readonly spaceInput: string;
  readonly syncing: boolean;
  readonly canMutePin: boolean;
  readonly canArchive: boolean;
  readonly mutatingMute: boolean;
  readonly mutatingPin: boolean;
  readonly archiving: boolean;
  readonly onSelect: () => void;
  readonly onCopyAddress: () => void;
  readonly onOpenAdopt: () => void;
  readonly onCancelAdopt: () => void;
  readonly onSpaceInputChange: (value: string) => void;
  readonly onSubmitAdopt: (event: FormEvent<HTMLFormElement>) => void;
  readonly onToggleMute?: () => void;
  readonly onTogglePin?: () => void;
  readonly onArchive?: () => void;
}) {
  const t = useT();
  const { terminal, depth, descendantCount } = node;
  const displayName = terminalDisplayName(terminal);
  const isBlocked =
    terminal.state === "live" && terminalStatusWord(terminal) === "blocked";
  const machine = extractMachineName(terminal.address);
  const cwd = terminalCurrentCwd(terminal);
  const spaceDisplay = resolveSpaceDisplay(terminal, herdrAppDoc);
  const workItem = terminal.labels?.["linger.work_item"]?.trim();
  const boundRoom = terminal.labels?.["linger.room"]?.trim();
  const safeTerminalName = compactAriaTarget(
    terminalDisplayName(terminal) || terminal.address,
  );

  return (
    <li
      className={cn(
        "rounded-xl border transition-colors",
        selected
          ? "border-foreground/35 bg-muted/75 shadow-outline"
          : isBlocked
            ? "border-[var(--app-status-warning-border)] bg-[var(--app-status-warning-surface)]/40 hover:bg-[var(--app-status-warning-surface)]/70"
            : "border-border bg-card hover:bg-muted/40",
      )}
      data-herdr-address={terminal.address}
      data-herdr-depth={depth}
      style={
        depth > 0 ? { marginLeft: `${Math.min(depth, 4) * 12}px` } : undefined
      }
    >
      <div className="flex flex-col gap-1.5 p-2">
        <div className="flex items-start justify-between gap-1.5">
          <button
            aria-current={selected ? "true" : undefined}
            className="flex min-w-0 flex-1 flex-col gap-1 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            onClick={onSelect}
            type="button"
          >
            <div className="flex min-w-0 items-center gap-1.5">
              <Icon
                className="shrink-0 text-muted-foreground"
                icon={ComputerTerminal01Icon}
                size={13}
              />
              <span className="truncate text-xs font-semibold text-foreground">
                {displayName}
              </span>
              <PaneMutePinBadges
                muted={terminal.muted}
                pinned={terminal.pinned}
              />
              {machine !== "local" ? (
                <span className="shrink-0 rounded bg-muted px-1 py-0.2 text-[10px] font-medium text-muted-foreground">
                  {machine}
                </span>
              ) : null}
            </div>
            <div className="flex flex-wrap items-center gap-1">
              <HerdrCoreStatusPill terminal={terminal} />
              {terminal.sleeping ? <SleepingPaneBadge /> : null}
              {terminal.state === "live" ? (
                <SidebarHealthBadge health={terminal.health} />
              ) : null}
            </div>
          </button>

          <div className="flex shrink-0 flex-col items-end gap-0.5">
            <button
              aria-label={
                copied
                  ? t(m.addressCopied, { address: terminal.address })
                  : t(m.copyAddress, { address: terminal.address })
              }
              className="inline-flex shrink-0 items-center gap-1 rounded-md border border-transparent px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground transition-colors hover:border-border hover:bg-card hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              onClick={onCopyAddress}
              title={t(m.copyAddress, { address: terminal.address })}
              type="button"
            >
              <span>{terminal.address}</span>
              <Icon icon={copied ? Tick02Icon : ClipboardCopyIcon} size={10} />
            </button>
            {copyFailed ? (
              <span
                className="text-[10px] font-medium text-app-danger"
                role="alert"
              >
                {t(commonMessages.copyFailed)}
              </span>
            ) : null}
          </div>
        </div>

        {/* Metadata row: template, work item, room badge, cwd, sub-agents */}
        <div className="flex flex-wrap items-center gap-1 text-[10px] text-muted-foreground">
          {terminal.template ? (
            <span className="rounded bg-muted px-1.5 py-0.5 font-medium text-foreground">
              {terminal.template}
            </span>
          ) : null}
          {workItem ? (
            <span className="rounded bg-[var(--app-card-info-surface)] px-1.5 py-0.5 font-mono font-medium text-[var(--app-card-info-text)]">
              {workItem}
            </span>
          ) : null}
          {boundRoom && (!roomId || boundRoom !== roomId) ? (
            <span className="rounded bg-muted px-1.5 py-0.5 font-medium text-muted-foreground">
              {t(m.roomBoundBadge)}
            </span>
          ) : null}
          {descendantCount > 0 ? (
            <span className="rounded bg-muted px-1.5 py-0.5 font-medium text-foreground tabular-nums">
              {t(m.subAgentCount, { count: descendantCount })}
            </span>
          ) : null}
          {cwd ? (
            <span
              className="inline-flex min-w-0 max-w-full items-center gap-1 truncate font-mono"
              title={cwd}
            >
              <Icon className="shrink-0" icon={Folder01Icon} size={10} />
              <span className="truncate">{cwd}</span>
            </span>
          ) : null}
        </div>

        {/* Compact Space badge / inline adopt form */}
        {adopting ? (
          <form
            className="flex w-full items-center gap-1 pt-0.5"
            onSubmit={onSubmitAdopt}
          >
            <input
              aria-label={t(m.syncSpacePlaceholder)}
              className="h-6 min-w-0 flex-1 rounded border border-border bg-card px-1.5 text-[11px] text-foreground placeholder:text-app-placeholder focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
              onChange={(event) => onSpaceInputChange(event.target.value)}
              placeholder={t(m.syncSpacePlaceholder)}
              type="text"
              value={spaceInput}
            />
            <Button
              aria-label={
                safeTerminalName
                  ? t(uxa.confirmTerminalSpaceTarget, {
                      name: safeTerminalName,
                    })
                  : undefined
              }
              loading={syncing}
              size="compact"
              tone="primary"
              type="submit"
            >
              {t(m.syncSpaceConfirm)}
            </Button>
            <Button
              aria-label={
                safeTerminalName
                  ? t(uxa.cancelTerminalSpaceTarget, {
                      name: safeTerminalName,
                    })
                  : undefined
              }
              data-voice-close
              onClick={onCancelAdopt}
              size="compact"
              tone="ghost"
            >
              {t(m.launchCancel)}
            </Button>
          </form>
        ) : (
          <div className="flex items-center justify-between gap-1 pt-0.5">
            <button
              aria-label={
                safeTerminalName
                  ? t(
                      spaceDisplay
                        ? uxa.changeTerminalSpaceTarget
                        : uxa.syncTerminalSpaceTarget,
                      { name: safeTerminalName },
                    )
                  : undefined
              }
              className="inline-flex min-w-0 max-w-full items-center gap-1 text-[10px] text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
              onClick={onOpenAdopt}
              title={spaceDisplay?.title}
              type="button"
            >
              <Icon className="shrink-0" icon={Layers01Icon} size={10} />
              <span className="truncate">
                {spaceDisplay
                  ? t(m.syncedToSpace, { space: spaceDisplay.label })
                  : t(m.syncToSpace)}
              </span>
            </button>

            {canMutePin || canArchive ? (
              <div className="flex shrink-0 items-center gap-0.5">
                {canMutePin && onTogglePin ? (
                  <button
                    aria-label={t(
                      terminal.pinned ? ux.paneUnpinTarget : ux.panePinTarget,
                      { target: displayName },
                    )}
                    aria-pressed={Boolean(terminal.pinned)}
                    className={cn(
                      "inline-flex size-5 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-50",
                      terminal.pinned && "text-foreground",
                    )}
                    data-testid={`herdr-sidebar-pin-${terminal.address}`}
                    data-voice-risk="never"
                    disabled={mutatingPin}
                    onClick={onTogglePin}
                    title={t(
                      terminal.pinned ? ux.paneUnpinAction : ux.panePinAction,
                    )}
                    type="button"
                  >
                    <Icon
                      icon={terminal.pinned ? PinOffIcon : PinIcon}
                      size={11}
                    />
                  </button>
                ) : null}
                {canMutePin && onToggleMute ? (
                  <button
                    aria-label={t(
                      terminal.muted ? ux.paneUnmuteTarget : ux.paneMuteTarget,
                      { target: displayName },
                    )}
                    aria-pressed={Boolean(terminal.muted)}
                    className={cn(
                      "inline-flex size-5 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-50",
                      terminal.muted && "text-foreground",
                    )}
                    data-testid={`herdr-sidebar-mute-${terminal.address}`}
                    data-voice-risk="never"
                    disabled={mutatingMute}
                    onClick={onToggleMute}
                    title={t(
                      terminal.muted ? ux.paneUnmuteAction : ux.paneMuteAction,
                    )}
                    type="button"
                  >
                    <Icon
                      icon={terminal.muted ? BellOffIcon : BellIcon}
                      size={11}
                    />
                  </button>
                ) : null}
                {canArchive && onArchive ? (
                  <button
                    aria-label={t(ux.archiveActiveTarget, {
                      target: displayName,
                    })}
                    className="inline-flex size-5 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-50"
                    data-testid={`herdr-sidebar-archive-${terminal.address}`}
                    data-voice-risk="never"
                    disabled={archiving}
                    onClick={onArchive}
                    title={t(ux.archiveActiveAction)}
                    type="button"
                  >
                    <Icon icon={Archive02Icon} size={11} />
                  </button>
                ) : null}
              </div>
            ) : null}
          </div>
        )}
      </div>
    </li>
  );
}
