const BANNER_DISMISS_PREFIX = "lingerx.wrapped.bannerDismissed.v1:";
const PREFS_KEY = "lingerx.wrapped.prefs.v1";

export const WRAPPED_BANNER_CHANGE_EVENT = "lingerx:wrapped-banner-changed";

export interface WrappedLocalPrefs {
  readonly privacyBlur: boolean;
  readonly muted: boolean;
}

function getStorage(storage?: Storage | null): Storage | null {
  if (storage !== undefined) return storage;
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

export function isWrappedBannerDismissed(
  year: number,
  storage?: Storage | null,
): boolean {
  const s = getStorage(storage);
  if (!s) return false;
  try {
    return s.getItem(`${BANNER_DISMISS_PREFIX}${year}`) === "1";
  } catch {
    return false;
  }
}

export function dismissWrappedBanner(
  year: number,
  storage?: Storage | null,
): void {
  const s = getStorage(storage);
  if (!s) return;
  try {
    s.setItem(`${BANNER_DISMISS_PREFIX}${year}`, "1");
    if (typeof window !== "undefined") {
      window.dispatchEvent(new Event(WRAPPED_BANNER_CHANGE_EVENT));
    }
  } catch {
    // Ignore private-browsing quota errors.
  }
}

export function subscribeWrappedBannerChange(listener: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  window.addEventListener(WRAPPED_BANNER_CHANGE_EVENT, listener);
  window.addEventListener("storage", listener);
  return () => {
    window.removeEventListener(WRAPPED_BANNER_CHANGE_EVENT, listener);
    window.removeEventListener("storage", listener);
  };
}

export function readWrappedPrefs(storage?: Storage | null): WrappedLocalPrefs {
  const s = getStorage(storage);
  if (!s) return { privacyBlur: false, muted: false };
  try {
    const raw = s.getItem(PREFS_KEY);
    if (!raw) return { privacyBlur: false, muted: false };
    const parsed = JSON.parse(raw) as Partial<WrappedLocalPrefs> | null;
    return {
      privacyBlur: Boolean(parsed?.privacyBlur),
      muted: Boolean(parsed?.muted),
    };
  } catch {
    return { privacyBlur: false, muted: false };
  }
}

export function writeWrappedPrefs(
  prefs: WrappedLocalPrefs,
  storage?: Storage | null,
): void {
  const s = getStorage(storage);
  if (!s) return;
  try {
    s.setItem(PREFS_KEY, JSON.stringify(prefs));
  } catch {
    // Ignore storage write errors.
  }
}

/**
 * Returns whether the lightweight year-end / milestone gift banner is eligible
 * to appear: shown in December or when the user has unlocked milestone activity.
 */
export function isWrappedBannerSeason(now: Date = new Date()): boolean {
  // Month is 0-indexed: 11 = December, 0 = early January wrap window (days 1..15).
  const month = now.getMonth();
  const day = now.getDate();
  return month === 11 || (month === 0 && day <= 15);
}

export function targetWrappedBannerYear(now: Date = new Date()): number {
  const month = now.getMonth();
  return month === 0 ? now.getFullYear() - 1 : now.getFullYear();
}
