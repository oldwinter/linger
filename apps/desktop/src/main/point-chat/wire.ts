import path from "node:path";

import { app, screen } from "electron";

import type { DesktopPermissionHost } from "../system-permissions.js";
import { PointChatController } from "./controller.js";
import { collectLingerExcludePids } from "./controller-helpers.js";
import type { NativePointRect } from "./native-ax.js";
import type {
  PointNativeBridge,
  PointNativeBridgeLoadOptions,
} from "./native-bridge-types.js";
import { resolveWindowsUiaCacheDir } from "./windows-uia-helper.js";

export interface WirePointChatOptions {
  readonly here: string;
  readonly sessionCookie: (serverUrl: string) => Promise<string | undefined>;
  readonly permissions?: DesktopPermissionHost;
  readonly nativeBridge?: PointNativeBridge;
}

function resolveWindowsCacheDir(): string | undefined {
  if (process.platform !== "win32") return undefined;
  const localAppDataCache = resolveWindowsUiaCacheDir({ env: process.env });
  if (localAppDataCache) return localAppDataCache;
  try {
    const userData = app?.getPath?.("userData")?.trim();
    if (userData) {
      return resolveWindowsUiaCacheDir({
        cacheDir: path.join(userData, "point-chat-cache"),
      });
    }
  } catch {
    // Fall back to default platform resolution.
  }
  return undefined;
}

function buildPlatformNativeBridgeOptions(
  here: string,
): PointNativeBridgeLoadOptions {
  const cacheDir = resolveWindowsCacheDir();
  return {
    platform: process.platform,
    arch: process.arch,
    resourcesPath: process.resourcesPath,
    isPackaged: Boolean(app?.isPackaged),
    here,
    ...(cacheDir ? { cacheDir } : {}),
    excludePid: process.pid,
    excludePids: collectLingerExcludePids(),
    dipToPhysicalPoint: (pt: { x: number; y: number }) => {
      if (typeof screen?.dipToScreenPoint !== "function") return pt;
      try {
        const converted = screen.dipToScreenPoint({
          x: Math.round(pt.x),
          y: Math.round(pt.y),
        });
        return { x: converted.x, y: converted.y };
      } catch {
        return pt;
      }
    },
    physicalToDipRect: (rect: NativePointRect): NativePointRect => {
      if (typeof screen?.screenToDipRect !== "function") return rect;
      try {
        const converted = screen.screenToDipRect(null, {
          x: Math.round(rect.x),
          y: Math.round(rect.y),
          width: Math.max(1, Math.round(rect.width)),
          height: Math.max(1, Math.round(rect.height)),
        });
        return {
          x: converted.x,
          y: converted.y,
          width: converted.width,
          height: converted.height,
        };
      } catch {
        return rect;
      }
    },
  };
}

/**
 * Single Desktop entry point for Point & Chat so `apps/desktop/src/main/index.ts`
 * stays minimal and well under its readiness line ceiling.
 */
export function wirePointChat(
  options: WirePointChatOptions,
): PointChatController {
  return new PointChatController({
    overlayPreload: path.join(
      options.here,
      "../preload/point-chat-overlay.cjs",
    ),
    cardPreload: path.join(options.here, "../preload/point-chat-card.cjs"),
    sessionCookie: options.sessionCookie,
    ...(options.permissions ? { permissions: options.permissions } : {}),
    ...(options.nativeBridge
      ? { nativeBridge: options.nativeBridge }
      : {
          nativeBridgeOptions: buildPlatformNativeBridgeOptions(options.here),
        }),
  });
}
