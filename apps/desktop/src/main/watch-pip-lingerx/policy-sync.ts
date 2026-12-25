// Pure unified Watch PiP policy payload builder & deduplicating syncer for
// macOS native FloatingPIP.swift and Local Computer Daemon coordination.
// Zero runtime Electron imports.
// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone,
// ref b2511c5411ecae7a0f8262b4f86868805a6c8c7c).

import type {
  WatchPipDaemonPolicyPatch,
  WatchPipScreenRect,
} from "../../shared/open-kitchen-api.js";
import type {
  WatchPipPreferences,
  WatchPipPrivacyReason,
} from "../../shared/watch-pip-api.js";

export interface WatchPipPolicySyncInput {
  readonly preferences: WatchPipPreferences;
  readonly locked: boolean;
  readonly privacyVeil: boolean;
  readonly privacyReason?: WatchPipPrivacyReason;
  readonly airgapPaused: boolean;
  readonly watchPipVisible: boolean;
  readonly watchPipBounds?: WatchPipScreenRect;
  readonly nativePipCapable: boolean;
}

export function buildWatchPipPolicyPayload(
  input: WatchPipPolicySyncInput,
): WatchPipDaemonPolicyPatch {
  const validBounds =
    input.watchPipVisible &&
    input.watchPipBounds &&
    Number.isFinite(input.watchPipBounds.x) &&
    Number.isFinite(input.watchPipBounds.y) &&
    input.watchPipBounds.width > 0 &&
    input.watchPipBounds.height > 0
      ? {
          x: Math.round(input.watchPipBounds.x),
          y: Math.round(input.watchPipBounds.y),
          width: Math.round(input.watchPipBounds.width),
          height: Math.round(input.watchPipBounds.height),
        }
      : undefined;

  return {
    autoShow: input.preferences.autoShow,
    alwaysOnTop: input.preferences.alwaysOnTop,
    hideInFullscreen: input.preferences.hideInFullscreen,
    contentProtection: input.preferences.contentProtection,
    locked: input.locked,
    privacyVeil: input.privacyVeil || input.locked,
    privacyReason: input.locked ? "locked" : (input.privacyReason ?? ""),
    airgapPaused: input.airgapPaused,
    watchPipVisible: Boolean(validBounds),
    ...(validBounds ? { avoidRect: validBounds } : { clearAvoidRect: true }),
    nativePipCapable: input.nativePipCapable,
  };
}

export class WatchPipPolicySyncer {
  readonly #send: (patch: WatchPipDaemonPolicyPatch) => Promise<unknown> | void;
  #lastSignature: string | undefined;

  constructor(
    send: (patch: WatchPipDaemonPolicyPatch) => Promise<unknown> | void,
  ) {
    this.#send = send;
  }

  sync(input: WatchPipPolicySyncInput, force = false): boolean {
    const payload = buildWatchPipPolicyPayload(input);
    const signature = JSON.stringify(payload);
    if (!force && signature === this.#lastSignature) {
      return false;
    }
    this.#lastSignature = signature;
    try {
      const result = this.#send(payload);
      if (result && typeof (result as Promise<void>).catch === "function") {
        void (result as Promise<void>).catch(() => {
          // Clear cached signature on transient daemon errors so the next
          // reconcile retries delivery.
          if (this.#lastSignature === signature) {
            this.#lastSignature = undefined;
          }
        });
      }
    } catch {
      if (this.#lastSignature === signature) {
        this.#lastSignature = undefined;
      }
    }
    return true;
  }

  reset(): void {
    this.#lastSignature = undefined;
  }
}
