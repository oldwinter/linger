// Local persistence for Teach-a-Task drafts and one-shot /automations handoffs.
// Cleared automatically on logout via local-authenticated-state.ts.
import type { TeachTaskAutomationPrefill, TeachTaskSkillDraft } from "./types";

const DRAFTS_STORAGE_PREFIX = "lingerx.teach-task.drafts.v1:";
const AUTOMATION_PREFILL_PREFIX = "lingerx.teach-task.automation-prefill.v1:";
const MAX_STORED_DRAFTS = 12;
const PREFILL_TTL_MS = 15 * 60 * 1000;

function draftsKey(accountId: string, tenantId: string): string {
  return `${DRAFTS_STORAGE_PREFIX}${accountId}:${tenantId}`;
}

function prefillKey(tenantId: string): string {
  return `${AUTOMATION_PREFILL_PREFIX}${tenantId}`;
}

function stripHeavyAnchorsForStorage(
  draft: TeachTaskSkillDraft,
): TeachTaskSkillDraft {
  return {
    ...draft,
    steps: draft.steps.map((step) => ({
      ...step,
      screenshotAnchor: undefined,
    })),
  };
}

export function readTeachTaskDrafts(
  accountId: string,
  tenantId: string,
): readonly TeachTaskSkillDraft[] {
  if (typeof window === "undefined" || !accountId || !tenantId) return [];
  try {
    const raw = window.localStorage.getItem(draftsKey(accountId, tenantId));
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as TeachTaskSkillDraft[]) : [];
  } catch {
    return [];
  }
}

export function upsertTeachTaskDraft(
  accountId: string,
  tenantId: string,
  draft: TeachTaskSkillDraft,
): readonly TeachTaskSkillDraft[] {
  if (typeof window === "undefined" || !accountId || !tenantId) return [draft];
  const existing = readTeachTaskDrafts(accountId, tenantId);
  const compact = stripHeavyAnchorsForStorage(draft);
  const next = [
    compact,
    ...existing.filter((item) => item.id !== compact.id),
  ].slice(0, MAX_STORED_DRAFTS);
  try {
    window.localStorage.setItem(
      draftsKey(accountId, tenantId),
      JSON.stringify(next),
    );
  } catch {
    // Ignore storage quota failures; in-memory studio state remains intact.
  }
  return next;
}

export function writeTeachTaskAutomationPrefill(
  tenantId: string,
  prefill: TeachTaskAutomationPrefill,
): void {
  if (typeof window === "undefined" || !tenantId) return;
  try {
    window.sessionStorage.setItem(
      prefillKey(tenantId),
      JSON.stringify(prefill),
    );
  } catch {
    // Ignore restricted storage contexts.
  }
}

export function consumeTeachTaskAutomationPrefill(
  tenantId: string,
): TeachTaskAutomationPrefill | null {
  if (typeof window === "undefined" || !tenantId) return null;
  const key = prefillKey(tenantId);
  try {
    const raw = window.sessionStorage.getItem(key);
    if (!raw) return null;
    window.sessionStorage.removeItem(key);
    const parsed = JSON.parse(raw) as Partial<TeachTaskAutomationPrefill>;
    if (
      !parsed ||
      typeof parsed.skillSlug !== "string" ||
      typeof parsed.instruction !== "string"
    ) {
      return null;
    }
    if (
      typeof parsed.createdAtMs === "number" &&
      Date.now() - parsed.createdAtMs > PREFILL_TTL_MS
    ) {
      return null;
    }
    return parsed as TeachTaskAutomationPrefill;
  } catch {
    return null;
  }
}

export function clearAllTeachTaskStorage(): void {
  if (typeof window === "undefined") return;
  try {
    for (let i = window.localStorage.length - 1; i >= 0; i -= 1) {
      const key = window.localStorage.key(i);
      if (key?.startsWith(DRAFTS_STORAGE_PREFIX)) {
        window.localStorage.removeItem(key);
      }
    }
  } catch {
    // Ignore storage errors during logout cleanup.
  }
  try {
    for (let i = window.sessionStorage.length - 1; i >= 0; i -= 1) {
      const key = window.sessionStorage.key(i);
      if (key?.startsWith(AUTOMATION_PREFILL_PREFIX)) {
        window.sessionStorage.removeItem(key);
      }
    }
  } catch {
    // Ignore storage errors during logout cleanup.
  }
}
