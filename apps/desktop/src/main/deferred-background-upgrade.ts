import type {
  DeferredBackgroundUpgradeMode,
  DeferredBackgroundUpgradePhase,
  DeferredBackgroundUpgradeState,
} from "../shared/api.js";
import type { ComputerDaemonModule } from "./computer-daemon.js";
import { redactDiagnostics } from "./diagnostics-redaction.js";
import type { Module, ModuleContext } from "./modules.js";

export type DeferredUpgradeComponent = "backend" | "daemon" | "seed";

export const DEFAULT_DEFERRED_UPGRADE_IDLE_DEBOUNCE_MS = 30_000;
export const DEFAULT_DEFERRED_UPGRADE_DRAIN_SETTLE_MS = 250;
const VOICE_RECHECK_MIN_MS = 5_000;
const COMPONENT_ORDER: readonly DeferredUpgradeComponent[] = [
  "backend",
  "daemon",
  "seed",
];

export interface DeferredBackgroundUpgradeOptions {
  /** Natural-idle quiet window after active work reaches 0 before switching (default 30 s). */
  readonly idleDebounceMs?: number;
  /** Short settle window after active work reaches 0 in manual draining mode (default 250 ms). */
  readonly drainSettleMs?: number;
  /** Voice idle predicate; active voice sessions delay automatic switching. */
  readonly isVoiceIdle?: () => boolean | Promise<boolean>;
  /** Applies a deferred Shell source/backend upgrade via `LocalServer`. */
  readonly applyDeferredBackendUpgrade?: () => Promise<void>;
  /** Rotates the attached outdated daemon binary to the expected staged binary. */
  readonly rotateDaemonBinary?: () => Promise<void>;
  /** Commits a deferred Shell seed descriptor in `BundleStore`. */
  readonly commitDeferredSeed?: (targetVersion?: string) => Promise<void>;
  /** Triggered after the atomic switch completes (e.g. cleanup old bundles & reload UI). */
  readonly onSwitchCompleted?: (info: {
    readonly targetVersion?: string;
    readonly components: readonly DeferredUpgradeComponent[];
  }) => Promise<void> | void;
  /** Clock seam for deterministic unit tests. */
  readonly now?: () => number;
}

/**
 * Coordinates deferred background service and daemon upgrades after a
 * zero-interrupt Desktop Shell restart.
 *
 * By default runs in `"natural_idle"` mode: new Agent turns continue executing
 * on the compatible older backend/daemon without blocking. Once both
 * `running === 0 && modelInvokes === 0` and voice is idle for `idleDebounceMs`
 * (default 30 s), it atomically rotates backend + daemon + seed, lifts the
 * cleanup hold, and reloads the UI if the backend switched.
 *
 * Users can also explicitly request:
 *  - `requestDrainAndSwitch()`: enters `"draining"` mode (`drain_enter`) so no
 *    new tasks enter and switches as soon as in-flight tasks finish;
 *  - `forceSwitchNow()`: interrupts active work with structured `update_install`
 *    (preserving TeamHub `InterruptedTaskWatchdog` recovery) and switches at once.
 */
export class DeferredBackgroundUpgradeCoordinator implements Module {
  readonly name = "DeferredBackgroundUpgrade";
  readonly dependsOn = ["Config", "ComputerDaemon"];
  readonly startAfter = ["BundleStore"];

  readonly #options: DeferredBackgroundUpgradeOptions;
  #ctx: ModuleContext | undefined;
  #stopped = false;
  #phase: DeferredBackgroundUpgradePhase = "idle";
  #mode: DeferredBackgroundUpgradeMode = "natural_idle";
  #runningVersion: string | undefined;
  #targetVersion: string | undefined;
  #error: string | undefined;
  #debounceEndsAt: string | undefined;
  #debounceTimer: NodeJS.Timeout | undefined;
  #switchPromise: Promise<boolean> | undefined;
  #switchForced = false;
  #pendingForceWaiters = 0;
  #drainGeneration = 0;
  #drainFenceArmed = false;
  readonly #pending = new Set<DeferredUpgradeComponent>();
  readonly #unsubscribe: (() => void)[] = [];

