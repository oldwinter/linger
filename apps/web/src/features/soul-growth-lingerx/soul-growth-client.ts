// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone, commit b2511c5411ecae7a0f8262b4f86868805a6c8c7c)

export type SoulGrowthOutcome =
  | "added"
  | "replaced"
  | "unchanged"
  | "skipped_airgap"
  | "failed";

export type SoulGrowthRunNowOutcome =
  | "added"
  | "replaced"
  | "unchanged"
  | "insufficient_messages"
  | "airgap_no_local_model"
  | "failed";

export interface SoulGrowthTraitItem {
  readonly id: string;
  readonly date: string;
  readonly text: string;
  readonly locked: boolean;
}

export interface SoulGrowthConfigState {
  readonly enabled: boolean;
  readonly everyDays: number;
}

export interface SoulGrowthConfigPatchInput {
  readonly tenantId: string;
  readonly enabled?: boolean;
  readonly everyDays?: number;
}

export interface SoulGrowthAgentRunState {
  readonly lastRunAt?: string;
  readonly outcome?: SoulGrowthOutcome;
  readonly trait?: string;
  readonly traitAt?: string;
  readonly replacedTrait?: string;
  readonly replacedAt?: string;
  readonly error?: string;
  readonly readUpTo?: string;
  readonly lastUserMessageAt?: string;
}

export interface SoulGrowthStatusResponse {
  readonly tenantId: string;
  readonly agentId: string;
  readonly config: SoulGrowthConfigState;
  readonly traits: readonly SoulGrowthTraitItem[];
  readonly state: SoulGrowthAgentRunState;
  readonly pendingDirectMessages: number;
}

export interface SoulGrowthRunNowResponse {
  readonly outcome: SoulGrowthRunNowOutcome;
  readonly trait?: string;
  readonly replacedTrait?: string;
  readonly error?: string;
  readonly status: SoulGrowthStatusResponse;
}

export interface SoulGrowthDeleteTraitResponse {
  readonly removed: boolean;
  readonly status: SoulGrowthStatusResponse;
}

export interface SoulGrowthToggleLockResponse {
  readonly locked?: boolean;
  readonly status: SoulGrowthStatusResponse;
}

export interface SoulGrowthRestoreReplacedResponse {
  readonly restored: boolean;
  readonly reason?: "nothing_to_restore" | "all_locked" | "unchanged";
  readonly status: SoulGrowthStatusResponse;
}

export interface SoulGrowthAgentScopeInput {
  readonly tenantId: string;
  readonly agentId: string;
}

export interface DesktopSoulGrowthBridge {
  getStatus(
    input: SoulGrowthAgentScopeInput,
  ): Promise<SoulGrowthStatusResponse>;
  updateConfig(
    patch: SoulGrowthConfigPatchInput,
  ): Promise<SoulGrowthConfigState>;
  runNow(input: SoulGrowthAgentScopeInput): Promise<SoulGrowthRunNowResponse>;
  deleteTrait(input: {
    readonly tenantId: string;
    readonly agentId: string;
    readonly traitId: string;
  }): Promise<SoulGrowthDeleteTraitResponse>;
  toggleLockTrait(input: {
    readonly tenantId: string;
    readonly agentId: string;
    readonly traitId: string;
  }): Promise<SoulGrowthToggleLockResponse>;
  restoreReplacedTrait(
    input: SoulGrowthAgentScopeInput,
  ): Promise<SoulGrowthRestoreReplacedResponse>;
}

/**
 * Resolves the Desktop preload bridge (`window.lingerDesktop.soulGrowth`).
 * Returns `undefined` in plain web browsers so callers degrade smoothly with
 * zero uncaught errors.
 */
export function getDesktopSoulGrowthBridge():
  | DesktopSoulGrowthBridge
  | undefined {
  if (typeof window === "undefined") return undefined;
  const candidate = (
    window as {
      lingerDesktop?: { soulGrowth?: DesktopSoulGrowthBridge };
    }
  ).lingerDesktop?.soulGrowth;
  if (
    !candidate ||
    typeof candidate.getStatus !== "function" ||
    typeof candidate.updateConfig !== "function" ||
    typeof candidate.runNow !== "function" ||
    typeof candidate.deleteTrait !== "function" ||
    typeof candidate.toggleLockTrait !== "function" ||
    typeof candidate.restoreReplacedTrait !== "function"
  ) {
    return undefined;
  }
  return candidate;
}

export function isSoulGrowthDesktopAvailable(): boolean {
  return getDesktopSoulGrowthBridge() !== undefined;
}

export function soulGrowthQueryKey(tenantId: string, agentId: string) {
  return ["soul-growth-lingerx", tenantId, agentId] as const;
}

export const SOUL_GROWTH_CADENCE_OPTIONS = [3, 7, 14, 30] as const;

/**
 * Returns true when the assistant recently added or updated a trait within the
 * last 72 hours so the card header can show a calm, unobtrusive badge.
 */
export function hasRecentSoulGrowthTrait(
  status: SoulGrowthStatusResponse | undefined,
  nowMs: number = Date.now(),
): boolean {
  if (!status) return false;
  if (status.state.outcome !== "added" && status.state.outcome !== "replaced") {
    return false;
  }
  const stamp = status.state.traitAt ?? status.state.lastRunAt;
  if (!stamp) return false;
  const parsed = Date.parse(stamp);
  if (!Number.isFinite(parsed)) return false;
  return nowMs - parsed <= 72 * 60 * 60_000;
}
