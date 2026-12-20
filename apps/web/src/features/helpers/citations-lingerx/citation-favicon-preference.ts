import { useSyncExternalStore } from "react";

import {
  notifyPreferenceChange,
  subscribePreferenceChange,
} from "@/lib/local-preference-keys";

export const DEFAULT_CITATION_FAVICON_AUTO_LOAD = true;

export const CITATION_FAVICON_AUTO_LOAD_STORAGE_KEY =
  "linger.citation-favicons.auto-load.v1";

const CITATION_FAVICON_AUTO_LOAD_CHANGE_EVENT =
  "linger:citation-favicon-auto-load-changed";

let fallbackAutoLoad = DEFAULT_CITATION_FAVICON_AUTO_LOAD;

export function readCitationFaviconAutoLoad(): boolean {
  try {
    const raw = window.localStorage.getItem(
      CITATION_FAVICON_AUTO_LOAD_STORAGE_KEY,
    );
    if (raw === "false") return false;
    if (raw === "true") return true;
    return DEFAULT_CITATION_FAVICON_AUTO_LOAD;
  } catch {
    return fallbackAutoLoad;
  }
}

export function writeCitationFaviconAutoLoad(enabled: boolean): void {
  fallbackAutoLoad = enabled;
  try {
    if (enabled === DEFAULT_CITATION_FAVICON_AUTO_LOAD) {
      window.localStorage.removeItem(CITATION_FAVICON_AUTO_LOAD_STORAGE_KEY);
    } else {
      window.localStorage.setItem(
        CITATION_FAVICON_AUTO_LOAD_STORAGE_KEY,
        "false",
      );
    }
  } catch {
    // Keep operating cleanly when browser storage is unavailable.
  }
  notifyPreferenceChange(CITATION_FAVICON_AUTO_LOAD_CHANGE_EVENT);
}

export function subscribeCitationFaviconAutoLoad(
  listener: () => void,
): () => void {
  return subscribePreferenceChange(
    CITATION_FAVICON_AUTO_LOAD_CHANGE_EVENT,
    listener,
  );
}

export function useCitationFaviconAutoLoad(): boolean {
  return useSyncExternalStore(
    subscribeCitationFaviconAutoLoad,
    readCitationFaviconAutoLoad,
    () => DEFAULT_CITATION_FAVICON_AUTO_LOAD,
  );
}
