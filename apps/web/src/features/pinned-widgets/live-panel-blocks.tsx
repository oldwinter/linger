import {
  Award01Icon,
  CheckmarkCircle02Icon,
  Delete02Icon,
  FireIcon,
  FlashIcon,
  LinkSquare02Icon,
  Message01Icon,
  PlusSignIcon,
  Shield01Icon,
} from "@hugeicons/core-free-icons";
import { useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Select, SelectItem } from "@/components/ui/select";
import type {
  TeamHubRoomListItem,
  TeamHubRoutine,
} from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";
import { isImeComposition } from "@/lib/ime";

import { LivePanelBlockReplyPopover } from "./live-panel-block-reply";
import {
  LIVE_PANEL_COMPACT_INPUT_CLASS,
  LIVE_PANEL_SEGMENTED_GROUP_CLASS,
  LIVE_PANEL_TONE_CLASSES,
  livePanelToneClass,
} from "./live-panel-styles";
import {
  makeBlockItemId,
  todayIsoDate,
  type LivePanelAction,
  type LivePanelActionApprovalPreview,
  type LivePanelActionKind,
  type LivePanelBlock,
  type LivePanelBlockReply,
  type LivePanelBlockReplyOperation,
  type LivePanelChartPoint,
  type LivePanelChartType,
  type LivePanelHabitDay,
  type LivePanelHabitItem,
  type LivePanelMetric,
  type LivePanelTodoItem,
  type LivePanelTodoPriority,
} from "./live-panels-api";
import { livePanelsMessages as m } from "./live-panels.messages";

export interface LivePanelSkillOption {
  readonly skillId: string;
  readonly title: string;
  readonly version: string;
}

export interface PendingActionApproval {
  readonly actionId: string;
  readonly blockId: string;
  readonly preview: LivePanelActionApprovalPreview;
}

export interface LivePanelBlockRendererProps {
  readonly block: LivePanelBlock;
  readonly compact?: boolean;
  readonly readOnly?: boolean;
  readonly replyOpen: boolean;
  readonly replyBusy: boolean;
  readonly replyError: string | null;
  readonly actionBusyId: string | null;
  readonly actionStatusMessage?: string | null;
  readonly pendingApproval: PendingActionApproval | null;
  readonly syncingTodoId?: string | null;
  readonly routines?: readonly TeamHubRoutine[];
  readonly rooms?: readonly TeamHubRoomListItem[];
  readonly skills?: readonly LivePanelSkillOption[];
  readonly onToggleReply: () => void;
  readonly onSubmitReply: (input: {
    readonly mode: "auto" | "revise" | "answer";
    readonly operation?: LivePanelBlockReplyOperation;
    readonly prompt: string;
  }) => Promise<void> | void;
  readonly onUpdateBlock?: (nextBlock: LivePanelBlock) => void;
  readonly onSyncTodoToWorkItem?: (
    blockId: string,
    item: LivePanelTodoItem,
  ) => Promise<void> | void;
  readonly onToggleTodoDone?: (
    blockId: string,
    item: LivePanelTodoItem,
    nextDone: boolean,
  ) => void;
  readonly onRunAction?: (
    blockId: string,
    action: LivePanelAction,
    approved?: boolean,
  ) => Promise<void> | void;
  readonly onDismissApproval?: () => void;
}

function priorityBadgeClasses(priority?: LivePanelTodoPriority): string {
  switch (priority) {
    case "high":
      return LIVE_PANEL_TONE_CLASSES.danger;
    case "low":
      return "border-border bg-muted/40 text-muted-foreground";
    default:
      return LIVE_PANEL_TONE_CLASSES.warning;
  }
}

export function LivePanelBlockView({
  actionBusyId,
  actionStatusMessage,
  block,
  compact = false,
  onDismissApproval,
  onRunAction,
  onSubmitReply,
  onSyncTodoToWorkItem,
  onToggleReply,
  onToggleTodoDone,
  onUpdateBlock,
  pendingApproval,
  readOnly = false,
  replyBusy,
  replyError,
  replyOpen,
  rooms = [],
  routines = [],
  skills = [],
  syncingTodoId,
}: LivePanelBlockRendererProps) {
  const t = useT();
  const replyCount = Array.isArray(block.replies)
    ? block.replies.filter(
        (entry): entry is LivePanelBlockReply =>
          Boolean(entry) && typeof entry === "object",
      ).length
    : 0;

  return (
    <section
      className={cn(
        "rounded-xl border border-border/80 bg-app-surface/70",
        compact ? "p-2.5" : "p-3.5",
      )}
      data-block-kind={block.kind}
      data-testid={`live-panel-block-${block.id}`}
    >
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <h3 className="truncate text-xs font-semibold text-foreground">
            {block.title}
          </h3>
          {block.source_label ? (
            <span className="rounded-md bg-muted/60 px-1.5 py-0.5 text-[10px] text-muted-foreground">
              {block.source_label}
            </span>
          ) : null}
        </div>
        {!readOnly ? (
          <button
            aria-expanded={replyOpen}
            className={cn(
              "inline-flex shrink-0 items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
              replyOpen
                ? "border-primary/40 bg-primary/10 text-primary"
                : "border-border/80 bg-card text-muted-foreground hover:text-foreground",
            )}
            data-testid={`live-panel-reply-trigger-${block.id}`}
            onClick={onToggleReply}
            type="button"
          >
            <Icon icon={Message01Icon} size={11} />
            <span>{t(m.replyButton)}</span>
            {replyCount > 0 ? (
              <span className="rounded-full bg-primary/15 px-1 text-[10px] tabular-nums text-primary">
                {replyCount}
              </span>
            ) : null}
          </button>
        ) : null}
      </div>

      {block.kind === "todo_list" ? (
        <TodoListBlockBody
          block={block}
          onSyncTodoToWorkItem={onSyncTodoToWorkItem}
          onToggleTodoDone={onToggleTodoDone}
          onUpdateBlock={onUpdateBlock}
          readOnly={readOnly}
          syncingTodoId={syncingTodoId}
        />
      ) : block.kind === "habit_tracker" ? (
        <HabitTrackerBlockBody
          block={block}
          onUpdateBlock={onUpdateBlock}
          readOnly={readOnly}
        />
      ) : block.kind === "metric_grid" ? (
        <MetricGridBlockBody block={block} compact={compact} />
      ) : block.kind === "chart" ? (
        <ChartBlockBody
          block={block}
          onUpdateBlock={onUpdateBlock}
          readOnly={readOnly}
        />
      ) : block.kind === "action_bar" ? (
        <ActionBarBlockBody
          actionBusyId={actionBusyId}
          actionStatusMessage={actionStatusMessage}
          block={block}
          onDismissApproval={onDismissApproval}
          onRunAction={onRunAction}
          onUpdateBlock={onUpdateBlock}
          pendingApproval={
            pendingApproval?.blockId === block.id ? pendingApproval : null
          }
          readOnly={readOnly}
          rooms={rooms}
          routines={routines}
          skills={skills}
        />
      ) : (
        <MarkdownNoteBlockBody block={block} />
      )}

      {!readOnly && replyOpen ? (
        <LivePanelBlockReplyPopover
          block={block}
          busy={replyBusy}
          error={replyError}
          onClose={onToggleReply}
          onSubmit={onSubmitReply}
        />
      ) : null}
    </section>
  );
}

