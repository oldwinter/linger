import {
  ipcMain,
  type BrowserWindow,
  type IpcMainEvent,
  type IpcMainInvokeEvent,
  type Session,
  type WebContents,
} from "electron";
import { z } from "zod";

import type { Language } from "../../i18n/language.js";
import {
  POINT_CHAT_IPC,
  type PointChatBounds,
  type PointChatCardState,
  type PointChatHoverPayload,
  type PointChatOverlayState,
  type PointChatPlatform,
  type PointChatSettingsPatch,
  type PointChatSettingsState,
  type PointChatStage,
} from "../../shared/point-chat.js";
import { rejectForbiddenKeys } from "../desktop-ipc-sanitizers.js";
import type { Module, ModuleContext } from "../modules.js";
import { shellGeistFontResponse } from "../shell-font.js";
import type { DesktopPermissionHost } from "../system-permissions.js";
import { getCardHtml, getOverlayHtml } from "./shell-assets.js";

export const POINT_CHAT_BASE_URL = "app://point-chat";
export const POINT_CHAT_OVERLAY_URL = `${POINT_CHAT_BASE_URL}/overlay`;
export const POINT_CHAT_CARD_URL = `${POINT_CHAT_BASE_URL}/chat`;
export const POINT_CHAT_CSP =
  "default-src 'none'; font-src 'self'; img-src 'self' data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; media-src 'self' blob:; connect-src 'none'; object-src 'none'; base-uri 'none'";

const SAFE_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/u;

const boundsSchema: z.ZodType<PointChatBounds> = z
  .object({
    x: z.number().finite(),
    y: z.number().finite(),
    width: z.number().finite().positive().max(32_768),
    height: z.number().finite().positive().max(32_768),
  })
  .strict();

const pointInputSchema = z
  .object({
    x: z.number().finite(),
    y: z.number().finite(),
  })
  .strict();

const scopeDeltaSchema = z
  .object({
    token: z.string().trim().min(1).max(256),
    delta: z.union([z.literal(-1), z.literal(1)]),
  })
  .strict();

const commitElementSchema = z
  .object({
    token: z.string().trim().min(1).max(256).optional(),
    x: z.number().finite(),
    y: z.number().finite(),
    bounds: boundsSchema,
    mode: z.enum(["element", "window"]),
  })
  .strict();

const commitRegionSchema = z
  .object({
    bounds: boundsSchema,
  })
  .strict();

const overlayPermissionSchema = z.enum(["accessibility", "screen_recording"]);
const cardPermissionSchema = z.enum([
  "accessibility",
  "screen_recording",
  "microphone",
]);

const settingsPatchSchema = z
  .object({
    enabled: z.boolean().optional(),
    shortcut: z.string().trim().min(1).max(64).optional(),
    includeScreenshot: z.boolean().optional(),
    includeSurroundingContext: z.boolean().optional(),
    defaultAgentActorId: z.string().trim().regex(SAFE_ID_RE).optional(),
  })
  .strict();

const selectAgentSchema = z.string().trim().regex(SAFE_ID_RE);

const toggleOptionSchema = z
  .object({
    includeScreenshot: z.boolean().optional(),
    includeSurrounding: z.boolean().optional(),
  })
  .strict();

const submitSchema = z
  .object({
    prompt: z.string().trim().min(1).max(20_000),
  })
  .strict();

const transcribeWavSchema = z
  .object({
    audioWavBase64: z
      .string()
      .trim()
      .min(44)
      .max(16 * 1024 * 1024),
    language: z.string().trim().min(1).max(32).optional(),
  })
  .strict();

const resizeSchema = z
  .object({
    width: z.number().finite().positive().max(1_600).optional(),
    height: z.number().finite().positive().max(1_600),
  })
  .strict();

export interface PointChatDesktopHost {
  getSettings(): PointChatSettingsState;
  updateSettings(patch: PointChatSettingsPatch): PointChatSettingsState;
  startSession(): Promise<{ readonly ok: boolean; readonly error?: string }>;
}

