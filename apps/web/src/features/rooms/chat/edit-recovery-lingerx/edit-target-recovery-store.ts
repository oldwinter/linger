export const EDIT_TARGET_RECOVERY_STORAGE_KEY =
  "linger.edit-target-recovery.v1";

export const MAX_RECOVERED_TEXT_CHARS = 24_000;
const RESERVED_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/**
 * Truncates text to at most `maxCodeUnits` UTF-16 code units without splitting
 * a surrogate pair (high surrogate U+D800..U+DBFF at the cut boundary).
 */
export function truncateRecoveredTextSafe(
  text: string,
  maxCodeUnits: number = MAX_RECOVERED_TEXT_CHARS,
): string {
  if (text.length <= maxCodeUnits) return text;
  if (maxCodeUnits <= 0) return "";
  let end = maxCodeUnits;
  const lastCodeUnit = text.charCodeAt(end - 1);
  if (lastCodeUnit >= 0xd800 && lastCodeUnit <= 0xdbff) {
    end -= 1;
  }
  return text.slice(0, end);
}

export interface EditRecoveryScope {
  readonly accountId: string;
  readonly tenantId: string;
  readonly roomId: string;
  readonly threadId: string;
}

export interface EditRecoveryScopeInput {
  readonly accountId: string;
  readonly tenantId: string;
  readonly roomId: string;
  readonly threadId?: string | null;
}

export type EditRecoveryTargetKind = "queued_message" | "outbound_draft";
export type EditRecoveryLossReason =
  | "target_removed"
  | "read_only"
  | "navigated";
export type EditRecoveryTierStatus =
  | "pending"
  | "auto_backfilled"
  | "needs_action";

export interface RecoveredEditDraftEntry {
  readonly id: string;
  readonly scope: EditRecoveryScope;
  readonly targetKind: EditRecoveryTargetKind;
  readonly targetId: string;
  readonly reason: EditRecoveryLossReason;
  readonly editedText: string;
  readonly status: EditRecoveryTierStatus;
  readonly createdAt: number;
}

export interface ActiveEditComposerContext {
  readonly scope: EditRecoveryScope;
  readonly scopeKey: string;
  readonly canCompose: boolean;
}

type Listener = () => void;

let editRecoveryEpoch = 0;
let hydratedFromStorage = false;
// Keep the first draft readable by v1 clients. Only overflow needs a queue.
interface StoredRecovery extends RecoveredEditDraftEntry {
  readonly queued?: readonly RecoveredEditDraftEntry[];
}
const entriesByKey = new Map<string, StoredRecovery>();
const listenersByKey = new Map<string, Set<Listener>>();
const globalListeners = new Set<Listener>();

let activeComposerContext: ActiveEditComposerContext | null = null;
let activeComposerRegistrationToken = 0;
const activeComposerListeners = new Set<Listener>();

export function normalizeEditRecoveryScope(
  input: EditRecoveryScopeInput | null | undefined,
): EditRecoveryScope | null {
  if (!input) return null;
  const accountId = input.accountId.trim();
  const tenantId = input.tenantId.trim();
  const roomId = input.roomId.trim();
  if (!accountId || !tenantId || !roomId) return null;
  const threadId = input.threadId?.trim() ?? "";
  return { accountId, roomId, tenantId, threadId };
}

/**
 * Unambiguous 4-tuple key encoding via JSON array serialization so arbitrary
 * delimiter characters inside IDs can never collide.
 */
export function editRecoveryScopeKey(scope: EditRecoveryScope): string {
  return JSON.stringify([
    scope.accountId,
    scope.tenantId,
    scope.roomId,
    scope.threadId,
  ]);
}

/**
 * Meaningful-edit filter: only non-blank edits that actually changed content
 * relative to the original text qualify for draft recovery.
 */
export function hasMeaningfulEditDiff(
  originalText: string,
  editedText: string,
): boolean {
  const trimmedEdited = editedText.trim();
  if (trimmedEdited.length === 0) return false;
  return trimmedEdited !== originalText.trim() && editedText !== originalText;
}

/**
 * Combines an existing non-empty composer draft with recovered edited text
 * without overwriting or discarding any existing text.
 */
