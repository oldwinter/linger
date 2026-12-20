import type { DecisionDraft } from "./decision-draft-model";

export const DECISION_DRAFTS_STORAGE_KEY = "lingerx.decision-drafts.v1";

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
    return true;
  } catch {
    return false;
  }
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
