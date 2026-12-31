import {
  isPlainRecord,
  nonEmptyString,
  safeString,
} from "@/lib/payload-records";

import type {
  LivePanelBlock,
  LivePanelShare,
  LivePanelSpec,
  LivePanelTemplateKind,
} from "./live-panels-api";
import type { PinnedWidget } from "./pinned-widgets-api";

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
    ? {
        ...value.panel_spec,
        subtitle: safeString(value.panel_spec.subtitle),
      }
    : value.panel_spec;
  return {
    ...value,
    description: safeString(value.description),
    html_fragment: safeString(value.html_fragment),
    id,
    panel_spec: panelSpec,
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

export function normalizeLivePanelSpec(
  spec: LivePanelSpec | null | undefined,
  fallbackTemplateKind: LivePanelTemplateKind = "custom",
): LivePanelSpec {
  const blocks = objectArray(spec?.blocks).map((block) => ({
    ...block,
    actions: objectArray(block.actions),
    filter_tags: Array.isArray(block.filter_tags)
      ? block.filter_tags
          .filter((tag): tag is string => typeof tag === "string")
          .map((tag) => tag.trim())
          .filter((tag) => tag.length > 0)
      : undefined,
    habits: objectArray(block.habits).map((habit) => ({
      ...habit,
      history: objectArray(habit.history),
      title: safeString(habit.title),
    })),
    items: objectArray(block.items).map((item) => ({
      ...item,
      text: safeString(item.text),
    })),
    metrics: objectArray(block.metrics).map((metric) => ({
      ...metric,
      delta: safeString(metric.delta),
      label: safeString(metric.label),
      source_label: safeString(metric.source_label),
      unit: safeString(metric.unit),
      value: safeString(metric.value),
    })),
    points: objectArray(block.points).map((point) => ({
      ...point,
      label: safeString(point.label),
      note: safeString(point.note),
    })),
    replies: objectArray(block.replies),
    source_label: safeString(block.source_label),
    subtitle: safeString(block.subtitle),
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
    ? { ...value.spec, subtitle: safeString(value.spec.subtitle) }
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
