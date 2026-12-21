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
  };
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

  const observedContents = new WeakSet<object>();
  const cleanups: (() => void)[] = [];

  const clearRendererRuns = (): void => {
    powerAwake?.clearSource("renderer:runs");
  };

  const observeRendererLifecycle = (): void => {
    const contents = getMainWebContents?.() as
      | {
          on?: (event: string, listener: (...args: unknown[]) => void) => void;
          off?: (event: string, listener: (...args: unknown[]) => void) => void;
        }
      | undefined;
    if (
      !contents ||
      typeof contents.on !== "function" ||
      observedContents.has(contents)
    ) {
      return;
    }
    observedContents.add(contents);
    const onNavigate = (
      _event: unknown,
      _url: unknown,
      isInPlace: unknown,
      isMainFrame: unknown,
    ): void => {
      if (isMainFrame !== false && isInPlace !== true) {
        clearRendererRuns();
      }
    };
    const onGone = (): void => {
      clearRendererRuns();
    };
    contents.on("did-start-navigation", onNavigate);
    contents.on("render-process-gone", onGone);
    contents.on("destroyed", onGone);
    cleanups.push(() => {
      contents.off?.("did-start-navigation", onNavigate);
      contents.off?.("render-process-gone", onGone);
      contents.off?.("destroyed", onGone);
    });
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
  cleanups.push(offBus);

  return () => {
    clearRendererRuns();
    for (const off of cleanups.splice(0)) off();
  };
}
