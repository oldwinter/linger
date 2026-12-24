import { ChromeListeners } from "./chrome-listeners.js";
import type { ChromeApi, ChromeMessageSender } from "./chrome-types.js";
import { type ChannelOpener, ConnectionBroker } from "./connection-broker.js";
import {
  NATIVE_RECONNECT_ALARM,
  NATIVE_RECONNECT_MINUTES,
} from "./constants.js";
import {
  NativeBridge,
  type NativeApprovePairingResponse,
  type NativeBasicResponse,
  type NativeHelloResponse,
  type NativeInspectPairingResponse,
  type NativePairingStatusResponse,
  type NativePushEvent,
  type NativeVerifyTicketResponse,
  type PendingPairingSummary,
} from "./native-bridge.js";
import { ExtensionStore, type StoredGrant } from "./storage.js";
import { TabGroupManager } from "./tab-group-manager.js";
import { TabRegistry } from "./tab-registry.js";

const NATIVE_DISCOVERY_STALE_MS = 5_000;
const MANAGE_STATE_REFRESH_TIMEOUT_MS = 1_500;
const MAX_ID_LENGTH = 512;
const MAX_TICKET_LENGTH = 2_048;
const MAX_RELAY_URL_LENGTH = 4_096;
const PENDING_PAIRING_GRANTS_KEY = "lingerPendingPairingGrants";
const MAX_PENDING_PAIRING_GRANTS = 32;

async function waitWithTimeout(
  promise: Promise<void>,
  timeoutMs: number,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      promise,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

function readSafeMessageString(
  value: unknown,
  maxLength = MAX_ID_LENGTH,
): string {
  if (typeof value !== "string") return "";
  if (value.length > maxLength) {
    throw new Error("Message field exceeds maximum allowed length");
  }
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      throw new Error("Message field contains invalid control characters");
    }
  }
  return value;
}
const MAX_REJECT_DETAIL_CHARS = 200;

function describeRelayConnectError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return raw
    .replace(/[\r\n\t]+/gu, " ")
    .trim()
    .slice(0, MAX_REJECT_DETAIL_CHARS);
}

/**
 * MV3 service worker controller for the Linger Chrome extension.
 */
export class LingerExtensionController {
  readonly #api: ChromeApi;
  readonly #store: ExtensionStore;
  readonly #registry: TabRegistry;
  readonly #broker: ConnectionBroker;
  readonly #native: NativeBridge;
  readonly #ready: Promise<void>;
  readonly #pairingGrants = new Map<string, string>();
  #pairingGrantsLoaded = false;
  #pairingGrantsWriteQueue: Promise<void> = Promise.resolve();
  #approvalInFlight: Promise<void> = Promise.resolve();
  #openingPairingTab: Promise<void> = Promise.resolve();
  #daemonReachable = false;
  #pendingPairing: PendingPairingSummary | undefined;
  #lastNativeDiscoveryAt = 0;
  #nativeRefreshInFlight: Promise<void> | undefined;
  #openPairingAfterRefresh = false;

