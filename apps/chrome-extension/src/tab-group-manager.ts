import type { ChromeListeners } from "./chrome-listeners.js";
import type {
  ChromeApi,
  ChromeTab,
  ChromeTabGroup,
  ChromeTabGroupColor,
} from "./chrome-types.js";
import { isDebuggableTab, type OwnedTabSession } from "./owned-tab.js";
import type { TabRegistry } from "./tab-registry.js";

const VALID_GROUP_COLORS: readonly ChromeTabGroupColor[] = [
  "purple",
  "cyan",
  "orange",
  "blue",
  "green",
  "pink",
  "yellow",
  "red",
];
const DEFAULT_GROUP_COLOR: ChromeTabGroupColor = "purple";
const GROUP_TITLE = "LingerX Assistant";
const GROUP_TITLE_ZH = "LingerX \u52a9\u624b";
const DEFAULT_TITLES = new Set(["Linger", GROUP_TITLE, GROUP_TITLE_ZH]);

// The daemon has no Chrome locale. Resolve both generations of its default
// here, including when a different language was used before a browser restart.
export function assistantGroupTitle(): string {
  return /^zh(?:-|$)/iu.test(navigator.language) ? GROUP_TITLE_ZH : GROUP_TITLE;
}

function matchesGroup(
  group: ChromeTabGroup,
  title: string,
  color: ChromeTabGroupColor,
): boolean {
  const name = group.title?.trim() ?? "";
  return (
    (group.color === color || group.color === ORPHAN_COLOR) &&
    (name === title || (DEFAULT_TITLES.has(title) && DEFAULT_TITLES.has(name)))
  );
}

const TAKEOVER_GROUP_COLOR: ChromeTabGroupColor = "yellow";
const TAKEOVER_GROUP_TITLE_SUFFIX = " \u00b7 You";
const ORPHAN_COLOR: ChromeTabGroupColor = "grey";
const STORAGE_KEY = "lingerClientGroupIds";

export interface TabGroupOptions {
  readonly title?: string;
  readonly color?: ChromeTabGroupColor;
}

export interface PreferredTabGroup {
  readonly groupId: number;
  readonly windowId: number;
}

function normalizeGroupOptions(options?: TabGroupOptions): {
  readonly title: string;
  readonly color: ChromeTabGroupColor;
} {
  const requested = options?.color;
  const color =
    requested && VALID_GROUP_COLORS.includes(requested)
      ? requested
      : DEFAULT_GROUP_COLOR;
  const name = options?.title?.trim();
  const title =
    !name || DEFAULT_TITLES.has(name) ? assistantGroupTitle() : name;
  return { title, color };
}

interface SessionGroupConfig {
  readonly title: string;
  readonly color: ChromeTabGroupColor;
  readonly groupIds: Set<number>;
  readonly tabGroups: Map<number, number>;
}

/**
 * Organizes active Agent-controlled tabs into one shared Chrome
 * Tab Group per window while preserving strict per-session tab isolation inside
 * TabRegistry. When no active sessions remain in a group, it dims to grey.
 */
export class TabGroupManager {
  readonly ready: Promise<void>;
  readonly #api: ChromeApi;
  readonly #registry: TabRegistry;
  readonly #sessions = new Map<OwnedTabSession, SessionGroupConfig>();
  readonly #pausedSessions = new Set<OwnedTabSession>();
  readonly #windowGroups = new Map<number, number>();
  readonly #knownGroupIds = new Set<number>();
  #pendingGroupChanges: Promise<unknown> = Promise.resolve();

