import { useSyncExternalStore } from "react";

import { subscribeQueueAuth } from "../room-drafts";

export interface ClosedSideChatScope {
  readonly accountId: string;
  readonly tenantId: string;
  readonly parentRoomId: string;
}

export interface ClosedSideChatEntry {
  readonly sideChatId: string;
  readonly title: string;
  readonly closedAt: number;
}

export const MAX_CLOSED_SIDE_CHATS_PER_ROOM = 10;
export const CLOSED_SIDE_CHAT_STORAGE_KEY = "lingerx:closed-side-chat-stack:v1";

const FORBIDDEN_KEYS: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);
const MAX_STORED_SCOPES = 50;
const EMPTY_STACK: readonly ClosedSideChatEntry[] = Object.freeze([]);

type Listener = () => void;

const memoryStacks = new Map<string, readonly ClosedSideChatEntry[]>();
const scopeMetaByKey = new Map<string, ClosedSideChatScope>();
const listeners = new Set<Listener>();
let hydratedFromStorage = false;
let authEpoch = 0;

/**
 * Monotonically increasing authentication epoch incremented on every logout
 * wipe (`clearClosedSideChatStack`). In-flight async actions capture this
 * before starting and abort write-backs if the epoch has advanced.
 */
export function getClosedSideChatAuthEpoch(): number {
  return authEpoch;
}

function isSafeIdentifier(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  return trimmed.length > 0 && !FORBIDDEN_KEYS.has(trimmed);
}

export function normalizeClosedSideChatScope(
  scope: ClosedSideChatScope | null | undefined,
): ClosedSideChatScope | null {
  if (!scope) return null;
  if (
    !isSafeIdentifier(scope.accountId) ||
    !isSafeIdentifier(scope.tenantId) ||
    !isSafeIdentifier(scope.parentRoomId)
  ) {
    return null;
  }
  return {
    accountId: scope.accountId.trim(),
    parentRoomId: scope.parentRoomId.trim(),
    tenantId: scope.tenantId.trim(),
  };
}

/**
 * Unambiguous, collision-free 3-tuple key encoding for
 * `(accountId, tenantId, parentRoomId)`. Rejects prototype-pollution segments.
 */
export function closedSideChatScopeKey(
  scope: ClosedSideChatScope | null | undefined,
): string | null {
  const normalized = normalizeClosedSideChatScope(scope);
  if (!normalized) return null;
  return JSON.stringify([
    normalized.accountId,
    normalized.tenantId,
    normalized.parentRoomId,
  ]);
}

function parseScopeKey(key: unknown): ClosedSideChatScope | null {
  if (typeof key !== "string" || !key) return null;
  try {
    const parsed: unknown = JSON.parse(key);
    if (!Array.isArray(parsed) || parsed.length !== 3) return null;
    const [accountId, tenantId, parentRoomId] = parsed;
    if (
      !isSafeIdentifier(accountId) ||
      !isSafeIdentifier(tenantId) ||
      !isSafeIdentifier(parentRoomId)
    ) {
      return null;
    }
    return {
      accountId: accountId.trim(),
      parentRoomId: parentRoomId.trim(),
      tenantId: tenantId.trim(),
    };
  } catch {
    return null;
  }
}

function sanitizeEntries(raw: unknown): readonly ClosedSideChatEntry[] {
  if (!Array.isArray(raw)) return EMPTY_STACK;
  const seen = new Set<string>();
  const cleaned: ClosedSideChatEntry[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const record = item as Partial<ClosedSideChatEntry>;
    if (!isSafeIdentifier(record.sideChatId)) continue;
    const sideChatId = record.sideChatId.trim();
    if (seen.has(sideChatId)) continue;
    seen.add(sideChatId);
    cleaned.push({
      closedAt:
        typeof record.closedAt === "number" && Number.isFinite(record.closedAt)
          ? record.closedAt
          : 0,
      sideChatId,
      title: typeof record.title === "string" ? record.title.slice(0, 200) : "",
    });
    if (cleaned.length >= MAX_CLOSED_SIDE_CHATS_PER_ROOM) break;
  }
  return cleaned.length > 0 ? Object.freeze(cleaned) : EMPTY_STACK;
}

function getSessionStorageSafe(): Storage | null {
  try {
    if (typeof window === "undefined") return null;
    return window.sessionStorage ?? null;
  } catch {
    return null;
  }
}

