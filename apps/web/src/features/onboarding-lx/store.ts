import type {
  DesktopOnboardingLxGrantedFolder,
  DesktopOnboardingLxMilestoneId,
  DesktopOnboardingLxMilestones,
  DesktopOnboardingLxOpenRequest,
  DesktopOnboardingLxRadarSnapshot,
  DesktopOnboardingLxState,
  DesktopPlatform,
} from "@/app/desktop-shell";
import {
  hasPreviousUse,
  modeKey,
} from "@/features/rooms/interface-mode/discovery";

export const ONBOARDING_LX_MILESTONE_IDS: readonly DesktopOnboardingLxMilestoneId[] =
  [
    "first_chat",
    "quick_panel",
    "folder_grant",
    "routine_or_helper",
    "phone_paired",
    "expert_preview",
  ];

export interface OnboardingLxLocalState {
  readonly version: 1;
  readonly completedAt?: string;
  readonly skippedAt?: string;
  readonly checklistDismissed: boolean;
  readonly milestones: DesktopOnboardingLxMilestones;
}

const EMPTY_LOCAL_STATE: OnboardingLxLocalState = {
  version: 1,
  checklistDismissed: false,
  milestones: {},
};

export function onboardingLxStorageKey(account: string): string {
  return "linger.onboarding-lx.v1:" + encodeURIComponent(account);
}

function sanitizeMilestones(raw: unknown): DesktopOnboardingLxMilestones {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const record = raw as Record<string, unknown>;
  const out: Partial<Record<DesktopOnboardingLxMilestoneId, string>> = {};
  for (const id of ONBOARDING_LX_MILESTONE_IDS) {
    const val = record[id];
    if (typeof val === "string" && val.length > 0 && val.length <= 64) {
      out[id] = val;
    }
  }
  return out;
}

export function readOnboardingLxState(account: string): OnboardingLxLocalState {
  try {
    const raw = localStorage.getItem(onboardingLxStorageKey(account));
    if (!raw) return EMPTY_LOCAL_STATE;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return EMPTY_LOCAL_STATE;
    }
    const obj = parsed as Record<string, unknown>;
    return {
      version: 1,
      ...(typeof obj.completedAt === "string" && obj.completedAt
        ? { completedAt: obj.completedAt }
        : {}),
      ...(typeof obj.skippedAt === "string" && obj.skippedAt
        ? { skippedAt: obj.skippedAt }
        : {}),
      checklistDismissed: obj.checklistDismissed === true,
      milestones: sanitizeMilestones(obj.milestones),
    };
  } catch {
    return EMPTY_LOCAL_STATE;
  }
}

export function writeOnboardingLxState(
  account: string,
  state: OnboardingLxLocalState,
): void {
  try {
    localStorage.setItem(
      onboardingLxStorageKey(account),
      JSON.stringify(state),
    );
  } catch {
    // Private browsing or blocked storage still keeps in-memory progress.
  }
}

export function mergeOnboardingLxStates(
  local: OnboardingLxLocalState,
  desktop: DesktopOnboardingLxState | null,
): OnboardingLxLocalState {
  if (!desktop) return local;
  const mergedMilestones: Partial<
    Record<DesktopOnboardingLxMilestoneId, string>
  > = { ...local.milestones };
  const desktopMilestones = desktop.milestones;
  for (const id of ONBOARDING_LX_MILESTONE_IDS) {
    const deskVal = desktopMilestones?.[id];
    if (deskVal && !mergedMilestones[id]) {
      mergedMilestones[id] = deskVal;
    }
  }
  if (
    Array.isArray(desktop.grantedFolders) &&
    desktop.grantedFolders.length > 0 &&
    !mergedMilestones.folder_grant
  ) {
    mergedMilestones.folder_grant =
      desktop.completedAt ?? new Date().toISOString();
  }
  return {
    version: 1,
    ...(local.completedAt || desktop.completedAt
      ? { completedAt: local.completedAt ?? desktop.completedAt }
      : {}),
    ...(local.skippedAt || desktop.skippedAt
      ? { skippedAt: local.skippedAt ?? desktop.skippedAt }
      : {}),
    checklistDismissed:
      local.checklistDismissed || desktop.checklistDismissed === true,
    milestones: mergedMilestones,
  };
}

