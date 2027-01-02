import fs, { type FSWatcher } from "node:fs";
import path from "node:path";

import {
  isAirgapPermittedUrl,
  type AirgapEnforcementStatus,
} from "@linger/service-kit/airgap";
import {
  airgapStatePathForHome,
  readAirgapStateFileSync,
  writeAirgapStateFileAtomicSync,
} from "@linger/service-kit/airgap-state";

import type {
  AirgapDeepLinkAction,
  CoreModuleId,
  DesktopAirgapEnforcement,
  DesktopAirgapState,
} from "../shared/airgap-core-modules.js";
import {
  getDesktopAirgapBlockedCount,
  isDesktopAirgapEnabled,
  onDesktopAirgapBlocked,
  resolveInitialDesktopAirgapState,
  setDesktopAirgapEnabledFlag,
} from "./airgap-guard.js";
import type { Module, ModuleContext } from "./modules.js";
import { NETWORK_ACTIVITY_NAVIGATE_PATH } from "./tray-menu.js";

export interface AirgapDaemonTarget {
  setAirgap(
    enabled: boolean,
    source?: string,
    timeoutMs?: number,
  ): Promise<{ readonly acked: boolean; readonly blockedCount: number }>;
}

export interface AirgapSuspendableModule {
  setAirgapSuspended(suspended: boolean): Promise<void> | void;
  dispose?(): void;
}

export interface AirgapWindowTarget {
  show(): void;
  navigate(targetPath: string): void;
}

export interface AirgapControllerOptions {
  /** Authoritative LINGER_HOME directory holding `airgap-state.json`. */
  readonly homeDir: string;
  /** Optional process environment override for tests. */
  readonly env?: NodeJS.ProcessEnv;
  /** Optional loopback fetch override for tests. */
  readonly fetchImpl?: typeof fetch;
  /** Optional confirmation dialog override for external deep-link unlock prompts. */
  readonly confirmDisable?: () => Promise<boolean>;
  /** Optional lazy target resolvers (override ModuleHost lookup in tests). */
  readonly resolveServerUrl?: () => string | undefined;
  readonly resolveAuthToken?: () => string | undefined;
  readonly resolveSessionCookie?: (
    serverUrl: string,
  ) => Promise<string | undefined>;
  readonly resolveDaemon?: () => AirgapDaemonTarget | undefined;
  readonly resolveMobileCompanion?: () => AirgapSuspendableModule | undefined;
  readonly resolveTailscaleMesh?: () => AirgapSuspendableModule | undefined;
  readonly resolveIMessage?: () => AirgapSuspendableModule | undefined;
  readonly resolveUnifiedGateway?: () => AirgapSuspendableModule | undefined;
  readonly resolveArtifactPreviews?: () => AirgapSuspendableModule | undefined;
  readonly resolveWindow?: () => AirgapWindowTarget | undefined;
}

interface TeamHubAirgapResponse {
  readonly enabled?: boolean;
  readonly blocked_count?: number;
  readonly enforcement?: {
    readonly teamhub?: AirgapEnforcementStatus;
    readonly node_services?: AirgapEnforcementStatus;
  };
}

function defaultEnforcement(enabled: boolean): DesktopAirgapEnforcement {
  const value: AirgapEnforcementStatus = enabled ? "active" : "inactive";
  return {
    desktop: value,
    daemon: value,
    teamhub: value,
    nodeServices: value,
  };
}

function suspendedModulesFor(enabled: boolean): readonly CoreModuleId[] {
  return enabled ? ["companion-mesh", "external-connectors"] : [];
}

export class AirgapController implements Module {
  readonly name = "AirgapController";
  readonly dependsOn = ["Config"];
  readonly startAfter = [
    "LocalServer",
    "ComputerDaemon",
    "MobileCompanion",
    "TailscaleMesh",
  ];

