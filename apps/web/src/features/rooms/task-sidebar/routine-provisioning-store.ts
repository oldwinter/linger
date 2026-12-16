import {
  dismissToast,
  getToastsSnapshot,
  showToast,
  type ShowToastOptions,
} from "@/components/ui/toast-store";
import type { TeamHubRoutine } from "@/features/teamhub/teamhub-types";

import { registerTeamHubCacheCleaner } from "../teamhub-cache-cleanup";

export interface RoutineProvisioningScope {
  readonly accountId: string;
  readonly tenantId: string;
}

export interface ActiveRoutineProvisioningScope {
  readonly accountId: string;
  readonly tenantId: string;
  readonly scopeToken: number;
}

export interface RoutineProvisioningOutcomeItem {
  /**
   * Stable, irreversible SHA-256 opaque key derived from normalized
   * pre-sanitization `(provider, target)`. Used strictly for map identity and
   * reconciliation; never rendered in UI text or emitted to logs.
   */
  readonly targetKey: string;
  readonly provider: string;
  readonly target: string;
  readonly status: string;
  readonly hint: string;
}

export interface RoutineProvisioningNotice {
  readonly id: string;
  readonly accountId: string;
  readonly tenantId: string;
  readonly scopeToken: number;
  readonly routineId: string;
  readonly routineName: string;
  readonly items: readonly RoutineProvisioningOutcomeItem[];
}

// Standard FIPS 180-4 SHA-256 constants so opaque target keys stay synchronous
// and dependency-free without importing crypto packages into the initial bundle.
const SHA256_K = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1,
  0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
  0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
  0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147,
  0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
  0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
  0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
  0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
] as const;

const utf8Encoder = new TextEncoder();

function rotr32(value: number, bits: number): number {
  return (value >>> bits) | (value << (32 - bits));
}

