import { z } from "zod";

import {
  DEFAULT_POWER_AWAKE_MODE,
  DEFAULT_POWER_AWAKE_PAUSE_ON_LOW_BATTERY,
  POWER_AWAKE_IPC,
  POWER_AWAKE_LOW_BATTERY_THRESHOLD_PERCENT,
  POWER_AWAKE_MODES,
  type PowerAwakeStateSnapshot,
} from "../shared/power-awake-api.js";
import type { ModuleContext } from "./modules.js";
import type { PowerAwakeLingerxModule } from "./power-awake-lingerx.js";

const powerAwakePatchInput = z
  .object({
    mode: z.enum(POWER_AWAKE_MODES).optional(),
    pauseOnLowBattery: z.boolean().optional(),
  })
  .strict();

const powerAwakePauseInput = z.boolean();

const powerAwakeRunIdsInput = z
  .array(z.string().trim().min(1).max(160))
  .max(256);

function fallbackPowerAwakeSnapshot(
  ctx: ModuleContext,
): PowerAwakeStateSnapshot {
  const saved = ctx.config.get().powerAwake;
  const mode = saved?.mode ?? DEFAULT_POWER_AWAKE_MODE;
  const pauseOnLowBattery =
    saved?.pauseOnLowBattery ?? DEFAULT_POWER_AWAKE_PAUSE_ON_LOW_BATTERY;
  return {
    mode,
    pauseOnLowBattery,
    lowBatteryThresholdPercent: POWER_AWAKE_LOW_BATTERY_THRESHOLD_PERCENT,
    effectiveState: mode === "off" ? "off" : "idle",
    blocking: false,
    blockingMode: null,
    activeRunCount: 0,
    temporarilyPaused: false,
    battery: {
      supported: false,
      onBattery: false,
      percent: null,
      isLow: false,
    },
    debouncingRelease: false,
    keepOnlineActive: false,
  };
}

interface ObservableWebContents {
  readonly id?: number;
  on?: (event: string, listener: (...args: unknown[]) => void) => void;
  off?: (event: string, listener: (...args: unknown[]) => void) => void;
  removeListener?: (
    event: string,
    listener: (...args: unknown[]) => void,
  ) => void;
}

export interface PowerAwakeIpcOptions {
  readonly ctx: ModuleContext;
  readonly powerAwake: PowerAwakeLingerxModule | undefined;
  readonly handleMainFrame: (
    channel: string,
    handler: (...args: unknown[]) => unknown,
  ) => void;
  readonly handleMainOrGateway: (
    channel: string,
    handler: (...args: unknown[]) => unknown,
  ) => void;
  readonly sendToWindowAndGateway: (channel: string, payload: unknown) => void;
  readonly rejectForbiddenKeys: (value: unknown) => unknown;
  readonly getMainWebContents?: () => unknown;
}

export function registerPowerAwakeIpc(
  options: PowerAwakeIpcOptions,
): () => void {
  const {
    ctx,
    powerAwake,
    handleMainFrame,
    handleMainOrGateway,
    sendToWindowAndGateway,
    rejectForbiddenKeys,
    getMainWebContents,
  } = options;

  let activeContents: ObservableWebContents | undefined;
  let activeToken = 0;
  let detachActiveContents: (() => void) | undefined;

  const detachCurrentObserver = (): void => {
    const detach = detachActiveContents;
    detachActiveContents = undefined;
    activeContents = undefined;
    detach?.();
  };

  const clearRendererRunsForToken = (token: number): void => {
    // Ignore stale destroyed/gone callbacks from an already-replaced WebContents
    // so a previous window closing never clobbers the active window's leases.
    if (token !== activeToken) return;
    powerAwake?.clearSource("renderer:runs");
  };

  const observeRendererLifecycle = (): void => {
    const contents = getMainWebContents?.() as
      | ObservableWebContents
      | undefined;
    if (!contents || typeof contents.on !== "function") {
      return;
    }
    if (activeContents === contents) {
      return;
    }
    // Detach the previous WebContents immediately so dead windows never retain
    // strong references or fire stale cleanup listeners later.
    detachCurrentObserver();

    const token = ++activeToken;
    activeContents = contents;

    const detach = (): void => {
      const remove =
        typeof contents.off === "function"
          ? contents.off.bind(contents)
          : typeof contents.removeListener === "function"
            ? contents.removeListener.bind(contents)
            : undefined;
      remove?.("did-start-navigation", onNavigate);
      remove?.("render-process-gone", onGone);
      remove?.("destroyed", onGone);
    };

    const onNavigate = (
      _event: unknown,
      _url: unknown,
      isInPlace: unknown,
      isMainFrame: unknown,
    ): void => {
      if (isMainFrame !== false && isInPlace !== true) {
        clearRendererRunsForToken(token);
      }
    };

    const onGone = (): void => {
      if (activeToken === token) {
        detachCurrentObserver();
      } else {
        detach();
      }
      clearRendererRunsForToken(token);
    };

    contents.on("did-start-navigation", onNavigate);
    contents.on("render-process-gone", onGone);
    contents.on("destroyed", onGone);
    detachActiveContents = detach;
  };

  const readSnapshot = (): PowerAwakeStateSnapshot =>
    powerAwake ? powerAwake.snapshot() : fallbackPowerAwakeSnapshot(ctx);

  handleMainOrGateway(POWER_AWAKE_IPC.powerAwakeGetState, () => readSnapshot());

  handleMainOrGateway(POWER_AWAKE_IPC.powerAwakeUpdate, (rawPatch) => {
    const parsed = powerAwakePatchInput.parse(rejectForbiddenKeys(rawPatch));
    if (powerAwake) {
      return powerAwake.updatePreferences(parsed);
    }
    const prev = ctx.config.get().powerAwake;
    ctx.config.update({
      powerAwake: {
        mode: parsed.mode ?? prev?.mode ?? DEFAULT_POWER_AWAKE_MODE,
        pauseOnLowBattery:
          parsed.pauseOnLowBattery ??
          prev?.pauseOnLowBattery ??
          DEFAULT_POWER_AWAKE_PAUSE_ON_LOW_BATTERY,
      },
    });
    const next = fallbackPowerAwakeSnapshot(ctx);
    sendToWindowAndGateway(POWER_AWAKE_IPC.powerAwakeStateEvent, next);
    return next;
  });

  handleMainOrGateway(
    POWER_AWAKE_IPC.powerAwakeSetTemporaryPause,
    (rawPaused) => {
      const paused = powerAwakePauseInput.parse(rawPaused);
      if (powerAwake) {
        return powerAwake.setTemporaryPause(paused);
      }
      return fallbackPowerAwakeSnapshot(ctx);
    },
  );

  handleMainFrame(POWER_AWAKE_IPC.powerAwakeSyncActiveRuns, (rawRunIds) => {
    const runIds = powerAwakeRunIdsInput.parse(rawRunIds);
    observeRendererLifecycle();
    if (powerAwake) {
      return powerAwake.syncRendererActiveRuns(runIds);
    }
    return fallbackPowerAwakeSnapshot(ctx);
  });

  const offBus = ctx.bus.on("power-awake.changed", (state) => {
    sendToWindowAndGateway(POWER_AWAKE_IPC.powerAwakeStateEvent, state);
  });

  return () => {
    activeToken += 1;
    detachCurrentObserver();
    powerAwake?.clearSource("renderer:runs");
    offBus();
  };
}
