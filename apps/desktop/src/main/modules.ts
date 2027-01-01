import { EventEmitter } from "node:events";

import type { Language } from "../i18n/language.js";
import type {
  ConfiguredUpdateChannel,
  DesktopUpdateOpenPanelPayload,
  DockVisibilityStateSnapshot,
  GlobalDictationStateSnapshot,
  HapticsStateSnapshot,
  IMessageStatus,
  MeetingCallDetectorEvent,
  MeetingCallDetectorStateSnapshot,
  PowerAwakeStateSnapshot,
  WatchPipDesktopState,
} from "../shared/api.js";
import type { TeachTaskSessionSnapshot } from "../shared/teach-task.js";
import type {
  WorldRadioCommand,
  WorldRadioDesktopState,
  WorldRadioPowerEvent,
} from "../shared/world-radio.js";
import type { ConfigStore } from "./config.js";
import type { Logger } from "./log.js";

// One desktop application currently controlled by an active Computer Use task.
export interface ComputerUseApp {
  readonly bundleId: string;
  readonly appName: string;
  readonly pid: number;
  readonly windowIds: readonly number[];
}

export interface ExternalForegroundLeaseStatus {
  readonly active: boolean;
  readonly holderId: string;
  readonly ownerKind: string;
  readonly mode: string;
  readonly deferLocalUnifiedMemory: boolean;
  readonly expiresAt?: string;
}

export type StopReason = "quit" | "update" | "logout";

/** The local instance name the desktop shell installs and manages. */
export const LOCAL_INSTANCE = "desktop";

export interface Module {
  readonly name: string;
  readonly dependsOn: readonly string[];
  // Optional modules this module should start after when they are registered
  // in the same host (unknown names are ignored so isolated unit tests only
  // need required `dependsOn` peers). Does not add a reverse stop constraint.
  readonly startAfter?: readonly string[];
  // Additional modules this module must stop before during teardown without
  // blocking on them during startup (unknown names are ignored).
  readonly stopDependsOn?: readonly string[];
  // Optional per-module stop timeout override; defaults to STOP_TIMEOUT_MS.
  readonly stopTimeoutMs?: number;
  start(ctx: ModuleContext): Promise<void>;
  stop(reason: StopReason): Promise<void>;
}

// In-process events between modules. Payloads never carry credentials.
export interface BusEvents {
  "airgap.changed": [];
  "core-modules.changed": [];
  "computer.changed": [computerId: string | undefined];
  "computer.bridge_connected": [];
  "computer.connection": [state: string];
  // Why the Computer service keeps exiting at start, or undefined once it ran.
  "computer.failed": [reason: string | undefined];
  "computer.renamed": [];
  // The local server's installer reported new runtime or localmodels paths.
  "computer.runtime": [];
  // An attached detached daemon differs from the expected shell/store binary.
  "computer.binary_rotation_pending": [];
  "computer_use.changed": [apps: readonly ComputerUseApp[]];
  "deferred-upgrade.changed": [];
  "foreground_lease.changed": [
    lease: ExternalForegroundLeaseStatus | undefined,
  ];
  "diagnostics.changed": [];
  "dock-visibility.changed": [state: DockVisibilityStateSnapshot];
  "driver-update.busy": [busy: boolean];
  "driver-update.changed": [];
  "gateway-mode.changed": [];
  "grants.changed": [];
  "haptics.changed": [state: HapticsStateSnapshot];
  "hud-island.changed": [];
  // Active account interface mode ("simple" | "expert") synced from the main window.
  "interface-mode.changed": [mode: "simple" | "expert" | null];
  // The shell's language changed; menus, the tray and shell pages redraw.
  "language.changed": [language: Language];
  "local-server.busy": [busy: boolean];

