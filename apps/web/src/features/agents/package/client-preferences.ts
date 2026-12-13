import {
  getThemePreference,
  setThemePreference,
  type ThemePreference,
} from "@/app/theme";
import {
  readDesktopNotificationPause,
  setDesktopNotificationPause,
} from "@/features/rooms/desktop-notification-pause";
import {
  readDiscovery,
  writeInterfaceMode,
  type InterfaceMode,
} from "@/features/rooms/interface-mode/discovery";
import {
  normalizePrimaryNavPreferences,
  type PrimaryNavPreferences,
} from "@/features/rooms/primary-navigation/primary-nav-registry";
import {
  readPrimaryNavPreferences,
  writePrimaryNavPreferences,
} from "@/features/rooms/primary-navigation/primary-nav-storage";
import {
  readRoomSidebarOrganization,
  writeRoomSidebarOrganization,
} from "@/features/rooms/sidebar-organization/sidebar-organization-storage";
import type { ExportedWorldRadioPreferences } from "@/features/world-radio/types";
import {
  exportWorldRadioPreferences,
  importWorldRadioPreferences,
} from "@/features/world-radio/world-radio-storage";
import { getLanguage, isLanguage, setLanguage } from "@/i18n/language";

export interface ExportedClientPreferences extends Record<string, unknown> {
  schema_version: 1;
  theme: ThemePreference;
  language: string;
  interface_mode?: InterfaceMode;
  primary_nav?: PrimaryNavPreferences;
  sidebar_sort_mode?: "default" | "running-first" | "manual";
  desktop_prevent_sleep?: boolean;
  desktop_notification_pause_until?: string;
  world_radio?: ExportedWorldRadioPreferences;
}

interface DesktopSettingsBridge {
  get?: () => Promise<{ preventSleep?: boolean }>;
  set?: (patch: { preventSleep?: boolean }) => Promise<unknown>;
}

function desktopSettingsBridge(): DesktopSettingsBridge | undefined {
  if (typeof window === "undefined") return undefined;
  return (
    window as {
      lingerDesktop?: { settings?: DesktopSettingsBridge };
    }
  ).lingerDesktop?.settings;
}

/**
 * Collects strictly non-secret browser and desktop UI preferences for inclusion
 * inside `workspace/account_settings.json` (`client_preferences`) during a
 * full-machine migration export. Never reads auth tokens, session IDs, or
 * composer drafts.
 */
export async function collectClientPreferences(options: {
  accountId?: string;
}): Promise<ExportedClientPreferences> {
  const { accountId } = options;
  const collected: ExportedClientPreferences = {
    schema_version: 1,
    theme: getThemePreference(),
    language: getLanguage(),
  };

  if (accountId) {
    collected.interface_mode = readDiscovery(accountId).mode;
    collected.primary_nav = readPrimaryNavPreferences(accountId);
    const sidebar = readRoomSidebarOrganization(accountId);
    if (sidebar.sortMode !== "default") {
      collected.sidebar_sort_mode = sidebar.sortMode;
    }
    const pauseUntil = readDesktopNotificationPause(accountId);
    if (pauseUntil) {
      collected.desktop_notification_pause_until = pauseUntil;
    }
    const worldRadio = exportWorldRadioPreferences(accountId);
    if (worldRadio) {
      collected.world_radio = worldRadio;
    }
  }

  const desktopSettings = desktopSettingsBridge();
  if (typeof desktopSettings?.get === "function") {
    try {
      const current = await desktopSettings.get();
      if (typeof current?.preventSleep === "boolean") {
        collected.desktop_prevent_sleep = current.preventSleep;
      }
    } catch {
      // Desktop settings lookup is optional; ignore bridge errors on export.
    }
  }

  return collected;
}

export type RestoredClientPreferenceKey =
  | "theme"
  | "language"
  | "interface_mode"
  | "primary_nav"
  | "sidebar_sort_mode"
  | "desktop_prevent_sleep"
  | "desktop_notification_pause"
  | "world_radio";

