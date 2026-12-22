import { createContext, useContext, useSyncExternalStore } from "react";

export interface MarkdownDirtyGuardRegistration {
  readonly id: string;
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
  readonly tabId?: string;
  isDirty: boolean;
  readonly guard: MarkdownDirtyGuardRegistration;
}

const entries = new Map<string, RegistryEntry>();
const listeners = new Set<() => void>();
const tabActivators = new Set<(tabId: string) => void>();

let dirtyTabIdsSnapshot: ReadonlySet<string> = new Set();
let hasAnyDirtySnapshot = false;
let routerBlockerLeaderId: string | null = null;
let allowNextNavigationFlag = false;

function rebuildSnapshots() {
  const nextDirtyTabs = new Set<string>();
  let anyDirty = false;
  let firstId: string | null = null;

  for (const entry of entries.values()) {
    if (firstId === null) firstId = entry.id;
    if (entry.isDirty) {
      anyDirty = true;
      if (entry.tabId) nextDirtyTabs.add(entry.tabId);
    }
  }

  let tabsChanged = nextDirtyTabs.size !== dirtyTabIdsSnapshot.size;
  if (!tabsChanged) {
    for (const id of nextDirtyTabs) {
      if (!dirtyTabIdsSnapshot.has(id)) {
        tabsChanged = true;
        break;
      }
    }
  }
  if (tabsChanged) {
    dirtyTabIdsSnapshot = nextDirtyTabs;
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

  hasAnyDirty(): boolean {
    return hasAnyDirtySnapshot;
  },

  getRouterBlockerLeaderId(): string | null {
    return routerBlockerLeaderId;
  },

  allowNextNavigation(): void {
    allowNextNavigationFlag = true;
  },

  consumeAllowedNavigation(): boolean {
    if (!allowNextNavigationFlag) return false;
    allowNextNavigationFlag = false;
    return true;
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
