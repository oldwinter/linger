/**
 * Cross-platform path canonicalization and launch-directory validation helpers
 * for `herdr-core` terminal workspaces.
 *
 * Keeps Windows drive letters (`C:\repo` vs `c:/repo/`), UNC paths
 * (`\\server\share\repo`), and quoted Explorer paths consistent across project
 * layout grouping, directory suggestion deduplication, and Git worktree checks.
 */

const WINDOWS_DRIVE_ABSOLUTE = /^[A-Za-z]:[\\/]/u;
const WINDOWS_DRIVE_RELATIVE = /^[A-Za-z]:(?![\\/])/u;
const WINDOWS_ROOT_RELATIVE = /^\\(?!\\)/u;

export type LaunchCwdValidationError =
  | "missing"
  | "worktree_missing"
  | "worktree_unc"
  | "drive_relative"
  | "root_relative";

/** Strips surrounding matching double quotes (e.g. from Windows Explorer "Copy as path"). */
export function stripOuterPathQuotes(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

/** Normalizes user-entered working directory input while preserving readable casing. */
export function normalizeLaunchCwdInput(raw: string): string {
  return stripOuterPathQuotes(raw);
}

/** Matches Windows network share (UNC) or device paths (`\\...` or `//...`). */
export function isUncOrDevicePath(raw: string): boolean {
  const value = stripOuterPathQuotes(raw);
  return value.startsWith("\\\\") || value.startsWith("//");
}

/** Matches absolute Windows drive paths such as `C:\repo` or `c:/repo`. */
export function isWindowsDrivePath(raw: string): boolean {
  return WINDOWS_DRIVE_ABSOLUTE.test(stripOuterPathQuotes(raw));
}

/** Matches drive-relative Windows paths missing a separator (e.g. `C:repo`). */
export function isWindowsDriveRelativePath(raw: string): boolean {
  return WINDOWS_DRIVE_RELATIVE.test(stripOuterPathQuotes(raw));
}

/** Matches root-relative Windows paths missing a drive letter (e.g. `\repo`). */
export function isWindowsRootRelativePath(raw: string): boolean {
  return WINDOWS_ROOT_RELATIVE.test(stripOuterPathQuotes(raw));
}

/** Best-effort browser platform check for showing Windows vs POSIX path examples. */
export function isWindowsLikePlatform(): boolean {
  if (typeof navigator === "undefined") return false;
  return /Win/i.test(navigator.platform || navigator.userAgent);
}

/**
 * Produces a canonical comparison key for a working directory path:
 * - Windows drive and UNC paths convert `/` -> `\`, trim non-root trailing slashes, and lowercase.
 * - POSIX paths trim non-root trailing `/` while preserving case sensitivity.
 * - Non-string or empty inputs return `""`.
 */
export function normalizePathKey(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const value = stripOuterPathQuotes(raw);
  if (!value) return "";

  if (isUncOrDevicePath(value)) {
    const unified = value.replace(/\//gu, "\\");
    // Preserve leading `\\` and collapse duplicate interior slashes.
    const rest = unified.slice(2).replace(/\\+/gu, "\\").replace(/\\+$/u, "");
    return ("\\\\" + rest).toLowerCase();
  }

  if (isWindowsDrivePath(value)) {
    const unified = value.replace(/\//gu, "\\").replace(/\\+/gu, "\\");
    const withoutTrailing =
      unified.length > 3 ? unified.replace(/\\+$/u, "") : unified;
    return withoutTrailing.toLowerCase();
  }

  const collapsed = value.replace(/\/+/gu, "/");
  return collapsed.length > 1 ? collapsed.replace(/\/+$/u, "") : collapsed;
}

/** Compares two working directory paths using canonical cross-platform path keys. */
export function pathsEqual(a: unknown, b: unknown): boolean {
  return normalizePathKey(a) === normalizePathKey(b);
}

/** Normalizes a nullable/unknown backend cwd into a clean string suitable for persistence. */
export function coerceTerminalCwd(raw: unknown): string {
  if (typeof raw !== "string") return "";
  return stripOuterPathQuotes(raw);
}

/** Validates a working directory input prior to launching a terminal or isolated Git worktree. */
export function validateLaunchCwd(
  raw: string,
  options: { readonly worktree: boolean; readonly required: boolean },
): LaunchCwdValidationError | null {
  const cwd = normalizeLaunchCwdInput(raw);
  if (!cwd) {
    if (options.worktree) return "worktree_missing";
    if (options.required) return "missing";
    return null;
  }
  if (isWindowsDriveRelativePath(cwd)) return "drive_relative";
  if (isWindowsRootRelativePath(cwd)) return "root_relative";
  if (options.worktree && isUncOrDevicePath(cwd)) return "worktree_unc";
  return null;
}

/**
 * Formats a compact, readable project label for narrow dropdowns while keeping
 * worktree or leaf directory names distinguishable at the end of the path.
 */
export function formatCompactPathLabel(raw: string): string {
  const cleaned = stripOuterPathQuotes(raw);
  if (!cleaned) return "";
  const segments = cleaned.split(/[\\/]+/u).filter(Boolean);
  if (segments.length <= 2) return cleaned;
  const tail = segments.slice(-2).join("/");
  return `…/${tail}`;
}

/**
 * Formats a human-friendly folder display name (leaf folder name) for novice UI
 * chips and Simple-mode selectors, falling back to the cleaned root path.
 */
export function formatFriendlyFolderLabel(raw: string): string {
  const cleaned = stripOuterPathQuotes(raw);
  if (!cleaned) return "";
  const segments = cleaned.split(/[\\/]+/u).filter(Boolean);
  if (segments.length === 0) return cleaned;
  return segments[segments.length - 1]!;
}
