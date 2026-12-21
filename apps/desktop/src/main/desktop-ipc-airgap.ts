import { z } from "zod";

import {
  CORE_MODULE_IDS,
  IPC,
  type CoreModuleId,
  type DesktopAirgapState,
  type DesktopCoreModulesState,
} from "../shared/api.js";
import type { BusEvents, EventBus, Module, ModuleContext } from "./modules.js";

export interface DesktopAirgapHost extends Module {
  getState(): DesktopAirgapState;
  setEnabled(enabled: boolean, source?: string): Promise<DesktopAirgapState>;
}

export interface DesktopCoreModulesHost extends Module {
  getState(): DesktopCoreModulesState;
  refreshExternalConnectorsStatus?(): Promise<boolean>;
  setEnabled(
    moduleId: CoreModuleId,
    enabled: boolean,
  ): Promise<DesktopCoreModulesState>;
  resetDefaults(): Promise<DesktopCoreModulesState>;
}

const airgapSetInput = z.object({
  enabled: z.boolean(),
  source: z.string().trim().min(1).max(64).optional(),
});

const coreModuleSetInput = z.object({
  moduleId: z.enum(CORE_MODULE_IDS),
  enabled: z.boolean(),
});

function tryGetModule<T extends Module>(
  ctx: ModuleContext,
  name: string,
): T | undefined {
  try {
    return ctx.get<T>(name);
  } catch {
    return undefined;
  }
}

export function registerAirgapAndCoreModulesIpc(
  ctx: ModuleContext,
  handleMainFrame: (
    channel: string,
    handler: (...args: unknown[]) => unknown,
  ) => void,
  sendToWindow: (channel: string, payload: unknown) => void,
  handleAirgap: (
    channel: string,
    handler: (...args: unknown[]) => unknown,
  ) => void = handleMainFrame,
  sendAirgapEvent: (channel: string, payload: unknown) => void = sendToWindow,
): (() => void)[] {
  const airgap = tryGetModule<DesktopAirgapHost>(ctx, "AirgapController");
  const coreModules = tryGetModule<DesktopCoreModulesHost>(
    ctx,
    "CoreModulesController",
  );
  const unsubscribes: (() => void)[] = [];

  if (airgap) {
    handleAirgap(IPC.airgapState, () => airgap.getState());
    handleAirgap(IPC.airgapSet, (payload) => {
      const parsed = airgapSetInput.parse(payload);
      return airgap.setEnabled(parsed.enabled, parsed.source ?? "renderer");
    });
    unsubscribes.push(
      ctx.bus.on("airgap.changed", () =>
        sendAirgapEvent(IPC.airgapStateEvent, airgap.getState()),
      ),
    );
  }

  if (coreModules) {
    handleMainFrame(IPC.coreModulesState, async () => {
      await coreModules.refreshExternalConnectorsStatus?.().catch(() => false);
      return coreModules.getState();
    });
    handleMainFrame(IPC.coreModulesSet, (payload) => {
      const parsed = coreModuleSetInput.parse(payload);
      return coreModules.setEnabled(parsed.moduleId, parsed.enabled);
    });
    handleMainFrame(IPC.coreModulesReset, () => coreModules.resetDefaults());
    unsubscribes.push(
      ctx.bus.on("core-modules.changed", () =>
        sendToWindow(IPC.coreModulesStateEvent, coreModules.getState()),
      ),
    );
  }

  return unsubscribes;
}

export function subscribeOptionalBusEvents(
  bus: EventBus,
  sendToWindow: (channel: string, payload: unknown) => void,
  entries: ReadonlyArray<
    readonly [
      enabled: boolean,
      event: keyof BusEvents,
      channel: string,
      read: () => unknown,
    ]
  >,
): (() => void)[] {
  const offs: (() => void)[] = [];
  for (const [enabled, event, channel, read] of entries) {
    if (enabled) {
      offs.push(bus.on(event, () => sendToWindow(channel, read())));
    }
  }
  return offs;
}
