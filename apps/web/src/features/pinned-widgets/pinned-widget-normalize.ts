import type { components } from "@linger/wire-contracts/teamhub-public/types";

import {
  isPlainRecord,
  nonEmptyString,
  safeFiniteNumber,
  safeString,
} from "@/lib/payload-records";

type CommuteBriefing = components["schemas"]["CommuteBriefing"];
type LivePanelActionApprovalPreview =
  components["schemas"]["LivePanelActionApprovalPreview"];
type LivePanelActionExecuteResponse =
  components["schemas"]["LivePanelActionExecuteResponse"];
type LivePanelActionKind = components["schemas"]["LivePanelActionKind"];
type LivePanelActionRunStatus =
  components["schemas"]["LivePanelActionRunStatus"];
type LivePanelActionSafetyLevel =
  components["schemas"]["LivePanelActionSafetyLevel"];
type LivePanelBlock = components["schemas"]["LivePanelBlock"];
type LivePanelBlockKind = components["schemas"]["LivePanelBlockKind"];
type LivePanelChartType = components["schemas"]["LivePanelChartType"];
type LivePanelKind = components["schemas"]["LivePanelKind"];
type LivePanelRefreshStatus = components["schemas"]["LivePanelRefreshStatus"];
type LivePanelShare = components["schemas"]["LivePanelShare"];
type LivePanelSpec = components["schemas"]["LivePanelSpec"];
type LivePanelTemplateKind = components["schemas"]["LivePanelTemplateKind"];
type LivePanelTodoPriority = components["schemas"]["LivePanelTodoPriority"];
type PinnedBriefingResponse = components["schemas"]["PinnedBriefingResponse"];
type PinnedWidget = components["schemas"]["PinnedWidget"];
type PinnedWidgetSizePreset = components["schemas"]["PinnedWidgetSizePreset"];

export { isPlainRecord, nonEmptyString, safeString };

const LIVE_PANEL_BLOCK_KINDS = new Set<LivePanelBlockKind>([
  "todo_list",
  "habit_tracker",
  "metric_grid",
  "chart",
  "action_bar",
  "markdown_note",
]);

const LIVE_PANEL_CHART_TYPES = new Set<LivePanelChartType>([
  "line",
  "bar",
  "area",
  "table",
]);

const LIVE_PANEL_TEMPLATE_KINDS = new Set<LivePanelTemplateKind>([
  "custom",
  "daily_todo",
  "habit_tracker",
  "briefing_dashboard",
  "quick_actions",
]);

const PINNED_WIDGET_SIZE_PRESETS = new Set<PinnedWidgetSizePreset>([
  "compact",
  "medium",
  "wide",
]);

const LIVE_PANEL_ACTION_KINDS = new Set<LivePanelActionKind>([
  "refresh_panel",
  "run_routine",
  "invoke_skill",
  "send_prompt",
]);

const LIVE_PANEL_ACTION_SAFETY_LEVELS = new Set<LivePanelActionSafetyLevel>([
  "read_only",
  "requires_approval",
]);

const LIVE_PANEL_ACTION_RUN_STATUSES = new Set<LivePanelActionRunStatus>([
  "idle",
  "succeeded",
  "failed",
  "pending_approval",
]);

const LIVE_PANEL_TODO_PRIORITIES = new Set<LivePanelTodoPriority>([
  "low",
  "medium",
  "high",
]);

const LIVE_PANEL_REFRESH_STATUSES = new Set<LivePanelRefreshStatus>([
  "idle",
  "refreshing",
  "succeeded",
  "failed",
]);

export function normalizeBlockKind(value: unknown): LivePanelBlockKind {
  return typeof value === "string" &&
    LIVE_PANEL_BLOCK_KINDS.has(value as LivePanelBlockKind)
    ? (value as LivePanelBlockKind)
    : "markdown_note";
}

export function normalizeChartType(
  value: unknown,
): LivePanelChartType | undefined {
  return typeof value === "string" &&
    LIVE_PANEL_CHART_TYPES.has(value as LivePanelChartType)
    ? (value as LivePanelChartType)
    : undefined;
}

export function normalizeTemplateKind(
  value: unknown,
  fallback: LivePanelTemplateKind = "custom",
): LivePanelTemplateKind {
  if (
    typeof value === "string" &&
    LIVE_PANEL_TEMPLATE_KINDS.has(value as LivePanelTemplateKind)
  ) {
    return value as LivePanelTemplateKind;
  }
  return LIVE_PANEL_TEMPLATE_KINDS.has(fallback) ? fallback : "custom";
}

export function normalizeSizePreset(value: unknown): PinnedWidgetSizePreset {
  return typeof value === "string" &&
    PINNED_WIDGET_SIZE_PRESETS.has(value as PinnedWidgetSizePreset)
    ? (value as PinnedWidgetSizePreset)
    : "medium";
}

