import type {
  MobileCompanionCommand,
  MobileCompanionState,
} from "../../shared/mobile-companion.js";
import type {
  OnboardingLxQuickPhonePairedDevice,
  OnboardingLxQuickPhonePairingState,
  OnboardingLxQuickPhonePairingStatus,
} from "../../shared/onboarding-lx.js";

export const DEFAULT_QUICK_PAIRING_TIMEOUT_MS = 3 * 60_000;

export interface QuickPhoneCompanionHost {
  state(): MobileCompanionState;
  runCommand(command: MobileCompanionCommand): Promise<MobileCompanionState>;
  setTemporaryPairingEnabled(enabled: boolean): Promise<MobileCompanionState>;
  persistEnabledWithoutRestart(): MobileCompanionState;
}

export interface QuickPhonePairingControllerOptions {
  readonly getCompanion: () => QuickPhoneCompanionHost | undefined;
  readonly isRelaySupported: () => boolean;
  readonly onPaired: (atIso: string) => void;
  readonly onChange: () => void;
  readonly timeoutMs?: number;
  readonly now?: () => number;
}

export function idleQuickPhonePairingState(
  relaySupported = false,
): OnboardingLxQuickPhonePairingState {
  return {
    status: "idle",
    active: false,
    temporaryActivation: false,
    originallyEnabled: false,
    gatewayRunning: false,
    mdnsActive: false,
    hostName: "",
    reachableUrls: [],
    shortFingerprint: "",
    tls: true,
    lanAvailable: false,
    relaySupported,
    pairedDeviceCount: 0,
  };
}

/**
 * Manages the on-demand temporary Mobile Companion pairing lifecycle:
 * - Auto-activates the local gateway strictly in memory when the unified
 *   pairing modal opens and Mobile Companion was originally disabled.
 * - Silently closes the temporary listener on modal close or timeout (3 min)
 *   if no device paired and Mobile Companion was originally off.
 * - Never disables Mobile Companion if it was already enabled beforehand.
 * - Promotes temporary activation to persistent enabled config without
 *   restarting the gateway once a phone completes pairing, and records the
 *   `phone_paired` onboarding milestone.
 */
export class QuickPhonePairingController {
  readonly #options: QuickPhonePairingControllerOptions;
  readonly #timeoutMs: number;
  readonly #now: () => number;
  #active = false;
  #starting = false;
  #temporaryActivation = false;
  #originallyEnabled = false;
  #pairedDuringSession = false;
  #sessionStartedAt = 0;
  #autoCloseAt: number | undefined;
  #baselineDeviceIds = new Set<string>();
  #lastPairedDevice: OnboardingLxQuickPhonePairedDevice | undefined;
  #error: string | undefined;
  #timeoutHandle: NodeJS.Timeout | undefined;
  #opChain: Promise<void> = Promise.resolve();
  #disposed = false;

  constructor(options: QuickPhonePairingControllerOptions) {
    this.#options = options;
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_QUICK_PAIRING_TIMEOUT_MS;
    this.#now = options.now ?? (() => Date.now());
  }

