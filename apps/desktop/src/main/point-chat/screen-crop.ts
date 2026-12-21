import { app, desktopCapturer, screen, type Display } from "electron";

import {
  clampPointChatOpacity,
  type PointChatBounds,
} from "../../shared/point-chat.js";

export const POINT_CHAT_MAX_SCREENSHOT_EDGE = 1440;
export const POINT_CHAT_MAX_PNG_BYTES = Math.floor(1.5 * 1024 * 1024);
export const POINT_CHAT_JPEG_QUALITY = 88;
export const POINT_CHAT_MAX_THUMBNAIL_DIM = 4096;
export const POINT_CHAT_ICON_SIZE = 32;
export const POINT_CHAT_ICON_CACHE_MAX = 64;

export interface CapturableImage {
  getSize(): { width: number; height: number };
  crop(rect: {
    x: number;
    y: number;
    width: number;
    height: number;
  }): CapturableImage;
  resize(options: {
    width?: number;
    height?: number;
    quality?: "good" | "better" | "best";
  }): CapturableImage;
  toPNG(): Buffer;
  toJPEG(quality: number): Buffer;
  isEmpty?(): boolean;
}

export interface ScreenSourceLike {
  readonly id: string;
  readonly display_id?: string;
  readonly thumbnail: CapturableImage;
}

export interface ScreenCropDeps {
  readonly getSources?: (options: {
    types: ("screen" | "window")[];
    thumbnailSize: { width: number; height: number };
  }) => Promise<readonly ScreenSourceLike[]>;
  readonly getAllDisplays?: () => readonly Pick<
    Display,
    "id" | "bounds" | "scaleFactor"
  >[];
  readonly getDisplayMatching?: (
    rect: PointChatBounds,
  ) => Pick<Display, "id" | "bounds" | "scaleFactor">;
  readonly getPrimaryDisplay?: () => Pick<
    Display,
    "id" | "bounds" | "scaleFactor"
  >;
}

export interface CroppedScreenshot {
  readonly bytes: Buffer;
  readonly byteLength: number;
  readonly mediaType: "image/png" | "image/jpeg";
  readonly filename: string;
  readonly dataUrl: string;
  readonly width: number;
  readonly height: number;
}

export function computeThumbnailRequestSize(
  displayBounds: PointChatBounds,
  scaleFactor: number,
): { readonly width: number; readonly height: number } {
  const safeScale =
    Number.isFinite(scaleFactor) && scaleFactor > 0 ? scaleFactor : 1;
  let width = Math.max(1, Math.round(displayBounds.width * safeScale));
  let height = Math.max(1, Math.round(displayBounds.height * safeScale));
  const longest = Math.max(width, height);
  if (longest > POINT_CHAT_MAX_THUMBNAIL_DIM) {
    const ratio = POINT_CHAT_MAX_THUMBNAIL_DIM / longest;
    width = Math.max(1, Math.round(width * ratio));
    height = Math.max(1, Math.round(height * ratio));
  }
  return { width, height };
}

function isValidPositiveBounds(bounds: PointChatBounds): boolean {
  return (
    Number.isFinite(bounds.x) &&
    Number.isFinite(bounds.y) &&
    Number.isFinite(bounds.width) &&
    Number.isFinite(bounds.height) &&
    bounds.width > 0 &&
    bounds.height > 0
  );
}

/**
 * Computes the clamped pixel crop rectangle inside `thumbSize` using the
 * actual thumbnail scale ratio (`thumb.width / display.bounds.width`), never
 * trusting `display.scaleFactor` blindly because Chromium may cap thumbnails.
 * Returns `null` when any input coordinate or dimension is non-finite or non-positive.
 */
export function computeThumbnailCropRect(input: {
  readonly regionDip: PointChatBounds;
  readonly displayBounds: PointChatBounds;
  readonly thumbSize: { readonly width: number; readonly height: number };
}): {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
} | null {
  if (
    !isValidPositiveBounds(input.regionDip) ||
    !isValidPositiveBounds(input.displayBounds) ||
    !Number.isFinite(input.thumbSize.width) ||
    !Number.isFinite(input.thumbSize.height) ||
    input.thumbSize.width <= 0 ||
    input.thumbSize.height <= 0
  ) {
    return null;
  }
  const displayWidth = Math.max(1, input.displayBounds.width);
  const displayHeight = Math.max(1, input.displayBounds.height);
  const thumbWidth = Math.max(1, Math.round(input.thumbSize.width));
  const thumbHeight = Math.max(1, Math.round(input.thumbSize.height));

  const scaleX = thumbWidth / displayWidth;
  const scaleY = thumbHeight / displayHeight;

  const relX = input.regionDip.x - input.displayBounds.x;
  const relY = input.regionDip.y - input.displayBounds.y;

  const rawLeft = Math.floor(relX * scaleX);
  const rawTop = Math.floor(relY * scaleY);
  const rawRight = Math.ceil(
    (relX + Math.max(1, input.regionDip.width)) * scaleX,
  );
  const rawBottom = Math.ceil(
    (relY + Math.max(1, input.regionDip.height)) * scaleY,
  );

  const clampedLeft = Math.min(thumbWidth - 1, Math.max(0, rawLeft));
  const clampedTop = Math.min(thumbHeight - 1, Math.max(0, rawTop));
  const clampedRight = Math.min(
    thumbWidth,
    Math.max(clampedLeft + 1, rawRight),
  );
  const clampedBottom = Math.min(
    thumbHeight,
    Math.max(clampedTop + 1, rawBottom),
  );

  return {
    x: clampedLeft,
    y: clampedTop,
    width: Math.max(1, clampedRight - clampedLeft),
    height: Math.max(1, clampedBottom - clampedTop),
  };
}