function normalizePanelKind(value: unknown): LivePanelKind | undefined {
  return value === "widget" || value === "briefing" || value === "live_panel"
    ? value
    : undefined;
}

function normalizeRefreshStatus(
  value: unknown,
): LivePanelRefreshStatus | undefined {
  return typeof value === "string" &&
    LIVE_PANEL_REFRESH_STATUSES.has(value as LivePanelRefreshStatus)
    ? (value as LivePanelRefreshStatus)
    : undefined;
}

function normalizeActionKind(value: unknown): LivePanelActionKind {
  return typeof value === "string" &&
    LIVE_PANEL_ACTION_KINDS.has(value as LivePanelActionKind)
    ? (value as LivePanelActionKind)
    : "refresh_panel";
}

function normalizeActionSafetyLevel(
  value: unknown,
): LivePanelActionSafetyLevel {
  return typeof value === "string" &&
    LIVE_PANEL_ACTION_SAFETY_LEVELS.has(value as LivePanelActionSafetyLevel)
    ? (value as LivePanelActionSafetyLevel)
    : "read_only";
}

function normalizeActionRunStatus(
  value: unknown,
): LivePanelActionRunStatus | undefined {
  return typeof value === "string" &&
    LIVE_PANEL_ACTION_RUN_STATUSES.has(value as LivePanelActionRunStatus)
    ? (value as LivePanelActionRunStatus)
    : undefined;
}

function normalizeTodoPriority(
  value: unknown,
): LivePanelTodoPriority | undefined {
  return typeof value === "string" &&
    LIVE_PANEL_TODO_PRIORITIES.has(value as LivePanelTodoPriority)
    ? (value as LivePanelTodoPriority)
    : undefined;
}

function normalizeMetricTone(
  value: unknown,
): "neutral" | "positive" | "warning" | "danger" | undefined {
  return value === "neutral" ||
    value === "positive" ||
    value === "warning" ||
    value === "danger"
    ? value
    : undefined;
}

export function normalizeBriefing(value: unknown): CommuteBriefing | undefined {
  if (!isPlainRecord(value)) return undefined;
  const rawDays = safeFiniteNumber(value.days, 1);
  const rawSeconds = safeFiniteNumber(value.seconds, 60);
  const days = Math.min(31, Math.max(1, Math.round(rawDays)));
  const seconds = Math.min(300, Math.max(15, Math.round(rawSeconds)));
  const roomIds = Array.isArray(value.room_ids)
    ? value.room_ids.filter(
        (entry): entry is string =>
          typeof entry === "string" && entry.trim().length > 0,
      )
    : [];
  return {
    days,
    room_ids: roomIds,
    seconds,
  };
}

export function normalizeShare(value: unknown): LivePanelShare | null {
  if (!isPlainRecord(value)) return null;
  const id = nonEmptyString(value.id);
  if (!id) return null;
  return {
    ...value,
    allow_team_live_refresh: value.allow_team_live_refresh === true,
    companion_slug: safeString(value.companion_slug),
    created_at: safeString(value.created_at),
    description: safeString(value.description),
    id,
    share_token: safeString(value.share_token),
    share_url: safeString(value.share_url),
    title: safeString(value.title),
  } as LivePanelShare;
}

export function normalizeShareList(items: unknown): LivePanelShare[] {
  if (!Array.isArray(items)) return [];
  return items.flatMap((item) => {
    const share = normalizeShare(item);
    return share ? [share] : [];
  });
}

export function normalizeWidget(value: unknown): PinnedWidget | null {
  if (!isPlainRecord(value)) return null;
  const id = nonEmptyString(value.id);
  if (!id) return null;
  const summary = isPlainRecord(value.summary_json) ? value.summary_json : {};
  const rawMetrics = summary.metrics;
  const metrics = Array.isArray(rawMetrics)
    ? rawMetrics.flatMap((metric) => {
        if (!isPlainRecord(metric)) return [];
        return [
          {
            ...metric,
            delta: safeString(metric.delta),
            label: safeString(metric.label),
            tone: normalizeMetricTone(metric.tone),
            unit: safeString(metric.unit),
            value: safeString(metric.value),
          },
        ];
      })
    : [];
  const briefing = normalizeBriefing(summary.briefing);
  const templateKind =
    value.template_kind !== undefined
      ? normalizeTemplateKind(value.template_kind)
      : undefined;
  const panelSpec = isPlainRecord(value.panel_spec)
    ? normalizeLivePanelSpec(
        value.panel_spec as unknown as LivePanelSpec,
        templateKind ?? "custom",
      )
    : undefined;
  return {
    ...value,
    bound_routine_id: nonEmptyString(value.bound_routine_id) ?? undefined,
    created_at: safeString(value.created_at),
    description: safeString(value.description),
    desktop_pinned: value.desktop_pinned === true,
    dock_home: value.dock_home === true,
    dock_sidebar: value.dock_sidebar === true,
    html_fragment: safeString(value.html_fragment),
    id,
    last_refreshed_at: nonEmptyString(value.last_refreshed_at) ?? undefined,
    owner_actor_id: safeString(value.owner_actor_id),
    panel_kind: normalizePanelKind(value.panel_kind),
    panel_spec: panelSpec,
    refresh_error_code: nonEmptyString(value.refresh_error_code) ?? undefined,
    refresh_status: normalizeRefreshStatus(value.refresh_status),
    size_preset: normalizeSizePreset(value.size_preset),
    source_message_id: safeString(value.source_message_id),
    source_room_id: safeString(value.source_room_id),
    subtitle: safeString(value.subtitle),
    summary_json: {
      headline: safeString(summary.headline),
      metrics,
      ...(briefing ? { briefing } : {}),
      ...(nonEmptyString(summary.updated_label)
        ? { updated_label: nonEmptyString(summary.updated_label)! }
        : {}),
    },
    template_kind: templateKind,
    tenant_id: safeString(value.tenant_id),
    title: safeString(value.title),
    updated_at: safeString(value.updated_at),
  } as unknown as PinnedWidget;
}