export function appendRecoveredDraftText(
  existingDraft: string,
  recoveredText: string,
): string {
  if (!existingDraft.trim()) return recoveredText;
  const separator = existingDraft.endsWith("\n\n")
    ? ""
    : existingDraft.endsWith("\n")
      ? "\n"
      : "\n\n";
  return `${existingDraft}${separator}${recoveredText}`;
}

export function getEditRecoveryEpoch(): number {
  return editRecoveryEpoch;
}

function resolveSessionStorage(): Storage | null {
  try {
    if (typeof window === "undefined") return null;
    return window.sessionStorage ?? null;
  } catch {
    return null;
  }
}

function isValidTargetKind(value: unknown): value is EditRecoveryTargetKind {
  return value === "queued_message" || value === "outbound_draft";
}

function isValidLossReason(value: unknown): value is EditRecoveryLossReason {
  return (
    value === "target_removed" || value === "read_only" || value === "navigated"
  );
}

function isValidTierStatus(value: unknown): value is EditRecoveryTierStatus {
  return (
    value === "pending" ||
    value === "auto_backfilled" ||
    value === "needs_action"
  );
}

function parseEntry(raw: unknown): RecoveredEditDraftEntry | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return null;
  }
  const record = raw as Record<string, unknown>;
  const rawScope = record.scope;
  if (
    typeof rawScope !== "object" ||
    rawScope === null ||
    Array.isArray(rawScope)
  ) {
    return null;
  }
  const scopeRecord = rawScope as Record<string, unknown>;
  if (
    typeof scopeRecord.accountId !== "string" ||
    typeof scopeRecord.tenantId !== "string" ||
    typeof scopeRecord.roomId !== "string" ||
    (scopeRecord.threadId !== undefined &&
      typeof scopeRecord.threadId !== "string")
  ) {
    return null;
  }
  const scope = normalizeEditRecoveryScope({
    accountId: scopeRecord.accountId,
    roomId: scopeRecord.roomId,
    tenantId: scopeRecord.tenantId,
    threadId: scopeRecord.threadId ?? "",
  });
  if (!scope) return null;
  if (
    typeof record.id !== "string" ||
    !record.id.trim() ||
    typeof record.targetId !== "string" ||
    typeof record.editedText !== "string" ||
    !record.editedText.trim() ||
    !isValidTargetKind(record.targetKind) ||
    !isValidLossReason(record.reason) ||
    !isValidTierStatus(record.status) ||
    typeof record.createdAt !== "number" ||
    !Number.isFinite(record.createdAt)
  ) {
    return null;
  }
  return {
    createdAt: record.createdAt,
    editedText: truncateRecoveredTextSafe(record.editedText),
    id: record.id,
    reason: record.reason,
    scope,
    status: record.status,
    targetId: record.targetId,
    targetKind: record.targetKind,
  };
}

function ensureHydrated(): void {
  if (hydratedFromStorage) return;
  hydratedFromStorage = true;
  try {
    const storage = resolveSessionStorage();
    const raw = storage?.getItem(EDIT_TARGET_RECOVERY_STORAGE_KEY);
    if (!raw) return;
    const parsed: unknown = JSON.parse(raw);
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      Array.isArray(parsed)
    ) {
      return;
    }
    for (const [key, value] of Object.entries(
      parsed as Record<string, unknown>,
    )) {
      if (RESERVED_KEYS.has(key)) continue;
      const entry = parseEntry(value);
      if (!entry) continue;
      const canonicalKey = editRecoveryScopeKey(entry.scope);
      if (canonicalKey !== key) continue;
      if (entriesByKey.has(canonicalKey)) continue;
      const queued: RecoveredEditDraftEntry[] = [];
      const overflow = (value as Record<string, unknown>).queued;
      if (Array.isArray(overflow)) {
        for (const rawEntry of overflow) {
          const next = parseEntry(rawEntry);
          if (
            next?.status === "needs_action" &&
            editRecoveryScopeKey(next.scope) === key
          ) {
            queued.push(next);
          }
        }
      }
      entriesByKey.set(key, queued.length ? { ...entry, queued } : entry);
    }
  } catch {
    // Storage may be disabled or throw SecurityError; keep operating in memory.
  }
}

