import {
  ArrowUpRight01Icon,
  ChartBarLineIcon,
  CheckListIcon,
  Clock01Icon,
  Delete02Icon,
  FlashIcon,
  Home01Icon,
  RefreshIcon,
  Share08Icon,
  SidebarRightIcon,
  SparklesIcon,
  Target01Icon,
} from "@hugeicons/core-free-icons";
import { useQueryClient } from "@tanstack/react-query";
import { useMemo, useRef, useState } from "react";

import { desktopPinnedCards } from "@/app/desktop-shell";
import { Button } from "@/components/ui/button";
import { Icon, type IconSvgElement } from "@/components/ui/icon";
import {
  focusRovingElement,
  resolveNextRovingIndex,
  resolveRovingTabStopIndex,
} from "@/components/ui/roving-focus";
import { Select, SelectItem } from "@/components/ui/select";
import { TeamHubError } from "@/features/teamhub/teamhub-client";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubRoomListItem,
  TeamHubRoutine,
} from "@/features/teamhub/teamhub-types";
import { commonMessages } from "@/i18n/common.messages";
import { formatLocale } from "@/i18n/language";
import { useTranslation } from "@/i18n/use-translation";
import { uxA11yW2Messages as uxa } from "@/i18n/ux-a11y-w2.messages";
import { compactAriaTarget } from "@/lib/aria-target";
import { cn } from "@/lib/cn";

import {
  LivePanelBlockView,
  type LivePanelSkillOption,
  type PendingActionApproval,
} from "./live-panel-blocks";
import {
  closeFloatingLivePanel,
  openFloatingLivePanel,
  useFloatingLivePanel,
} from "./live-panel-floating-store";
import { LivePanelShareDialog } from "./live-panel-share-dialog";
import {
  executeLivePanelAction,
  refreshLivePanel,
  replyLivePanelBlock,
  syncTodoDoneToWorkItem,
  syncTodoToWorkItem,
  type LivePanelAction,
  type LivePanelBlock,
  type LivePanelBlockReply,
  type LivePanelBlockReplyOperation,
  type LivePanelChartPoint,
  type LivePanelHabitDay,
  type LivePanelHabitItem,
  type LivePanelMetric,
  type LivePanelSpec,
  type LivePanelTemplateKind,
  type LivePanelTodoItem,
} from "./live-panels-api";
import { livePanelsMessages as m } from "./live-panels.messages";
import {
  deletePinnedWidget,
  pinnedWidgetsQueryKey,
  removePinnedWidgetFromCache,
  updatePinnedWidget,
  upsertPinnedWidgetInCache,
  type PinnedWidget,
} from "./pinned-widgets-api";

export function templateIconForKind(
  kind?: LivePanelTemplateKind,
): IconSvgElement {
  switch (kind) {
    case "daily_todo":
      return CheckListIcon;
    case "habit_tracker":
      return Target01Icon;
    case "briefing_dashboard":
      return ChartBarLineIcon;
    case "quick_actions":
      return FlashIcon;
    default:
      return SparklesIcon;
  }
}

const MAX_FRESHNESS_FORMATTER_CACHE_SIZE = 32;
const freshnessFormatters = new Map<string, Intl.DateTimeFormat>();

