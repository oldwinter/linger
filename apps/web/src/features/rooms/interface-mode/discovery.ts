import {
  ACCOUNT_PREFERENCE_KEY_PREFIXES,
  storedPreferenceKeys,
} from "@/lib/local-preference-keys";

export type InterfaceMode = "simple" | "expert";
export type AdvancedTool = "routines" | "terminals" | "collaboration";
export type RoomTool = AdvancedTool | "agentTasks";
export interface Discovery {
  mode: InterfaceMode;
  days: number[];
  actions: Record<number, number>;
  explored: boolean;
  quiet: boolean;
  lastTool?: AdvancedTool;
}

// A local calendar ordinal, independent of UTC offsets and daylight saving.
export function localDay(date = new Date()) {
  return (
    Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / 86400000
  );
}

export function modeKey(account: string) {
  return "linger.interface.v1:" + encodeURIComponent(account);
}

// Read before the first Room records its visit. Never infer another person's
// experience from machine-wide theme, installation date or window dimensions.
export function hasPreviousUse(account: string) {
  const id = encodeURIComponent(account);
  const keys = ACCOUNT_PREFERENCE_KEY_PREFIXES;
  return Boolean(
    localStorage.getItem(keys.lastRoom + account) ||
    localStorage.getItem("linger.another-me-intro." + account) === "1" ||
    localStorage.getItem(keys.primaryNavigation + account) ||
    localStorage.getItem("linger.agent-task-sidebar.pinned.v1:" + id) !==
      null ||
    storedPreferenceKeys([
      "linger.panel-tabs.v3:" + id + ":",
      "linger.room-composer-history:" + id + ":",
    ]).length,
  );
}

export function hasStoredInterfaceMode(account: string): boolean {
  try {
    const stored = localStorage.getItem(modeKey(account));
    if (stored) {
      const value = JSON.parse(stored) as { mode?: unknown };
      if (value?.mode === "expert" || value?.mode === "simple") return true;
    }
    return hasPreviousUse(account);
  } catch {
    return false;
  }
}

export function readDiscovery(account: string): Discovery {
  const empty: Discovery = {
    mode: "simple",
    days: [],
    actions: {},
    explored: false,
    quiet: false,
  };
  try {
    const stored = localStorage.getItem(modeKey(account));
    if (stored) {
      const value = JSON.parse(stored);
      if (value?.mode === "expert" || value?.mode === "simple") {
        return {
          mode: value.mode,
          days: Array.isArray(value.days)
            ? [
                ...new Set<number>(value.days.filter(Number.isSafeInteger)),
              ].slice(-5)
            : [],
          actions: Object.fromEntries(
            Object.entries(value.actions ?? {}).filter(
              (entry): entry is [string, number] => {
                const [day, count] = entry;
                return (
                  Number.isSafeInteger(Number(day)) &&
                  typeof count === "number" &&
                  Number.isSafeInteger(count) &&
                  count > 0
                );
              },
            ),
          ),
          lastTool: ["routines", "collaboration", "terminals"].includes(
            value.lastTool,
          )
            ? value.lastTool
            : undefined,
          explored: value.explored === true,
          quiet: value.quiet === true,
        };
      }
    }
  } catch {
    // Fall through to pre-upgrade evidence even for an unreadable value.
  }
  try {
    if (hasPreviousUse(account)) return { ...empty, mode: "expert" };
  } catch {
    // Blocked storage still permits an in-memory choice.
  }
  return empty;
}

export function activeDay(
  state: Discovery,
  day: number,
  tool?: AdvancedTool,
): Discovery {
  if (state.mode !== "simple" || state.quiet) return state;
  const days =
    state.days.length >= 5 || state.days.includes(day)
      ? state.days
      : [...state.days, day];
  const actions = Object.fromEntries(
    Object.entries(state.actions).filter(
      ([key]) => Number(key) > day - 7 && Number(key) <= day,
    ),
  );
  if (tool) actions[day] = Math.min(3, (actions[day] ?? 0) + 1);
  if (
    !tool &&
    days === state.days &&
    Object.keys(actions).length === Object.keys(state.actions).length
  )
    return state;
  return { ...state, days, actions, lastTool: tool ?? state.lastTool };
}

export function recommendation(state: Discovery, today = localDay()) {
  if (state.mode !== "simple" || state.quiet) return;
  const counts = Object.entries(state.actions).filter(
    ([day]) => Number(day) > today - 7 && Number(day) <= today,
  );
  if (counts.length >= 2 && counts.reduce((sum, [, n]) => sum + n, 0) >= 3)
    return state.lastTool;
}

export function silence(mode: InterfaceMode): Discovery {
  return { mode, explored: true, quiet: true, days: [], actions: {} };
}

export function writeInterfaceMode(account: string, mode: InterfaceMode): void {
  try {
    localStorage.setItem(modeKey(account), JSON.stringify(silence(mode)));
  } catch {
    // Private browsing or blocked storage still keeps the in-memory choice.
  }
}

// Only successful user mutations call this. Operation identities stay in
// memory and are never persisted alongside the calendar counts.
export function completedOperations() {
  const seen = new Set<string>();
  return (id: string) => {
    if (seen.has(id)) return false;
    if (seen.size >= 256) seen.delete(seen.values().next().value!);
    seen.add(id);
    return true;
  };
}
