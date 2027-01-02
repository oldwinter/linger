import type { DesktopConfig } from "./config.js";
import type { LocalServerPhase } from "./local-server.js";
import type { EventBus } from "./modules.js";

export type StartupHealthConfigSlice = Pick<
  DesktopConfig,
  | "appMode"
  | "computerId"
  | "serverUrl"
  | "localServer"
  | "standaloneGatewaySetup"
>;

export interface DesktopStartupHealthDeps {
  readonly readConfig: () => StartupHealthConfigSlice;
  readonly getLocalServerPhase: () => LocalServerPhase;
  readonly isDaemonConnected: () => boolean;
  readonly isDaemonPendingBinaryRotation: () => boolean;
  readonly isInitialAttachSettled: () => boolean;
  readonly hasPendingDeferredUpgrade: () => boolean;
  readonly isManagedLocalServer: (config: StartupHealthConfigSlice) => boolean;
  readonly isStandaloneGateway: (config: StartupHealthConfigSlice) => boolean;
}

/**
 * Tracks a positive startup-health verdict for the currently running Desktop
 * shell version so Windows post-boot versioned GC NEVER runs after an idle
 * timer when local-server startup failed or initial daemon attach fell back
 * without establishing a live healthy connection for this running version.
 */
export class DesktopStartupHealthTracker {
  readonly #deps: DesktopStartupHealthDeps;
  #daemonBridgeConnected = false;
  #localServerReady = false;
  #lastVerified = false;

  constructor(deps: DesktopStartupHealthDeps) {
    this.#deps = deps;
  }

  noteDaemonBridgeConnected(): void {
    if (!this.#deps.isDaemonPendingBinaryRotation()) {
      this.#daemonBridgeConnected = true;
    }
  }

  noteLocalServerChanged(): void {
    if (this.#deps.getLocalServerPhase() === "ready") {
      this.#localServerReady = true;
    }
  }

  isCurrentVersionStartupVerified(): boolean {
    if (
      !this.#deps.isInitialAttachSettled() ||
      this.#deps.isDaemonPendingBinaryRotation() ||
      this.#deps.hasPendingDeferredUpgrade()
    ) {
      return false;
    }
    const cfg = this.#deps.readConfig();
    if (this.#deps.isStandaloneGateway(cfg) && cfg.appMode === "gateway") {
      return this.#daemonBridgeConnected && this.#deps.isDaemonConnected();
    }
    if (this.#deps.isManagedLocalServer(cfg)) {
      const localReady =
        this.#localServerReady || this.#deps.getLocalServerPhase() === "ready";
      return (
        localReady &&
        this.#daemonBridgeConnected &&
        this.#deps.isDaemonConnected()
      );
    }
    if (cfg.computerId) {
      return this.#daemonBridgeConnected && this.#deps.isDaemonConnected();
    }
    return false;
  }

  attachBus(
    bus: Pick<EventBus, "on">,
    onBecameVerified: () => void,
  ): () => void {
    const checkTransition = (): void => {
      const verified = this.isCurrentVersionStartupVerified();
      if (verified && !this.#lastVerified) {
        this.#lastVerified = true;
        onBecameVerified();
      } else if (!verified) {
        this.#lastVerified = false;
      }
    };
    const offBridge = bus.on("computer.bridge_connected", () => {
      this.noteDaemonBridgeConnected();
      checkTransition();
    });
    const offLocal = bus.on("local-server.changed", () => {
      this.noteLocalServerChanged();
      checkTransition();
    });
    return () => {
      offBridge();
      offLocal();
    };
  }
}

export function createDesktopStartupHealthTracker(
  deps: DesktopStartupHealthDeps,
): DesktopStartupHealthTracker {
  return new DesktopStartupHealthTracker(deps);
}
