// IPC registration for main-window Watch PiP controls and preference sync.
// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone,
// ref b2511c5411ecae7a0f8262b4f86868805a6c8c7c).
import { z } from "zod";

import {
  DEFAULT_WATCH_PIP_PREFERENCES,
  WATCH_PIP_IPC,
  type WatchPipDesktopState,
} from "../../shared/watch-pip-api.js";
import type { ModuleContext } from "../modules.js";
import type { WatchPipModule } from "./module.js";

const sessionIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(160)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/, "Invalid session ID")
  .refine((v) => !v.includes(".."), "Invalid session ID");

const preferencesPatchSchema = z
  .object({
    autoShow: z.boolean().optional(),
    alwaysOnTop: z.boolean().optional(),
    hideInFullscreen: z.boolean().optional(),
    contentProtection: z.boolean().optional(),
  })
  .strict();

const optionalSessionIdSchema = z
  .union([z.undefined(), z.null(), sessionIdSchema])
  .transform((value) => (typeof value === "string" ? value : undefined));

const expandedModalSessionSchema = z.union([z.null(), sessionIdSchema]);

function fallbackState(ctx: ModuleContext): WatchPipDesktopState {
  const saved = ctx.config.get().watchPip;
  return {
    supported: false,
    visible: false,
    activeCount: 0,
    preferences: {
      autoShow: saved?.autoShow ?? DEFAULT_WATCH_PIP_PREFERENCES.autoShow,
      alwaysOnTop:
        saved?.alwaysOnTop ?? DEFAULT_WATCH_PIP_PREFERENCES.alwaysOnTop,
      hideInFullscreen:
        saved?.hideInFullscreen ??
        DEFAULT_WATCH_PIP_PREFERENCES.hideInFullscreen,
      contentProtection:
        saved?.contentProtection ??
        DEFAULT_WATCH_PIP_PREFERENCES.contentProtection,
    },
    hasCustomBounds: Boolean(saved?.bounds),
  };
}

export interface WatchPipIpcOptions {
  readonly ctx: ModuleContext;
  readonly watchPip: WatchPipModule | undefined;
  readonly handleMainFrame: (
    channel: string,
    handler: (...args: unknown[]) => unknown,
  ) => void;
  readonly sendToWindow: (channel: string, payload: unknown) => boolean;
  readonly rejectForbiddenKeys: (value: unknown) => unknown;
}

export function registerWatchPipIpc(options: WatchPipIpcOptions): () => void {
  const { ctx, watchPip, handleMainFrame, sendToWindow, rejectForbiddenKeys } =
    options;

  handleMainFrame(WATCH_PIP_IPC.watchPipGetState, () =>
    watchPip ? watchPip.desktopState() : fallbackState(ctx),
  );

  handleMainFrame(WATCH_PIP_IPC.watchPipUpdatePreferences, (rawPatch) => {
    const parsed = preferencesPatchSchema.parse(rejectForbiddenKeys(rawPatch));
    if (watchPip) {
      return watchPip.updatePreferences(parsed);
    }
    const prev = ctx.config.get().watchPip;
    ctx.config.update({
      watchPip: {
        autoShow:
          parsed.autoShow ??
          prev?.autoShow ??
          DEFAULT_WATCH_PIP_PREFERENCES.autoShow,
        alwaysOnTop:
          parsed.alwaysOnTop ??
          prev?.alwaysOnTop ??
          DEFAULT_WATCH_PIP_PREFERENCES.alwaysOnTop,
        hideInFullscreen:
          parsed.hideInFullscreen ??
          prev?.hideInFullscreen ??
          DEFAULT_WATCH_PIP_PREFERENCES.hideInFullscreen,
        contentProtection:
          parsed.contentProtection ??
          prev?.contentProtection ??
          DEFAULT_WATCH_PIP_PREFERENCES.contentProtection,
        ...(prev?.bounds ? { bounds: prev.bounds } : {}),
      },
    });
    const next = fallbackState(ctx);
    sendToWindow(WATCH_PIP_IPC.watchPipStateEvent, next);
    return next;
  });

  handleMainFrame(WATCH_PIP_IPC.watchPipOpen, (rawSessionId) => {
    const sessionId = optionalSessionIdSchema.parse(rawSessionId);
    if (!watchPip) {
      return {
        ok: false,
        state: fallbackState(ctx),
        error: "Watch PiP is unavailable",
      };
    }
    return watchPip.openManual(sessionId);
  });

  handleMainFrame(WATCH_PIP_IPC.watchPipClose, (rawSessionId) => {
    const sessionId = optionalSessionIdSchema.parse(rawSessionId);
    if (!watchPip) {
      return { ok: true, state: fallbackState(ctx) };
    }
    return watchPip.dismissSession(sessionId, { manual: true });
  });

  handleMainFrame(WATCH_PIP_IPC.watchPipResetPosition, () =>
    watchPip ? watchPip.resetPosition() : fallbackState(ctx),
  );

  handleMainFrame(WATCH_PIP_IPC.watchPipSetExpandedModalSession, (rawId) => {
    const sessionId = expandedModalSessionSchema.parse(rawId);
    watchPip?.setExpandedModalSession(sessionId);
  });

  const offBus = ctx.bus.on("watch-pip.changed", (state) => {
    sendToWindow(WATCH_PIP_IPC.watchPipStateEvent, state);
  });

  return () => {
    offBus();
  };
}
