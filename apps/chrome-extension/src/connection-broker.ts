import { validateLoopbackRelayUrl } from "./cdp-policy.js";
import { type RelayChannel, WebSocketChannel } from "./channel.js";
import type { ChromeListeners } from "./chrome-listeners.js";
import type { ChromeApi, ChromeTab } from "./chrome-types.js";
import { ClientSession, type ClientSessionOptions } from "./client-session.js";
import {
  DEFAULT_TAKEOVER_DURATION_SEC,
  KEEPALIVE_INTERVAL_MS,
  MAX_TAKEOVER_DURATION_SEC,
  MAX_TAKEOVER_EXTEND_STEP_SEC,
  MIN_TAKEOVER_DURATION_SEC,
  TAKEOVER_EXTEND_STEP_SEC,
  TAKEOVER_TICK_INTERVAL_MS,
} from "./constants.js";
import {
  isDebuggableTab,
  type OwnedTab,
  showGlobalBadge,
  showGlobalTakeoverBadge,
  type TakeoverBadgePhase,
} from "./owned-tab.js";
import type {
  PreferredTabGroup,
  TabGroupManager,
} from "./tab-group-manager.js";
import type { TabRegistry } from "./tab-registry.js";

export interface HumanTakeoverSummary {
  readonly phase: TakeoverBadgePhase;
  readonly startedAt: string;
  readonly expiresAt: string;
  readonly remainingSec: number;
  readonly durationSec: number;
  readonly autoResume: boolean;
  readonly detachedTabCount: number;
  readonly lastError?: string;
}

export interface StartTakeoverOptions {
  readonly expectedGrantId?: string;
  readonly durationSec?: number;
  readonly autoResume?: boolean;
  readonly focusTab?: boolean;
}

export interface ExtendTakeoverOptions {
  readonly expectedGrantId?: string;
  readonly addSec?: number;
}

export interface ResumeTakeoverResult {
  readonly resumed: boolean;
  readonly reattachedTabIds: readonly number[];
  readonly readyTabIds: readonly number[];
  readonly releasedRestrictedTabIds: readonly number[];
  readonly failedTabIds: readonly number[];
  readonly error?: string;
  readonly takeover?: HumanTakeoverSummary;
}

export interface ActiveSessionSummary {
  readonly id: string;
  readonly grantId: string;
  readonly clientName: string;
  readonly tabIds: readonly number[];
  readonly takeover?: HumanTakeoverSummary;
}

interface SessionTakeoverState {
  phase: TakeoverBadgePhase;
  readonly startedAtMs: number;
  expiresAtMs: number;
  durationSec: number;
  autoResume: boolean;
  detachedTabCount: number;
  lastError?: string;
  autoResumeTriggered: boolean;
}

function normalizeTakeoverDurationSec(raw: number | undefined): number {
  if (raw === undefined) return DEFAULT_TAKEOVER_DURATION_SEC;
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    throw new Error("Takeover duration must be a finite number of seconds");
  }
  const rounded = Math.round(raw);
  return Math.max(
    MIN_TAKEOVER_DURATION_SEC,
    Math.min(MAX_TAKEOVER_DURATION_SEC, rounded),
  );
}

function normalizeExtendStepSec(raw: number | undefined): number {
  if (raw === undefined) return TAKEOVER_EXTEND_STEP_SEC;
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    throw new Error("Takeover extension must be a finite number of seconds");
  }
  const rounded = Math.round(raw);
  return Math.max(
    MIN_TAKEOVER_DURATION_SEC,
    Math.min(MAX_TAKEOVER_EXTEND_STEP_SEC, rounded),
  );
}

export type ChannelOpener = (relayUrl: string) => Promise<RelayChannel>;

interface PendingConnection {
  readonly grantId: string;
  cancelled: boolean;
  channel?: RelayChannel;
}

function createSessionId(counter: number): string {
  if (
    typeof crypto !== "undefined" &&
    typeof crypto.randomUUID === "function"
  ) {
    return `sess-${crypto.randomUUID()}`;
  }
  return `sess-${String(Date.now())}-${String(counter)}`;
}

/**
 * Coordinates all active Playwright relay connections inside the extension.
 * Supports direct background relay attachment (zero tab flash, zero focus
 * steal) as well as connect.html cold-start fallback.
 */