  "imessage.changed": [status: IMessageStatus];
  "local-server.changed": [];
  // Forget the installation the window used and set this computer up again.
  "local-server.reset": [];
  "local-server.retry": [];
  // The window could not load the server it shows.
  "local-server.unreachable": [];
  "mobile-companion.changed": [];
  "tailscale-mesh.changed": [];
  "pinned-cards.changed": [];
  // Screen lock/unlock and aggregated Pocket Handoff live activity updates.
  "pocket-handoff.lock-changed": [payload: { readonly locked: boolean }];
  "pocket-handoff.updated": [];
  // Desktop Quick Note appended to today's Pocket Note; main window refreshes.
  "pocket-note.updated": [
    payload: {
      readonly tenantId: string;
      readonly date: string;
      readonly updatedAt?: string;
    },
  ];
  "power.changed": [];
  "power.suspend": [];
  "power.resume": [];
  "power-awake.changed": [state: PowerAwakeStateSnapshot];
  "runtime.activity": [running: number];
  "runtime.activity_frame": [
    frame: {
      readonly running: number;
      readonly executing: number | undefined;
      readonly modelInvokes: number;
      readonly gatewayActiveRequests: number | undefined;
      readonly localModelBusyIds: readonly string[] | undefined;
      readonly herdrCoreWorkingIds?: readonly string[];
      readonly herdrCoreWatchOnline?: boolean;
    },
  ];
  "runtime.executing_activity": [executing: number];
  "runtime.gateway_activity": [activeRequests: number];
  "runtime.local_model_activity": [busyModelIds: readonly string[]];
  "runtime.model_activity": [running: number];
  "runtime.state": [state: string];
  "server.changed": [serverUrl: string];
  // The same server answers at another origin; enrollments follow it.
  "server.moved": [from: string, to: string];
  "setup.open": [];
  // LingerX onboarding-lx
  "onboarding-lx.open": [
    options?: {
      readonly mode?: "first_run" | "revisit";
      readonly step?: 1 | 2;
      readonly surface?: "guide" | "pair_phone";
    },
  ];
  "quick-panel.shown": [mode: "ask" | "dispatch" | "note"];
  "point-chat.state-changed": [];
  "teach-task.changed": [snapshot: TeachTaskSessionSnapshot];
  "shortcuts.changed": [];
  "status.changed": [status: { tone: string; label: string }];
  "tray.unavailable": [];
  "update.changed": [state: string];
  "update.channel_changed": [channel: ConfiguredUpdateChannel];
  "update.open_panel": [payload: DesktopUpdateOpenPanelPayload];
  "update.progress": [];
  // V2 modular incremental update events.
  "bundle.staged": [appVersion: string, changedModules: readonly string[]];
  "bundle.update_changed": [state: string];
  "shell.update_required": [minShellVersion: string];
  "release.switching": [appVersion: string];
  "release.committed": [appVersion: string];
  "release.rolled_back": [
    fromVersion: string,
    toVersion: string,
    reason: string,
  ];
  "release.localmodels_failed": [appVersion: string, reason: string];
  "release.staged_discarded": [appVersion: string, reason: string];
  "web.reload_ready": [appVersion: string];
  "world-radio.state-changed": [state: WorldRadioDesktopState];
  "world-radio.command": [command: WorldRadioCommand];
  "world-radio.power": [event: WorldRadioPowerEvent];
  "watch-pip.changed": [state: WatchPipDesktopState];
  "global-dictation.changed": [state: GlobalDictationStateSnapshot];
  "meeting-call-detector.changed": [state: MeetingCallDetectorStateSnapshot];
  "meeting-call-detector.event": [event: MeetingCallDetectorEvent];
  "meeting-recording.changed": [active: boolean];
}

export class EventBus {
  readonly #emitter = new EventEmitter();

  emit<K extends keyof BusEvents>(event: K, ...args: BusEvents[K]): void {
    this.#emitter.emit(event, ...args);
  }

  on<K extends keyof BusEvents>(
    event: K,
    listener: (...args: BusEvents[K]) => void,
  ): () => void {
    this.#emitter.on(event, listener as (...args: unknown[]) => void);
    return () =>
      this.#emitter.off(event, listener as (...args: unknown[]) => void);
  }
}

export interface ModuleContext {
  readonly config: ConfigStore;
  readonly log: Logger;
  readonly bus: EventBus;
  // Aborted as soon as `ModuleHost.abortStart()` or `ModuleHost.stop()` runs
  // so modules with async startup I/O can bail out cleanly without leaking
  // timers, listeners, or child processes.
  readonly signal?: AbortSignal;
  get<T extends Module>(name: string): T;
}

const STOP_TIMEOUT_MS = 5_000;

const startDepsOf = (
  module: Module,
  byName: ReadonlyMap<string, Module>,
): readonly string[] => {
  if (!module.startAfter || module.startAfter.length === 0)
    return module.dependsOn;
  const seen = new Set(module.dependsOn);
  const deps = [...module.dependsOn];
  for (const name of module.startAfter) {
    if (byName.has(name) && !seen.has(name)) {
      seen.add(name);
      deps.push(name);
    }
  }
  return deps;
};

const stopDepsOf = (
  module: Module,
  byName: ReadonlyMap<string, Module>,
): readonly string[] => {
  if (!module.stopDependsOn || module.stopDependsOn.length === 0)
    return module.dependsOn;
  const seen = new Set(module.dependsOn);
  const deps = [...module.dependsOn];
  for (const name of module.stopDependsOn) {
    if (byName.has(name) && !seen.has(name)) {
      seen.add(name);
      deps.push(name);
    }
  }
  return deps;
};