  async start(): Promise<OnboardingLxQuickPhonePairingState> {
    if (this.#disposed) return this.getState();
    await this.#enqueue(async () => {
      if (this.#disposed) return;
      const companion = this.#options.getCompanion();
      if (!companion) {
        this.#active = true;
        this.#starting = false;
        this.#error = undefined;
        this.#options.onChange();
        return;
      }

      const before = companion.state();
      if (!this.#active) {
        this.#originallyEnabled = before.config.enabled;
        this.#temporaryActivation = !before.config.enabled;
        this.#pairedDuringSession = false;
        this.#sessionStartedAt = this.#now();
        this.#baselineDeviceIds = new Set(
          before.devices.map((device) => device.deviceId),
        );
        this.#lastPairedDevice = undefined;
      }

      this.#active = true;
      this.#starting = true;
      this.#error = undefined;
      this.#clearTimer();
      this.#options.onChange();

      try {
        let current = before;
        if (!current.running) {
          current = await companion.setTemporaryPairingEnabled(true);
        }
        if (this.#disposed || !this.#active) return;

        const reachableUrls = current.reachableUrls ?? [];
        if (current.running && reachableUrls.length > 0) {
          current = await companion.runCommand({ op: "pairing.open" });
        } else if (!current.running && current.error) {
          this.#error = current.error;
        }
        if (this.#disposed || !this.#active) return;

        // If a phone already paired during async startup, keep promoted state.
        this.#detectPairingFrom(current, companion);
        if (!this.#pairedDuringSession) {
          this.#scheduleAutoClose();
        }
      } catch (error) {
        this.#error = error instanceof Error ? error.message : String(error);
        if (!this.#pairedDuringSession) {
          this.#scheduleAutoClose();
        }
      } finally {
        this.#starting = false;
        this.#options.onChange();
      }
    });
    return this.getState();
  }

  async stop(): Promise<OnboardingLxQuickPhonePairingState> {
    await this.#enqueue(async () => {
      await this.#stopUnlocked();
    });
    return this.getState();
  }

  onCompanionChanged(): void {
    if (this.#disposed) return;
    const companion = this.#options.getCompanion();
    if (!companion) return;
    const state = companion.state();
    if (state.devices.length > 0 && !this.#active) {
      this.#options.onPaired(new Date(this.#now()).toISOString());
    }
    if (this.#active && !this.#pairedDuringSession) {
      this.#detectPairingFrom(state, companion);
    }
    this.#options.onChange();
  }

  getState(): OnboardingLxQuickPhonePairingState {
    const relaySupported = this.#options.isRelaySupported();
    const companion = this.#options.getCompanion();
    if (!companion) {
      return {
        ...idleQuickPhonePairingState(relaySupported),
        status: this.#active ? "unavailable" : "idle",
        active: this.#active,
      };
    }

    const current = companion.state();
    const nowMs = this.#now();
    const reachableUrls = current.reachableUrls ?? [];
    const livePairing =
      current.running && current.pairing && current.pairing.expiresAt > nowMs
        ? current.pairing
        : undefined;
    const lanAvailable = current.running && reachableUrls.length > 0;
    const error = this.#error ?? current.error;

    let status: OnboardingLxQuickPhonePairingStatus;
    if (this.#pairedDuringSession && this.#lastPairedDevice) {
      status = "paired";
    } else if (!this.#active) {
      status = "idle";
    } else if (this.#starting) {
      status = "starting";
    } else if (livePairing) {
      status = "ready";
    } else if (error) {
      status = "error";
    } else {
      status = "unavailable";
    }

    return {
      status,
      active: this.#active,
      temporaryActivation: this.#temporaryActivation,
      originallyEnabled: this.#originallyEnabled,
      gatewayRunning: current.running,
      mdnsActive: current.mdnsActive,
      hostName: current.hostName,
      reachableUrls,
      shortFingerprint: current.shortFingerprint,
      tls: current.config.tls,
      lanAvailable,
      relaySupported,
      pairedDeviceCount: current.devices.length,
      ...(this.#autoCloseAt !== undefined
        ? { autoCloseAt: this.#autoCloseAt }
        : {}),
      ...(livePairing
        ? {
            pairing: {
              pairId: livePairing.pairId,
              pin: livePairing.pin,
              pairingUri: livePairing.pairingUri,
              qrSvg: livePairing.qrSvg,
              expiresAt: livePairing.expiresAt,
            },
          }
        : {}),
      ...(this.#lastPairedDevice
        ? { lastPairedDevice: this.#lastPairedDevice }
        : {}),
      ...(error ? { error } : {}),
    };
  }

  async dispose(): Promise<void> {
    this.#disposed = true;
    this.#clearTimer();
    await this.#enqueue(async () => {
      await this.#stopUnlocked();
    });
  }

  #detectPairingFrom(
    state: MobileCompanionState,
    companion: QuickPhoneCompanionHost,
  ): void {
    const newDevice = state.devices.find(
      (device) => !this.#baselineDeviceIds.has(device.deviceId),
    );
    const outcomePaired =
      state.lastPairingOutcome?.kind === "paired" &&
      state.lastPairingOutcome.at >= this.#sessionStartedAt
        ? state.lastPairingOutcome
        : undefined;

    if (!newDevice && !outcomePaired) return;

    this.#pairedDuringSession = true;
    this.#clearTimer();
    this.#lastPairedDevice = {
      ...((newDevice?.deviceId ?? outcomePaired?.deviceId)
        ? { deviceId: newDevice?.deviceId ?? outcomePaired?.deviceId }
        : {}),
      ...((newDevice?.deviceName ?? outcomePaired?.deviceName)
        ? { deviceName: newDevice?.deviceName ?? outcomePaired?.deviceName }
        : {}),
      at: outcomePaired?.at ?? this.#now(),
    };

    if (this.#temporaryActivation) {
      this.#temporaryActivation = false;
      companion.persistEnabledWithoutRestart();
    }

    this.#options.onPaired(new Date(this.#now()).toISOString());
  }

  async #stopUnlocked(): Promise<void> {
    this.#clearTimer();
    const wasActive = this.#active;
    const shouldTeardownTemp =
      this.#temporaryActivation &&
      !this.#originallyEnabled &&
      !this.#pairedDuringSession;

    this.#active = false;
    this.#starting = false;
    this.#temporaryActivation = false;
    this.#originallyEnabled = false;
    this.#pairedDuringSession = false;
    this.#lastPairedDevice = undefined;
    this.#error = undefined;

    const companion = this.#options.getCompanion();
    if (companion && wasActive) {
      if (companion.state().pairing) {
        await companion
          .runCommand({ op: "pairing.close" })
          .catch(() => undefined);
      }
      if (shouldTeardownTemp) {
        await companion
          .setTemporaryPairingEnabled(false)
          .catch(() => undefined);
      }
    }

    if (!this.#disposed) {
      this.#options.onChange();
    }
  }

  #scheduleAutoClose(): void {
    this.#clearTimer();
    const delayMs = Math.max(10, this.#timeoutMs);
    this.#autoCloseAt = this.#now() + delayMs;
    this.#timeoutHandle = setTimeout(() => {
      this.#timeoutHandle = undefined;
      this.#autoCloseAt = undefined;
      void this.stop();
    }, delayMs);
    this.#timeoutHandle.unref?.();
  }

  #clearTimer(): void {
    if (this.#timeoutHandle) {
      clearTimeout(this.#timeoutHandle);
      this.#timeoutHandle = undefined;
    }
    this.#autoCloseAt = undefined;
  }

  #enqueue(task: () => Promise<void>): Promise<void> {
    const next = this.#opChain.catch(() => undefined).then(task);
    this.#opChain = next;
    return next;
  }
}
