import type { components } from "@linger/wire-contracts/teamhub-public/types";

import {
  isPlainRecord,
  nonEmptyString,
  safeString,
} from "@/lib/payload-records";

type LivePanelBlock = components["schemas"]["LivePanelBlock"];
type LivePanelShare = components["schemas"]["LivePanelShare"];
type LivePanelSpec = components["schemas"]["LivePanelSpec"];
type LivePanelTemplateKind = components["schemas"]["LivePanelTemplateKind"];
type PinnedWidget = components["schemas"]["PinnedWidget"];

export { isPlainRecord, nonEmptyString, safeString };

export function normalizeShare(value: unknown): LivePanelShare | null {
  if (!isPlainRecord(value)) return null;
  const id = nonEmptyString(value.id);
  if (!id) return null;
  return {
    ...value,
    created_at: safeString(value.created_at),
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
            unit: safeString(metric.unit),
            value: safeString(metric.value),
          },
        ];
      })
    : [];
  const panelSpec = isPlainRecord(value.panel_spec)
    ? normalizeLivePanelSpec(value.panel_spec as unknown as LivePanelSpec)
    : value.panel_spec;
  return {
    ...value,
    description: safeString(value.description),
    html_fragment: safeString(value.html_fragment),
    id,
    panel_spec: panelSpec,
    source_message_id: safeString(value.source_message_id),
    source_room_id: safeString(value.source_room_id),
    subtitle: safeString(value.subtitle),
    summary_json: {
      ...summary,
      headline: safeString(summary.headline),
      metrics,
    },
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

function finiteNumber(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

export function normalizeLivePanelSpec(
  spec: LivePanelSpec | null | undefined,
  fallbackTemplateKind: LivePanelTemplateKind = "custom",
): LivePanelSpec {
  const blocks = objectArray(spec?.blocks).map((block) => ({
    ...block,
    actions: objectArray(block.actions).map((action) => ({
      ...action,
      action_kind:
        typeof action.action_kind === "string"
          ? action.action_kind
          : "refresh_panel",
      description: safeString(action.description),
      id: safeString(action.id),
      kind: safeString(action.kind),
      label: safeString(action.label),
      last_run_status:
        typeof action.last_run_status === "string"
          ? action.last_run_status
          : undefined,
      prompt: safeString(action.prompt),
      room_id: safeString(action.room_id),
      routine_id: safeString(action.routine_id),
      safety_level:
        typeof action.safety_level === "string"
          ? action.safety_level
          : "read_only",
      skill_id: safeString(action.skill_id),
      skill_version: safeString(action.skill_version),
      tooltip: safeString(action.tooltip),
      url: safeString(action.url),
    })),
    body: safeString(block.body),
    filter_tags: Array.isArray(block.filter_tags)
      ? block.filter_tags
          .filter((tag): tag is string => typeof tag === "string")
          .map((tag) => tag.trim())
          .filter((tag) => tag.length > 0)
      : undefined,
    habits: objectArray(block.habits).map((habit) => ({
      ...habit,
      best_streak: finiteNumber(habit.best_streak, 0),
      current_today: finiteNumber(habit.current_today, 0),
      history: objectArray(habit.history).map((day) => ({
        ...day,
        completed: day.completed === true,
        date: safeString(day.date),
        value: finiteNumber(day.value, 0),
      })),
      id: safeString(habit.id),
      last_checkin_date: safeString(habit.last_checkin_date),
      name: safeString(habit.name),
      note: safeString(habit.note),
      status: safeString(habit.status),
      streak_days: finiteNumber(habit.streak_days, 0),
      streak_label: safeString(habit.streak_label),
      target_per_day: finiteNumber(habit.target_per_day, 1),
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
      priority: typeof item.priority === "string" ? item.priority : undefined,
      text: safeString(item.text),
      work_item_id: safeString(item.work_item_id),
    })),
    metrics: objectArray(block.metrics).map((metric) => ({
      ...metric,
      delta: safeString(metric.delta),
      id: safeString(metric.id),
      label: safeString(metric.label),
      source_label: safeString(metric.source_label),
      tone: typeof metric.tone === "string" ? metric.tone : undefined,
      unit: safeString(metric.unit),
      value: safeString(metric.value),
    })),
    points: objectArray(block.points).map((point) => ({
      ...point,
      category: safeString(point.category),
      label: safeString(point.label),
      note: safeString(point.note),
      value: finiteNumber(point.value, 0),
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
      mode: typeof reply.mode === "string" ? reply.mode : "answer",
      prompt: safeString(reply.prompt),
      status: safeString(reply.status),
    })),
    source_label: safeString(block.source_label),
    subtitle: safeString(block.subtitle),
    tab_key: safeString(block.tab_key),
    title: safeString(block.title),
    unit: safeString(block.unit),
  })) as unknown as LivePanelBlock[];
  return {
    ...(isPlainRecord(spec)
      ? spec
      : { template_kind: fallbackTemplateKind, version: 1 }),
    blocks,
    subtitle: safeString(spec?.subtitle),
    template_kind: spec?.template_kind ?? fallbackTemplateKind,
    version: typeof spec?.version === "number" ? spec.version : 1,
  };
}

export function normalizeSharedPanel<T extends Record<string, unknown>>(
  value: T,
): T {
  const spec = isPlainRecord(value.spec)
    ? normalizeLivePanelSpec(value.spec as unknown as LivePanelSpec)
    : value.spec;
  return {
    ...value,
    description: safeString(value.description),
    html_fragment: safeString(value.html_fragment),
    published_at: safeString(value.published_at),
    spec,
    subtitle: safeString(value.subtitle),
    title: safeString(value.title),
  };
}