export function computeScaledDownDimensions(
  width: number,
  height: number,
  maxEdge: number = POINT_CHAT_MAX_SCREENSHOT_EDGE,
): {
  readonly width: number;
  readonly height: number;
  readonly resized: boolean;
} {
  const safeWidth = Math.max(1, Math.round(width));
  const safeHeight = Math.max(1, Math.round(height));
  const longest = Math.max(safeWidth, safeHeight);
  if (longest <= maxEdge) {
    return { width: safeWidth, height: safeHeight, resized: false };
  }
  const scale = maxEdge / longest;
  return {
    width: Math.max(1, Math.round(safeWidth * scale)),
    height: Math.max(1, Math.round(safeHeight * scale)),
    resized: true,
  };
}

export async function captureScreenRegion(
  regionDip: PointChatBounds,
  deps: ScreenCropDeps = {},
): Promise<CroppedScreenshot | null> {
  if (!isValidPositiveBounds(regionDip)) return null;

  const roundedRegion: PointChatBounds = {
    x: Math.round(regionDip.x),
    y: Math.round(regionDip.y),
    width: Math.max(1, Math.round(regionDip.width)),
    height: Math.max(1, Math.round(regionDip.height)),
  };

  const display =
    deps.getDisplayMatching?.(roundedRegion) ??
    screen.getDisplayMatching?.(roundedRegion) ??
    deps.getPrimaryDisplay?.() ??
    screen.getPrimaryDisplay?.();
  if (!display || !isValidPositiveBounds(display.bounds)) return null;

  const thumbnailSize = computeThumbnailRequestSize(
    display.bounds,
    display.scaleFactor ?? 1,
  );
  const getSources =
    deps.getSources ??
    ((opts): Promise<readonly ScreenSourceLike[]> =>
      desktopCapturer.getSources(opts));

  const sources = await getSources({
    types: ["screen"],
    thumbnailSize,
  });
  if (!sources || sources.length === 0) return null;

  const displayIdStr = String(display.id);
  const allDisplays = deps.getAllDisplays?.() ??
    screen.getAllDisplays?.() ?? [display];
  const displayIndex = allDisplays.findIndex(
    (entry) => String(entry.id) === displayIdStr,
  );
  const matchedSource =
    sources.find(
      (source) => String(source.display_id ?? "") === displayIdStr,
    ) ??
    (displayIndex >= 0 ? sources[displayIndex] : undefined) ??
    sources[0];

  if (!matchedSource?.thumbnail) return null;
  if (matchedSource.thumbnail.isEmpty?.()) return null;

  const thumbSize = matchedSource.thumbnail.getSize();
  if (
    !Number.isFinite(thumbSize.width) ||
    !Number.isFinite(thumbSize.height) ||
    thumbSize.width <= 0 ||
    thumbSize.height <= 0
  ) {
    return null;
  }

  const cropRect = computeThumbnailCropRect({
    regionDip: roundedRegion,
    displayBounds: display.bounds,
    thumbSize,
  });
  if (!cropRect) return null;

  let cropped = matchedSource.thumbnail.crop(cropRect);
  const croppedSize = cropped.getSize();
  const scaled = computeScaledDownDimensions(
    croppedSize.width,
    croppedSize.height,
    POINT_CHAT_MAX_SCREENSHOT_EDGE,
  );
  if (scaled.resized) {
    cropped = cropped.resize({
      width: scaled.width,
      height: scaled.height,
      quality: "good",
    });
  }

  const finalSize = cropped.getSize();
  const pngBytes = cropped.toPNG();
  if (pngBytes.byteLength <= POINT_CHAT_MAX_PNG_BYTES) {
    return {
      bytes: pngBytes,
      byteLength: pngBytes.byteLength,
      mediaType: "image/png",
      filename: "point-chat-capture.png",
      dataUrl: `data:image/png;base64,${pngBytes.toString("base64")}`,
      width: finalSize.width,
      height: finalSize.height,
    };
  }

  const jpegBytes = cropped.toJPEG(POINT_CHAT_JPEG_QUALITY);
  return {
    bytes: jpegBytes,
    byteLength: jpegBytes.byteLength,
    mediaType: "image/jpeg",
    filename: "point-chat-capture.jpg",
    dataUrl: `data:image/jpeg;base64,${jpegBytes.toString("base64")}`,
    width: finalSize.width,
    height: finalSize.height,
  };
}

