import type { AboutPanelOptionsOptions } from "electron";

import { buildDesktopAboutPanelOptions } from "./upstream-attribution.js";

export type AboutPanelOptionsInput = AboutPanelOptionsOptions;

export interface AboutPanelTarget {
  setAboutPanelOptions?: (options: AboutPanelOptionsInput) => void;
}

/**
 * Synchronizes the OS native About panel (notably macOS `About LingerX`) so the
 * displayed version reflects the active 2+1 effective app version rather than
 * remaining frozen at the bundled Electron shell's `Info.plist` version, while
 * preserving LingerX upstream attribution metadata.
 * The underlying shell version stays in the secondary build-version slot.
 */
export function syncAboutPanelVersion(
  target: AboutPanelTarget,
  effectiveAppVersion: string,
  shellVersion: string,
): boolean {
  if (typeof target.setAboutPanelOptions !== "function") return false;
  const trimmedAppVersion = effectiveAppVersion.trim();
  const trimmedShellVersion = shellVersion.trim();
  const applicationVersion = trimmedAppVersion || trimmedShellVersion;
  if (!applicationVersion) return false;
  target.setAboutPanelOptions({
    ...buildDesktopAboutPanelOptions(applicationVersion),
    ...(trimmedShellVersion ? { version: trimmedShellVersion } : {}),
  });
  return true;
}
