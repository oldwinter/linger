export const FACTORY_PREFS_STORAGE_KEY = "linger:work-items:factory:prefs";

export const FACTORY_MOTION_SPEEDS = [0.5, 1, 2.5] as const;

export type FactoryMotionSpeed = (typeof FACTORY_MOTION_SPEEDS)[number];

export type FactoryMotionOverride = "system" | "full" | "reduced";

export type FactoryRunMode = "live" | "demo";

export interface WorkItemsFactoryPrefs {
  readonly leadThemeSwitch: boolean;
  readonly motionOverride: FactoryMotionOverride;
  readonly pauseWhenHidden: boolean;
  readonly runMode: FactoryRunMode;
  readonly soundEnabled: boolean;
  readonly speed: FactoryMotionSpeed;
}

export const DEFAULT_FACTORY_PREFS: WorkItemsFactoryPrefs = {
  leadThemeSwitch: true,
  motionOverride: "system",
  pauseWhenHidden: true,
  runMode: "live",
  soundEnabled: false,
  speed: 1,
};

function isMotionSpeed(value: unknown): value is FactoryMotionSpeed {
  return value === 0.5 || value === 1 || value === 2.5;
}

function isMotionOverride(value: unknown): value is FactoryMotionOverride {
  return value === "system" || value === "full" || value === "reduced";
}

function isRunMode(value: unknown): value is FactoryRunMode {
  return value === "live" || value === "demo";
}

/** Validates untrusted preference payloads and fills missing keys with defaults. */
export function parseFactoryPrefs(raw: unknown): WorkItemsFactoryPrefs {
  if (!raw || typeof raw !== "object") {
    return DEFAULT_FACTORY_PREFS;
  }
  const candidate = raw as Record<string, unknown>;
  return {
    leadThemeSwitch:
      typeof candidate.leadThemeSwitch === "boolean"
        ? candidate.leadThemeSwitch
        : DEFAULT_FACTORY_PREFS.leadThemeSwitch,
    motionOverride: isMotionOverride(candidate.motionOverride)
      ? candidate.motionOverride
      : DEFAULT_FACTORY_PREFS.motionOverride,
    pauseWhenHidden:
      typeof candidate.pauseWhenHidden === "boolean"
        ? candidate.pauseWhenHidden
        : DEFAULT_FACTORY_PREFS.pauseWhenHidden,
    runMode: isRunMode(candidate.runMode)
      ? candidate.runMode
      : DEFAULT_FACTORY_PREFS.runMode,
    soundEnabled:
      typeof candidate.soundEnabled === "boolean"
        ? candidate.soundEnabled
        : DEFAULT_FACTORY_PREFS.soundEnabled,
    speed: isMotionSpeed(candidate.speed)
      ? candidate.speed
      : DEFAULT_FACTORY_PREFS.speed,
  };
}

/** Safely reads Software Factory preferences from localStorage. */
export function readFactoryPrefs(): WorkItemsFactoryPrefs {
  try {
    const stored = globalThis.localStorage?.getItem(FACTORY_PREFS_STORAGE_KEY);
    if (!stored) return DEFAULT_FACTORY_PREFS;
    return parseFactoryPrefs(JSON.parse(stored) as unknown);
  } catch {
    return DEFAULT_FACTORY_PREFS;
  }
}

/** Safely persists Software Factory preferences to localStorage. */
export function writeFactoryPrefs(prefs: WorkItemsFactoryPrefs): void {
  try {
    globalThis.localStorage?.setItem(
      FACTORY_PREFS_STORAGE_KEY,
      JSON.stringify(prefs),
    );
  } catch {
    // Ignore storage unavailability in private browsing or restricted runtimes.
  }
}

/**
 * Resolves whether Software Factory animations run in reduced-motion mode.
 * `"system"` defers to OS `prefers-reduced-motion` and LingerX Power Saving.
 */
export function resolveEffectiveReducedMotion(
  prefs: Pick<WorkItemsFactoryPrefs, "motionOverride">,
  systemReducedMotion: boolean,
): boolean {
  if (prefs.motionOverride === "full") return false;
  if (prefs.motionOverride === "reduced") return true;
  return systemReducedMotion;
}
