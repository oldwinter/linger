export interface OptionalPackMeta {
  readonly id: "voice" | "computer-use" | "windows-shell";
  readonly label: string;
  readonly description: string;
  readonly mode: "expert";
  readonly required: false;
  readonly defaultSelected: false;
  readonly extractTo: string;
  readonly platforms: readonly string[];
  readonly macosCodesignTeamId?: string;
}

export const OPTIONAL_PACK_META: Readonly<
  Record<"voice" | "computer-use" | "windows-shell", OptionalPackMeta>
>;

export function packsForTarget(target: string): OptionalPackMeta[];

export function measureDirectoryStats(
  rootDir: string,
): Promise<{ bytes: number; fileCount: number }>;

export function createDeterministicPackArchive(
  sourceDir: string,
  destinationPath: string,
  format?: "tar.zst" | "tar.gz",
): Promise<{
  filePath: string;
  sha256: string;
  sizeBytes: number;
  unpackedBytes: number;
  fileCount: number;
}>;

export function mergePlatformComponents(
  fragments: readonly {
    target?: string;
    components?: readonly object[];
  }[],
): Record<string, unknown>[];

export function buildOptionalPacks(options?: {
  profile?: "slim" | "offline-full";
  target?: string;
  version?: string;
  format?: "tar.zst" | "tar.gz";
  outputDir?: string;
  manifestDir?: string;
  releaseAssets?: boolean;
  appName?: string;
  tagPrefix?: string;
  mirrorBases?: readonly string[];
  packDirs?: Partial<
    Record<"voice" | "computer-use" | "windows-shell", string>
  >;
  corePayloadDir?: string;
}): Promise<Record<string, unknown>>;

export function stageWorkspacePayload(options: {
  profile?: "slim" | "offline-full";
  target?: string;
  stagingRoot: string;
  cacheDirectory?: string;
  voiceToolsArchive?: string;
  windowsShellDir?: string;
  includeCua?: boolean;
}): Promise<{
  coreDir: string;
  packDirs: Partial<Record<"voice" | "computer-use" | "windows-shell", string>>;
}>;