export function hasExistingOnboardingEvidence(
  localState: OnboardingLxLocalState,
  desktopState?: DesktopOnboardingLxState | null,
): boolean {
  if (
    localState.completedAt ||
    localState.skippedAt ||
    localState.checklistDismissed
  ) {
    return true;
  }
  if (Object.keys(localState.milestones ?? {}).length > 0) {
    return true;
  }
  if (!desktopState) return false;
  if (
    desktopState.completedAt ||
    desktopState.skippedAt ||
    desktopState.checklistDismissed === true ||
    desktopState.interfaceMode === "expert"
  ) {
    return true;
  }
  if (Object.keys(desktopState.milestones ?? {}).length > 0) {
    return true;
  }
  return (
    Array.isArray(desktopState.grantedFolders) &&
    desktopState.grantedFolders.length > 0
  );
}

function hasPriorInterfaceHistory(account: string): boolean {
  try {
    const raw = localStorage.getItem(modeKey(account));
    if (!raw) return false;
    const parsed = JSON.parse(raw) as {
      mode?: string;
      quiet?: boolean;
      days?: unknown[];
    };
    if (parsed?.mode === "expert" || parsed?.quiet === true) return true;
    if (Array.isArray(parsed?.days) && parsed.days.length >= 2) return true;
  } catch {
    // Ignore unreadable mode entry.
  }
  return false;
}

/**
 * Evaluates whether a brand-new user in Simple Mode should gently see the
 * in-app onboarding overlay once. Must be computed before child Room routes
 * persist `lastRoom`, guaranteeing upgraded existing users 100% skip auto-open.
 */
export function shouldAutoOpenOnboardingLx(input: {
  readonly account: string;
  readonly simple: boolean;
  readonly localState: OnboardingLxLocalState;
  readonly desktopState?: DesktopOnboardingLxState | null;
  readonly roomCount?: number;
  readonly hasChatHistory?: boolean;
}): boolean {
  if (!input.simple) return false;
  if (hasExistingOnboardingEvidence(input.localState, input.desktopState)) {
    return false;
  }
  if (input.roomCount !== undefined && input.roomCount > 1) return false;
  if (input.hasChatHistory) return false;
  try {
    if (hasPreviousUse(input.account)) return false;
    if (hasPriorInterfaceHistory(input.account)) return false;
  } catch {
    // Blocked storage still allows session onboarding for fresh visits.
  }
  return true;
}

export function formatBytesCompact(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let index = 0;
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024;
    index += 1;
  }
  return value >= 10 || index === 0
    ? `${Math.round(value)} ${units[index]}`
    : `${value.toFixed(1)} ${units[index]}`;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function normalizePlatform(value: unknown): DesktopPlatform {
  return value === "darwin" || value === "win32" || value === "linux"
    ? value
    : "darwin";
}

function normalizeRadarSnapshot(
  raw: unknown,
  fallbackPlatform: DesktopPlatform,
): DesktopOnboardingLxRadarSnapshot {
  const defaultHardware: DesktopOnboardingLxRadarSnapshot["hardware"] = {
    platform: fallbackPlatform,
    arch: "",
    totalMemoryBytes: 0,
    unifiedMemory: false,
    tier: "cpu_only",
    diskSufficient: true,
  };
  const defaultSummary: DesktopOnboardingLxRadarSnapshot["summary"] = {
    hasReadyLocalEngine: false,
    hasReadyHarness: false,
    hasMagpie: false,
    readyCount: 0,
  };
  if (!isPlainObject(raw)) {
    return {
      scannedAt: "",
      durationMs: 0,
      outboundBytes: 0,
      scanning: false,
      hardware: defaultHardware,
      harnesses: [],
      engines: [],
      installAudit: null,
      summary: defaultSummary,
    };
  }
  const hardware = isPlainObject(raw.hardware)
    ? {
        ...defaultHardware,
        ...(raw.hardware as Partial<
          DesktopOnboardingLxRadarSnapshot["hardware"]
        >),
        platform: normalizePlatform(raw.hardware.platform ?? fallbackPlatform),
      }
    : defaultHardware;
  const summary = isPlainObject(raw.summary)
    ? {
        ...defaultSummary,
        ...(raw.summary as Partial<
          DesktopOnboardingLxRadarSnapshot["summary"]
        >),
      }
    : defaultSummary;
  const installAudit = isPlainObject(raw.installAudit)
    ? (raw.installAudit as unknown as DesktopOnboardingLxRadarSnapshot["installAudit"])
    : null;
  return {
    scannedAt: typeof raw.scannedAt === "string" ? raw.scannedAt : "",
    durationMs:
      typeof raw.durationMs === "number" && Number.isFinite(raw.durationMs)
        ? raw.durationMs
        : 0,
    outboundBytes: 0,
    scanning: raw.scanning === true,
    hardware,
    harnesses: Array.isArray(raw.harnesses) ? raw.harnesses : [],
    engines: Array.isArray(raw.engines) ? raw.engines : [],
    installAudit,
    summary,
  };
}

