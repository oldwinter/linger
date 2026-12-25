// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone, commit b2511c5411ecae7a0f8262b4f86868805a6c8c7c)
//
// Electron main-process coordinator for macOS trackpad haptics.
// Spawns the signed AppKit `linger-haptics` helper lazily on first valid pulse,
// recycles it after 60 s of inactivity, cleans up on suspend/quit/exit, and
// applies exponential backoff if the helper ever exits unexpectedly.

import { spawn, type SpawnOptions } from "node:child_process";
import { existsSync } from "node:fs";

import { z } from "zod";

import {
  DEFAULT_HAPTICS_MODE,
  HAPTICS_ALLOWED_PATTERNS,
  HAPTICS_IPC,
  HAPTICS_MAX_PULSES,
  HAPTICS_MAX_SEQUENCE_CHARS,
  HAPTICS_MAX_STEP_DELAY_MS,
  HAPTICS_MAX_TOTAL_DELAY_MS,
  HAPTICS_MODES,
  type HapticsMode,
  type HapticsStateSnapshot,
} from "../shared/haptics-api.js";
import type { Module, ModuleContext } from "./modules.js";

export const DEFAULT_HAPTICS_IDLE_TIMEOUT_MS = 60_000;
export const DEFAULT_HAPTICS_KILL_GRACE_MS = 1_000;
export const DEFAULT_HAPTICS_CRASH_BACKOFF_BASE_MS = 1_000;
export const DEFAULT_HAPTICS_CRASH_BACKOFF_MAX_MS = 30_000;
export const DEFAULT_HAPTICS_HEALTHY_UPTIME_MS = 10_000;

const ALLOWED_PATTERN_SET = new Set<string>(HAPTICS_ALLOWED_PATTERNS);
const ASCII_SEQUENCE_RE = /^[a-z0-9,]+$/;
const CANONICAL_DELAY_RE = /^(?:0|[1-9]\d{0,2})$/;

export function isValidHapticsSequence(raw: string): boolean {
  if (raw.length === 0 || raw.length > HAPTICS_MAX_SEQUENCE_CHARS) {
    return false;
  }
  if (!ASCII_SEQUENCE_RE.test(raw)) {
    return false;
  }

  const tokens = raw.split(",");
  if (tokens.length === 0) return false;

  let pulseCount = 0;
  let totalDelayMs = 0;
  let expectPulseOnly = true;

  for (const token of tokens) {
    if (token.length === 0) return false;
    if (ALLOWED_PATTERN_SET.has(token)) {
      pulseCount += 1;
      if (pulseCount > HAPTICS_MAX_PULSES) return false;
      expectPulseOnly = false;
      continue;
    }
    if (expectPulseOnly || !CANONICAL_DELAY_RE.test(token)) {
      return false;
    }
    const delayMs = Number(token);
    if (
      !Number.isInteger(delayMs) ||
      delayMs < 0 ||
      delayMs > HAPTICS_MAX_STEP_DELAY_MS
    ) {
      return false;
    }
    totalDelayMs += delayMs;
    if (totalDelayMs > HAPTICS_MAX_TOTAL_DELAY_MS) return false;
    expectPulseOnly = true;
  }

  return pulseCount >= 1 && !expectPulseOnly;
}

export const hapticsModeInput = z.enum(HAPTICS_MODES);

export const hapticsSequenceInput = z
  .string()
  .min(1)
  .max(HAPTICS_MAX_SEQUENCE_CHARS)
  .refine(isValidHapticsSequence, "Invalid haptics pulse sequence");

export interface HapticsChildStdinLike {
  readonly destroyed?: boolean;
  readonly writable?: boolean;
  write(chunk: string): boolean;
  end(): unknown;
  on?(event: "error", listener: (error: Error) => void): unknown;
}

export interface HapticsChildProcessLike {
  readonly stdin: HapticsChildStdinLike | null;
  readonly killed?: boolean;
  readonly exitCode?: number | null;
  once(
    event: "exit",
    listener: (code: number | null, signal: NodeJS.Signals | null) => void,
  ): unknown;
  once(event: "error", listener: (error: Error) => void): unknown;
  kill(signal?: NodeJS.Signals | number): boolean;
}

export type HapticsSpawnFn = (
  command: string,
  args: readonly string[],
  options: SpawnOptions,
) => HapticsChildProcessLike;

export interface HapticsLingerxOptions {
  readonly helperPath?: string;
  readonly platform?: NodeJS.Platform;
  readonly existsSync?: (targetPath: string) => boolean;
  readonly spawn?: HapticsSpawnFn;
  readonly idleTimeoutMs?: number;
  readonly killGraceMs?: number;
  readonly crashBackoffBaseMs?: number;
  readonly crashBackoffMaxMs?: number;
  readonly healthyUptimeMs?: number;
  readonly now?: () => number;
  readonly observeSuspend?: (listener: () => void) => () => void;
}

