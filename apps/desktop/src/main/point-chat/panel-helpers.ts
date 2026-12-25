import type { BrowserWindow, Session, WebContents } from "electron";

import type { Language } from "../../i18n/language.js";
import type {
  PointChatPlatform,
  PointChatStage,
} from "../../shared/point-chat.js";
import { shellGeistFontResponse } from "../shell-font.js";
import type { DesktopPermissionHost } from "../system-permissions.js";
import { POINT_CHAT_CARD_URL } from "./ipc.js";
import { getCardHtml, getOverlayHtml } from "./shell-assets.js";

export const POINT_CHAT_CSP =
  "default-src 'none'; font-src 'self'; img-src 'self' data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; media-src 'self' blob:; connect-src 'none'; object-src 'none'; base-uri 'none'";

export function hardenPointChatWebContents(win: BrowserWindow): void {
  const contents = win.webContents;
  contents.on("will-navigate", (event) => event.preventDefault());
  contents.setWindowOpenHandler(() => ({ action: "deny" }));
  contents.on("will-attach-webview", (event) => event.preventDefault());
}

export function applyPointChatAlwaysOnTop(
  win: BrowserWindow,
  platform: PointChatPlatform,
  alwaysOnTop: boolean,
  macLevel: "floating" | "screen-saver" = "floating",
): void {
  if (platform === "darwin") {
    if (alwaysOnTop) {
      win.setVisibleOnAllWorkspaces?.(true, {
        visibleOnFullScreen: true,
        skipTransformProcessType: true,
      });
      win.setAlwaysOnTop?.(true, macLevel);
    } else {
      win.setAlwaysOnTop?.(false);
      win.setVisibleOnAllWorkspaces?.(false, {
        skipTransformProcessType: true,
      });
    }
  } else {
    win.setMenuBarVisibility?.(false);
    if (alwaysOnTop) {
      win.setAlwaysOnTop?.(true, "pop-up-menu");
    } else {
      win.setAlwaysOnTop?.(false);
    }
  }
}

export function configurePointChatPanelLayer(
  win: BrowserWindow,
  platform: PointChatPlatform,
  macLevel: "floating" | "screen-saver",
  alwaysOnTop = true,
): void {
  applyPointChatAlwaysOnTop(win, platform, alwaysOnTop, macLevel);
}

function isExactPointChatCardUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return (
      parsed.protocol === "app:" &&
      parsed.host === "point-chat" &&
      parsed.pathname === "/chat"
    );
  } catch {
    return false;
  }
}

export function installPointChatPermissionHandlers(
  pages: Session,
  options: {
    readonly platform: PointChatPlatform;
    readonly permissions?: DesktopPermissionHost;
    readonly isActiveForAudio: (webContents: WebContents | null) => boolean;
    readonly currentStage: () => PointChatStage;
    readonly isDictationArmed: () => boolean;
  },
): void {
  const isAllowedAudioContext = (
    webContents: WebContents | null,
    permission: string,
    requestingUrl: string,
  ): boolean => {
    const stage = options.currentStage();
    const contentsUrl = webContents?.getURL?.();
    return (
      permission === "media" &&
      options.isActiveForAudio(webContents) &&
      options.isDictationArmed() &&
      isExactPointChatCardUrl(requestingUrl) &&
      (!contentsUrl || isExactPointChatCardUrl(contentsUrl)) &&
      (stage === "composer" || stage === "chat")
    );
  };

  pages.setPermissionCheckHandler?.(
    (webContents, permission, requestingOrigin, details) => {
      const meta = details as
        | { mediaType?: string; requestingUrl?: string }
        | undefined;
      if (meta?.mediaType !== "audio") return false;
      const url =
        meta?.requestingUrl ||
        (requestingOrigin === "app://point-chat"
          ? webContents?.getURL?.() || POINT_CHAT_CARD_URL
          : requestingOrigin);
      return isAllowedAudioContext(webContents, permission, url);
    },
  );

  pages.setPermissionRequestHandler?.(
    (webContents, permission, callback, details) => {
      const meta = details as
        | { mediaTypes?: readonly string[]; requestingUrl?: string }
        | undefined;
      const mediaTypes = meta?.mediaTypes;
      const audioOnly =
        Array.isArray(mediaTypes) &&
        mediaTypes.length > 0 &&
        mediaTypes.every((t) => t === "audio");
      if (
        !audioOnly ||
        !isAllowedAudioContext(
          webContents,
          permission,
          meta?.requestingUrl ?? "",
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