export function normalizeWidgetList(items: unknown): PinnedWidget[] {
  if (!Array.isArray(items)) return [];
  return items.flatMap((item) => {
    const widget = normalizeWidget(item);
    return widget ? [widget] : [];
  });
}

export interface SafeSkillManifest {
  readonly manifest_version: string;
  readonly name: string;
  readonly skill_id: string;
}

export function normalizeSkillManifests(items: unknown): SafeSkillManifest[] {
  if (!Array.isArray(items)) return [];
  return items.flatMap((item) => {
    if (!isPlainRecord(item)) return [];
    const skillId = nonEmptyString(item.skill_id);
    if (!skillId) return [];
    return [
      {
        manifest_version: safeString(item.manifest_version),
        name: safeString(item.name),
        skill_id: skillId,
      },
    ];
  });
}

function objectArray(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) return [];
  return value.filter(isPlainRecord);
}

export function normalizeLivePanelSpec(
  spec: LivePanelSpec | null | undefined,
  fallbackTemplateKind: LivePanelTemplateKind = "custom",
): LivePanelSpec {
  const safeFallback = normalizeTemplateKind(fallbackTemplateKind);
  if (!isPlainRecord(spec)) {
    return {
      blocks: [],
      subtitle: "",
      template_kind: safeFallback,
      version: 1,
    };
  }
  const blocks = objectArray(spec.blocks).map((block) => {
    const kind = normalizeBlockKind(block.kind);
    return {
      ...block,
      actions: objectArray(block.actions).map((action) => ({
        ...action,
        action_kind: normalizeActionKind(action.action_kind),
        description: safeString(action.description),
        id: safeString(action.id),
        kind: safeString(action.kind),
        label: safeString(action.label),
        last_run_status: normalizeActionRunStatus(action.last_run_status),
        prompt: safeString(action.prompt),
        room_id: safeString(action.room_id),
        routine_id: safeString(action.routine_id),
        safety_level: normalizeActionSafetyLevel(action.safety_level),
        skill_id: safeString(action.skill_id),
        skill_version: safeString(action.skill_version),
        tooltip: safeString(action.tooltip),
        url: safeString(action.url),
      })),
      body: safeString(block.body),
      chart_type: normalizeChartType(block.chart_type),
      filter_tags: Array.isArray(block.filter_tags)
        ? block.filter_tags
            .filter((tag): tag is string => typeof tag === "string")
            .map((tag) => tag.trim())
            .filter((tag) => tag.length > 0)
        : undefined,
      habits: objectArray(block.habits).map((habit) => ({
        ...habit,
        best_streak: safeFiniteNumber(habit.best_streak, 0),
        current_today: safeFiniteNumber(habit.current_today, 0),
        history: objectArray(habit.history).map((day) => ({
          ...day,
          completed: day.completed === true,
          date: safeString(day.date),
          value: safeFiniteNumber(day.value, 0),
        })),
        id: safeString(habit.id),
        last_checkin_date: safeString(habit.last_checkin_date),
        name: safeString(habit.name),
        note: safeString(habit.note),
        status: safeString(habit.status),
        streak_days: safeFiniteNumber(habit.streak_days, 0),
        streak_label: safeString(habit.streak_label),
        target_per_day: safeFiniteNumber(habit.target_per_day, 1),
        title: safeString(habit.title),
        unit: safeString(habit.unit),
      })),
      id: safeString(block.id),
      items: objectArray(block.items).map((item) => ({
        ...item,
        assignee: safeString(item.assignee),
        done: item.done === true,
        due_label: safeString(item.due_label),
        id: safeString(item.id),
        note: safeString(item.note),
        priority: normalizeTodoPriority(item.priority),
        text: safeString(item.text),
        work_item_id: safeString(item.work_item_id),
      })),
      kind,
      metrics: objectArray(block.metrics).map((metric) => ({
        ...metric,
        delta: safeString(metric.delta),
        id: safeString(metric.id),
        label: safeString(metric.label),
        source_label: safeString(metric.source_label),
        tone: normalizeMetricTone(metric.tone),
        unit: safeString(metric.unit),
        value: safeString(metric.value),
      })),
      points: objectArray(block.points).map((point) => ({
        ...point,
        category: safeString(point.category),
        label: safeString(point.label),
        note: safeString(point.note),
        value: safeFiniteNumber(point.value, 0),
      })),
      replies: objectArray(block.replies).map((reply) => ({
        ...reply,
        answer: safeString(reply.answer),
        assistant_source:
          typeof reply.assistant_source === "string"
            ? reply.assistant_source
            : undefined,
        author: safeString(reply.author),
        created_at: safeString(reply.created_at),
        id: safeString(reply.id),
        mode: reply.mode === "revise" ? "revise" : "answer",
        prompt: safeString(reply.prompt),
        status: safeString(reply.status),
      })),
      source_label: safeString(block.source_label),
      subtitle: safeString(block.subtitle),
      sync_work_items: block.sync_work_items === true,
      tab_key: safeString(block.tab_key),
      title: safeString(block.title),
      unit: safeString(block.unit),
    };
  }) as unknown as LivePanelBlock[];
  return {
    active_filter: nonEmptyString(spec.active_filter) ?? undefined,
    active_tab: nonEmptyString(spec.active_tab) ?? undefined,
    blocks,
    source_prompt: nonEmptyString(spec.source_prompt) ?? undefined,
    subtitle: safeString(spec.subtitle),
    template_kind: normalizeTemplateKind(spec.template_kind, safeFallback),
    version: safeFiniteNumber(spec.version, 1),
  };
}

