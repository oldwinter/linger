// Origin-checked main-SPA IPC registration for Global Dictation
// (Anarlog Wave 2 PR-W2-B2). Zero runtime Electron imports.

import { z } from "zod";

import {
  DEFAULT_GLOBAL_DICTATION_SETTINGS,
  GLOBAL_DICTATION_IPC,
  GLOBAL_DICTATION_MODES,
  type GlobalDictationActionResult,
  type GlobalDictationCopyResult,
  type GlobalDictationPermissionActionResult,
  type GlobalDictationSettings,
  type GlobalDictationSettingsPatch,
  type GlobalDictationStateSnapshot,
} from "../../shared/global-dictation-api.js";
import { rejectForbiddenKeys } from "../desktop-ipc-sanitizers.js";
import type { ModuleContext } from "../modules.js";
import type { DesktopPermissionHost } from "../system-permissions.js";
import type { GlobalDictationController } from "./controller.js";
import { validateGlobalDictationShortcut } from "./shortcut-policy.js";

export const globalDictationSettingsPatchSchema = z
  .object({
    enabled: z.boolean().optional(),
    mode: z.enum(GLOBAL_DICTATION_MODES).optional(),
    shortcut: z
      .union([z.null(), z.string().trim().min(1).max(64)])
      .optional()
      .superRefine((value, ctx) => {
        if (value === undefined || value === null) return;
        const checked = validateGlobalDictationShortcut(value);
        if (!checked.ok) {
          ctx.addIssue({
            code: "custom",
            message: `${checked.code}: ${checked.message}`,
          });
        }
      }),
    livePreviewEnabled: z.boolean().optional(),
    autoInject: z.boolean().optional(),
  })
  .strict();

const previewExpandedSchema = z.boolean();

export interface GlobalDictationDesktopHost {
  getSettings(): GlobalDictationSettings;
  updateSettings(patch: GlobalDictationSettingsPatch): GlobalDictationSettings;
  getState(): GlobalDictationStateSnapshot;
  startTestSession(): Promise<GlobalDictationActionResult>;
  stopTestSession(): Promise<GlobalDictationActionResult>;
  cancelSession(): Promise<GlobalDictationActionResult>;
  copyLastDictation(): Promise<GlobalDictationCopyResult>;
  clearLastDictation(): GlobalDictationStateSnapshot;
  openAccessibilitySettings(): Promise<GlobalDictationPermissionActionResult>;
  setPreviewExpanded(expanded: boolean): GlobalDictationStateSnapshot;
}

export interface RegisterGlobalDictationIpcOptions {
  readonly handle: (
    channel: string,
    handler: (...args: unknown[]) => unknown,
  ) => void;
  readonly sendToWindow: (channel: string, payload: unknown) => boolean;
  readonly ctx: ModuleContext;
  readonly host?: GlobalDictationDesktopHost;
  readonly permissions?: DesktopPermissionHost;
}

function optionalGlobalDictationHost(
  ctx: ModuleContext,
): GlobalDictationDesktopHost | undefined {
  try {
    return ctx.get<GlobalDictationController>("GlobalDictation");
  } catch {
    return undefined;
  }
}

function fallbackSettings(ctx: ModuleContext): GlobalDictationSettings {
  const saved = ctx.config.get().globalDictation;
  if (!saved) return { ...DEFAULT_GLOBAL_DICTATION_SETTINGS };
  return {
    enabled: saved.enabled,
    mode: saved.mode,
    shortcut: saved.shortcut,
    livePreviewEnabled: saved.livePreviewEnabled,
    autoInject: saved.autoInject,
  };
}

/**
 * Registers `window.lingerDesktop.globalDictation` IPC handlers through
 * `DesktopIpcModule`'s origin-checked main-frame handler wrapper.
 */
export function registerGlobalDictationIpc(
  options: RegisterGlobalDictationIpcOptions,
): () => void {
  const { handle, sendToWindow, ctx } = options;
  const resolveHost = (): GlobalDictationDesktopHost | undefined =>
    options.host ?? optionalGlobalDictationHost(ctx);

  const requireHost = (): GlobalDictationDesktopHost => {
    const host = resolveHost();
    if (!host) {
      throw new Error("Global Dictation is unavailable");
    }
    return host;
  };

  handle(GLOBAL_DICTATION_IPC.globalDictationGetSettings, () => {
    const host = resolveHost();
    return host ? host.getSettings() : fallbackSettings(ctx);
  });

  handle(GLOBAL_DICTATION_IPC.globalDictationUpdateSettings, (rawPatch) => {
    const parsed = globalDictationSettingsPatchSchema.parse(
      rejectForbiddenKeys(rawPatch),
    );
    return requireHost().updateSettings(parsed);
  });

  handle(GLOBAL_DICTATION_IPC.globalDictationGetState, () =>
    requireHost().getState(),
  );

  handle(GLOBAL_DICTATION_IPC.globalDictationStartTestSession, () =>
    requireHost().startTestSession(),
  );

  handle(GLOBAL_DICTATION_IPC.globalDictationStopTestSession, () =>
    requireHost().stopTestSession(),
  );

  handle(GLOBAL_DICTATION_IPC.globalDictationCancelSession, () =>
    requireHost().cancelSession(),
  );

  handle(GLOBAL_DICTATION_IPC.globalDictationCopyLastDictation, () =>
    requireHost().copyLastDictation(),
  );

  handle(GLOBAL_DICTATION_IPC.globalDictationClearLastDictation, () =>
    requireHost().clearLastDictation(),
  );

  handle(GLOBAL_DICTATION_IPC.globalDictationOpenAccessibilitySettings, () =>
    requireHost().openAccessibilitySettings(),
  );

  handle(
    GLOBAL_DICTATION_IPC.globalDictationSetPreviewExpanded,
    (rawExpanded) => {
      const expanded = previewExpandedSchema.parse(rawExpanded);
      return requireHost().setPreviewExpanded(expanded);
    },
  );

  const offBus = ctx.bus.on("global-dictation.changed", (state) => {
    sendToWindow(GLOBAL_DICTATION_IPC.globalDictationStateEvent, state);
  });

  return () => {
    offBus();
  };
}