function getFreshnessFormatter(locale: string): Intl.DateTimeFormat {
  const cached = freshnessFormatters.get(locale);
  if (cached) return cached;
  const formatter = new Intl.DateTimeFormat(locale, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
  if (freshnessFormatters.size >= MAX_FRESHNESS_FORMATTER_CACHE_SIZE) {
    freshnessFormatters.clear();
  }
  freshnessFormatters.set(locale, formatter);
  return formatter;
}

function formatFreshnessTime(iso: string, locale: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  try {
    return getFreshnessFormatter(locale).format(date);
  } catch {
    return date.toISOString().slice(11, 16);
  }
}

function filterBlockObjectArray<T>(
  raw: readonly (T | null | undefined)[] | null | undefined,
): T[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  return raw.filter(
    (entry): entry is T => Boolean(entry) && typeof entry === "object",
  );
}

function normalizeLivePanelSpec(
  spec: LivePanelSpec | null | undefined,
  fallbackTemplateKind: LivePanelTemplateKind = "custom",
): LivePanelSpec {
  const rawBlocks = Array.isArray(spec?.blocks) ? spec.blocks : [];
  const blocks: LivePanelBlock[] = rawBlocks
    .filter(
      (block): block is LivePanelBlock =>
        Boolean(block) && typeof block === "object",
    )
    .map((block) => {
      const habits = filterBlockObjectArray<LivePanelHabitItem>(
        block.habits,
      )?.map((habit) => ({
        ...habit,
        history: filterBlockObjectArray<LivePanelHabitDay>(habit.history),
      }));
      return {
        ...block,
        actions: filterBlockObjectArray<LivePanelAction>(block.actions),
        filter_tags: Array.isArray(block.filter_tags)
          ? block.filter_tags
              .filter((tag): tag is string => typeof tag === "string")
              .map((tag) => tag.trim())
              .filter((tag) => tag.length > 0)
          : undefined,
        habits,
        items: filterBlockObjectArray<LivePanelTodoItem>(block.items),
        metrics: filterBlockObjectArray<LivePanelMetric>(block.metrics),
        points: filterBlockObjectArray<LivePanelChartPoint>(block.points),
        replies: filterBlockObjectArray<LivePanelBlockReply>(block.replies),
      };
    });

  return {
    ...(spec && typeof spec === "object"
      ? spec
      : {
          version: 1,
          template_kind: fallbackTemplateKind,
        }),
    version: typeof spec?.version === "number" ? spec.version : 1,
    template_kind: spec?.template_kind ?? fallbackTemplateKind,
    blocks,
  };
}

function collectTabsAndTags(spec: LivePanelSpec | null | undefined): {
  tabs: string[];
  tags: string[];
} {
  const tabSet = new Set<string>();
  const tagSet = new Set<string>();
  const blocks = Array.isArray(spec?.blocks) ? spec.blocks : [];
  for (const block of blocks) {
    if (!block || typeof block !== "object") continue;
    const tab = typeof block.tab_key === "string" ? block.tab_key.trim() : "";
    if (tab) tabSet.add(tab);
    const filterTags = Array.isArray(block.filter_tags)
      ? block.filter_tags
      : [];
    for (const tag of filterTags) {
      if (typeof tag !== "string") continue;
      const clean = tag.trim();
      if (clean) tagSet.add(clean);
    }
  }
  return { tabs: Array.from(tabSet), tags: Array.from(tagSet) };
}

/**
 * Pure read-only Live Panel renderer used on Public Garden shared pages (`/s/panel/:token`).
 * Zero mutation endpoints, zero external scripts, strictly declarative blocks with client-side
 * tab switching, filter pills, and chart mode preview.
 */
export function LivePanelSpecView({
  spec,
  compact = false,
}: {
  readonly spec: LivePanelSpec | null | undefined;
  readonly compact?: boolean;
}) {
  const { t } = useTranslation();
  const safeSpec = useMemo(() => normalizeLivePanelSpec(spec), [spec]);
  const { tabs, tags } = useMemo(
    () => collectTabsAndTags(safeSpec),
    [safeSpec],
  );
  const [activeTab, setActiveTab] = useState<string>(
    safeSpec.active_tab || "all",
  );
  const [activeFilter, setActiveFilter] = useState<string>(
    safeSpec.active_filter || "all",
  );

  const visibleBlocks = useMemo(
    () =>
      safeSpec.blocks.filter((block) => {
        if (
          tabs.length > 1 &&
          activeTab !== "all" &&
          block.tab_key &&
          block.tab_key !== activeTab
        ) {
          return false;
        }
        if (
          tags.length > 0 &&
          activeFilter !== "all" &&
          !(block.filter_tags ?? []).includes(activeFilter)
        ) {
          return false;
        }
        return true;
      }),
    [activeFilter, activeTab, safeSpec.blocks, tabs.length, tags.length],
  );

  return (
    <div className="space-y-3" data-testid="live-panel-readonly-spec">
      {tabs.length > 1 ? (
        <div
          aria-label={t(uxa.livePanelTabsAria)}
          className="flex flex-wrap items-center gap-1 border-b border-border/70 pb-2"
          role="tablist"
        >
          {(() => {
            const tabValues = ["all", ...tabs] as const;
            const tabStopIndex = resolveRovingTabStopIndex(
              tabValues,
              tabValues.indexOf(activeTab),
            );
            return tabValues.map((tabId, index) => {
              const selected = activeTab === tabId;
              return (
                <button
                  aria-selected={selected}
                  className={cn(
                    "rounded-md px-2.5 py-1 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    tabId !== "all" && "capitalize",
                    selected
                      ? "bg-primary/15 text-primary"
                      : "text-muted-foreground hover:bg-app-hover hover:text-foreground",
                  )}
                  key={tabId}
                  onClick={() => setActiveTab(tabId)}
                  onKeyDown={(event) => {
                    const nextIndex = resolveNextRovingIndex(
                      tabValues,
                      index,
                      event.key,
                    );
                    if (nextIndex === null) return;
                    event.preventDefault();
                    const nextTab = tabValues[nextIndex];
                    if (!nextTab) return;
                    setActiveTab(nextTab);
                    focusRovingElement(
                      event,
                      '[role="tablist"]',
                      '[role="tab"]',
                      nextIndex,
                    );
                  }}
                  role="tab"
                  tabIndex={index === tabStopIndex ? 0 : -1}
                  type="button"
                >
                  {tabId === "all" ? t(m.allTabsFilter) : tabId}
                </button>
              );
            });
          })()}
        </div>
      ) : null}

      {tags.length > 0 ? (
        <div
          aria-label={t(m.filterLabel)}
          className="flex flex-wrap items-center gap-1.5"
        >
          <button
            aria-pressed={activeFilter === "all"}
            className={cn(
              "rounded-full border px-2.5 py-0.5 text-[11px] font-medium transition-colors",
              activeFilter === "all"
                ? "border-primary/40 bg-primary/10 text-primary"
                : "border-border bg-card text-muted-foreground hover:text-foreground",
            )}
            onClick={() => setActiveFilter("all")}
            type="button"
          >
            {t(m.allTagsFilter)}
          </button>
          {tags.map((tag) => (
            <button
              aria-pressed={activeFilter === tag}
              className={cn(
                "rounded-full border px-2.5 py-0.5 text-[11px] font-medium transition-colors",
                activeFilter === tag
                  ? "border-primary/40 bg-primary/10 text-primary"
                  : "border-border bg-card text-muted-foreground hover:text-foreground",
              )}
              key={tag}
              onClick={() => setActiveFilter(tag)}
              type="button"
            >
              {tag}
            </button>
          ))}
        </div>
      ) : null}

      <div className="space-y-2.5">
        {visibleBlocks.map((block) => (
          <LivePanelBlockView
            actionBusyId={null}
            block={block}
            compact={compact}
            key={block.id}
            onSubmitReply={() => undefined}
            onToggleReply={() => undefined}
            pendingApproval={null}
            readOnly
            replyBusy={false}
            replyError={null}
            replyOpen={false}
          />
        ))}
      </div>
    </div>
  );
}

export interface LivePanelCardProps {
  readonly desktopAvailable?: boolean;
  readonly desktopFloating?: boolean;
  readonly onNotify?: (kind: "status" | "error", text: string) => void;
  readonly rooms?: readonly TeamHubRoomListItem[];
  readonly routines?: readonly TeamHubRoutine[];
  readonly skills?: readonly LivePanelSkillOption[];
  readonly tenantId: string;
  readonly variant?: "full" | "compact" | "sidebar";
  readonly widget: PinnedWidget;
}

export function LivePanelCard({
  desktopAvailable = false,
  desktopFloating = false,
  onNotify,
  rooms = [],
  routines = [],
  skills = [],
  tenantId,
  variant = "full",
  widget,
}: LivePanelCardProps) {
  const { language, t } = useTranslation();
  const locale = formatLocale(language);
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const webFloatingTarget = useFloatingLivePanel();

  const spec: LivePanelSpec = useMemo(
    () =>
      normalizeLivePanelSpec(
        widget.panel_spec,
        widget.template_kind ?? "custom",
      ),
    [widget.panel_spec, widget.template_kind],
  );

  const { tabs, tags } = useMemo(() => collectTabsAndTags(spec), [spec]);
  const [activeTab, setActiveTab] = useState<string>(spec.active_tab || "all");
  const [activeFilter, setActiveFilter] = useState<string>(
    spec.active_filter || "all",
  );
  const [openReplyBlockId, setOpenReplyBlockId] = useState<string | null>(null);
  const [replyBusyBlockId, setReplyBusyBlockId] = useState<string | null>(null);
  const [replyError, setReplyError] = useState<string | null>(null);
  const [actionBusyId, setActionBusyId] = useState<string | null>(null);
  const [actionStatusMessage, setActionStatusMessage] = useState<string | null>(
    null,
  );
  const [pendingApproval, setPendingApproval] =
    useState<PendingActionApproval | null>(null);
  const [syncingTodoId, setSyncingTodoId] = useState<string | null>(null);
  const [busyOp, setBusyOp] = useState<string | null>(null);
  const [cardError, setCardError] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [shareOpen, setShareOpen] = useState(false);
  const persistPendingRef = useRef(false);
  const busyOpRef = useRef(false);
  const actionBusyRef = useRef(false);
  const replyBusyRef = useRef(false);
  const syncingTodoRef = useRef(false);

  const isCompact = variant === "compact" || variant === "sidebar";
  const isWebFloating =
    webFloatingTarget?.tenantId === tenantId &&
    webFloatingTarget?.widgetId === widget.id;
  const isFloating = desktopAvailable ? desktopFloating : isWebFloating;

  const boundRoutine = routines.find(
    (routine) => routine.id === widget.bound_routine_id,
  );

  async function syncOpenDesktopWindow(updated: PinnedWidget) {
    const api = desktopPinnedCards();
    if (!api || !desktopFloating) return;
    await api
      .update(updated.id, {
        title: updated.title,
        htmlFragment: updated.html_fragment,
      })
      .catch(() => null);
  }

  async function persistSpec(nextSpec: LivePanelSpec) {
    if (persistPendingRef.current) return;
    persistPendingRef.current = true;
    setBusyOp("save");
    setCardError(null);
    // Optimistically update cache for crisp interactive feel.
    upsertPinnedWidgetInCache(queryClient, tenantId, {
      ...widget,
      panel_spec: nextSpec,
    });
    try {
      const updated = await updatePinnedWidget(client, tenantId, widget.id, {
        expected_updated_at: widget.updated_at,
        panel_spec: nextSpec,
      });
      upsertPinnedWidgetInCache(queryClient, tenantId, updated);
      await syncOpenDesktopWindow(updated);
    } catch (error) {
      if (error instanceof TeamHubError && error.status === 409) {
        setCardError(t(m.errorConflict));
        await queryClient.invalidateQueries({
          queryKey: pinnedWidgetsQueryKey(tenantId),
        });
      } else {
        setCardError(t(m.errorGeneric));
        await queryClient.invalidateQueries({
          queryKey: pinnedWidgetsQueryKey(tenantId),
        });
      }
    } finally {
      persistPendingRef.current = false;
      setBusyOp(null);
    }
  }

  function handleUpdateBlock(nextBlock: LivePanelBlock) {
    const nextSpec: LivePanelSpec = {
      ...spec,
      blocks: spec.blocks.map((block) =>
        block.id === nextBlock.id ? nextBlock : block,
      ),
    };
    void persistSpec(nextSpec);
  }

  function handleToggleTodoDone(
    blockId: string,
    item: LivePanelTodoItem,
    nextDone: boolean,
  ) {
    const targetBlock = spec.blocks.find((block) => block.id === blockId);
    if (!targetBlock) return;
    const nextBlock: LivePanelBlock = {
      ...targetBlock,
      items: (targetBlock.items ?? []).map((entry) =>
        entry.id === item.id ? { ...entry, done: nextDone } : entry,
      ),
    };
    handleUpdateBlock(nextBlock);
    if (item.work_item_id) {
      void syncTodoDoneToWorkItem(client, item.work_item_id, nextDone).catch(
        () => {
          setCardError(t(m.errorGeneric));
        },
      );
    }
  }

  async function handleSyncTodoToWorkItem(
    blockId: string,
    item: LivePanelTodoItem,
  ) {
    if (syncingTodoRef.current || syncingTodoId) return;
    syncingTodoRef.current = true;
    setSyncingTodoId(item.id);
    setCardError(null);
    try {
      const workItemId = await syncTodoToWorkItem(
        client,
        tenantId,
        item.text,
        item.priority ?? "medium",
      );
      const targetBlock = spec.blocks.find((block) => block.id === blockId);
      if (!targetBlock) return;
      const nextBlock: LivePanelBlock = {
        ...targetBlock,
        items: (targetBlock.items ?? []).map((entry) =>
          entry.id === item.id ? { ...entry, work_item_id: workItemId } : entry,
        ),
      };
      await persistSpec({
        ...spec,
        blocks: spec.blocks.map((block) =>
          block.id === blockId ? nextBlock : block,
        ),
      });
    } catch {
      setCardError(t(m.errorGeneric));
    } finally {
      syncingTodoRef.current = false;
      setSyncingTodoId(null);
    }
  }

  async function handleSubmitReply(
    blockId: string,
    input: {
      readonly mode: "auto" | "revise" | "answer";
      readonly operation?: LivePanelBlockReplyOperation;
      readonly prompt: string;
    },
  ) {
    if (replyBusyRef.current || replyBusyBlockId) return;
    replyBusyRef.current = true;
    setReplyBusyBlockId(blockId);
    setReplyError(null);
    try {
      const response = await replyLivePanelBlock(client, tenantId, widget.id, {
        expected_updated_at: widget.updated_at,
        block_id: blockId,
        prompt: input.prompt,
        mode: input.mode,
        operation: input.operation,
      });
      upsertPinnedWidgetInCache(queryClient, tenantId, response.widget);
      await syncOpenDesktopWindow(response.widget);
    } catch (error) {
      if (error instanceof TeamHubError && error.status === 409) {
        setReplyError(t(m.errorConflict));
        await queryClient.invalidateQueries({
          queryKey: pinnedWidgetsQueryKey(tenantId),
        });
      } else {
        setReplyError(t(m.errorGeneric));
      }
    } finally {
      replyBusyRef.current = false;
      setReplyBusyBlockId(null);
    }
  }

  async function handleRefresh() {
    if (busyOpRef.current || busyOp) return;
    busyOpRef.current = true;
    setBusyOp("refresh");
    setCardError(null);
    try {
      const response = await refreshLivePanel(client, tenantId, widget.id, {
        trigger_routine: Boolean(widget.bound_routine_id),
        sync_work_items: true,
      });
      upsertPinnedWidgetInCache(queryClient, tenantId, response.widget);
      await syncOpenDesktopWindow(response.widget);
    } catch {
      setCardError(t(m.errorGeneric));
    } finally {
      busyOpRef.current = false;
      setBusyOp(null);
    }
  }

  async function handleRunAction(
    blockId: string,
    action: LivePanelAction,
    approved = false,
  ) {
    if (actionBusyRef.current || actionBusyId) return;
    actionBusyRef.current = true;
    setActionBusyId(action.id);
    setActionStatusMessage(null);
    setCardError(null);
    try {
      const response = await executeLivePanelAction(
        client,
        tenantId,
        widget.id,
        action.id,
        {
          approved,
          room_id: action.room_id || rooms[0]?.id || undefined,
        },
      );
      upsertPinnedWidgetInCache(queryClient, tenantId, response.widget);
      await syncOpenDesktopWindow(response.widget);
      if (response.status === "approval_required" && response.preview) {
        setPendingApproval({
          actionId: action.id,
          blockId,
          preview: response.preview,
        });
      } else {
        setPendingApproval(null);
        if (response.message) {
          setActionStatusMessage(response.message);
        }
      }
    } catch {
      setCardError(t(m.errorGeneric));
    } finally {
      actionBusyRef.current = false;
      setActionBusyId(null);
    }
  }

  async function handleToggleDock(field: "dock_home" | "dock_sidebar") {
    if (busyOpRef.current || busyOp) return;
    busyOpRef.current = true;
    setBusyOp(field);
    setCardError(null);
    try {
      const updated = await updatePinnedWidget(client, tenantId, widget.id, {
        [field]: !widget[field],
      });
      upsertPinnedWidgetInCache(queryClient, tenantId, updated);
    } catch {
      setCardError(t(m.errorGeneric));
    } finally {
      busyOpRef.current = false;
      setBusyOp(null);
    }
  }

  async function handleToggleFloat() {
    if (busyOpRef.current || busyOp) return;
    busyOpRef.current = true;
    setBusyOp("float");
    setCardError(null);
    try {
      const desktopApi = desktopPinnedCards();
      if (desktopApi) {
        if (desktopFloating) {
          await desktopApi.close(widget.id);
          try {
            const updated = await updatePinnedWidget(
              client,
              tenantId,
              widget.id,
              { desktop_pinned: false },
            );
            upsertPinnedWidgetInCache(queryClient, tenantId, updated);
          } catch {
            setCardError(t(m.errorGeneric));
          }
        } else {
          const opened = await desktopApi.open({
            widgetId: widget.id,
            sourceRoomId: widget.source_room_id,
            sourceMessageId: widget.source_message_id,
            title: widget.title,
            htmlFragment: widget.html_fragment,
            sizePreset: widget.size_preset,
            alwaysOnTop: true,
          });
          if (!opened.ok) {
            setCardError(t(m.errorGeneric));
            return;
          }
          try {
            const updated = await updatePinnedWidget(
              client,
              tenantId,
              widget.id,
              { desktop_pinned: true },
            );
            upsertPinnedWidgetInCache(queryClient, tenantId, updated);
          } catch {
            setCardError(t(m.errorGeneric));
          }
        }
      } else if (isWebFloating) {
        closeFloatingLivePanel(widget.id);
      } else {
        openFloatingLivePanel(tenantId, widget.id);
      }
    } catch {
      setCardError(t(m.errorGeneric));
    } finally {
      busyOpRef.current = false;
      setBusyOp(null);
    }
  }

  async function handleBindRoutine(nextRoutineId: string) {
    if (busyOpRef.current || busyOp) return;
    busyOpRef.current = true;
    setBusyOp("routine");
    setCardError(null);
    try {
      const updated = await updatePinnedWidget(
        client,
        tenantId,
        widget.id,
        nextRoutineId
          ? { bound_routine_id: nextRoutineId }
          : { clear_bound_routine: true },
      );
      upsertPinnedWidgetInCache(queryClient, tenantId, updated);
    } catch {
      setCardError(t(m.errorGeneric));
    } finally {
      busyOpRef.current = false;
      setBusyOp(null);
    }
  }

  async function handleDelete() {
    if (busyOpRef.current || busyOp) return;
    busyOpRef.current = true;
    setBusyOp("delete");
    setCardError(null);
    try {
      const desktopApi = desktopPinnedCards();
      if (desktopApi && desktopFloating) {
        await desktopApi.close(widget.id).catch(() => false);
      }
      if (isWebFloating) {
        closeFloatingLivePanel(widget.id);
      }
      await deletePinnedWidget(client, tenantId, widget.id);
      removePinnedWidgetFromCache(queryClient, tenantId, widget.id);
      onNotify?.("status", widget.title);
    } catch {
      setCardError(t(m.errorGeneric));
    } finally {
      busyOpRef.current = false;
      setBusyOp(null);
      setConfirmDelete(false);
    }
  }

  const visibleBlocks = useMemo(
    () =>
      spec.blocks.filter((block) => {
        if (
          tabs.length > 1 &&
          activeTab !== "all" &&
          block.tab_key &&
          block.tab_key !== activeTab
        ) {
          return false;
        }
        if (
          tags.length > 0 &&
          activeFilter !== "all" &&
          !(block.filter_tags ?? []).includes(activeFilter)
        ) {
          return false;
        }
        return true;
      }),
    [activeFilter, activeTab, spec.blocks, tabs.length, tags.length],
  );

  const freshnessText =
    widget.refresh_status === "failed"
      ? t(m.freshnessFailed)
      : widget.last_refreshed_at
        ? t(m.freshnessUpdated, {
            time: formatFreshnessTime(widget.last_refreshed_at, locale),
          })
        : t(m.freshnessNever);

  return (
    <article
      className={cn(
        "flex min-w-0 flex-col gap-3 rounded-2xl border border-border bg-card transition-colors",
        isCompact ? "p-3" : "p-4",
        variant === "full" && widget.size_preset === "wide" && "lg:col-span-2",
      )}
      data-live-panel="true"
      data-template-kind={spec.template_kind}
      data-testid={`live-panel-card-${widget.id}`}
    >
      <header className="flex flex-wrap items-start justify-between gap-2">
        <div className="flex min-w-0 flex-1 items-start gap-2">
          <span className="mt-0.5 grid size-7 shrink-0 place-items-center rounded-lg bg-primary/10 text-primary">
            <Icon icon={templateIconForKind(spec.template_kind)} size={15} />
          </span>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <h2 className="truncate text-sm font-semibold text-foreground">
                {widget.title}
              </h2>
              <span className="inline-flex shrink-0 items-center rounded-full border border-[var(--app-card-info-border)] bg-[var(--app-card-info-surface)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--app-card-info-text)]">
                {t(m.livePanelBadge)}
              </span>
            </div>
            {spec.subtitle ? (
              <p className="mt-0.5 truncate text-[11px] text-muted-foreground">
                {spec.subtitle}
              </p>
            ) : null}
            <div className="mt-1 flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
              <span
                className={cn(
                  "inline-flex items-center gap-1 tabular-nums",
                  widget.refresh_status === "failed" &&
                    "text-(--app-status-danger-text)",
                )}
                data-testid={`live-panel-freshness-${widget.id}`}
              >
                <Icon icon={Clock01Icon} size={11} />
                {freshnessText}
              </span>
              {boundRoutine ? (
                <span className="inline-flex items-center rounded-full bg-muted px-1.5 py-0.5 text-[10px] font-medium text-foreground">
                  {t(m.automationBoundPrefix, { name: boundRoutine.name })}
                </span>
              ) : null}
              {busyOp === "save" ? (
                <span className="text-[10px] text-primary">
                  {t(m.savingState)}
                </span>
              ) : null}
            </div>
          </div>
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-1">
          <Button
            aria-label={
              compactAriaTarget(widget.title)
                ? t(uxa.refreshPanelTarget, {
                    title: compactAriaTarget(widget.title),
                  })
                : t(m.refreshNow)
            }
            data-testid={`live-panel-refresh-${widget.id}`}
            data-voice-risk="never"
            disabled={busyOp === "refresh"}
            onClick={() => void handleRefresh()}
            size="compact"
            tone="secondary"
            type="button"
          >
            <Icon icon={RefreshIcon} size={12} />
            {!isCompact ? (
              <span>
                {busyOp === "refresh" ? t(m.refreshing) : t(m.refreshNow)}
              </span>
            ) : null}
          </Button>
          <Button
            aria-label={
              compactAriaTarget(widget.title)
                ? t(uxa.sharePanelTarget, {
                    title: compactAriaTarget(widget.title),
                  })
                : t(m.shareAction)
            }
            data-testid={`live-panel-share-${widget.id}`}
            onClick={() => setShareOpen(true)}
            size="compact"
            tone="secondary"
            type="button"
          >
            <Icon icon={Share08Icon} size={12} />
            {!isCompact ? <span>{t(m.shareAction)}</span> : null}
          </Button>
        </div>
      </header>

      {tabs.length > 1 ? (
        <div
          aria-label={t(uxa.livePanelTabsAria)}
          className="flex flex-wrap items-center gap-1 border-b border-border/60 pb-2"
          role="tablist"
        >
          {(() => {
            const tabValues = ["all", ...tabs] as const;
            const tabStopIndex = resolveRovingTabStopIndex(
              tabValues,
              tabValues.indexOf(activeTab),
            );
            return tabValues.map((tabId, index) => {
              const selected = activeTab === tabId;
              return (
                <button
                  aria-selected={selected}
                  className={cn(
                    "rounded-md px-2 py-0.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    tabId !== "all" && "capitalize",
                    selected
                      ? "bg-primary/15 text-primary"
                      : "text-muted-foreground hover:bg-app-hover hover:text-foreground",
                  )}
                  key={tabId}
                  onClick={() => setActiveTab(tabId)}
                  onKeyDown={(event) => {
                    const nextIndex = resolveNextRovingIndex(
                      tabValues,
                      index,
                      event.key,
                    );
                    if (nextIndex === null) return;
                    event.preventDefault();
                    const nextTab = tabValues[nextIndex];
                    if (!nextTab) return;
                    setActiveTab(nextTab);
                    focusRovingElement(
                      event,
                      '[role="tablist"]',
                      '[role="tab"]',
                      nextIndex,
                    );
                  }}
                  role="tab"
                  tabIndex={index === tabStopIndex ? 0 : -1}
                  type="button"
                >
                  {tabId === "all" ? t(m.allTabsFilter) : tabId}
                </button>
              );
            });
          })()}
        </div>
      ) : null}

      {tags.length > 0 ? (
        <div
          aria-label={t(m.filterLabel)}
          className="flex flex-wrap items-center gap-1"
        >
          <button
            aria-pressed={activeFilter === "all"}
            className={cn(
              "rounded-full border px-2 py-0.5 text-[10px] font-medium transition-colors",
              activeFilter === "all"
                ? "border-primary/40 bg-primary/10 text-primary"
                : "border-border bg-card text-muted-foreground hover:text-foreground",
            )}
            onClick={() => setActiveFilter("all")}
            type="button"
          >
            {t(m.allTagsFilter)}
          </button>
          {tags.map((tag) => (
            <button
              aria-pressed={activeFilter === tag}
              className={cn(
                "rounded-full border px-2 py-0.5 text-[10px] font-medium transition-colors",
                activeFilter === tag
                  ? "border-primary/40 bg-primary/10 text-primary"
                  : "border-border bg-card text-muted-foreground hover:text-foreground",
              )}
              key={tag}
              onClick={() => setActiveFilter(tag)}
              type="button"
            >
              {tag}
            </button>
          ))}
        </div>
      ) : null}

      <div className="space-y-2.5">
        {visibleBlocks.map((block) => (
          <LivePanelBlockView
            actionBusyId={actionBusyId}
            actionStatusMessage={actionStatusMessage}
            block={block}
            compact={isCompact}
            key={block.id}
            onDismissApproval={() => setPendingApproval(null)}
            onRunAction={handleRunAction}
            onSubmitReply={(input) => handleSubmitReply(block.id, input)}
            onSyncTodoToWorkItem={handleSyncTodoToWorkItem}
            onToggleReply={() => {
              setReplyError(null);
              setOpenReplyBlockId((current) =>
                current === block.id ? null : block.id,
              );
            }}
            onToggleTodoDone={handleToggleTodoDone}
            onUpdateBlock={handleUpdateBlock}
            pendingApproval={pendingApproval}
            replyBusy={replyBusyBlockId === block.id}
            replyError={openReplyBlockId === block.id ? replyError : null}
            replyOpen={openReplyBlockId === block.id}
            rooms={rooms}
            routines={routines}
            skills={skills}
            syncingTodoId={syncingTodoId}
          />
        ))}
      </div>

      {cardError ? (
        <p
          className="rounded-lg border border-(--app-status-danger-border) bg-(--app-status-danger-surface) px-2.5 py-1.5 text-xs text-(--app-status-danger-text)"
          role="alert"
        >
          {cardError}
        </p>
      ) : null}

      <footer className="flex flex-wrap items-center justify-between gap-2 border-t border-border/60 pt-2 text-[11px]">
        <div className="flex flex-wrap items-center gap-1">
          <button
            aria-label={
              compactAriaTarget(widget.title)
                ? t(uxa.dockPanelHomeTarget, {
                    title: compactAriaTarget(widget.title),
                  })
                : t(m.dockHomeAria)
            }
            aria-pressed={Boolean(widget.dock_home)}
            className={cn(
              "inline-flex items-center gap-1 rounded-md border px-2 py-0.5 font-medium transition-colors",
              widget.dock_home
                ? "border-primary/40 bg-primary/10 text-primary"
                : "border-border bg-app-surface text-muted-foreground hover:text-foreground",
            )}
            data-voice-risk="never"
            disabled={busyOp !== null}
            onClick={() => void handleToggleDock("dock_home")}
            type="button"
          >
            <Icon icon={Home01Icon} size={11} />
            <span>{t(m.dockHomeToggle)}</span>
          </button>

          <button
            aria-label={
              compactAriaTarget(widget.title)
                ? t(uxa.dockPanelSidebarTarget, {
                    title: compactAriaTarget(widget.title),
                  })
                : t(m.dockSidebarAria)
            }
            aria-pressed={Boolean(widget.dock_sidebar)}
            className={cn(
              "inline-flex items-center gap-1 rounded-md border px-2 py-0.5 font-medium transition-colors",
              widget.dock_sidebar
                ? "border-primary/40 bg-primary/10 text-primary"
                : "border-border bg-app-surface text-muted-foreground hover:text-foreground",
            )}
            data-voice-risk="never"
            disabled={busyOp !== null}
            onClick={() => void handleToggleDock("dock_sidebar")}
            type="button"
          >
            <Icon icon={SidebarRightIcon} size={11} />
            <span>{t(m.dockSidebarToggle)}</span>
          </button>

          <button
            aria-label={
              compactAriaTarget(widget.title)
                ? t(
                    isFloating ? uxa.unfloatPanelTarget : uxa.floatPanelTarget,
                    {
                      title: compactAriaTarget(widget.title),
                    },
                  )
                : t(m.floatPanelAria)
            }
            aria-pressed={isFloating}
            className={cn(
              "inline-flex items-center gap-1 rounded-md border px-2 py-0.5 font-medium transition-colors",
              isFloating
                ? "border-primary/40 bg-primary/10 text-primary"
                : "border-border bg-app-surface text-muted-foreground hover:text-foreground",
            )}
            data-voice-risk="never"
            disabled={busyOp !== null}
            onClick={() => void handleToggleFloat()}
            type="button"
          >
            <Icon icon={ArrowUpRight01Icon} size={11} />
            <span>
              {t(isFloating ? m.unfloatPanelToggle : m.floatPanelToggle)}
            </span>
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {routines.length > 0 ? (
            <Select
              aria-label={t(m.automationLabel)}
              className="max-w-40 text-[11px]"
              disabled={busyOp !== null}
              onValueChange={(val) => void handleBindRoutine(val)}
              value={widget.bound_routine_id ?? ""}
              variant="subtle"
            >
              <SelectItem value="">{t(m.automationUnbound)}</SelectItem>
              {routines.map((routine) => (
                <SelectItem key={routine.id} value={routine.id}>
                  {routine.name}
                </SelectItem>
              ))}
            </Select>
          ) : null}

          {confirmDelete ? (
            <div className="flex items-center gap-1">
              <Button
                aria-label={
                  compactAriaTarget(widget.title)
                    ? t(uxa.confirmDeletePanelTarget, {
                        title: compactAriaTarget(widget.title),
                      })
                    : undefined
                }
                data-voice-risk="never"
                disabled={busyOp !== null}
                onClick={() => void handleDelete()}
                size="compact"
                tone="danger"
                type="button"
              >
                {t(m.confirmDeleteAction)}
              </Button>
              <Button
                disabled={busyOp !== null}
                onClick={() => setConfirmDelete(false)}
                size="compact"
                tone="ghost"
                type="button"
              >
                {t(commonMessages.cancel)}
              </Button>
            </div>
          ) : (
            <button
              aria-label={
                compactAriaTarget(widget.title)
                  ? t(uxa.deletePanelTarget, {
                      title: compactAriaTarget(widget.title),
                    })
                  : t(m.deleteAction)
              }
              className="inline-flex size-6 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-app-hover hover:text-foreground"
              data-voice-risk="never"
              onClick={() => setConfirmDelete(true)}
              title={t(m.deleteAction)}
              type="button"
            >
              <Icon icon={Delete02Icon} size={12} />
            </button>
          )}
        </div>
      </footer>

      {shareOpen ? (
        <LivePanelShareDialog
          onClose={() => setShareOpen(false)}
          open={shareOpen}
          tenantId={tenantId}
          widget={widget}
        />
      ) : null}
    </article>
  );
}