const topologicalLayers = (
  modules: readonly Module[],
  depsOf: (
    module: Module,
    byName: ReadonlyMap<string, Module>,
  ) => readonly string[],
  cycleLabel: string,
): readonly (readonly Module[])[] => {
  const byName = new Map(modules.map((m) => [m.name, m]));
  if (byName.size !== modules.length) throw new Error("Duplicate module name");
  for (const m of modules) {
    for (const dep of m.dependsOn) {
      if (!byName.has(dep))
        throw new Error(`${m.name} depends on unknown module ${dep}`);
    }
  }
  const layers: Module[][] = [];
  const placed = new Set<string>();
  while (placed.size < modules.length) {
    const layer = modules.filter(
      (m) =>
        !placed.has(m.name) &&
        depsOf(m, byName).every((dep) => placed.has(dep)),
    );
    if (layer.length === 0) {
      const rest = modules.filter((m) => !placed.has(m.name));
      throw new Error(`${cycleLabel}: ${rest.map((m) => m.name).join(", ")}`);
    }
    for (const m of layer) placed.add(m.name);
    layers.push(layer);
  }
  return layers;
};

// Groups modules into startup layers: every module starts after all of its
// `dependsOn` and present `startAfter` peers.
export const startLayers = (
  modules: readonly Module[],
): readonly (readonly Module[])[] =>
  topologicalLayers(modules, startDepsOf, "Module dependency cycle");

// Groups modules into teardown layers: dependents stop before their
// `dependsOn` and present `stopDependsOn` targets, regardless of `startAfter`.
export const stopLayers = (
  modules: readonly Module[],
): readonly (readonly Module[])[] =>
  [
    ...topologicalLayers(modules, stopDepsOf, "Module stop dependency cycle"),
  ].reverse();

export class ModuleHost {
  readonly #modules: readonly Module[];
  readonly #stopLayers: readonly (readonly Module[])[];
  readonly #byName: Map<string, Module>;
  readonly #started = new Set<Module>();
  readonly #inFlightStarts = new Set<Promise<void>>();
  readonly #abortController = new AbortController();
  readonly #log: Logger;
  #stopping = false;
  #stopReason: StopReason | undefined;
  #stopPassStarted = false;
  #starting: Promise<void> | undefined;
  #stopPromise: Promise<void> | undefined;
  readonly ctx: ModuleContext;

  constructor(
    modules: readonly Module[],
    shared: Omit<ModuleContext, "get" | "signal">,
  ) {
    // Validate both start and stop dependency graphs up front.
    startLayers(modules);
    this.#modules = [...modules];
    this.#stopLayers = stopLayers(modules);
    this.#byName = new Map(modules.map((m) => [m.name, m]));
    this.#log = shared.log;
    this.ctx = {
      ...shared,
      signal: this.#abortController.signal,
      get: <T extends Module>(name: string): T => {
        const m = this.#byName.get(name);
        if (!m) throw new Error(`Unknown module ${name}`);
        return m as T;
      },
    };
  }

  // Prevents any remaining modules from starting when quit begins before
  // `stop()` runs, and signals in-flight startup I/O to abort.
  abortStart(): void {
    this.#stopping = true;
    this.#abortController.abort();
  }

  start(): Promise<void> {
    if (this.#stopping) return Promise.resolve();
    const run = this.#startGraph().finally(() => {
      if (this.#starting === run) this.#starting = undefined;
    });
    this.#starting = run;
    return run;
  }

  // Reverse stop-dependency layers: peers in a layer stop concurrently, and a
  // module that does not stop in time is abandoned so quit and update are never
  // blocked by one stuck module. When `options.timeoutMs` is supplied, the
  // entire stop pass (in-flight starts + all stop layers) shares that deadline.
  stop(
    reason: StopReason,
    options?: { readonly timeoutMs?: number },
  ): Promise<void> {
    this.#stopping = true;
    this.#abortController.abort();
    this.#stopReason ??= reason;
    this.#stopPromise ??= this.#stop(this.#stopReason, options?.timeoutMs);
    return this.#stopPromise;
  }

