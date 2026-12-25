import type { DecisionDraft } from "./decision-draft-model";

export const DECISION_DRAFTS_STORAGE_KEY = "lingerx.decision-drafts.v1";
const DECISION_DRAFTS_CHANGED_EVENT = "lingerx:decision-drafts-changed";

export interface DecisionDraftStorageScope {
  readonly accountId?: string;
  readonly tenantId?: string;
}

interface StoredDecisionDraft extends DecisionDraft {
  readonly accountId?: string;
  readonly tenantId?: string;
}

function notifyDecisionDraftsChanged() {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new Event(DECISION_DRAFTS_CHANGED_EVENT));
}

function readAllStoredDecisionDrafts(): readonly StoredDecisionDraft[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.localStorage.getItem(DECISION_DRAFTS_STORAGE_KEY);
    if (!raw) return [];
    const value: unknown = JSON.parse(raw);
    if (!Array.isArray(value)) return [];
    return value.filter(isDecisionDraft);
  } catch {
    return [];
  }
}

function matchesScope(
  draft: StoredDecisionDraft,
  scope?: DecisionDraftStorageScope,
): boolean {
  if (!scope) return true;
  if (scope.tenantId && draft.tenantId && draft.tenantId !== scope.tenantId) {
    return false;
  }
  if (scope.tenantId && !draft.tenantId) {
    return false;
  }
  if (
    scope.accountId &&
    draft.accountId &&
    draft.accountId !== scope.accountId
  ) {
    return false;
  }
  return true;
}

export function readLocalDecisionDrafts(
  scope?: DecisionDraftStorageScope,
): readonly DecisionDraft[] {
  return readAllStoredDecisionDrafts().filter((draft) =>
    matchesScope(draft, scope),
  );
}

export function saveLocalDecisionDraft(
  draft: DecisionDraft,
  scope?: DecisionDraftStorageScope,
): boolean {
  if (typeof window === "undefined") return false;
  try {
    const tagged: StoredDecisionDraft = {
      ...draft,
      ...(scope?.tenantId ? { tenantId: scope.tenantId } : {}),
      ...(scope?.accountId ? { accountId: scope.accountId } : {}),
    };
    const existing = readAllStoredDecisionDrafts().filter(
      (candidate) =>
        !(
          candidate.id === draft.id &&
          (candidate.tenantId ?? "") === (tagged.tenantId ?? "") &&
          (candidate.accountId ?? "") === (tagged.accountId ?? "")
        ),
    );
    window.localStorage.setItem(
      DECISION_DRAFTS_STORAGE_KEY,
      JSON.stringify([tagged, ...existing].slice(0, 20)),
    );
    notifyDecisionDraftsChanged();
    return true;
  } catch {
    return false;
  }
}

export function hasLocalDecisionDrafts(): boolean {
  return readAllStoredDecisionDrafts().length > 0;
}

export function clearLocalDecisionDrafts(): void {
  if (typeof window === "undefined") return;
  try {
    const storage = window.localStorage;
    storage.removeItem(DECISION_DRAFTS_STORAGE_KEY);
    const scopedPrefix = `${DECISION_DRAFTS_STORAGE_KEY}:`;
    for (let index = storage.length - 1; index >= 0; index -= 1) {
      const key = storage.key(index);
      if (key?.startsWith(scopedPrefix)) {
        storage.removeItem(key);
      }
    }
  } catch {
    // Storage can be blocked in privacy-restricted browser contexts.
  }
  notifyDecisionDraftsChanged();
}

export function subscribeLocalDecisionDrafts(listener: () => void): () => void {
  if (typeof window === "undefined") return () => undefined;
  window.addEventListener(DECISION_DRAFTS_CHANGED_EVENT, listener);
  return () =>
    window.removeEventListener(DECISION_DRAFTS_CHANGED_EVENT, listener);
}

function isDecisionDraft(value: unknown): value is StoredDecisionDraft {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<StoredDecisionDraft>;
  return (
    candidate.schemaVersion === 1 &&
    typeof candidate.id === "string" &&
    typeof candidate.title === "string" &&
    Array.isArray(candidate.criteria) &&
    Array.isArray(candidate.options) &&
    Array.isArray(candidate.sources) &&
    (candidate.tenantId === undefined ||
      typeof candidate.tenantId === "string") &&
    (candidate.accountId === undefined ||
      typeof candidate.accountId === "string")
  );
}
