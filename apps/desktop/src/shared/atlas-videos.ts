// Frozen IPC contract for Evolution Atlas release videos bridge between the
// renderer SPA (through preload) and the Desktop main process.

export interface AtlasVideosBridgeInfo {
  readonly baseUrl: string;
  readonly token: string;
  readonly airGapped: boolean;
}

export interface DesktopAtlasVideosApi {
  getBridge(): Promise<AtlasVideosBridgeInfo | null>;
}

export const ATLAS_VIDEOS_IPC = {
  atlasVideosGetBridge: "atlas-videos.get-bridge",
} as const;