interface ActiveHelperHandle {
  readonly child: HapticsChildProcessLike;
  readonly spawnedAtMs: number;
  expectedExit: boolean;
  preserveBackoff: boolean;
  exited: boolean;
  killTimer: NodeJS.Timeout | undefined;
}

function sameSnapshot(
  a: HapticsStateSnapshot | undefined,
  b: HapticsStateSnapshot,
): boolean {
  return Boolean(a && a.supported === b.supported && a.mode === b.mode);
}

export class HapticsLingerxModule implements Module {
  readonly name = "Haptics";
  readonly dependsOn = ["Config"];

  readonly #helperPath: string | undefined;
  readonly #platform: NodeJS.Platform;
  readonly #existsSync: (targetPath: string) => boolean;
  readonly #spawn: HapticsSpawnFn;
  readonly #idleTimeoutMs: number;
  readonly #killGraceMs: number;
  readonly #crashBackoffBaseMs: number;
  readonly #crashBackoffMaxMs: number;
  readonly #healthyUptimeMs: number;
  readonly #now: () => number;
  readonly #observeSuspend: ((listener: () => void) => () => void) | undefined;

  #ctx: ModuleContext | undefined;
  #started = false;
  #stopped = false;
  #quitting = false;
  #active: ActiveHelperHandle | undefined;
  #idleTimer: NodeJS.Timeout | undefined;
  #consecutiveCrashes = 0;
  #nextSpawnAllowedAtMs = 0;
  #lastEmitted: HapticsStateSnapshot | undefined;
  readonly #unsubscribe: (() => void)[] = [];