function hydrateOnce(): void {
  if (hydratedFromStorage) return;
  hydratedFromStorage = true;
  const storage = getSessionStorageSafe();
  if (!storage) return;
  try {
    const raw = storage.getItem(CLOSED_SIDE_CHAT_STORAGE_KEY);
    if (!raw) return;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return;
    const container = parsed as { version?: unknown; entries?: unknown };
    if (container.version !== 1 || !Array.isArray(container.entries)) return;
    const loaded = Object.create(null) as Record<
      string,
      readonly ClosedSideChatEntry[]
    >;
    let count = 0;
    for (const pair of container.entries) {
      if (!Array.isArray(pair) || pair.length !== 2) continue;
      const [rawKey, rawStack] = pair;
      const parsedScope = parseScopeKey(rawKey);
      if (!parsedScope) continue;
      const canonicalKey = closedSideChatScopeKey(parsedScope);
      if (!canonicalKey || FORBIDDEN_KEYS.has(canonicalKey)) continue;
      const sanitized = sanitizeEntries(rawStack);
      if (sanitized.length === 0) continue;
      loaded[canonicalKey] = sanitized;
      scopeMetaByKey.set(canonicalKey, parsedScope);
      count += 1;
      if (count >= MAX_STORED_SCOPES) break;
    }
    for (const [key, stack] of Object.entries(loaded)) {
      memoryStacks.set(key, stack);
    }
  } catch {
    // Malformed or blocked storage falls back smoothly to in-memory state.
  }
}

function persistToStorage(): void {
  const storage = getSessionStorageSafe();
  if (!storage) return;
  try {
    if (memoryStacks.size === 0) {
      storage.removeItem(CLOSED_SIDE_CHAT_STORAGE_KEY);
      return;
    }
    const entries: Array<[string, readonly ClosedSideChatEntry[]]> = [];
    for (const [key, stack] of memoryStacks.entries()) {
      if (stack.length > 0) {
        entries.push([key, stack]);
      }
    }
    const bounded = entries.slice(-MAX_STORED_SCOPES);
    storage.setItem(
      CLOSED_SIDE_CHAT_STORAGE_KEY,
      JSON.stringify({ entries: bounded, version: 1 }),
    );
  } catch {
    // QuotaExceededError / SecurityError / disabled storage: keep in-memory stack intact.
  }
}

function notifyListeners(): void {
  for (const listener of listeners) {
    listener();
  }
}

