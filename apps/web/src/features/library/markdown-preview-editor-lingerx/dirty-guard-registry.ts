import { createContext, useContext, useSyncExternalStore } from "react";

export interface MarkdownDirtyGuardRegistration {
  readonly id: string;
  readonly documentId?: string;
  readonly tabId?: string;
  readonly isDirty: () => boolean;
  readonly requestLeave: (proceed: () => void, cancel?: () => void) => void;
}

const PanelTabGuardContext = createContext<string | undefined>(undefined);

/**
 * Provides the enclosing sidebar panel tab ID to any mounted Markdown preview
 * editor inside that tab (whether opened via ArtifactPreviewSurface or
 * UnifiedDocumentSidebar -> DocumentVersionPreview).
 */
export const PanelTabGuardProvider = PanelTabGuardContext.Provider;

export function usePanelTabGuardId(): string | undefined {
  return useContext(PanelTabGuardContext);
}

interface RegistryEntry {
  readonly id: string;
  readonly documentId?: string;
  readonly tabId?: string;
  isDirty: boolean;
  readonly guard: MarkdownDirtyGuardRegistration;
}

const entries = new Map<string, RegistryEntry>();
const listeners = new Set<() => void>();
const tabActivators = new Set<(tabId: string) => void>();

let dirtyTabIdsSnapshot: ReadonlySet<string> = new Set();
let dirtyDocumentIdsSnapshot: ReadonlySet<string> = new Set();
let hasAnyDirtySnapshot = false;
let routerBlockerLeaderId: string | null = null;

function setsEqual(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false;
  for (const item of a) {
    if (!b.has(item)) return false;
  }
  return true;
}

function rebuildSnapshots() {
  const nextDirtyTabs = new Set<string>();
  const nextDirtyDocs = new Set<string>();
  let anyDirty = false;
  let firstId: string | null = null;

  for (const entry of entries.values()) {
    if (firstId === null) firstId = entry.id;
    if (entry.isDirty) {
      anyDirty = true;
      if (entry.tabId) nextDirtyTabs.add(entry.tabId);
      if (entry.documentId) nextDirtyDocs.add(entry.documentId);
    }
  }

  if (!setsEqual(nextDirtyTabs, dirtyTabIdsSnapshot)) {
    dirtyTabIdsSnapshot = nextDirtyTabs;
  }
  if (!setsEqual(nextDirtyDocs, dirtyDocumentIdsSnapshot)) {
    dirtyDocumentIdsSnapshot = nextDirtyDocs;
  }
  hasAnyDirtySnapshot = anyDirty;
  routerBlockerLeaderId = firstId;
}

function emitChange() {
  rebuildSnapshots();
  for (const listener of listeners) {
    listener();
  }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function activateTab(tabId: string) {
  for (const activator of tabActivators) {
    activator(tabId);
  }
}

export const markdownDirtyGuardRegistry = {
  register(registration: MarkdownDirtyGuardRegistration): () => void {
    entries.set(registration.id, {
      id: registration.id,
      documentId: registration.documentId,
      tabId: registration.tabId,
      isDirty: registration.isDirty(),
      guard: registration,
    });
    emitChange();
    return () => {
      if (entries.delete(registration.id)) {
        emitChange();
      }
    };
  },

  setDirty(id: string, isDirty: boolean): void {
    const existing = entries.get(id);
    if (!existing || existing.isDirty === isDirty) return;
    existing.isDirty = isDirty;
    emitChange();
  },

  registerTabActivator(activator: (tabId: string) => void): () => void {
    tabActivators.add(activator);
    return () => {
      tabActivators.delete(activator);
    };
  },

  getDirtyTabIds(): ReadonlySet<string> {
    return dirtyTabIdsSnapshot;
  },

  getDirtyDocumentIds(): ReadonlySet<string> {
    return dirtyDocumentIdsSnapshot;
  },

  isTabDirty(tabId: string): boolean {
    return dirtyTabIdsSnapshot.has(tabId);
  },

  hasDirtyDocument(documentId: string): boolean {
    return dirtyDocumentIdsSnapshot.has(documentId);
  },

  hasAnyDirty(): boolean {
    return hasAnyDirtySnapshot;
  },

  getRouterBlockerLeaderId(): string | null {
    return routerBlockerLeaderId;
  },

  getDirtyGuards(filterTabIds?: ReadonlySet<string>): RegistryEntry[] {
    const dirty: RegistryEntry[] = [];
    for (const entry of entries.values()) {
      if (!entry.isDirty && !entry.guard.isDirty()) continue;
      if (filterTabIds && (!entry.tabId || !filterTabIds.has(entry.tabId))) {
        continue;
      }
      dirty.push(entry);
    }
    return dirty;
  },

  /**
   * Walks all matching dirty guards sequentially. Activates each dirty sidebar
   * tab before prompting so the user sees the document they are deciding on.
   * Calls `onAllCleared` only once every dirty guard is saved or discarded;
   * calls `onCancelled` immediately if the user chooses Continue editing.
   */
  requestLeaveForGuards(
    targets: readonly RegistryEntry[],
    onAllCleared: () => void,
    onCancelled?: () => void,
  ): void {
    const queue = [...targets];

    const step = () => {
      while (queue.length > 0) {
        const next = queue.shift()!;
        const live = entries.get(next.id);
        if (!live || (!live.isDirty && !live.guard.isDirty())) {
          continue;
        }
        if (live.tabId) {
          activateTab(live.tabId);
        }
        live.guard.requestLeave(
          () => {
            step();
          },
          () => {
            onCancelled?.();
          },
        );
        return;
      }
      onAllCleared();
    };

    step();
  },

  requestLeaveForTabs(
    tabIds: readonly string[],
    onAllCleared: () => void,
    onCancelled?: () => void,
  ): void {
    const tabSet = new Set(tabIds);
    const dirtyGuards = this.getDirtyGuards(tabSet);
    if (dirtyGuards.length === 0) {
      onAllCleared();
      return;
    }
    this.requestLeaveForGuards(dirtyGuards, onAllCleared, onCancelled);
  },

  requestLeaveAll(onAllCleared: () => void, onCancelled?: () => void): void {
    const dirtyGuards = this.getDirtyGuards();
    if (dirtyGuards.length === 0) {
      onAllCleared();
      return;
    }
    this.requestLeaveForGuards(dirtyGuards, onAllCleared, onCancelled);
  },
};

export function useDirtySidebarTabIds(): ReadonlySet<string> {
  return useSyncExternalStore(
    subscribe,
    () => markdownDirtyGuardRegistry.getDirtyTabIds(),
    () => markdownDirtyGuardRegistry.getDirtyTabIds(),
  );
}

export function useDirtyDocumentIds(): ReadonlySet<string> {
  return useSyncExternalStore(
    subscribe,
    () => markdownDirtyGuardRegistry.getDirtyDocumentIds(),
    () => markdownDirtyGuardRegistry.getDirtyDocumentIds(),
  );
}

export function useIsRouterBlockerLeader(instanceId: string): boolean {
  return useSyncExternalStore(
    subscribe,
    () => markdownDirtyGuardRegistry.getRouterBlockerLeaderId() === instanceId,
    () => false,
  );
}

export function useHasAnyDirtyMarkdownEditor(): boolean {
  return useSyncExternalStore(
    subscribe,
    () => markdownDirtyGuardRegistry.hasAnyDirty(),
    () => false,
  );
}