function sha256Hex(input: string): string {
  const bytes = utf8Encoder.encode(input);
  const paddedLength = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLength);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  const bitLen = bytes.length * 8;
  view.setUint32(paddedLength - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLength - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);
  for (let offset = 0; offset < paddedLength; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i += 1) {
      const w15 = w[i - 15]!;
      const w2 = w[i - 2]!;
      const s0 = rotr32(w15, 7) ^ rotr32(w15, 18) ^ (w15 >>> 3);
      const s1 = rotr32(w2, 17) ^ rotr32(w2, 19) ^ (w2 >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i += 1) {
      const s1 = rotr32(e, 6) ^ rotr32(e, 11) ^ rotr32(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + s1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
      const s0 = rotr32(a, 2) ^ rotr32(a, 13) ^ rotr32(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (s0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((word) => word.toString(16).padStart(8, "0"))
    .join("");
}

/**
 * Derives a stable, irreversible opaque SHA-256 key from normalized
 * pre-sanitization `(provider, rawTarget)` so distinct targets whose display
 * labels collapse after redaction never overwrite or clear one another.
 */
export function deriveProvisioningTargetKey(
  provider: string,
  rawTarget: string | undefined,
): string {
  const normProvider = provider.trim().toLowerCase() || "webhook";
  const normTarget = rawTarget?.trim().toLowerCase() ?? "";
  return sha256Hex(
    `${normProvider.length}:${normProvider}\u0000${normTarget.length}:${normTarget}`,
  );
}

let nextNoticeId = 0;
let nextScopeToken = 0;
let activeScope: ActiveRoutineProvisioningScope | null = null;
let notices: readonly RoutineProvisioningNotice[] = [];
const trackedToastIds = new Set<string>();
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

function dismissTrackedProvisioningToasts(): void {
  if (trackedToastIds.size === 0) return;
  const ids = [...trackedToastIds];
  trackedToastIds.clear();
  for (const id of ids) {
    dismissToast(id);
  }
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

function sameIdentity(
  a: RoutineProvisioningScope | null,
  b: RoutineProvisioningScope | null,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.accountId === b.accountId && a.tenantId === b.tenantId;
}

function defaultSanitize(raw: string | undefined): string {
  return raw?.trim() ?? "";
}

/**
 * Binds persistent webhook provisioning notices and tracked success toasts to
 * the currently authenticated account and tenant with a fresh monotonically
 * increasing `scopeToken` whenever the scope clears or switches.
 */
export function setRoutineProvisioningScope(
  scope: RoutineProvisioningScope | null,
): ActiveRoutineProvisioningScope | null {
  const next = normalizeScope(scope);
  if (next === null) {
    const changed =
      activeScope !== null || notices.length > 0 || trackedToastIds.size > 0;
    if (activeScope !== null) {
      nextScopeToken += 1;
    }
    activeScope = null;
    notices = [];
    dismissTrackedProvisioningToasts();
    if (changed) notify();
    return null;
  }
  if (activeScope !== null && sameIdentity(activeScope, next)) {
    return activeScope;
  }
  nextScopeToken += 1;
  activeScope = {
    accountId: next.accountId,
    tenantId: next.tenantId,
    scopeToken: nextScopeToken,
  };
  notices = [];
  dismissTrackedProvisioningToasts();
  notify();
  return activeScope;
}

export function getRoutineProvisioningScope(): ActiveRoutineProvisioningScope | null {
  return activeScope;
}

/**
 * Captures the active bound scope (including its monotonic `scopeToken`) for an
 * in-flight mutation. When `expected` is provided, returns `null` unless the
 * currently bound identity matches it.
 */
export function captureRoutineProvisioningScope(expected?: {
  readonly accountId?: string | null;
  readonly tenantId?: string | null;
}): ActiveRoutineProvisioningScope | null {
  if (!activeScope) return null;
  if (expected) {
    const expectedAccount = expected.accountId?.trim() ?? "";
    const expectedTenant = expected.tenantId?.trim() ?? "";
    if (
      (expectedAccount && activeScope.accountId !== expectedAccount) ||
      (expectedTenant && activeScope.tenantId !== expectedTenant)
    ) {
      return null;
    }
  }
  return activeScope;
}

export function isActiveRoutineProvisioningScope(
  scope: ActiveRoutineProvisioningScope | null | undefined,
): boolean {
  if (!activeScope || !scope) return false;
  const accountId = scope.accountId.trim();
  const tenantId = scope.tenantId.trim();
  return (
    accountId === activeScope.accountId &&
    tenantId === activeScope.tenantId &&
    scope.scopeToken === activeScope.scopeToken
  );
}

/**
 * Displays a provisioning toast only when `scope` still matches the active
 * `(accountId, tenantId, scopeToken)` and tracks its ID so logout or tenant
 * switching dismisses it immediately before its auto-hide timer elapses.
 */
export function showScopedRoutineProvisioningToast(
  options: ShowToastOptions,
  scope: ActiveRoutineProvisioningScope | null | undefined,
): string | null {
  if (!isActiveRoutineProvisioningScope(scope)) {
    return null;
  }
  const liveIds = new Set(getToastsSnapshot().map((toast) => toast.id));
  for (const existingId of trackedToastIds) {
    if (!liveIds.has(existingId)) {
      trackedToastIds.delete(existingId);
    }
  }
  const id = showToast(options);
  trackedToastIds.add(id);
  return id;
}

/** Normalize once so the persistent notice and toast agree about each outcome. */
export function provisioningEntries(saved: TeamHubRoutine) {
  if (!Array.isArray(saved.webhook_provisioning)) return [];
  return saved.webhook_provisioning.flatMap((entry) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return [];
    const status =
      typeof entry.status === "string" ? entry.status.trim().toLowerCase() : "";
    return [
      {
        provider:
          (typeof entry.provider === "string" && entry.provider.trim()) ||
          "webhook",
        target: typeof entry.target === "string" ? entry.target : "",
        hint: typeof entry.hint === "string" ? entry.hint : "",
        status: status || "manual_required",
        success: status === "active" || status === "reused",
      },
    ];
  });
}

/**
 * Reconciles webhook provisioning outcomes returned by a routine create/update
 * mutation against unresolved persistent notices for the active authenticated
 * binding:
 * - Late writes from a previous identity or invalidated `scopeToken` are ignored.
 * - Absent or empty `webhook_provisioning` (e.g. rename/metadata PATCH without
 *   `cadence`) is a no-op on unresolved targets (only refreshing `routineName`).
 * - Explicit success (`active` / `reused`) removes only the matching
 *   `(routineId, targetKey)` entry derived from pre-sanitization `(provider, target)`.
 * - Non-success outcomes upsert by opaque `targetKey` while preserving every
 *   other target and routine with no eviction cap.
 */
export function recordRoutineProvisioningNotice(
  saved: TeamHubRoutine,
  scope: ActiveRoutineProvisioningScope | null,
  sanitizeText: (raw: string | undefined) => string = defaultSanitize,
): RoutineProvisioningNotice | null {
  if (!isActiveRoutineProvisioningScope(scope) || !activeScope) {
    return null;
  }
  const boundScope = activeScope;

  const entries = provisioningEntries(saved);
  const cleanName = typeof saved.name === "string" ? saved.name.trim() : "";
  const existing = notices.find(
    (notice) =>
      notice.routineId === saved.id &&
      notice.accountId === boundScope.accountId &&
      notice.tenantId === boundScope.tenantId &&
      notice.scopeToken === boundScope.scopeToken,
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
      merged.set(item.targetKey, item);
    }
  }

  let sawIncomingNonSuccess = false;
  for (const entry of entries) {
    const { provider, status } = entry;
    const key = deriveProvisioningTargetKey(provider, entry.target);
    const target = sanitizeText(entry.target);
    if (entry.success) {
      merged.delete(key);
    } else {
      sawIncomingNonSuccess = true;
      merged.set(key, {
        targetKey: key,
        provider,
        target,
        status,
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
    accountId: boundScope.accountId,
    tenantId: boundScope.tenantId,
    scopeToken: boundScope.scopeToken,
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
  scope: ActiveRoutineProvisioningScope | null,
): void {
  if (!isActiveRoutineProvisioningScope(scope) || !activeScope) return;
  const boundToken = activeScope.scopeToken;
  if (
    !notices.some(
      (notice) =>
        notice.routineId === routineId && notice.scopeToken === boundToken,
    )
  ) {
    return;
  }
  notices = notices.filter(
    (notice) =>
      !(notice.routineId === routineId && notice.scopeToken === boundToken),
  );
  notify();
}

export function dismissRoutineProvisioningNotice(id: string): void {
  if (!notices.some((notice) => notice.id === id)) return;
  notices = notices.filter((notice) => notice.id !== id);
  notify();
}

export function clearRoutineProvisioningNotices(): void {
  const changed =
    notices.length > 0 || activeScope !== null || trackedToastIds.size > 0;
  if (activeScope !== null) {
    nextScopeToken += 1;
  }
  activeScope = null;
  notices = [];
  dismissTrackedProvisioningToasts();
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