export interface HideablePanelWindow {
  isDestroyed(): boolean;
  hide?(): void;
  show?(): void;
  showInactive?(): void;
  focus?(): void;
  setOpacity?(opacity: number): void;
}

export async function captureScreenRegionHidingWindows(options: {
  readonly bounds: PointChatBounds;
  readonly hideDelayMs: number;
  readonly overlays: readonly HideablePanelWindow[];
  readonly card?: HideablePanelWindow;
  readonly cardRestoreOpacity?: number;
  readonly deps?: ScreenCropDeps;
  readonly isAborted?: () => boolean;
  readonly restoreAfter?: boolean;
}): Promise<CroppedScreenshot | null> {
  const activeOverlays = options.overlays.filter((w) => !w.isDestroyed());
  if (options.card && !options.card.isDestroyed()) options.card.hide?.();
  for (const overlay of activeOverlays) {
    overlay.setOpacity?.(0);
    overlay.hide?.();
  }
  if (options.hideDelayMs > 0) {
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, options.hideDelayMs);
      timer.unref?.();
    });
  }
  let shot: CroppedScreenshot | null;
  try {
    shot = await captureScreenRegion(options.bounds, options.deps);
  } catch {
    shot = null;
  }
  if (options.restoreAfter && !options.isAborted?.()) {
    for (const overlay of activeOverlays) {
      if (!overlay.isDestroyed()) {
        overlay.setOpacity?.(1);
        if (typeof overlay.showInactive === "function") overlay.showInactive();
        else overlay.show?.();
      }
    }
    if (options.card && !options.card.isDestroyed()) {
      if (options.cardRestoreOpacity !== undefined) {
        options.card.setOpacity?.(
          clampPointChatOpacity(options.cardRestoreOpacity),
        );
      }
      options.card.show?.();
      options.card.focus?.();
    }
  }
  return shot;
}

export interface AppIconImage {
  resize(options: {
    width?: number;
    height?: number;
    quality?: "good" | "better" | "best";
  }): { toPNG(): Buffer };
  toPNG(): Buffer;
  isEmpty?(): boolean;
}

export interface AppIconCacheOptions {
  readonly maxEntries?: number;
  readonly getFileIcon?: (
    targetPath: string,
    options?: { size: "small" | "normal" | "large" },
  ) => Promise<AppIconImage>;
}

/**
 * Bounded LRU cache (max 64) mapping native app paths to 32x32 PNG data URLs
 * via Electron's `app.getFileIcon`.
 */
export class AppIconCache {
  readonly #maxEntries: number;
  readonly #getFileIcon: (
    targetPath: string,
    options?: { size: "small" | "normal" | "large" },
  ) => Promise<AppIconImage>;
  readonly #cache = new Map<string, string | null>();

  constructor(options: AppIconCacheOptions = {}) {
    this.#maxEntries = Math.max(
      1,
      options.maxEntries ?? POINT_CHAT_ICON_CACHE_MAX,
    );
    this.#getFileIcon =
      options.getFileIcon ??
      ((targetPath, opts) => app.getFileIcon(targetPath, opts));
  }

  size(): number {
    return this.#cache.size;
  }

  clear(): void {
    this.#cache.clear();
  }

  async getIconDataUrl(
    appPath: string | undefined,
  ): Promise<string | undefined> {
    const key = appPath?.trim();
    if (!key) return undefined;
    if (this.#cache.has(key)) {
      const cached = this.#cache.get(key) ?? null;
      this.#cache.delete(key);
      this.#cache.set(key, cached);
      return cached ?? undefined;
    }

    let dataUrl: string | null = null;
    try {
      const icon = await this.#getFileIcon(key, { size: "normal" });
      if (icon && !icon.isEmpty?.()) {
        const resized = icon.resize({
          width: POINT_CHAT_ICON_SIZE,
          height: POINT_CHAT_ICON_SIZE,
          quality: "good",
        });
        const png = resized.toPNG();
        if (png.byteLength > 0) {
          dataUrl = `data:image/png;base64,${png.toString("base64")}`;
        }
      }
    } catch {
      dataUrl = null;
    }

    if (this.#cache.size >= this.#maxEntries) {
      const oldestKey = this.#cache.keys().next().value;
      if (oldestKey !== undefined) {
        this.#cache.delete(oldestKey);
      }
    }
    this.#cache.set(key, dataUrl);
    return dataUrl ?? undefined;
  }
}
