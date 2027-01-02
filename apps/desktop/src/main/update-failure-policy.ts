import type { DesktopUpdateState } from "../shared/api.js";

/**
 * Reports whether a failed Shell updater state represents a check failure or a
 * transient network/server error that a subsequent compatible V2 manifest check
 * may clear or suppress.
 *
 * Non-transient install failures (for example Windows apply-failure receipts
 * with `phase: "install"` and `errorCode: "locked" | "disk_full" | "permission"
 * | "unknown"`) must be preserved across compatible manifest polls and custom
 * V2 merge layers so Tray and IPC/Settings keep showing the actionable failure
 * and retained-archive Try Again flow.
 */
export function isSuppressibleShellUpdateFailure(
  state: Extract<DesktopUpdateState, { readonly kind: "failed" }>,
): boolean {
  if (state.phase === "install") {
    return state.errorCode === "network" || state.errorCode === "server";
  }
  if (state.phase === "check") {
    return true;
  }
  if (state.errorCode === "network" || state.errorCode === "server") {
    return true;
  }
  // Legacy untyped check failures (neither phase nor errorCode) stay clearable.
  return state.phase === undefined && state.errorCode === undefined;
}
