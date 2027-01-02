/**
 * Pure priority arbiter for Global Shell top banners (`room-shell.tsx`).
 *
 * Enforces a strict single-slot ceiling above workspace content:
 *   Disconnect/Read-only > Logout failure > Active call > Meeting handoff
 *   > Engineering mode notice
 *
 * Lower-priority active notices are returned in `demotedBanners` so the shell
 * can surface a quiet non-blocking recovery affordance without stacking bars.
 * Active voice calls keep their live mic/hangup capsule persistently visible
 * even when a higher-priority disconnect or logout banner renders above them.
 */

export type ShellBannerKind =
  | "disconnect_read_only"
  | "logout_failure"
  | "active_call"
  | "meeting_handoff"
  | "engineering_mode";

export const SHELL_BANNER_PRIORITY: readonly ShellBannerKind[] = [
  "disconnect_read_only",
  "logout_failure",
  "active_call",
  "meeting_handoff",
  "engineering_mode",
] as const;

const SHELL_BANNER_RANK: Readonly<Record<ShellBannerKind, number>> = {
  disconnect_read_only: 0,
  logout_failure: 1,
  active_call: 2,
  meeting_handoff: 3,
  engineering_mode: 4,
};

export interface ShellBannerCandidate {
  readonly kind: ShellBannerKind;
  readonly active: boolean;
}

export interface ShellBannerArbitrationResult {
  readonly activeBanner: ShellBannerKind | null;
  readonly demotedBanners: readonly ShellBannerKind[];
}

export function arbitrateShellBanners(
  candidates: readonly ShellBannerCandidate[],
): ShellBannerArbitrationResult {
  const activeKinds = new Set<ShellBannerKind>();
  for (const candidate of candidates) {
    if (candidate.active) {
      activeKinds.add(candidate.kind);
    }
  }

  if (activeKinds.size === 0) {
    return { activeBanner: null, demotedBanners: [] };
  }

  const ordered = [...activeKinds].sort(
    (left, right) => SHELL_BANNER_RANK[left] - SHELL_BANNER_RANK[right],
  );
  const [activeBanner, ...demotedBanners] = ordered;
  return {
    activeBanner: activeBanner ?? null,
    demotedBanners,
  };
}