function TodoListBlockBody({
  block,
  onSyncTodoToWorkItem,
  onToggleTodoDone,
  onUpdateBlock,
  readOnly,
  syncingTodoId,
}: {
  block: LivePanelBlock;
  onSyncTodoToWorkItem?: (
    blockId: string,
    item: LivePanelTodoItem,
  ) => Promise<void> | void;
  onToggleTodoDone?: (
    blockId: string,
    item: LivePanelTodoItem,
    nextDone: boolean,
  ) => void;
  onUpdateBlock?: (nextBlock: LivePanelBlock) => void;
  readOnly: boolean;
  syncingTodoId?: string | null;
}) {
  const t = useT();
  const [draft, setDraft] = useState("");
  const [priority, setPriority] = useState<LivePanelTodoPriority>("medium");
  const items = Array.isArray(block.items)
    ? block.items.filter(
        (item): item is LivePanelTodoItem =>
          Boolean(item) && typeof item === "object",
      )
    : [];
  const doneCount = items.filter((item) => item.done).length;
  const pct =
    items.length > 0 ? Math.round((doneCount / items.length) * 100) : 0;

  function handleAdd() {
    const text = draft.trim();
    if (!text || !onUpdateBlock) return;
    const nextItem: LivePanelTodoItem = {
      id: makeBlockItemId("todo"),
      text,
      done: false,
      priority,
    };
    onUpdateBlock({
      ...block,
      items: [...items, nextItem],
    });
    setDraft("");
  }

  function handleToggle(item: LivePanelTodoItem) {
    const nextDone = !item.done;
    if (onToggleTodoDone) {
      onToggleTodoDone(block.id, item, nextDone);
      return;
    }
    if (!onUpdateBlock) return;
    onUpdateBlock({
      ...block,
      items: items.map((entry) =>
        entry.id === item.id ? { ...entry, done: nextDone } : entry,
      ),
    });
  }

  function handleDelete(itemId: string) {
    if (!onUpdateBlock) return;
    onUpdateBlock({
      ...block,
      items: items.filter((entry) => entry.id !== itemId),
    });
  }

  return (
    <div className="space-y-2.5">
      {items.length > 0 ? (
        <div className="flex items-center gap-2 text-[11px] text-muted-foreground">
          <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-muted">
            <div
              className="h-full rounded-full bg-primary transition-all duration-200"
              style={{ width: `${pct}%` }}
            />
          </div>
          <span className="shrink-0 tabular-nums">
            {t(m.todoProgress, { done: doneCount, total: items.length })}
          </span>
        </div>
      ) : null}

      {items.length === 0 ? (
        <p className="py-1 text-xs text-muted-foreground">{t(m.todoEmpty)}</p>
      ) : (
        <ul className="space-y-1.5">
          {items.map((item) => (
            <li
              className="group flex items-start gap-2 rounded-lg border border-border/60 bg-card px-2.5 py-2 text-xs"
              key={item.id}
            >
              <input
                aria-label={item.text}
                checked={item.done}
                className="mt-0.5 size-4 shrink-0 cursor-pointer rounded border-border accent-primary disabled:cursor-default"
                disabled={readOnly}
                onChange={() => handleToggle(item)}
                type="checkbox"
              />
              <div className="min-w-0 flex-1">
                <span
                  className={cn(
                    "leading-snug [overflow-wrap:anywhere]",
                    item.done
                      ? "text-muted-foreground line-through"
                      : "text-foreground",
                  )}
                >
                  {item.text}
                </span>
                <div className="mt-1 flex flex-wrap items-center gap-1">
                  {item.priority ? (
                    <span
                      className={cn(
                        "rounded-full border px-1.5 py-0.5 text-[10px] font-medium",
                        priorityBadgeClasses(item.priority),
                      )}
                    >
                      {t(
                        item.priority === "high"
                          ? m.todoPriorityHigh
                          : item.priority === "low"
                            ? m.todoPriorityLow
                            : m.todoPriorityMedium,
                      )}
                    </span>
                  ) : null}
                  {item.due_label ? (
                    <span className="text-[10px] text-muted-foreground">
                      {item.due_label}
                    </span>
                  ) : null}
                  {item.work_item_id ? (
                    <span className="inline-flex items-center gap-0.5 rounded-full border border-(--app-status-success-border) bg-(--app-status-success-surface) px-1.5 py-0.5 text-[10px] font-medium text-(--app-status-success-text)">
                      <Icon icon={CheckmarkCircle02Icon} size={10} />
                      {t(m.todoSyncedBadge)}
                    </span>
                  ) : !readOnly &&
                    block.sync_work_items &&
                    onSyncTodoToWorkItem ? (
                    <button
                      className="inline-flex items-center gap-0.5 rounded-full border border-border bg-app-surface-soft px-1.5 py-0.5 text-[10px] text-muted-foreground transition-colors hover:border-app-border-interactive hover:text-primary disabled:opacity-50"
                      disabled={syncingTodoId === item.id}
                      onClick={() => void onSyncTodoToWorkItem(block.id, item)}
                      type="button"
                    >
                      <Icon icon={LinkSquare02Icon} size={10} />
                      <span>
                        {syncingTodoId === item.id
                          ? t(m.todoSyncing)
                          : t(m.todoSyncWorkItem)}
                      </span>
                    </button>
                  ) : null}
                </div>
              </div>
              {!readOnly ? (
                <button
                  aria-label={t(m.todoDeleteAria, { text: item.text })}
                  className="inline-flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground opacity-70 transition-colors hover:bg-app-hover hover:text-foreground hover:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  data-voice-risk="never"
                  onClick={() => handleDelete(item.id)}
                  type="button"
                >
                  <Icon icon={Delete02Icon} size={12} />
                </button>
              ) : null}
            </li>
          ))}
        </ul>
      )}

      {!readOnly && onUpdateBlock ? (
        <div className="flex items-center gap-1.5 pt-0.5">
          <input
            aria-label={t(m.todoAddPlaceholder)}
            className={LIVE_PANEL_COMPACT_INPUT_CLASS}
            maxLength={240}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (isImeComposition(event)) return;
              if (event.key === "Enter") {
                event.preventDefault();
                handleAdd();
              }
            }}
            placeholder={t(m.todoAddPlaceholder)}
            type="text"
            value={draft}
          />
          <Select
            aria-label={t(m.todoPriorityMedium)}
            className="h-8 w-24 text-xs"
            onValueChange={(val) => setPriority(val as LivePanelTodoPriority)}
            value={priority}
            variant="pill"
          >
            <SelectItem value="high">{t(m.todoPriorityHigh)}</SelectItem>
            <SelectItem value="medium">{t(m.todoPriorityMedium)}</SelectItem>
            <SelectItem value="low">{t(m.todoPriorityLow)}</SelectItem>
          </Select>
          <Button
            disabled={!draft.trim()}
            onClick={handleAdd}
            size="compact"
            tone="secondary"
            type="button"
          >
            <Icon icon={PlusSignIcon} size={12} />
            {t(m.todoAddButton)}
          </Button>
        </div>
      ) : null}
    </div>
  );
}