function persistAllEntries(): void {
  try {
    const storage = resolveSessionStorage();
    if (!storage) return;
    if (entriesByKey.size === 0) {
      storage.removeItem(EDIT_TARGET_RECOVERY_STORAGE_KEY);
      return;
    }
    const payload = Object.create(null) as Record<
      string,
      RecoveredEditDraftEntry
    >;
    for (const [key, entry] of entriesByKey.entries()) {
      if (RESERVED_KEYS.has(key)) continue;
      payload[key] = entry;
    }
    storage.setItem(EDIT_TARGET_RECOVERY_STORAGE_KEY, JSON.stringify(payload));
  } catch {
    // Storage write failure (QuotaExceededError / SecurityError) must never
    // lose the in-memory recovery entry or throw.
  }
}

function notifyScope(key: string): void {
  const scoped = listenersByKey.get(key);
  if (scoped) {
    for (const listener of scoped) listener();
  }
  for (const listener of globalListeners) listener();
}

function notifyAll(): void {
  const seen = new Set<Listener>();
  for (const scoped of listenersByKey.values()) {
    for (const listener of scoped) {
      if (!seen.has(listener)) {
        seen.add(listener);
        listener();
      }
    }
  }
  for (const listener of globalListeners) {
    if (!seen.has(listener)) {
      seen.add(listener);
      listener();
    }
  }
}

function notifyActiveComposer(): void {
  for (const listener of activeComposerListeners) listener();
}

