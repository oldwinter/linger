import type {
  ChromeApi,
  ChromePort,
  ChromeTabGroupColor,
} from "./chrome-types.js";
import {
  KEEPALIVE_INTERVAL_MS,
  MAX_RELAY_PROTOCOL_VERSION,
  MIN_RELAY_PROTOCOL_VERSION,
  NATIVE_HOST_NAME,
  NATIVE_REQUEST_TIMEOUT_MS,
} from "./constants.js";

export interface PendingPairingSummary {
  readonly request_id: string;
  readonly code: string;
  readonly computer_id: string;
  readonly computer_name: string;
  readonly expires_at: string;
}

export interface NativeHelloResponse {
  readonly ok: boolean;
  readonly error_code?: string;
  readonly error?: string;
  readonly pending_pairing?: PendingPairingSummary;
  readonly revoked_grant_ids?: readonly string[];
}

export interface NativeInspectPairingResponse {
  readonly ok: boolean;
  readonly error_code?: string;
  readonly error?: string;
  readonly state?: string;
  readonly pairing?: PendingPairingSummary;
}

export interface NativePairingStatusResponse {
  readonly ok: boolean;
  readonly state?: string;
  readonly error_code?: string;
  readonly error?: string;
}

export interface NativeApprovePairingResponse {
  readonly ok: boolean;
  readonly error_code?: string;
  readonly error?: string;
  readonly grant_id?: string;
  readonly computer_id?: string;
  readonly computer_name?: string;
}

export interface NativeVerifyTicketResponse {
  readonly ok: boolean;
  readonly error_code?: string;
  readonly error?: string;
  readonly grant_id?: string;
  readonly computer_id?: string;
  readonly client_name?: string;
  readonly background?: boolean;
  readonly tab_group_title?: string;
  readonly tab_group_color?: ChromeTabGroupColor;
}

export interface NativeBasicResponse {
  readonly ok: boolean;
  readonly error_code?: string;
  readonly error?: string;
}

export interface NativeOpenPairingEvent {
  readonly event: "open_pairing";
  readonly computer_id?: string;
  readonly pairing: PendingPairingSummary;
}

export interface NativeAttachRelayEvent {
  readonly event: "attach_relay";
  readonly computer_id?: string;
  readonly grant_id: string;
  readonly ticket: string;
  readonly relay_url: string;
  readonly client_name: string;
  readonly background: boolean;
  readonly tab_group_title?: string;
  readonly tab_group_color?: ChromeTabGroupColor;
}

export interface NativeDisconnectGrantEvent {
  readonly event: "disconnect_grant";
  readonly computer_id?: string;
  readonly grant_id: string;
}

export type NativePushEvent =
  | NativeOpenPairingEvent
  | NativeAttachRelayEvent
  | NativeDisconnectGrantEvent;

export interface NativeGrantRef {
  readonly grant_id: string;
  readonly computer_id: string;
}

export interface NativeBridgeCallbacks {
  readonly onPushEvent: (event: NativePushEvent) => void;
}

/**
 * Manages Chrome Native Messaging communication with the local Linger Computer
 * host: one-shot requests for UI/cold-start flows and a lightweight persistent
 * subscription port for zero-focus-steal background relay pushes.
 */
export class NativeBridge {
  readonly #api: ChromeApi;
  readonly #callbacks: NativeBridgeCallbacks;
  #port: ChromePort | undefined;
  #keepaliveTimer: ReturnType<typeof setInterval> | undefined;
  #connected = false;
  #subscriptionPayload: Record<string, unknown> | undefined;
  #lastSentSubscriptionKey: string | undefined;

  constructor(api: ChromeApi, callbacks: NativeBridgeCallbacks) {
    this.#api = api;
    this.#callbacks = callbacks;
  }

  get connected(): boolean {
    return this.#connected;
  }

