import { useSyncExternalStore } from "react";

import type { ActionHomeMuteRule } from "./types";

const MUTES_STORAGE_PREFIX = "lingerx.action-home.mutes.v1:";
const SESSION_IGNORED_PREFIX = "lingerx.action-home.ignored.v1:";
const MUTE_CHANGE_EVENT = "lingerx:action-home-mutes-changed";
const IGNORED_CHANGE_EVENT = "lingerx:action-home-ignored-changed";

const EMPTY_MUTES: readonly ActionHomeMuteRule[] = [];
const EMPTY_IGNORED: readonly string[] = [];

const muteSnapshotCache = new Map<string, readonly ActionHomeMuteRule[]>();
const ignoredSnapshotCache = new Map<string, readonly string[]>();

function scopeKey(tenantId: string): string {
  return tenantId.trim() || "default";
}

function mutesStorageKey(tenantId: string): string {
  return `${MUTES_STORAGE_PREFIX}${scopeKey(tenantId)}`;
}

function ignoredStorageKey(tenantId: string): string {
  return `${SESSION_IGNORED_PREFIX}${scopeKey(tenantId)}`;
}

function parseMuteRules(raw: string | null): readonly ActionHomeMuteRule[] {
  if (!raw) return EMPTY_MUTES;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return EMPTY_MUTES;
    const valid: ActionHomeMuteRule[] = [];
    const seen = new Set<string>();
    for (const entry of parsed) {
      if (!entry || typeof entry !== "object") continue;
      const candidate = entry as Partial<ActionHomeMuteRule>;
      if (
        typeof candidate.rule_key !== "string" ||
        !candidate.rule_key.trim() ||
        seen.has(candidate.rule_key) ||
        typeof candidate.source !== "string" ||
        typeof candidate.category !== "string" ||
        typeof candidate.label !== "string" ||
        typeof candidate.muted_at !== "string"
      ) {
        continue;
      }
      seen.add(candidate.rule_key);
      valid.push({
        category: candidate.category,
        label: candidate.label,
        muted_at: candidate.muted_at,
        rule_key: candidate.rule_key,
        source: candidate.source,
      });
    }
    return valid.length > 0 ? valid : EMPTY_MUTES;
  } catch {
    return EMPTY_MUTES;
  }
}

function parseStringList(raw: string | null): readonly string[] {
  if (!raw) return EMPTY_IGNORED;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return EMPTY_IGNORED;
    const items = parsed.filter(
      (value): value is string =>
        typeof value === "string" && value.trim().length > 0,
    );
    return items.length > 0 ? [...new Set(items)] : EMPTY_IGNORED;
  } catch {
    return EMPTY_IGNORED;
  }
}

export function readLocalActionHomeMutes(
  tenantId: string,
): readonly ActionHomeMuteRule[] {
  if (typeof window === "undefined") return EMPTY_MUTES;
  const key = mutesStorageKey(tenantId);
  const cached = muteSnapshotCache.get(key);
  if (cached) return cached;
  try {
    const parsed = parseMuteRules(window.localStorage.getItem(key));
    muteSnapshotCache.set(key, parsed);
    return parsed;
  } catch {
    return EMPTY_MUTES;
  }
}

export function writeLocalActionHomeMutes(
  tenantId: string,
  rules: readonly ActionHomeMuteRule[],
): void {
  const key = mutesStorageKey(tenantId);
  const normalized = rules.length > 0 ? [...rules] : EMPTY_MUTES;
  muteSnapshotCache.set(key, normalized);
  if (typeof window === "undefined") return;
  try {
    if (normalized.length === 0) {
      window.localStorage.removeItem(key);
    } else {
      window.localStorage.setItem(key, JSON.stringify(normalized));
    }
  } catch {
    // Private browsing or quota errors degrade to in-memory cache cleanly.
  }
  window.dispatchEvent(new CustomEvent(MUTE_CHANGE_EVENT, { detail: { key } }));
}

export function upsertLocalActionHomeMute(
  tenantId: string,
  rule: ActionHomeMuteRule,
): readonly ActionHomeMuteRule[] {
  const current = readLocalActionHomeMutes(tenantId);
  const next = [
    rule,
    ...current.filter((item) => item.rule_key !== rule.rule_key),
  ];
  writeLocalActionHomeMutes(tenantId, next);
  return next;
}

export function removeLocalActionHomeMute(
  tenantId: string,
  ruleKey: string,
): readonly ActionHomeMuteRule[] {
  const current = readLocalActionHomeMutes(tenantId);
  const next = current.filter((item) => item.rule_key !== ruleKey);
  writeLocalActionHomeMutes(tenantId, next);
  return next;
}