  constructor(options: DeferredBackgroundUpgradeOptions = {}) {
    this.#options = options;
  }

  async start(ctx: ModuleContext): Promise<void> {
    this.#ctx = ctx;
    this.#stopped = false;
    for (const off of this.#unsubscribe.splice(0)) off();

    const onActivityChanged = (): void => {
      this.#onActivityChanged();
    };
    const onDaemonRotationPending = (): void => {
      const daemon = this.#daemon();
      if (!daemon?.pendingBinaryRotation()) return;
      this.registerPending({
        component: "daemon",
        ...(daemon.attachedAppVersion()
          ? { runningVersion: daemon.attachedAppVersion() }
          : {}),
        ...(daemon.expectedAppVersion()
          ? { targetVersion: daemon.expectedAppVersion() }
          : {}),
      });
    };

    this.#unsubscribe.push(
      ctx.bus.on("runtime.activity", onActivityChanged),
      ctx.bus.on("runtime.model_activity", onActivityChanged),
      ctx.bus.on("computer.binary_rotation_pending", onDaemonRotationPending),
    );

    // Sync any daemon binary rotation that was already detected during initial attach.
    onDaemonRotationPending();
    // Re-evaluate any components (such as deferred BundleStore seed) that were
    // registered before this coordinator started so timers and UI state reflect
    // the real live daemon activity count.
    if (this.#pending.size > 0) {
      this.#evaluateSchedule();
      this.#emitChanged();
    }
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    this.#clearDebounceTimer();
    this.#releaseDrainFence();
    for (const off of this.#unsubscribe.splice(0)) off();
  }

  hasPendingUpgrade(): boolean {
    return (
      this.#phase === "pending" ||
      this.#phase === "switching" ||
      this.#phase === "failed" ||
      this.#pending.size > 0
    );
  }

  state(): DeferredBackgroundUpgradeState {
    const daemon = this.#daemon();
    const activeOperations = daemon?.running() ?? 0;
    const activeModelInvokes =
      typeof daemon?.modelInvokes === "function" ? daemon.modelInvokes() : 0;
    const pendingComponents = COMPONENT_ORDER.filter((item) =>
      this.#pending.has(item),
    );
    return {
      phase: this.#phase,
      mode: this.#mode,
      ...(this.#runningVersion ? { runningVersion: this.#runningVersion } : {}),
      ...(this.#targetVersion ? { targetVersion: this.#targetVersion } : {}),
      activeOperations,
      activeModelInvokes,
      pendingComponents,
      ...(this.#debounceEndsAt ? { debounceEndsAt: this.#debounceEndsAt } : {}),
      ...(this.#error ? { error: this.#error } : {}),
    };
  }

  registerPending(entry: {
    readonly component: DeferredUpgradeComponent;
    readonly runningVersion?: string;
    readonly targetVersion?: string;
  }): void {
    if (this.#stopped) return;
    this.#pending.add(entry.component);
    if (entry.runningVersion && !this.#runningVersion) {
      this.#runningVersion = entry.runningVersion;
    }
    if (entry.targetVersion) {
      this.#targetVersion = entry.targetVersion;
    }
    this.#error = undefined;
    if (this.#phase !== "switching") {
      this.#phase = "pending";
    }
    this.#ctx?.log.info("deferred_upgrade.registered", {
      component: entry.component,
      ...(this.#runningVersion
        ? { running_version: this.#runningVersion }
        : {}),
      ...(this.#targetVersion ? { target_version: this.#targetVersion } : {}),
      pending: COMPONENT_ORDER.filter((item) => this.#pending.has(item)),
    });
    if (!this.#ctx) return;
    this.#evaluateSchedule();
    this.#emitChanged();
  }

  clearPendingComponent(component: DeferredUpgradeComponent): void {
    if (!this.#pending.delete(component)) return;
    if (this.#pending.size === 0 && this.#phase !== "switching") {
      this.#clearDebounceTimer();
      this.#releaseDrainFence();
      this.#mode = "natural_idle";
      this.#phase = "idle";
      this.#runningVersion = undefined;
      this.#targetVersion = undefined;
      this.#error = undefined;
    }
    this.#emitChanged();
  }

  /**
   * User-initiated manual drain: arms the reversible admission drain fence so
   * no new tasks start, then switches as soon as in-flight tasks finish.
   */
  requestDrainAndSwitch(): void {
    if (this.#stopped) return;
    if (this.#phase === "failed" && this.#pending.size > 0) {
      this.#error = undefined;
      this.#phase = "pending";
    }
    if (this.#phase !== "pending" || this.#pending.size === 0) return;
    this.#mode = "draining";
    this.#drainGeneration += 1;
    this.#armDrainFence();
    this.#ctx?.log.info("deferred_upgrade.drain_requested", {
      ...(this.#targetVersion ? { target_version: this.#targetVersion } : {}),
      active_work: this.#activeWorkCount(),
    });
    this.#evaluateSchedule();
    this.#emitChanged();
  }

  /** Releases a manual drain fence and returns to natural-idle waiting. */
  cancelDrain(): void {
    if (this.#stopped || this.#phase !== "pending") return;
    if (this.#mode !== "draining" && !this.#drainFenceArmed) return;
    this.#mode = "natural_idle";
    this.#drainGeneration += 1;
    this.#releaseDrainFence();
    this.#clearDebounceTimer();
    this.#ctx?.log.info("deferred_upgrade.drain_cancelled");
    this.#evaluateSchedule();
    this.#emitChanged();
  }

  /**
   * User-confirmed immediate switch: interrupts active daemon operations with
   * structured `update_install` (preserving InterruptedTaskWatchdog recovery)
   * and atomically upgrades backend + daemon + seed right away.
   */
  async forceSwitchNow(): Promise<boolean> {
    if (this.#stopped || this.#pending.size === 0) {
      return false;
    }
    if (this.#switchPromise) {
      if (this.#switchForced) return this.#switchPromise;
      this.#pendingForceWaiters += 1;
      let inFlightOk: boolean;
      try {
        inFlightOk = await this.#switchPromise;
      } finally {
        this.#pendingForceWaiters -= 1;
      }
      if (inFlightOk) return true;
      if (this.#stopped || this.#pending.size === 0) {
        if (this.#pendingForceWaiters === 0 && this.#mode !== "draining") {
          this.#releaseDrainFence();
        }
        return false;
      }
      return this.#runSwitch({ force: true });
    }
    return this.#runSwitch({ force: true });
  }

  #daemon(): ComputerDaemonModule | undefined {
    if (!this.#ctx) return undefined;
    try {
      return this.#ctx.get<ComputerDaemonModule>("ComputerDaemon");
    } catch {
      return undefined;
    }
  }

  #now(): number {
    return (this.#options.now ?? Date.now)();
  }

  #idleDebounceMs(): number {
    const raw = this.#options.idleDebounceMs;
    return raw !== undefined && Number.isFinite(raw) && raw >= 0
      ? Math.floor(raw)
      : DEFAULT_DEFERRED_UPGRADE_IDLE_DEBOUNCE_MS;
  }

  #drainSettleMs(): number {
    const raw = this.#options.drainSettleMs;
    return raw !== undefined && Number.isFinite(raw) && raw >= 0
      ? Math.floor(raw)
      : DEFAULT_DEFERRED_UPGRADE_DRAIN_SETTLE_MS;
  }

  #activeWorkCount(): number {
    const daemon = this.#daemon();
    if (!daemon) return 0;
    const modelInvokes =
      typeof daemon.modelInvokes === "function" ? daemon.modelInvokes() : 0;
    return daemon.running() + modelInvokes;
  }

  async #armDrainFenceConfirmed(): Promise<{
    readonly activeOperations: number;
    readonly activeModelInvokes: number;
  }> {
    const daemon = this.#daemon();
    if (!daemon) {
      return { activeOperations: 0, activeModelInvokes: 0 };
    }
    this.#drainFenceArmed = true;
    if (typeof daemon.enterUpdateDrainConfirmed === "function") {
      const ack = await daemon.enterUpdateDrainConfirmed("update_install");
      return {
        activeOperations: ack.activeOperations,
        activeModelInvokes: ack.activeModelInvokes,
      };
    }
    daemon.enterUpdateDrain("update_install");
    return {
      activeOperations: daemon.running(),
      activeModelInvokes:
        typeof daemon.modelInvokes === "function" ? daemon.modelInvokes() : 0,
    };
  }

  #armDrainFence(): void {
    if (this.#drainFenceArmed) return;
    const daemon = this.#daemon();
    if (!daemon) return;
    this.#drainFenceArmed = true;
    daemon.enterUpdateDrain("update_install");
  }

  #releaseDrainFence(): void {
    if (!this.#drainFenceArmed) return;
    this.#drainFenceArmed = false;
    this.#daemon()?.exitUpdateDrain();
  }

  #clearDebounceTimer(): void {
    if (this.#debounceTimer !== undefined) {
      clearTimeout(this.#debounceTimer);
      this.#debounceTimer = undefined;
    }
    this.#debounceEndsAt = undefined;
  }

  #onActivityChanged(): void {
    if (this.#stopped || this.#phase !== "pending") return;
    if (this.#activeWorkCount() > 0) {
      this.#clearDebounceTimer();
      this.#emitChanged();
      return;
    }
    this.#evaluateSchedule();
    this.#emitChanged();
  }

  #evaluateSchedule(): void {
    if (
      this.#stopped ||
      this.#phase !== "pending" ||
      this.#pending.size === 0
    ) {
      this.#clearDebounceTimer();
      return;
    }
    if (this.#activeWorkCount() > 0) {
      this.#clearDebounceTimer();
      return;
    }
    const delayMs =
      this.#mode === "draining"
        ? this.#drainSettleMs()
        : this.#idleDebounceMs();
    this.#scheduleTimer(delayMs);
  }

  #scheduleTimer(delayMs: number): void {
    this.#clearDebounceTimer();
    const effectiveDelay = Math.max(0, delayMs);
    this.#debounceEndsAt = new Date(this.#now() + effectiveDelay).toISOString();
    this.#debounceTimer = setTimeout(() => {
      this.#debounceTimer = undefined;
      this.#debounceEndsAt = undefined;
      void this.#onIdleTimerFired();
    }, effectiveDelay);
    this.#debounceTimer.unref?.();
  }

  async #onIdleTimerFired(): Promise<void> {
    if (
      this.#stopped ||
      this.#phase !== "pending" ||
      this.#pending.size === 0
    ) {
      return;
    }
    if (this.#activeWorkCount() > 0) {
      this.#emitChanged();
      return;
    }
    if (this.#options.isVoiceIdle) {
      const voiceIdle = await Promise.resolve(this.#options.isVoiceIdle())
        .then(Boolean)
        .catch(() => false);
      if (
        this.#stopped ||
        this.#phase !== "pending" ||
        this.#pending.size === 0
      ) {
        return;
      }
      if (this.#activeWorkCount() > 0) {
        this.#emitChanged();
        return;
      }
      if (!voiceIdle) {
        this.#scheduleTimer(
          Math.max(this.#idleDebounceMs(), VOICE_RECHECK_MIN_MS),
        );
        this.#emitChanged();
        return;
      }
    }
    await this.#runSwitch({ force: false });
  }

  #runSwitch(options: { readonly force: boolean }): Promise<boolean> {
    if (this.#switchPromise) return this.#switchPromise;
    this.#switchForced = options.force;
    const run = this.#executeSwitch(options).finally(() => {
      if (this.#switchPromise === run) {
        this.#switchPromise = undefined;
        this.#switchForced = false;
      }
    });
    this.#switchPromise = run;
    return run;
  }

  async #executeSwitch(options: { readonly force: boolean }): Promise<boolean> {
    if (this.#stopped || this.#pending.size === 0) return false;
    if (!options.force && this.#activeWorkCount() > 0) {
      this.#emitChanged();
      return false;
    }

    const components = COMPONENT_ORDER.filter((item) =>
      this.#pending.has(item),
    );
    const targetVersion = this.#targetVersion;
    const runningVersion = this.#runningVersion;

    this.#clearDebounceTimer();
    const daemon = this.#daemon();
    if (!options.force) {
      const modeAtStart = this.#mode;
      const drainGenAtStart = this.#drainGeneration;
      const ack = await this.#armDrainFenceConfirmed();
      if (this.#stopped || this.#pending.size === 0) {
        if (this.#mode !== "draining") this.#releaseDrainFence();
        return false;
      }
      if (
        modeAtStart === "draining" &&
        (this.#mode !== "draining" || this.#drainGeneration !== drainGenAtStart)
      ) {
        if (this.#mode !== "draining") {
          this.#releaseDrainFence();
        }
        this.#evaluateSchedule();
        this.#emitChanged();
        return false;
      }
      if (this.#pendingForceWaiters > 0) {
        // Yield immediately to the waiting `forceSwitchNow()` call; keep the
        // drain fence armed so no additional tasks sneak in before forced cutover.
        return false;
      }
      if (
        ack.activeOperations + ack.activeModelInvokes > 0 ||
        this.#activeWorkCount() > 0
      ) {
        if (this.#mode !== "draining") {
          this.#releaseDrainFence();
        }
        this.#ctx?.log.info("deferred_upgrade.switch_aborted_busy", {
          active_operations: ack.activeOperations,
          active_model_invokes: ack.activeModelInvokes,
          mode: this.#mode,
        });
        this.#evaluateSchedule();
        this.#emitChanged();
        return false;
      }
    } else {
      this.#armDrainFence();
    }

    this.#phase = "switching";
    this.#error = undefined;
    this.#emitChanged();

    this.#ctx?.log.info("deferred_upgrade.switching", {
      components,
      ...(runningVersion ? { running_version: runningVersion } : {}),
      ...(targetVersion ? { target_version: targetVersion } : {}),
      forced: options.force,
    });

    try {
      if (options.force && daemon && this.#activeWorkCount() > 0) {
        await daemon.interruptActiveForUpdate("update_install");
        if (this.#stopped) return false;
      }

      if (
        this.#pending.has("backend") &&
        this.#options.applyDeferredBackendUpgrade
      ) {
        await this.#options.applyDeferredBackendUpgrade();
        if (this.#stopped) return false;
      }

      if (
        (this.#pending.has("daemon") || daemon?.pendingBinaryRotation()) &&
        this.#options.rotateDaemonBinary
      ) {
        await this.#options.rotateDaemonBinary();
        if (this.#stopped) return false;
      }

      if (this.#pending.has("seed") && this.#options.commitDeferredSeed) {
        await this.#options.commitDeferredSeed(targetVersion);
        if (this.#stopped) return false;
      }

      for (const component of components) {
        this.#pending.delete(component);
      }
      this.#releaseDrainFence();
      if (this.#pending.size === 0) {
        this.#phase = "idle";
        this.#mode = "natural_idle";
        this.#runningVersion = undefined;
        this.#targetVersion = undefined;
        this.#error = undefined;
      } else {
        this.#phase = "pending";
        this.#mode = "natural_idle";
        this.#evaluateSchedule();
      }
      this.#ctx?.log.info("deferred_upgrade.completed", {
        components,
        ...(targetVersion ? { target_version: targetVersion } : {}),
      });
      this.#emitChanged();
      await Promise.resolve(
        this.#options.onSwitchCompleted?.({ targetVersion, components }),
      ).catch((error) => {
        this.#ctx?.log.warn("deferred_upgrade.post_switch_hook_failed", {
          error: redactDiagnostics(
            error instanceof Error ? error.message : String(error),
          ),
        });
      });
      return true;
    } catch (error) {
      this.#releaseDrainFence();
      const message = redactDiagnostics(
        error instanceof Error ? error.message : String(error),
      );
      this.#phase = "failed";
      this.#mode = "natural_idle";
      this.#error = message;
      this.#ctx?.log.warn("deferred_upgrade.failed", {
        components,
        ...(targetVersion ? { target_version: targetVersion } : {}),
        error: message,
      });
      this.#emitChanged();
      return false;
    }
  }

  #emitChanged(): void {
    this.#ctx?.bus.emit("deferred-upgrade.changed");
  }
}