export interface PointChatWindowIpcHost {
  isOverlaySender(event: IpcMainEvent | IpcMainInvokeEvent): boolean;
  isCardSender(event: IpcMainEvent | IpcMainInvokeEvent): boolean;
  getOverlayStateForSender(
    event: IpcMainInvokeEvent,
  ): PointChatOverlayState | null;
  hoverAt(point: {
    readonly x: number;
    readonly y: number;
  }): Promise<PointChatHoverPayload | null>;
  adjustScope(input: {
    token: string;
    delta: -1 | 1;
  }): Promise<PointChatHoverPayload | null>;
  commitElement(input: {
    token?: string;
    x: number;
    y: number;
    bounds: PointChatBounds;
    mode: "element" | "window";
  }): Promise<{ readonly ok: boolean; readonly error?: string }>;
  commitRegion(input: {
    bounds: PointChatBounds;
  }): Promise<{ readonly ok: boolean; readonly error?: string }>;
  openPermission(
    kind: "accessibility" | "screen_recording" | "microphone",
  ): Promise<void>;
  cancel(): void;
  getCardState(): PointChatCardState;
  selectAgent(actorId: string): Promise<void>;
  toggleOption(patch: {
    includeScreenshot?: boolean;
    includeSurrounding?: boolean;
  }): Promise<void>;
  submit(input: {
    prompt: string;
  }): Promise<{ readonly ok: boolean; readonly error?: string }>;
  cancelRun(): Promise<void>;
  repoint(): Promise<void>;
  openInMain(): Promise<{ readonly ok: boolean; readonly error?: string }>;
  signIn(): void;
  transcribeWav(input: {
    audioWavBase64: string;
    language?: string;
  }): Promise<
    | { readonly ok: true; readonly transcript: string }
    | { readonly ok: false; readonly error: string }
  >;
  resizeCard(size: { width?: number; height: number }): void;
  close(): void;
}

export interface RegisterPointChatDesktopIpcOptions {
  readonly handle: (
    channel: string,
    handler: (...args: unknown[]) => unknown,
  ) => void;
  readonly ctx: ModuleContext;
  readonly host?: PointChatDesktopHost;
}

function optionalPointChatHost(
  ctx: ModuleContext,
): PointChatDesktopHost | undefined {
  try {
    return ctx.get<Module>("PointChat") as unknown as PointChatDesktopHost;
  } catch {
    return undefined;
  }
}

/**
 * Registers main-window `window.lingerDesktop.pointChat` IPC channels through
 * DesktopIpcModule's origin-checked main-frame handler wrapper.
 */
export function registerPointChatDesktopIpc(
  options: RegisterPointChatDesktopIpcOptions,
): void {
  const { handle, ctx } = options;
  const resolveHost = (): PointChatDesktopHost | undefined =>
    options.host ?? optionalPointChatHost(ctx);

  handle(POINT_CHAT_IPC.getSettings, () => {
    const host = resolveHost();
    if (!host) throw new Error("Point & Chat is unavailable");
    return host.getSettings();
  });

  handle(POINT_CHAT_IPC.updateSettings, (rawPatch) => {
    const host = resolveHost();
    if (!host) throw new Error("Point & Chat is unavailable");
    const parsed = settingsPatchSchema.parse(rejectForbiddenKeys(rawPatch));
    return host.updateSettings(parsed);
  });

  handle(POINT_CHAT_IPC.startSession, () => {
    const host = resolveHost();
    if (!host) return { ok: false, error: "Point & Chat is unavailable." };
    return host.startSession();
  });
}

/**
 * Registers isolated overlay and card `ipcMain` channels with strict
 * `webContents` and `app://point-chat/{overlay,chat}` origin enforcement.
 */
