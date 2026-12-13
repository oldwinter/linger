export type PackageProfile = "slim" | "offline-full";

export type OptionalPackId = "voice" | "computer-use" | "windows-shell";

export type OptionalPackState =
  | "not-installed"
  | "downloading"
  | "verifying"
  | "extracting"
  | "installed"
  | "bundled"
  | "error"
  | "unsupported-platform";

export type OptionalPackArchiveFormat = "tar.zst" | "tar.gz";

export interface OptionalPackDownloadPlan {
  readonly packId: OptionalPackId;
  readonly label: string;
  readonly description: string;
  readonly mode: "simple" | "expert";
  readonly required: boolean;
  readonly version: string;
  readonly target: string;
  readonly primaryDomain: string;
  readonly primaryUrl: string;
  readonly mirrorDomains: readonly string[];
  readonly mirrorUrls: readonly string[];
  readonly sizeBytes: number;
  readonly sha256: string;
  readonly format: OptionalPackArchiveFormat;
  readonly extractTo: string;
  readonly ed25519Verified: boolean;
  readonly publicKeyFingerprint?: string;
  readonly requiresCodesignVerification: boolean;
  readonly codesignTeamId?: string;
}

export interface OptionalPackStatus {
  readonly id: OptionalPackId;
  readonly label: string;
  readonly description: string;
  readonly mode: "simple" | "expert";
  readonly required: boolean;
  readonly state: OptionalPackState;
  readonly supported: boolean;
  readonly version?: string;
  readonly sizeBytes?: number;
  readonly downloadedBytes?: number;
  readonly sha256?: string;
  readonly extractTo: string;
  readonly installPath?: string;
  readonly sourceDomain?: string;
  readonly sourceUrl?: string;
  readonly sha256Verified?: boolean;
  readonly codesignVerified?: boolean;
  readonly requiresCodesignVerification: boolean;
  readonly codesignTeamId?: string;
  readonly error?: string;
  readonly updatedAt?: string;
}

export interface InstallAuditManifest {
  readonly url: string;
  readonly signatureUrl: string;
  readonly domain: string;
  readonly schema: number;
  readonly version: string;
  readonly channel: string;
  readonly sha256: string;
  readonly ed25519Verified: boolean;
  readonly publicKeyFingerprint: string;
  readonly usesBuiltInKey: boolean;
}

export interface InstallAuditMirrorAttempt {
  readonly url: string;
  readonly domain: string;
  readonly status: string;
  readonly bytesReceived: number;
  readonly resumedFrom: number;
  readonly error?: string;
  readonly durationMs: number;
}

export interface InstallAuditComponent {
  readonly id: string;
  readonly label: string;
  readonly mode: string;
  readonly required: boolean;
  readonly version: string;
  readonly url: string;
  readonly domain: string;
  readonly sizeBytes: number;
  readonly expectedSha256: string;
  readonly actualSha256: string;
  readonly sha256Verified: boolean;
  readonly resumedBytes: number;
  readonly durationMs: number;
  readonly extractTo: string;
  readonly status: string;
  readonly attempts?: readonly InstallAuditMirrorAttempt[];
}

export interface InstallAuditNetworkEvent {
  readonly id: string;
  readonly at: number;
  readonly target: string;
  readonly url: string;
  readonly boundary: string;
  readonly source: string;
  readonly kind: string;
  readonly state: string;
  readonly sent: number;
  readonly received: number;
  readonly estimated: boolean;
  readonly verified: boolean;
}

/**
 * Schema `linger.web-installer-audit/v1` written by Wave 3 bootstrapper to
 * `~/.lingerx/installer/install-audit.json`.
 */
export interface InstallAuditRecord {
  readonly schema: string;
  readonly installerVersion: string;
  readonly startedAt: string;
  readonly completedAt: string;
  readonly platform: string;
  readonly installMode: string;
  readonly mirrorMode: string;
  readonly installDir: string;
  readonly status: string;
  readonly error?: string;
  readonly manifest: InstallAuditManifest;
  readonly components: readonly InstallAuditComponent[];
  readonly networkEvents: readonly InstallAuditNetworkEvent[];
}

export interface OptionalPackDownloadAuditEvent {
  readonly id: string;
  readonly at: number;
  readonly packId: OptionalPackId;
  readonly label: string;
  readonly version: string;
  readonly url: string;
  readonly domain: string;
  readonly boundary: string;
  readonly sizeBytes: number;
  readonly receivedBytes: number;
  readonly resumedBytes: number;
  readonly expectedSha256: string;
  readonly actualSha256?: string;
  readonly sha256Verified: boolean;
  readonly codesignVerified?: boolean;
  readonly durationMs: number;
  readonly status: "completed" | "failed" | "cancelled";
  readonly error?: string;
  readonly attempts?: readonly InstallAuditMirrorAttempt[];
}

export interface OptionalPacksSnapshot {
  readonly profile: PackageProfile;
  readonly target: string;
  readonly packs: readonly OptionalPackStatus[];
  readonly installAudit: InstallAuditRecord | null;
  readonly downloadHistory: readonly OptionalPackDownloadAuditEvent[];
}

export interface DesktopOptionalPacksApi {
  getSnapshot(): Promise<OptionalPacksSnapshot | null>;
  previewInstall(
    packId: OptionalPackId,
  ): Promise<OptionalPackDownloadPlan | null>;
  install(
    packId: OptionalPackId,
    confirmed: boolean,
  ): Promise<OptionalPackStatus>;
  cancel(packId: OptionalPackId): Promise<boolean>;
}
