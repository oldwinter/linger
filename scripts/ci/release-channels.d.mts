export const DAY_MS: number;
export const STABLE_SOAK_DAYS: number;
export const STABLE_SOAK_MS: number;
export const DAILY_CUT_HOUR_UTC: number;
export const CHANNEL_TAG_PREFIX: string;
export const PROMOTED_CHANNELS: readonly ["daily", "stable"];

export interface ReleaseCandidate {
  readonly tagName: string;
  readonly version: string;
  readonly publishedAt: string;
  readonly draft?: boolean;
  readonly prerelease?: boolean;
  readonly notes?: string;
  readonly urgent?: boolean;
  readonly commitSha?: string;
  readonly assets: readonly string[];
}

export interface ChannelSelectOptions {
  readonly nowMs?: number;
  readonly previousVersion?: string;
  readonly ciStatusBySha?: ReadonlyMap<string, string> | Record<string, string>;
}

export type ChannelSelection =
  | {
      readonly channel: "daily" | "stable";
      readonly action: "promote";
      readonly version: string;
      readonly tag: string;
      readonly publishedAt: string;
      readonly urgent: boolean;
      readonly reason: string;
      readonly cutAt?: string;
    }
  | {
      readonly channel: "daily" | "stable";
      readonly action: "keep";
      readonly version: string;
      readonly reason: string;
      readonly cutAt: string;
    }
  | {
      readonly channel: "daily" | "stable";
      readonly action: "none";
      readonly reason: string;
      readonly cutAt: string;
    };

export function normalizeVersion(raw: string): string;
export function isStableVersion(version: string): boolean;
export function isUrgentRelease(notes: string | null | undefined): boolean;
export function requiredAssetsForVersion(version: string): readonly string[];
export function hasRequiredAssets(
  version: string,
  assetNames: readonly string[],
): boolean;
export function compareVersions(rawA: string, rawB: string): number;
export function dayCut(nowMs: number): number;
export function weekStart(nowMs: number): number;
export function isCommitCiEligible(
  commitSha: string | undefined,
  ciStatusBySha:
    | ReadonlyMap<string, string>
    | Record<string, string>
    | undefined,
): boolean;
export function selectDailyRelease(
  candidates: readonly ReleaseCandidate[],
  options?: ChannelSelectOptions,
): ChannelSelection;
export function selectStableRelease(
  candidates: readonly ReleaseCandidate[],
  options?: ChannelSelectOptions,
): ChannelSelection;
export function readBuiltInUpdatePublicKey(repoRoot: string): string;
export function verifySignedReleaseManifest(
  manifestBytes: Buffer,
  signatureBase64: string,
  expectedVersion: string,
  publicKeyPem: string,
): { readonly schema: 2; readonly version: string };
export function parseCliArgs(argv: readonly string[]): {
  readonly command: "plan" | "promote";
  readonly repo: string;
  readonly channels: readonly ("daily" | "stable")[];
  readonly versionOverride?: string;
  readonly urgent: boolean;
  readonly dryRun: boolean;
  readonly nowMs: number;
};
