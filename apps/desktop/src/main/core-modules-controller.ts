import { isAirgapPermittedUrl } from "@linger/service-kit/airgap";

import {
  CORE_MODULE_BUNDLES,
  CORE_MODULE_IDS,
  isCoreModuleId,
  type CoreModuleAvailability,
  type CoreModuleId,
  type CoreModuleRuntimeStatus,
  type DesktopCoreModulesState,
} from "../shared/airgap-core-modules.js";
import { isDesktopAirgapEnabled } from "./airgap-guard.js";
import type { Module, ModuleContext } from "./modules.js";

export type CoreModuleAvailabilityProvider = () => CoreModuleAvailability;

export interface CoreModulesTargets {
  readonly hudIsland?: {
    setModuleSuspended(suspended: boolean): void;
    isEnabled(): boolean;
    isWindowAlive?(): boolean;
  };
  readonly globalShortcut?: {
    setModuleSuspended(suspended: boolean): void;
    isModuleSuspended(): boolean;
  };
  readonly quickNote?: {
    setModuleSuspended(suspended: boolean): void;
    isWindowAlive?(): boolean;
  };
  readonly pointChat?: {
    setModuleSuspended(suspended: boolean): void;
    isWindowAlive?(): boolean;
  };
  readonly herdrCore?: {
    setModuleSuspended(suspended: boolean): Promise<void>;
    isRunning(): boolean;
  };
  readonly mobileCompanion?: {
    setModuleSuspended(suspended: boolean): Promise<void>;
    isRunning(): boolean;
  };
  readonly tailscaleMesh?: {
    setModuleSuspended(suspended: boolean): Promise<void>;
    isRunning(): boolean;
  };
  readonly imessage?: {
    setModuleSuspended(suspended: boolean): void;
    isRunning(): boolean;
  };
  readonly daemon?: {
    setRuntimeModule(
      moduleId: string,
      enabled: boolean,
      timeoutMs?: number,
    ): Promise<boolean>;
  };
  readonly windowManager?: {
    closeFloatingVoiceWindow(): void;
    hasVoiceWindow(): boolean;
  };
}

export interface CoreModulesControllerOptions {
  readonly fetchImpl?: typeof fetch;
  readonly resolveServerUrl?: () => string | undefined;
  readonly resolveAuthToken?: () => string | undefined;
  readonly resolveSessionCookie?: (
    serverUrl: string,
  ) => Promise<string | undefined>;
  readonly resolveTargets?: () => CoreModulesTargets;
  readonly onComputerAutomationToggle?: (enabled: boolean) => void;
}

const AIRGAP_PAUSED_MODULES: ReadonlySet<CoreModuleId> = new Set([
  "companion-mesh",
  "external-connectors",
]);

export class CoreModulesController implements Module {
  readonly name = "CoreModulesController";
  readonly dependsOn = ["Config"];
  readonly startAfter = [
    "AirgapController",
    "HudIsland",
    "GlobalShortcut",
    "QuickNote",
    "PointChat",
    "HerdrCoreBridge",
    "MobileCompanion",
    "TailscaleMesh",
    "IMessage",
    "ComputerDaemon",
    "WindowManager",
  ];

  readonly #options: CoreModulesControllerOptions;
  readonly #availabilityProviders = new Map<
    string,
    CoreModuleAvailabilityProvider
  >();
  readonly #disabled = new Set<CoreModuleId>();
  #ctx: ModuleContext | undefined;
  #updatedAt: string | undefined;
  #syncError: string | undefined;
  #unsubscribeAirgap: (() => void) | undefined;
  #syncChain: Promise<unknown> = Promise.resolve();

  constructor(options: CoreModulesControllerOptions = {}) {
    this.#options = options;
  }

  /**
   * Reserved extensibility hook for on-demand desktop capability bundles
   * (`item:112`, e.g. `voice-pack`, `computer-use-pack`).
   */
  registerAvailabilityProvider(
    bundleId: string,
    provider: CoreModuleAvailabilityProvider,
  ): () => void {
    const key = bundleId.trim();
    if (!key) return () => undefined;
    this.#availabilityProviders.set(key, provider);
    this.#ctx?.bus.emit("core-modules.changed");
    return () => {
      if (this.#availabilityProviders.get(key) === provider) {
        this.#availabilityProviders.delete(key);
        this.#ctx?.bus.emit("core-modules.changed");
      }
    };
  }