function HabitTrackerBlockBody({
  block,
  onUpdateBlock,
  readOnly,
}: {
  block: LivePanelBlock;
  onUpdateBlock?: (nextBlock: LivePanelBlock) => void;
  readOnly: boolean;
}) {
  const t = useT();
  const [nameDraft, setNameDraft] = useState("");
  const [targetDraft, setTargetDraft] = useState("1");
  const [unitDraft, setUnitDraft] = useState(() =>
    t(m.habitDefaultUnitSessions),
  );
  const habits = Array.isArray(block.habits)
    ? block.habits.filter(
        (habit): habit is LivePanelHabitItem =>
          Boolean(habit) && typeof habit === "object",
      )
    : [];

  function handleCheckIn(habit: LivePanelHabitItem) {
    if (!onUpdateBlock) return;
    const today = todayIsoDate();
    const target = Math.max(1, habit.target_per_day || 1);
    const nextCurrent = habit.current_today + 1;
    const alreadyHitToday =
      habit.last_checkin_date === today && habit.current_today >= target;
    const newlyCompletedToday = !alreadyHitToday && nextCurrent >= target;
    const nextStreak = newlyCompletedToday
      ? habit.streak_days + 1
      : habit.streak_days;
    const nextBest = Math.max(habit.best_streak, nextStreak);
    const existingHistory = Array.isArray(habit.history)
      ? habit.history.filter(
          (day): day is LivePanelHabitDay =>
            Boolean(day) && typeof day === "object",
        )
      : [];
    const todayIdx = existingHistory.findIndex((day) => day.date === today);
    const nextHistory =
      todayIdx >= 0
        ? existingHistory.map((day, idx) =>
            idx === todayIdx
              ? {
                  ...day,
                  value: nextCurrent,
                  completed: nextCurrent >= target,
                }
              : day,
          )
        : [
            ...existingHistory.slice(-6),
            {
              date: today,
              value: nextCurrent,
              completed: nextCurrent >= target,
            },
          ];

    onUpdateBlock({
      ...block,
      habits: habits.map((item) =>
        item.id === habit.id
          ? {
              ...item,
              current_today: nextCurrent,
              streak_days: nextStreak,
              best_streak: nextBest,
              last_checkin_date: today,
              history: nextHistory,
            }
          : item,
      ),
    });
  }

  function handleAddHabit() {
    const name = nameDraft.trim();
    if (!name || !onUpdateBlock) return;
    const target = Math.max(1, Number(targetDraft) || 1);
    const unit = unitDraft.trim() || t(m.habitDefaultUnitTimes);
    const nextHabit: LivePanelHabitItem = {
      id: makeBlockItemId("habit"),
      name,
      unit,
      target_per_day: target,
      current_today: 0,
      streak_days: 0,
      best_streak: 0,
      history: [],
    };
    onUpdateBlock({
      ...block,
      habits: [...habits, nextHabit],
    });
    setNameDraft("");
    setTargetDraft("1");
  }

  return (
    <div className="space-y-2.5">
      {habits.length === 0 ? (
        <p className="py-1 text-xs text-muted-foreground">{t(m.habitEmpty)}</p>
      ) : (
        <div className="space-y-2">
          {habits.map((habit) => {
            const target = Math.max(1, habit.target_per_day || 1);
            const pct = Math.min(
              100,
              Math.round((habit.current_today / target) * 100),
            );
            const completed = habit.current_today >= target;
            const history = Array.isArray(habit.history)
              ? habit.history.filter(
                  (day): day is LivePanelHabitDay =>
                    Boolean(day) && typeof day === "object",
                )
              : [];
            return (
              <div
                className="space-y-2 rounded-lg border border-border/70 bg-card p-2.5 text-xs"
                data-testid={`live-panel-habit-${habit.id}`}
                key={habit.id}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="truncate font-semibold text-foreground">
                        {habit.name}
                      </span>
                      <span className="inline-flex items-center gap-0.5 rounded-full border border-(--app-status-warning-border) bg-(--app-status-warning-surface) px-1.5 py-0.5 text-[10px] font-medium tabular-nums text-(--app-status-warning-text)">
                        <Icon icon={FireIcon} size={10} />
                        {t(m.habitStreak, { days: habit.streak_days })}
                      </span>
                      {habit.best_streak > 0 ? (
                        <span className="inline-flex items-center gap-0.5 rounded-full bg-muted/60 px-1.5 py-0.5 text-[10px] tabular-nums text-muted-foreground">
                          <Icon icon={Award01Icon} size={10} />
                          {t(m.habitBestStreak, { days: habit.best_streak })}
                        </span>
                      ) : null}
                    </div>
                    <p className="mt-0.5 text-[11px] tabular-nums text-muted-foreground">
                      {t(m.habitProgress, {
                        current: habit.current_today,
                        target,
                        unit: habit.unit,
                      })}
                    </p>
                  </div>
                  {!readOnly && onUpdateBlock ? (
                    <Button
                      onClick={() => handleCheckIn(habit)}
                      size="compact"
                      tone={completed ? "secondary" : "primary"}
                      type="button"
                    >
                      {completed ? (
                        <>
                          <Icon icon={CheckmarkCircle02Icon} size={12} />
                          {t(m.habitDoneToday)}
                        </>
                      ) : (
                        t(m.habitCheckIn)
                      )}
                    </Button>
                  ) : null}
                </div>

                <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
                  <div
                    className={cn(
                      "h-full rounded-full transition-all duration-200",
                      completed ? "bg-app-success" : "bg-primary",
                    )}
                    style={{ width: `${pct}%` }}
                  />
                </div>

                {history.length > 0 ? (
                  <div className="flex items-center gap-1">
                    {history.slice(-7).map((day) => (
                      <span
                        className={cn(
                          "h-2 flex-1 rounded-sm",
                          day.completed ? "bg-app-success" : "bg-muted",
                        )}
                        key={day.date}
                        title={`${day.date}: ${day.value}`}
                      />
                    ))}
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      )}

      {!readOnly && onUpdateBlock ? (
        <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
          <input
            aria-label={t(m.habitAddPlaceholder)}
            className="h-8 min-w-36 flex-1 rounded-lg border border-border bg-background px-2.5 text-xs text-foreground placeholder:text-app-placeholder focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            maxLength={120}
            onChange={(event) => setNameDraft(event.target.value)}
            onKeyDown={(event) => {
              if (isImeComposition(event)) return;
              if (event.key === "Enter") {
                event.preventDefault();
                handleAddHabit();
              }
            }}
            placeholder={t(m.habitAddPlaceholder)}
            type="text"
            value={nameDraft}
          />
          <input
            aria-label={t(m.habitAddTargetPlaceholder)}
            className="h-8 w-16 rounded-lg border border-border bg-background px-2 text-xs tabular-nums text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            min={1}
            onChange={(event) => setTargetDraft(event.target.value)}
            placeholder={t(m.habitAddTargetPlaceholder)}
            type="number"
            value={targetDraft}
          />
          <input
            aria-label={t(m.habitAddUnitPlaceholder)}
            className="h-8 w-20 rounded-lg border border-border bg-background px-2 text-xs text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            maxLength={32}
            onChange={(event) => setUnitDraft(event.target.value)}
            placeholder={t(m.habitAddUnitPlaceholder)}
            type="text"
            value={unitDraft}
          />
          <Button
            disabled={!nameDraft.trim()}
            onClick={handleAddHabit}
            size="compact"
            tone="secondary"
            type="button"
          >
            <Icon icon={PlusSignIcon} size={12} />
            {t(m.habitAddButton)}
          </Button>
        </div>
      ) : null}
    </div>
  );
}

function MetricGridBlockBody({
  block,
  compact,
}: {
  block: LivePanelBlock;
  compact: boolean;
}) {
  const metrics = Array.isArray(block.metrics)
    ? block.metrics.filter(
        (metric): metric is LivePanelMetric =>
          Boolean(metric) && typeof metric === "object",
      )
    : [];
  return (
    <div
      className={cn(
        "grid gap-2",
        compact ? "grid-cols-2" : "grid-cols-2 sm:grid-cols-3",
      )}
    >
      {metrics.map((metric) => (
        <div
          className={cn(
            "flex min-w-0 flex-col justify-between gap-1 rounded-lg border p-2.5",
            livePanelToneClass(metric.tone),
          )}
          key={metric.id}
        >
          <span className="truncate text-[11px] opacity-85">
            {metric.label}
          </span>
          <div className="flex flex-wrap items-baseline justify-between gap-1">
            <strong className="text-base font-semibold tabular-nums">
              {metric.value}
            </strong>
            {metric.delta ? (
              <span className="text-[11px] font-medium tabular-nums opacity-85">
                {metric.delta}
              </span>
            ) : null}
          </div>
          {metric.source_label ? (
            <span className="truncate text-[10px] opacity-70">
              {metric.source_label}
            </span>
          ) : null}
        </div>
      ))}
    </div>
  );
}

const CHART_MODES: readonly LivePanelChartType[] = [
  "line",
  "bar",
  "area",
  "table",
];

function ChartBlockBody({
  block,
  onUpdateBlock,
  readOnly,
}: {
  block: LivePanelBlock;
  onUpdateBlock?: (nextBlock: LivePanelBlock) => void;
  readOnly: boolean;
}) {
  const t = useT();
  const [localChartType, setLocalChartType] =
    useState<LivePanelChartType | null>(null);
  const [selectedCategory, setSelectedCategory] = useState<string>("all");

  const activeType: LivePanelChartType =
    localChartType ?? block.chart_type ?? "line";
  const allPoints = Array.isArray(block.points)
    ? block.points.filter(
        (point): point is LivePanelChartPoint =>
          Boolean(point) && typeof point === "object",
      )
    : [];
  const categories = Array.from(
    new Set(
      allPoints
        .map((point) => point.category?.trim() ?? "")
        .filter((category) => category.length > 0),
    ),
  );
  const points =
    selectedCategory === "all"
      ? allPoints
      : allPoints.filter((point) => point.category === selectedCategory);

  function selectChartType(nextType: LivePanelChartType) {
    if (!readOnly && onUpdateBlock) {
      setLocalChartType(null);
      onUpdateBlock({ ...block, chart_type: nextType });
    } else {
      setLocalChartType(nextType);
    }
  }

  return (
    <div className="space-y-2.5" data-chart-type={activeType}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className={LIVE_PANEL_SEGMENTED_GROUP_CLASS} role="group">
          {CHART_MODES.map((mode) => {
            const isActive = activeType === mode;
            const label =
              mode === "bar"
                ? m.chartModeBar
                : mode === "area"
                  ? m.chartModeArea
                  : mode === "table"
                    ? m.chartModeTable
                    : m.chartModeLine;
            return (
              <button
                aria-pressed={isActive}
                className={cn(
                  "rounded-md px-2 py-0.5 text-[11px] font-medium transition-colors",
                  isActive
                    ? "bg-card text-foreground shadow-xs"
                    : "text-muted-foreground hover:text-foreground",
                )}
                key={mode}
                onClick={() => selectChartType(mode)}
                type="button"
              >
                {t(label)}
              </button>
            );
          })}
        </div>

        {categories.length > 1 ? (
          <div className="flex flex-wrap items-center gap-1">
            <button
              aria-pressed={selectedCategory === "all"}
              className={cn(
                "rounded-full border px-2 py-0.5 text-[10px] font-medium",
                selectedCategory === "all"
                  ? "border-primary/40 bg-primary/10 text-primary"
                  : "border-border bg-card text-muted-foreground hover:text-foreground",
              )}
              onClick={() => setSelectedCategory("all")}
              type="button"
            >
              {t(m.allTagsFilter)}
            </button>
            {categories.map((cat) => (
              <button
                aria-pressed={selectedCategory === cat}
                className={cn(
                  "rounded-full border px-2 py-0.5 text-[10px] font-medium",
                  selectedCategory === cat
                    ? "border-primary/40 bg-primary/10 text-primary"
                    : "border-border bg-card text-muted-foreground hover:text-foreground",
                )}
                key={cat}
                onClick={() => setSelectedCategory(cat)}
                type="button"
              >
                {cat}
              </button>
            ))}
          </div>
        ) : null}
      </div>

      {points.length === 0 ? (
        <p className="py-3 text-center text-xs text-muted-foreground">
          {t(m.chartEmpty)}
        </p>
      ) : activeType === "table" ? (
        <div className="overflow-x-auto rounded-lg border border-border/70 bg-card">
          <table className="w-full border-collapse text-left text-xs">
            <thead>
              <tr className="border-b border-border/70 bg-muted/35 text-[11px] text-muted-foreground">
                <th className="px-2.5 py-1.5 font-medium">
                  {t(m.chartLabelColumn)}
                </th>
                <th className="px-2.5 py-1.5 text-right font-medium">
                  {t(m.chartValueColumn)}
                </th>
                {categories.length > 0 ? (
                  <th className="px-2.5 py-1.5 font-medium">
                    {t(m.chartCategoryColumn)}
                  </th>
                ) : null}
                <th className="px-2.5 py-1.5 font-medium">
                  {t(m.chartNoteColumn)}
                </th>
              </tr>
            </thead>
            <tbody>
              {points.map((point, index) => (
                <tr
                  className="border-b border-border/50 last:border-b-0"
                  key={`${point.label}-${index}`}
                >
                  <td className="px-2.5 py-1.5 font-medium text-foreground">
                    {point.label}
                  </td>
                  <td className="px-2.5 py-1.5 text-right tabular-nums text-foreground">
                    {point.value}
                    {block.unit ? ` ${block.unit}` : ""}
                  </td>
                  {categories.length > 0 ? (
                    <td className="px-2.5 py-1.5 text-muted-foreground">
                      {point.category ?? "—"}
                    </td>
                  ) : null}
                  <td className="px-2.5 py-1.5 text-muted-foreground">
                    {point.note ?? "—"}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <DeclarativeSvgChart
          chartType={activeType}
          points={points}
          title={block.title}
          unit={block.unit}
        />
      )}
    </div>
  );
}

function DeclarativeSvgChart({
  chartType,
  points,
  title,
  unit,
}: {
  chartType: "line" | "bar" | "area";
  points: readonly LivePanelChartPoint[];
  title: string;
  unit?: string;
}) {
  const width = 360;
  const height = 152;
  const padX = 28;
  const padTop = 20;
  const padBottom = 26;
  const plotW = width - padX * 2;
  const plotH = height - padTop - padBottom;

  const maxVal = Math.max(
    1,
    ...points.map((p) => (Number.isFinite(p.value) ? Math.max(0, p.value) : 0)),
  );
  const stepX = points.length > 1 ? plotW / (points.length - 1) : 0;
  const barSlot = plotW / Math.max(1, points.length);
  const barWidth = Math.max(12, Math.min(34, barSlot * 0.62));

  const coords = points.map((point, index) => {
    const val = Number.isFinite(point.value) ? Math.max(0, point.value) : 0;
    const x =
      chartType === "bar"
        ? padX + index * barSlot + barSlot / 2
        : points.length === 1
          ? padX + plotW / 2
          : padX + index * stepX;
    const y = padTop + plotH - (val / maxVal) * plotH;
    return { x, y, val, point };
  });

  const polylinePoints = coords
    .map((c) => `${c.x.toFixed(1)},${c.y.toFixed(1)}`)
    .join(" ");
  const baselineY = padTop + plotH;
  const areaPoints =
    coords.length > 0
      ? `${coords[0]!.x.toFixed(1)},${baselineY.toFixed(1)} ${polylinePoints} ${coords[coords.length - 1]!.x.toFixed(1)},${baselineY.toFixed(1)}`
      : "";

  return (
    <div className="rounded-lg border border-border/70 bg-card p-2">
      <svg
        aria-label={title}
        className="h-36 w-full overflow-visible"
        role="img"
        viewBox={`0 0 ${width} ${height}`}
      >
        {[0, 0.5, 1].map((ratio) => {
          const gy = padTop + plotH * ratio;
          return (
            <line
              className="stroke-border/60"
              key={ratio}
              strokeDasharray="3 3"
              strokeWidth="1"
              x1={padX}
              x2={width - padX}
              y1={gy}
              y2={gy}
            />
          );
        })}

        {chartType === "bar" ? (
          coords.map((c, idx) => {
            const barHeight = Math.max(2, baselineY - c.y);
            return (
              <g key={`${c.point.label}-${idx}`}>
                <rect
                  className="fill-primary/85 transition-opacity hover:opacity-100"
                  height={barHeight}
                  rx={4}
                  width={barWidth}
                  x={c.x - barWidth / 2}
                  y={c.y}
                >
                  <title>
                    {`${c.point.label}: ${c.val}${unit ? ` ${unit}` : ""}`}
                  </title>
                </rect>
                <text
                  className="fill-muted-foreground text-[9px] tabular-nums"
                  textAnchor="middle"
                  x={c.x}
                  y={Math.max(10, c.y - 4)}
                >
                  {c.val}
                </text>
              </g>
            );
          })
        ) : (
          <>
            {chartType === "area" && areaPoints ? (
              <polygon className="fill-primary/15" points={areaPoints} />
            ) : null}
            <polyline
              className="fill-none stroke-primary"
              points={polylinePoints}
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth="2.5"
            />
            {coords.map((c, idx) => (
              <g key={`${c.point.label}-${idx}`}>
                <circle
                  className="fill-primary stroke-card"
                  cx={c.x}
                  cy={c.y}
                  r={3.5}
                  strokeWidth="1.5"
                >
                  <title>
                    {`${c.point.label}: ${c.val}${unit ? ` ${unit}` : ""}`}
                  </title>
                </circle>
                <text
                  className="fill-muted-foreground text-[9px] tabular-nums"
                  textAnchor="middle"
                  x={c.x}
                  y={Math.max(10, c.y - 6)}
                >
                  {c.val}
                </text>
              </g>
            ))}
          </>
        )}

        {coords.map((c, idx) => (
          <text
            className="fill-muted-foreground text-[9px]"
            key={`lbl-${c.point.label}-${idx}`}
            textAnchor="middle"
            x={c.x}
            y={height - 6}
          >
            {String(c.point.label ?? "").slice(0, 10)}
          </text>
        ))}
      </svg>
    </div>
  );
}

function ActionBarBlockBody({
  actionBusyId,
  actionStatusMessage,
  block,
  onDismissApproval,
  onRunAction,
  onUpdateBlock,
  pendingApproval,
  readOnly,
  rooms,
  routines,
  skills,
}: {
  actionBusyId: string | null;
  actionStatusMessage?: string | null;
  block: LivePanelBlock;
  onDismissApproval?: () => void;
  onRunAction?: (
    blockId: string,
    action: LivePanelAction,
    approved?: boolean,
  ) => Promise<void> | void;
  onUpdateBlock?: (nextBlock: LivePanelBlock) => void;
  pendingApproval: PendingActionApproval | null;
  readOnly: boolean;
  rooms: readonly TeamHubRoomListItem[];
  routines: readonly TeamHubRoutine[];
  skills: readonly LivePanelSkillOption[];
}) {
  const t = useT();
  const [adding, setAdding] = useState(false);
  const [label, setLabel] = useState("");
  const [actionKind, setActionKind] =
    useState<LivePanelActionKind>("refresh_panel");
  const [routineId, setRoutineId] = useState("");
  const [skillId, setSkillId] = useState("");
  const safeRooms = Array.isArray(rooms)
    ? rooms.filter(
        (room): room is TeamHubRoomListItem =>
          Boolean(room) && typeof room === "object",
      )
    : [];
  const safeRoutines = Array.isArray(routines)
    ? routines.filter(
        (routine): routine is TeamHubRoutine =>
          Boolean(routine) && typeof routine === "object",
      )
    : [];
  const safeSkills = Array.isArray(skills)
    ? skills.filter(
        (skill): skill is LivePanelSkillOption =>
          Boolean(skill) && typeof skill === "object",
      )
    : [];
  const [roomId, setRoomId] = useState(safeRooms[0]?.id ?? "");
  const [prompt, setPrompt] = useState("");

  const actions = Array.isArray(block.actions)
    ? block.actions.filter(
        (action): action is LivePanelAction =>
          Boolean(action) && typeof action === "object",
      )
    : [];

  function handleSaveAction() {
    const trimmedLabel = label.trim();
    if (!trimmedLabel || !onUpdateBlock) return;
    const selectedSkill = safeSkills.find((s) => s.skillId === skillId);
    const safetyLevel =
      actionKind === "refresh_panel" ? "read_only" : "requires_approval";
    const nextAction: LivePanelAction = {
      id: makeBlockItemId("act"),
      label: trimmedLabel,
      action_kind: actionKind,
      safety_level: safetyLevel,
      ...(actionKind === "run_routine" && routineId
        ? { routine_id: routineId }
        : {}),
      ...(actionKind === "invoke_skill" && selectedSkill
        ? {
            skill_id: selectedSkill.skillId,
            skill_version: selectedSkill.version,
          }
        : {}),
      ...(actionKind === "send_prompt" || actionKind === "invoke_skill"
        ? {
            room_id: roomId || safeRooms[0]?.id || undefined,
            prompt: prompt.trim() || undefined,
          }
        : {}),
    };
    onUpdateBlock({
      ...block,
      actions: [...actions, nextAction],
    });
    setLabel("");
    setPrompt("");
    setAdding(false);
  }

  return (
    <div className="space-y-2.5">
      {actions.length === 0 ? (
        <p className="py-1 text-xs text-muted-foreground">{t(m.actionEmpty)}</p>
      ) : (
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          {actions.map((action) => {
            const isBusy = actionBusyId === action.id;
            const requiresApproval =
              action.safety_level === "requires_approval";
            return (
              <div
                className="flex flex-col justify-between gap-2 rounded-lg border border-border/70 bg-card p-2.5 text-xs"
                data-testid={`live-panel-action-${action.id}`}
                key={action.id}
              >
                <div className="space-y-1">
                  <div className="flex items-start justify-between gap-1.5">
                    <span className="font-semibold text-foreground [overflow-wrap:anywhere]">
                      {action.label}
                    </span>
                    <span
                      className={cn(
                        "inline-flex shrink-0 items-center gap-0.5 rounded-full border px-1.5 py-0.5 text-[10px] font-medium",
                        requiresApproval
                          ? LIVE_PANEL_TONE_CLASSES.warning
                          : LIVE_PANEL_TONE_CLASSES.positive,
                      )}
                    >
                      <Icon
                        icon={requiresApproval ? Shield01Icon : FlashIcon}
                        size={10}
                      />
                      {t(
                        requiresApproval
                          ? m.actionSafetyApproval
                          : m.actionSafetyReadOnly,
                      )}
                    </span>
                  </div>
                  {action.description ? (
                    <p className="text-[11px] leading-snug text-muted-foreground">
                      {action.description}
                    </p>
                  ) : null}
                </div>

                <div className="flex items-center justify-between gap-2">
                  <span className="text-[10px] text-muted-foreground">
                    {action.last_run_status === "succeeded"
                      ? t(m.actionStatusSucceeded)
                      : action.last_run_status === "failed"
                        ? t(m.actionStatusFailed)
                        : action.last_run_status === "pending_approval"
                          ? t(m.actionStatusPendingApproval)
                          : null}
                  </span>
                  {!readOnly && onRunAction ? (
                    <Button
                      disabled={isBusy}
                      onClick={() => void onRunAction(block.id, action, false)}
                      size="compact"
                      tone={requiresApproval ? "secondary" : "primary"}
                      type="button"
                    >
                      <Icon icon={FlashIcon} size={11} />
                      {isBusy ? t(m.actionRunning) : t(m.actionRun)}
                    </Button>
                  ) : null}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {pendingApproval ? (
        <div
          className="space-y-2 rounded-xl border border-(--app-status-warning-border) bg-(--app-status-warning-surface) p-3 text-xs text-(--app-status-warning-text)"
          data-testid={`live-panel-approval-guardrail-${pendingApproval.actionId}`}
          role="alert"
        >
          <div className="flex items-center gap-1.5 font-semibold">
            <Icon icon={Shield01Icon} size={14} />
            <span>{t(m.approvalGuardrailTitle)}</span>
          </div>
          <p className="text-[11px] opacity-90">{t(m.approvalGuardrailHint)}</p>
          <div className="space-y-1 rounded-lg bg-background/80 p-2 text-[11px] text-foreground">
            <div>
              <span className="font-medium">{t(m.approvalTargetLabel)}: </span>
              <span>{pendingApproval.preview.target_summary}</span>
            </div>
            {pendingApproval.preview.payload_preview ? (
              <div className="[overflow-wrap:anywhere]">
                <span className="font-medium">
                  {t(m.approvalPreviewLabel)}:{" "}
                </span>
                <span>{pendingApproval.preview.payload_preview}</span>
              </div>
            ) : null}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              data-voice-risk="confirm"
              disabled={actionBusyId === pendingApproval.actionId}
              onClick={() => {
                const targetAction = actions.find(
                  (a) => a.id === pendingApproval.actionId,
                );
                if (targetAction && onRunAction) {
                  void onRunAction(block.id, targetAction, true);
                }
              }}
              size="compact"
              tone="primary"
              type="button"
            >
              {t(m.approvalApproveRun)}
            </Button>
            <Button
              data-voice-risk="confirm"
              onClick={onDismissApproval}
              size="compact"
              tone="ghost"
              type="button"
            >
              {t(m.approvalDecline)}
            </Button>
          </div>
        </div>
      ) : null}

      {actionStatusMessage ? (
        <p
          className="rounded-lg border border-border bg-card px-2.5 py-1.5 text-[11px] text-foreground"
          role="status"
        >
          {actionStatusMessage}
        </p>
      ) : null}

      {!readOnly && onUpdateBlock ? (
        adding ? (
          <div className="space-y-2 rounded-lg border border-border bg-card p-2.5 text-xs">
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              <label className="space-y-1">
                <span className="text-[11px] font-medium text-muted-foreground">
                  {t(m.actionLabelInput)}
                </span>
                <input
                  className="h-8 w-full rounded-lg border border-border bg-background px-2.5 text-xs text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  maxLength={80}
                  onChange={(event) => setLabel(event.target.value)}
                  placeholder={t(m.actionLabelPlaceholder)}
                  type="text"
                  value={label}
                />
              </label>
              <div className="space-y-1">
                <span className="text-[11px] font-medium text-muted-foreground">
                  {t(m.actionKindLabel)}
                </span>
                <Select
                  aria-label={t(m.actionKindLabel)}
                  className="h-8 w-full text-xs"
                  onValueChange={(val) =>
                    setActionKind(val as LivePanelActionKind)
                  }
                  value={actionKind}
                >
                  <SelectItem value="refresh_panel">
                    {t(m.actionKindRefresh)}
                  </SelectItem>
                  <SelectItem value="run_routine">
                    {t(m.actionKindRoutine)}
                  </SelectItem>
                  <SelectItem value="invoke_skill">
                    {t(m.actionKindSkill)}
                  </SelectItem>
                  <SelectItem value="send_prompt">
                    {t(m.actionKindPrompt)}
                  </SelectItem>
                </Select>
              </div>
            </div>

            {actionKind === "run_routine" ? (
              <div className="space-y-1">
                <span className="text-[11px] font-medium text-muted-foreground">
                  {t(m.actionRoutineSelect)}
                </span>
                <Select
                  aria-label={t(m.actionRoutineSelect)}
                  className="h-8 w-full text-xs"
                  onValueChange={setRoutineId}
                  value={routineId}
                >
                  <SelectItem value="">{t(m.automationNoneOption)}</SelectItem>
                  {safeRoutines.map((routine) => (
                    <SelectItem key={routine.id} value={routine.id}>
                      {routine.name}
                    </SelectItem>
                  ))}
                </Select>
              </div>
            ) : null}

            {actionKind === "invoke_skill" ? (
              <div className="space-y-1">
                <span className="text-[11px] font-medium text-muted-foreground">
                  {t(m.actionSkillSelect)}
                </span>
                <Select
                  aria-label={t(m.actionSkillSelect)}
                  className="h-8 w-full text-xs"
                  onValueChange={setSkillId}
                  value={skillId}
                >
                  <SelectItem value="">—</SelectItem>
                  {safeSkills.map((skill) => (
                    <SelectItem key={skill.skillId} value={skill.skillId}>
                      {skill.title} (v{skill.version})
                    </SelectItem>
                  ))}
                </Select>
              </div>
            ) : null}

            {actionKind === "send_prompt" || actionKind === "invoke_skill" ? (
              <div className="space-y-2">
                {safeRooms.length > 0 ? (
                  <div className="space-y-1">
                    <span className="text-[11px] font-medium text-muted-foreground">
                      {t(m.actionRoomSelect)}
                    </span>
                    <Select
                      aria-label={t(m.actionRoomSelect)}
                      className="h-8 w-full text-xs"
                      onValueChange={setRoomId}
                      value={roomId}
                    >
                      {safeRooms.map((room) => (
                        <SelectItem key={room.id} value={room.id}>
                          {room.direct_peer?.display_name || room.name}
                        </SelectItem>
                      ))}
                    </Select>
                  </div>
                ) : null}
                <input
                  className="h-8 w-full rounded-lg border border-border bg-background px-2.5 text-xs text-foreground placeholder:text-app-placeholder"
                  maxLength={400}
                  onChange={(event) => setPrompt(event.target.value)}
                  placeholder={t(m.actionPromptPlaceholder)}
                  type="text"
                  value={prompt}
                />
              </div>
            ) : null}

            <div className="flex items-center gap-2">
              <Button
                disabled={!label.trim()}
                onClick={handleSaveAction}
                size="compact"
                tone="primary"
                type="button"
              >
                {t(m.actionSaveButton)}
              </Button>
              <Button
                onClick={() => setAdding(false)}
                size="compact"
                tone="ghost"
                type="button"
              >
                {t(m.actionAddCancel)}
              </Button>
            </div>
          </div>
        ) : (
          <Button
            onClick={() => setAdding(true)}
            size="compact"
            tone="ghost"
            type="button"
          >
            <Icon icon={PlusSignIcon} size={12} />
            {t(m.actionAddToggle)}
          </Button>
        )
      ) : null}
    </div>
  );
}

function MarkdownNoteBlockBody({ block }: { block: LivePanelBlock }) {
  const lines = (typeof block.body === "string" ? block.body : "")
    .split("\n")
    .filter((l) => l.trim().length > 0);
  return (
    <div className="space-y-1.5 text-xs leading-relaxed text-muted-foreground">
      {lines.map((line, index) => {
        const trimmed = line.trim();
        if (trimmed.startsWith("- ") || trimmed.startsWith("* ")) {
          return (
            <div className="flex items-start gap-1.5" key={index}>
              <span aria-hidden="true" className="text-primary">
                •
              </span>
              <span className="[overflow-wrap:anywhere]">
                {trimmed.slice(2)}
              </span>
            </div>
          );
        }
        if (trimmed.startsWith("### ") || trimmed.startsWith("## ")) {
          return (
            <p className="font-semibold text-foreground" key={index}>
              {trimmed.replace(/^#{2,3}\s+/u, "")}
            </p>
          );
        }
        return (
          <p className="[overflow-wrap:anywhere]" key={index}>
            {trimmed}
          </p>
        );
      })}
    </div>
  );
}