function createEntryId(): string {
  const uuid = globalThis.crypto?.randomUUID?.();
  if (uuid) return `er-${uuid}`;
  return `er-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export function getRecoveredEditDraft(
  scopeInput: EditRecoveryScopeInput | null | undefined,
): RecoveredEditDraftEntry | null {
  const scope = normalizeEditRecoveryScope(scopeInput);
  if (!scope) return null;
  ensureHydrated();
  return entriesByKey.get(editRecoveryScopeKey(scope)) ?? null;
}

export function subscribeRecoveredEditDraft(
  scopeInput: EditRecoveryScopeInput | null | undefined,
  listener: Listener,
): () => void {
  const scope = normalizeEditRecoveryScope(scopeInput);
  if (!scope) {
    globalListeners.add(listener);
    return () => {
      globalListeners.delete(listener);
    };
  }
  const key = editRecoveryScopeKey(scope);
  let set = listenersByKey.get(key);
  if (!set) {
    set = new Set();
    listenersByKey.set(key, set);
  }
  set.add(listener);
  return () => {
    set?.delete(listener);
    if (set && set.size === 0) {
      listenersByKey.delete(key);
    }
  };
}

export function recordRecoveredEditDraft(
  input: {
    readonly scope: EditRecoveryScopeInput;
    readonly targetKind: EditRecoveryTargetKind;
    readonly targetId: string;
    readonly reason: EditRecoveryLossReason;
    readonly originalText: string;
    readonly editedText: string;
  },
  expectedEpoch?: number,
): RecoveredEditDraftEntry | null {
  if (expectedEpoch !== undefined && expectedEpoch !== editRecoveryEpoch) {
    return null;
  }
  const scope = normalizeEditRecoveryScope(input.scope);
  if (!scope) return null;
  if (!hasMeaningfulEditDiff(input.originalText, input.editedText)) {
    return null;
  }
  ensureHydrated();
  const key = editRecoveryScopeKey(scope);
  const clippedEdited = truncateRecoveredTextSafe(input.editedText);
  const current = entriesByKey.get(key);
  const last = current?.queued?.at(-1) ?? current;
  if (
    last &&
    last.targetKind === input.targetKind &&
    last.targetId === input.targetId &&
    last.editedText === clippedEdited &&
    last.reason === input.reason
  ) {
    return last;
  }

  const existing = current?.status === "auto_backfilled" ? undefined : current;
  const draft: RecoveredEditDraftEntry = {
    createdAt: Date.now(),
    editedText: clippedEdited,
    id: createEntryId(),
    reason: input.reason,
    scope,
    status: existing ? "needs_action" : "pending",
    targetId: input.targetId,
    targetKind: input.targetKind,
  };
  let entry: StoredRecovery = draft;
  if (existing) {
    // Two editors can unmount before the composer consumes either loss.
    // Never truncate a second draft just to fit the first draft's budget.
    const combined = appendRecoveredDraftText(
      existing.editedText,
      clippedEdited,
    );
    entry =
      !existing.queued &&
      existing.targetKind === draft.targetKind &&
      combined.length <= MAX_RECOVERED_TEXT_CHARS
        ? { ...draft, editedText: combined }
        : {
            ...existing,
            status: "needs_action",
            queued: [...(existing.queued ?? []), draft],
          };
  }
  entriesByKey.set(key, entry);
  persistAllEntries();
  notifyScope(key);
  return entry;
}

export function setRecoveredEditDraftStatus(
  scopeInput: EditRecoveryScopeInput,
  entryId: string,
  status: Exclude<EditRecoveryTierStatus, "pending">,
): RecoveredEditDraftEntry | null {
  const scope = normalizeEditRecoveryScope(scopeInput);
  if (!scope) return null;
  ensureHydrated();
  const key = editRecoveryScopeKey(scope);
  const current = entriesByKey.get(key);
  if (!current || current.id !== entryId) return null;
  if (current.status === status) return current;
  // A later loss can promote a pending draft to a manual queue before its
  // original composer effect acknowledges the first draft.
  if (current.status !== "pending") return null;
  const next: RecoveredEditDraftEntry = {
    ...current,
    status,
  };
  entriesByKey.set(key, next);
  persistAllEntries();
  notifyScope(key);
  return next;
}

export function dismissRecoveredEditDraft(
  scopeInput: EditRecoveryScopeInput,
): void {
  const scope = normalizeEditRecoveryScope(scopeInput);
  if (!scope) return;
  ensureHydrated();
  const key = editRecoveryScopeKey(scope);
  const current = entriesByKey.get(key);
  if (!current) return;
  const [next, ...rest] = current.queued ?? [];
  if (next) {
    entriesByKey.set(key, rest.length ? { ...next, queued: rest } : next);
  } else {
    entriesByKey.delete(key);
  }
  persistAllEntries();
  notifyScope(key);
}

/**
 * Logout cleanup hook invoked by `clearLocalAuthenticatedStorage()`.
 * Clears both persisted storage and in-memory state, bumps the epoch so
 * unmount cleanups during logout cannot resurrect entries, and notifies all
 * subscribed listeners.
 */
export function clearEditTargetRecoveryState(): void {
  editRecoveryEpoch += 1;
  hydratedFromStorage = true;
  entriesByKey.clear();
  activeComposerContext = null;
  try {
    resolveSessionStorage()?.removeItem(EDIT_TARGET_RECOVERY_STORAGE_KEY);
  } catch {
    // Ignore blocked storage during logout cleanup.
  }
  notifyAll();
  notifyActiveComposer();
}

/**
 * Registers the currently active Room composer's 4-tuple scope and compose
 * capability so nested inline editors (e.g. `DraftOutboundEditor` inside
 * `DecisionCard`) automatically bind to the exact origin scope and detect
 * read-only permission downgrades without modifying `DecisionCard` props.
 */
export function registerActiveEditComposerContext(
  scopeInput: EditRecoveryScopeInput,
  canCompose: boolean,
): () => void {
  const scope = normalizeEditRecoveryScope(scopeInput);
  if (!scope) return () => {};
  const token = ++activeComposerRegistrationToken;
  const scopeKey = editRecoveryScopeKey(scope);
  activeComposerContext = { canCompose, scope, scopeKey };
  notifyActiveComposer();
  return () => {
    if (activeComposerRegistrationToken === token) {
      activeComposerContext = null;
      notifyActiveComposer();
    }
  };
}

export function getActiveEditComposerContext(): ActiveEditComposerContext | null {
  return activeComposerContext;
}

export function subscribeActiveEditComposerContext(
  listener: Listener,
): () => void {
  activeComposerListeners.add(listener);
  return () => {
    activeComposerListeners.delete(listener);
  };
}

/** Test-only helper to simulate a fresh tab reload from persisted storage. */
export function resetEditTargetRecoveryMemoryForTest(): void {
  hydratedFromStorage = false;
  entriesByKey.clear();
  activeComposerContext = null;
}
