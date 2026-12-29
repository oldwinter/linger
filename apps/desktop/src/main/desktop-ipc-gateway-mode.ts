import { z } from "zod";

import { LANGUAGES } from "../i18n/language.js";
import {
  GATEWAY_MODE_IPC,
  type GatewayConsoleSettings,
  type GatewayConsoleSettingsPatch,
} from "../shared/gateway-mode-api.js";
import { GATEWAY_CONSOLE_THEMES } from "./config.js";
import type { GatewayModeController } from "./gateway-mode-controller.js";
import type { UnifiedGatewayBridge } from "./unified-gateway.js";

const enterOptionsSchema = z
  .object({
    force: z.boolean().optional(),
  })
  .strict()
  .optional();

const exitOptionsSchema = z
  .object({
    preferredInterfaceMode: z.enum(["simple", "expert"]).optional(),
  })
  .strict()
  .optional();

const consoleSettingsPatchSchema = z
  .object({
    theme: z.enum(GATEWAY_CONSOLE_THEMES).optional(),
    language: z.enum(LANGUAGES).optional(),
    autoStartGateway: z.boolean().optional(),
    idleUnloadTtlSec: z.number().int().min(0).max(86400).optional(),
  })
  .strict();

const clipboardTextSchema = z.string().max(256 * 1024);

export interface GatewayModeIpcOptions {
  readonly handleMainOrGateway: (
    channel: string,
    handler: (...args: unknown[]) => unknown,
  ) => void;
  readonly handleGatewayOnly: (
    channel: string,
    handler: (...args: unknown[]) => unknown,
  ) => void;
  readonly rejectForbiddenKeys: (value: unknown) => unknown;
  readonly controller: GatewayModeController | undefined;
  readonly unifiedGateway: UnifiedGatewayBridge | undefined;
  readonly getConsoleSettings: () => Promise<GatewayConsoleSettings>;
  readonly updateConsoleSettings: (
    patch: GatewayConsoleSettingsPatch,
  ) => Promise<GatewayConsoleSettings>;
  readonly copyClipboard: (text: string) => boolean | Promise<boolean>;
  readonly saveDiagnostics: () => Promise<void>;
}

export function registerGatewayModeIpcHandlers(
  options: GatewayModeIpcOptions,
): () => void {
  const {
    handleMainOrGateway,
    handleGatewayOnly,
    rejectForbiddenKeys,
    controller,
    unifiedGateway,
  } = options;

  handleMainOrGateway(GATEWAY_MODE_IPC.getState, () => {
    if (!controller) {
      return {
        appMode: "full",
        phase: "full",
        stoppedServicesCount: 0,
        stoppedServices: [],
        estimatedSavedBytes: 0,
        updatedAt: new Date().toISOString(),
      };
    }
    return controller.getState();
  });

  handleMainOrGateway(GATEWAY_MODE_IPC.checkBusy, () => {
    if (!controller) {
      return {
        busy: false,
        activeOperations: 0,
        activeModelInvokes: 0,
        voiceActive: false,
        updateTransitioning: false,
      };
    }
    return controller.checkBusy();
  });

  handleMainOrGateway(GATEWAY_MODE_IPC.enter, (rawOptions) => {
    if (!controller) {
      return {
        ok: false,
        code: "UNAVAILABLE",
        message: "Gateway Mode is unavailable.",
        state: {
          appMode: "full",
          phase: "full",
          stoppedServicesCount: 0,
          stoppedServices: [],
          estimatedSavedBytes: 0,
          updatedAt: new Date().toISOString(),
        },
      };
    }
    const parsed =
      rawOptions === undefined
        ? undefined
        : enterOptionsSchema.parse(rejectForbiddenKeys(rawOptions));
    return controller.enter(parsed);
  });

  handleMainOrGateway(GATEWAY_MODE_IPC.exit, (rawOptions) => {
    if (!controller) {
      return {
        ok: false,
        code: "UNAVAILABLE",
        message: "Gateway Mode is unavailable.",
        state: {
          appMode: "full",
          phase: "full",
          stoppedServicesCount: 0,
          stoppedServices: [],
          estimatedSavedBytes: 0,
          updatedAt: new Date().toISOString(),
        },
      };
    }
    const parsed =
      rawOptions === undefined
        ? undefined
        : exitOptionsSchema.parse(rejectForbiddenKeys(rawOptions));
    return controller.exit(parsed);
  });

  // Console-exclusive IPC (restricted solely to `app://shell/gateway.html`).
  handleGatewayOnly(GATEWAY_MODE_IPC.upgradeStandaloneToFull, () => {
    if (!controller) {
      return {
        ok: false,
        code: "UNAVAILABLE",
        message: "Gateway Mode is unavailable.",
        state: {
          appMode: "full",
          phase: "full",
          stoppedServicesCount: 0,
          stoppedServices: [],
          estimatedSavedBytes: 0,
          updatedAt: new Date().toISOString(),
        },
      };
    }
    return controller.upgradeStandaloneToFull();
  });
  handleGatewayOnly(GATEWAY_MODE_IPC.consoleGetSettings, () =>
    options.getConsoleSettings(),
  );
  handleGatewayOnly(GATEWAY_MODE_IPC.consoleUpdateSettings, (rawPatch) => {
    const parsed = consoleSettingsPatchSchema.parse(
      rejectForbiddenKeys(rawPatch),
    );
    return options.updateConsoleSettings(parsed);
  });
  handleGatewayOnly(GATEWAY_MODE_IPC.consoleNetworkActivity, () => {
    if (!unifiedGateway) {
      throw new Error("Local Computer Daemon network activity is unavailable.");
    }
    return unifiedGateway.getNetworkActivity();
  });
  handleGatewayOnly(GATEWAY_MODE_IPC.consoleClearNetworkActivity, () =>
    unifiedGateway ? unifiedGateway.clearNetworkActivity() : undefined,
  );
  handleGatewayOnly(GATEWAY_MODE_IPC.consoleCopyClipboard, async (text) =>
    Boolean(await options.copyClipboard(clipboardTextSchema.parse(text))),
  );
  handleGatewayOnly(GATEWAY_MODE_IPC.consoleSaveDiagnostics, () =>
    options.saveDiagnostics(),
  );

  return () => {};
}