  constructor(
    api: ChromeApi,
    registry: TabRegistry,
    listeners: ChromeListeners,
  ) {
    this.#api = api;
    this.#registry = registry;
    this.ready = this.#orphanGroupsOfPreviousServiceWorker();
    this.#registry.onTabClaimed = (tab, session) => {
      void this.#moveIntoGroup(tab, session);
    };
    listeners.add(api.tabs.onUpdated, (_tabId, changeInfo, tab) => {
      if (changeInfo.groupId !== undefined) {
        void this.#onTabChangedGroup(tab);
      }
    });
    listeners.add(api.tabGroups.onRemoved, (removed) => {
      this.#forgetGroup(removed.id);
      void this.#recordClientGroups();
    });
  }

  register(session: OwnedTabSession, options?: TabGroupOptions): void {
    const { title, color } = normalizeGroupOptions(options);
    this.#sessions.set(session, {
      title,
      color,
      groupIds: new Set(),
      tabGroups: new Map(),
    });
  }

  async setTakeoverPaused(
    session: OwnedTabSession,
    paused: boolean,
  ): Promise<void> {
    const config = this.#sessions.get(session);
    if (!config) return;
    if (paused) {
      this.#pausedSessions.add(session);
    } else {
      this.#pausedSessions.delete(session);
    }
    await this.#changeGroups(async () => {
      for (const groupId of config.groupIds) {
        await this.#syncGroupAppearanceUnlocked(groupId, config);
      }
    }).catch(() => {});
  }

  knownGroupIds(): ReadonlySet<number> {
    return new Set(this.#knownGroupIds);
  }

  /**
   * Finds an existing Linger tab group in any normal Chrome window so new
   * sessions can reuse the same window, group, and idle Linger tab instead of
   * spawning duplicate groups across sessions or windows.
   */
  async findPreferredGroup(
    options?: TabGroupOptions,
  ): Promise<PreferredTabGroup | undefined> {
    await this.ready;
    await this.#pendingGroupChanges;
    const { title, color } = normalizeGroupOptions(options);
    const knownBeforeQuery = new Set(this.#knownGroupIds);
    const [allGroups, allWindows, lastFocused] = await Promise.all([
      // An unavailable group list does not mean there are no groups.
      retryBounded(() => this.#api.tabGroups.query({})),
      this.#api.windows.getAll().catch(() => []),
      this.#api.windows.getLastFocused().catch(() => undefined),
    ]);
    const liveGroupIds = new Set(allGroups.map((group) => group.id));
    let pruned = false;
    for (const knownId of knownBeforeQuery) {
      if (this.#knownGroupIds.has(knownId) && !liveGroupIds.has(knownId)) {
        this.#forgetGroup(knownId);
        pruned = true;
      }
    }
    if (pruned) {
      await this.#recordClientGroups();
    }
    const normalWindowIds = new Set<number>();
    for (const win of allWindows) {
      if (
        win.id !== undefined &&
        (win.type === undefined || win.type === "normal")
      ) {
        normalWindowIds.add(win.id);
      }
    }
    const candidates = allGroups.filter(
      (group) =>
        normalWindowIds.size === 0 || normalWindowIds.has(group.windowId),
    );
    const lastFocusedId = lastFocused?.id;

    // 1. Prefer a group already known to belong to Linger (purple or dimmed grey).
    const known = candidates.filter((group) =>
      this.#knownGroupIds.has(group.id),
    );
    let match =
      known.find((group) => group.windowId === lastFocusedId) ?? known[0];

    // 2. Fall back to an existing Linger-titled group (purple or dimmed grey)
    // in case Chrome restored a session whose session storage was cleared.
    if (!match) {
      const named = candidates.filter((group) =>
        matchesGroup(group, title, color),
      );
      match =
        named.find((group) => group.windowId === lastFocusedId) ?? named[0];
    }
    if (!match) return undefined;

    this.#windowGroups.set(match.windowId, match.id);
    this.#knownGroupIds.add(match.id);
    return { groupId: match.id, windowId: match.windowId };
  }

  async orphan(
    session: OwnedTabSession,
    releasedTabIds: readonly number[] = [],
  ): Promise<void> {
    const config = this.#sessions.get(session);
    this.#sessions.delete(session);
    this.#pausedSessions.delete(session);
    if (!config) return;

    await this.#changeGroups(async () => {
      for (const groupId of config.groupIds) {
        if (this.#hasActiveSessionInGroup(groupId)) {
          // Another Agent session is still active in this shared Linger group;
          // move only the stopped session's still-unowned tabs that belong to
          // this specific group out so tabs in other windows remain intact.
          const safeCandidates = releasedTabIds.filter(
            (tabId) =>
              this.#registry.ownerOf(tabId) === undefined &&
              !this.#registry.isDisposing(tabId),
          );
          if (safeCandidates.length > 0) {
            const tabsInGroup: number[] = [];
            for (const tabId of safeCandidates) {
              const liveTab = await this.#api.tabs
                .get(tabId)
                .catch(() => undefined);
              if (!liveTab) continue;
              const effectiveGroupId =
                liveTab.groupId !== undefined
                  ? liveTab.groupId
                  : config.tabGroups.get(tabId);
              if (effectiveGroupId === groupId) {
                tabsInGroup.push(tabId);
              }
            }
            if (tabsInGroup.length > 0) {
              for (const tabId of tabsInGroup) {
                this.#registry.forgetManagedTab(tabId);
              }
              await this.#api.tabs.ungroup(tabsInGroup).catch(() => {});
            }
          }
          await this.#syncGroupAppearanceUnlocked(groupId, config);
          continue;
        }
        // Keep the group tracked in #windowGroups / #knownGroupIds while it
        // remains alive as a dimmed grey Linger group so the next session reuses
        // it and lights it back up to purple instead of spawning duplicate groups.
        const stillAlive = await markOrphanUnlocked(
          this.#api,
          groupId,
          config.title,
        );
        if (!stillAlive) {
          this.#forgetGroup(groupId);
        }
      }
    }).catch(() => {});
    await this.#recordClientGroups();
  }

  async ungroup(tabId: number): Promise<void> {
    this.#registry.forgetManagedTab(tabId);
    await this.#changeGroups(() => this.#api.tabs.ungroup(tabId)).catch(
      () => {},
    );
  }

  async #moveIntoGroup(
    tab: ChromeTab,
    session: OwnedTabSession,
  ): Promise<void> {
    await this.ready;
    const config = this.#sessions.get(session);
    const tabId = tab.id;
    if (!config || tabId === undefined || session.closed) return;
    const windowId = tab.windowId ?? 0;

    let assignedGroupId: number | undefined;
    await this.#changeGroups(async () => {
      if (session.closed || !this.#sessions.has(session)) {
        return;
      }
      let existingGroupId = this.#windowGroups.get(windowId);
      if (existingGroupId === undefined) {
        // Retry a failed lookup instead of treating it as an empty window.
        const currentGroups = await this.#api.tabGroups.query({ windowId });
        const found =
          currentGroups.find((group) => this.#knownGroupIds.has(group.id)) ??
          currentGroups.find((group) =>
            matchesGroup(group, config.title, config.color),
          );
        if (found) {
          existingGroupId = found.id;
          this.#windowGroups.set(windowId, found.id);
          this.#knownGroupIds.add(found.id);
        }
      }
      // The tab may have been released while the group lookup was pending.
      if (this.#registry.ownerOf(tabId) !== session || session.closed) return;
      if (existingGroupId !== undefined && tab.groupId === existingGroupId) {
        assignedGroupId = existingGroupId;
        config.groupIds.add(existingGroupId);
        await this.#syncGroupAppearanceUnlocked(existingGroupId, config);
        return;
      }
      if (existingGroupId !== undefined) {
        try {
          assignedGroupId = await this.#api.tabs.group({
            groupId: existingGroupId,
            tabIds: [tabId],
          });
          if (session.closed || !this.#sessions.has(session)) {
            assignedGroupId = undefined;
            await this.#api.tabs.ungroup(tabId).catch(() => {});
            return;
          }
          config.groupIds.add(assignedGroupId);
          config.tabGroups.set(tabId, assignedGroupId);
          await this.#syncGroupAppearanceUnlocked(assignedGroupId, config);
          return;
        } catch (groupError) {
          // Verify whether the group actually disappeared before forgetting it
          // so a transient tab-drag failure retries instead of creating a duplicate.
          const currentGroups = await this.#api.tabGroups.query({ windowId });
          const stillExists = currentGroups.some(
            (group) => group.id === existingGroupId,
          );
          if (stillExists) {
            throw groupError;
          }
          this.#forgetGroup(existingGroupId);
          // A restored window can already have a replacement group.
          if (
            currentGroups.some((group) =>
              matchesGroup(group, config.title, config.color),
            )
          ) {
            throw groupError;
          }
        }
      }
      if (
        session.closed ||
        !this.#sessions.has(session) ||
        this.#registry.ownerOf(tabId) !== session
      ) {
        return;
      }
      const created = await this.#api.tabs.group({ tabIds: [tabId] });
      if (session.closed || !this.#sessions.has(session)) {
        await this.#api.tabs.ungroup(tabId).catch(async () => {
          await this.#api.tabGroups
            .update(created, { color: ORPHAN_COLOR, title: config.title })
            .catch(() => {});
        });
        return;
      }
      assignedGroupId = created;
      this.#windowGroups.set(windowId, created);
      this.#knownGroupIds.add(created);
      config.groupIds.add(created);
      await this.#syncGroupAppearanceUnlocked(created, config);
    }).catch(() => {});

    if (
      assignedGroupId !== undefined &&
      !session.closed &&
      this.#sessions.has(session)
    ) {
      config.groupIds.add(assignedGroupId);
      config.tabGroups.set(tabId, assignedGroupId);
      await this.#recordClientGroups();
    }
  }

  async #onTabChangedGroup(tab: ChromeTab): Promise<void> {
    const tabId = tab.id;
    if (tabId === undefined) return;
    await this.#pendingGroupChanges;
    // Re-read the live tab after queued group mutations settle so we never
    // act on a stale pre-await groupId or URL snapshot.
    const latest = await this.#api.tabs.get(tabId).catch(() => undefined);
    if (!latest) return;
    const groupId = latest.groupId;
    const inActiveLingerGroup =
      groupId !== undefined && this.#hasActiveSessionInGroup(groupId);
    const inAnyLingerGroup =
      groupId !== undefined && this.#knownGroupIds.has(groupId);
    const owner = this.#registry.ownerOf(tabId);
    if (inActiveLingerGroup) {
      if (owner) return;
      if (this.#registry.isReserved(tabId) || !isDebuggableTab(latest)) {
        await this.ungroup(tabId);
        return;
      }
      const sole = this.#soleSessionInGroup(groupId);
      if (sole && !sole.closed && !sole.pausedForTakeover) {
        // User dragged an existing tab into the Linger group; forget any stale
        // extension-managed marker (e.g. if dragged out while idle and back in)
        // and mark it user-created so revoking access detaches/ungroups without closing it.
        this.#registry.forgetManagedTab(tabId);
        const transferred = await this.#registry.transfer(latest, sole, {
          announce: true,
          createdByExtension: false,
        });
        if (!transferred) {
          await this.#ungroupIfUnownedInGroup(tabId, groupId);
        }
      } else if (sole && (sole.closed || sole.pausedForTakeover)) {
        await this.#ungroupIfUnownedInGroup(tabId, groupId);
      }
    } else if (owner && this.#sessions.has(owner)) {
      this.#registry.forgetManagedTab(tabId);
      await this.#registry.release(tabId);
    } else if (!inAnyLingerGroup) {
      this.#registry.forgetManagedTab(tabId);
    }
  }

  async #ungroupIfUnownedInGroup(
    tabId: number,
    expectedGroupId: number,
  ): Promise<void> {
    if (this.#registry.ownerOf(tabId) !== undefined) return;
    await this.#changeGroups(async () => {
      if (this.#registry.ownerOf(tabId) !== undefined) return;
      const current = await this.#api.tabs.get(tabId).catch(() => undefined);
      if (!current) return;
      const stillInGroup =
        current.groupId === expectedGroupId ||
        (current.groupId !== undefined &&
          this.#knownGroupIds.has(current.groupId));
      if (!stillInGroup || this.#registry.ownerOf(tabId) !== undefined) {
        return;
      }
      await this.#api.tabs.ungroup(tabId);
    }).catch(() => {});
  }

  async #syncGroupAppearanceUnlocked(
    groupId: number,
    fallback: SessionGroupConfig,
  ): Promise<void> {
    let anySession = false;
    let allPaused = true;
    let activeConfig: SessionGroupConfig | undefined;
    for (const [session, cfg] of this.#sessions) {
      if (!cfg.groupIds.has(groupId)) continue;
      anySession = true;
      if (!this.#pausedSessions.has(session)) {
        allPaused = false;
        activeConfig ??= cfg;
      }
    }
    if (!anySession) return;
    const base = activeConfig ?? fallback;
    const color = allPaused ? TAKEOVER_GROUP_COLOR : base.color;
    const title = allPaused
      ? `${base.title}${TAKEOVER_GROUP_TITLE_SUFFIX}`
      : base.title;
    await this.#api.tabGroups.update(groupId, { color, title }).catch(() => {});
  }

  #hasActiveSessionInGroup(groupId: number): boolean {
    for (const [session, config] of this.#sessions) {
      if (!session.closed && config.groupIds.has(groupId)) return true;
    }
    return false;
  }

  #soleSessionInGroup(groupId: number): OwnedTabSession | undefined {
    let found: OwnedTabSession | undefined;
    for (const [session, config] of this.#sessions) {
      if (session.closed || !config.groupIds.has(groupId)) continue;
      if (found) return undefined;
      found = session;
    }
    return found;
  }

  #forgetGroup(groupId: number): void {
    this.#knownGroupIds.delete(groupId);
    for (const [winId, id] of this.#windowGroups) {
      if (id === groupId) this.#windowGroups.delete(winId);
    }
    for (const config of this.#sessions.values()) {
      config.groupIds.delete(groupId);
      for (const [tabId, trackedGroupId] of [...config.tabGroups.entries()]) {
        if (trackedGroupId === groupId) {
          config.tabGroups.delete(tabId);
        }
      }
    }
  }

  async #recordClientGroups(): Promise<void> {
    const groupIds = [...this.#knownGroupIds];
    await this.#api.storage.session
      .set({ [STORAGE_KEY]: groupIds })
      .catch(() => {});
  }

  async #orphanGroupsOfPreviousServiceWorker(): Promise<void> {
    const stored: Record<string, unknown> = await this.#api.storage.session
      .get(STORAGE_KEY)
      .catch(() => ({}));
    const rawGroupIds = stored[STORAGE_KEY];
    const groupIds = Array.isArray(rawGroupIds)
      ? rawGroupIds.filter((id): id is number => typeof id === "number")
      : [];
    if (groupIds.length === 0) return;
    const liveGroups = await this.#api.tabGroups.query({}).catch(() => []);
    const liveById = new Map(liveGroups.map((group) => [group.id, group]));
    await Promise.all(
      groupIds.map(async (id) => {
        const live = liveById.get(id);
        if (liveGroups.length > 0 && !live) return;
        const alive = await this.#markOrphan(id, assistantGroupTitle());
        if (!alive) return;
        this.#knownGroupIds.add(id);
        if (live) {
          this.#windowGroups.set(live.windowId, id);
        }
      }),
    );
    await this.#recordClientGroups();
  }

  async #markOrphan(groupId: number, title: string): Promise<boolean> {
    return await this.#changeGroups(() =>
      markOrphanUnlocked(this.#api, groupId, title),
    ).catch(() => false);
  }

  #changeGroups<T>(change: () => Promise<T>): Promise<T> {
    const result = this.#pendingGroupChanges.then(() => retryBounded(change));
    this.#pendingGroupChanges = result.catch(() => {});
    return result;
  }
}

async function markOrphanUnlocked(
  api: ChromeApi,
  groupId: number,
  title: string,
): Promise<boolean> {
  try {
    await retryBounded(() =>
      api.tabGroups.update(groupId, { color: ORPHAN_COLOR, title }),
    );
    return true;
  } catch {
    return false;
  }
}

async function retryBounded<T>(action: () => Promise<T>): Promise<T> {
  for (const delay of [100, 200, 400]) {
    try {
      return await action();
    } catch {
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
  return await action();
}
