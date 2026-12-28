import path from "node:path";

import { app, screen } from "electron";

import type { PointChatBounds } from "../../shared/point-chat.js";
import type { NativePointRect } from "../point-chat/native-ax.js";
import type { PointNativeBridgeLoadOptions } from "../point-chat/native-bridge-types.js";
import { captureScreenRegion } from "../point-chat/screen-crop.js";
import { resolveWindowsUiaCacheDir } from "../point-chat/windows-uia-helper.js";
import { getActivePreviewWebContents } from "../preview-views.js";
import { TeachTaskController } from "./controller.js";

export interface WireTeachTaskOptions {
  readonly here: string;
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
 * Single Desktop entry point for Local Teach-a-Task so
 * `apps/desktop/src/main/index.ts` stays minimal.
 */
export function wireTeachTask(
  options: WireTeachTaskOptions,
): TeachTaskController {
  return new TeachTaskController({
    nativeBridgeOptions: buildPlatformNativeBridgeOptions(options.here),
    previewHost: {
      getPreviewWebContents: (previewId) =>
        getActivePreviewWebContents(previewId),
    },
    captureRegionAnchor: async (bounds: PointChatBounds) => {
      const captured = await captureScreenRegion(bounds);
      if (!captured) return undefined;
      return {
        dataUrl: captured.dataUrl,
        width: captured.width,
        height: captured.height,
        capturedAtMs: Date.now(),
      };
    },
  });
}