  async sendRequest<TResponse>(
    payload: Record<string, unknown>,
  ): Promise<TResponse> {
    return await new Promise<TResponse>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(new Error("NATIVE_HOST_TIMEOUT"));
      }, NATIVE_REQUEST_TIMEOUT_MS);

      try {
        this.#api.runtime.sendNativeMessage(
          NATIVE_HOST_NAME,
          {
            protocol_versions: [
              MIN_RELAY_PROTOCOL_VERSION,
              MAX_RELAY_PROTOCOL_VERSION,
            ],
            extension_id: this.#api.runtime.id,
            extension_version: this.#api.runtime.getManifest().version,
            ...payload,
          },
          (response) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            const runtimeError = this.#api.runtime.lastError?.message;
            if (runtimeError) {
              reject(new Error(runtimeError));
              return;
            }
            if (typeof response !== "object" || response === null) {
              reject(new Error("Empty native messaging response"));
              return;
            }
            resolve(response as TResponse);
          },
        );
      } catch (error) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error);
      }
    });
  }

  /**
   * Opens or refreshes the persistent Native Messaging subscription port so
   * the Daemon can push pairing prompts, background relay URLs, and revokes
   * directly into the service worker without spawning Chrome tabs.
   */
  ensureSubscribed(payload: {
    readonly installationId: string;
    readonly grantIds: readonly string[];
    readonly grants?: readonly NativeGrantRef[];
    readonly fileAccess: boolean;
  }): void {
    const grantRefs = payload.grants ? [...payload.grants] : [];
    this.#subscriptionPayload = {
      type: "subscribe",
      installation_id: payload.installationId,
      extension_id: this.#api.runtime.id,
      grant_ids: [...payload.grantIds],
      grants: grantRefs,
      file_access: payload.fileAccess,
      extension_version: this.#api.runtime.getManifest().version,
      protocol_versions: [
        MIN_RELAY_PROTOCOL_VERSION,
        MAX_RELAY_PROTOCOL_VERSION,
      ],
    };
    const nextKey = JSON.stringify({
      installationId: payload.installationId,
      grantIds: [...payload.grantIds].sort(),
      grants: [...grantRefs].sort((a, b) =>
        `${a.computer_id}:${a.grant_id}`.localeCompare(
          `${b.computer_id}:${b.grant_id}`,
        ),
      ),
      fileAccess: payload.fileAccess,
    });
    if (this.#port) {
      if (this.#connected && this.#lastSentSubscriptionKey === nextKey) {
        return;
      }
      try {
        this.#port.postMessage(this.#subscriptionPayload);
        this.#lastSentSubscriptionKey = nextKey;
        return;
      } catch {
        this.#teardownPort();
      }
    }
    this.#lastSentSubscriptionKey = nextKey;
    this.#openPort();
  }

  disconnectPort(): void {
    this.#subscriptionPayload = undefined;
    this.#teardownPort();
  }

  #openPort(): void {
    if (!this.#subscriptionPayload) return;
    let port: ChromePort;
    try {
      port = this.#api.runtime.connectNative(NATIVE_HOST_NAME);
    } catch {
      this.#setConnected(false);
      return;
    }
    this.#port = port;
    port.onMessage.addListener((raw) => {
      if (this.#port !== port) return;
      this.#handlePortMessage(raw);
    });
    port.onDisconnect.addListener(() => {
      if (this.#port === port) {
        this.#teardownPort();
      }
    });
    try {
      port.postMessage(this.#subscriptionPayload);
      this.#setConnected(true);
      this.#startKeepalive();
    } catch {
      this.#teardownPort();
    }
  }

  #handlePortMessage(raw: unknown): void {
    const event = parseNativePushEvent(raw);
    if (event) {
      this.#callbacks.onPushEvent(event);
    }
  }

  #startKeepalive(): void {
    if (this.#keepaliveTimer !== undefined) return;
    this.#keepaliveTimer = setInterval(() => {
      if (!this.#port) return;
      try {
        this.#port.postMessage({ type: "ping" });
      } catch {
        this.#teardownPort();
      }
    }, KEEPALIVE_INTERVAL_MS);
  }

  #teardownPort(): void {
    if (this.#keepaliveTimer !== undefined) {
      clearInterval(this.#keepaliveTimer);
      this.#keepaliveTimer = undefined;
    }
    const port = this.#port;
    this.#port = undefined;
    this.#lastSentSubscriptionKey = undefined;
    if (port) {
      try {
        port.disconnect();
      } catch {
        // Ignore already-closed ports.
      }
    }
    this.#setConnected(false);
  }

  #setConnected(connected: boolean): void {
    this.#connected = connected;
  }
}