/**
 * Normalizes a Desktop `onboardingLx` IPC snapshot, tolerating legacy or
 * partial payloads (for example snapshots that omit `radar`, `milestones`, or
 * `grantedFolders`) and returning `null` for non-object/unreadable payloads.
 */
export function normalizeDesktopOnboardingLxState(
  raw: unknown,
): DesktopOnboardingLxState | null {
  if (!isPlainObject(raw)) return null;
  try {
    const platform = normalizePlatform(raw.platform);
    const rawShortcuts = isPlainObject(raw.shortcuts)
      ? raw.shortcuts
      : undefined;
    const rawQuickPanel = isPlainObject(rawShortcuts?.quickPanel)
      ? rawShortcuts.quickPanel
      : undefined;
    const grantedFolders: DesktopOnboardingLxGrantedFolder[] = Array.isArray(
      raw.grantedFolders,
    )
      ? raw.grantedFolders.filter(
          (item): item is DesktopOnboardingLxGrantedFolder =>
            isPlainObject(item),
        )
      : [];
    const interfaceMode =
      raw.interfaceMode === "simple" || raw.interfaceMode === "expert"
        ? raw.interfaceMode
        : undefined;
    const completedAt =
      typeof raw.completedAt === "string" && raw.completedAt
        ? raw.completedAt
        : undefined;
    const skippedAt =
      typeof raw.skippedAt === "string" && raw.skippedAt
        ? raw.skippedAt
        : undefined;
    return {
      platform,
      version: typeof raw.version === "string" ? raw.version : "",
      enrolled: raw.enrolled === true,
      openAtLogin: raw.openAtLogin === true,
      hudIslandEnabled: raw.hudIslandEnabled === true,
      shortcuts: {
        quickPanel: {
          enabled: rawQuickPanel?.enabled === true,
          accelerator:
            typeof rawQuickPanel?.accelerator === "string"
              ? rawQuickPanel.accelerator
              : "",
          defaultAccelerator:
            typeof rawQuickPanel?.defaultAccelerator === "string"
              ? rawQuickPanel.defaultAccelerator
              : "",
          alternateAccelerator:
            typeof rawQuickPanel?.alternateAccelerator === "string"
              ? rawQuickPanel.alternateAccelerator
              : "",
          registered: rawQuickPanel?.registered === true,
          conflict: rawQuickPanel?.conflict === true,
        },
        quickNoteAccelerator:
          typeof rawShortcuts?.quickNoteAccelerator === "string"
            ? rawShortcuts.quickNoteAccelerator
            : "",
        platform: normalizePlatform(rawShortcuts?.platform ?? platform),
      },
      radar: normalizeRadarSnapshot(raw.radar, platform),
      backgroundResume: isPlainObject(raw.backgroundResume)
        ? (raw.backgroundResume as unknown as DesktopOnboardingLxState["backgroundResume"])
        : null,
      grantedFolders,
      ...(completedAt ? { completedAt } : {}),
      ...(skippedAt ? { skippedAt } : {}),
      checklistDismissed: raw.checklistDismissed === true,
      ...(interfaceMode ? { interfaceMode } : {}),
      milestones: sanitizeMilestones(raw.milestones),
      ...(isPlainObject(raw.quickPhonePairing)
        ? {
            quickPhonePairing:
              raw.quickPhonePairing as unknown as DesktopOnboardingLxState["quickPhonePairing"],
          }
        : {}),
    };
  } catch {
    return null;
  }
}

/** Validates an `onboardingLx.onOpen` IPC payload, rejecting null/malformed requests. */
export function normalizeDesktopOnboardingLxOpenRequest(
  raw: unknown,
): DesktopOnboardingLxOpenRequest | null {
  if (!isPlainObject(raw)) return null;
  try {
    const surface = raw.surface;
    if (
      surface !== undefined &&
      surface !== "guide" &&
      surface !== "pair_phone"
    ) {
      return null;
    }
    const mode =
      raw.mode === "first_run" || raw.mode === "revisit" ? raw.mode : undefined;
    const step = raw.step === 1 || raw.step === 2 ? raw.step : undefined;
    return {
      ...(mode ? { mode } : {}),
      ...(step ? { step } : {}),
      ...(surface ? { surface } : {}),
    };
  } catch {
    return null;
  }
}
