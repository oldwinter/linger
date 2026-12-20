import {
  ACCOUNT_PREFERENCE_KEY_PREFIXES,
  notifyPreferenceChange,
  removePreferenceKeys,
  storedPreferenceKeys,
  subscribePreferenceChange,
} from "@/lib/local-preference-keys";

export interface HandoffBriefLocalState {
  draft: string;
  seenIds: string[];
  snoozedUntil: Record<string, string>;
}

const STORAGE_PREFIX = ACCOUNT_PREFERENCE_KEY_PREFIXES.handoffBrief;
const STORAGE_CHANGED = "handoff-brief-preferences-changed";

export function readHandoffBriefState(
  tenantId: string,
): HandoffBriefLocalState {
  const empty: HandoffBriefLocalState = {
    draft: "",
    seenIds: [],
    snoozedUntil: {},
  };
  if (typeof window === "undefined") return empty;
  try {
    const raw = window.localStorage.getItem(`${STORAGE_PREFIX}${tenantId}`);
    if (!raw) return empty;
    const value = JSON.parse(raw) as Partial<HandoffBriefLocalState>;
    return {
      draft: typeof value.draft === "string" ? value.draft : "",
      seenIds: Array.isArray(value.seenIds)
        ? value.seenIds.filter((id): id is string => typeof id === "string")
        : [],
      snoozedUntil:
        value.snoozedUntil && typeof value.snoozedUntil === "object"
          ? Object.fromEntries(
              Object.entries(value.snoozedUntil).filter(
                ([id, timestamp]) =>
                  typeof id === "string" && typeof timestamp === "string",
              ),
            )
          : {},
    };
  } catch {
    return empty;
  }
}

export function writeHandoffBriefState(
  tenantId: string,
  state: HandoffBriefLocalState,
): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(
      `${STORAGE_PREFIX}${tenantId}`,
      JSON.stringify(state),
    );
    notifyPreferenceChange(STORAGE_CHANGED);
  } catch {
    // Browser storage can be unavailable in private or embedded contexts.
  }
}

export function hasHandoffBriefPreferences(): boolean {
  return storedPreferenceKeys([STORAGE_PREFIX]).length > 0;
}

export function clearHandoffBriefPreferences(): void {
  removePreferenceKeys([STORAGE_PREFIX]);
  notifyPreferenceChange(STORAGE_CHANGED);
}

export function subscribeHandoffBriefPreferences(
  listener: () => void,
): () => void {
  return subscribePreferenceChange(STORAGE_CHANGED, listener);
}