export function normalizeSharedPanel<T extends Record<string, unknown>>(
  value: T,
): T {
  const templateKind = normalizeTemplateKind(value.template_kind);
  const spec = isPlainRecord(value.spec)
    ? normalizeLivePanelSpec(
        value.spec as unknown as LivePanelSpec,
        templateKind,
      )
    : normalizeLivePanelSpec(undefined, templateKind);
  return {
    ...value,
    allow_team_live_refresh: value.allow_team_live_refresh === true,
    can_live_refresh: value.can_live_refresh === true,
    companion_public_url:
      typeof value.companion_public_url === "string"
        ? value.companion_public_url
        : undefined,
    description: safeString(value.description),
    html_fragment: safeString(value.html_fragment),
    html_snapshot: safeString(value.html_snapshot),
    last_refreshed_at: nonEmptyString(value.last_refreshed_at) ?? undefined,
    mode: value.mode === "live" ? "live" : "snapshot",
    published_at: safeString(value.published_at),
    share_id: safeString(value.share_id),
    spec,
    subtitle: safeString(value.subtitle),
    template_kind: templateKind,
    title: safeString(value.title),
  };
}

export function normalizeLivePanelActionExecuteResponse(
  raw: unknown,
  fallbackActionId: string,
): LivePanelActionExecuteResponse {
  if (!isPlainRecord(raw)) {
    throw new Error("Live Panel action execution returned no payload.");
  }
  const widget = normalizeWidget(raw.widget);
  const rawPreview = isPlainRecord(raw.preview) ? raw.preview : null;
  const preview: LivePanelActionApprovalPreview | undefined = rawPreview
    ? {
        action_kind: normalizeActionKind(rawPreview.action_kind),
        payload_preview:
          nonEmptyString(rawPreview.payload_preview) ?? undefined,
        safety_level: normalizeActionSafetyLevel(rawPreview.safety_level),
        target_summary: safeString(rawPreview.target_summary),
      }
    : undefined;
  return {
    action_id: nonEmptyString(raw.action_id) ?? fallbackActionId,
    message: nonEmptyString(raw.message) ?? undefined,
    preview,
    status:
      raw.status === "approval_required" ? "approval_required" : "succeeded",
    widget: widget as PinnedWidget,
  };
}

export function normalizePinnedBriefingResponse(
  raw: unknown,
): PinnedBriefingResponse {
  if (!isPlainRecord(raw)) {
    return { outline: [], outline_id: "" };
  }
  const outline = Array.isArray(raw.outline)
    ? raw.outline.filter(
        (line): line is string =>
          typeof line === "string" && line.trim().length > 0,
      )
    : [];
  return {
    audio_base64: nonEmptyString(raw.audio_base64) ?? undefined,
    outline,
    outline_id: safeString(raw.outline_id),
  };
}
