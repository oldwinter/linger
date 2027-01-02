import { invokeBridge, subscribeBridge } from "@/app/desktop-shell";

import { getLanguage, storedLanguage, subscribeToLanguage } from "./language";

// The desktop app's side of the language choice
// (`window.lingerDesktop.language`); absent in a browser and in desktop
// builds whose own menus and windows are English only.
interface DesktopLanguage {
  get?(): Promise<string>;
  set(language: string): Promise<void>;
  onChange?(callback: (language: string) => void): () => void;
}

function desktopLanguage(): DesktopLanguage | undefined {
  if (typeof window === "undefined") return undefined;
  try {
    const candidate = (
      window as { lingerDesktop?: { language?: DesktopLanguage } }
    ).lingerDesktop?.language;
    return candidate &&
      typeof candidate === "object" &&
      typeof candidate.set === "function"
      ? candidate
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Tells the desktop app the language the person chose, now and on every
 * switch, so its menus, tray, notifications and own windows follow it.
 * Without a remembered choice nothing is reported, and the app keeps
 * following the system's language. Call after `restoreLanguage`.
 */
export function reportLanguageToDesktop(): () => void {
  const api = desktopLanguage();
  if (!api) return () => {};
  const report = () => {
    // An app that cannot take it keeps its current language.
    void invokeBridge(() => api.set(getLanguage())).catch(() => {});
  };
  if (storedLanguage()) report();
  // Each switch on screen is a choice: Settings › Language here or in
  // another tab.
  return subscribeBridge(() => subscribeToLanguage(report));
}
