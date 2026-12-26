// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone, commit b2511c5411ecae7a0f8262b4f86868805a6c8c7c)

export const SOUL_GROWTH_IPC = {
  getStatus: "soulGrowth:getStatus",
  updateConfig: "soulGrowth:updateConfig",
  runNow: "soulGrowth:runNow",
  deleteTrait: "soulGrowth:deleteTrait",
  toggleLockTrait: "soulGrowth:toggleLockTrait",
  restoreReplacedTrait: "soulGrowth:restoreReplacedTrait",
} as const;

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

export interface SoulGrowthTraitMutationInput {
  readonly tenantId: string;
  readonly agentId: string;
  readonly traitId: string;
}

export interface SoulGrowthAgentScopeInput {
  readonly tenantId: string;
  readonly agentId: string;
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

export interface DesktopSoulGrowthApi {
  getStatus(
    input: SoulGrowthAgentScopeInput,
  ): Promise<SoulGrowthStatusResponse>;
  updateConfig(
    patch: SoulGrowthConfigPatchInput,
  ): Promise<SoulGrowthConfigState>;
  runNow(input: SoulGrowthAgentScopeInput): Promise<SoulGrowthRunNowResponse>;
  deleteTrait(
    input: SoulGrowthTraitMutationInput,
  ): Promise<SoulGrowthDeleteTraitResponse>;
  toggleLockTrait(
    input: SoulGrowthTraitMutationInput,
  ): Promise<SoulGrowthToggleLockResponse>;
  restoreReplacedTrait(
    input: SoulGrowthAgentScopeInput,
  ): Promise<SoulGrowthRestoreReplacedResponse>;
}

export interface SoulGrowthPreloadInvoker {
  invoke(channel: string, ...args: unknown[]): Promise<unknown>;
}

export function createSoulGrowthPreloadApi(
  invoker: SoulGrowthPreloadInvoker,
): DesktopSoulGrowthApi {
  return {
    getStatus: (input) =>
      invoker.invoke(
        SOUL_GROWTH_IPC.getStatus,
        input,
      ) as Promise<SoulGrowthStatusResponse>,
    updateConfig: (patch) =>
      invoker.invoke(
        SOUL_GROWTH_IPC.updateConfig,
        patch,
      ) as Promise<SoulGrowthConfigState>,
    runNow: (input) =>
      invoker.invoke(
        SOUL_GROWTH_IPC.runNow,
        input,
      ) as Promise<SoulGrowthRunNowResponse>,
    deleteTrait: (input) =>
      invoker.invoke(
        SOUL_GROWTH_IPC.deleteTrait,
        input,
      ) as Promise<SoulGrowthDeleteTraitResponse>,
    toggleLockTrait: (input) =>
      invoker.invoke(
        SOUL_GROWTH_IPC.toggleLockTrait,
        input,
      ) as Promise<SoulGrowthToggleLockResponse>,
    restoreReplacedTrait: (input) =>
      invoker.invoke(
        SOUL_GROWTH_IPC.restoreReplacedTrait,
        input,
      ) as Promise<SoulGrowthRestoreReplacedResponse>,
  };
}