  constructor(api: ChromeApi, openChannel?: ChannelOpener) {
    this.#api = api;
    this.#store = new ExtensionStore(api);
    const listeners = new ChromeListeners();
    this.#registry = new TabRegistry(api, listeners);
    const groups = new TabGroupManager(api, this.#registry, listeners);
    this.#ready = Promise.all([this.#registry.ready, groups.ready]).then(
      () => {},
    );
    this.#broker = new ConnectionBroker(
      api,
      this.#registry,
      groups,
      listeners,
      openChannel,
    );
    this.#native = new NativeBridge(api, {
      onPushEvent: (event) => {
        void this.#handleNativePush(event);
      },
    });

    api.runtime.onMessage.addListener((message, sender, sendResponse) => {
      this.#handleRuntimeMessage(message, sender).then(
        (result) => sendResponse({ ok: true, ...result }),
        (error) =>
          sendResponse({
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          }),
      );
      return true;
    });

    api.runtime.onInstalled.addListener(() => {
      void this.#syncWithDaemon(true, true);
    });

    api.runtime.onStartup.addListener(() => {
      void this.#syncWithDaemon(false, true);
    });

    api.alarms.onAlarm.addListener((alarm) => {
      if (alarm.name === NATIVE_RECONNECT_ALARM) {
        // Avoid spawning a native host process every 30s when the persistent
        // subscription port is healthy, the daemon is reachable, and there are
        // no offline revocations.
        void this.#syncWithDaemon(false, false);
      }
    });

    void this.#bootstrap();
  }

  async #bootstrap(): Promise<void> {
    await this.#ready;
    await this.#api.alarms
      .create(NATIVE_RECONNECT_ALARM, {
        periodInMinutes: NATIVE_RECONNECT_MINUTES,
      })
      .catch(() => {});
    await this.#syncWithDaemon(false, true);
  }

  async #fileAccessAllowed(): Promise<boolean> {
    return await this.#api.extension
      .isAllowedFileSchemeAccess()
      .catch(() => false);
  }

  async #flushPendingRevocations(installationId: string): Promise<void> {
    const pending = await this.#store.listPendingRevocations();
    for (const entry of pending) {
      try {
        const res = await this.#native.sendRequest<NativeBasicResponse>({
          type: "revoke_grant",
          grant_id: entry.grantId,
          installation_id: installationId,
          ...(entry.computerId ? { computer_id: entry.computerId } : {}),
        });
        if (res.ok || res.error_code === "GRANT_NOT_FOUND") {
          await this.#store.clearPendingRevocation(entry.grantId);
        }
      } catch {
        // Daemon still offline; retry on the next reconnect cycle.
        break;
      }
    }
  }

  async #syncWithDaemon(
    openPendingPairing: boolean,
    forceHello: boolean,
  ): Promise<void> {
    await this.#ready;
    const installationId = await this.#store.getOrCreateInstallationId();
    const pendingRevocations = await this.#store.listPendingRevocations();
    const grants = await this.#store.listGrants();
    const fileAccess = await this.#fileAccessAllowed();
    const wasConnected = this.#native.connected;

    // Keep the persistent subscription open so Daemon can push pairing
    // prompts, zero-focus-steal relay URLs, and instant disconnects.
    this.#ensureNativeSubscribed(installationId, grants, fileAccess);

    if (
      !forceHello &&
      !openPendingPairing &&
      wasConnected &&
      this.#daemonReachable &&
      pendingRevocations.length === 0
    ) {
      return;
    }

    await this.#refreshNativeDiscovery(openPendingPairing);
  }

  async #refreshNativeDiscovery(openPendingPairing: boolean): Promise<void> {
    if (openPendingPairing) {
      this.#openPairingAfterRefresh = true;
    }
    if (this.#nativeRefreshInFlight) {
      await this.#nativeRefreshInFlight;
      return;
    }
    const run = async (): Promise<void> => {
      await this.#ready;
      const installationId = await this.#store.getOrCreateInstallationId();
      const pendingRevocations = await this.#store.listPendingRevocations();
      if (pendingRevocations.length > 0) {
        await this.#flushPendingRevocations(installationId);
      }
      const grants = await this.#store.listGrants();
      const grantIds = grants.map((grant) => grant.grantId);
      const grantRefs = grants.map((grant) => ({
        grant_id: grant.grantId,
        computer_id: grant.computerId,
      }));
      const fileAccess = await this.#fileAccessAllowed();
      this.#ensureNativeSubscribed(installationId, grants, fileAccess);

      try {
        const hello = await this.#native.sendRequest<NativeHelloResponse>({
          type: "hello",
          installation_id: installationId,
          grant_ids: grantIds,
          grants: grantRefs,
          file_access: fileAccess,
        });
        this.#lastNativeDiscoveryAt = Date.now();
        if (!hello.ok) {
          this.#daemonReachable = false;
          this.#pendingPairing = undefined;
          this.#openPairingAfterRefresh = false;
          return;
        }
        this.#daemonReachable = true;
        this.#pendingPairing = hello.pending_pairing;
        if (hello.revoked_grant_ids && hello.revoked_grant_ids.length > 0) {
          for (const revokedId of hello.revoked_grant_ids) {
            this.#broker.disconnectGrant(revokedId, "Revoked by Linger");
          }
          await this.#store.removeGrants(hello.revoked_grant_ids);
          const remaining = await this.#store.listGrants();
          this.#ensureNativeSubscribed(installationId, remaining, fileAccess);
        }
        const shouldOpenPairing = this.#openPairingAfterRefresh;
        this.#openPairingAfterRefresh = false;
        if (shouldOpenPairing && hello.pending_pairing) {
          await this.#openPairingTab(hello.pending_pairing.request_id);
        }
      } catch {
        // Daemon may not be running yet; the alarm retries periodically.
        this.#daemonReachable = false;
        this.#pendingPairing = undefined;
        this.#lastNativeDiscoveryAt = Date.now();
        this.#openPairingAfterRefresh = false;
      }
    };
    const inFlight = run().finally(() => {
      if (this.#nativeRefreshInFlight === inFlight) {
        this.#nativeRefreshInFlight = undefined;
      }
    });
    this.#nativeRefreshInFlight = inFlight;
    await inFlight;
  }

  #activePendingPairing(): PendingPairingSummary | undefined {
    const pairing = this.#pendingPairing;
    if (!pairing) return undefined;
    const expiresAtMs = Date.parse(pairing.expires_at);
    if (Number.isFinite(expiresAtMs) && expiresAtMs <= Date.now()) {
      this.#pendingPairing = undefined;
      return undefined;
    }
    return pairing;
  }

  #grantMatchesComputer(
    grant: StoredGrant | undefined,
    computerId: string | undefined,
  ): boolean {
    if (!grant) return false;
    const expectedComputerId = grant.computerId.trim();
    const incomingComputerId =
      typeof computerId === "string" ? computerId.trim() : "";
    if (!expectedComputerId || !incomingComputerId) {
      return false;
    }
    return expectedComputerId === incomingComputerId;
  }

  async #ensurePairingGrantsLoaded(): Promise<void> {
    if (this.#pairingGrantsLoaded) return;
    this.#pairingGrantsLoaded = true;
    const stored: Record<string, unknown> = await this.#api.storage.session
      .get(PENDING_PAIRING_GRANTS_KEY)
      .catch(() => ({}));
    const raw = stored[PENDING_PAIRING_GRANTS_KEY];
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      return;
    }
    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
      if (key.length > 0 && typeof value === "string" && value.length > 0) {
        if (!this.#pairingGrants.has(key)) {
          this.#pairingGrants.set(key, value);
        }
      }
    }
  }

  async #persistPairingGrants(): Promise<void> {
    const snapshot = Object.fromEntries(this.#pairingGrants.entries());
    const persist = async (): Promise<void> => {
      if (Object.keys(snapshot).length === 0) {
        await this.#api.storage.session
          .remove(PENDING_PAIRING_GRANTS_KEY)
          .catch(() => {});
      } else {
        await this.#api.storage.session
          .set({ [PENDING_PAIRING_GRANTS_KEY]: snapshot })
          .catch(() => {});
      }
    };
    const next = this.#pairingGrantsWriteQueue.then(persist, persist);
    this.#pairingGrantsWriteQueue = next.catch(() => {});
    await next;
  }

  async #recordPairingGrant(requestId: string, grantId: string): Promise<void> {
    await this.#ensurePairingGrantsLoaded();
    this.#pairingGrants.delete(requestId);
    this.#pairingGrants.set(requestId, grantId);
    while (this.#pairingGrants.size > MAX_PENDING_PAIRING_GRANTS) {
      const oldest = this.#pairingGrants.keys().next().value;
      if (oldest === undefined) break;
      this.#pairingGrants.delete(oldest);
    }
    await this.#persistPairingGrants();
  }

  async #getPairingGrant(requestId: string): Promise<string | undefined> {
    await this.#ensurePairingGrantsLoaded();
    return this.#pairingGrants.get(requestId);
  }

  async #clearPairingGrant(requestId: string): Promise<void> {
    await this.#ensurePairingGrantsLoaded();
    if (!this.#pairingGrants.delete(requestId)) return;
    await this.#persistPairingGrants();
  }

  async #revokeGrantAndNotify(
    grantId: string,
    disconnectReason: string,
  ): Promise<boolean> {
    const installationId = await this.#store.getOrCreateInstallationId();
    this.#broker.disconnectGrant(grantId, disconnectReason);
    const pendingEntry = await this.#store.revokeGrantAtomic(grantId);
    let synced = false;
    try {
      const res = await this.#native.sendRequest<NativeBasicResponse>({
        type: "revoke_grant",
        grant_id: grantId,
        installation_id: installationId,
        ...(pendingEntry.computerId
          ? { computer_id: pendingEntry.computerId }
          : {}),
      });
      if (res.ok || res.error_code === "GRANT_NOT_FOUND") {
        await this.#store.clearPendingRevocation(grantId);
        synced = true;
      }
    } catch {
      // Keep pending revocation tombstone until the Daemon comes back online.
    }
    const remaining = await this.#store.listGrants();
    const fileAccess = await this.#fileAccessAllowed();
    this.#ensureNativeSubscribed(installationId, remaining, fileAccess);
    return synced;
  }

  #ensureNativeSubscribed(
    installationId: string,
    grants: readonly StoredGrant[],
    fileAccess: boolean,
  ): void {
    this.#native.ensureSubscribed({
      installationId,
      grantIds: grants.map((g) => g.grantId),
      grants: grants.map((g) => ({
        grant_id: g.grantId,
        computer_id: g.computerId,
      })),
      fileAccess,
    });
  }

  async #syncNativeSubscription(): Promise<void> {
    const [installationId, grants, fileAccess] = await Promise.all([
      this.#store.getOrCreateInstallationId(),
      this.#store.listGrants(),
      this.#fileAccessAllowed(),
    ]);
    this.#ensureNativeSubscribed(installationId, grants, fileAccess);
  }

  async #handleNativePush(event: NativePushEvent): Promise<void> {
    await this.#ready;
    this.#daemonReachable = true;
    this.#lastNativeDiscoveryAt = Date.now();
    switch (event.event) {
      case "open_pairing":
        this.#pendingPairing = event.pairing;
        await this.#openPairingTab(event.pairing.request_id);
        return;
      case "disconnect_grant": {
        const stored = await this.#store.getGrant(event.grant_id);
        if (stored && !this.#grantMatchesComputer(stored, event.computer_id)) {
          return;
        }
        this.#broker.disconnectGrant(event.grant_id, "Disconnected in Linger");
        await this.#store.removeGrant(event.grant_id);
        void this.#syncNativeSubscription();
        return;
      }
      case "attach_relay": {
        await this.#approvalInFlight;
        const installationId = await this.#store.getOrCreateInstallationId();
        const stored = await this.#store.getGrant(event.grant_id);
        if (!this.#grantMatchesComputer(stored, event.computer_id)) {
          await this.#native
            .sendRequest<NativeBasicResponse>({
              type: "reject_ticket",
              ticket: event.ticket,
              installation_id: installationId,
              reason: "grant_revoked",
              ...(event.computer_id ? { computer_id: event.computer_id } : {}),
            })
            .catch(() => {});
          return;
        }
        try {
          await this.#broker.connectDirect(event.relay_url, {
            grantId: event.grant_id,
            clientName: event.client_name,
            background: event.background,
            tabGroup: {
              title: event.tab_group_title,
              color: event.tab_group_color,
            },
          });
        } catch (error) {
          const detail = describeRelayConnectError(error);
          await this.#native
            .sendRequest<NativeBasicResponse>({
              type: "reject_ticket",
              ticket: event.ticket,
              installation_id: installationId,
              reason: "relay_connect_failed",
              ...(event.computer_id ? { computer_id: event.computer_id } : {}),
              ...(detail ? { detail } : {}),
            })
            .catch(() => {});
        }
      }
    }
  }

  async #openPairingTab(requestId: string): Promise<void> {
    const run = async (): Promise<void> => {
      const pairBase = this.#api.runtime.getURL("pair.html");
      const targetUrl = `${pairBase}?request=${encodeURIComponent(requestId)}`;
      const allTabs = await this.#api.tabs.query({});
      const existing = allTabs.filter((tab) =>
        (tab.url ?? "").startsWith(pairBase),
      );
      const first = existing[0];
      if (first?.id !== undefined) {
        if (first.url !== targetUrl) {
          await this.#api.tabs.update(first.id, {
            url: targetUrl,
            active: true,
          });
        } else {
          await this.#api.tabs.update(first.id, { active: true });
        }
        if (first.windowId !== undefined) {
          await this.#api.windows
            .update(first.windowId, { focused: true, state: "normal" })
            .catch(() => {});
        }
        return;
      }
      const tab = await this.#api.tabs.create({ url: targetUrl, active: true });
      if (tab.windowId !== undefined) {
        await this.#api.windows
          .update(tab.windowId, { focused: true, state: "normal" })
          .catch(() => {});
      }
    };
    const next = this.#openingPairingTab.then(run, run);
    this.#openingPairingTab = next.catch(() => {});
    await next;
  }

  async #openManageTab(): Promise<void> {
    const url = this.#api.runtime.getURL("manage.html");
    const [tab] = await this.#api.tabs.query({ url });
    if (!tab?.id) {
      await this.#api.tabs.create({ url });
      return;
    }
    await this.#api.tabs.update(tab.id, { active: true });
    if (tab.windowId !== undefined) {
      await this.#api.windows
        .update(tab.windowId, { focused: true })
        .catch(() => {});
    }
  }

  #assertTrustedSender(
    sender: ChromeMessageSender,
    allowedPages: readonly string[],
  ): void {
    if (sender.id !== this.#api.runtime.id) {
      throw new Error("Untrusted message sender");
    }
    if (sender.frameId !== undefined && sender.frameId !== 0) {
      throw new Error("Subframe message senders are not allowed");
    }
    if (
      sender.tab?.id !== undefined &&
      this.#registry.ownerOf(sender.tab.id) !== undefined
    ) {
      throw new Error("Messages from Agent-controlled tabs are not allowed");
    }
    if (allowedPages.length === 0) return;
    const url = sender.url ?? "";
    const allowed = allowedPages.some((page) => {
      const expected = this.#api.runtime.getURL(page);
      return (
        url === expected ||
        url.startsWith(`${expected}?`) ||
        url.startsWith(`${expected}#`)
      );
    });
    if (!allowed) {
      throw new Error("Unauthorized extension page for this action");
    }
  }

  async #handleRuntimeMessage(
    raw: unknown,
    sender: ChromeMessageSender,
  ): Promise<Record<string, unknown>> {
    await this.#ready;
    if (typeof raw !== "object" || raw === null) {
      throw new Error("Invalid extension message");
    }
    const message = raw as Record<string, unknown>;
    const type = message["type"];
    switch (type) {
      case "inspectPairing": {
        this.#assertTrustedSender(sender, ["pair.html"]);
        const requestId = readSafeMessageString(message["requestId"]);
        if (!requestId) {
          throw new Error("Missing pairing request id");
        }
        const response =
          await this.#native.sendRequest<NativeInspectPairingResponse>({
            type: "get_pairing",
            request_id: requestId,
          });
        if (!response.ok || !response.pairing) {
          return {
            found: false,
            errorCode: response.error_code ?? "PAIRING_NOT_FOUND",
            errorMessage:
              response.error ??
              "This pairing request has expired or was cancelled.",
          };
        }
        return { found: true, pairing: response.pairing };
      }

      case "cancelPairing": {
        this.#assertTrustedSender(sender, ["pair.html"]);
        const requestId = readSafeMessageString(message["requestId"]);
        if (!requestId) {
          return { cancelled: false };
        }
        if (this.#pendingPairing?.request_id === requestId) {
          this.#pendingPairing = undefined;
        }
        await this.#clearPairingGrant(requestId);
        await this.#native
          .sendRequest<NativeBasicResponse>({
            type: "cancel_pairing",
            request_id: requestId,
          })
          .catch(() => {});
        return { cancelled: true };
      }

      case "getPairingStatus": {
        this.#assertTrustedSender(sender, ["pair.html"]);
        const requestId = readSafeMessageString(message["requestId"]);
        const grantId = readSafeMessageString(message["grantId"]);
        if (!requestId) {
          throw new Error("Missing pairing request id");
        }
        const response =
          await this.#native.sendRequest<NativePairingStatusResponse>({
            type: "get_pairing_status",
            request_id: requestId,
          });
        if (response.state === "completed") {
          await this.#clearPairingGrant(requestId);
        } else if (
          response.state === "failed" ||
          response.state === "expired" ||
          response.state === "cancelled"
        ) {
          const expectedGrantId = await this.#getPairingGrant(requestId);
          if (expectedGrantId && (!grantId || grantId === expectedGrantId)) {
            await this.#clearPairingGrant(requestId);
            await this.#revokeGrantAndNotify(
              expectedGrantId,
              "Pairing did not complete",
            );
          } else if (!expectedGrantId) {
            await this.#clearPairingGrant(requestId);
          }
        }
        return {
          state: response.state ?? "unknown",
          errorCode: response.error_code,
          errorMessage: response.error,
        };
      }

      case "approvePairing": {
        this.#assertTrustedSender(sender, ["pair.html"]);
        const requestId = readSafeMessageString(message["requestId"]);
        if (!requestId) {
          throw new Error("Missing pairing request id");
        }
        const installationId = await this.#store.getOrCreateInstallationId();
        const fileAccess = await this.#fileAccessAllowed();
        let releaseApproval: (() => void) | undefined;
        const currentApproval = new Promise<void>((resolve) => {
          releaseApproval = resolve;
        });
        const previousApproval = this.#approvalInFlight;
        this.#approvalInFlight = Promise.all([
          previousApproval,
          currentApproval,
        ]).then(() => {});
        try {
          const response =
            await this.#native.sendRequest<NativeApprovePairingResponse>({
              type: "approve_pairing",
              request_id: requestId,
              installation_id: installationId,
              file_access: fileAccess,
            });
          if (!response.ok || !response.grant_id) {
            return {
              approved: false,
              errorCode: response.error_code ?? "PAIRING_EXPIRED",
              errorMessage:
                response.error ??
                "This pairing request has expired or was cancelled. Start again from Linger.",
            };
          }
          const computerId =
            typeof response.computer_id === "string"
              ? response.computer_id.trim()
              : "";
          if (!computerId) {
            return {
              approved: false,
              errorCode: response.error_code ?? "PAIRING_INVALID",
              errorMessage:
                response.error ??
                "Linger Computer returned an incomplete pairing response without a computer ID. Start again from Linger.",
            };
          }
          if (this.#pendingPairing?.request_id === requestId) {
            this.#pendingPairing = undefined;
          }
          this.#daemonReachable = true;
          await this.#recordPairingGrant(requestId, response.grant_id);
          await this.#store.saveGrant({
            grantId: response.grant_id,
            computerId,
            computerName: response.computer_name ?? "This Computer",
            approvedAt: new Date().toISOString(),
          });
          await this.#syncWithDaemon(false, true);
          return {
            approved: true,
            verifying: true,
            grantId: response.grant_id,
            computerName: response.computer_name ?? "This Computer",
          };
        } finally {
          releaseApproval?.();
        }
      }

      case "connectWithTicket": {
        this.#assertTrustedSender(sender, ["connect.html"]);
        const tabId = sender.tab?.id;
        if (tabId === undefined) {
          throw new Error("Ticket connection requires a tab context");
        }
        const relayUrl = readSafeMessageString(
          message["relayUrl"],
          MAX_RELAY_URL_LENGTH,
        );
        const ticket = readSafeMessageString(
          message["ticket"],
          MAX_TICKET_LENGTH,
        );
        const clientName =
          readSafeMessageString(message["clientName"], 256) || "Linger Agent";
        const background = message["background"] === true;
        const rawTabGroupTitle = readSafeMessageString(
          message["tabGroupTitle"],
          256,
        );
        const tabGroupTitle = rawTabGroupTitle || undefined;
        if (!ticket) {
          throw new Error("Missing session ticket");
        }
        const installationId = await this.#store.getOrCreateInstallationId();
        const fileAccess = await this.#fileAccessAllowed();
        const verified =
          await this.#native.sendRequest<NativeVerifyTicketResponse>({
            type: "verify_ticket",
            ticket,
            installation_id: installationId,
            relay_url: relayUrl,
            file_access: fileAccess,
          });
        if (!verified.ok || !verified.grant_id) {
          return {
            connected: false,
            errorCode: verified.error_code ?? "TICKET_INVALID",
            errorMessage:
              verified.error ??
              "This connection ticket was rejected by Linger Computer.",
          };
        }
        const storedGrant = await this.#store.getGrant(verified.grant_id);
        if (!this.#grantMatchesComputer(storedGrant, verified.computer_id)) {
          await this.#native
            .sendRequest<NativeBasicResponse>({
              type: "reject_ticket",
              ticket,
              installation_id: installationId,
              reason: "grant_revoked",
              ...(verified.computer_id
                ? { computer_id: verified.computer_id }
                : {}),
            })
            .catch(() => {});
          return {
            connected: false,
            errorCode: "GRANT_REVOKED",
            errorMessage:
              "Authorization was revoked in this browser profile. Pair Chrome again from Linger.",
          };
        }
        try {
          await this.#broker.connectFromTab(tabId, relayUrl, {
            grantId: verified.grant_id,
            clientName: verified.client_name ?? clientName,
            background: verified.background ?? background,
            tabGroup: {
              title: verified.tab_group_title ?? tabGroupTitle,
              color: verified.tab_group_color,
            },
          });
        } catch (error) {
          const detail = describeRelayConnectError(error);
          await this.#native
            .sendRequest<NativeBasicResponse>({
              type: "reject_ticket",
              ticket,
              installation_id: installationId,
              reason: "relay_connect_failed",
              ...(verified.computer_id
                ? { computer_id: verified.computer_id }
                : {}),
              ...(detail ? { detail } : {}),
            })
            .catch(() => {});
          throw error;
        }
        await this.#syncWithDaemon(false, false);
        return { connected: true };
      }

      case "getManageState": {
        this.#assertTrustedSender(sender, ["manage.html", "popup.html"]);
        const isStale =
          this.#lastNativeDiscoveryAt === 0 ||
          Date.now() - this.#lastNativeDiscoveryAt >= NATIVE_DISCOVERY_STALE_MS;
        if (isStale) {
          const refresh = this.#refreshNativeDiscovery(false).catch(() => {});
          if (this.#broker.status().length === 0) {
            await waitWithTimeout(refresh, MANAGE_STATE_REFRESH_TIMEOUT_MS);
          }
        }
        const [grants, fileAccess] = await Promise.all([
          this.#store.listGrants(),
          this.#fileAccessAllowed(),
        ]);
        const pendingPairing = this.#activePendingPairing();
        const sessions = this.#broker.status();
        return {
          extensionId: this.#api.runtime.id,
          daemonReachable: this.#daemonReachable || sessions.length > 0,
          nativeSubscribed: this.#native.connected,
          fileAccess,
          grants,
          sessions,
          ...(pendingPairing ? { pendingPairing } : {}),
        };
      }

      case "revokeGrant": {
        this.#assertTrustedSender(sender, ["manage.html"]);
        const grantId = readSafeMessageString(message["grantId"]);
        if (!grantId) {
          throw new Error("Missing grant id");
        }
        const synced = await this.#revokeGrantAndNotify(
          grantId,
          "Revoked by user",
        );
        return { revoked: true, synced };
      }

      case "startHumanTakeover": {
        this.#assertTrustedSender(sender, ["manage.html", "popup.html"]);
        const sessionId = readSafeMessageString(message["sessionId"]);
        if (!sessionId) {
          throw new Error("Missing session id");
        }
        const rawGrantId = readSafeMessageString(message["grantId"]);
        const expectedGrantId = rawGrantId || undefined;
        const rawDuration = message["durationSec"];
        if (rawDuration !== undefined && typeof rawDuration !== "number") {
          throw new Error("durationSec must be a number");
        }
        const rawAutoResume = message["autoResume"];
        if (rawAutoResume !== undefined && typeof rawAutoResume !== "boolean") {
          throw new Error("autoResume must be a boolean");
        }
        const rawFocusTab = message["focusTab"];
        if (rawFocusTab !== undefined && typeof rawFocusTab !== "boolean") {
          throw new Error("focusTab must be a boolean");
        }
        const takeover = await this.#broker.startHumanTakeover(sessionId, {
          expectedGrantId,
          durationSec: rawDuration,
          autoResume: rawAutoResume,
          focusTab: rawFocusTab,
        });
        return { takeover };
      }

      case "extendHumanTakeover": {
        this.#assertTrustedSender(sender, ["manage.html", "popup.html"]);
        const sessionId = readSafeMessageString(message["sessionId"]);
        if (!sessionId) {
          throw new Error("Missing session id");
        }
        const rawGrantId = readSafeMessageString(message["grantId"]);
        const expectedGrantId = rawGrantId || undefined;
        const rawAddSec = message["addSec"];
        if (rawAddSec !== undefined && typeof rawAddSec !== "number") {
          throw new Error("addSec must be a number");
        }
        const takeover = await this.#broker.extendHumanTakeover(sessionId, {
          expectedGrantId,
          addSec: rawAddSec,
        });
        return { takeover };
      }

      case "setTakeoverAutoResume": {
        this.#assertTrustedSender(sender, ["manage.html", "popup.html"]);
        const sessionId = readSafeMessageString(message["sessionId"]);
        if (!sessionId) {
          throw new Error("Missing session id");
        }
        const rawGrantId = readSafeMessageString(message["grantId"]);
        const expectedGrantId = rawGrantId || undefined;
        const autoResume = message["autoResume"];
        if (typeof autoResume !== "boolean") {
          throw new Error("autoResume must be a boolean");
        }
        const takeover = await this.#broker.setTakeoverAutoResume(
          sessionId,
          autoResume,
          expectedGrantId,
        );
        return { takeover };
      }

      case "resumeHumanTakeover": {
        this.#assertTrustedSender(sender, ["manage.html", "popup.html"]);
        const sessionId = readSafeMessageString(message["sessionId"]);
        if (!sessionId) {
          throw new Error("Missing session id");
        }
        const rawGrantId = readSafeMessageString(message["grantId"]);
        const expectedGrantId = rawGrantId || undefined;
        const result = await this.#broker.resumeHumanTakeover(
          sessionId,
          expectedGrantId,
        );
        if (!result.resumed && result.error) {
          throw new Error(result.error);
        }
        return { ...result };
      }

      case "disconnectSession": {
        this.#assertTrustedSender(sender, ["manage.html", "popup.html"]);
        const sessionId = readSafeMessageString(message["sessionId"]);
        const rawGrantId = readSafeMessageString(message["grantId"]);
        const grantId = rawGrantId || undefined;
        const disconnected = sessionId
          ? this.#broker.disconnectSession(
              sessionId,
              "Disconnected by user",
              grantId,
            )
          : false;
        return { disconnected };
      }

      case "disconnectAllSessions": {
        this.#assertTrustedSender(sender, ["manage.html", "popup.html"]);
        this.#broker.disconnectAll("Disconnected by user");
        return { disconnected: true };
      }

      case "openManagePage": {
        this.#assertTrustedSender(sender, ["popup.html"]);
        await this.#openManageTab();
        return { opened: true };
      }

      case "openExtensionSettings": {
        this.#assertTrustedSender(sender, ["manage.html", "popup.html"]);
        await this.#api.tabs.create({
          url: `chrome://extensions/?id=${this.#api.runtime.id}`,
        });
        return { opened: true };
      }

      case "openPairingPage": {
        this.#assertTrustedSender(sender, ["manage.html", "popup.html"]);
        const requestId = readSafeMessageString(message["requestId"]);
        if (requestId) {
          await this.#openPairingTab(requestId);
        }
        return { opened: true };
      }

      case "keepalive":
        this.#assertTrustedSender(sender, [
          "connect.html",
          "pair.html",
          "manage.html",
          "popup.html",
        ]);
        return {};

      default:
        throw new Error(`Unsupported message type: ${String(type)}`);
    }
  }
}

if (typeof chrome !== "undefined" && chrome.runtime) {
  new LingerExtensionController(chrome);
}