export function registerPointChatWindowIpc(
  host: PointChatWindowIpcHost,
): () => void {
  const requireOverlay = (event: IpcMainInvokeEvent): void => {
    if (!host.isOverlaySender(event)) throw new Error("Not allowed");
  };
  const requireCard = (event: IpcMainInvokeEvent): void => {
    if (!host.isCardSender(event)) throw new Error("Not allowed");
  };

  ipcMain.handle(POINT_CHAT_IPC.overlayGetState, (event) => {
    requireOverlay(event);
    const state = host.getOverlayStateForSender(event);
    if (!state) throw new Error("Overlay state unavailable");
    return state;
  });

  ipcMain.handle(POINT_CHAT_IPC.overlayHover, (event, rawInput: unknown) => {
    requireOverlay(event);
    const parsed = pointInputSchema.safeParse(rawInput);
    if (!parsed.success) return null;
    return host.hoverAt(parsed.data);
  });

  ipcMain.handle(
    POINT_CHAT_IPC.overlayScopeDelta,
    (event, rawInput: unknown) => {
      requireOverlay(event);
      const parsed = scopeDeltaSchema.safeParse(rawInput);
      if (!parsed.success) return null;
      return host.adjustScope(parsed.data);
    },
  );

  ipcMain.handle(
    POINT_CHAT_IPC.overlayCommitElement,
    (event, rawInput: unknown) => {
      requireOverlay(event);
      const parsed = commitElementSchema.safeParse(rawInput);
      if (!parsed.success) {
        return { ok: false, error: "Invalid selection bounds." };
      }
      return host.commitElement(parsed.data);
    },
  );

  ipcMain.handle(
    POINT_CHAT_IPC.overlayCommitRegion,
    (event, rawInput: unknown) => {
      requireOverlay(event);
      const parsed = commitRegionSchema.safeParse(rawInput);
      if (!parsed.success) {
        return { ok: false, error: "Invalid region bounds." };
      }
      return host.commitRegion(parsed.data);
    },
  );

  ipcMain.handle(
    POINT_CHAT_IPC.overlayOpenPermission,
    (event, rawKind: unknown) => {
      requireOverlay(event);
      const parsed = overlayPermissionSchema.safeParse(rawKind);
      if (!parsed.success) return;
      return host.openPermission(parsed.data);
    },
  );

  const onOverlayCancel = (event: IpcMainEvent): void => {
    if (!host.isOverlaySender(event)) return;
    host.cancel();
  };
  ipcMain.on(POINT_CHAT_IPC.overlayCancel, onOverlayCancel);

  ipcMain.handle(POINT_CHAT_IPC.cardGetState, (event) => {
    requireCard(event);
    return host.getCardState();
  });

  ipcMain.handle(
    POINT_CHAT_IPC.cardSelectAgent,
    (event, rawActorId: unknown) => {
      requireCard(event);
      const parsed = selectAgentSchema.safeParse(rawActorId);
      if (!parsed.success) return;
      return host.selectAgent(parsed.data);
    },
  );

  ipcMain.handle(
    POINT_CHAT_IPC.cardToggleOption,
    (event, rawPatch: unknown) => {
      requireCard(event);
      const parsed = toggleOptionSchema.safeParse(rawPatch);
      if (!parsed.success) return;
      return host.toggleOption(parsed.data);
    },
  );

  ipcMain.handle(POINT_CHAT_IPC.cardSubmit, (event, rawInput: unknown) => {
    requireCard(event);
    const parsed = submitSchema.safeParse(rawInput);
    if (!parsed.success) {
      return { ok: false, error: "Enter a question first." };
    }
    return host.submit(parsed.data);
  });

  ipcMain.handle(POINT_CHAT_IPC.cardCancelRun, (event) => {
    requireCard(event);
    return host.cancelRun();
  });

  ipcMain.handle(POINT_CHAT_IPC.cardRepoint, (event) => {
    requireCard(event);
    return host.repoint();
  });

  ipcMain.handle(POINT_CHAT_IPC.cardOpenInMain, (event) => {
    requireCard(event);
    return host.openInMain();
  });

  ipcMain.handle(
    POINT_CHAT_IPC.cardOpenPermission,
    (event, rawKind: unknown) => {
      requireCard(event);
      const parsed = cardPermissionSchema.safeParse(rawKind);
      if (!parsed.success) return;
      return host.openPermission(parsed.data);
    },
  );

  ipcMain.handle(
    POINT_CHAT_IPC.cardTranscribeWav,
    (event, rawInput: unknown) => {
      requireCard(event);
      const parsed = transcribeWavSchema.safeParse(rawInput);
      if (!parsed.success) {
        return { ok: false as const, error: "Invalid audio payload." };
      }
      return host.transcribeWav(parsed.data);
    },
  );

  const onCardSignIn = (event: IpcMainEvent): void => {
    if (!host.isCardSender(event)) return;
    host.signIn();
  };
  const onCardResize = (event: IpcMainEvent, rawSize: unknown): void => {
    if (!host.isCardSender(event)) return;
    const parsed = resizeSchema.safeParse(rawSize);
    if (!parsed.success) return;
    host.resizeCard(parsed.data);
  };
  const onCardClose = (event: IpcMainEvent): void => {
    if (!host.isCardSender(event)) return;
    host.close();
  };

  ipcMain.on(POINT_CHAT_IPC.cardSignIn, onCardSignIn);
  ipcMain.on(POINT_CHAT_IPC.cardResize, onCardResize);
  ipcMain.on(POINT_CHAT_IPC.cardClose, onCardClose);

  return () => {
    ipcMain.removeHandler(POINT_CHAT_IPC.overlayGetState);
    ipcMain.removeHandler(POINT_CHAT_IPC.overlayHover);
    ipcMain.removeHandler(POINT_CHAT_IPC.overlayScopeDelta);
    ipcMain.removeHandler(POINT_CHAT_IPC.overlayCommitElement);
    ipcMain.removeHandler(POINT_CHAT_IPC.overlayCommitRegion);
    ipcMain.removeHandler(POINT_CHAT_IPC.overlayOpenPermission);
    ipcMain.removeListener(POINT_CHAT_IPC.overlayCancel, onOverlayCancel);
    ipcMain.removeHandler(POINT_CHAT_IPC.cardGetState);
    ipcMain.removeHandler(POINT_CHAT_IPC.cardSelectAgent);
    ipcMain.removeHandler(POINT_CHAT_IPC.cardToggleOption);
    ipcMain.removeHandler(POINT_CHAT_IPC.cardSubmit);
    ipcMain.removeHandler(POINT_CHAT_IPC.cardCancelRun);
    ipcMain.removeHandler(POINT_CHAT_IPC.cardRepoint);
    ipcMain.removeHandler(POINT_CHAT_IPC.cardOpenInMain);
    ipcMain.removeHandler(POINT_CHAT_IPC.cardOpenPermission);
    ipcMain.removeHandler(POINT_CHAT_IPC.cardTranscribeWav);
    ipcMain.removeListener(POINT_CHAT_IPC.cardSignIn, onCardSignIn);
    ipcMain.removeListener(POINT_CHAT_IPC.cardResize, onCardResize);
    ipcMain.removeListener(POINT_CHAT_IPC.cardClose, onCardClose);
  };
}

