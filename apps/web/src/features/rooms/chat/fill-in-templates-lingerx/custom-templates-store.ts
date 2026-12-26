import { useSyncExternalStore } from "react";

export const CUSTOM_TEMPLATE_ICONS = [
  "mail",
  "checklist",
  "compare",
  "spark",
  "doc",
  "code",
  "folder",
] as const;

export type CustomTemplateIconKey = (typeof CUSTOM_TEMPLATE_ICONS)[number];

/**
 * Pure declarative custom `/` fill-in template aligned with `LingerPack v1`.
 * Strictly draft-only: never carries an auto-send or executable field.
 */
export interface CustomFillInTemplate {
  readonly id: string;
  readonly title: string;
  readonly icon: CustomTemplateIconKey;
  readonly body: string;
  readonly sourcePackName?: string;
}

export const MAX_CUSTOM_FILL_IN_TEMPLATES = 20;
export const MAX_CUSTOM_TEMPLATE_TITLE_LENGTH = 80;
export const MAX_CUSTOM_TEMPLATE_BODY_LENGTH = 4096;

const TEMPLATE_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const SLOT_PLACEHOLDER_RE = /\u3010[^\u3011]+\u3011/u;
const ICON_SET = new Set<string>(CUSTOM_TEMPLATE_ICONS);

export function slugifyTemplateId(rawTitle: string): string {
  const base = rawTitle
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 48);
  return base || `tpl-${Date.now().toString(36).slice(-6)}`;
}

export function validateCustomFillInTemplate(input: {
  readonly id: string;
  readonly title: string;
  readonly icon?: string;
  readonly body: string;
  readonly sourcePackName?: string;
}):
  | { readonly ok: true; readonly template: CustomFillInTemplate }
  | {
      readonly ok: false;
      readonly reason:
        | "invalid_id"
        | "invalid_title"
        | "invalid_icon"
        | "missing_slot"
        | "body_too_long";
    } {
  const id = input.id.trim();
  if (!TEMPLATE_ID_RE.test(id)) {
    return { ok: false, reason: "invalid_id" };
  }
  const title = input.title.trim();
  if (!title || title.length > MAX_CUSTOM_TEMPLATE_TITLE_LENGTH) {
    return { ok: false, reason: "invalid_title" };
  }
  const iconRaw = (input.icon ?? "doc").trim();
  if (!ICON_SET.has(iconRaw)) {
    return { ok: false, reason: "invalid_icon" };
  }
  const body = input.body.trim();
  if (body.length > MAX_CUSTOM_TEMPLATE_BODY_LENGTH) {
    return { ok: false, reason: "body_too_long" };
  }
  if (body.length < 3 || !SLOT_PLACEHOLDER_RE.test(body)) {
    return { ok: false, reason: "missing_slot" };
  }
  const sourcePackName = input.sourcePackName?.trim();
  return {
    ok: true,
    template: {
      body,
      icon: iconRaw as CustomTemplateIconKey,
      id,
      ...(sourcePackName ? { sourcePackName } : {}),
      title,
    },
  };
}

let customTemplatesSnapshot: readonly CustomFillInTemplate[] = [];
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) {
    listener();
  }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getSnapshot(): readonly CustomFillInTemplate[] {
  return customTemplatesSnapshot;
}

/**
 * Registers or updates validated custom `/` fill-in templates in volatile
 * session memory (zero `localStorage` entity keys). Bounded at 20 items to
 * match `LingerPack v1` schema limits.
 */
export function upsertCustomFillInTemplates(
  incoming: readonly CustomFillInTemplate[],
): readonly CustomFillInTemplate[] {
  if (incoming.length === 0) return customTemplatesSnapshot;
  const byId = new Map<string, CustomFillInTemplate>();
  for (const item of customTemplatesSnapshot) {
    byId.set(item.id, item);
  }
  for (const candidate of incoming) {
    const validated = validateCustomFillInTemplate(candidate);
    if (!validated.ok) continue;
    byId.set(validated.template.id, validated.template);
  }
  const next = Array.from(byId.values()).slice(-MAX_CUSTOM_FILL_IN_TEMPLATES);
  customTemplatesSnapshot = next;
  notify();
  return next;
}

export function removeCustomFillInTemplate(id: string): void {
  const next = customTemplatesSnapshot.filter((item) => item.id !== id);
  if (next.length === customTemplatesSnapshot.length) return;
  customTemplatesSnapshot = next;
  notify();
}

export function clearCustomFillInTemplates(): void {
  if (customTemplatesSnapshot.length === 0) return;
  customTemplatesSnapshot = [];
  notify();
}

export function useCustomFillInTemplates(): readonly CustomFillInTemplate[] {
  return useSyncExternalStore(subscribe, getSnapshot, () => []);
}