export function readSessionIgnoredActionIds(
  tenantId: string,
): readonly string[] {
  if (typeof window === "undefined") return EMPTY_IGNORED;
  const key = ignoredStorageKey(tenantId);
  const cached = ignoredSnapshotCache.get(key);
  if (cached) return cached;
  try {
    const parsed = parseStringList(window.sessionStorage.getItem(key));
    ignoredSnapshotCache.set(key, parsed);
    return parsed;
  } catch {
    return EMPTY_IGNORED;
  }
}

export function addSessionIgnoredActionId(
  tenantId: string,
  itemId: string,
): void {
  const key = ignoredStorageKey(tenantId);
  const current = readSessionIgnoredActionIds(tenantId);
  if (current.includes(itemId)) return;
  const next = [...current, itemId];
  ignoredSnapshotCache.set(key, next);
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage.setItem(key, JSON.stringify(next));
  } catch {
    // Session storage unavailable; in-memory cache still tracks it.
  }
  window.dispatchEvent(
    new CustomEvent(IGNORED_CHANGE_EVENT, { detail: { key } }),
  );
}

export function removeSessionIgnoredActionId(
  tenantId: string,
  itemId: string,
): void {
  const key = ignoredStorageKey(tenantId);
  const current = readSessionIgnoredActionIds(tenantId);
  if (!current.includes(itemId)) return;
  const next = current.filter((id) => id !== itemId);
  ignoredSnapshotCache.set(key, next.length > 0 ? next : EMPTY_IGNORED);
  if (typeof window === "undefined") return;
  try {
    if (next.length === 0) {
      window.sessionStorage.removeItem(key);
    } else {
      window.sessionStorage.setItem(key, JSON.stringify(next));
    }
  } catch {
    // Ignore storage failures cleanly.
  }
  window.dispatchEvent(
    new CustomEvent(IGNORED_CHANGE_EVENT, { detail: { key } }),
  );
}

export function clearAllActionHomeLocalState(): void {
  muteSnapshotCache.clear();
  ignoredSnapshotCache.clear();
  if (typeof window === "undefined") return;
  try {
    const localKeys: string[] = [];
    for (let i = 0; i < window.localStorage.length; i += 1) {
      const k = window.localStorage.key(i);
      if (k?.startsWith(MUTES_STORAGE_PREFIX)) localKeys.push(k);
    }
    for (const k of localKeys) window.localStorage.removeItem(k);
  } catch {
    // Ignore storage access errors during sign-out.
  }
  try {
    const sessionKeys: string[] = [];
    for (let i = 0; i < window.sessionStorage.length; i += 1) {
      const k = window.sessionStorage.key(i);
      if (k?.startsWith(SESSION_IGNORED_PREFIX)) sessionKeys.push(k);
    }
    for (const k of sessionKeys) window.sessionStorage.removeItem(k);
  } catch {
    // Ignore sessionStorage errors during sign-out.
  }
}

function subscribeMutes(tenantId: string, onChange: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  const key = mutesStorageKey(tenantId);
  const handleCustom = (event: Event) => {
    const detail = (event as CustomEvent<{ key?: string }>).detail;
    if (!detail?.key || detail.key === key) {
      onChange();
    }
  };
  const handleStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === key) {
      muteSnapshotCache.delete(key);
      onChange();
    }
  };
  window.addEventListener(MUTE_CHANGE_EVENT, handleCustom);
  window.addEventListener("storage", handleStorage);
  return () => {
    window.removeEventListener(MUTE_CHANGE_EVENT, handleCustom);
    window.removeEventListener("storage", handleStorage);
  };
}

function subscribeIgnored(tenantId: string, onChange: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  const key = ignoredStorageKey(tenantId);
  const handleCustom = (event: Event) => {
    const detail = (event as CustomEvent<{ key?: string }>).detail;
    if (!detail?.key || detail.key === key) {
      onChange();
    }
  };
  window.addEventListener(IGNORED_CHANGE_EVENT, handleCustom);
  return () => {
    window.removeEventListener(IGNORED_CHANGE_EVENT, handleCustom);
  };
}

export function useLocalActionHomeMutes(
  tenantId: string,
): readonly ActionHomeMuteRule[] {
  return useSyncExternalStore(
    (onChange) => subscribeMutes(tenantId, onChange),
    () => readLocalActionHomeMutes(tenantId),
    () => EMPTY_MUTES,
  );
}

export function useSessionIgnoredActionIds(
  tenantId: string,
): readonly string[] {
  return useSyncExternalStore(
    (onChange) => subscribeIgnored(tenantId, onChange),
    () => readSessionIgnoredActionIds(tenantId),
    () => EMPTY_IGNORED,
  );
}
