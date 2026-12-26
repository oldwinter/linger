import type {
  DesktopWorktreeOpenRequest,
  DesktopWorktreeOpenResult,
} from "../../shared/api.js";
import {
  createDaemonControlRequester,
  type DaemonControlRequester,
} from "../local-vaults.js";
import type { Module, ModuleContext } from "../modules.js";
import type { HerdrCoreDetectorDeps } from "./detector.js";
import {
  HerdrCoreLocalBridge,
  type HerdrCorePowerMonitor,
} from "./local-bridge.js";
import type {
  HerdrCoreActivitySummary,
  HerdrCoreBridgeConnectionInfo,
  HerdrCoreDetection,
  HerdrCoreStartServerResult,
} from "./types.js";
import { HerdrCoreWorktreeService } from "./worktree-service.js";

export interface HerdrCoreBridgeHost {
  bridge(): HerdrCoreLocalBridge;
  getConnectionInfo(): Promise<HerdrCoreBridgeConnectionInfo>;
  detect(): Promise<HerdrCoreDetection>;
  startServer(): Promise<HerdrCoreStartServerResult>;
  openWorktreeInApp?(
    request: DesktopWorktreeOpenRequest,
  ): Promise<DesktopWorktreeOpenResult>;
}

export interface HerdrCoreBridgeModuleOptions {
  readonly port?: number;
  readonly stateDir?: string;
  readonly detectorDeps?: HerdrCoreDetectorDeps;
  readonly powerMonitor?: HerdrCorePowerMonitor;
  readonly daemonStateDirectory?: string;
  readonly openPath?: (directoryPath: string) => Promise<string>;
  readonly openWithXdg?: (directoryPath: string) => Promise<void>;
  readonly runAppCommand?: (
    command: string,
    args: readonly string[],
  ) => Promise<void>;
}

/**
 * Desktop module hosting the authenticated loopback `herdr-core` bridge and
 * shared-core detector so Desktop WebView and LAN Mobile Companion can talk
 * directly to the user's running `herdr-core` with sub-millisecond latency.
 */
export class HerdrCoreBridgeModule implements Module, HerdrCoreBridgeHost {
  readonly name = "HerdrCoreBridge";
  readonly dependsOn = ["Config"];

  readonly #options: HerdrCoreBridgeModuleOptions;
  readonly #requestDaemon?: DaemonControlRequester;
  #ctx: ModuleContext | undefined;
  #bridge: HerdrCoreLocalBridge | undefined;
  #worktreeService: HerdrCoreWorktreeService | undefined;
  #moduleSuspended = false;

  constructor(options: HerdrCoreBridgeModuleOptions = {}) {
    this.#options = options;
    const directory = options.daemonStateDirectory;
    if (directory)
      this.#requestDaemon = createDaemonControlRequester(() => directory);
  }

  async start(ctx: ModuleContext): Promise<void> {
    this.#ctx = ctx;
    this.#moduleSuspended =
      ctx.config.get().appMode === "gateway" ||
      Boolean(
        ctx.config
          .get()
          .coreModules?.disabledIds?.includes("terminal-workspace"),
      );
    const worktreeService = new HerdrCoreWorktreeService({
      stateDir: this.#options.stateDir,
      openPath: this.#options.openPath,
      openWithXdg: this.#options.openWithXdg,
      runAppCommand: this.#options.runAppCommand,
      getAllowedOpenRoots: async () => {
        const roots: string[] = [];
        for (const grant of this.#ctx?.config.get().workspaceGrants ?? []) {
          if (grant.path?.trim()) roots.push(grant.path.trim());
        }
        if (this.#bridge) {
          for (const cwd of await this.#bridge.listActiveLocalCwds()) {
            roots.push(cwd);
          }
        }
        return roots;
      },
    });
    this.#worktreeService = worktreeService;
    if (!this.#moduleSuspended) {
      const bridge = new HerdrCoreLocalBridge({
        port: this.#options.port,
        detectorDeps: this.#options.detectorDeps,
        powerMonitor: this.#options.powerMonitor,
        requestDaemon: this.#requestDaemon,
        daemonStateDirectory: this.#options.daemonStateDirectory,
        worktreeService,
        getAllowedOrigin: () => this.#ctx?.config.get().serverUrl,
        log: ctx.log,
      });
      await bridge.start();
      this.#bridge = bridge;
    }
  }

  async setModuleSuspended(suspended: boolean): Promise<void> {
    if (this.#moduleSuspended === suspended) return;
    if (suspended) {
      const bridge = this.#bridge;
      this.#bridge = undefined;
      if (bridge) {
        await bridge.stop();
      }
      this.#moduleSuspended = true;
      return;
    }
    if (!this.#bridge && this.#ctx && this.#worktreeService) {
      const bridge = new HerdrCoreLocalBridge({
        port: this.#options.port,
        detectorDeps: this.#options.detectorDeps,
        powerMonitor: this.#options.powerMonitor,
        requestDaemon: this.#requestDaemon,
        daemonStateDirectory: this.#options.daemonStateDirectory,
        worktreeService: this.#worktreeService,
        getAllowedOrigin: () => this.#ctx?.config.get().serverUrl,
        log: this.#ctx.log,
      });
      await bridge.start();
      this.#bridge = bridge;
    }
    this.#moduleSuspended = false;
  }

  isRunning(): boolean {
    return this.#bridge !== undefined;
  }

  async stop(): Promise<void> {
    const bridge = this.#bridge;
    this.#bridge = undefined;
    this.#worktreeService = undefined;
    this.#ctx = undefined;
    if (bridge) {
      await bridge.stop();
    }
  }

  bridge(): HerdrCoreLocalBridge {
    if (!this.#bridge) {
      throw new Error("HerdrCoreBridge is not started.");
    }
    return this.#bridge;
  }

  async getConnectionInfo(): Promise<HerdrCoreBridgeConnectionInfo> {
    if (!this.#bridge) {
      return {
        running: false,
        baseUrl: null,
        wsBaseUrl: null,
        token: null,
        detection: {
          installed: false,
          running: false,
          binaryPath: null,
          socketPath: null,
          session: "default",
          platform: process.platform,
          sharedCore: true,
          version: null,
          installHint: "",
        },
      };
    }
    return this.#bridge.connectionInfo();
  }

  async detect(): Promise<HerdrCoreDetection> {
    return this.bridge().detect();
  }

  async startServer(): Promise<HerdrCoreStartServerResult> {
    return this.bridge().startServer();
  }

  async getActivitySummary(): Promise<HerdrCoreActivitySummary> {
    if (!this.#bridge) {
      return { available: false, workingCount: 0, blockedCount: 0 };
    }
    return this.#bridge.getActivitySummary();
  }

  async openWorktreeInApp(
    request: DesktopWorktreeOpenRequest,
  ): Promise<DesktopWorktreeOpenResult> {
    if (!this.#worktreeService) {
      return {
        ok: false,
        code: "NOT_AVAILABLE",
        message: "Worktree service is not running.",
      };
    }
    return this.#worktreeService.openInApp(request);
  }
}
