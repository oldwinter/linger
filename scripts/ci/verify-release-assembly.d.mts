export const WEB_INSTALLER_MAX_BYTES: number;
export const MAX_MAIN_RELEASE_ASSETS: number;
export const REQUIRED_MANIFEST_PACKAGE_KEYS: readonly string[];
export const REQUIRED_PLAN_A_MANIFEST_PACKAGE_KEYS: readonly string[];
export const FORBIDDEN_PLAN_A_MANIFEST_PACKAGE_KEYS: readonly string[];
export const EXPECTED_COMPONENT_TARGETS: Readonly<
  Record<string, readonly string[]>
>;

export interface DeliverableStat {
  readonly file: string;
  readonly sizeBytes: number;
  readonly sha256: string;
}

export interface WebInstallerCheck {
  readonly file: string;
  readonly sizeBytes: number;
  readonly maxBytes: number;
  readonly passed: boolean;
}

export interface VerifyReleaseAssemblyOptions {
  readonly dir?: string;
  readonly mainDir?: string;
  readonly packsDir?: string;
  readonly version: string;
  readonly tag?: string;
  readonly packsTag?: string;
  readonly notesFile?: string;
  readonly packsNotesFile?: string;
  readonly dryRun?: boolean;
  readonly allowUnsignedDryRun?: boolean;
  readonly publicKeyPem?: string;
  readonly repoRoot?: string;
  readonly maxWebInstallerBytes?: number;
}

export interface VerifyReleaseAssemblyResult {
  readonly ok: boolean;
  readonly layout: "single" | "split";
  readonly version: string;
  readonly tag: string;
  readonly packsTag?: string;
  readonly dryRun: boolean;
  readonly deliverableCount: number;
  readonly mainAssetCount?: number;
  readonly packsAssetCount?: number;
  readonly mainAssets?: string[];
  readonly packsAssets?: string[];
  readonly manifestSchema: number;
  readonly manifestPackageKeys: string[];
  readonly componentIds: string[];
  readonly signatureStatus: string;
  readonly sha256SumsEntries: number;
  readonly packsSha256SumsEntries?: number;
  readonly webInstallers: WebInstallerCheck[];
  readonly deliverables: DeliverableStat[];
}

export function expectedMainDeliverablesForVersion(version: string): string[];
export function expectedPacksDeliverablesForVersion(version: string): string[];
export function expectedDeliverablesForVersion(version: string): string[];
export function expectedWebInstallersForVersion(version: string): string[];
export function verifyReleaseAssembly(
  options: VerifyReleaseAssemblyOptions,
): VerifyReleaseAssemblyResult;
export function formatVerificationMarkdown(
  result: VerifyReleaseAssemblyResult,
): string;
export function parseCliArgs(argv: readonly string[]): {
  dir: string;
  mainDir: string;
  packsDir: string;
  version: string;
  tag: string;
  packsTag: string;
  notesFile: string;
  packsNotesFile: string;
  dryRun: boolean;
  allowUnsignedDryRun: boolean;
  summaryMd: string;
  summaryJson: string;
};