export function subscribeClosedSideChatStack(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Reads the LIFO closed side-chat stack for an exact `(accountId, tenantId, parentRoomId)` scope. */
export function getClosedSideChatStack(
  scope: ClosedSideChatScope | null | undefined,
): readonly ClosedSideChatEntry[] {
  hydrateOnce();
  const key = closedSideChatScopeKey(scope);
  if (!key) return EMPTY_STACK;
  return memoryStacks.get(key) ?? EMPTY_STACK;
}

/**
 * Pushes a closed side-chat entry onto the top of the scoped LIFO stack.
 * Deduplicates existing entries by `sideChatId` (promoting to top) and caps at
 * `MAX_CLOSED_SIDE_CHATS_PER_ROOM` (10).
 */
export function pushClosedSideChat(
  scope: ClosedSideChatScope | null | undefined,
  entry: {
    readonly sideChatId: string;
    readonly title: string;
    readonly closedAt?: number;
  },
): boolean {
  hydrateOnce();
  const normalized = normalizeClosedSideChatScope(scope);
  const key = closedSideChatScopeKey(normalized);
  if (!normalized || !key || !isSafeIdentifier(entry.sideChatId)) {
    return false;
  }
  const sideChatId = entry.sideChatId.trim();
  const current = memoryStacks.get(key) ?? EMPTY_STACK;
  const nextEntry: ClosedSideChatEntry = {
    closedAt:
      typeof entry.closedAt === "number" && Number.isFinite(entry.closedAt)
        ? entry.closedAt
        : Date.now(),
    sideChatId,
    title: typeof entry.title === "string" ? entry.title.slice(0, 200) : "",
  };
  const deduped = current.filter((item) => item.sideChatId !== sideChatId);
  const nextStack = Object.freeze(
    [nextEntry, ...deduped].slice(0, MAX_CLOSED_SIDE_CHATS_PER_ROOM),
  );
  memoryStacks.delete(key);
  memoryStacks.set(key, nextStack);
  scopeMetaByKey.set(key, normalized);
  persistToStorage();
  notifyListeners();
  return true;
}

/** Pops and returns the most recently closed side-chat entry (LIFO top) for the exact scope. */
export function popClosedSideChat(
  scope: ClosedSideChatScope | null | undefined,
): ClosedSideChatEntry | null {
  hydrateOnce();
  const key = closedSideChatScopeKey(scope);
  if (!key) return null;
  const current = memoryStacks.get(key);
  if (!current || current.length === 0) return null;
  const [top, ...rest] = current;
  if (!top) return null;
  if (rest.length === 0) {
    memoryStacks.delete(key);
    scopeMetaByKey.delete(key);
  } else {
    memoryStacks.set(key, Object.freeze(rest));
  }
  persistToStorage();
  notifyListeners();
  return top;
}

/** Removes a specific `sideChatId` from the exact scope's stack (e.g. after manual restore). */
export function removeClosedSideChat(
  scope: ClosedSideChatScope | null | undefined,
  sideChatId: string,
): boolean {
  hydrateOnce();
  const key = closedSideChatScopeKey(scope);
  if (!key || !isSafeIdentifier(sideChatId)) return false;
  const trimmedId = sideChatId.trim();
  const current = memoryStacks.get(key);
  if (!current || current.length === 0) return false;
  const rest = current.filter((item) => item.sideChatId !== trimmedId);
  if (rest.length === current.length) return false;
  if (rest.length === 0) {
    memoryStacks.delete(key);
    scopeMetaByKey.delete(key);
  } else {
    memoryStacks.set(key, Object.freeze(rest));
  }
  persistToStorage();
  notifyListeners();
  return true;
}

/**
 * Returns the parent room ID of the most recently closed side chat within the
 * exact `(accountId, tenantId)` pair, or `null` if none exists.
 */
export function latestClosedParentRoomId(
  accountId: string,
  tenantId: string,
): string | null {
  hydrateOnce();
  if (!isSafeIdentifier(accountId) || !isSafeIdentifier(tenantId)) return null;
  const cleanAccount = accountId.trim();
  const cleanTenant = tenantId.trim();
  let bestParentRoomId: string | null = null;
  let bestClosedAt = -1;
  for (const [key, stack] of memoryStacks.entries()) {
    if (stack.length === 0) continue;
    const meta = scopeMetaByKey.get(key) ?? parseScopeKey(key);
    if (
      !meta ||
      meta.accountId !== cleanAccount ||
      meta.tenantId !== cleanTenant
    ) {
      continue;
    }
    const top = stack[0]!;
    if (top.closedAt >= bestClosedAt) {
      bestClosedAt = top.closedAt;
      bestParentRoomId = meta.parentRoomId;
    }
  }
  return bestParentRoomId;
}

/**
 * Synchronously wipes BOTH persisted browser storage and in-memory LIFO stacks.
 * Invoked on logout via `local-authenticated-state.ts` AND `subscribeQueueAuth`.
 */
export function clearClosedSideChatStack(): void {
  authEpoch += 1;
  memoryStacks.clear();
  scopeMetaByKey.clear();
  hydratedFromStorage = true;
  try {
    getSessionStorageSafe()?.removeItem(CLOSED_SIDE_CHAT_STORAGE_KEY);
  } catch {
    // Ignore restricted storage on logout.
  }
  notifyListeners();
}

/** Resets hydration flag for tests that pre-seed `sessionStorage` before first read. */
export function resetClosedSideChatStackHydrationForTest(): void {
  memoryStacks.clear();
  scopeMetaByKey.clear();
  hydratedFromStorage = false;
}

/** Reactive hook subscribing to the LIFO closed side-chat stack for the given scope. */
export function useClosedSideChatStack(
  scope: ClosedSideChatScope | null | undefined,
): readonly ClosedSideChatEntry[] {
  const accountId = scope?.accountId ?? "";
  const tenantId = scope?.tenantId ?? "";
  const parentRoomId = scope?.parentRoomId ?? "";
  return useSyncExternalStore(
    subscribeClosedSideChatStack,
    () => getClosedSideChatStack({ accountId, parentRoomId, tenantId }),
    () => EMPTY_STACK,
  );
}

subscribeQueueAuth(clearClosedSideChatStack);