const MAX_NATIVE_FIELD_LENGTH = 4_096;

function isSafeString(
  value: unknown,
  maxLength = MAX_NATIVE_FIELD_LENGTH,
): value is string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > maxLength
  ) {
    return false;
  }
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return false;
  }
  return true;
}

function optionalSafeString(
  value: unknown,
  maxLength = MAX_NATIVE_FIELD_LENGTH,
): string | undefined | null {
  if (value === undefined) return undefined;
  return isSafeString(value, maxLength) ? value : null;
}

function parseNativePushEvent(raw: unknown): NativePushEvent | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return undefined;
  }
  const message = raw as Record<string, unknown>;
  const eventName = message["event"];
  const computerId = optionalSafeString(message["computer_id"], 512);
  if (computerId === null) return undefined;

  if (eventName === "open_pairing") {
    const rawPairing = message["pairing"];
    if (
      typeof rawPairing !== "object" ||
      rawPairing === null ||
      Array.isArray(rawPairing)
    ) {
      return undefined;
    }
    const p = rawPairing as Record<string, unknown>;
    if (
      !isSafeString(p["request_id"], 512) ||
      !isSafeString(p["code"], 128) ||
      !isSafeString(p["computer_id"], 512) ||
      !isSafeString(p["computer_name"], 512) ||
      !isSafeString(p["expires_at"], 128)
    ) {
      return undefined;
    }
    return {
      event: "open_pairing",
      ...(computerId !== undefined ? { computer_id: computerId } : {}),
      pairing: {
        request_id: p["request_id"],
        code: p["code"],
        computer_id: p["computer_id"],
        computer_name: p["computer_name"],
        expires_at: p["expires_at"],
      },
    };
  }

  if (eventName === "attach_relay") {
    const tabGroupTitle = optionalSafeString(message["tab_group_title"], 256);
    const tabGroupColor = optionalSafeString(message["tab_group_color"], 32);
    if (
      tabGroupTitle === null ||
      tabGroupColor === null ||
      !isSafeString(message["grant_id"], 512) ||
      !isSafeString(message["ticket"], 2_048) ||
      !isSafeString(message["relay_url"], 4_096) ||
      !isSafeString(message["client_name"], 256) ||
      typeof message["background"] !== "boolean"
    ) {
      return undefined;
    }
    return {
      event: "attach_relay",
      ...(computerId !== undefined ? { computer_id: computerId } : {}),
      grant_id: message["grant_id"],
      ticket: message["ticket"],
      relay_url: message["relay_url"],
      client_name: message["client_name"],
      background: message["background"],
      ...(tabGroupTitle !== undefined
        ? { tab_group_title: tabGroupTitle }
        : {}),
      ...(tabGroupColor !== undefined
        ? { tab_group_color: tabGroupColor as ChromeTabGroupColor }
        : {}),
    };
  }

  if (eventName === "disconnect_grant") {
    if (!isSafeString(message["grant_id"], 512)) {
      return undefined;
    }
    return {
      event: "disconnect_grant",
      ...(computerId !== undefined ? { computer_id: computerId } : {}),
      grant_id: message["grant_id"],
    };
  }

  return undefined;
}
