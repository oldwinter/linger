export const WRAPPED_IPC = {
  setWallpaper: "wrapped:setWallpaper",
} as const;

export interface DesktopWrappedSetWallpaperRequest {
  readonly dataUrl: string;
  readonly filenameHint?: string;
}

export interface DesktopWrappedSetWallpaperResult {
  readonly ok: boolean;
  readonly path?: string;
  readonly error?: string;
}

export interface DesktopWrappedApi {
  setWallpaper(
    request: DesktopWrappedSetWallpaperRequest,
  ): Promise<DesktopWrappedSetWallpaperResult>;
}