  async start(ctx: ModuleContext): Promise<void> {
    this.#ctx = ctx;
    const saved = ctx.config.get().coreModules;
    this.#disabled.clear();
    for (const id of saved?.disabledIds ?? []) {
      if (isCoreModuleId(id)) this.#disabled.add(id);
    }
    this.#updatedAt = saved?.updatedAt;

    if (this.#disabled.size > 0) {
      await this.#applyAllLifecycles();
    }

    this.#unsubscribeAirgap = ctx.bus.on("airgap.changed", () => {
      ctx.bus.emit("core-modules.changed");
    });
  }

  async stop(): Promise<void> {
    this.#unsubscribeAirgap?.();
    this.#unsubscribeAirgap = undefined;
    this.#ctx = undefined;
  }

  isModuleEnabled(moduleId: CoreModuleId): boolean {
    return !this.#disabled.has(moduleId);
  }

  getDisabledIds(): readonly CoreModuleId[] {
    return [...this.#disabled].sort();
  }

  getState(): DesktopCoreModulesState {
    const airgapOn = isDesktopAirgapEnabled();
    const targets = this.#resolveTargets();
    const availability = {} as Record<CoreModuleId, CoreModuleAvailability>;
    const statuses = {} as Record<CoreModuleId, CoreModuleRuntimeStatus>;

    for (const id of CORE_MODULE_IDS) {
      const bundleRef = CORE_MODULE_BUNDLES[id];
      const provider = bundleRef
        ? this.#availabilityProviders.get(bundleRef.bundleId)
        : undefined;
      const avail: CoreModuleAvailability = provider ? provider() : "available";
      availability[id] = avail;

      if (avail === "not_installed") {
        statuses[id] = "not_installed";
        continue;
      }
      if (avail === "unsupported_platform") {
        statuses[id] = "unsupported_platform";
        continue;
      }
      if (this.#disabled.has(id)) {
        statuses[id] = "off";
        continue;
      }
      if (airgapOn && AIRGAP_PAUSED_MODULES.has(id)) {
        statuses[id] = "paused_by_airgap";
        continue;
      }
      statuses[id] = this.#computeActiveStatus(id, targets);
    }

    return {
      disabledIds: this.getDisabledIds(),
      statuses,
      availability,
      ...(this.#updatedAt ? { updatedAt: this.#updatedAt } : {}),
      ...(this.#syncError ? { syncError: this.#syncError } : {}),
    };
  }

  setEnabled(
    moduleId: CoreModuleId,
    enabled: boolean,
  ): Promise<DesktopCoreModulesState> {
    const run = this.#syncChain.then(async () => {
      if (enabled) {
        this.#disabled.delete(moduleId);
      } else {
        this.#disabled.add(moduleId);
      }
      this.#updatedAt = new Date().toISOString();
      this.#persist();
      await this.#applyModuleLifecycle(moduleId, enabled);
      await this.#syncTeamHubRuntimeModules();
      this.#ctx?.bus.emit("core-modules.changed");
      return this.getState();
    });
    this.#syncChain = run.catch(() => this.getState());
    return run;
  }

  resetDefaults(): Promise<DesktopCoreModulesState> {
    const run = this.#syncChain.then(async () => {
      const previouslyDisabled = [...this.#disabled];
      this.#disabled.clear();
      this.#updatedAt = new Date().toISOString();
      this.#persist();
      for (const id of previouslyDisabled) {
        await this.#applyModuleLifecycle(id, true);
      }
      await this.#syncTeamHubRuntimeModules();
      this.#ctx?.bus.emit("core-modules.changed");
      return this.getState();
    });
    this.#syncChain = run.catch(() => this.getState());
    return run;
  }

  #persist(): void {
    this.#ctx?.config.update({
      coreModules: {
        disabledIds: [...this.#disabled],
        ...(this.#updatedAt ? { updatedAt: this.#updatedAt } : {}),
      },
    });
  }

  async #applyAllLifecycles(): Promise<void> {
    for (const id of CORE_MODULE_IDS) {
      if (this.#disabled.has(id)) {
        await this.#applyModuleLifecycle(id, false);
      }
    }
    await this.#syncTeamHubRuntimeModules();
  }

  async #applyModuleLifecycle(
    moduleId: CoreModuleId,
    enabled: boolean,
  ): Promise<void> {
    const targets = this.#resolveTargets();
    switch (moduleId) {
      case "hud-island":
        targets.hudIsland?.setModuleSuspended(!enabled);
        return;
      case "quick-capture":
        targets.globalShortcut?.setModuleSuspended(!enabled);
        targets.quickNote?.setModuleSuspended(!enabled);
        targets.pointChat?.setModuleSuspended(!enabled);
        return;
      case "terminal-workspace":
        await targets.herdrCore?.setModuleSuspended(!enabled);
        return;
      case "computer-automation":
        this.#options.onComputerAutomationToggle?.(enabled);
        await targets.daemon
          ?.setRuntimeModule("computer-automation", enabled)
          .catch(() => false);
        return;
      case "companion-mesh":
        await Promise.allSettled([
          targets.mobileCompanion?.setModuleSuspended(!enabled),
          targets.tailscaleMesh?.setModuleSuspended(!enabled),
        ]);
        return;
      case "external-connectors":
        targets.imessage?.setModuleSuspended(!enabled);
        return;
      case "voice-transcription":
        if (!enabled) {
          targets.windowManager?.closeFloatingVoiceWindow();
        }
        return;
      default:
        return;
    }
  }

  async #syncTeamHubRuntimeModules(): Promise<void> {
    const serverUrl = this.#resolveServerUrl();
    if (!serverUrl || !isAirgapPermittedUrl(serverUrl)) return;
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    };
    const token = this.#options.resolveAuthToken?.();
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }
    const cookie = await this.#options
      .resolveSessionCookie?.(serverUrl)
      .catch(() => undefined);
    if (cookie) {
      headers.Cookie = cookie;
    }
    const fetchFn = this.#options.fetchImpl ?? fetch;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3_000);
    timer.unref?.();
    try {
      const target = new URL("/v0/local/runtime-modules", serverUrl).toString();
      const response = await fetchFn(target, {
        method: "PUT",
        headers,
        body: JSON.stringify({ disabled_ids: this.getDisabledIds() }),
        signal: controller.signal,
      });
      if (!response.ok) {
        this.#syncError = `teamhub_http_${response.status}`;
        this.#ctx?.log.warn("core_modules.teamhub_sync_failed", {
          status: response.status,
        });
        return;
      }
      this.#syncError = undefined;
    } catch (error) {
      this.#syncError = "teamhub_unreachable";
      this.#ctx?.log.warn("core_modules.teamhub_sync_failed", {
        error: String(error),
      });
    } finally {
      clearTimeout(timer);
    }
  }

  #computeActiveStatus(
    moduleId: CoreModuleId,
    targets: CoreModulesTargets,
  ): CoreModuleRuntimeStatus {
    switch (moduleId) {
      case "hud-island":
        return targets.hudIsland?.isEnabled() ? "running" : "standby";
      case "quick-capture":
        return targets.globalShortcut &&
          !targets.globalShortcut.isModuleSuspended()
          ? "running"
          : "standby";
      case "terminal-workspace":
        return targets.herdrCore?.isRunning() ? "running" : "standby";
      case "companion-mesh":
        return targets.mobileCompanion?.isRunning() ||
          targets.tailscaleMesh?.isRunning()
          ? "running"
          : "standby";
      case "external-connectors":
        return targets.imessage?.isRunning() ? "running" : "standby";
      case "voice-transcription":
        return targets.windowManager?.hasVoiceWindow() ? "running" : "standby";
      default:
        return "running";
    }
  }

  #resolveServerUrl(): string | undefined {
    if (this.#options.resolveServerUrl) return this.#options.resolveServerUrl();
    return this.#ctx?.config.get().serverUrl;
  }

  #resolveTargets(): CoreModulesTargets {
    if (this.#options.resolveTargets) return this.#options.resolveTargets();
    const getOptional = <T>(name: string): T | undefined => {
      try {
        return this.#ctx?.get<Module>(name) as unknown as T | undefined;
      } catch {
        return undefined;
      }
    };
    return {
      hudIsland: getOptional("HudIsland"),
      globalShortcut: getOptional("GlobalShortcut"),
      quickNote: getOptional("QuickNote"),
      pointChat: getOptional("PointChat"),
      herdrCore: getOptional("HerdrCoreBridge"),
      mobileCompanion: getOptional("MobileCompanion"),
      tailscaleMesh: getOptional("TailscaleMesh"),
      imessage: getOptional("IMessage"),
      daemon: getOptional("ComputerDaemon"),
      windowManager: getOptional("WindowManager"),
    };
  }
}
