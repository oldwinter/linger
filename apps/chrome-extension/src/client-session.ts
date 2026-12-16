import {
  assertAllowedCdpMethod,
  assertAllowedNavigationUrl,
} from "./cdp-policy.js";
import type { RelayChannel } from "./channel.js";
import type { ChromeApi, ChromeDebuggee, ChromeTab } from "./chrome-types.js";
import { TAKEOVER_BLOCKED_ERROR } from "./constants.js";
import type { OwnedTab, OwnedTabSession } from "./owned-tab.js";
import type { TabGroupOptions } from "./tab-group-manager.js";
import type { TabRegistry } from "./tab-registry.js";

const MAX_TABS_REMOVE_BATCH = 64;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export interface ClientSessionOptions {
  readonly grantId: string;
  readonly clientName: string;
  readonly background: boolean;
  readonly tabGroup?: TabGroupOptions;
}

/**
 * Bridges one Playwright MCP relay channel to the set of Chrome tabs owned by
 * that Agent session.
 */
export class ClientSession implements OwnedTabSession {
  readonly options: ClientSessionOptions;
  readonly #api: ChromeApi;
  readonly #channel: RelayChannel;
  readonly #registry: TabRegistry;
  #pausedForTakeover = false;
  onClose?: () => void;

  constructor(
    api: ChromeApi,
    channel: RelayChannel,
    registry: TabRegistry,
    options: ClientSessionOptions,
  ) {
    this.#api = api;
    this.#channel = channel;
    this.#registry = registry;
    this.options = options;
    this.#channel.onCommand = (method, params) =>
      this.#handleCommand(method, params);
    this.#channel.onClose = () => this.onClose?.();
  }

  get closed(): boolean {
    return this.#channel.closed;
  }

  get pausedForTakeover(): boolean {
    return this.#pausedForTakeover;
  }

  setPausedForTakeover(paused: boolean): void {
    this.#pausedForTakeover = paused;
  }

  close(reason?: string): void {
    this.#channel.close(reason);
  }

  didInitialize(): void {
    this.#channel.sendEvent("extension.initialized", []);
  }

  tabClaimed(tab: ChromeTab): void {
    if (this.#pausedForTakeover) return;
    this.#channel.sendEvent("chrome.tabs.onCreated", [tab]);
  }

  tabReleased(tabId: number): void {
    this.debuggerDetached(tabId, "target_closed");
  }

  tabClosed(tabId: number, removeInfo: unknown): void {
    this.#channel.sendEvent("chrome.tabs.onRemoved", [tabId, removeInfo]);
  }

  debuggerDetached(tabId: number, reason: string): void {
    this.#channel.sendEvent("chrome.debugger.onDetach", [{ tabId }, reason]);
  }

  cdpEvent(source: ChromeDebuggee, method: string, params: unknown): void {
    if (this.#pausedForTakeover) return;
    this.#channel.sendEvent("chrome.debugger.onEvent", [
      source,
      method,
      params,
    ]);
  }

  userRequestedStop(): void {
    this.close("Stopped by user");
  }

