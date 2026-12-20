import type { DecisionDraft } from "./decision-draft-model";

export const DECISION_DRAFTS_STORAGE_KEY = "lingerx.decision-drafts.v1";
const DECISION_DRAFTS_CHANGED_EVENT = "lingerx:decision-drafts-changed";

function notifyDecisionDraftsChanged() {
  window.dispatchEvent(new Event(DECISION_DRAFTS_CHANGED_EVENT));
}

export function readLocalDecisionDrafts(): readonly DecisionDraft[] {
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

export function saveLocalDecisionDraft(draft: DecisionDraft): boolean {
  if (typeof window === "undefined") return false;
  try {
    const drafts = readLocalDecisionDrafts().filter(
      (candidate) => candidate.id !== draft.id,
    );
    window.localStorage.setItem(
      DECISION_DRAFTS_STORAGE_KEY,
      JSON.stringify([draft, ...drafts].slice(0, 20)),
    );
    notifyDecisionDraftsChanged();
    return true;
  } catch {
    return false;
  }
}

export function hasLocalDecisionDrafts(): boolean {
  return readLocalDecisionDrafts().length > 0;
}

export function clearLocalDecisionDrafts(): void {
  if (typeof window === "undefined") return;
  window.localStorage.removeItem(DECISION_DRAFTS_STORAGE_KEY);
  notifyDecisionDraftsChanged();
}

export function subscribeLocalDecisionDrafts(listener: () => void): () => void {
  if (typeof window === "undefined") return () => undefined;
  window.addEventListener(DECISION_DRAFTS_CHANGED_EVENT, listener);
  return () =>
    window.removeEventListener(DECISION_DRAFTS_CHANGED_EVENT, listener);
}

function isDecisionDraft(value: unknown): value is DecisionDraft {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<DecisionDraft>;
  return (
    candidate.schemaVersion === 1 &&
    typeof candidate.id === "string" &&
    typeof candidate.title === "string" &&
    Array.isArray(candidate.criteria) &&
    Array.isArray(candidate.options) &&
    Array.isArray(candidate.sources)
  );
}
