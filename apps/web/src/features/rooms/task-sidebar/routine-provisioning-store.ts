import type { TeamHubRoutine } from "@/features/teamhub/teamhub-types";

import { registerTeamHubCacheCleaner } from "../teamhub-cache-cleanup";

export interface RoutineProvisioningScope {
  readonly accountId: string;
  readonly tenantId: string;
}

export interface RoutineProvisioningOutcomeItem {
  readonly provider: string;
  readonly target: string;
  readonly status: string;
  readonly hint: string;
}

export interface RoutineProvisioningNotice {
  readonly id: string;
  readonly accountId: string;
  readonly tenantId: string;
  readonly routineId: string;
  readonly routineName: string;
  readonly items: readonly RoutineProvisioningOutcomeItem[];
}

let nextNoticeId = 0;
let activeScope: RoutineProvisioningScope | null = null;
let notices: readonly RoutineProvisioningNotice[] = [];
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

function normalizeScope(
  scope: RoutineProvisioningScope | null | undefined,
): RoutineProvisioningScope | null {
  if (!scope) return null;
  const accountId = scope.accountId.trim();
  const tenantId = scope.tenantId.trim();
  if (!accountId || !tenantId) return null;
  return { accountId, tenantId };
}

function sameScope(
  a: RoutineProvisioningScope | null,
  b: RoutineProvisioningScope | null,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.accountId === b.accountId && a.tenantId === b.tenantId;
}

function targetKey(provider: string, target: string): string {
  return `${provider.trim().toLowerCase()}::${target.trim().toLowerCase()}`;
}

function defaultSanitize(raw: string | undefined): string {
  return raw?.trim() ?? "";
}

/**
 * Binds persistent webhook provisioning notices to the currently authenticated
 * account and tenant. Clears all existing notices immediately on identity loss
 * (`null`) or switch to a different account/tenant so previous-session details
 * can never appear on `/login` or leak across accounts.
 */
export function setRoutineProvisioningScope(
  scope: RoutineProvisioningScope | null,
): void {
  const next = normalizeScope(scope);
  if (sameScope(activeScope, next)) return;
  activeScope = next;
  notices = [];
  notify();
}

export function getRoutineProvisioningScope(): RoutineProvisioningScope | null {
  return activeScope;
}

export function isActiveRoutineProvisioningScope(
  scope: RoutineProvisioningScope | null | undefined,
): boolean {
  const normalized = normalizeScope(scope);
  return activeScope !== null && sameScope(activeScope, normalized);
}

/**
 * Reconciles webhook provisioning outcomes returned by a routine create/update
 * mutation against unresolved persistent notices for the active authenticated
 * identity:
 * - Late writes from a previous or unauthenticated identity are ignored.
 * - Absent or empty `webhook_provisioning` (e.g. rename/metadata PATCH without
 *   `cadence`) is a no-op on unresolved targets (only refreshing `routineName`).
 * - Explicit success (`active` / `reused`) removes only the matching
 *   `(routineId, provider, target)` entry.
 * - Non-success outcomes upsert into that routine's unresolved set while
 *   preserving every other routine's unresolved alerts with no eviction cap.
 */
export function recordRoutineProvisioningNotice(
  saved: TeamHubRoutine,
  scope: RoutineProvisioningScope | null,
  sanitizeText: (raw: string | undefined) => string = defaultSanitize,
): RoutineProvisioningNotice | null {
  const normalizedScope = normalizeScope(scope);
  if (!isActiveRoutineProvisioningScope(normalizedScope) || !normalizedScope) {
    return null;
  }

  const entries = Array.isArray(saved.webhook_provisioning)
    ? saved.webhook_provisioning
    : [];
  const cleanName = saved.name.trim();
  const existing = notices.find(
    (notice) =>
      notice.routineId === saved.id &&
      notice.accountId === normalizedScope.accountId &&
      notice.tenantId === normalizedScope.tenantId,
  );

  if (entries.length === 0) {
    if (existing && cleanName && existing.routineName !== cleanName) {
      notices = notices.map((notice) =>
        notice.id === existing.id
          ? { ...notice, routineName: cleanName }
          : notice,
      );
      notify();
    }
    return null;
  }

  const merged = new Map<string, RoutineProvisioningOutcomeItem>();
  if (existing) {
    for (const item of existing.items) {
      merged.set(targetKey(item.provider, item.target), item);
    }
  }

  let sawIncomingNonSuccess = false;
  for (const entry of entries) {
    const provider = entry.provider?.trim() || "webhook";
    const target = sanitizeText(entry.target);
    const status = entry.status?.trim().toLowerCase() ?? "";
    const key = targetKey(provider, target);
    if (status === "active" || status === "reused") {
      merged.delete(key);
    } else {
      sawIncomingNonSuccess = true;
      merged.set(key, {
        provider,
        target,
        status: status || "manual_required",
        hint: sanitizeText(entry.hint),
      });
    }
  }

  const nextItems = [...merged.values()];
  if (nextItems.length === 0) {
    if (existing) {
      notices = notices.filter((notice) => notice.id !== existing.id);
      notify();
    }
    return null;
  }

  const nextNotice: RoutineProvisioningNotice = {
    id: existing?.id ?? `prov-notice-${++nextNoticeId}`,
    accountId: normalizedScope.accountId,
    tenantId: normalizedScope.tenantId,
    routineId: saved.id,
    routineName: cleanName || existing?.routineName || "",
    items: nextItems,
  };

  notices = existing
    ? notices.map((notice) => (notice.id === existing.id ? nextNotice : notice))
    : [...notices, nextNotice];
  notify();
  return sawIncomingNonSuccess ? nextNotice : null;
}

export function removeRoutineProvisioningNoticeForRoutine(
  routineId: string,
): void {
  if (!notices.some((notice) => notice.routineId === routineId)) return;
  notices = notices.filter((notice) => notice.routineId !== routineId);
  notify();
}

export function dismissRoutineProvisioningNotice(id: string): void {
  if (!notices.some((notice) => notice.id === id)) return;
  notices = notices.filter((notice) => notice.id !== id);
  notify();
}

export function clearRoutineProvisioningNotices(): void {
  const changed = notices.length > 0 || activeScope !== null;
  activeScope = null;
  notices = [];
  if (changed) notify();
}

export function getRoutineProvisioningNoticesSnapshot(): readonly RoutineProvisioningNotice[] {
  return notices;
}

export function subscribeRoutineProvisioningNotices(
  listener: () => void,
): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

registerTeamHubCacheCleaner(() => {
  clearRoutineProvisioningNotices();
});
