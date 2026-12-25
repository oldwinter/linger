import type {
  ResolvedTowerTheme,
  TowerScalePreference,
  TowerThemePreference,
  TowerViewMode,
} from "./types";

export const AGENT_TOWER_VIEW_MODE_KEY = "lingerx.agent-tower.view-mode.v1";
export const AGENT_TOWER_THEME_KEY = "lingerx.agent-tower.theme.v1";
export const AGENT_TOWER_SCALE_KEY = "lingerx.agent-tower.scale.v1";

function safeGet(key: string): string | null {
  try {
    if (typeof localStorage === "undefined") return null;
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function safeSet(key: string, value: string): void {
  try {
    if (typeof localStorage === "undefined") return;
    localStorage.setItem(key, value);
  } catch {
    // Ignore storage quota or private-mode access errors.
  }
}

function safeRemove(key: string): void {
  try {
    if (typeof localStorage === "undefined") return;
    localStorage.removeItem(key);
  } catch {
    // Ignore storage access errors during logout cleanup.
  }
}

export function readAgentTowerViewMode(
  fallback: TowerViewMode = "2d",
): TowerViewMode {
  const stored = safeGet(AGENT_TOWER_VIEW_MODE_KEY);
  if (stored === "3d" || stored === "2d") {
    return stored;
  }
  return fallback;
}

export function writeAgentTowerViewMode(mode: TowerViewMode): void {
  safeSet(AGENT_TOWER_VIEW_MODE_KEY, mode);
}

export function readAgentTowerThemePreference(): TowerThemePreference {
  const stored = safeGet(AGENT_TOWER_THEME_KEY);
  if (
    stored === "auto" ||
    stored === "loft" ||
    stored === "oak" ||
    stored === "midnight"
  ) {
    return stored;
  }
  return "auto";
}

export function writeAgentTowerThemePreference(
  theme: TowerThemePreference,
): void {
  safeSet(AGENT_TOWER_THEME_KEY, theme);
}

export function resolveAgentTowerTheme(
  preference: TowerThemePreference,
  appResolvedTheme: "light" | "dark",
): ResolvedTowerTheme {
  if (preference !== "auto") {
    return preference;
  }
  return appResolvedTheme === "dark" ? "midnight" : "loft";
}

/**
 * Pure canvas background color matching the active architectural theme so the
 * React.Suspense fallback and stage mount never flash bright white before the
 * first 3D frame paints (zero Three.js import).
 */
export function getTowerCanvasBgHex(
  theme: ResolvedTowerTheme,
  nightQuotaWait = false,
): string {
  if (theme === "midnight") return "#111726";
  if (theme === "oak") return nightQuotaWait ? "#2A2724" : "#F3EFE8";
  return nightQuotaWait ? "#25201E" : "#EFE8DC";
}

export function readAgentTowerScalePreference(): TowerScalePreference {
  const stored = safeGet(AGENT_TOWER_SCALE_KEY);
  if (stored === "auto" || stored === "loft" || stored === "tower") {
    return stored;
  }
  return "auto";
}

export function writeAgentTowerScalePreference(
  scale: TowerScalePreference,
): void {
  safeSet(AGENT_TOWER_SCALE_KEY, scale);
}

export function clearAgentTowerPreferences(): void {
  safeRemove(AGENT_TOWER_VIEW_MODE_KEY);
  safeRemove(AGENT_TOWER_THEME_KEY);
  safeRemove(AGENT_TOWER_SCALE_KEY);
}
