// Headless native capability contract between LingerX Desktop main process
// (`onboarding-lx`) and the main window Web renderer (`window.lingerDesktop.onboardingLx`).

export type OnboardingLxOpenMode = "first_run" | "revisit";
export type OnboardingLxOpenSurface = "guide" | "pair_phone";
export type OnboardingLxStep = 1 | 2;
export type OnboardingLxRadarRoute = "local" | "existing" | "browse";
export type OnboardingLxInterfaceMode = "simple" | "expert";

export const ONBOARDING_LX_MILESTONE_IDS = [
  "first_chat",
  "quick_panel",
  "folder_grant",
  "routine_or_helper",
  "phone_paired",
  "expert_preview",
] as const;

export type OnboardingLxMilestoneId =
  (typeof ONBOARDING_LX_MILESTONE_IDS)[number];

export type OnboardingLxMilestones = Partial<
  Record<OnboardingLxMilestoneId, string>
>;

export const ONBOARDING_LX_HARNESS_IDS = [
  "codex",
  "claude",
  "pi",
  "antigravity",
  "gemini",
  "cursor",
  "opencode",
  "hermes",
  "dsh",
] as const;

export type OnboardingLxHarnessId = (typeof ONBOARDING_LX_HARNESS_IDS)[number];

export const ONBOARDING_LX_LOCAL_ENGINE_IDS = [
  "omlx",
  "ollama",
  "lmstudio",
  "llamacpp",
  "magpie",
] as const;

export type OnboardingLxLocalEngineId =
  (typeof ONBOARDING_LX_LOCAL_ENGINE_IDS)[number];

export interface OnboardingLxGrantedFolder {
  readonly grantId: string;
  readonly label: string;
  readonly path: string;
  readonly access: "read_only" | "read_write";
}

export interface OnboardingLxHarnessProbe {
  readonly id: OnboardingLxHarnessId;
  readonly label: string;
  readonly installed: boolean;
  readonly authenticated: boolean;
  readonly version?: string;
  readonly executable?: string;
  readonly source: "daemon" | "fallback";
  readonly timedOut?: boolean;
}

export interface OnboardingLxLocalEngineProbe {
  readonly id: OnboardingLxLocalEngineId;
  readonly label: string;
  readonly status: "ready" | "installed" | "unavailable" | "timeout";
  readonly baseUrl?: string;
  readonly modelCount: number;
  readonly models: readonly string[];
  readonly recommendedModel?: string;
  readonly version?: string;
  readonly latencyMs: number;
  readonly localOnly: boolean;
}

export interface OnboardingLxManagedModel {
  readonly id: string;
  readonly name: string;
  readonly quant: string;
  readonly downloadBytes: number;
  readonly memoryBytes: number;
  readonly fits: boolean;
  readonly recommended: boolean;
  readonly engine?: string;
}

export interface OnboardingLxHardwareSummary {
  readonly platform: "darwin" | "win32" | "linux";
  readonly arch: string;
  readonly totalMemoryBytes: number;
  readonly freeDiskBytes?: number;
  readonly gpuName?: string;
  readonly unifiedMemory: boolean;
  readonly tier: "high" | "medium" | "light" | "cpu_only";
  readonly recommendedModelId?: string;
  readonly recommendedModelName?: string;
  readonly recommendedModelBytes?: number;
  readonly recommendedEngine?: string;
  readonly diskSufficient: boolean;
  readonly availableModels: readonly OnboardingLxManagedModel[];
}

export interface OnboardingLxInstallAuditSummary {
  readonly schema: "linger.web-installer-audit/v1";
  readonly verified: boolean;
  readonly ed25519Verified: boolean;
  readonly sha256AllVerified: boolean;
  readonly installerVersion?: string;
  readonly completedAt?: string;
  readonly installMode?: string;
  readonly componentCount: number;
  readonly verifiedComponentCount: number;
  readonly totalBytesReceived: number;
  readonly domains: readonly string[];
  readonly publicKeyFingerprint?: string;
}

export interface OnboardingLxRadarSummary {
  readonly hasReadyLocalEngine: boolean;
  readonly hasReadyHarness: boolean;
  readonly hasMagpie: boolean;
  readonly readyCount: number;
  readonly defaultRoute: OnboardingLxRadarRoute;
}

export interface OnboardingLxRadarSnapshot {
  readonly scannedAt: string;
  readonly durationMs: number;
  readonly outboundBytes: 0;
  readonly scanning: boolean;
  readonly hardware: OnboardingLxHardwareSummary;
  readonly harnesses: readonly OnboardingLxHarnessProbe[];
  readonly engines: readonly OnboardingLxLocalEngineProbe[];
  readonly installAudit: OnboardingLxInstallAuditSummary | null;
  readonly summary: OnboardingLxRadarSummary;
}

