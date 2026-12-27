import {
  ACCOUNT_PREFERENCE_KEY_PREFIXES,
  notifyPreferenceChange,
  subscribePreferenceChange,
} from "@/lib/local-preference-keys";
import { createPreferenceStorage } from "@/lib/preference-storage";

export const HTML_ARTIFACT_VIEWPORT_PREFIX =
  ACCOUNT_PREFERENCE_KEY_PREFIXES.htmlArtifactViewport;

export const MAX_HTML_VIEWPORT_ENTRIES = 100;

export const HTML_VIEWPORT_PRESETS = [
  "auto",
  "desktop",
  "tablet",
  "mobile",
] as const;

export type HtmlViewportPreset = (typeof HTML_VIEWPORT_PRESETS)[number];

export type FixedHtmlViewportPreset = Exclude<HtmlViewportPreset, "auto">;

export const HTML_VIEWPORT_WIDTHS: Readonly<
  Record<FixedHtmlViewportPreset, number>
> = {
  desktop: 1280,
  tablet: 768,
  mobile: 390,
};

const HTML_VIEWPORT_PREFERENCES_CHANGED =
  "lingerx:html-artifact-viewport-changed";

const DEFAULT_ACCOUNT_SCOPE = "default";

const storage = createPreferenceStorage(() => window.localStorage);

interface StoredViewportEnvelope {
  readonly v: 1;
  readonly entries: readonly (readonly [string, FixedHtmlViewportPreset])[];
}

interface ParsedViewportStore {
  readonly order: string[];
  readonly table: Record<string, FixedHtmlViewportPreset>;
}

function isFixedPreset(value: unknown): value is FixedHtmlViewportPreset {
  return value === "desktop" || value === "tablet" || value === "mobile";
}

function normalizeScope(accountId: string | undefined): string {
  const trimmed = accountId?.trim();
  return trimmed ? trimmed : DEFAULT_ACCOUNT_SCOPE;
}

function accountStorageKey(accountId: string | undefined): string {
  return `${HTML_ARTIFACT_VIEWPORT_PREFIX}${normalizeScope(accountId)}`;
}

function createEmptyStore(): ParsedViewportStore {
  return {
    order: [],
    table: Object.create(null) as Record<string, FixedHtmlViewportPreset>,
  };
}

function parseStoredLru(raw: string | null): ParsedViewportStore {
  const store = createEmptyStore();
  if (!raw) return store;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return store;
    }
    const candidate = parsed as Partial<StoredViewportEnvelope>;
    if (candidate.v !== 1 || !Array.isArray(candidate.entries)) {
      return store;
    }
    for (const item of candidate.entries) {
      if (!Array.isArray(item) || item.length !== 2) continue;
      const [rawDocId, rawPreset] = item as [unknown, unknown];
      if (typeof rawDocId !== "string" || !isFixedPreset(rawPreset)) continue;
      const docId = rawDocId.trim();
      if (!docId) continue;
      if (store.table[docId] !== undefined) {
        const existingIndex = store.order.indexOf(docId);
        if (existingIndex !== -1) store.order.splice(existingIndex, 1);
      }
      store.table[docId] = rawPreset;
      store.order.push(docId);
    }
    while (store.order.length > MAX_HTML_VIEWPORT_ENTRIES) {
      const oldest = store.order.shift();
      if (oldest !== undefined) {
        delete store.table[oldest];
      }
    }
  } catch {
    return createEmptyStore();
  }
  return store;
}

function serializeStore(store: ParsedViewportStore): string | null {
  if (store.order.length === 0) return null;
  const entries: (readonly [string, FixedHtmlViewportPreset])[] = [];
  for (const docId of store.order) {
    const preset = store.table[docId];
    if (preset !== undefined) {
      entries.push([docId, preset]);
    }
  }
  if (entries.length === 0) return null;
  const envelope: StoredViewportEnvelope = {
    v: 1,
    entries,
  };
  return JSON.stringify(envelope);
}

/**
 * Reads the remembered HTML preview viewport preset for one `(accountId, documentId)`.
 * Defaults to `"auto"` and never mutates storage on read.
 */
export function readHtmlViewportPreset(
  accountId: string | undefined,
  documentId: string | undefined,
): HtmlViewportPreset {
  const docId = documentId?.trim();
  if (!docId) return "auto";
  const store = parseStoredLru(storage.read(accountStorageKey(accountId)));
  return store.table[docId] ?? "auto";
}

/**
 * Persists a viewport preset for `(accountId, documentId)` inside a bounded
 * 100-entry LRU map per account. Writing `"auto"` removes the entry and prunes
 * the key if no entries remain.
 */
export function writeHtmlViewportPreset(
  accountId: string | undefined,
  documentId: string | undefined,
  preset: HtmlViewportPreset,
): void {
  const docId = documentId?.trim();
  if (!docId) return;
  if (preset !== "auto" && !isFixedPreset(preset)) return;

  const key = accountStorageKey(accountId);
  const store = parseStoredLru(storage.read(key));
  const existingIndex = store.order.indexOf(docId);
  if (existingIndex !== -1) {
    store.order.splice(existingIndex, 1);
  }

  if (preset === "auto") {
    delete store.table[docId];
  } else {
    store.table[docId] = preset;
    store.order.push(docId);
    while (store.order.length > MAX_HTML_VIEWPORT_ENTRIES) {
      const oldest = store.order.shift();
      if (oldest !== undefined) {
        delete store.table[oldest];
      }
    }
  }

  storage.write(key, serializeStore(store));
  notifyPreferenceChange(HTML_VIEWPORT_PREFERENCES_CHANGED);
}

export function hasHtmlViewportPreferences(): boolean {
  return storage.hasAny(HTML_ARTIFACT_VIEWPORT_PREFIX);
}

export function clearHtmlViewportPreferences(): void {
  storage.clear(HTML_ARTIFACT_VIEWPORT_PREFIX);
  notifyPreferenceChange(HTML_VIEWPORT_PREFERENCES_CHANGED);
}

export function subscribeHtmlViewportPreferences(
  listener: () => void,
): () => void {
  return subscribePreferenceChange(HTML_VIEWPORT_PREFERENCES_CHANGED, listener);
}
