export const WEB_INSTALLER_MAX_BYTES: number;
export const REQUIRED_MANIFEST_PACKAGE_KEYS: readonly string[];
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
  readonly dir: string;
  readonly version: string;
  readonly tag?: string;
  readonly dryRun?: boolean;
  readonly allowUnsignedDryRun?: boolean;
  readonly publicKeyPem?: string;
  readonly repoRoot?: string;
  readonly maxWebInstallerBytes?: number;
}

export interface VerifyReleaseAssemblyResult {
  readonly ok: boolean;
  readonly version: string;
  readonly tag: string;
  readonly dryRun: boolean;
  readonly deliverableCount: number;
  readonly manifestSchema: number;
  readonly manifestPackageKeys: string[];
  readonly componentIds: string[];
  readonly signatureStatus: string;
  readonly sha256SumsEntries: number;
  readonly webInstallers: WebInstallerCheck[];
  readonly deliverables: DeliverableStat[];
}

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
  version: string;
  tag: string;
  dryRun: boolean;
  allowUnsignedDryRun: boolean;
  summaryMd: string;
  summaryJson: string;
};