export interface OnboardingLxBackgroundResumeState {
  readonly modelId: string;
  readonly modelName?: string;
  readonly state:
    | "pending"
    | "downloading"
    | "verifying"
    | "done"
    | "failed"
    | "cancelled";
  readonly completed: number;
  readonly total?: number;
  readonly bytesPerSecond?: number;
  readonly updatedAt: string;
  readonly message?: string;
}

export interface OnboardingLxShortcutState {
  readonly quickPanel: {
    readonly enabled: boolean;
    readonly accelerator: string;
    readonly defaultAccelerator: string;
    readonly alternateAccelerator: string;
    readonly registered: boolean;
    readonly conflict: boolean;
  };
  readonly quickNoteAccelerator: string;
  readonly platform: "darwin" | "win32" | "linux";
}

export interface OnboardingLxOpenRequest {
  readonly mode?: OnboardingLxOpenMode;
  readonly step?: OnboardingLxStep;
  readonly surface?: OnboardingLxOpenSurface;
}

export type OnboardingLxQuickPhonePairingStatus =
  | "idle"
  | "starting"
  | "ready"
  | "paired"
  | "unavailable"
  | "error";

export interface OnboardingLxQuickPhonePairingWindow {
  readonly pairId: string;
  readonly pin: string;
  readonly pairingUri: string;
  readonly qrSvg: string;
  readonly expiresAt: number;
}

export interface OnboardingLxQuickPhonePairedDevice {
  readonly deviceId?: string;
  readonly deviceName?: string;
  readonly at: number;
}

export interface OnboardingLxQuickPhonePairingState {
  readonly status: OnboardingLxQuickPhonePairingStatus;
  readonly active: boolean;
  readonly temporaryActivation: boolean;
  readonly originallyEnabled: boolean;
  readonly gatewayRunning: boolean;
  readonly mdnsActive: boolean;
  readonly hostName: string;
  readonly reachableUrls: readonly string[];
  readonly shortFingerprint: string;
  readonly tls: boolean;
  readonly lanAvailable: boolean;
  readonly relaySupported: boolean;
  readonly pairedDeviceCount: number;
  readonly autoCloseAt?: number;
  readonly pairing?: OnboardingLxQuickPhonePairingWindow;
  readonly lastPairedDevice?: OnboardingLxQuickPhonePairedDevice;
  readonly error?: string;
}

export interface OnboardingLxStatePatch {
  readonly completedAt?: string | null;
  readonly skippedAt?: string | null;
  readonly checklistDismissed?: boolean;
  readonly interfaceMode?: OnboardingLxInterfaceMode | null;
  readonly milestones?: Partial<Record<OnboardingLxMilestoneId, string | null>>;
}

export interface OnboardingLxDesktopState {
  readonly platform: "darwin" | "win32" | "linux";
  readonly version: string;
  readonly enrolled: boolean;
  readonly openAtLogin: boolean;
  readonly hudIslandEnabled: boolean;
  readonly shortcuts: OnboardingLxShortcutState;
  readonly radar: OnboardingLxRadarSnapshot;
  readonly backgroundResume: OnboardingLxBackgroundResumeState | null;
  readonly grantedFolders: readonly OnboardingLxGrantedFolder[];
  readonly completedAt?: string;
  readonly skippedAt?: string;
  readonly checklistDismissed: boolean;
  readonly interfaceMode?: OnboardingLxInterfaceMode;
  readonly milestones: OnboardingLxMilestones;
  readonly quickPhonePairing?: OnboardingLxQuickPhonePairingState;
}

export interface OnboardingLxPickFolderResult {
  readonly granted: OnboardingLxGrantedFolder | null;
  readonly state: OnboardingLxDesktopState;
}

export interface DesktopOnboardingLxApi {
  getState(): Promise<OnboardingLxDesktopState>;
  onState(callback: (state: OnboardingLxDesktopState) => void): () => void;
  onOpen(callback: (request: OnboardingLxOpenRequest) => void): () => void;
  open(options?: OnboardingLxOpenRequest): Promise<void>;
  refreshRadar(): Promise<OnboardingLxDesktopState>;
  setQuickPanelShortcut(
    accelerator: string | null,
  ): Promise<OnboardingLxDesktopState>;
  tryQuickPanel(): Promise<OnboardingLxDesktopState>;
  setOpenAtLogin(on: boolean): Promise<OnboardingLxDesktopState>;
  setHudIsland(on: boolean): Promise<OnboardingLxDesktopState>;
  pickReadOnlyFolder(): Promise<OnboardingLxPickFolderResult>;
  updateState(patch: OnboardingLxStatePatch): Promise<OnboardingLxDesktopState>;
  cancelBackgroundDownload(): Promise<OnboardingLxDesktopState>;
  startQuickPhonePairing(): Promise<OnboardingLxQuickPhonePairingState>;
  stopQuickPhonePairing(): Promise<OnboardingLxQuickPhonePairingState>;
  getQuickPhonePairingState(): Promise<OnboardingLxQuickPhonePairingState>;
}