export class ConnectionBroker {
  readonly #api: ChromeApi;
  readonly #registry: TabRegistry;
  readonly #groups: TabGroupManager;
  readonly #listeners: ChromeListeners;
  readonly #openChannel: ChannelOpener;
  readonly #sessions = new Map<string, ClientSession>();
  readonly #takeovers = new Map<string, SessionTakeoverState>();
  readonly #takeoverLocks = new Map<string, Promise<void>>();
  readonly #pending = new Set<PendingConnection>();
  readonly #revokedSessions = new Set<ClientSession>();
  readonly #claimingTabIds = new Set<number>();
  #lastSessionCounter = 0;
  #keepaliveTimer: ReturnType<typeof setInterval> | undefined;
  #takeoverTicker: ReturnType<typeof setInterval> | undefined;

  constructor(
    api: ChromeApi,
    registry: TabRegistry,
    groups: TabGroupManager,
    listeners: ChromeListeners,
    openChannel: ChannelOpener = (url) => WebSocketChannel.open(url),
  ) {
    this.#api = api;
    this.#registry = registry;
    this.#groups = groups;
    this.#listeners = listeners;
    this.#openChannel = openChannel;
  }

  /**
   * Attaches directly to a Playwright relay in the background without opening
   * connect.html or focusing Chrome. Creates one isolated background tab in
   * the Agent's Tab Group.
   */
  async connectDirect(
    relayUrl: string,
    options: ClientSessionOptions,
  ): Promise<string> {
    const urlError = validateLoopbackRelayUrl(relayUrl);
    if (urlError) {
      throw new Error(urlError);
    }
    const pending: PendingConnection = {
      grantId: options.grantId,
      cancelled: false,
    };
    this.#pending.add(pending);
    try {
      const channel = await this.#openChannel(relayUrl);
      pending.channel = channel;
      if (pending.cancelled) {
        channel.close("Grant revoked");
        throw new Error("Grant was revoked during connection");
      }
      return await this.#attachSession(
        channel,
        options,
        async () => {
          await Promise.all([this.#registry.ready, this.#groups.ready]);
          const preferredGroup = await this.#groups.findPreferredGroup(
            options.tabGroup,
          );
          await this.#registry.reconcileManagedTabs(
            this.#groups.knownGroupIds(),
          );
          if (preferredGroup !== undefined) {
            const reusable = await this.#claimReusableIdleTab(
              preferredGroup,
              options.grantId,
            );
            if (reusable !== undefined) {
              return { tab: reusable, newlyCreated: false };
            }
          }
          const targetWindow =
            preferredGroup?.windowId ?? (await this.#findBackgroundWindowId());
          if (targetWindow !== undefined) {
            const tab = await this.#api.tabs.create({
              url: "about:blank",
              active: !options.background,
              windowId: targetWindow,
            });
            return { tab, newlyCreated: true };
          }
          if (typeof this.#api.windows.create === "function") {
            const createdWin = await this.#api.windows.create({
              url: "about:blank",
              focused: !options.background,
              type: "normal",
            });
            const initialTab = createdWin.tabs?.[0];
            if (initialTab?.id !== undefined) {
              return { tab: initialTab, newlyCreated: true };
            }
            if (createdWin.id !== undefined) {
              const tab = await this.#api.tabs.create({
                url: "about:blank",
                active: !options.background,
                windowId: createdWin.id,
              });
              return { tab, newlyCreated: true };
            }
          }
          const tab = await this.#api.tabs.create({
            url: "about:blank",
            active: !options.background,
          });
          return { tab, newlyCreated: true };
        },
        true,
      );
    } finally {
      this.#pending.delete(pending);
    }
  }

  /**
   * Cold-start fallback invoked by connect.html when Chrome was not running a
   * persistent Native Messaging subscription. Reuses the connect tab as the
   * initial blank tab inside the Agent's Tab Group.
   */
  async connectFromTab(
    connectTabId: number,
    relayUrl: string,
    options: ClientSessionOptions,
  ): Promise<string> {
    const urlError = validateLoopbackRelayUrl(relayUrl);
    if (urlError) {
      throw new Error(urlError);
    }
    if (this.#registry.isReserved(connectTabId)) {
      throw new Error("This tab already has a connection in progress");
    }
    const pending: PendingConnection = {
      grantId: options.grantId,
      cancelled: false,
    };
    this.#pending.add(pending);
    await this.#registry.reserve(connectTabId);
    try {
      await this.#groups.ungroup(connectTabId);
      const channel = await this.#openChannel(relayUrl);
      pending.channel = channel;
      if (pending.cancelled) {
        channel.close("Grant revoked");
        throw new Error("Grant was revoked during connection");
      }
      return await this.#attachSession(
        channel,
        options,
        async (signal) => {
          const updated = await this.#api.tabs.update(connectTabId, {
            url: "about:blank",
            ...(options.background ? {} : { active: true }),
          });
          const tab = await this.#waitForDebuggableTab(
            connectTabId,
            updated,
            5_000,
            signal,
          );
          return { tab, newlyCreated: true };
        },
        true,
        connectTabId,
      );
    } finally {
      this.#registry.unreserve(connectTabId);
      this.#pending.delete(pending);
    }
  }

  disconnectSession(
    sessionId: string,
    reason = "User disconnected",
    expectedGrantId?: string,
  ): boolean {
    const session = this.#sessions.get(sessionId);
    if (!session) return false;
    if (
      expectedGrantId !== undefined &&
      session.options.grantId !== expectedGrantId
    ) {
      return false;
    }
    session.close(reason);
    return true;
  }

  disconnectGrant(grantId: string, reason = "Grant revoked"): number {
    this.#registry.forgetManagedTabsForGrant(grantId);
    let closed = 0;
    for (const pending of this.#pending) {
      if (pending.grantId === grantId) {
        pending.cancelled = true;
        pending.channel?.close(reason);
      }
    }
    for (const session of [...this.#sessions.values()]) {
      if (session.options.grantId === grantId) {
        this.#revokedSessions.add(session);
        session.close(reason);
        closed += 1;
      }
    }
    return closed;
  }

  disconnectAll(reason = "Disconnected"): void {
    for (const pending of this.#pending) {
      pending.cancelled = true;
      pending.channel?.close(reason);
    }
    for (const session of [...this.#sessions.values()]) {
      session.close(reason);
    }
  }

  status(): ActiveSessionSummary[] {
    const now = Date.now();
    return [...this.#sessions.entries()].map(([id, session]) => {
      const takeover = this.#takeovers.get(id);
      return {
        id,
        grantId: session.options.grantId,
        clientName: session.options.clientName,
        tabIds: this.#registry.tabIdsOf(session),
        ...(takeover
          ? { takeover: this.#summarizeTakeover(takeover, now) }
          : {}),
      };
    });
  }

  /**
   * Starts (or refreshes) temporary human takeover on an active session:
   * blocks all inbound/outbound CDP immediately, removes in-page overlay,
   * physically detaches `chrome.debugger` from every owned tab, turns the Tab
   * Group warm yellow, displays a toolbar countdown badge, and optionally
   * focuses the first controlled tab so the user can enter credentials or OTP.
   */
  async startHumanTakeover(
    sessionId: string,
    options: StartTakeoverOptions = {},
  ): Promise<HumanTakeoverSummary> {
    const durationSec = normalizeTakeoverDurationSec(options.durationSec);
    return await this.#withTakeoverLock(sessionId, async () => {
      const session = this.#requireSession(sessionId, options.expectedGrantId);
      const now = Date.now();
      const existing = this.#takeovers.get(sessionId);
      const autoResume = options.autoResume ?? existing?.autoResume ?? false;

      // Flip the session barrier synchronously BEFORE any await so no relay
      // command can sneak in during overlay teardown or debugger.detach().
      session.setPausedForTakeover(true);

      const state: SessionTakeoverState = existing
        ? existing
        : {
            phase: "active",
            startedAtMs: now,
            expiresAtMs: now + durationSec * 1_000,
            durationSec,
            autoResume,
            detachedTabCount: 0,
            autoResumeTriggered: false,
          };
      state.phase = "active";
      state.expiresAtMs = now + durationSec * 1_000;
      state.durationSec = durationSec;
      state.autoResume = autoResume;
      state.lastError = undefined;
      state.autoResumeTriggered = false;
      this.#takeovers.set(sessionId, state);

      const ownedTabs = this.#registry.ownedTabsOf(session);
      const hadDebuggerList = await Promise.all(
        ownedTabs.map((tab) => tab.pauseForTakeover(durationSec, "active")),
      );
      if (session.closed || this.#sessions.get(sessionId) !== session) {
        this.#takeovers.delete(sessionId);
        this.#syncTakeoverTicker();
        throw new Error("Session closed during human takeover");
      }
      state.detachedTabCount = hadDebuggerList.filter(Boolean).length;

      await this.#groups.setTakeoverPaused(session, true);
      if (session.closed || this.#sessions.get(sessionId) !== session) {
        this.#takeovers.delete(sessionId);
        this.#syncTakeoverTicker();
        throw new Error("Session closed during human takeover");
      }

      if (options.focusTab !== false && ownedTabs.length > 0) {
        const firstTab = ownedTabs[0]!;
        await this.#api.tabs
          .update(firstTab.tabId, { active: true })
          .catch(() => {});
        if (firstTab.windowId !== undefined) {
          await this.#api.windows
            .update(firstTab.windowId, { focused: true })
            .catch(() => {});
        }
      }

      this.#refreshTakeoverIndicators(Date.now());
      this.#syncTakeoverTicker();
      return this.#summarizeTakeover(state, Date.now());
    });
  }

  /**
   * Extends an active or awaiting-handback takeover window, capped at
   * `MAX_TAKEOVER_DURATION_SEC` from the current wall-clock time.
   */
  async extendHumanTakeover(
    sessionId: string,
    options: ExtendTakeoverOptions = {},
  ): Promise<HumanTakeoverSummary> {
    const addSec = normalizeExtendStepSec(options.addSec);
    return await this.#withTakeoverLock(sessionId, async () => {
      this.#requireSession(sessionId, options.expectedGrantId);
      const state = this.#takeovers.get(sessionId);
      if (!state) {
        throw new Error("Session is not currently in human takeover");
      }
      const now = Date.now();
      const baseMs = Math.max(now, state.expiresAtMs);
      const maxExpiresMs = now + MAX_TAKEOVER_DURATION_SEC * 1_000;
      state.expiresAtMs = Math.min(maxExpiresMs, baseMs + addSec * 1_000);
      state.durationSec = Math.max(
        MIN_TAKEOVER_DURATION_SEC,
        Math.ceil((state.expiresAtMs - now) / 1_000),
      );
      state.phase = "active";
      state.lastError = undefined;
      state.autoResumeTriggered = false;
      this.#refreshTakeoverIndicators(now);
      this.#syncTakeoverTicker();
      return this.#summarizeTakeover(state, now);
    });
  }

  /**
   * Toggles explicit opt-in auto-handback on timer expiry without releasing
   * the current human takeover barrier.
   */
  async setTakeoverAutoResume(
    sessionId: string,
    autoResume: boolean,
    expectedGrantId?: string,
  ): Promise<HumanTakeoverSummary> {
    if (typeof autoResume !== "boolean") {
      throw new Error("autoResume must be a boolean");
    }
    return await this.#withTakeoverLock(sessionId, async () => {
      this.#requireSession(sessionId, expectedGrantId);
      const state = this.#takeovers.get(sessionId);
      if (!state) {
        throw new Error("Session is not currently in human takeover");
      }
      state.autoResume = autoResume;
      if (!autoResume) {
        state.autoResumeTriggered = false;
      }
      const now = Date.now();
      return this.#summarizeTakeover(state, now);
    });
  }

  /**
   * Hands control back to the Agent after verifying `isDebuggableTab` and
   * advancing `#navGeneration` on every owned tab. Tabs that navigated onto
   * restricted URLs during takeover are released permanently instead of
   * re-attached. Transient re-attach failures keep the entire session safely
   * paused (`awaiting_handback`) with zero split-brain state.
   */
  async resumeHumanTakeover(
    sessionId: string,
    expectedGrantId?: string,
  ): Promise<ResumeTakeoverResult> {
    return await this.#withTakeoverLock(sessionId, async () => {
      const session = this.#requireSession(sessionId, expectedGrantId);
      const state = this.#takeovers.get(sessionId);
      if (!state) {
        return {
          resumed: false,
          reattachedTabIds: [],
          readyTabIds: [],
          releasedRestrictedTabIds: [],
          failedTabIds: [],
        };
      }

      const ownedTabs = this.#registry.ownedTabsOf(session);
      const reattachedTabs: OwnedTab[] = [];
      const readyTabs: OwnedTab[] = [];
      const releasedRestrictedTabIds: number[] = [];
      const failedTabIds: number[] = [];

      for (const tab of ownedTabs) {
        if (session.closed || this.#sessions.get(sessionId) !== session) {
          this.#takeovers.delete(sessionId);
          this.#syncTakeoverTicker();
          return {
            resumed: false,
            reattachedTabIds: [],
            readyTabIds: [],
            releasedRestrictedTabIds,
            failedTabIds,
            error: "Session closed while handing control back",
          };
        }
        const outcome = await tab.resumeFromTakeover();
        if (outcome === "reattached") {
          reattachedTabs.push(tab);
        } else if (outcome === "ready") {
          readyTabs.push(tab);
        } else if (outcome === "released_restricted") {
          releasedRestrictedTabIds.push(tab.tabId);
          await this.#registry.release(tab.tabId);
        } else if (outcome === "reattach_failed") {
          failedTabIds.push(tab.tabId);
        }
      }

      if (session.closed || this.#sessions.get(sessionId) !== session) {
        this.#takeovers.delete(sessionId);
        this.#syncTakeoverTicker();
        return {
          resumed: false,
          reattachedTabIds: [],
          readyTabIds: [],
          releasedRestrictedTabIds,
          failedTabIds,
          error: "Session closed while handing control back",
        };
      }

      if (failedTabIds.length > 0) {
        // Avoid split-brain half-attached sessions: roll any newly re-attached
        // sibling tabs back into takeover pause so the user can retry or stop.
        await Promise.all(
          [...reattachedTabs, ...readyTabs].map((tab) =>
            tab.pauseForTakeover(0, "awaiting_handback"),
          ),
        );
        const errorMsg =
          "Could not re-attach debugger. Close Chrome DevTools on the tab and try Hand back again, or stop the session.";
        state.phase = "awaiting_handback";
        state.expiresAtMs = Date.now();
        state.autoResume = false;
        state.autoResumeTriggered = false;
        state.lastError = errorMsg;
        this.#refreshTakeoverIndicators(Date.now());
        this.#syncTakeoverTicker();
        return {
          resumed: false,
          reattachedTabIds: [],
          readyTabIds: [],
          releasedRestrictedTabIds,
          failedTabIds,
          error: errorMsg,
          takeover: this.#summarizeTakeover(state, Date.now()),
        };
      }

      this.#takeovers.delete(sessionId);
      session.setPausedForTakeover(false);
      await this.#groups.setTakeoverPaused(session, false);
      this.#refreshTakeoverIndicators(Date.now());
      this.#syncTakeoverTicker();

      // Re-announce resumed tabs only AFTER the full session is unpaused and
      // re-verified debuggable.
      await Promise.all(
        [...reattachedTabs, ...readyTabs].map((tab) =>
          tab.announceAfterResume(),
        ),
      );

      return {
        resumed: true,
        reattachedTabIds: reattachedTabs.map((t) => t.tabId),
        readyTabIds: readyTabs.map((t) => t.tabId),
        releasedRestrictedTabIds,
        failedTabIds: [],
      };
    });
  }

  async #attachSession(
    channel: RelayChannel,
    options: ClientSessionOptions,
    acquireInitialTab: (signal: AbortSignal) => Promise<{
      readonly tab: ChromeTab;
      readonly newlyCreated: boolean;
    }>,
    createdByExtension: boolean,
    reservedTabId?: number,
  ): Promise<string> {
    if (channel.closed) {
      throw new Error("Relay channel closed before session attached");
    }
    const session = new ClientSession(
      this.#api,
      channel,
      this.#registry,
      options,
    );
    const sessionId = createSessionId(++this.#lastSessionCounter);

    let closedEarly = false;
    let cleanedUp = false;
    const attachAbort = new AbortController();
    const cleanupOnce = (): void => {
      if (cleanedUp) return;
      cleanedUp = true;
      closedEarly = true;
      attachAbort.abort();
      const closeExtensionTabs = this.#revokedSessions.delete(session);
      const ownedTabs = this.#registry.ownedTabsOf(session);
      this.#takeovers.delete(sessionId);
      session.setPausedForTakeover(false);
      this.#sessions.delete(sessionId);
      this.#syncTakeoverTicker();
      this.#didChangeActivity();
      void this.#cleanupClosedSession(session, ownedTabs, closeExtensionTabs);
    };

    session.onClose = cleanupOnce;
    if (session.closed) {
      cleanupOnce();
      throw new Error("Relay channel closed before session attached");
    }

    this.#sessions.set(sessionId, session);
    this.#didChangeActivity();

    let reservedClaimTabId: number | undefined;
    try {
      if (closedEarly || session.closed) {
        throw new Error("Relay channel closed before session attached");
      }
      this.#groups.register(session, options.tabGroup);
      const { tab, newlyCreated } = await acquireInitialTab(attachAbort.signal);
      if (!newlyCreated && tab.id !== undefined) {
        reservedClaimTabId = tab.id;
      }
      if (closedEarly || session.closed) {
        if (newlyCreated && createdByExtension && tab.id !== undefined) {
          await this.#api.tabs.remove(tab.id).catch(() => {});
        }
        throw new Error("Session closed while opening initial tab");
      }
      this.#registry.claim(tab, session, {
        announce: true,
        createdByExtension,
        allowReserved: reservedTabId !== undefined && tab.id === reservedTabId,
        grantId: options.grantId,
      });
      if (reservedClaimTabId !== undefined) {
        this.#claimingTabIds.delete(reservedClaimTabId);
        reservedClaimTabId = undefined;
      }
      session.didInitialize();
      if (
        !options.background &&
        tab.id !== undefined &&
        tab.windowId !== undefined
      ) {
        await Promise.all([
          this.#api.tabs.update(tab.id, { active: true }),
          this.#api.windows.update(tab.windowId, { focused: true }),
        ]).catch(() => {});
      }
      return sessionId;
    } catch (error) {
      if (reservedClaimTabId !== undefined) {
        this.#claimingTabIds.delete(reservedClaimTabId);
      }
      const detail = error instanceof Error ? error.message : String(error);
      session.close(detail);
      cleanupOnce();
      throw error;
    }
  }

  async #cleanupClosedSession(
    session: ClientSession,
    ownedTabs: readonly OwnedTab[],
    closeExtensionTabs: boolean,
  ): Promise<void> {
    await this.#registry.releaseAll(session);
    const tabsToClose: number[] = [];
    const userTabsToUngroup: number[] = [];
    for (const owned of ownedTabs) {
      if (closeExtensionTabs) {
        if (owned.createdByExtension) {
          tabsToClose.push(owned.tabId);
        } else {
          userTabsToUngroup.push(owned.tabId);
        }
        continue;
      }
      if (
        this.#registry.ownerOf(owned.tabId) !== undefined ||
        this.#claimingTabIds.has(owned.tabId)
      ) {
        continue;
      }
      const tab = await this.#api.tabs.get(owned.tabId).catch(() => undefined);
      if (
        owned.createdByExtension &&
        tab &&
        (!tab.url || tab.url === "about:blank")
      ) {
        if (
          this.#registry.ownerOf(owned.tabId) === undefined &&
          !this.#claimingTabIds.has(owned.tabId)
        ) {
          tabsToClose.push(owned.tabId);
        }
      }
    }
    const stillFree = (tabId: number): boolean =>
      this.#registry.ownerOf(tabId) === undefined &&
      !this.#registry.isDisposing(tabId) &&
      !this.#claimingTabIds.has(tabId);
    const safeTabsToClose = tabsToClose.filter(stillFree);
    if (safeTabsToClose.length > 0) {
      for (const tabId of safeTabsToClose) {
        this.#registry.forgetManagedTab(tabId);
      }
      await this.#api.tabs.remove(safeTabsToClose).catch(() => {});
    }
    for (const tabId of userTabsToUngroup) {
      if (!stillFree(tabId)) continue;
      await this.#groups.ungroup(tabId);
    }
    // Only ungroup user-owned (non-extension) tabs when another session remains
    // active in the shared Linger group; keep extension-created tabs inside the
    // Linger group so they never leak onto the user's personal tab strip and
    // can be reused immediately by the next session.
    const remainingUserTabIds = ownedTabs
      .filter((owned) => !owned.createdByExtension)
      .map((owned) => owned.tabId)
      .filter(
        (id) =>
          !safeTabsToClose.includes(id) &&
          !userTabsToUngroup.includes(id) &&
          stillFree(id),
      );
    await this.#groups.orphan(session, remainingUserTabIds);
  }

  async #waitForDebuggableTab(
    tabId: number,
    initial: ChromeTab,
    timeoutMs = 5_000,
    signal?: AbortSignal,
  ): Promise<ChromeTab> {
    if (signal?.aborted) {
      throw new Error("Session closed while waiting for debuggable tab");
    }
    if (isDebuggableTab(initial)) {
      return initial;
    }
    return await new Promise<ChromeTab>((resolve, reject) => {
      let settled = false;
      const finish = (tab: ChromeTab): void => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(tab);
      };
      const fail = (error: Error): void => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      };
      const onAbort = (): void => {
        fail(new Error("Session closed while waiting for debuggable tab"));
      };
      const onUpdated = (
        updatedTabId: number,
        _changeInfo: unknown,
        tab: ChromeTab,
      ): void => {
        if (updatedTabId !== tabId) return;
        if (isDebuggableTab(tab)) {
          finish(tab);
        }
      };
      const onRemoved = (removedTabId: number): void => {
        if (removedTabId !== tabId) return;
        fail(new Error("Connect tab closed before navigating to about:blank"));
      };
      const timer = setTimeout(() => {
        fail(
          new Error(
            `Connect tab did not leave restricted URL (${initial.pendingUrl ?? initial.url ?? "unknown"}) in time`,
          ),
        );
      }, timeoutMs);
      const cleanup = (): void => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        this.#api.tabs.onUpdated.removeListener(onUpdated);
        this.#api.tabs.onRemoved.removeListener(onRemoved);
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.#api.tabs.onUpdated.addListener(onUpdated);
      this.#api.tabs.onRemoved.addListener(onRemoved);
      // Re-read once after subscribing in case navigation committed before addListener.
      void this.#api.tabs
        .get(tabId)
        .then((current) => {
          if (isDebuggableTab(current)) {
            finish(current);
          }
        })
        .catch(() => {
          fail(
            new Error("Connect tab closed before navigating to about:blank"),
          );
        });
    });
  }

  /**
   * Picks an idle extension-created tab already sitting inside the existing
   * Linger tab group so sequential tasks, room switches, idle expiries, and
   * service-worker restarts reuse one tab instead of accumulating tabs.
   * Marks the selected tab in #claimingTabIds synchronously before returning
   * so concurrent connects never claim the same tab.
   */
  async #claimReusableIdleTab(
    preferredGroup: PreferredTabGroup,
    grantId: string,
  ): Promise<ChromeTab | undefined> {
    const windowTabs = await this.#api.tabs
      .query({ windowId: preferredGroup.windowId })
      .catch(() => []);
    const eligible = windowTabs.filter((tab) => {
      const tabId = tab.id;
      if (tabId === undefined) return false;
      if (tab.groupId !== preferredGroup.groupId) return false;
      if (!this.#registry.isManagedTabForGrant(tabId, grantId)) return false;
      if (this.#registry.ownerOf(tabId) !== undefined) return false;
      if (this.#registry.isDisposing(tabId)) return false;
      if (this.#registry.isReserved(tabId)) return false;
      if (this.#claimingTabIds.has(tabId)) return false;
      return isDebuggableTab(tab);
    });
    if (eligible.length === 0) return undefined;

    const blank = eligible.find(
      (tab) => !tab.url || tab.url.trim().toLowerCase() === "about:blank",
    );
    const chosen =
      blank ?? [...eligible].sort((a, b) => (b.id ?? 0) - (a.id ?? 0))[0];
    if (chosen?.id === undefined) return undefined;
    this.#claimingTabIds.add(chosen.id);
    return chosen;
  }

  async #findBackgroundWindowId(): Promise<number | undefined> {
    const last = await this.#api.windows
      .getLastFocused()
      .catch(() => undefined);
    if (
      last?.id !== undefined &&
      (last.type === undefined || last.type === "normal")
    ) {
      return last.id;
    }
    const all = await this.#api.windows.getAll().catch(() => []);
    const normal = all.find(
      (win) =>
        win.id !== undefined &&
        (win.type === undefined || win.type === "normal"),
    );
    return normal?.id;
  }

  #requireSession(sessionId: string, expectedGrantId?: string): ClientSession {
    const session = this.#sessions.get(sessionId);
    if (!session || session.closed) {
      throw new Error("Active session not found");
    }
    if (
      expectedGrantId !== undefined &&
      session.options.grantId !== expectedGrantId
    ) {
      throw new Error("Session does not belong to the specified grant");
    }
    return session;
  }

  async #withTakeoverLock<T>(
    sessionId: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    const previous = this.#takeoverLocks.get(sessionId) ?? Promise.resolve();
    const run = previous.then(fn, fn);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    this.#takeoverLocks.set(sessionId, tail);
    try {
      return await run;
    } finally {
      if (this.#takeoverLocks.get(sessionId) === tail) {
        this.#takeoverLocks.delete(sessionId);
      }
    }
  }

  #summarizeTakeover(
    state: SessionTakeoverState,
    nowMs: number,
  ): HumanTakeoverSummary {
    const remainingSec = Math.max(
      0,
      Math.ceil((state.expiresAtMs - nowMs) / 1_000),
    );
    const phase: TakeoverBadgePhase =
      remainingSec === 0 ? "awaiting_handback" : state.phase;
    return {
      phase,
      startedAt: new Date(state.startedAtMs).toISOString(),
      expiresAt: new Date(state.expiresAtMs).toISOString(),
      remainingSec,
      durationSec: state.durationSec,
      autoResume: state.autoResume,
      detachedTabCount: state.detachedTabCount,
      ...(state.lastError ? { lastError: state.lastError } : {}),
    };
  }

  #tickTakeovers(): void {
    const now = Date.now();
    const toAutoResume: string[] = [];
    for (const [sessionId, state] of [...this.#takeovers.entries()]) {
      const session = this.#sessions.get(sessionId);
      if (!session || session.closed) {
        this.#takeovers.delete(sessionId);
        continue;
      }
      if (state.expiresAtMs <= now) {
        state.phase = "awaiting_handback";
        if (state.autoResume && !state.autoResumeTriggered) {
          state.autoResumeTriggered = true;
          toAutoResume.push(sessionId);
        }
      }
    }
    this.#refreshTakeoverIndicators(now);
    this.#syncTakeoverTicker();
    for (const sessionId of toAutoResume) {
      void this.resumeHumanTakeover(sessionId).catch(() => {});
    }
  }

  #refreshTakeoverIndicators(nowMs: number): void {
    let leadPhase: TakeoverBadgePhase | undefined;
    let leadRemaining = Number.POSITIVE_INFINITY;

    for (const [sessionId, state] of this.#takeovers) {
      const session = this.#sessions.get(sessionId);
      if (!session || session.closed) continue;
      const summary = this.#summarizeTakeover(state, nowMs);
      for (const tab of this.#registry.ownedTabsOf(session)) {
        tab.updateTakeoverBadge(summary.phase, summary.remainingSec);
      }
      if (summary.phase === "active") {
        if (leadPhase !== "active" || summary.remainingSec < leadRemaining) {
          leadPhase = "active";
          leadRemaining = summary.remainingSec;
        }
      } else if (leadPhase === undefined) {
        leadPhase = "awaiting_handback";
        leadRemaining = 0;
      }
    }

    if (leadPhase !== undefined) {
      showGlobalTakeoverBadge(
        this.#api,
        leadPhase,
        leadPhase === "active" ? leadRemaining : 0,
      );
    } else {
      showGlobalBadge(this.#api, this.#sessions.size);
    }
  }

  #syncTakeoverTicker(): void {
    let needsTick = false;
    for (const state of this.#takeovers.values()) {
      if (state.phase === "active") {
        needsTick = true;
        break;
      }
    }
    if (needsTick && this.#takeoverTicker === undefined) {
      this.#takeoverTicker = setInterval(() => {
        this.#tickTakeovers();
      }, TAKEOVER_TICK_INTERVAL_MS);
    } else if (!needsTick && this.#takeoverTicker !== undefined) {
      clearInterval(this.#takeoverTicker);
      this.#takeoverTicker = undefined;
    }
  }

  #didChangeActivity(): void {
    const activeSessions = this.#sessions.size;
    this.#listeners.setEnabled(activeSessions > 0);
    this.#refreshTakeoverIndicators(Date.now());
    if (activeSessions > 0 && this.#keepaliveTimer === undefined) {
      this.#keepaliveTimer = setInterval(() => {
        void this.#api.runtime.getPlatformInfo().catch(() => {});
      }, KEEPALIVE_INTERVAL_MS);
    } else if (
      this.#sessions.size === 0 &&
      this.#keepaliveTimer !== undefined
    ) {
      clearInterval(this.#keepaliveTimer);
      this.#keepaliveTimer = undefined;
    }
  }
}