  // Starts each module as soon as its own start dependencies resolve so fast
  // UI/IPC/tray branches never wait behind unrelated slow I/O modules.
  #startGraph(): Promise<void> {
    if (this.#modules.length === 0 || this.#stopping) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      const pending = new Map<Module, number>();
      const dependents = new Map<Module, Module[]>();
      for (const m of this.#modules) {
        const deps = startDepsOf(m, this.#byName);
        pending.set(m, deps.length);
        for (const depName of deps) {
          const dep = this.#byName.get(depName)!;
          const list = dependents.get(dep);
          if (list) list.push(m);
          else dependents.set(dep, [m]);
        }
      }

      let settled = false;
      let failed = false;
      let active = 0;

      const finishIfDone = (): void => {
        if (!settled && active === 0) {
          settled = true;
          resolve();
        }
      };

      const launch = (m: Module): void => {
        if (this.#stopping || failed) return;
        active += 1;
        const run = (async () => {
          try {
            await m.start(this.ctx);
          } catch (error) {
            failed = true;
            if (!settled) {
              settled = true;
              reject(error);
            }
            return;
          }
          if (this.#stopPassStarted && this.#stopReason) {
            await this.#stopModule(m, this.#stopReason);
            return;
          }
          this.#started.add(m);
          this.#log.info("module.started", { module: m.name });
          if (this.#stopping || failed) return;
          for (const next of dependents.get(m) ?? []) {
            const remaining = (pending.get(next) ?? 1) - 1;
            pending.set(next, remaining);
            if (remaining === 0) launch(next);
          }
        })().finally(() => {
          this.#inFlightStarts.delete(run);
          active -= 1;
          finishIfDone();
        });
        this.#inFlightStarts.add(run);
      };

      for (const m of this.#modules) {
        if (pending.get(m) === 0) launch(m);
      }
      finishIfDone();
    });
  }

  async #stop(reason: StopReason, totalTimeoutMs?: number): Promise<void> {
    const hasTotalBudget =
      totalTimeoutMs !== undefined && Number.isFinite(totalTimeoutMs);
    const clampedTotalMs = hasTotalBudget ? Math.max(0, totalTimeoutMs) : 0;
    const deadlineAt = hasTotalBudget ? Date.now() + clampedTotalMs : undefined;
    const remainingMs = (): number =>
      deadlineAt !== undefined
        ? Math.max(0, deadlineAt - Date.now())
        : STOP_TIMEOUT_MS;

    if (this.#inFlightStarts.size > 0) {
      // Reserve at least two-thirds of a caller-supplied stop budget for
      // tearing down already-started modules so hung startup I/O cannot starve
      // WindowManager or ComputerDaemon teardown.
      const inFlightWaitMs = hasTotalBudget
        ? Math.min(
            STOP_TIMEOUT_MS,
            Math.floor(clampedTotalMs / 3),
            remainingMs(),
          )
        : STOP_TIMEOUT_MS;
      if (inFlightWaitMs > 0) {
        let timer: NodeJS.Timeout | undefined;
        const timeout = new Promise<void>((resolve) => {
          timer = setTimeout(resolve, inFlightWaitMs);
          timer.unref?.();
        });
        try {
          await Promise.race([
            Promise.allSettled([...this.#inFlightStarts]),
            timeout,
          ]);
        } finally {
          clearTimeout(timer);
        }
      }
    }
    this.#stopPassStarted = true;
    for (const layer of this.#stopLayers) {
      const active = layer.filter((m) => this.#started.has(m));
      if (active.length === 0) continue;
      await Promise.all(
        active.map((m) => {
          const defaultTimeoutMs =
            m.stopTimeoutMs !== undefined && m.stopTimeoutMs > 0
              ? m.stopTimeoutMs
              : STOP_TIMEOUT_MS;
          const moduleTimeoutMs = hasTotalBudget
            ? Math.min(defaultTimeoutMs, remainingMs())
            : defaultTimeoutMs;
          return this.#stopModule(m, reason, moduleTimeoutMs);
        }),
      );
    }
  }

  async #stopModule(
    m: Module,
    reason: StopReason,
    timeoutMs = m.stopTimeoutMs !== undefined && m.stopTimeoutMs > 0
      ? m.stopTimeoutMs
      : STOP_TIMEOUT_MS,
  ): Promise<void> {
    const clampedMs = Math.max(0, timeoutMs);
    let run: Promise<void>;
    try {
      run = Promise.resolve(m.stop(reason));
    } catch (error) {
      this.#log.warn("module.stop_failed", {
        module: m.name,
        error: String(error),
      });
      this.#started.delete(m);
      return;
    }
    if (clampedMs === 0) {
      // Budget already exhausted: m.stop() was invoked synchronously above so
      // synchronous teardown ran; settle without extending past the deadline.
      run.catch((error) => {
        this.#log.warn("module.stop_failed", {
          module: m.name,
          error: String(error),
        });
      });
      const outcome = await Promise.race([
        run.then(() => "done" as const),
        Promise.resolve().then(() => "timeout" as const),
      ]);
      if (outcome === "timeout") {
        this.#log.warn("module.stop_timeout", { module: m.name });
      }
      this.#started.delete(m);
      return;
    }
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), clampedMs);
      timer.unref?.();
    });
    try {
      const outcome = await Promise.race([run, timeout]);
      if (outcome === "timeout")
        this.#log.warn("module.stop_timeout", { module: m.name });
    } catch (error) {
      this.#log.warn("module.stop_failed", {
        module: m.name,
        error: String(error),
      });
    } finally {
      clearTimeout(timer);
      this.#started.delete(m);
    }
  }
}