export const CLIENT_PREFERENCE_DISPLAY_LABELS: Readonly<
  Record<RestoredClientPreferenceKey, string>
> = {
  theme: "Theme",
  language: "Language",
  interface_mode: "Interface mode",
  primary_nav: "Navigation",
  sidebar_sort_mode: "Sidebar order",
  desktop_prevent_sleep: "Prevent sleep",
  desktop_notification_pause: "Notification pause",
  world_radio: "World Radio favorites & atlas",
};

/**
 * Safely applies non-secret UI preferences returned in
 * `workspace_import.client_preferences`. Unknown fields and invalid values are
 * ignored, and session credentials are never touched.
 */
export async function applyImportedClientPreferences(
  raw: Record<string, unknown> | undefined,
  options: {
    accountId?: string;
    chooseInterfaceMode?: (mode: InterfaceMode) => void;
  },
): Promise<RestoredClientPreferenceKey[]> {
  if (!raw || typeof raw !== "object") return [];
  const applied: RestoredClientPreferenceKey[] = [];

  if (
    raw.theme === "system" ||
    raw.theme === "light" ||
    raw.theme === "dark" ||
    raw.theme === "black"
  ) {
    setThemePreference(raw.theme);
    applied.push("theme");
  }

  if (typeof raw.language === "string" && isLanguage(raw.language)) {
    try {
      await setLanguage(raw.language);
      applied.push("language");
    } catch {
      // Keep current locale if catalog chunk cannot load.
    }
  }

  if (raw.interface_mode === "simple" || raw.interface_mode === "expert") {
    if (options.chooseInterfaceMode) {
      options.chooseInterfaceMode(raw.interface_mode);
    }
    if (options.accountId) {
      writeInterfaceMode(options.accountId, raw.interface_mode);
    }
    applied.push("interface_mode");
  }

  if (raw.primary_nav && typeof raw.primary_nav === "object") {
    writePrimaryNavPreferences(
      options.accountId,
      normalizePrimaryNavPreferences(raw.primary_nav),
    );
    applied.push("primary_nav");
  }

  if (
    options.accountId &&
    (raw.sidebar_sort_mode === "default" ||
      raw.sidebar_sort_mode === "running-first" ||
      raw.sidebar_sort_mode === "manual")
  ) {
    const current = readRoomSidebarOrganization(options.accountId);
    writeRoomSidebarOrganization(options.accountId, {
      ...current,
      sortMode: raw.sidebar_sort_mode,
    });
    applied.push("sidebar_sort_mode");
  }

  if (
    options.accountId &&
    typeof raw.desktop_notification_pause_until === "string"
  ) {
    const parsedMs = Date.parse(raw.desktop_notification_pause_until);
    if (Number.isFinite(parsedMs) && parsedMs > Date.now()) {
      setDesktopNotificationPause(options.accountId, new Date(parsedMs));
      applied.push("desktop_notification_pause");
    }
  }

  if (typeof raw.desktop_prevent_sleep === "boolean") {
    const desktopSettings = desktopSettingsBridge();
    if (typeof desktopSettings?.set === "function") {
      try {
        await desktopSettings.set({ preventSleep: raw.desktop_prevent_sleep });
        applied.push("desktop_prevent_sleep");
      } catch {
        // Optional Desktop bridge call.
      }
    }
  }

  const worldRadioPayload =
    raw.world_radio && typeof raw.world_radio === "object"
      ? raw.world_radio
      : raw.client_preferences &&
          typeof raw.client_preferences === "object" &&
          !Array.isArray(raw.client_preferences) &&
          "world_radio" in raw.client_preferences
        ? raw
        : undefined;
  if (worldRadioPayload) {
    if (importWorldRadioPreferences(options.accountId, worldRadioPayload)) {
      applied.push("world_radio");
    }
  }

  return applied;
}