export function hardenPointChatWebContents(win: BrowserWindow): void {
  const contents = win.webContents;
  contents.on("will-navigate", (event) => event.preventDefault());
  contents.setWindowOpenHandler(() => ({ action: "deny" }));
  contents.on("will-attach-webview", (event) => event.preventDefault());
}

export function configurePointChatPanelLayer(
  win: BrowserWindow,
  platform: PointChatPlatform,
  macLevel: "floating" | "screen-saver",
): void {
  if (platform === "darwin") {
    win.setVisibleOnAllWorkspaces?.(true, {
      visibleOnFullScreen: true,
      skipTransformProcessType: true,
    });
    win.setAlwaysOnTop?.(true, macLevel);
  } else {
    win.setMenuBarVisibility?.(false);
    win.setAlwaysOnTop?.(true, "pop-up-menu");
  }
}

export function installPointChatPermissionHandlers(
  pages: Session,
  options: {
    readonly platform: PointChatPlatform;
    readonly permissions?: DesktopPermissionHost;
    readonly isActiveForAudio: (webContents: WebContents | null) => boolean;
    readonly currentStage: () => PointChatStage;
  },
): void {
  const isAllowedAudioMedia = (
    webContents: WebContents | null,
    permission: string,
    requestingUrl: string,
    mediaTypes?: readonly string[],
  ): boolean => {
    const stage = options.currentStage();
    return (
      permission === "media" &&
      options.isActiveForAudio(webContents) &&
      requestingUrl.startsWith(POINT_CHAT_CARD_URL) &&
      (stage === "composer" || stage === "chat") &&
      (!mediaTypes || mediaTypes.every((t) => t === "audio"))
    );
  };

  pages.setPermissionCheckHandler?.(
    (webContents, permission, requestingOrigin, details) => {
      const meta = details as
        | { mediaType?: string; requestingUrl?: string }
        | undefined;
      if (meta?.mediaType && meta.mediaType !== "audio") return false;
      const url =
        meta?.requestingUrl ||
        (requestingOrigin === "app://point-chat"
          ? POINT_CHAT_CARD_URL
          : requestingOrigin);
      return isAllowedAudioMedia(webContents, permission, url);
    },
  );

  pages.setPermissionRequestHandler?.(
    (webContents, permission, callback, details) => {
      const meta = details as
        | { mediaTypes?: readonly string[]; requestingUrl?: string }
        | undefined;
      if (
        !isAllowedAudioMedia(
          webContents,
          permission,
          meta?.requestingUrl ?? "",
          meta?.mediaTypes,
        )
      ) {
        callback(false);
        return;
      }
      if (options.platform === "darwin" && options.permissions) {
        const mic = options.permissions.permissions
          .status()
          .find((p) => p.id === "microphone");
        if (mic && mic.state !== "granted") {
          void options.permissions.permissions
            .prompt("microphone")
            .then((updated) =>
              callback(
                updated.find((p) => p.id === "microphone")?.state === "granted",
              ),
            )
            .catch(() => callback(false));
          return;
        }
      }
      callback(true);
    },
  );
}

export function servePointChatProtocolRequest(
  request: Request,
  language: Language,
): Response {
  const url = new URL(request.url);
  if (url.host !== "point-chat") return new Response(null, { status: 404 });
  if (url.pathname === "/geist.woff2") return shellGeistFontResponse();
  if (url.pathname === "/overlay" || url.pathname === "/chat") {
    const html =
      url.pathname === "/overlay"
        ? getOverlayHtml(language)
        : getCardHtml(language);
    return new Response(html, {
      headers: {
        "content-type": "text/html; charset=utf-8",
        "content-security-policy": POINT_CHAT_CSP,
      },
    });
  }
  return new Response(null, { status: 404 });
}