  constructor(options: HapticsLingerxOptions = {}) {
    this.#helperPath = options.helperPath;
    this.#platform = options.platform ?? process.platform;
    this.#existsSync = options.existsSync ?? existsSync;
    this.#spawn =
      options.spawn ??
      ((command, args, spawnOptions) =>
        spawn(command, args, { ...spawnOptions, windowsHide: true }));
    this.#idleTimeoutMs = Math.max(
      1,
      options.idleTimeoutMs ?? DEFAULT_HAPTICS_IDLE_TIMEOUT_MS,
    );
    this.#killGraceMs = Math.max(
      0,
      options.killGraceMs ?? DEFAULT_HAPTICS_KILL_GRACE_MS,
    );
    this.#crashBackoffBaseMs = Math.max(
      1,
      options.crashBackoffBaseMs ?? DEFAULT_HAPTICS_CRASH_BACKOFF_BASE_MS,
    );
    this.#crashBackoffMaxMs = Math.max(
      this.#crashBackoffBaseMs,
      options.crashBackoffMaxMs ?? DEFAULT_HAPTICS_CRASH_BACKOFF_MAX_MS,
    );
    this.#healthyUptimeMs = Math.max(
      0,
      options.healthyUptimeMs ?? DEFAULT_HAPTICS_HEALTHY_UPTIME_MS,
    );
    this.#now = options.now ?? (() => Date.now());
    this.#observeSuspend = options.observeSuspend;
  }

  async start(ctx: ModuleContext): Promise<void> {
    this.#ctx = ctx;
    this.#started = true;
    this.#stopped = false;
    this.#quitting = false;
    this.#consecutiveCrashes = 0;
    this.#nextSpawnAllowedAtMs = 0;
    this.#lastEmitted = undefined;

    this.#unsubscribe.push(
      ctx.bus.on("power.suspend", () => {
        this.handleSuspend();
      }),
    );

    if (this.#observeSuspend) {
      this.#unsubscribe.push(
        this.#observeSuspend(() => {
          this.handleSuspend();
        }),
      );
    }
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    this.#started = false;
    this.#quitting = true;
    this.#teardownHelper(false);
    for (const off of this.#unsubscribe.splice(0)) off();
    this.#ctx = undefined;
  }

  prepareQuit(): void {
    this.#quitting = true;
    this.#teardownHelper(false);
  }

  /**
   * Synchronous last-resort teardown for `process.once("exit")`, closing stdin
   * and sending SIGTERM if the child has not exited yet.
   */
  disposeSync(): void {
    this.#quitting = true;
    this.#teardownHelper(true);
  }

  handleSuspend(): void {
    this.#teardownHelper(false);
  }

  isRunning(): boolean {
    return this.#active !== undefined;
  }

  snapshot(): HapticsStateSnapshot {
    if (this.#platform !== "darwin") {
      return { supported: false, mode: "off" };
    }
    const supported = this.#isHelperAvailable();
    const mode = this.#ctx?.config.get().hapticsMode ?? DEFAULT_HAPTICS_MODE;
    return { supported, mode };
  }

  setMode(rawMode: HapticsMode): HapticsStateSnapshot {
    const mode = hapticsModeInput.parse(rawMode);
    if (this.#platform !== "darwin") {
      return this.snapshot();
    }
    this.#ctx?.config.update({ hapticsMode: mode });
    if (mode === "off") {
      this.#teardownHelper(false);
    } else {
      this.#consecutiveCrashes = 0;
      this.#nextSpawnAllowedAtMs = 0;
    }
    this.#emitIfChanged();
    return this.snapshot();
  }

  /**
   * Fire-and-forget pulse trigger. Enforces platform, mode, strict whitelist
   * validation, binary presence, and crash backoff before lazily spawning and
   * writing a single validated line to the helper's stdin.
   */
  tick(rawSequence: unknown): boolean {
    if (this.#platform !== "darwin") return false;
    if (!this.#started || this.#stopped || this.#quitting) return false;
    const mode = this.#ctx?.config.get().hapticsMode ?? DEFAULT_HAPTICS_MODE;
    if (mode === "off") return false;

    const parsed = hapticsSequenceInput.safeParse(rawSequence);
    if (!parsed.success) return false;

    const handle = this.#ensureHelper();
    if (!handle) return false;

    const stdin = handle.child.stdin;
    if (!stdin || stdin.destroyed === true || stdin.writable === false) {
      this.#teardownHelper(false);
      return false;
    }

    try {
      stdin.write(`${parsed.data}\n`);
    } catch {
      this.#recordUnexpectedFailure(handle, "stdin_write_failed");
      return false;
    }

    this.#resetIdleTimer();
    return true;
  }

  #isHelperAvailable(): boolean {
    if (!this.#helperPath) return false;
    try {
      return this.#existsSync(this.#helperPath);
    } catch {
      return false;
    }
  }

  #ensureHelper(): ActiveHelperHandle | undefined {
    if (this.#active && !this.#active.exited) {
      return this.#active;
    }
    const now = this.#now();
    if (now < this.#nextSpawnAllowedAtMs) {
      return undefined;
    }
    if (!this.#helperPath || !this.#isHelperAvailable()) {
      return undefined;
    }

    let child: HapticsChildProcessLike;
    try {
      child = this.#spawn(this.#helperPath, [], {
        stdio: ["pipe", "ignore", "ignore"],
        windowsHide: true,
      });
    } catch (error) {
      this.#applyCrashBackoff(
        error instanceof Error ? error.message : String(error),
      );
      return undefined;
    }

    const handle: ActiveHelperHandle = {
      child,
      spawnedAtMs: now,
      expectedExit: false,
      preserveBackoff: false,
      exited: false,
      killTimer: undefined,
    };
    this.#active = handle;

    child.stdin?.on?.("error", () => {
      // Ignore transient EPIPE when the helper exits concurrently with a write.
    });

    child.once("error", (error) => {
      this.#handleChildExit(handle, null, null, error.message);
    });

    child.once("exit", (code, signal) => {
      this.#handleChildExit(handle, code, signal);
    });

    return handle;
  }

  #handleChildExit(
    handle: ActiveHelperHandle,
    code: number | null,
    signal: NodeJS.Signals | null,
    spawnError?: string,
  ): void {
    if (handle.exited) return;
    handle.exited = true;
    if (handle.killTimer) {
      clearTimeout(handle.killTimer);
      handle.killTimer = undefined;
    }
    if (this.#active === handle) {
      this.#active = undefined;
      this.#clearIdleTimer();
    }

    if (handle.preserveBackoff) {
      return;
    }
    if (handle.expectedExit || this.#stopped || this.#quitting) {
      this.#consecutiveCrashes = 0;
      this.#nextSpawnAllowedAtMs = 0;
      return;
    }

    const uptimeMs = Math.max(0, this.#now() - handle.spawnedAtMs);
    if (uptimeMs >= this.#healthyUptimeMs) {
      this.#consecutiveCrashes = 0;
    }
    this.#applyCrashBackoff(
      spawnError ?? `exit code=${String(code)} signal=${String(signal)}`,
    );
  }

  #recordUnexpectedFailure(handle: ActiveHelperHandle, reason: string): void {
    if (this.#active === handle) {
      this.#active = undefined;
      this.#clearIdleTimer();
    }
    handle.preserveBackoff = true;
    handle.expectedExit = true;
    try {
      handle.child.stdin?.end();
    } catch {
      // Best-effort cleanup.
    }
    try {
      if (!handle.exited && !handle.child.killed) {
        handle.child.kill("SIGTERM");
      }
    } catch {
      // Best-effort cleanup.
    }
    this.#applyCrashBackoff(reason);
  }

  #applyCrashBackoff(reason: string): void {
    this.#consecutiveCrashes += 1;
    const delayMs = Math.min(
      this.#crashBackoffMaxMs,
      this.#crashBackoffBaseMs *
        2 ** Math.min(10, this.#consecutiveCrashes - 1),
    );
    this.#nextSpawnAllowedAtMs = this.#now() + delayMs;
    this.#ctx?.log.warn("haptics.helper_backoff", {
      consecutiveCrashes: this.#consecutiveCrashes,
      backoffMs: delayMs,
      reason,
    });
  }

  #resetIdleTimer(): void {
    this.#clearIdleTimer();
    this.#idleTimer = setTimeout(() => {
      this.#idleTimer = undefined;
      this.#teardownHelper(false);
    }, this.#idleTimeoutMs);
    this.#idleTimer.unref?.();
  }

  #clearIdleTimer(): void {
    if (!this.#idleTimer) return;
    clearTimeout(this.#idleTimer);
    this.#idleTimer = undefined;
  }

  #teardownHelper(immediateKill: boolean): void {
    this.#clearIdleTimer();
    const handle = this.#active;
    if (!handle) return;
    this.#active = undefined;
    handle.expectedExit = true;
    if (handle.killTimer) {
      clearTimeout(handle.killTimer);
      handle.killTimer = undefined;
    }

    try {
      if (handle.child.stdin && handle.child.stdin.destroyed !== true) {
        handle.child.stdin.end();
      }
    } catch {
      // Best-effort EOF signal so the Swift helper exits 0 cleanly.
    }

    if (handle.exited) return;

    if (immediateKill || this.#killGraceMs === 0) {
      try {
        if (!handle.child.killed) {
          handle.child.kill("SIGTERM");
        }
      } catch {
        // Best-effort process cleanup.
      }
      return;
    }

    handle.killTimer = setTimeout(() => {
      handle.killTimer = undefined;
      if (handle.exited || handle.child.killed) return;
      try {
        handle.child.kill("SIGTERM");
      } catch {
        // Best-effort fallback kill if stdin EOF did not exit promptly.
      }
    }, this.#killGraceMs);
    handle.killTimer.unref?.();
  }

  #emitIfChanged(): void {
    const next = this.snapshot();
    if (sameSnapshot(this.#lastEmitted, next)) return;
    this.#lastEmitted = next;
    this.#ctx?.bus.emit("haptics.changed", next);
  }
}

function fallbackHapticsSnapshot(
  ctx: ModuleContext,
  platform: NodeJS.Platform = process.platform,
): HapticsStateSnapshot {
  if (platform !== "darwin") {
    return { supported: false, mode: "off" };
  }
  return {
    supported: false,
    mode: ctx.config.get().hapticsMode ?? DEFAULT_HAPTICS_MODE,
  };
}

export interface HapticsIpcOptions {
  readonly ctx: ModuleContext;
  readonly haptics: HapticsLingerxModule | undefined;
  readonly handleMainFrame: (
    channel: string,
    handler: (...args: unknown[]) => unknown,
  ) => void;
  readonly sendToWindow: (channel: string, payload: unknown) => void;
  readonly platform?: NodeJS.Platform;
}

export function registerHapticsIpc(options: HapticsIpcOptions): () => void {
  const {
    ctx,
    haptics,
    handleMainFrame,
    sendToWindow,
    platform = process.platform,
  } = options;

  handleMainFrame(HAPTICS_IPC.hapticsGetState, () =>
    haptics ? haptics.snapshot() : fallbackHapticsSnapshot(ctx, platform),
  );

  handleMainFrame(HAPTICS_IPC.hapticsSetMode, (rawMode) => {
    const mode = hapticsModeInput.parse(rawMode);
    if (haptics) {
      return haptics.setMode(mode);
    }
    if (platform !== "darwin") {
      return fallbackHapticsSnapshot(ctx, platform);
    }
    ctx.config.update({ hapticsMode: mode });
    const next = fallbackHapticsSnapshot(ctx, platform);
    sendToWindow(HAPTICS_IPC.hapticsStateEvent, next);
    return next;
  });

  handleMainFrame(HAPTICS_IPC.hapticsTick, (rawSequence) => {
    haptics?.tick(rawSequence);
  });

  const offBus = ctx.bus.on("haptics.changed", (state) => {
    sendToWindow(HAPTICS_IPC.hapticsStateEvent, state);
  });

  return () => {
    offBus();
  };
}
