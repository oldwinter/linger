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

export type WatchPipPolicySender = (
  patch: WatchPipDaemonPolicyPatch,
) => Promise<boolean>;

export class WatchPipPolicySyncer {
  readonly #send: WatchPipPolicySender;
  #lastSignature: string | undefined;
  #sendSeq = 0;

  constructor(send: WatchPipPolicySender) {
    this.#send = send;
  }

  sync(input: WatchPipPolicySyncInput, force = false): boolean {
    const payload = buildWatchPipPolicyPayload(input);
    const signature = JSON.stringify(payload);
    if (!force && signature === this.#lastSignature) {
      return false;
    }
    const seq = ++this.#sendSeq;
    this.#lastSignature = signature;
    const clearIfCurrent = (): void => {
      if (this.#sendSeq === seq && this.#lastSignature === signature) {
        this.#lastSignature = undefined;
      }
    };
    try {
      const result = this.#send(payload);
      void Promise.resolve(result).then(
        (delivered) => {
          // Clear cached signature when the daemon is offline or rejects the
          // update (resolved false) so the next reconcile or reconnect replays.
          if (delivered !== true) {
            clearIfCurrent();
          }
        },
        () => {
          clearIfCurrent();
        },
      );
    } catch {
      clearIfCurrent();
    }
    return true;
  }

  reset(): void {
    this.#sendSeq += 1;
    this.#lastSignature = undefined;
  }
}
