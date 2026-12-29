import { nativeTheme } from "electron";

import type { ThemePreference } from "./config.js";

export interface ShellColors {
  readonly canvas: string;
  readonly content: string;
  readonly titleBarSymbol: string;
}

export const LIGHT_SHELL_COLORS: ShellColors = {
  canvas: "#f6f6f6",
  content: "#ffffff",
  titleBarSymbol: "#404040",
};

export const DARK_SHELL_COLORS: ShellColors = {
  canvas: "#07080a",
  content: "#07080a",
  titleBarSymbol: "#f5f5f7",
};

export function shellColors(dark: boolean): ShellColors {
  return dark ? DARK_SHELL_COLORS : LIGHT_SHELL_COLORS;
}

export function currentShellColors(): ShellColors {
  return shellColors(nativeTheme?.shouldUseDarkColors ?? false);
}

const appliedListeners = new Set<(preference: ThemePreference) => void>();

/** Syncs Electron's nativeTheme source so titlebars and shell pages match the SPA. */
export function applyShellTheme(theme: ThemePreference | "black"): void {
  const preference = theme === "black" ? "dark" : theme;
  if (nativeTheme) {
    nativeTheme.themeSource = preference;
  }
  for (const listener of appliedListeners) {
    try {
      listener(preference);
    } catch {
      // Best-effort notification; never block theme application.
    }
  }
}

/**
 * Fires whenever `applyShellTheme` is called, including transitions within the
 * same native dark appearance (such as `dark` <-> `black`) where Electron's
 * `nativeTheme` does not emit an `"updated"` event.
 */
export function onShellThemeApplied(
  listener: (preference: ThemePreference) => void,
): () => void {
  appliedListeners.add(listener);
  return () => {
    appliedListeners.delete(listener);
  };
}

export function currentShellThemeSource(): ThemePreference {
  const source = nativeTheme?.themeSource;
  if (source === "light" || source === "dark" || source === "system") {
    return source;
  }
  return "system";
}

export function onShellThemeChange(
  listener: (colors: ShellColors) => void,
): () => void {
  if (!nativeTheme || typeof nativeTheme.on !== "function") return () => {};
  const handle = (): void => listener(currentShellColors());
  nativeTheme.on("updated", handle);
  return () => {
    if (typeof nativeTheme.off === "function") {
      nativeTheme.off("updated", handle);
    } else if (typeof nativeTheme.removeListener === "function") {
      nativeTheme.removeListener("updated", handle);
    }
  };
}
