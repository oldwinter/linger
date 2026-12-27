// Pure cross-platform CUA Watch PiP feed governor (Alma A9 Phase 2).
// Enforces the Alma-inspired 3 fps ceiling, 1200ms keyboard/mouse action
// yield pause, and 4s frame watchdog degradation timeout with zero runtime
// Electron imports.
// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone,
// ref b2511c5411ecae7a0f8262b4f86868805a6c8c7c).

import type { OpenKitchenFeedStatus } from "../../shared/open-kitchen-api.js";

export const CUA_PIP_MAX_FPS = 3;
export const CUA_PIP_MIN_FRAME_INTERVAL_MS = Math.ceil(1_000 / CUA_PIP_MAX_FPS);
export const CUA_PIP_INPUT_YIELD_MS = 1_200;
export const CUA_PIP_WATCHDOG_TIMEOUT_MS = 4_000;

export function parseMacOSMajorVersion(version: string | undefined): number {
  if (!version) return 0;
  const trimmed = version.trim();
  if (!/^\d+(?:\.\d+)*$/u.test(trimmed)) return 0;
  const head = trimmed.split(".")[0] ?? "";
  const parsed = Number.parseInt(head, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

/**
 * Returns true only on macOS 14.0+ where native ScreenCaptureKit
 * FloatingPIP.swift is supported. Windows, Linux, macOS < 14, and unknown or
 * unparseable versions fail closed to false so CUA sessions route into the
 * throttled WatchPipModule stack.
 */
export function isMacOSNativePipCapable(
  platform: string,
  systemVersion?: string,
): boolean {
  if (platform !== "darwin") return false;
  return parseMacOSMajorVersion(systemVersion) >= 14;
}

export interface CuaFeedEvaluateInput {
  readonly sessionId: string;
  readonly incomingFrameSeq: number;
  readonly incomingFrameDataUrl?: string;
  readonly daemonFeedStatus?: OpenKitchenFeedStatus;
  readonly daemonFeedDegraded?: boolean;
  readonly daemonInputYieldUntil?: string;
  readonly watching: boolean;
  readonly privacySuppressed: boolean;
}

export interface CuaFeedEvaluateResult {
  readonly frameDataUrl?: string;
  readonly frameAccepted: boolean;
  readonly throttled: boolean;
  readonly feedStatus: OpenKitchenFeedStatus;
  readonly feedDegraded: boolean;
  readonly inputYieldActive: boolean;
  readonly nextWatchdogAt?: number;
}

interface CuaSessionFeedState {
  lastAcceptedFrameAt?: number;
  lastAcceptedFrameSeq: number;
  minAcceptedFrameSeq?: number;
  lastAcceptedFrameDataUrl?: string;
  watchStartedAt?: number;
  inputYieldUntil: number;
}

function parseIsoTimeMs(iso: string | undefined): number {
  if (!iso) return 0;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}

export class CuaPipFeedGovernor {
  readonly #sessions = new Map<string, CuaSessionFeedState>();

  #ensure(sessionId: string): CuaSessionFeedState {
    let state = this.#sessions.get(sessionId);
    if (!state) {
      state = {
        lastAcceptedFrameSeq: 0,
        inputYieldUntil: 0,
      };
      this.#sessions.set(sessionId, state);
    }
    return state;
  }

  onWatchStarted(sessionId: string, nowMs: number): void {
    const state = this.#ensure(sessionId);
    if (state.watchStartedAt === undefined) {
      state.watchStartedAt = nowMs;
    }
  }

  onWatchStopped(sessionId: string): void {
    const state = this.#sessions.get(sessionId);
    if (!state) return;
    state.watchStartedAt = undefined;
  }

  noteInputActivity(sessionId: string, nowMs: number): void {
    const state = this.#ensure(sessionId);
    state.inputYieldUntil = Math.max(
      state.inputYieldUntil,
      nowMs + CUA_PIP_INPUT_YIELD_MS,
    );
  }

  purgeFrames(sessionId?: string, floorSeq?: number): void {
    if (sessionId) {
      const state = this.#ensure(sessionId);
      const barrier = Math.max(
        state.minAcceptedFrameSeq ?? 0,
        state.lastAcceptedFrameSeq,
        floorSeq ?? 0,
      );
      state.minAcceptedFrameSeq = barrier;
      state.lastAcceptedFrameDataUrl = undefined;
      return;
    }
    for (const state of this.#sessions.values()) {
      const barrier = Math.max(
        state.minAcceptedFrameSeq ?? 0,
        state.lastAcceptedFrameSeq,
        floorSeq ?? 0,
      );
      state.minAcceptedFrameSeq = barrier;
      state.lastAcceptedFrameDataUrl = undefined;
    }
  }

  removeSession(sessionId: string): void {
    this.#sessions.delete(sessionId);
  }

  clear(): void {
    this.#sessions.clear();
  }

  evaluate(input: CuaFeedEvaluateInput, nowMs: number): CuaFeedEvaluateResult {
    const state = this.#ensure(input.sessionId);

    const daemonYieldMs = parseIsoTimeMs(input.daemonInputYieldUntil);
    if (daemonYieldMs > state.inputYieldUntil) {
      state.inputYieldUntil = daemonYieldMs;
    }

    if (input.privacySuppressed) {
      state.minAcceptedFrameSeq = Math.max(
        state.minAcceptedFrameSeq ?? 0,
        state.lastAcceptedFrameSeq,
        input.incomingFrameSeq,
      );
      state.lastAcceptedFrameDataUrl = undefined;
      return {
        frameAccepted: false,
        throttled: false,
        feedStatus: "paused",
        feedDegraded: false,
        inputYieldActive: false,
      };
    }

    if (input.watching && state.watchStartedAt === undefined) {
      state.watchStartedAt = nowMs;
    }

    const inputYieldActive =
      nowMs < state.inputYieldUntil || input.daemonFeedStatus === "input_yield";

    let frameAccepted = false;
    let throttled = false;

    const passesPurgeBarrier =
      state.minAcceptedFrameSeq === undefined ||
      input.incomingFrameSeq > state.minAcceptedFrameSeq;
    const isFreshFrame =
      input.incomingFrameSeq > state.lastAcceptedFrameSeq ||
      state.lastAcceptedFrameDataUrl === undefined;

    if (
      input.incomingFrameDataUrl &&
      !inputYieldActive &&
      passesPurgeBarrier &&
      isFreshFrame
    ) {
      const elapsedSinceLast =
        state.lastAcceptedFrameAt !== undefined
          ? nowMs - state.lastAcceptedFrameAt
          : CUA_PIP_MIN_FRAME_INTERVAL_MS;
      if (elapsedSinceLast >= CUA_PIP_MIN_FRAME_INTERVAL_MS) {
        state.lastAcceptedFrameAt = nowMs;
        state.lastAcceptedFrameSeq = Math.max(
          state.lastAcceptedFrameSeq,
          input.incomingFrameSeq,
        );
        state.lastAcceptedFrameDataUrl = input.incomingFrameDataUrl;
        frameAccepted = true;
      } else {
        throttled = true;
      }
    }

    if (inputYieldActive) {
      return {
        ...(state.lastAcceptedFrameDataUrl
          ? { frameDataUrl: state.lastAcceptedFrameDataUrl }
          : {}),
        frameAccepted,
        throttled,
        feedStatus: "input_yield",
        feedDegraded: false,
        inputYieldActive: true,
        ...(state.inputYieldUntil > nowMs
          ? { nextWatchdogAt: state.inputYieldUntil }
          : {}),
      };
    }

    let feedDegraded = Boolean(input.daemonFeedDegraded);
    let feedStatus: OpenKitchenFeedStatus = input.daemonFeedStatus ?? "live";
    let nextWatchdogAt: number | undefined;

    if (frameAccepted) {
      feedDegraded = false;
      feedStatus = "live";
    }

    if (input.watching) {
      const refTime =
        state.lastAcceptedFrameAt ?? state.watchStartedAt ?? nowMs;
      const sinceFrame = nowMs - refTime;
      if (sinceFrame >= CUA_PIP_WATCHDOG_TIMEOUT_MS) {
        feedDegraded = true;
        feedStatus = "watchdog_timeout";
      } else {
        nextWatchdogAt = refTime + CUA_PIP_WATCHDOG_TIMEOUT_MS;
      }
    }

    return {
      ...(state.lastAcceptedFrameDataUrl
        ? { frameDataUrl: state.lastAcceptedFrameDataUrl }
        : {}),
      frameAccepted,
      throttled,
      feedStatus,
      feedDegraded,
      inputYieldActive: false,
      ...(nextWatchdogAt !== undefined ? { nextWatchdogAt } : {}),
    };
  }
}