  readonly #options: AirgapControllerOptions;
  readonly #stateFilePath: string | undefined;
  #ctx: ModuleContext | undefined;
  #watcher: FSWatcher | undefined;
  #watchDebounce: ReturnType<typeof setTimeout> | undefined;
  #blockEmitTimer: ReturnType<typeof setTimeout> | undefined;
  #unsubscribeBlock: (() => void) | undefined;
  #unsubscribeDaemonConn: (() => void) | undefined;
  #lastWrittenTimestamp = "";
  #remoteBlockedCount = 0;
  #daemonBlockedCount = 0;
  #state: DesktopAirgapState = {
    enabled: false,
    blockedCount: 0,
    enforcement: defaultEnforcement(false),
    suspendedModules: [],
  };
  #syncChain: Promise<DesktopAirgapState> = Promise.resolve(this.#state);

  constructor(options: AirgapControllerOptions) {
    this.#options = options;
    this.#stateFilePath = airgapStatePathForHome(options.homeDir);
  }

  async start(ctx: ModuleContext): Promise<void> {
    this.#ctx = ctx;
    const env = this.#options.env ?? process.env;
    const configAirgap = ctx.config.get().airgap;
    const initial = resolveInitialDesktopAirgapState(
      this.#options.homeDir,
      env,
      configAirgap,
    );

    setDesktopAirgapEnabledFlag(initial.enabled);
    if (initial.fromDisk && !initial.enabled && configAirgap?.enabled) {
      ctx.config.update({
        airgap: {
          enabled: false,
          ...(initial.updatedAt ? { updatedAt: initial.updatedAt } : {}),
          source: initial.source,
        },
      });
    }

    this.#state = {
      enabled: initial.enabled,
      ...(initial.updatedAt ? { updatedAt: initial.updatedAt } : {}),
      source: initial.source,
      blockedCount: getDesktopAirgapBlockedCount(),
      enforcement: initial.enabled
        ? {
            desktop: "active",
            daemon: "unreachable",
            teamhub: "unreachable",
            nodeServices: "unreachable",
          }
        : defaultEnforcement(false),
      suspendedModules: suspendedModulesFor(initial.enabled),
    };

    if (initial.enabled) {
      await this.#applyLocalSuspensions(true);
      if (!initial.fromDisk && this.#stateFilePath) {
        this.#writeStateFile(true, initial.source);
      }
      await this.#reconcileServices(true, initial.source);
    }

    this.#unsubscribeBlock = onDesktopAirgapBlocked(() => {
      if (this.#blockEmitTimer) return;
      this.#blockEmitTimer = setTimeout(() => {
        this.#blockEmitTimer = undefined;
        this.#refreshBlockedCountAndEmit();
      }, 120);
      this.#blockEmitTimer.unref?.();
    });

    // Whenever the daemon reconnects while Airgap is ON, re-push state and
    // publish the verified enforcement map.
    this.#unsubscribeDaemonConn = ctx.bus.on("computer.connection", (state) => {
      if (state === "connected" && isDesktopAirgapEnabled()) {
        void this.#reconcileServices(true, "desktop-reconnect");
      }
    });

    this.#startStateFileWatch();
  }

  async stop(): Promise<void> {
    this.#unsubscribeBlock?.();
    this.#unsubscribeBlock = undefined;
    this.#unsubscribeDaemonConn?.();
    this.#unsubscribeDaemonConn = undefined;
    if (this.#watchDebounce) {
      clearTimeout(this.#watchDebounce);
      this.#watchDebounce = undefined;
    }
    if (this.#blockEmitTimer) {
      clearTimeout(this.#blockEmitTimer);
      this.#blockEmitTimer = undefined;
    }
    if (this.#watcher) {
      this.#watcher.close();
      this.#watcher = undefined;
    }
    this.#resolveUnifiedGateway()?.dispose?.();
    this.#ctx = undefined;
  }

  isEnabled(): boolean {
    return isDesktopAirgapEnabled();
  }

  getState(): DesktopAirgapState {
    const blockedCount =
      getDesktopAirgapBlockedCount() +
      this.#remoteBlockedCount +
      this.#daemonBlockedCount;
    return {
      ...this.#state,
      blockedCount,
    };
  }

  setEnabled(
    enabled: boolean,
    source = "desktop",
  ): Promise<DesktopAirgapState> {
    if (enabled) {
      // Engage fail-closed Desktop Air-Gap guard and retire active/in-flight
      // HTML artifact preview connections synchronously on the caller's tick
      // (before even queuing behind any prior async transition on #syncChain).
      setDesktopAirgapEnabledFlag(true);
      try {
        void this.#resolveArtifactPreviews()?.setAirgapSuspended(true);
      } catch {
        // Best-effort synchronous retirement; local suspension still follows.
      }
    }
    const run = this.#syncChain.then(() =>
      this.#applyTransition(enabled, source, true),
    );
    this.#syncChain = run.catch(() => this.getState());
    return run;
  }

  /**
   * Cross-line deep-link entry point reserved for `linger://airgap` (`item:127`).
   * Hardening (`on`) applies immediately; disarming (`off` or `toggle` while ON)
   * never happens silently and always requires explicit user confirmation.
   */
  async handleAirgapDeepLink(action: AirgapDeepLinkAction): Promise<{
    readonly ok: boolean;
    readonly enabled: boolean;
    readonly confirmed?: boolean;
  }> {
    const win = this.#resolveWindow();
    if (action === "status") {
      win?.show();
      win?.navigate(NETWORK_ACTIVITY_NAVIGATE_PATH);
      return { ok: true, enabled: this.isEnabled() };
    }
    const currentlyEnabled = this.isEnabled();
    const targetEnabled =
      action === "on" ? true : action === "off" ? false : !currentlyEnabled;
    if (targetEnabled) {
      const next = await this.setEnabled(true, "deeplink");
      return { ok: true, enabled: next.enabled };
    }
    if (!currentlyEnabled) {
      return { ok: true, enabled: false };
    }
    win?.show();
    const confirmed = await this.#confirmDisable();
    if (!confirmed) {
      return { ok: true, enabled: true, confirmed: false };
    }
    const next = await this.setEnabled(false, "deeplink");
    return { ok: true, enabled: next.enabled, confirmed: true };
  }

  async #applyTransition(
    enabled: boolean,
    source: string,
    persist: boolean,
  ): Promise<DesktopAirgapState> {
    const now = new Date().toISOString();
    const cleanSource = source.trim() || "desktop";

    // 1. Lock/unlock local Electron guard synchronously BEFORE awaiting any I/O,
    // and synchronously retire active/in-flight HTML artifact preview traffic
    // when enabling Air-Gapped Mode so zero streams survive the transition.
    setDesktopAirgapEnabledFlag(enabled);
    if (enabled) {
      try {
        void this.#resolveArtifactPreviews()?.setAirgapSuspended(true);
      } catch {
        // Best-effort synchronous retirement; local suspension still follows.
      }
    }

    // 2. Persist atomically to config.json and <LINGER_HOME>/airgap-state.json.
    if (persist) {
      this.#ctx?.config.update({
        airgap: { enabled, updatedAt: now, source: cleanSource },
      });
      this.#writeStateFile(enabled, cleanSource, now);
    }

    // 3. Suspend/restore local listeners and fan out to Daemon & TeamHub
    // concurrently so a slow listener or socket never blocks other Airgap targets.
    const [, enforcement] = await Promise.all([
      this.#applyLocalSuspensions(enabled),
      this.#fanOutToServices(enabled, cleanSource),
    ]);

    this.#state = {
      enabled,
      updatedAt: now,
      source: cleanSource,
      blockedCount:
        getDesktopAirgapBlockedCount() +
        this.#remoteBlockedCount +
        this.#daemonBlockedCount,
      enforcement,
      suspendedModules: suspendedModulesFor(enabled),
    };
    this.#ctx?.bus.emit("airgap.changed");
    return this.getState();
  }

  async #reconcileServices(enabled: boolean, source: string): Promise<void> {
    const [enforcement] = await Promise.all([
      this.#fanOutToServices(enabled, source),
      Promise.resolve(
        this.#resolveUnifiedGateway()?.setAirgapSuspended(enabled),
      ).catch(() => undefined),
    ]);
    if (isDesktopAirgapEnabled() !== enabled) return;
    this.#state = {
      ...this.#state,
      blockedCount:
        getDesktopAirgapBlockedCount() +
        this.#remoteBlockedCount +
        this.#daemonBlockedCount,
      enforcement,
    };
    this.#ctx?.bus.emit("airgap.changed");
  }

  async #applyLocalSuspensions(enabled: boolean): Promise<void> {
    const mobile = this.#resolveMobileCompanion();
    const mesh = this.#resolveTailscaleMesh();
    const imessage = this.#resolveIMessage();
    const unifiedGateway = this.#resolveUnifiedGateway();
    const artifactPreviews = this.#resolveArtifactPreviews();
    await Promise.allSettled([
      mobile?.setAirgapSuspended(enabled),
      mesh?.setAirgapSuspended(enabled),
      imessage?.setAirgapSuspended(enabled),
      unifiedGateway?.setAirgapSuspended(enabled),
      artifactPreviews?.setAirgapSuspended(enabled),
    ]);
  }

  async #fanOutToServices(
    enabled: boolean,
    source: string,
  ): Promise<DesktopAirgapEnforcement> {
    const expected: AirgapEnforcementStatus = enabled ? "active" : "inactive";
    const [daemonStatus, teamhubResult] = await Promise.all([
      this.#pushDaemon(enabled, source, expected),
      this.#pushTeamHub(enabled, source, expected),
    ]);
    return {
      desktop: expected,
      daemon: daemonStatus,
      teamhub: teamhubResult.teamhub,
      nodeServices: teamhubResult.nodeServices,
    };
  }

  async #pushDaemon(
    enabled: boolean,
    source: string,
    expected: AirgapEnforcementStatus,
  ): Promise<AirgapEnforcementStatus> {
    const daemon = this.#resolveDaemon();
    if (!daemon) return enabled ? "unreachable" : "inactive";
    try {
      const ack = await daemon.setAirgap(enabled, source, 3_000);
      if (!ack.acked) return "unreachable";
      this.#daemonBlockedCount = Math.max(0, ack.blockedCount);
      return expected;
    } catch {
      return "unreachable";
    }
  }

  async #pushTeamHub(
    enabled: boolean,
    source: string,
    expected: AirgapEnforcementStatus,
  ): Promise<{
    readonly teamhub: AirgapEnforcementStatus;
    readonly nodeServices: AirgapEnforcementStatus;
  }> {
    const serverUrl = this.#resolveServerUrl();
    if (!serverUrl || !isAirgapPermittedUrl(serverUrl)) {
      const fallback: AirgapEnforcementStatus = enabled
        ? "unreachable"
        : "inactive";
      return { teamhub: fallback, nodeServices: fallback };
    }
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
      const target = new URL("/v0/local/airgap", serverUrl).toString();
      const response = await fetchFn(target, {
        method: "PUT",
        headers,
        body: JSON.stringify({ enabled, source }),
        signal: controller.signal,
      });
      if (!response.ok) {
        return { teamhub: "unreachable", nodeServices: "unreachable" };
      }
      const parsed = (await response.json()) as TeamHubAirgapResponse;
      if (typeof parsed.blocked_count === "number") {
        this.#remoteBlockedCount = Math.max(0, parsed.blocked_count);
      }
      return {
        teamhub: parsed.enforcement?.teamhub ?? expected,
        nodeServices: parsed.enforcement?.node_services ?? expected,
      };
    } catch {
      return { teamhub: "unreachable", nodeServices: "unreachable" };
    } finally {
      clearTimeout(timer);
    }
  }

  #writeStateFile(enabled: boolean, source: string, updatedAt?: string): void {
    if (!this.#stateFilePath) return;
    const stamp = updatedAt ?? new Date().toISOString();
    this.#lastWrittenTimestamp = stamp;
    try {
      writeAirgapStateFileAtomicSync(this.#stateFilePath, {
        version: 1,
        enabled,
        updatedAt: stamp,
        source,
      });
    } catch (error) {
      this.#ctx?.log.warn("airgap.state_file_write_failed", {
        error: String(error),
      });
    }
  }

  #startStateFileWatch(): void {
    if (!this.#stateFilePath) return;
    const dir = path.dirname(this.#stateFilePath);
    const filename = path.basename(this.#stateFilePath);
    if (!fs.existsSync(dir)) return;
    try {
      const watcher = fs.watch(dir, (_eventType, changedName) => {
        if (changedName && changedName !== filename) return;
        if (this.#watchDebounce) clearTimeout(this.#watchDebounce);
        this.#watchDebounce = setTimeout(() => {
          this.#watchDebounce = undefined;
          const disk = readAirgapStateFileSync(this.#stateFilePath);
          if (!disk) return;
          if (disk.updatedAt && disk.updatedAt === this.#lastWrittenTimestamp) {
            return;
          }
          if (disk.enabled === isDesktopAirgapEnabled()) return;
          void this.#syncChain.then(() =>
            this.#applyTransition(disk.enabled, disk.source ?? "cli", false),
          );
        }, 120);
        this.#watchDebounce.unref?.();
      });
      this.#watcher = watcher;
      watcher.on("error", (error) => {
        // A watcher can fail after startup (for example when the process hits
        // the OS descriptor limit). Never let the EventEmitter's unhandled
        // error terminate Desktop; IPC and tray updates remain authoritative.
        this.#ctx?.log.warn("airgap.state_file_watch_failed", {
          error: String(error),
        });
        if (this.#watcher === watcher) {
          this.#watcher = undefined;
        }
        try {
          watcher.close();
        } catch {
          // Best-effort cleanup after a watcher error.
        }
      });
      watcher.unref?.();
    } catch {
      // Best-effort watch; Desktop remains authoritative via IPC/Tray.
    }
  }

  #refreshBlockedCountAndEmit(): void {
    this.#state = {
      ...this.#state,
      blockedCount:
        getDesktopAirgapBlockedCount() +
        this.#remoteBlockedCount +
        this.#daemonBlockedCount,
    };
    this.#ctx?.bus.emit("airgap.changed");
  }

  async #confirmDisable(): Promise<boolean> {
    if (this.#options.confirmDisable) {
      return this.#options.confirmDisable();
    }
    // Fail closed if no explicit interactive confirmer was wired.
    return false;
  }

  #resolveServerUrl(): string | undefined {
    if (this.#options.resolveServerUrl) return this.#options.resolveServerUrl();
    return this.#ctx?.config.get().serverUrl;
  }

  #resolveDaemon(): AirgapDaemonTarget | undefined {
    if (this.#options.resolveDaemon) return this.#options.resolveDaemon();
    try {
      return this.#ctx?.get<Module>("ComputerDaemon") as unknown as
        | AirgapDaemonTarget
        | undefined;
    } catch {
      return undefined;
    }
  }

  #resolveMobileCompanion(): AirgapSuspendableModule | undefined {
    if (this.#options.resolveMobileCompanion) {
      return this.#options.resolveMobileCompanion();
    }
    try {
      return this.#ctx?.get<Module>("MobileCompanion") as unknown as
        | AirgapSuspendableModule
        | undefined;
    } catch {
      return undefined;
    }
  }

  #resolveTailscaleMesh(): AirgapSuspendableModule | undefined {
    if (this.#options.resolveTailscaleMesh) {
      return this.#options.resolveTailscaleMesh();
    }
    try {
      return this.#ctx?.get<Module>("TailscaleMesh") as unknown as
        | AirgapSuspendableModule
        | undefined;
    } catch {
      return undefined;
    }
  }

  #resolveIMessage(): AirgapSuspendableModule | undefined {
    if (this.#options.resolveIMessage) return this.#options.resolveIMessage();
    try {
      return this.#ctx?.get<Module>("IMessage") as unknown as
        | AirgapSuspendableModule
        | undefined;
    } catch {
      return undefined;
    }
  }

  #resolveUnifiedGateway(): AirgapSuspendableModule | undefined {
    return this.#options.resolveUnifiedGateway?.();
  }

  #resolveArtifactPreviews(): AirgapSuspendableModule | undefined {
    if (this.#options.resolveArtifactPreviews) {
      return this.#options.resolveArtifactPreviews();
    }
    try {
      const wm = this.#ctx?.get<Module>("WindowManager") as unknown as
        | { setArtifactPreviewsAirgapSuspended?: (suspended: boolean) => void }
        | undefined;
      if (wm && typeof wm.setArtifactPreviewsAirgapSuspended === "function") {
        return {
          setAirgapSuspended: (suspended: boolean) =>
            wm.setArtifactPreviewsAirgapSuspended!(suspended),
        };
      }
    } catch {
      return undefined;
    }
    return undefined;
  }

  #resolveWindow(): AirgapWindowTarget | undefined {
    if (this.#options.resolveWindow) return this.#options.resolveWindow();
    try {
      return this.#ctx?.get<Module>("WindowManager") as unknown as
        | AirgapWindowTarget
        | undefined;
    } catch {
      return undefined;
    }
  }
}