  async #handleCommand(method: string, params: unknown[]): Promise<unknown> {
    if (this.#pausedForTakeover) {
      throw new Error(TAKEOVER_BLOCKED_ERROR);
    }
    switch (method) {
      case "chrome.debugger.attach": {
        const [rawTarget, requiredVersion] = params;
        if (
          typeof requiredVersion !== "string" ||
          requiredVersion.trim() === ""
        ) {
          throw new Error("Invalid debugger protocol version");
        }
        return await this.#ownedTab(rawTarget).attach(requiredVersion);
      }
      case "chrome.debugger.detach": {
        const [rawTarget] = params;
        return await this.#ownedTab(rawTarget).detach();
      }
      case "chrome.debugger.sendCommand": {
        const [rawTarget, cdpMethod, rawCdpParams] = params;
        if (typeof cdpMethod !== "string") {
          throw new Error("CDP method must be a string");
        }
        if (rawCdpParams !== undefined && !isPlainRecord(rawCdpParams)) {
          throw new Error("CDP params must be a JSON object");
        }
        const owned = this.#ownedTab(rawTarget);
        const sessionId = (rawTarget as ChromeDebuggee).sessionId;
        if (sessionId !== undefined && typeof sessionId !== "string") {
          throw new Error("CDP sessionId must be a string");
        }
        let effectiveCdpParams = rawCdpParams;
        if (
          cdpMethod === "Page.createIsolatedWorld" &&
          rawCdpParams !== undefined &&
          typeof rawCdpParams["worldName"] === "string" &&
          /^__playwright_utility_world_page@[a-f0-9]+$/u.test(
            rawCdpParams["worldName"],
          ) &&
          rawCdpParams["grantUniveralAccess"] === true &&
          rawCdpParams["grantUniversalAccess"] === undefined
        ) {
          // Playwright's CRPage requests grantUniveralAccess: true when
          // creating its utility world on already-loaded frames (e.g. dragged
          // tabs or post-takeover resume). Downgrade to false so same-origin
          // isolation stays strictly enforced while Playwright stays functional.
          effectiveCdpParams = {
            ...rawCdpParams,
            grantUniveralAccess: false,
          };
        }
        assertAllowedCdpMethod(cdpMethod, effectiveCdpParams);
        if (
          cdpMethod === "Target.setAutoAttach" &&
          effectiveCdpParams?.["autoAttach"] === true
        ) {
          // Chrome's default also attaches to shared targets. Use an explicit
          // allowlist and put a catch-all exclusion after narrower requests.
          const requested = effectiveCdpParams["filter"];
          effectiveCdpParams = {
            ...effectiveCdpParams,
            filter: [
              ...(Array.isArray(requested)
                ? requested
                : [{ type: "iframe" }, { type: "worker" }]),
              { exclude: true },
            ],
          };
        }
        return await owned.sendCommand(
          sessionId,
          cdpMethod,
          effectiveCdpParams,
        );
      }
      case "chrome.tabs.create": {
        const [rawInput] = params;
        if (rawInput !== undefined && !isPlainRecord(rawInput)) {
          throw new Error("tabs.create input must be an object");
        }
        const input = rawInput as
          | { url?: unknown; active?: unknown }
          | undefined;
        assertAllowedNavigationUrl(input?.url);
        if (input?.active !== undefined && typeof input.active !== "boolean") {
          throw new Error("tabs.create active option must be a boolean");
        }
        const url =
          typeof input?.url === "string" && input.url.trim() !== ""
            ? input.url
            : "about:blank";
        const createProps = {
          url,
          active: this.options.background ? false : input?.active,
        };
        const existingWindowId = this.#preferredWindowId();
        let tab: ChromeTab;
        if (existingWindowId !== undefined) {
          tab = await this.#api.tabs
            .create({ ...createProps, windowId: existingWindowId })
            .catch(() => this.#api.tabs.create(createProps));
        } else {
          tab = await this.#api.tabs.create(createProps);
        }
        if (this.#channel.closed || this.#pausedForTakeover) {
          if (tab.id !== undefined) {
            await this.#api.tabs.remove(tab.id).catch(() => {});
          }
          throw new Error(
            this.#pausedForTakeover
              ? TAKEOVER_BLOCKED_ERROR
              : "Session closed while creating tab",
          );
        }
        this.#registry.claim(tab, this, {
          announce: false,
          createdByExtension: true,
          grantId: this.options.grantId,
        });
        return tab;
      }
      case "chrome.tabs.remove": {
        const raw = params[0];
        const rawIds = Array.isArray(raw) ? raw : [raw];
        if (rawIds.length === 0 || rawIds.length > MAX_TABS_REMOVE_BATCH) {
          throw new Error("Invalid tab id list for tabs.remove");
        }
        const tabIds: number[] = [];
        for (const item of rawIds) {
          if (typeof item !== "number" || !Number.isInteger(item) || item < 0) {
            throw new Error("Tab id must be a non-negative integer");
          }
          this.#ownedTab({ tabId: item });
          tabIds.push(item);
        }
        return await this.#api.tabs.remove(tabIds);
      }
      default:
        throw new Error(`Unknown method: ${method}`);
    }
  }

  #preferredWindowId(): number | undefined {
    for (const tabId of this.#registry.tabIdsOf(this)) {
      const windowId = this.#registry.ownedTab(tabId)?.windowId;
      if (windowId !== undefined) return windowId;
    }
    return undefined;
  }

  #ownedTab(rawTarget: unknown): OwnedTab {
    const target = isPlainRecord(rawTarget)
      ? (rawTarget as ChromeDebuggee)
      : undefined;
    const tabId =
      typeof target?.tabId === "number" && Number.isInteger(target.tabId)
        ? target.tabId
        : undefined;
    const tab =
      tabId !== undefined &&
      target !== undefined &&
      target.targetId === undefined &&
      target.extensionId === undefined
        ? this.#registry.ownedTab(tabId)
        : undefined;
    if (tab?.session !== this) {
      const label = tabId !== undefined ? String(tabId) : "unknown";
      throw new Error(`Tab ${label} is not owned by this client`);
    }
    return tab;
  }
}
