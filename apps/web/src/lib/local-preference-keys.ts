/** Canonical localStorage key prefixes for account-scoped browser preferences. */
export const ACCOUNT_PREFERENCE_KEY_PREFIXES = {
  agentModelReasoningEffort: "lingerx.agent-model-effort.v1:",
  arrivalNotificationPosition: "lingerx:arrival-notification-position:v1:",
  batchRows: "linger:agent-batch-rows:v1:",
  commandPalettePins: "lingerx.command-palette-pins.v1:",
  commitments: "linger.commitments.v1:",
  dayPlanner: "day-planner.v1:",
  desktopNotificationPause: "desktop-notification-pause.v1:",
  documentTableTemplates: "library-table-templates.v1:",
  helperCollapsedPurposes: "linger:helper-collapsed-purposes:",
  helperSidebarGrouping: "linger:helper-sidebar-grouping:",
  handoffBrief: "lingerx:handoff-brief:",
  htmlArtifactViewport: "lingerx.html-artifact-viewport.v1:",
  lastRoom: "last-room.v1:",
  meetingPlaybackSpeed: "meeting-playback-speed.v1:",
  meetingResume: "meeting-resume.v1:",
  profileReviewCards: "linger.profile-review-cards.v1:",
  primaryNavigation: "primary-navigation.v1:",
  roomDeckPreferences: "room-deck-preferences.v1:",
  roomMentionMute: "room-mention-mute.v1:",
  roomMentionSnooze: "room-mention-snooze.v1:",
  roomSidebarOrganization: "room-sidebar-organization.v1:",
  roomSnooze: "room-snooze.v1:",
  roomUnreadFilter: "room-unread-filter.v1:",
  sidebarStreamPreferences: "lingerx:sidebar-stream:v1:",
  subsessionCompletionNotifications:
    "lingerx:subsession-completion-notifications:v1:",
} as const;

const accountPreferenceCleaners = new Set<() => void>();

/**
 * Registers an in-memory cleanup callback that runs alongside
 * `clearAccountPreferenceKeys()` (e.g., for preference stores that retain an
 * in-memory fallback when `window.localStorage` throws `SecurityError`).
 */
export function registerAccountPreferenceCleaner(
  cleaner: () => void,
): () => void {
  accountPreferenceCleaners.add(cleaner);
  return () => {
    accountPreferenceCleaners.delete(cleaner);
  };
}

/** Removes all account-scoped browser preference keys without importing feature hooks. */
export function clearAccountPreferenceKeys(): void {
  removePreferenceKeys(Object.values(ACCOUNT_PREFERENCE_KEY_PREFIXES));
  for (const cleaner of accountPreferenceCleaners) {
    cleaner();
  }
}

/**
 * This browser's stored keys whose names start with any of the prefixes.
 * Blocked or unavailable storage holds nothing.
 */
export function storedPreferenceKeys(
  prefixes: readonly string[],
  getStorage: () => Storage = () => window.localStorage,
): string[] {
  try {
    const storage = getStorage();
    const keys: string[] = [];
    for (let index = 0; index < storage.length; index += 1) {
      const key = storage.key(index);
      if (key !== null && prefixes.some((prefix) => key.startsWith(prefix))) {
        keys.push(key);
      }
    }
    return keys;
  } catch {
    return [];
  }
}

/** Removes every stored key that starts with any of the prefixes. */
export function removePreferenceKeys(prefixes: readonly string[]): void {
  try {
    const storage = window.localStorage;
    for (let index = storage.length - 1; index >= 0; index -= 1) {
      const key = storage.key(index);
      if (key !== null && prefixes.some((prefix) => key.startsWith(prefix))) {
        storage.removeItem(key);
      }
    }
  } catch {
    // Blocked storage has nothing this app can remove.
  }
}

/** Notifies same-tab subscribers when a preference store changes. */
export function notifyPreferenceChange(eventName: string): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new Event(eventName));
}

/** Subscribes to same-tab custom preference events and cross-tab storage updates. */
export function subscribePreferenceChange(
  eventName: string,
  listener: () => void,
): () => void {
  if (typeof window === "undefined") return () => undefined;
  window.addEventListener(eventName, listener);
  window.addEventListener("storage", listener);
  return () => {
    window.removeEventListener(eventName, listener);
    window.removeEventListener("storage", listener);
  };
}
